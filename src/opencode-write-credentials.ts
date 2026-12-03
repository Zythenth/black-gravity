import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { promisify } from 'node:util';
import { z } from 'zod';
import { OPEN_CODE_DATABASE, OPEN_CODE_ORIGINAL_DATA, OPEN_CODE_RUNTIME, OPEN_CODE_SQLITE_MASK, openCodeWriteRuntimeError } from './opencode-write-sandbox.js';
import { redactDiagnostic } from './subprocess.js';

const exec = promisify(execFile);
const helperPath = `${OPEN_CODE_RUNTIME}/node`;
const helperStarted = 'sqlite-helper\n';
const comparisonUnavailable = 'OpenCode credential comparison could not be verified; a change requiring a new login may have gone undetected.';
const credentialsChanged = 'OpenCode credentials differ from the original. The affected accounts or provider connections may require a new login outside this task.';
const hiddenAccounts = 'Some changes could not be matched to a safe original account label.';
const legacyAccounts = 'Legacy account rows do not identify an integration in OpenCode 2.4.3.';
const hiddenAndLegacyAccounts = `${hiddenAccounts} ${legacyAccounts}` as const;
const maxAffectedAccounts = 20;
const count = z.number().int().nonnegative();
const secretLike = /(?:\b(?:bearer|sk|rk)[ -]|[A-Za-z0-9_-]{40,})/i;
const provider = z.string().max(64).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/).refine(value => !secretLike.test(value));
const label = z.string().max(96).regex(/^[\p{L}\p{N}][\p{L}\p{M}\p{N} .@_+()'-]*$/u)
  .refine(value => value === value.trim() && !secretLike.test(value));
const email = label.refine(value => /^[^ @]+@[^ @]+\.[^ @]+$/.test(value));
const affectedAccount = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('credential'), provider, label }).strict(),
  z.object({ kind: z.literal('account'), label: email }).strict(),
  z.object({ kind: z.literal('control_account'), label: email }).strict(),
]);
export const openCodeCredentialCheckSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('unchanged') }).strict(),
  z.object({ status: z.literal('unavailable'), message: z.literal(comparisonUnavailable) }).strict(),
  z.object({ status: z.literal('changed'), message: z.literal(credentialsChanged),
    accounts: count, controlAccounts: count, providerCredentials: count,
    // Counts-only snapshots produced by the first overlay candidate still load.
    affectedAccounts: z.array(affectedAccount).max(maxAffectedAccounts).optional(),
    unidentified: count.optional(),
    identificationNotice: z.enum([hiddenAccounts, legacyAccounts, hiddenAndLegacyAccounts]).optional(),
  }).strict(),
]);
export type OpenCodeCredentialCheck = z.infer<typeof openCodeCredentialCheckSchema>;

const failedCheck: OpenCodeCredentialCheck = {
  status: 'unavailable',
  message: comparisonUnavailable,
};

// This trusted command has no project mount, network, inherited environment or
// OpenCode extensions. Only counts and bounded original public fields are selected.
const dataCommand = String.raw`
import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readSync, unlinkSync, writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import sqlite from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const { backup, DatabaseSync } = sqlite;
const [operation, original, local] = process.argv.slice(1);
const suffixes = ['', '-wal', '-shm', '-journal'];
const changing = new Error();
const journal = new Error();
const invalid = new Error();
const uid = BigInt(process.getuid());
const buffer = Buffer.alloc(64 * 1024);
process.umask(0o077);

function stat(file) {
  return lstatSync(file, { bigint: true, throwIfNoEntry: false });
}

function safeFile(info) {
  if (!info.isFile() || info.nlink !== 1n || info.uid !== uid || (info.mode & 0o022n) !== 0n) throw invalid;
  return info;
}

function files(database) {
  return suffixes.map(suffix => {
    const info = stat(database + suffix);
    return info && safeFile(info);
  });
}

function directory(path) {
  const info = stat(path);
  if (!info?.isDirectory() || info.uid !== uid || (info.mode & 0o022n) !== 0n) throw invalid;
  return info;
}

function originalState() {
  const info = directory(dirname(original));
  if (info.dev + ':' + info.ino !== process.env.BG_OPENCODE_SOURCE_IDENTITY) throw invalid;
  if (stat(original + '-journal')) throw journal;
  const entries = files(original);
  if (entries[3]) throw journal;
  return { info, entries };
}

function sameFile(left, right) {
  return left?.dev === right?.dev && left?.ino === right?.ino;
}

function sameBytes(left, right) {
  return sameFile(left, right) && left?.size === right?.size &&
    left?.mtimeNs === right?.mtimeNs && left?.ctimeNs === right?.ctimeNs;
}

function requireQuiet(before) {
  const after = originalState();
  if (after.entries.slice(1).some(Boolean) || !sameBytes(before.entries[0], after.entries[0]) ||
      before.info.mtimeNs !== after.info.mtimeNs || before.info.ctimeNs !== after.info.ctimeNs) throw changing;
}

const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const createFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL;

function digest(fd, size, copyTo) {
  const hash = createHash('sha256');
  let position = 0;
  while (position < size) {
    const length = readSync(fd, buffer, 0, Math.min(buffer.length, size - position), position);
    if (length === 0) break;
    hash.update(buffer.subarray(0, length));
    if (copyTo !== undefined) {
      let written = 0;
      while (written < length) {
        const count = writeSync(copyTo, buffer, written, length - written, null);
        if (count === 0) throw invalid;
        written += count;
      }
    }
    position += length;
  }
  return position === size ? hash.digest('hex') : undefined;
}

function copyQuiet(before, target) {
  let input;
  let copied = false;
  try {
    try { input = openSync(original, readFlags); }
    catch (error) {
      if (error.code === 'ENOENT') throw changing;
      throw error;
    }
    const main = before.entries[0];
    if (!sameBytes(main, safeFile(fstatSync(input, { bigint: true })))) throw changing;
    const size = Number(main.size);
    if (!Number.isSafeInteger(size)) throw invalid;
    const expected = digest(input, size);
    requireQuiet(before);
    if (expected === undefined) throw invalid;
    const output = openSync(target, createFlags, 0o600);
    copied = true;
    let transferred;
    try { transferred = digest(input, size, output); }
    finally { closeSync(output); }
    requireQuiet(before);
    if (transferred !== expected || digest(input, size) !== expected) throw changing;
    requireQuiet(before);
    const check = openSync(target, readFlags);
    try {
      if (safeFile(fstatSync(check, { bigint: true })).size !== main.size ||
          digest(check, size) !== expected) throw invalid;
    } finally { closeSync(check); }
  } catch (error) {
    if ((error === changing || error === journal) && copied) unlinkSync(target);
    throw error;
  } finally {
    if (input !== undefined) closeSync(input);
  }
}

function sqliteReadSettings(db) {
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA busy_timeout=250');
}

async function backupOriginal(target, afterChange = false) {
  const { entries } = originalState();
  const [main, wal, shm] = entries;
  if (!main || Boolean(wal) !== Boolean(shm)) throw changing;
  let source;
  try {
    try {
      source = new DatabaseSync(original, { readOnly: true });
      sqliteReadSettings(source);
      // BEGIN alone is deferred. Reading sqlite_schema fixes the pager/WAL snapshot.
      source.exec('BEGIN');
      source.prepare('SELECT count(*) FROM sqlite_schema').get();
    } catch (error) {
      const code = error.errcode & 255;
      if (afterChange || [5, 6, 8, 14].includes(code)) throw changing; // BUSY, LOCKED, READONLY, CANTOPEN
      throw error;
    }
    const pinned = originalState().entries;
    if (entries.some((file, i) => !sameFile(file, pinned[i])) ||
        (wal && source.prepare('PRAGMA journal_mode').get().journal_mode !== 'wal')) throw changing;
    closeSync(openSync(target, createFlags, 0o600));
    try {
      await backup(source, target);
    } catch (error) {
      if (afterChange) throw changing;
      throw error;
    }
    // The active read transaction protects the snapshot. Size and timestamps
    // can change normally as a distinct process commits to its WAL.
    if (!sameFile(main, originalState().entries[0])) throw changing;
  } finally {
    source?.close();
  }
}

function verifyDatabase(filename, selfContained) {
  const entries = files(filename);
  if (!entries[0] || (selfContained && entries.slice(1).some(Boolean))) throw invalid;
  // Only a verified standalone private file may use immutable. A WAL-mode
  // header in a checkpointed copy does not then require creating sidecars.
  const db = !entries.slice(1).some(entry => entry && entry.size !== 0n)
    ? new DatabaseSync(pathToFileURL(filename).href + '?immutable=1', { readOnly: true })
    : new DatabaseSync(filename, { readOnly: true });
  try {
    sqliteReadSettings(db);
    const result = db.prepare('PRAGMA integrity_check').iterate();
    if (result.next().value?.integrity_check !== 'ok' || !result.next().done) throw invalid;
  } finally {
    db.close();
  }
}

async function captureOriginal(target) {
  const before = originalState();
  if (before.entries.slice(1).some(Boolean)) {
    await backupOriginal(target);
  } else {
    try {
      if (!before.entries[0]) {
        requireQuiet(before);
        return false;
      }
      copyQuiet(before, target);
    } catch (error) {
      // Never retry or copy a raw database with SQLite sidecars. A journal
      // detected above or on entry to backupOriginal stops preparation.
      if (error !== changing) throw error;
      await backupOriginal(target, true);
    }
  }
  verifyDatabase(target, true);
  return true;
}

async function prepare() {
  const mask = '${OPEN_CODE_SQLITE_MASK}';
  const needsMask = stat(mask);
  if (operation === 'prepare') {
    directory(dirname(local));
    if (files(local).some(Boolean)) throw invalid;
    if (!await captureOriginal(local)) {
      closeSync(openSync(local, createFlags, 0o600));
      const empty = new DatabaseSync(local);
      try { empty.exec('PRAGMA user_version=0'); }
      finally { empty.close(); }
      verifyDatabase(local, true);
    }
  } else if (!needsMask) {
    directory(dirname(local));
    verifyDatabase(local, false);
  }
  if (needsMask) {
    // Unlink seed files through OverlayFS, which can create kernel whiteouts
    // without granting the helper device creation privileges.
    for (const suffix of suffixes) unlinkSync(join(mask, 'opencode.db' + suffix));
  }
}

async function compare() {
  directory(dirname(local));
  const taskFiles = files(local);
  if (!taskFiles[0]) throw invalid;
  const snapshot = join(mkdtempSync('${OPEN_CODE_RUNTIME}/comparison-'), 'opencode.db');
  const hasOriginal = await captureOriginal(snapshot);
  const db = new DatabaseSync(':memory:');
  sqliteReadSettings(db);
  const attach = (name, file, options) => db.prepare('ATTACH DATABASE ? AS ' + name).run(pathToFileURL(file).href + '?' + options);
  if (hasOriginal) attach('original', snapshot, 'mode=ro&immutable=1');
  attach('task', local, taskFiles.slice(1).some(entry => entry && entry.size !== 0n) ? 'mode=ro' : 'mode=ro&immutable=1');
  db.exec('PRAGMA query_only=ON; BEGIN');
  const tables = [
    ['account', ['id'], ['access_token', 'refresh_token', 'token_expiry']],
    ['control_account', ['email', 'url'], ['access_token', 'refresh_token', 'token_expiry']],
    ['credential', ['id'], ['value']],
  ];
  const affected = [];
  const counts = tables.map(([table, key, value]) => {
    const task = 'task.' + table;
    if (!hasOriginal) return db.prepare('SELECT count(*) AS total FROM ' + task).get().total;
    const original = 'original.' + table;
    const match = key.map(column => 'o.' + column + ' IS t.' + column).join(' AND ');
    const unchanged = value.map(column => 'o.' + column + ' IS t.' + column).join(' AND ');
    const changedOriginal = ' FROM ' + original + ' o WHERE NOT EXISTS' +
      ' (SELECT 1 FROM ' + task + ' t WHERE ' + match + ' AND ' + unchanged + ')';
    const total = db.prepare(
      'SELECT (SELECT count(*)' + changedOriginal + ') +' +
      ' (SELECT count(*) FROM ' + task + ' t WHERE NOT EXISTS' +
      ' (SELECT 1 FROM ' + original + ' o WHERE ' + match + ')) AS total'
    ).get().total;
    if (total === 0) return total;

    const connection = table === 'credential';
    const label = connection ? 'o.label' : 'o.email';
    const provider = connection ? 'o.integration_id' : 'NULL';
    const metadata = connection ? [label, provider] : [label];
    const secretFields = connection
      ? ['key', 'access', 'refresh'].map(field => "json_extract(CASE WHEN json_valid(o.value) THEN o.value END, '$." + field + "')")
      : ['o.access_token', 'o.refresh_token'];
    // A user can paste a secret into a public field. Reject known credentials
    // in that row inside SQLite before selecting either metadata column.
    const privateLabel = secretFields.flatMap(secret => metadata.map(field =>
      '(' + field + ' = ' + secret + ' OR (length(' + secret + ') >= 8 AND instr(' + field + ', ' + secret + ') > 0))'
    )).join(' OR ');
    const validLabel = 'typeof(' + label + ") = 'text' AND length(CAST(" + label + ' AS BLOB)) BETWEEN 1 AND 256';
    const validProvider = connection
      ? " AND json_valid(o.value) AND typeof(o.integration_id) = 'text' AND length(CAST(o.integration_id AS BLOB)) BETWEEN 1 AND 64"
      : '';
    const rows = db.prepare('SELECT ' + provider + ' AS provider, ' + label + ' AS label' + changedOriginal +
      ' AND ' + validLabel + validProvider + ' AND NOT COALESCE((' + privateLabel + '), 0)' +
      ' ORDER BY provider COLLATE BINARY, label COLLATE BINARY LIMIT ?').all(${maxAffectedAccounts} - affected.length);
    for (const row of rows) {
      affected.push(connection ? { kind: table, provider: row.provider, label: row.label } : { kind: table, label: row.label });
    }
    return total;
  });
  db.close();
  return JSON.stringify({ counts, affected });
}

try {
  if (operation === 'compare') {
    console.log(await compare());
  } else {
    await prepare();
    console.log('ready');
  }
} catch (error) {
  console.log(error === changing || error === journal ? 'changing' : 'unverified');
}
`;

export function openCodeWriteDataError(kind: 'mount' | 'changing' | 'unverified') {
  switch (kind) {
    case 'mount':
      return openCodeWriteRuntimeError('Bubblewrap could not mount the private overlay or read-only source for OpenCode SQLite.');
    case 'changing':
      return openCodeWriteRuntimeError('The original OpenCode SQLite database is changing or has a rollback journal.',
        'Wait for OpenCode to finish writing or close it normally before retrying.');
    case 'unverified':
      return openCodeWriteRuntimeError('The private OpenCode SQLite copy could not be created or verified.',
        'Check that the native SQLite database is healthy and private storage is available.');
  }
}

async function inspectData(
  operation: 'prepare' | 'check' | 'compare', bwrap: string, args: readonly string[],
): Promise<string> {
  let stdout;
  let stderr;
  try {
    ({ stdout, stderr } = await exec(bwrap, [
      ...args,
      '--ro-bind', realpathSync(process.execPath), helperPath,
      '--remount-ro', '/',
      '--chdir', OPEN_CODE_RUNTIME, '--',
      '/bin/sh', '-c', 'printf "sqlite-helper\\n"; exec "$@"', 'sqlite-helper',
      helperPath, '--disable-warning=ExperimentalWarning', '--input-type=module', '-e', dataCommand,
      operation, `${OPEN_CODE_ORIGINAL_DATA}/opencode.db`, OPEN_CODE_DATABASE,
    ], {
      cwd: '/',
      env: { HOME: `${OPEN_CODE_RUNTIME}/home`, TMPDIR: OPEN_CODE_RUNTIME, LANG: 'C' },
      timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 16_384,
    }));
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stdout?: string };
    throw openCodeWriteDataError(failure.stdout === '' &&
      (typeof failure.code === 'number' || failure.code === 'ENOENT') ? 'mount' : 'unverified');
  }
  if (stderr || !stdout.startsWith(helperStarted) || !stdout.endsWith('\n')) throw openCodeWriteDataError('unverified');
  const output = stdout.slice(helperStarted.length, -1);
  if (!output || output.includes('\n')) throw openCodeWriteDataError('unverified');
  return output;
}

export async function prepareOpenCodeWriteData(
  bwrap: string, args: readonly string[], fresh: boolean,
): Promise<void> {
  const output = await inspectData(fresh ? 'prepare' : 'check', bwrap, args);
  if (output !== 'ready') throw openCodeWriteDataError(output === 'changing' ? 'changing' : 'unverified');
}

export async function compareOpenCodeWriteCredentials(
  bwrap: string, args: readonly string[], processesVerified: boolean,
): Promise<OpenCodeCredentialCheck> {
  if (!processesVerified) return failedCheck;
  try {
    const output = z.object({ counts: z.tuple([count, count, count]), affected: z.array(z.unknown()).max(maxAffectedAccounts) })
      .strict().parse(JSON.parse(await inspectData('compare', bwrap, args)));
    const [accounts, controlAccounts, providerCredentials] = output.counts;
    const total = accounts + controlAccounts + providerCredentials;
    if (total === 0) return { status: 'unchanged' };
    const affectedAccounts = output.affected.flatMap(row => {
      const parsed = affectedAccount.safeParse(row);
      if (!parsed.success) return [];
      const { data } = parsed;
      if (redactDiagnostic(data.label) !== data.label ||
          (data.kind === 'credential' && redactDiagnostic(data.provider) !== data.provider)) return [];
      return [data];
    });
    const unidentified = total - affectedAccounts.length;
    if (!Number.isSafeInteger(total) || unidentified < 0) return failedCheck;
    const identificationNotice = accounts + controlAccounts > 0
      ? unidentified ? hiddenAndLegacyAccounts : legacyAccounts
      : unidentified ? hiddenAccounts : undefined;
    return {
      status: 'changed', accounts, controlAccounts, providerCredentials, affectedAccounts, unidentified,
      ...(identificationNotice ? { identificationNotice } : {}),
      message: credentialsChanged,
    };
  } catch {
    return failedCheck;
  }
}
