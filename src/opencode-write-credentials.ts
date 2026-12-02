import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { promisify } from 'node:util';
import { z } from 'zod';
import { OPEN_CODE_DATABASE, OPEN_CODE_ORIGINAL_DATA, OPEN_CODE_RUNTIME } from './opencode-write-sandbox.js';
import { redactDiagnostic } from './subprocess.js';

const exec = promisify(execFile);
const helperPath = `${OPEN_CODE_RUNTIME}/node`;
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
import { closeSync, lstatSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const [operation, original, local] = process.argv.slice(1);
const suffixes = ['', '-wal', '-shm', '-journal'];
function snapshot(database) {
  return suffixes.map(suffix => {
    let info;
    try { info = lstatSync(database + suffix, { bigint: true }); }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    if (!info.isFile() || info.nlink !== 1n || info.uid !== BigInt(process.getuid()) || (info.mode & 0o022n) !== 0n) {
      throw new Error('Unsafe SQLite file');
    }
    return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs];
  });
}

function assertStable(before, after) {
  if (before.some((file, i) => String(file) !== String(after[i]))) {
    throw new Error('Original SQLite files changed during observation');
  }
}

if (operation === 'check') {
  if (!snapshot(local)[0]) throw new Error('Missing task SQLite store');
} else if (operation === 'prepare') {
  const before = snapshot(original);
  if (!before[0] && before.slice(1).some(Boolean)) throw new Error('Incomplete original SQLite store');
  // O_RDWR in the merged mount requests kernel copy-up. Never read, write or
  // transfer database bytes in userspace. Reserve missing sidecar names too.
  for (const [i, suffix] of suffixes.entries()) {
    closeSync(openSync(local + suffix, before[i] ? 'r+' : 'wx', 0o600));
  }
  assertStable(before, snapshot(original));
} else {
  const before = snapshot(original);
  if (!before[0] && before.slice(1).some(Boolean)) throw new Error('Incomplete original SQLite store');
  snapshot(local);
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA busy_timeout=250');
  const attach = (name, file, options) => db.prepare('ATTACH DATABASE ? AS ' + name).run('file:' + file + '?' + options);
  if (before[0]) {
    // SQLite needs writable SHM or existing usable WAL/SHM when reading live
    // WAL. For a checkpointed original, immutable avoids creating sidecars.
    // In that case also reject any original file change across the read.
    const live = before[1]?.[2] > 0n || before[3]?.[2] > 0n;
    attach('original', original, live ? 'mode=ro' : 'mode=ro&immutable=1');
  }
  attach('task', local, 'mode=ro');
  db.exec('PRAGMA query_only=ON; BEGIN');
  const tables = [
    ['account', ['id'], ['access_token', 'refresh_token', 'token_expiry']],
    ['control_account', ['email', 'url'], ['access_token', 'refresh_token', 'token_expiry']],
    ['credential', ['id'], ['value']],
  ];
  const affected = [];
  const counts = tables.map(([table, key, value]) => {
    const task = 'task.' + table;
    if (!before[0]) return db.prepare('SELECT count(*) AS total FROM ' + task).get().total;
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
  assertStable(before, snapshot(original));
  console.log(JSON.stringify({ counts, affected }));
}
`;

async function inspectData(
  operation: 'prepare' | 'check' | 'compare', bwrap: string, args: readonly string[],
): Promise<string> {
  const { stdout } = await exec(bwrap, [
    ...args,
    '--ro-bind', realpathSync(process.execPath), helperPath,
    '--remount-ro', '/',
    '--chdir', OPEN_CODE_RUNTIME, '--',
    helperPath, '--disable-warning=ExperimentalWarning', '--input-type=module', '-e', dataCommand,
    operation, `${OPEN_CODE_ORIGINAL_DATA}/opencode.db`, OPEN_CODE_DATABASE,
  ], {
    cwd: '/',
    env: { HOME: `${OPEN_CODE_RUNTIME}/home`, TMPDIR: OPEN_CODE_RUNTIME, LANG: 'C' },
    timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 16_384,
  });
  return stdout;
}

export async function prepareOpenCodeWriteData(
  bwrap: string, args: readonly string[], fresh: boolean,
): Promise<void> {
  await inspectData(fresh ? 'prepare' : 'check', bwrap, args);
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
