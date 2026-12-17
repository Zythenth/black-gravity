import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { detectBubblewrap } from '../src/linux-executor.js';
import { OpenCodeExecutionAdapter } from '../src/opencode-execution-adapter.js';
import { prepareOpenCodeWriteData } from '../src/opencode-write-credentials.js';
import { OPEN_CODE_ORIGINAL_DATA, openCodeWriteSandbox } from '../src/opencode-write-sandbox.js';
import { TaskManager } from '../src/task-manager.js';
import { ControlledCliAdapter } from './controlled-cli-adapter.js';
import { discardFixtureOverlays, fixtureWriteRuntime, openCodeBwrapFixture } from './opencode-bwrap-fixture.js';
import { waitForTask } from './wait-for-task.js';

const authTables = ['account', 'account_state', 'control_account', 'credential', 'migration'];
const foreignTables = ['session_v2', 'session_message', 'session_part', 'blob', 'blob_ref', 'instruction_blob', 'instruction_entry',
  'instruction_state', 'job', 'session_inbox', 'automation', 'event', 'event_sequence', 'permission', 'project', 'project_directory',
  'worktree', 'workspace', 'kv', 'space', 'machine'];
const nativeFolders = ['snapshot', 'tool-output', 'log', 'shell', 'repos'];
const secret = 'synthetic-foreign-conversation';
const sessionId = 'ses_lineagefixture';

const fakeCli = `
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const [native, home, command, ...args] = process.argv.slice(1);
if (command === '--version') {
  console.log('opencode v2.4.3');
} else if (command === 'debug') {
  const dir = path.join(process.env.XDG_CONFIG_HOME, 'opencode');
  const file = path.join(dir, 'opencode.json');
  console.log(JSON.stringify([
    { type: 'directory', path: dir },
    { type: 'document', path: file, info: JSON.parse(readFileSync(file, 'utf8')) },
    { type: 'document', info: JSON.parse(process.env.OPENCODE_CONFIG_CONTENT) },
  ]));
} else {
  const data = path.join(process.env.XDG_DATA_HOME, 'opencode');
  const db = new DatabaseSync(path.join(data, 'opencode.db'));
  const tables = ${JSON.stringify([...authTables, ...foreignTables])};
  if (command === 'session') {
    console.log(JSON.stringify(db.prepare('SELECT id FROM session_v2').all().map(row => ({ ...row, directory: process.cwd() }))));
  } else if (command === 'run') {
    let prompt = '';
    for await (const chunk of process.stdin) prompt += chunk;
    const report = {
      nativeVisible: existsSync(native), privateHome: process.env.HOME !== home,
      privateData: data !== native,
      originalMountVisible: existsSync(${JSON.stringify(OPEN_CODE_ORIGINAL_DATA)}),
      inheritedFolders: ${JSON.stringify(nativeFolders)}.filter(folder => existsSync(path.join(data, folder))),
      rows: Object.fromEntries(tables.map(table => [table, db.prepare('SELECT count(*) AS n FROM ' + table).get().n])),
    };
    const id = ${JSON.stringify(sessionId)};
    if (!args.includes('--session') && prompt !== 'inspect') db.prepare('INSERT INTO session_v2 VALUES (?)').run(id);
    if (args.includes('--session') && !db.prepare('SELECT id FROM session_v2 WHERE id = ?').get(id)) process.exitCode = 1;
    console.log(JSON.stringify({ type: 'text', part: { type: 'text', text: JSON.stringify(report) } }));
    console.log(JSON.stringify({ type: 'step_finish', sessionID: id, part: { type: 'step-finish' } }));
  } else {
    process.exitCode = 1;
  }
  db.close();
}
`;

function fixture(t: TestContext, bwrapPath?: string) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'bg-lineage-data-')));
  const home = path.join(root, 'home');
  const data = path.join(home, 'data');
  const native = path.join(data, 'opencode');
  const original = path.join(native, 'opencode.db');
  const state = path.join(root, 'state');
  const copy = path.join(root, 'copy');
  const config = path.join(root, 'config');
  const managers: TaskManager[] = [];
  t.after(async () => {
    try {
      for (const tasks of managers) await tasks.shutdown();
      discardFixtureOverlays(state);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  for (const directory of [native, state, copy, config]) mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const name of nativeFolders) {
    mkdirSync(path.join(native, name));
    writeFileSync(path.join(native, name, 'sentinel.txt'), secret);
  }
  const db = new DatabaseSync(original);
  db.exec(`
    CREATE TABLE account (id PRIMARY KEY, email, access_token, refresh_token, token_expiry);
    INSERT INTO account VALUES ('fixture', 'fixture@example.test', 'fictional-access', 'fictional-refresh', 17);
    CREATE TABLE account_state (account_id REFERENCES account(id), active);
    INSERT INTO account_state VALUES ('fixture', 1);
    CREATE TABLE control_account (email, url, access_token, refresh_token, token_expiry);
    INSERT INTO control_account VALUES ('fixture@example.test', 'https://example.test', 'fictional-access', 'fictional-refresh', 17);
    CREATE TABLE credential (id, integration_id, label, value);
    INSERT INTO credential VALUES ('fixture', 'openai', 'Fixture', '{"key":"synthetic-key"}');
    CREATE TABLE migration (id);
    INSERT INTO migration VALUES (17);
    ${foreignTables.map(table => `CREATE TABLE ${table} (id); INSERT INTO ${table} VALUES ('${secret}');`).join('\n')}
    INSERT INTO blob VALUES (zeroblob(1048576));
    CREATE INDEX session_id ON session_v2(id);
    CREATE VIEW session_view AS SELECT id FROM session_v2;
    CREATE TRIGGER account_event AFTER INSERT ON account BEGIN INSERT INTO event VALUES ('fixture'); END;
  `);
  db.close();
  const env = { HOME: home, XDG_DATA_HOME: data };
  const runtime = fixtureWriteRuntime(state);
  const adapter = new OpenCodeExecutionAdapter({
    executable: process.execPath, bwrapPath, env, containment: bwrapPath ? 'auto' : 'none',
    prefixArgs: ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', fakeCli, '--', native, home],
  });
  return {
    original, native, state, copy, config, runtime, env,
    execute(mode: 'write' | 'read-only', prompt: string, session?: { id: string }) {
      return adapter.execute({ taskId: 'fixture', workingDirectory: copy, prompt, role: 'implementer', mode, session },
        { writeRuntime: runtime });
    },
    manager() {
      execFileSync('git', ['init', '--quiet', copy], { windowsHide: true });
      writeFileSync(path.join(copy, 'source.txt'), 'fixture');
      const config = loadConfig({ BRIDGE_STATE_DIRECTORY: state, COPY_RETENTION_HOURS: '1' });
      const tasks = new TaskManager(new ControlledCliAdapter(config), config, adapter);
      managers.push(tasks);
      return tasks;
    },
  };
}

function requireBwrap(t: TestContext): string | undefined {
  const detection = detectBubblewrap();
  if (detection.available && detection.path) return detection.path;
  if (process.env.BLACK_GRAVITY_REQUIRE_BWRAP === '1') assert.fail(detection.reason);
  t.skip('Requires Linux Bubblewrap');
}

test('regression: preparation builds the original schema without copying foreign rows or pages', async t => {
  const bwrap = requireBwrap(t);
  if (!bwrap) return;
  const f = fixture(t, bwrap);
  const result = await f.execute('read-only', 'inspect');
  assert.ok(result.status === 'completed', JSON.stringify(result));
  const report = JSON.parse(result.response!) as { rows: Record<string, number> };
  for (const table of foreignTables) assert.equal(report.rows[table], 0, table);
  for (const table of authTables) assert.equal(report.rows[table], 1, table);
  const filename = path.join(f.state, 'opencode-data', f.runtime.key, 'data', 'opencode', 'opencode.db');
  assert.ok(statSync(filename).size < statSync(f.original).size / 4);
  assert.ok(!readFileSync(filename).includes(secret));
  const db = new DatabaseSync(filename, { readOnly: true });
  const original = new DatabaseSync(f.original, { readOnly: true });
  try {
    const sql = 'SELECT type, name, sql FROM sqlite_schema ORDER BY name';
    assert.deepEqual(db.prepare(sql).all(), original.prepare(sql).all());
  } finally { db.close(); original.close(); }
});

test('regression: preparation never backs up or copies the native database file', async t => {
  const bwrap = requireBwrap(t);
  if (!bwrap) return;
  const f = fixture(t, bwrap);
  const preload = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import sqlite from 'node:sqlite';
    const target = process.argv[3];
    const write = fs.writeSync;
    fs.writeSync = function (fd, ...args) {
      if (fs.readlinkSync('/proc/self/fd/' + fd) === target) throw Error('raw database copy attempted');
      return write(fd, ...args);
    };
    sqlite.backup = () => { throw Error('whole database backup attempted'); };
    syncBuiltinESMExports();
  `;
  const wrapper = `
    import { spawnSync } from 'node:child_process';
    const args = process.argv.slice(1);
    const script = args.indexOf('--input-type=module');
    args.splice(script, 0, '--import', ${JSON.stringify('data:text/javascript,' + encodeURIComponent(preload))});
    const result = spawnSync(${JSON.stringify(bwrap)}, args, { stdio: 'inherit' });
    process.exitCode = result.status ?? 1;
  `;
  const wrapped = path.join(path.dirname(f.state), 'checked-bwrap');
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  writeFileSync(wrapped, `#!/bin/sh\nexec ${quote(process.execPath)} --input-type=module -e ${quote(wrapper)} -- "$@"\n`, { mode: 0o700 });
  const release = f.runtime.acquire();
  try {
    const sandbox = openCodeWriteSandbox(f.copy, realpathSync(process.execPath), f.config, { ...f.env }, f.runtime);
    await prepareOpenCodeWriteData(wrapped, sandbox.dataArgs, sandbox.fresh);
    sandbox.markReady();
  } finally { release(); }
});

test('preservation: committed authentication rows in an active WAL are available without modifying the native database', async t => {
  const bwrap = requireBwrap(t);
  if (!bwrap) return;
  const f = fixture(t, bwrap);
  const writer = new DatabaseSync(f.original);
  try {
    writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;');
    writer.prepare('UPDATE credential SET value = ?').run('{"key":"fictional-committed-wal-value"}');
    const files = [f.original, f.original + '-wal', f.original + '-shm'];
    const before = files.map(file => readFileSync(file));
    const result = await f.execute('write', 'inspect');
    assert.equal(result.status, 'completed', JSON.stringify(result));
    assert.deepEqual(result.openCodeCredentialCheck, { status: 'unchanged' });
    assert.deepEqual(files.map(file => readFileSync(file)), before);
  } finally { writer.close(); }
});

for (const mode of ['read-only', 'write'] as const) {
  test(`regression: ${mode} Bubblewrap cannot see the global OpenCode storage`, async t => {
    const bwrap = requireBwrap(t);
    if (!bwrap) return;
    const f = fixture(t, bwrap);
    const result = await f.execute(mode, 'inspect');
    assert.ok(result.status === 'completed', JSON.stringify(result));
    const { nativeVisible, privateHome, privateData, originalMountVisible, inheritedFolders } = JSON.parse(result.response!);
    assert.deepEqual({ nativeVisible, privateHome, privateData, originalMountVisible, inheritedFolders },
      { nativeVisible: false, privateHome: true, privateData: true, originalMountVisible: false, inheritedFolders: [] });
  });

  test(`preservation: ${mode} resume resolves a session created by the lineage`, async t => {
    const bwrap = requireBwrap(t);
    if (!bwrap) return;
    const f = fixture(t, bwrap);
    const first = await f.execute(mode, 'create');
    assert.equal(first.status, 'completed', JSON.stringify(first));
    assert.equal(first.session?.id, sessionId);
    const resumed = await f.execute(mode, 'continue', { id: sessionId });
    assert.equal(resumed.status, 'completed', JSON.stringify(resumed));
    assert.equal(resumed.session?.id, sessionId);
  });
}

test('preservation: write preparation preserves authentication rows and comparison detects local changes', async t => {
  const bwrap = requireBwrap(t);
  if (!bwrap) return;
  const f = fixture(t, bwrap);
  const before = readFileSync(f.original);
  assert.deepEqual((await f.execute('write', 'inspect')).openCodeCredentialCheck, { status: 'unchanged' });
  const layer = path.join(f.state, 'opencode-data', f.runtime.key);
  const filename = [path.join(layer, 'data', 'opencode', 'opencode.db'), path.join(layer, 'upper', 'opencode.db')].find(existsSync)!;
  const db = new DatabaseSync(filename, { readOnly: true });
  const original = new DatabaseSync(f.original, { readOnly: true });
  try {
    for (const table of authTables) assert.deepEqual(db.prepare(`SELECT * FROM ${table}`).all(), original.prepare(`SELECT * FROM ${table}`).all());
  } finally { db.close(); original.close(); }
  const { bwrapPath, telemetry } = openCodeBwrapFixture(path.dirname(f.state), { available: true, path: bwrap });
  const cli = fileURLToPath(new URL('../../tests/private-opencode-fixture.mjs', import.meta.url));
  const adapter = new OpenCodeExecutionAdapter({
    executable: process.execPath, bwrapPath, env: f.env,
    prefixArgs: [cli, path.join(telemetry, 'trace'), 'clean', f.original],
  });
  const changed = await adapter.execute({
    taskId: 'fixture', workingDirectory: f.copy, mode: 'write', role: 'implementer', prompt: 'fixture',
  }, { writeRuntime: f.runtime });
  assert.equal(changed.status, 'completed', JSON.stringify(changed));
  assert.equal('response' in changed && changed.response, 'authenticated');
  assert.equal(changed.openCodeCredentialCheck?.status, 'changed');
  assert.deepEqual(readFileSync(f.original), before);
  assert.ok(!existsSync(f.original + '-wal') && !existsSync(f.original + '-shm'));
});

test('regression: a legacy full database is refused and remains discardable', { skip: process.platform !== 'linux' }, t => {
  const f = fixture(t);
  const layer = path.join(f.state, 'opencode-data', f.runtime.key);
  mkdirSync(path.join(layer, 'upper'), { recursive: true, mode: 0o700 });
  mkdirSync(path.join(layer, 'work'), { mode: 0o700 });
  const origin = statSync(f.native, { bigint: true });
  writeFileSync(path.join(layer, 'lower-identity'), JSON.stringify([f.native, String(origin.dev), String(origin.ino)]), { mode: 0o600 });
  writeFileSync(path.join(layer, 'upper', 'opencode.db'), readFileSync(f.original), { mode: 0o600 });
  const release = f.runtime.acquire();
  try {
    assert.throws(() => openCodeWriteSandbox(f.copy, realpathSync(process.execPath), f.config, { ...f.env }, f.runtime),
      { code: 'OPENCODE_LEGACY_DATA', message: /Start a new task/ });
  } finally { release(); }
  discardFixtureOverlays(f.state);
  assert.ok(!existsSync(layer));
});

for (const method of ['discard', 'expiry'] as const) {
  test(`regression: read-only private data is removed by ${method} without changing the global database`, async t => {
    const bwrap = requireBwrap(t);
    if (!bwrap) return;
    const f = fixture(t, bwrap);
    const before = readFileSync(f.original);
    const tasks = f.manager();
    const done = await waitForTask(tasks, (await tasks.run({
      workingDirectory: f.copy, provider: 'opencode', mode: 'read-only', prompt: 'create',
    })).taskId);
    assert.equal(done.status, 'completed', JSON.stringify(done.error));
    const data = path.join(f.state, 'opencode-data');
    assert.ok(existsSync(data), 'read-only launch must retain a private profile');
    const keys = readdirSync(data);
    assert.equal(keys.length, 1);
    assert.deepEqual(readFileSync(f.original), before);
    const retained = new DatabaseSync(path.join(data, keys[0]!, 'data', 'opencode', 'opencode.db'), { readOnly: true });
    try {
      assert.deepEqual(retained.prepare('SELECT id FROM session_v2').all().map(row => row.id), [sessionId]);
    } finally { retained.close(); }
    if (method === 'discard') await tasks.discard(done.taskId);
    else assert.deepEqual((await tasks.cleanup(Date.now() + 7200_000)).discardedTaskIds, [done.taskId]);
    assert.deepEqual(readdirSync(data), []);
  });
}
