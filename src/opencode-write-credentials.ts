import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { promisify } from 'node:util';
import { z } from 'zod';
import { OPEN_CODE_DATABASE, OPEN_CODE_ORIGINAL_DATA, OPEN_CODE_RUNTIME, openCodeWriteRuntimeError } from './opencode-write-sandbox.js';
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
    // Older counts-only snapshots still load.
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

// In Bubblewrap the helper has no project mount, network or inherited environment.
const dataCommand = String.raw`
import { closeSync, lstatSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const [operation, original, local] = process.argv.slice(1);
const suffixes = ['', '-wal', '-shm', '-journal'];
const changing = new Error();
const invalid = new Error();
const uid = process.getuid && BigInt(process.getuid());
process.umask(0o077);

function stat(file) {
  return lstatSync(file, { bigint: true, throwIfNoEntry: false });
}

function safeFile(info) {
  if (!info.isFile() || info.nlink !== 1n || (uid !== undefined && (info.uid !== uid || (info.mode & 0o022n) !== 0n))) throw invalid;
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
  if (!info?.isDirectory() || (uid !== undefined && (info.uid !== uid || (info.mode & 0o022n) !== 0n))) throw invalid;
  return info;
}

function originalState() {
  if (!process.env.BG_OPENCODE_SOURCE_IDENTITY) return [];
  const info = directory(dirname(original));
  if (info.dev + ':' + info.ino !== process.env.BG_OPENCODE_SOURCE_IDENTITY) throw invalid;
  const entries = files(original);
  const [main, wal, shm, journal] = entries;
  if (journal || Boolean(wal) !== Boolean(shm) || (!main && wal)) throw changing;
  return entries;
}

function sameFile(left, right) {
  return left?.dev === right?.dev && left?.ino === right?.ino;
}

function sameBytes(left, right) {
  return sameFile(left, right) && left?.size === right?.size &&
    left?.mtimeNs === right?.mtimeNs && left?.ctimeNs === right?.ctimeNs;
}

function sqliteReadSettings(db) {
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA busy_timeout=250');
}

function attach(db, name, file, immutable) {
  const uri = pathToFileURL(file).href + '?mode=ro' + (immutable ? '&immutable=1' : '');
  db.prepare('ATTACH DATABASE ? AS ' + name).run(uri);
}

function verifyOriginal(before) {
  const after = originalState();
  // A closed WAL-mode database cannot create shared memory on a read-only mount.
  // Immutable reads are accepted only if the file stayed quiet without sidecars.
  if (before[1] ? before.some((entry, i) => !sameFile(entry, after[i])) :
      after.slice(1).some(Boolean) || !sameBytes(before[0], after[0])) throw changing;
}

function verifyDatabase(db, name) {
  const rows = db.prepare('PRAGMA ' + name + '.integrity_check(1)').all();
  if (rows.length !== 1 || rows[0].integrity_check !== 'ok') throw invalid;
}

const quoted = name => '"' + name.replaceAll('"', '""') + '"';
const seedTables = new Set(['account', 'account_state', 'control_account', 'credential', 'migration']);
const schemaStatements = {
  table: /^CREATE TABLE\s/i,
  index: /^CREATE (?:UNIQUE )?INDEX\s/i,
  view: /^CREATE VIEW\s/i,
  trigger: /^CREATE TRIGGER\s/i,
};

function prepare() {
  const initial = originalState();
  if (files(local).some(Boolean)) throw invalid;
  closeSync(openSync(local, 'wx', 0o600));
  const current = originalState();
  // A writer can create the WAL pair before we attach. If the main file
  // stayed unchanged, use SQLite's live WAL snapshot instead of an immutable read.
  const before = !initial[1] && current[1] && sameBytes(initial[0], current[0]) ? current : initial;
  const db = new DatabaseSync(local, { enableForeignKeyConstraints: false });
  try {
    sqliteReadSettings(db);
    if (before[0]) attach(db, 'original', original, !before[1]);
    db.exec('BEGIN');
    if (before[0]) {
      const schema = db.prepare("SELECT type, name, sql FROM original.sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' ORDER BY rowid").all();
      if (schema.some(row => !Object.hasOwn(schemaStatements, row.type) || !schemaStatements[row.type].test(row.sql))) throw invalid;
      for (const row of schema) if (row.type === 'table') db.prepare(row.sql).run();
      for (const { type, name } of schema) {
        if (type !== 'table' || !seedTables.has(name)) continue;
        const table = quoted(name);
        const columns = db.prepare('PRAGMA main.table_xinfo(' + table + ')').all()
          .filter(column => column.hidden === 0).map(column => quoted(column.name)).join(', ');
        db.exec('INSERT INTO main.' + table + ' (' + columns + ') SELECT ' + columns + ' FROM original.' + table);
      }
      // Install triggers only after seeding, so copied rows cannot populate other tables.
      for (const row of schema) if (row.type !== 'table') db.prepare(row.sql).run();
      for (const pragma of ['user_version', 'application_id']) {
        const value = db.prepare('PRAGMA original.' + pragma).get()[pragma];
        db.exec('PRAGMA main.' + pragma + '=' + value);
      }
    }
    verifyDatabase(db, 'main');
    verifyOriginal(before);
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

function compare(db) {
  const before = originalState();
  const hasOriginal = !!before[0];
  if (hasOriginal) attach(db, 'original', original, !before[1]);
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
  verifyOriginal(before);
  return JSON.stringify({ counts, affected });
}

try {
  directory(dirname(local));
  if (operation === 'prepare') {
    prepare();
    console.log('ready');
  } else {
    const taskFiles = files(local);
    if (!taskFiles[0] || taskFiles[3]) throw invalid;
    const db = new DatabaseSync(':memory:');
    try {
      sqliteReadSettings(db);
      attach(db, 'task', local, !taskFiles.slice(1).some(entry => entry && entry.size !== 0n));
      if (operation === 'compare') console.log(compare(db));
      else {
        verifyDatabase(db, 'task');
        console.log('ready');
      }
    } finally {
      db.close();
    }
  }
} catch (error) {
  console.log(error === changing || [5, 6, 8, 14].includes(error.errcode & 255) ? 'changing' : 'unverified');
}
`;

export function openCodeWriteDataError(kind: 'mount' | 'changing' | 'unverified') {
  switch (kind) {
    case 'mount':
      return openCodeWriteRuntimeError('Bubblewrap could not mount the private data directory or read-only source for OpenCode SQLite, or set up the contained working directory.',
        'Check Linux Bubblewrap support and permissions on the working directory and private storage.');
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
    const node = ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', dataCommand,
      operation, `${OPEN_CODE_ORIGINAL_DATA}/opencode.db`, OPEN_CODE_DATABASE];
    ({ stdout, stderr } = await exec(bwrap, [
      ...args, '--ro-bind', realpathSync(process.execPath), helperPath, '--remount-ro', '/',
      '--chdir', OPEN_CODE_RUNTIME, '--', '/bin/sh', '-c', 'printf "sqlite-helper\\n"; exec "$@"', 'sqlite-helper',
      helperPath, ...node,
    ], {
      cwd: '/',
      env: { HOME: `${OPEN_CODE_RUNTIME}/home`, TMPDIR: OPEN_CODE_RUNTIME, LANG: 'C' },
      timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 16_384, windowsHide: true,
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
