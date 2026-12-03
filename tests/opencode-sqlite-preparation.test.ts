import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, rmdirSync, watch, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { detectBubblewrap } from '../src/linux-executor.js';
import { OpenCodeExecutionAdapter } from '../src/opencode-execution-adapter.js';
import { compareOpenCodeWriteCredentials, prepareOpenCodeWriteData } from '../src/opencode-write-credentials.js';
import { OPEN_CODE_DATABASE, OPEN_CODE_ORIGINAL_DATA, OPEN_CODE_RUNTIME, openCodeSandboxBase, openCodeWriteSandbox } from '../src/opencode-write-sandbox.js';
import { discardFixtureOverlays, fixtureWriteRuntime, requireOpenCodeOverlay } from './opencode-bwrap-fixture.js';

const detection = detectBubblewrap();
const options = { skip: process.platform !== 'linux', timeout: 20_000 };
const node = realpathSync(process.execPath);
const changing = /original OpenCode SQLite database is changing or has a rollback journal/;
const unverified = /private OpenCode SQLite copy could not be created or verified/;
const badMount = /Bubblewrap could not mount the private overlay or read-only source for OpenCode SQLite/;
const fixtureSecret = 'fictional-value-not-for-diagnostics';

// The preload observes the real helper inside the real namespace. It pauses
// after a private file write or an incremental backup step, until a separate
// host process acknowledges COMMIT. Neither SQLite nor the FS is substituted.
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

sqlite.DatabaseSync = class extends sqlite.DatabaseSync {
  constructor(filename, ...options) {
    if (filename === source) {
      assert.equal(options[0]?.readOnly, true);
      event('source-open');
    }
    super(filename, ...options);
  }
};

// Also let the writer commit during any read-write open of the runtime's
// database by the preparation helper, which used to trigger overlay copy-up.
const open = fs.openSync;
fs.openSync = function(file, flags, ...args) {
  const fd = open(file, flags, ...args);
  if (mode === 'during-backup' && operation === 'prepare' && file === target && flags === 'r+') {
    event('read-write-open');
    exchange('backup');
  }
  return fd;
};

const write = fs.writeSync;
let observedCopy = false;
fs.writeSync = function(fd, ...args) {
  const bytes = write(fd, ...args);
  if (operation === 'prepare' && !observedCopy && fs.readlinkSync('/proc/self/fd/' + fd) === target) {
    observedCopy = true;
    event('copy');
    if (mode.startsWith('during-copy')) exchange('copy');
    if (mode === 'corrupt-copy' || mode === 'unsafe-cleanup') {
      const output = fs.openSync(target, 'r+');
      try { write(output, Buffer.from('invalid-header'), 0, 14, 0); }
      finally { fs.closeSync(output); }
    }
    if (mode === 'unsafe-cleanup') fs.symlinkSync(source, target + '-shm');
    if (mode === 'timeout') {
      fs.writeFileSync(target + '-journal', 'partial fixture');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
  }
  return bytes;
};

const backup = sqlite.backup;
sqlite.backup = async function(database, destination, options) {
  event('backup');
  let observedBackup = false;
  const copied = await backup(database, destination, {
    ...options,
    progress(progress) {
      options?.progress?.(progress);
      if (observedBackup || progress.remainingPages === 0 || mode !== 'during-backup') return;
      observedBackup = true;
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
    },
  });
  if (mode === 'corrupt-backup') {
    const copiedDB = new sqlite.DatabaseSync(destination, { readOnly: true });
    const { rootpage } = copiedDB.prepare("SELECT rootpage FROM sqlite_schema WHERE name='payload'").get();
    const { page_size } = copiedDB.prepare('PRAGMA page_size').get();
    copiedDB.close();
    // Keep the header and schema readable but break a table's b-tree page.
    const fd = fs.openSync(destination, 'r+');
    try { write(fd, Buffer.from([0]), 0, 1, (rootpage - 1) * page_size); }
    finally { fs.closeSync(fd); }
  }
  return copied;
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
const [command] = process.argv.slice(1);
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
  console.log(JSON.stringify({ type: 'step_finish', sessionID: 'ses_fixture', part: { type: 'step-finish' } }));
} else {
  process.exitCode = 1;
}
`;

function fixture(t: TestContext, mode: string) {
  if (!requireOpenCodeOverlay(t, detection)) return;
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
  const privateDB = path.join(layer, 'upper', 'opencode.db');
  const marker = path.join(layer, 'lower-identity');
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
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const script = args.indexOf('--input-type=module');
const operation = args[script + 3];
const control = ${JSON.stringify(control)};
const mode = readFileSync(control + '/mode', 'utf8');
const mount = ${JSON.stringify(OPEN_CODE_RUNTIME + '/instrument')};
if (script !== -1 && ['prepare', 'check', 'compare'].includes(operation)) {
  args.splice(script, 0, '--import', mount + '/preload.mjs');
  args.splice(args.indexOf('--remount-ro'), 0, '--bind', control, mount);
  const checkingMerged = operation === 'check' && args.includes(${JSON.stringify(OPEN_CODE_RUNTIME + '/data/opencode')}) && args.includes('--overlay');
  if (mode === 'mount-failure' || (mode === 'resume-probe-failure' && checkingMerged)) {
    args.splice(args.indexOf('--remount-ro'), 0, '--ro-bind', control + '/missing', mount + '/missing');
  }
}
if (args.at(-1) === '/bin/true' && args.includes('--overlay')) {
  if (mode === 'probe-failure') {
    args.splice(args.indexOf('--remount-ro'), 0, '--ro-bind', control + '/missing', mount + '/missing');
  } else if (mode === 'cancel-at-probe') {
    writeFileSync(control + '/probe-entered', '');
    readFileSync(control + '/resume-probe', 'utf8');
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
        prefixArgs: ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', cliFixture, '--'],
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
    CREATE TABLE control_account (email, url, access_token, refresh_token, token_expiry);
    CREATE TABLE credential (id, integration_id, label, value);
  `);
  if (wal) db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  return db;
}

function assertDatabase(filename: string, value: number, rows = 1) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    assert.deepEqual(db.prepare('PRAGMA integrity_check').all().map(row => row.integrity_check), ['ok']);
    assert.deepEqual(db.prepare('SELECT value FROM state ORDER BY value').all().map(row => row.value), rows === 1 ? [value] : [value, 50]);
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

test('SQLite preparation pins committed WAL data while a different process commits during backup', options, async t => {
  const env = fixture(t, 'during-backup');
  if (!env) return;
  const release = env.acquire();
  try {
    const original = seed(env.original);
    try {
      const checkpoint = readFileSync(env.original);
      original.exec('INSERT INTO state VALUES (50)');
      assert.deepEqual(readFileSync(env.original), checkpoint, 'the new row exists only in the WAL');
      assert.ok(existsSync(env.original + '-shm'));
      const done = env.writer('backup', 'hold');
      try { await env.prepare(); }
      catch { assert.fail(`WAL preparation was refused; helper events: ${env.events().join(', ')}`); }
      assert.deepEqual(env.events(), ['source-open', 'backup', 'source-read-only', 'confirmed:backup']);
      await done();
      assert.equal(original.prepare('SELECT min(value) AS value FROM state').get()?.value, 2);
      assertDatabase(env.privateDB, 1, 2);
      assert.ok(existsSync(env.marker));
    } finally { original.close(); }
  } finally { release(); }
});

test('SQLite preparation verifies the exact bytes of a closed checkpointed WAL database', options, async t => {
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
    assert.deepEqual(readFileSync(env.privateDB), originalBytes);
    assert.deepEqual(readdirSync(path.dirname(env.privateDB)), ['opencode.db']);
    assert.deepEqual(env.events(), ['copy']);
    assert.deepEqual(await compareOpenCodeWriteCredentials(env.bwrap, layer.dataArgs, true), { status: 'unchanged' });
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
    assert.deepEqual(env.events(), []);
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

test('SQLite preparation discards a raw copy and takes one backup when WAL sidecars appear', options, async t => {
  const env = fixture(t, 'during-copy');
  if (!env) return;
  seed(env.original).close();
  const release = env.acquire();
  try {
    const done = env.writer('copy', 'hold');
    await env.prepare();
    assert.deepEqual(env.events(), ['copy', 'confirmed:copy', 'source-open', 'backup']);
    await done();
    assertDatabase(env.privateDB, 2);
    assert.ok(existsSync(env.marker));
  } finally { release(); }
});

test('SQLite preparation refuses a changed WAL database if the backup cannot open it', options, async t => {
  const env = fixture(t, 'during-copy');
  if (!env) return;
  seed(env.original).close();
  const release = env.acquire();
  try {
    const done = env.writer('copy', 'close');
    await assert.rejects(env.prepare(), refusal(changing, env.original, env.privateDB));
    assert.deepEqual(env.events(), ['copy', 'confirmed:copy', 'source-open']);
    await done();
    assertDatabase(env.original, 2);
    assert.ok(!existsSync(env.privateDB));
    assert.ok(!existsSync(env.marker));
  } finally { release(); }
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

test('SQLite preparation does not retry when a rollback journal appears mid-copy', options, async t => {
  const env = fixture(t, 'during-copy');
  if (!env) return;
  seed(env.original, false).close();
  const release = env.acquire();
  try {
    const done = env.writer('copy', 'journal');
    await assert.rejects(env.prepare(), refusal(changing, env.original, env.privateDB));
    assert.deepEqual(env.events(), ['copy', 'confirmed:copy']);
    assert.ok(!existsSync(env.privateDB));
    assert.ok(!existsSync(env.marker));
    await done();
  } finally { release(); }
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
      if (mode === 'corrupt-copy') assert.deepEqual(env.events(), ['copy']);
      if (mode === 'corrupt-backup') assert.deepEqual(env.events(), ['source-open', 'backup']);
    } finally { if (original.isOpen) original.close(); }
  });
}

test('Runtime keeps newly appearing original sidecars masked and comparison reads current original credentials', options, async t => {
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
        db.close();
        noSidecars();
      `, OPEN_CODE_DATABASE, OPEN_CODE_ORIGINAL_DATA, control,
    ], { timeout: 5000, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(existsSync(env.original + '-wal'));
    const resumed = await env.prepare(env.sandbox());
    assert.equal(resumed.fresh, false);
    const check = await compareOpenCodeWriteCredentials(env.bwrap, resumed.dataArgs, true);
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
      assert.deepEqual(env.events(), mode === 'corrupt-backup' ? ['source-open', 'backup'] : ['copy']);
      assert.ok(!existsSync(env.privateDB), 'the failed preparation left a private SQLite file');
      assert.ok(!existsSync(env.layer), 'the failed attempt left a mask, sidecar, or work directory');
      env.setMode('observe');
      assert.equal((await env.execute()).status, 'completed');
      assertDatabase(env.privateDB, 1, mode === 'corrupt-backup' ? 2 : 1);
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
  assert.equal(spawnSync('/usr/bin/mkfifo', [resumeProbe], { timeout: 5000 }).status, 0);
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
    assert.ok(!existsSync(env.layer), 'cancellation left a database or mask');
  } finally { watcher.close(); }
  env.setMode('observe');
  assert.equal((await env.execute()).status, 'completed');
  assertSourceUnchanged(env.original, before);
});

test('SQLite preparation rollback preserves a ready legacy database and whiteout through failed setup and resume', options, async t => {
  const env = fixture(t, 'resume-probe-failure');
  if (!env) return;
  seed(env.original).close();
  const before = sqliteFiles(env.original);
  const upper = path.dirname(env.privateDB);
  const work = path.join(env.layer, 'work');
  const legacyLower = path.join(env.control, 'legacy-lower');
  for (const directory of [upper, work, legacyLower]) mkdirSync(directory, { mode: 0o700, recursive: true });
  const legacy = seed(env.privateDB);
  legacy.exec("UPDATE state SET value=77; CREATE TABLE fixture_session (id); INSERT INTO fixture_session VALUES ('ses_fixture')");
  legacy.close();
  const origin = lstatSync(path.dirname(env.original), { bigint: true });
  writeFileSync(env.marker, JSON.stringify([path.dirname(env.original), String(origin.dev), String(origin.ino)]), { mode: 0o600 });
  const oldMarker = readFileSync(env.marker);
  writeFileSync(path.join(legacyLower, 'opencode.db-wal'), '', { mode: 0o600 });
  const whiteoutMount = `${OPEN_CODE_RUNTIME}/legacy`;
  const mount = spawnSync(env.bwrap, [
    ...openCodeSandboxBase(), '--overlay-src', legacyLower, '--overlay', upper, work, whiteoutMount,
    '--remount-ro', '/', '--', '/bin/rm', `${whiteoutMount}/opencode.db-wal`,
  ], { timeout: 5000, stdio: 'ignore' });
  assert.equal(mount.status, 0);
  const whiteout = env.privateDB + '-wal';
  const originalWhiteout = lstatSync(whiteout);
  assert.ok(originalWhiteout.isCharacterDevice() && originalWhiteout.rdev === 0);
  const checkpoint = createHash('sha256').update(readFileSync(env.privateDB)).digest('hex');
  const maskWork = path.join(env.layer, 'sqlite-mask-work');
  mkdirSync(maskWork, { mode: 0o700 });
  await assert.rejects(env.execute(undefined, true), { code: 'OPENCODE_WRITE_RUNTIME_UNAVAILABLE' });
  assert.ok(!existsSync(path.join(env.layer, 'sqlite-mask-seed')), 'setup left the seed it created before finding the blocker');
  rmdirSync(maskWork);

  await assert.rejects(env.execute(undefined, true), refusal(badMount, env.original, env.privateDB));
  assert.deepEqual(readdirSync(env.layer).sort(), ['lower-identity', 'upper', 'work']);
  assert.ok(readFileSync(env.marker).equals(oldMarker));
  assert.ok(createHash('sha256').update(readFileSync(env.privateDB)).digest('hex') === checkpoint);
  assert.equal(lstatSync(whiteout).ino, originalWhiteout.ino);
  env.setMode('observe');
  assert.equal((await env.execute(undefined, true)).status, 'completed');
  assert.ok(readFileSync(env.marker).equals(oldMarker));
  assert.ok(createHash('sha256').update(readFileSync(env.privateDB)).digest('hex') === checkpoint);
  const mask = path.join(env.layer, 'sqlite-mask');
  const maskInode = lstatSync(mask).ino;
  const retainedWalInode = lstatSync(whiteout, { throwIfNoEntry: false })?.ino;
  env.setMode('mount-failure');
  await assert.rejects(env.execute(undefined, true), refusal(badMount, env.original, env.privateDB));
  assert.equal(lstatSync(mask).ino, maskInode, 'an already validated mask must survive a later refusal');
  assert.equal(lstatSync(whiteout, { throwIfNoEntry: false })?.ino, retainedWalInode);
  assert.ok(readFileSync(env.marker).equals(oldMarker));
  assert.ok(createHash('sha256').update(readFileSync(env.privateDB)).digest('hex') === checkpoint);
  assertSourceUnchanged(env.original, before);
});
