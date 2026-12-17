import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, watch, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { detectBubblewrap } from '../src/linux-executor.js';
import { OpenCodeExecutionAdapter } from '../src/opencode-execution-adapter.js';
import { compareOpenCodeWriteCredentials, prepareOpenCodeWriteData } from '../src/opencode-write-credentials.js';
import { OPEN_CODE_DATABASE, OPEN_CODE_ORIGINAL_DATA, OPEN_CODE_RUNTIME, openCodeSandboxBase, openCodeWriteSandbox } from '../src/opencode-write-sandbox.js';
import { discardFixtureOverlays, fixtureWriteRuntime, requireOpenCodeBwrap, requireOpenCodeOverlay } from './opencode-bwrap-fixture.js';

const detection = detectBubblewrap();
const options = { skip: process.platform !== 'linux', timeout: 20_000 };
const node = realpathSync(process.execPath);
const changing = /original OpenCode SQLite database is changing or has a rollback journal/;
const unverified = /private OpenCode SQLite copy could not be created or verified/;
const badMount = /Bubblewrap could not mount the private data directory or read-only source for OpenCode SQLite/;
const fixtureSecret = 'fictional-value-not-for-diagnostics';

// Pause the helper at file creation or after SQLite establishes its read transaction.
const observeHelper = `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import sqlite from 'node:sqlite';
import { syncBuiltinESMExports } from 'node:module';

const [operation, source, target] = process.argv.slice(1);
const control = ${JSON.stringify(OPEN_CODE_RUNTIME + '/instrument')};
const mode = fs.readFileSync(control + '/mode', 'utf8');
const event = value => fs.appendFileSync(control + '/events', value + '\\n');
const exchange = phase => {
  fs.writeFileSync(control + '/command', phase);
  assert.equal(fs.readFileSync(control + '/ack', 'utf8'), 'done');
  event('confirmed:' + phase);
};

const Database = sqlite.DatabaseSync;
const open = fs.openSync;
fs.openSync = function(file, flags, ...args) {
  const fd = open(file, flags, ...args);
  if (operation === 'prepare' && file === target && flags === 'wx') {
    event('private-create');
    if (mode === 'during-copy') exchange('copy');
    if (mode === 'corrupt-copy' || mode === 'unsafe-cleanup') {
      fs.writeSync(fd, Buffer.from('invalid-header'), 0, 14, 0);
    }
    if (mode === 'corrupt-backup') {
      const db = new Database(target);
      db.exec('CREATE TABLE damaged (value); INSERT INTO damaged VALUES (1)');
      const { rootpage } = db.prepare("SELECT rootpage FROM sqlite_schema WHERE name = 'damaged'").get();
      const { page_size } = db.prepare('PRAGMA page_size').get();
      db.close();
      fs.writeSync(fd, Buffer.from([0]), 0, 1, (rootpage - 1) * page_size);
    }
    if (mode === 'unsafe-cleanup') fs.symlinkSync(source, target + '-shm');
    if (mode === 'timeout') {
      fs.writeFileSync(target + '-journal', 'partial fixture');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
  }
  return fd;
};

const prepare = Database.prototype.prepare;
Database.prototype.prepare = function(sql, ...args) {
  const statement = prepare.call(this, sql, ...args);
  if (operation !== 'prepare' || mode !== 'during-backup' || !sql.includes('FROM original.sqlite_schema')) return statement;
  const all = statement.all.bind(statement);
  statement.all = (...args) => {
    const rows = all(...args);
    for (const suffix of ['', '-wal', '-shm']) {
      const fds = fs.readdirSync('/proc/self/fd').filter(fd => {
        try { return fs.readlinkSync('/proc/self/fd/' + fd) === source + suffix; }
        catch { return false; }
      });
      assert.ok(fds.length > 0);
      for (const fd of fds) {
        const flags = fs.readFileSync('/proc/self/fdinfo/' + fd, 'utf8').match(/^flags:\\s+(\\d+)/m)[1];
        assert.equal(parseInt(flags, 8) & 3, 0);
      }
    }
    const mappings = fs.readFileSync('/proc/self/maps', 'utf8').split('\\n').filter(line => line.endsWith(source + '-shm'));
    assert.ok(mappings.length && mappings.every(line => / r--s /.test(line)));
    event('source-read-only');
    exchange('backup');
    return rows;
  };
  return statement;
};
if (mode === 'unexpected-output') process.stderr.write('fictional-value-not-for-diagnostics\\n');
syncBuiltinESMExports();
`;

const writerCommand = `
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
const [database, control, phase, action, secret] = process.argv.slice(1);
assert.equal(readFileSync(control + '/command', 'utf8'), phase);
const db = new DatabaseSync(database);
db.exec('PRAGMA wal_autocheckpoint=0; BEGIN IMMEDIATE; UPDATE state SET value = value + 1;');
if (action !== 'credential') db.exec('UPDATE account SET token_expiry = token_expiry + 1');
if (action === 'credential') {
  db.prepare('INSERT INTO credential VALUES (?,?,?,?)')
    .run('fixture', 'openai', 'Fixture connection', JSON.stringify({ key: secret }));
}
if (action !== 'journal') db.exec('COMMIT');
if (action === 'close') db.close();
writeFileSync(control + '/ack', 'done');
process.stdin.resume();
process.stdin.on('end', () => { if (db.isOpen) db.close(); });
`;

const cliFixture = `
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
const [original, command] = process.argv.slice(1);
if (existsSync(original) || existsSync(${JSON.stringify(OPEN_CODE_ORIGINAL_DATA)})) process.exit(1);
if (command === '--version') {
  console.log('opencode v2.4.3');
} else if (command === 'debug') {
  const directory = process.env.XDG_CONFIG_HOME + '/opencode';
  const file = directory + '/opencode.json';
  console.log(JSON.stringify([
    { type: 'directory', path: directory },
    { type: 'document', path: file, info: JSON.parse(readFileSync(file, 'utf8')) },
    { type: 'document', info: JSON.parse(process.env.OPENCODE_CONFIG_CONTENT) },
  ]));
} else if (command === 'session') {
  const db = new DatabaseSync(${JSON.stringify(OPEN_CODE_DATABASE)});
  const sessions = db.prepare("SELECT name FROM sqlite_schema WHERE name = 'fixture_session'").get()
    ? db.prepare('SELECT id FROM fixture_session').all().map(({ id }) => ({ id, directory: process.cwd() })) : [];
  db.close();
  console.log(JSON.stringify(sessions));
} else if (command === 'run') {
  for await (const _ of process.stdin) { /* consume fixture prompt */ }
  const db = new DatabaseSync(${JSON.stringify(OPEN_CODE_DATABASE)});
  if (db.prepare("SELECT name FROM sqlite_schema WHERE name = 'session_v2'").get() &&
      db.prepare('SELECT count(*) AS total FROM session_v2').get().total !== 0) process.exit(1);
  db.close();
  console.log(JSON.stringify({ type: 'step_finish', sessionID: 'ses_fixture', part: { type: 'step-finish' } }));
} else {
  process.exitCode = 1;
}
`;

function fixture(t: TestContext, mode: string) {
  if (!requireOpenCodeBwrap(t, detection)) return;
  const bwrap = detection.path!;
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'bg-sqlite-preparation-')));
  const data = path.join(root, 'private-native-path');
  const lower = path.join(data, 'opencode');
  const original = path.join(lower, 'opencode.db');
  const copy = path.join(root, 'copy');
  const config = path.join(root, 'config');
  const state = path.join(root, 'state');
  const control = path.join(root, 'instrument');
  const env = { XDG_DATA_HOME: data };
  mkdirSync(state, { mode: 0o700 });
  const runtime = fixtureWriteRuntime(state);
  const layer = path.join(state, 'opencode-data', runtime.key);
  const privateDB = path.join(layer, 'data', 'opencode', 'opencode.db');
  const marker = path.join(layer, 'minimal-v1');
  const writers: ChildProcess[] = [];
  const releases = new Set<() => void>();
  t.after(async () => {
    for (const child of writers) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
    for (const release of releases) release();
    discardFixtureOverlays(state);
    rmSync(root, { recursive: true, force: true });
  });
  for (const directory of [lower, copy, config, control]) mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(control, 'preload.mjs'), observeHelper);
  writeFileSync(path.join(control, 'mode'), mode);
  writeFileSync(path.join(control, 'events'), '');
  const wrapped = path.join(root, 'observe-bwrap');
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const wrapScript = path.join(root, 'wrap.mjs');
  writeFileSync(wrapped, `#!/bin/sh
if [ "$1" = "--json-status-fd" ]; then exec ${quote(bwrap)} "$@"; fi
exec ${quote(node)} ${quote(wrapScript)} "$@"
`, { mode: 0o700 });
  writeFileSync(wrapScript, `
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const script = args.indexOf('--input-type=module');
const operation = args[script + 3];
const control = ${JSON.stringify(control)};
const mode = readFileSync(control + '/mode', 'utf8');
const mount = ${JSON.stringify(OPEN_CODE_RUNTIME + '/instrument')};
if (script !== -1 && ['prepare', 'check', 'compare'].includes(operation)) {
  args.splice(script, 0, '--import', mount + '/preload.mjs');
  args.splice(args.indexOf('--remount-ro'), 0, '--bind', control, mount);
  if (mode === 'mount-failure') {
    args.splice(args.indexOf('--remount-ro'), 0, '--ro-bind', control + '/missing', mount + '/missing');
  }
}
if (args.at(-1) === '/bin/true' && args.includes(${JSON.stringify(OPEN_CODE_RUNTIME)})) {
  if (mode === 'probe-failure') {
    args.splice(args.indexOf('--remount-ro'), 0, '--ro-bind', control + '/missing', mount + '/missing');
  } else if (mode === 'cancel-at-probe') {
    writeFileSync(control + '/probe-entered', '');
    const until = Date.now() + 4000;
    const wait = new Int32Array(new SharedArrayBuffer(4));
    while (!existsSync(control + '/resume-probe') && Date.now() < until) Atomics.wait(wait, 0, 0, 25);
  }
}
const result = spawnSync(${JSON.stringify(bwrap)}, args, { stdio: 'inherit', timeout: 10_000 });
process.exitCode = result.status ?? 1;
`);
  const sandbox = () => openCodeWriteSandbox(copy, '/bin/true', config, { ...env }, runtime);
  return {
    original, privateDB, marker, bwrap, control, layer, sandbox,
    setMode: (value: string) => writeFileSync(path.join(control, 'mode'), value),
    events: () => readFileSync(path.join(control, 'events'), 'utf8').trim().split('\n').filter(Boolean),
    acquire() {
      const release = runtime.acquire();
      releases.add(release);
      return () => { release(); releases.delete(release); };
    },
    writer(phase: 'copy' | 'backup' | 'runtime', action: 'hold' | 'close' | 'journal' | 'credential') {
      const pipes = spawnSync('/usr/bin/mkfifo', [path.join(control, 'command'), path.join(control, 'ack')], { timeout: 5000 });
      assert.equal(pipes.status, 0);
      const child = spawn(node, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e',
        writerCommand, original, control, phase, action, fixtureSecret], { stdio: ['pipe', 'ignore', 'inherit'] });
      writers.push(child);
      return async () => {
        const ended = once(child, 'exit');
        child.stdin!.end();
        assert.deepEqual(await ended, [0, null]);
      };
    },
    async prepare(sandboxArgs = sandbox()) {
      await prepareOpenCodeWriteData(wrapped, sandboxArgs.dataArgs, sandboxArgs.fresh);
      if (sandboxArgs.fresh) sandboxArgs.markReady();
      return sandboxArgs;
    },
    execute(signal?: AbortSignal, resume = false) {
      return new OpenCodeExecutionAdapter({
        executable: node, env, bwrapPath: wrapped,
        prefixArgs: ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', cliFixture, '--', original],
      }).execute({
        taskId: 'sqlite-fixture', mode: 'write', role: 'implementer', workingDirectory: copy, prompt: 'fixture',
        ...(resume ? { session: { id: 'ses_fixture' } } : {}),
      }, { writeRuntime: runtime, signal });
    },
  };
}

function seed(filename: string, wal = true) {
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA journal_mode=${wal ? 'WAL' : 'DELETE'};
    PRAGMA wal_autocheckpoint=0;
    CREATE TABLE state (value INTEGER);
    INSERT INTO state VALUES (1);
    CREATE TABLE payload (bytes BLOB);
    INSERT INTO payload VALUES (zeroblob(1048576));
    CREATE TABLE account (id, email, access_token, refresh_token, token_expiry);
    INSERT INTO account VALUES ('fixture', 'fixture@example.test', 'synthetic-access', 'synthetic-refresh', 1);
    CREATE TABLE control_account (email, url, access_token, refresh_token, token_expiry);
    CREATE TABLE credential (id, integration_id, label, value);
    CREATE TABLE session_v2 (id TEXT);
    INSERT INTO session_v2 VALUES ('foreign-fixture-session');
  `);
  if (wal) db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  return db;
}

function assertDatabase(filename: string, expiry: number) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    assert.deepEqual(db.prepare('PRAGMA integrity_check').all().map(row => row.integrity_check), ['ok']);
    assert.equal(db.prepare('SELECT token_expiry FROM account').get()?.token_expiry, expiry);
    for (const table of ['state', 'payload', 'session_v2']) {
      assert.equal(db.prepare(`SELECT count(*) AS total FROM ${table}`).get()?.total, 0, table);
    }
  } finally {
    db.close();
  }
}

function refusal(reason: RegExp, original: string, privateDB: string, code = 'OPENCODE_WRITE_RUNTIME_UNAVAILABLE') {
  return (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal((error as NodeJS.ErrnoException).code, code);
    assert.match(error.message, reason);
    const rendered = JSON.stringify(error, Object.getOwnPropertyNames(error));
    for (const privateValue of [fixtureSecret, original, privateDB, 'invalid-header', 'bwrap:', 'SQLITE_', 'stderr', 'sha256']) {
      assert.ok(!rendered.includes(privateValue), 'the failure exposes only the public reason');
    }
    return true;
  };
}

function sqliteFiles(database: string) {
  return ['', '-wal', '-shm', '-journal'].map(suffix => {
    const file = database + suffix;
    return existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : null;
  });
}

function assertSourceUnchanged(database: string, before: ReturnType<typeof sqliteFiles>) {
  assert.ok(sqliteFiles(database).every((file, index) => file === before[index]),
    'the original database and sidecars must remain byte-for-byte unchanged');
}

test('SQLite preparation pins committed WAL credentials while a different process commits', options, async t => {
  const env = fixture(t, 'during-backup');
  if (!env) return;
  const release = env.acquire();
  try {
    const original = seed(env.original);
    try {
      const checkpoint = readFileSync(env.original);
      original.exec('UPDATE account SET token_expiry = 50');
      assert.deepEqual(readFileSync(env.original), checkpoint, 'the new row exists only in the WAL');
      assert.ok(existsSync(env.original + '-shm'));
      const done = env.writer('backup', 'hold');
      try { await env.prepare(); }
      catch { assert.fail(`WAL preparation was refused; helper events: ${env.events().join(', ')}`); }
      assert.deepEqual(env.events(), ['private-create', 'source-read-only', 'confirmed:backup']);
      await done();
      assert.equal(original.prepare('SELECT min(value) AS value FROM state').get()?.value, 2);
      assert.equal(original.prepare('SELECT token_expiry FROM account').get()?.token_expiry, 51);
      assertDatabase(env.privateDB, 50);
      assert.ok(existsSync(env.marker));
    } finally { original.close(); }
  } finally { release(); }
});

test('SQLite preparation seeds only credentials from a closed checkpointed WAL database', options, async t => {
  const env = fixture(t, 'observe');
  if (!env) return;
  seed(env.original).close();
  const originalBytes = readFileSync(env.original);
  assert.equal(originalBytes[18], 2, 'the file retains its WAL header after the last connection closes');
  assert.equal(originalBytes[19], 2);
  for (const suffix of ['-wal', '-shm', '-journal']) assert.ok(!existsSync(env.original + suffix));
  const release = env.acquire();
  try {
    const layer = await env.prepare();
    assert.ok(readFileSync(env.privateDB).length < originalBytes.length / 4);
    assert.ok(!readFileSync(env.privateDB).includes('foreign-fixture-session'));
    assert.deepEqual(readFileSync(env.original), originalBytes);
    assert.deepEqual(readdirSync(path.dirname(env.privateDB)), ['opencode.db']);
    assert.deepEqual(env.events(), ['private-create']);
    assert.deepEqual(await compareOpenCodeWriteCredentials(env.bwrap, layer.comparisonArgs, true), { status: 'unchanged' });
    assertDatabase(env.privateDB, 1);
    for (const suffix of ['-wal', '-shm', '-journal']) assert.ok(!existsSync(env.original + suffix));
    assert.ok(existsSync(env.marker));
  } finally { release(); }
});

test('SQLite preparation initializes a private first-use store only if all original names are absent', options, async t => {
  const env = fixture(t, 'observe');
  if (!env) return;
  const release = env.acquire();
  try {
    await env.prepare();
    assert.deepEqual(env.events(), ['private-create']);
    assert.deepEqual(readdirSync(path.dirname(env.privateDB)), ['opencode.db']);
    assert.deepEqual(readdirSync(path.dirname(env.original)), []);
    const db = new DatabaseSync(env.privateDB, { readOnly: true });
    try {
      assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
      assert.equal(db.prepare('SELECT count(*) AS total FROM sqlite_schema').get()?.total, 0);
    } finally { db.close(); }
  } finally { release(); }
});

test('SQLite preparation refuses an isolated sidecar without falling back to a raw copy', options, async t => {
  const env = fixture(t, 'observe');
  if (!env) return;
  seed(env.original).close();
  writeFileSync(env.original + '-wal', '', { mode: 0o600 });
  const release = env.acquire();
  try {
    await assert.rejects(env.prepare(), refusal(changing, env.original, env.privateDB));
    assert.deepEqual(env.events(), []);
    assert.ok(!existsSync(env.privateDB));
    assert.ok(!existsSync(env.marker));
  } finally { release(); }
});

test('SQLite preparation takes a WAL snapshot when sidecars appear before attachment', options, async t => {
  const env = fixture(t, 'during-copy');
  if (!env) return;
  seed(env.original).close();
  const done = env.writer('copy', 'hold');
  assert.equal((await env.execute()).status, 'completed');
  assert.deepEqual(env.events(), ['private-create', 'confirmed:copy']);
  assertDatabase(env.privateDB, 2);
  assert.ok(existsSync(env.marker));
  await done();
});

test('SQLite preparation refuses a checkpoint changed during an immutable read', options, async t => {
  const env = fixture(t, 'during-copy');
  if (!env) return;
  seed(env.original).close();
  const done = env.writer('copy', 'close');
  await assert.rejects(env.execute(), refusal(changing, env.original, env.privateDB));
  assert.deepEqual(env.events(), ['private-create', 'confirmed:copy']);
  await done();
  const original = new DatabaseSync(env.original, { readOnly: true });
  try { assert.equal(original.prepare('SELECT token_expiry FROM account').get()?.token_expiry, 2); }
  finally { original.close(); }
  assert.ok(!existsSync(env.privateDB));
  assert.ok(!existsSync(env.marker));
});

test('SQLite preparation refuses a rollback journal before copying or attempting recovery', options, async t => {
  const env = fixture(t, 'observe');
  if (!env) return;
  const original = seed(env.original, false);
  try {
    original.exec('BEGIN IMMEDIATE; UPDATE state SET value=4');
    assert.ok(existsSync(env.original + '-journal'));
    const bytes = readFileSync(env.original + '-journal');
    await assert.rejects(env.execute(), refusal(changing, env.original, env.privateDB));
    assert.deepEqual(env.events(), []);
    assert.deepEqual(readFileSync(env.original + '-journal'), bytes);
    assert.ok(!existsSync(env.privateDB));
    assert.ok(!existsSync(env.marker));
  } finally { original.close(); }
});

test('SQLite preparation does not retry when a rollback journal appears during seeding', options, async t => {
  const env = fixture(t, 'during-copy');
  if (!env) return;
  seed(env.original, false).close();
  const done = env.writer('copy', 'journal');
  await assert.rejects(env.execute(), refusal(changing, env.original, env.privateDB));
  assert.deepEqual(env.events(), ['private-create', 'confirmed:copy']);
  assert.ok(!existsSync(env.privateDB));
  assert.ok(!existsSync(env.marker));
  await done();
});

for (const mode of ['mount-failure', 'corrupt-original', 'corrupt-copy', 'corrupt-backup', 'unexpected-output'] as const) {
  test(`SQLite preparation reports a sanitized refusal for ${mode}`, options, async t => {
    const env = fixture(t, mode);
    if (!env) return;
    const original = seed(env.original);
    try {
      if (mode !== 'corrupt-backup') original.close();
      else original.exec('INSERT INTO state VALUES (50)');
      if (mode === 'corrupt-original') writeFileSync(env.original, fixtureSecret);
      await assert.rejects(env.execute(), refusal(mode === 'mount-failure' ? badMount : unverified, env.original, env.privateDB));
      assert.ok(!existsSync(env.marker));
      if (mode === 'corrupt-copy' || mode === 'corrupt-backup') assert.deepEqual(env.events(), ['private-create']);
    } finally { if (original.isOpen) original.close(); }
  });
}

test('Runtime cannot read newly appearing original sidecars and comparison reads current original credentials', options, async t => {
  const env = fixture(t, 'observe');
  if (!env) return;
  seed(env.original).close();
  const release = env.acquire();
  try {
    const layer = await env.prepare();
    const done = env.writer('runtime', 'credential');
    const control = `${OPEN_CODE_RUNTIME}/test-control`;
    const result = spawnSync(env.bwrap, [
      ...layer.args.filter(arg => arg !== '--share-net'), '--ro-bind', node, `${OPEN_CODE_RUNTIME}/test-node`,
      '--bind', env.control, control,
      '--remount-ro', '/', '--', `${OPEN_CODE_RUNTIME}/test-node`, '--disable-warning=ExperimentalWarning',
      '--input-type=module', '-e', `
        import assert from 'node:assert/strict';
        import { existsSync, readFileSync, writeFileSync } from 'node:fs';
        import { DatabaseSync } from 'node:sqlite';
        const [local, original, control] = process.argv.slice(1);
        assert.ok(!existsSync(original));
        const noSidecars = () => {
          for (const suffix of ['-wal', '-shm', '-journal']) assert.ok(!existsSync(local + suffix));
        };
        noSidecars();
        const db = new DatabaseSync(local);
        db.exec("INSERT INTO state VALUES (10)");
        writeFileSync(control + '/command', 'runtime');
        assert.equal(readFileSync(control + '/ack', 'utf8'), 'done');
        assert.equal(db.prepare('SELECT count(*) AS total FROM credential').get().total, 0);
        assert.equal(db.prepare('SELECT count(*) AS total FROM session_v2').get().total, 0);
        db.close();
        noSidecars();
      `, OPEN_CODE_DATABASE, OPEN_CODE_ORIGINAL_DATA, control,
    ], { timeout: 5000, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(existsSync(env.original + '-wal'));
    const resumed = await env.prepare(env.sandbox());
    assert.equal(resumed.fresh, false);
    const check = await compareOpenCodeWriteCredentials(env.bwrap, resumed.comparisonArgs, true);
    assert.equal(check.status, 'changed');
    assert.deepEqual(check.affectedAccounts, [{ kind: 'credential', provider: 'openai', label: 'Fixture connection' }]);
    assert.equal(check.providerCredentials, 1);
    assert.ok(!JSON.stringify(check).includes(fixtureSecret));
    await done();
    assert.ok(!existsSync(env.original + '-wal'));
  } finally { release(); }
});

test('SQLite preparation rollback allows the same runtime to retry after a rollback journal', options, async t => {
  const env = fixture(t, 'observe');
  if (!env) return;
  const original = seed(env.original, false);
  const idle = sqliteFiles(env.original);
  try {
    original.exec('BEGIN IMMEDIATE; UPDATE state SET value=7');
    const active = sqliteFiles(env.original);
    assert.ok(active[3], 'the disposable writer left a live journal');
    await assert.rejects(env.execute(), refusal(changing, env.original, env.privateDB));
    assertSourceUnchanged(env.original, active);
    original.exec('ROLLBACK');
    assert.equal(original.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
    assertSourceUnchanged(env.original, idle);
    assert.ok(!existsSync(env.layer), 'the failed attempt left a task layer');
    assert.equal((await env.execute()).status, 'completed');
    assertDatabase(env.privateDB, 1);
    assertSourceUnchanged(env.original, idle);
  } finally { original.close(); }
});

for (const [mode, reason] of [['corrupt-backup', unverified], ['timeout', unverified], ['probe-failure', badMount]] as const) {
  test(`SQLite preparation rollback removes partial files and permits retry after ${mode}`, options, async t => {
    const env = fixture(t, mode);
    if (!env) return;
    const original = seed(env.original);
    if (mode === 'corrupt-backup') original.exec('INSERT INTO state VALUES (50)');
    else original.close();
    const before = sqliteFiles(env.original);
    try {
      await assert.rejects(env.execute(), refusal(reason, env.original, env.privateDB));
      assertSourceUnchanged(env.original, before);
      assert.deepEqual(env.events(), ['private-create']);
      assert.ok(!existsSync(env.privateDB), 'the failed preparation left a private SQLite file');
      assert.ok(!existsSync(env.layer), 'the failed attempt left a private directory');
      env.setMode('observe');
      assert.equal((await env.execute()).status, 'completed');
      assertDatabase(env.privateDB, 1);
      assertSourceUnchanged(env.original, before);
    } finally { if (original.isOpen) original.close(); }
  });
}

test('SQLite preparation rollback preserves an unexpected link and the original refusal reason', options, async t => {
  const env = fixture(t, 'unsafe-cleanup');
  if (!env) return;
  seed(env.original).close();
  const before = sqliteFiles(env.original);
  await assert.rejects(env.execute(), refusal(
    /Could not roll back the private OpenCode SQLite preparation\. The private OpenCode SQLite copy could not be created or verified/,
    env.original, env.privateDB, 'OPENCODE_WRITE_RUNTIME_CLEANUP_FAILED',
  ));
  assert.equal(readlinkSync(env.privateDB + '-shm') === OPEN_CODE_ORIGINAL_DATA + '/opencode.db', true);
  assert.ok(!existsSync(env.privateDB));
  assert.ok(!existsSync(env.marker));
  await assert.rejects(env.execute(), { code: 'OPENCODE_WRITE_RUNTIME_UNAVAILABLE' });
  assertSourceUnchanged(env.original, before);
});

test('SQLite preparation rollback handles cancellation after the helper and before readiness', options, async t => {
  const env = fixture(t, 'cancel-at-probe');
  if (!env) return;
  seed(env.original).close();
  const before = sqliteFiles(env.original);
  const controller = new AbortController();
  const resumeProbe = path.join(env.control, 'resume-probe');
  let reached = false;
  const watcher = watch(env.control, (_event, file) => {
    if (file !== 'probe-entered' || reached) return;
    reached = true;
    controller.abort(fixtureSecret);
    writeFileSync(resumeProbe, 'continue');
  });
  try {
    const stopped = await env.execute(controller.signal);
    assert.ok(reached, 'the mount probe was reached after the helper');
    assert.equal(stopped.status, 'cancelled');
    assert.deepEqual(stopped.error, { code: 'TASK_CANCELLED', message: 'Task cancelled' });
    assert.ok(!existsSync(env.layer), 'cancellation left private data');
  } finally { watcher.close(); }
  env.setMode('observe');
  assert.equal((await env.execute()).status, 'completed');
  assertSourceUnchanged(env.original, before);
});

test('SQLite preparation refuses legacy resume without modifying the database or whiteout', options, async t => {
  if (!requireOpenCodeOverlay(t, detection)) return;
  const env = fixture(t, 'observe');
  if (!env) return;
  seed(env.original).close();
  const before = sqliteFiles(env.original);
  const upper = path.join(env.layer, 'upper');
  const legacyDB = path.join(upper, 'opencode.db');
  const legacyMarker = path.join(env.layer, 'lower-identity');
  const work = path.join(env.layer, 'work');
  const legacyLower = path.join(env.control, 'legacy-lower');
  for (const directory of [upper, work, legacyLower]) mkdirSync(directory, { mode: 0o700, recursive: true });
  const legacy = seed(legacyDB);
  legacy.exec("UPDATE state SET value=77; CREATE TABLE fixture_session (id); INSERT INTO fixture_session VALUES ('ses_fixture')");
  legacy.close();
  const origin = lstatSync(path.dirname(env.original), { bigint: true });
  writeFileSync(legacyMarker, JSON.stringify([path.dirname(env.original), String(origin.dev), String(origin.ino)]), { mode: 0o600 });
  const oldMarker = readFileSync(legacyMarker);
  writeFileSync(path.join(legacyLower, 'opencode.db-wal'), '', { mode: 0o600 });
  const whiteoutMount = `${OPEN_CODE_RUNTIME}/legacy`;
  const mount = spawnSync(env.bwrap, [
    ...openCodeSandboxBase(), '--overlay-src', legacyLower, '--overlay', upper, work, whiteoutMount,
    '--remount-ro', '/', '--', '/bin/rm', `${whiteoutMount}/opencode.db-wal`,
  ], { timeout: 5000, stdio: 'ignore' });
  assert.equal(mount.status, 0);
  const whiteout = legacyDB + '-wal';
  const originalWhiteout = lstatSync(whiteout);
  assert.ok(originalWhiteout.isCharacterDevice() && originalWhiteout.rdev === 0);
  const checkpoint = createHash('sha256').update(readFileSync(legacyDB)).digest('hex');
  await assert.rejects(env.execute(undefined, true), refusal(/predates the isolated lineage database format/, env.original, legacyDB, 'OPENCODE_LEGACY_DATA'));
  await assert.rejects(env.execute(), { code: 'OPENCODE_LEGACY_DATA' });
  assert.deepEqual(readdirSync(env.layer).sort(), ['lower-identity', 'upper', 'work']);
  assert.deepEqual(readFileSync(legacyMarker), oldMarker);
  assert.equal(createHash('sha256').update(readFileSync(legacyDB)).digest('hex'), checkpoint);
  assert.equal(lstatSync(whiteout).ino, originalWhiteout.ino);
  assert.ok(!existsSync(env.privateDB));
  assertSourceUnchanged(env.original, before);
});
