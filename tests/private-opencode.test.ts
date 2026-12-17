import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { OpenCodeExecutionAdapter } from '../src/opencode-execution-adapter.js';
import { detectBubblewrap, type BubblewrapDetection } from '../src/linux-executor.js';
import { OPEN_CODE_DATABASE } from '../src/opencode-write-sandbox.js';
import { discardFixtureOverlays, fixtureWriteRuntime, openCodeBwrapFixture, readOnlyOpenCodeFixture, requireOpenCodeBwrap, requireOpenCodeOverlay } from './opencode-bwrap-fixture.js';

const cli = fileURLToPath(new URL('../../tests/private-opencode-fixture.mjs', import.meta.url));

function fixture(t: TestContext, scenario = 'clean', contained: boolean | (BubblewrapDetection & { path: string }) = false) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'bg-private-opencode-'));
  t.after(() => {
    discardFixtureOverlays(path.join(root, 'state'));
    rmSync(root, { recursive: true, force: true });
  });
  const workingDirectory = path.join(root, 'work');
  const config = path.join(root, 'config', 'opencode');
  const data = path.join(root, 'data', 'opencode');
  const telemetry = path.join(root, 'opencode-observations');
  const bwrap = contained === true ? openCodeBwrapFixture(root, detectBubblewrap())
    : contained ? readOnlyOpenCodeFixture(root, contained, { script: cli, telemetry }) : undefined;
  const trace = path.join(bwrap ? telemetry : root, 'trace');
  const extensions = ['dummy', 'black-gravity'];
  const markers = extensions.map(name => path.join(root, name + '.started'));
  for (const directory of [workingDirectory, config, data, ...['state', 'cache', 'tmp'].map(dir => path.join(root, dir))]) {
    mkdirSync(directory, { recursive: true, ...(contained ? { mode: 0o700 } : {}) });
  }
  const configFile = path.join(config, 'opencode.json');
  const globalConfig = JSON.stringify({ mcp: { servers: Object.fromEntries(extensions.map((name, index) => [
    name, { type: 'local', command: [markers[index]] },
  ])) } });
  writeFileSync(configFile, globalConfig);
  const credential = path.join(data, contained ? 'opencode.db' : 'fixture-auth');
  if (contained) {
    writeFileSync(credential, '', { flag: 'wx', mode: 0o600 });
    const db = new DatabaseSync(credential);
    try {
      db.exec(`
        CREATE TABLE account (id, email, access_token, refresh_token, token_expiry);
        CREATE TABLE control_account (email, url, access_token, refresh_token, token_expiry);
        CREATE TABLE credential (id, integration_id, label, value);
        INSERT INTO credential VALUES ('fixture', 'fixture-provider', 'Fixture connection', '{"key":"synthetic-key"}');
      `);
      if (contained !== true) db.exec("CREATE TABLE session_v2 (id TEXT); INSERT INTO session_v2 VALUES ('foreign-fixture-session');");
    } finally {
      db.close();
    }
  } else {
    writeFileSync(credential, 'synthetic-key');
  }
  const originalDatabase = contained ? readFileSync(credential) : undefined;
  const executor = new OpenCodeExecutionAdapter({
    executable: process.execPath, prefixArgs: [cli, trace, scenario, contained ? credential : ''],
    containment: contained ? 'auto' : 'none', bwrapPath: bwrap?.bwrapPath,
    env: {
      HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: path.dirname(config), XDG_DATA_HOME: path.dirname(data),
      XDG_STATE_HOME: path.join(root, 'state'), XDG_CACHE_HOME: path.join(root, 'cache'), TMPDIR: path.join(root, 'tmp'),
    },
  });
  return {
    executor,
    run: (mode: 'read-only' | 'write' = 'read-only') =>
      executor.execute({ taskId: 'task', prompt: 'fixture', workingDirectory, mode, role: 'implementer' },
        contained ? { writeRuntime: fixtureWriteRuntime(path.join(root, 'state')) } : undefined),
    trace: () => readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line)),
    assertIsolated: () => {
      assert.deepEqual(markers.map(marker => existsSync(marker)), [false, false], 'global MCP fixture processes started');
      assert.equal(readFileSync(configFile, 'utf8'), globalConfig);
      if (originalDatabase) assert.deepEqual(readFileSync(credential), originalDatabase);
      else assert.equal(readFileSync(credential, 'utf8'), 'synthetic-key');
    },
  };
}

test('delegated run and model discovery ignore fictitious global MCP and retain the native data directory', async t => {
  const detection = detectBubblewrap();
  if (!requireOpenCodeBwrap(t, detection)) return;
  const f = fixture(t, 'clean', detection);
  assert.deepEqual(await f.executor.listModels(), [{ id: 'fixture/model' }]);
  assert.equal((await f.run()).status, 'completed');
  f.assertIsolated();
  assert.deepEqual(f.trace().filter(e => e.command).map(e => e.command),
    ['--version', 'debug', 'models', '--version', 'debug', 'run']);
  assert.deepEqual(f.trace().filter(e => 'authenticated' in e).map(e => e.authenticated), [true, true]);
});

for (const [scenario, reason] of [
  ['config-residual-mcp', /Residual MCP/],
  ['config-residual-plugin', /Residual plugin/],
  ['config-unexpected-tool', /fixed file-tool policy/],
  ['config-unknown', /Unexpected OpenCode configuration response/],
] as const) {
  test(`${scenario} is refused before models or task launch without revealing the config`, async t => {
    const detection = detectBubblewrap();
    if (!requireOpenCodeBwrap(t, detection)) return;
    const f = fixture(t, scenario, detection);
    for (const invoke of [() => f.executor.listModels(), () => f.run()]) {
      await assert.rejects(invoke, (error: unknown) => {
        const diagnostic = error as { code: string; message: string };
        assert.equal(diagnostic.code, 'OPENCODE_CONFIG_REFUSED');
        assert.match(diagnostic.message, reason);
        assert.doesNotMatch(diagnostic.message, /private-(?:config|command)/);
        return true;
      });
    }
    f.assertIsolated();
    assert.deepEqual(f.trace().map(e => e.command), ['--version', 'debug', '--version', 'debug']);
  });
}

test('a valid fixed write policy launches exactly one task', async t => {
  if (!requireOpenCodeOverlay(t)) return;
  const f = fixture(t, 'clean', true);
  const result = await f.run('write');
  assert.equal(result.status, 'completed');
  f.assertIsolated();
  assert.deepEqual(f.trace().filter(e => e.command).map(e => e.command), ['--version', 'debug', 'session', 'run']);
  assert.deepEqual(f.trace().filter(e => 'authenticated' in e).map(({ authenticated, database }) => ({ authenticated, database })),
    [{ authenticated: true, database: OPEN_CODE_DATABASE }]);
  assert.equal(result.openCodeCredentialCheck?.status, 'changed', 'the private credential update was visible to comparison');
});

test('OpenCode 2.4.3 write is refused before any subprocess without containment', async t => {
  const f = fixture(t);
  await assert.rejects(f.run('write'), {
    code: 'OPENCODE_WRITE_UNCONTAINED',
    message: /Bubblewrap|worktrees.*agy/,
  });
  f.assertIsolated();
  assert.throws(f.trace, { code: 'ENOENT' });
});
