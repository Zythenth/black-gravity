import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { detectBubblewrap } from '../src/linux-executor.js';
import { OPENCODE_WRITE_AGENT, OpenCodeExecutionAdapter, openCodeEnvironment } from '../src/opencode-execution-adapter.js';
import { compareOpenCodeWriteCredentials, openCodeCredentialCheckSchema, prepareOpenCodeWriteData } from '../src/opencode-write-credentials.js';
import { OPEN_CODE_DATABASE, OPEN_CODE_NATIVE_DATA, OPEN_CODE_ORIGINAL_DATA, OPEN_CODE_RUNTIME, openCodeSandboxBase, openCodeWriteSandbox, removeOpenCodeWriteOverlay } from '../src/opencode-write-sandbox.js';
import { StateStore } from '../src/state-store.js';
import { discardFixtureOverlays } from './opencode-bwrap-fixture.js';

const fixtureCli = process.env.OPENCODE_PHASE2_FIXTURE_CLI;
const fictionalSecret = 'fictional-credential-not-valid';
const pastedSecret = 'fictional-distinct-pasted-credential';
const fictionalAccount = 'fixture-account@example.invalid';
const publicLabel = 'fixture-only-connection';
const secondLabel = 'Anthropic fixture';

function nativeSnapshot(database: string) {
  return ['', '-wal', '-shm'].map(suffix => {
    const file = database + suffix;
    if (!existsSync(file)) return null;
    return {
      sha256: createHash('sha256').update(readFileSync(file)).digest('hex'),
      mtime: lstatSync(file, { bigint: true }).mtimeNs,
    };
  });
}

test('OpenCode 2.4.3 on real Bubblewrap: native auth, session, edit decisions and read-only lower', {
  skip: !fixtureCli && 'set OPENCODE_PHASE2_FIXTURE_CLI to a local OpenCode 2.4.3 executable',
  timeout: 180_000,
}, async t => {
  const detection = detectBubblewrap();
  assert.equal(detection.available, true, detection.reason ?? 'Bubblewrap unavailable');
  const bwrap = detection.path!;
  const cli = realpathSync(fixtureCli!);
  const node = realpathSync(process.execPath);
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'bg-oc-overlay-real-')));
  const [home, config, data, cache, localState, tmp, state, copy, source] =
    ['home', 'config', 'data', 'cache', 'local-state', 'tmp', 'bridge-state', 'copy', 'source'].map(dir => path.join(root, dir)) as
      [string, string, string, string, string, string, string, string, string];
  for (const dir of [home, config, data, cache, localState, tmp, state, copy, source]) mkdirSync(dir, { mode: 0o700 });
  t.after(() => {
    discardFixtureOverlays(state);
    rmSync(root, { recursive: true, force: true });
  });
  const originalDB = path.join(data, 'opencode', 'opencode.db');
  const configDir = path.join(config, 'opencode');
  mkdirSync(configDir, { mode: 0o700 });
  const policy = JSON.stringify({ policies: [
    { action: 'mcp.use', resource: '*', effect: 'deny' },
    { action: 'plugin.use', resource: '*', effect: 'deny' },
  ] });
  writeFileSync(path.join(configDir, 'opencode.json'), policy);
  writeFileSync(path.join(source, 'inner.txt'), 'original');
  writeFileSync(path.join(copy, 'inner.txt'), 'original');
  const siblingData = path.join(data, 'unrelated');
  writeFileSync(siblingData, 'not OpenCode data');

  const baseEnv = {
    PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: home, XDG_CONFIG_HOME: config, XDG_CONFIG_DIRS: config,
    XDG_DATA_HOME: data, XDG_DATA_DIRS: data, XDG_CACHE_HOME: cache, XDG_STATE_HOME: localState,
    XDG_RUNTIME_DIR: tmp, TMPDIR: tmp,
  };
  const invoke = (mounts: string[], cwd: string, executable: string, args: string[], env: NodeJS.ProcessEnv) => {
    const result = spawnSync(bwrap, [
      ...mounts.filter(arg => arg !== '--share-net'), '--remount-ro', '/',
      '--chdir', cwd, '--', executable, ...args,
    ], { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 });
    assert.equal(result.status, 0, `Isolated fixture command failed (${(result.error as NodeJS.ErrnoException | undefined)?.code ?? result.signal ?? result.status})`);
    return result.stdout.trim();
  };

  const seedEnv = openCodeEnvironment([], baseEnv);
  delete seedEnv.OPENCODE_CONFIG_CONTENT;
  const original = (...argv: string[]) => invoke([
    ...openCodeSandboxBase(), '--bind', root, root, '--ro-bind', cli, cli,
  ], source, cli, argv, { ...seedEnv, XDG_STATE_HOME: localState });
  assert.equal(original('--version'), 'opencode v2.4.3');
  assert.equal(original('debug', 'paths', 'db'), originalDB);
  assert.equal(original('debug', 'paths', 'data'), path.dirname(originalDB));
  original('api', '--standalone', 'post', '/api/session', '--data', '{"title":"native fixture session"}');
  const { data: credential } = JSON.parse(original('api', '--standalone', 'post', '/api/credential', '--data', JSON.stringify({
    integrationID: 'openai', label: publicLabel, value: { type: 'key', key: fictionalSecret },
  })));
  assert.equal(credential.label, publicLabel);
  const { data: secondCredential } = JSON.parse(original('api', '--standalone', 'post', '/api/credential', '--data', JSON.stringify({
    integrationID: 'anthropic', label: secondLabel, value: { type: 'key', key: 'other-fixture-key' },
  })));
  assert.equal(secondCredential.label, secondLabel);

  const store = new StateStore(state);
  const runtime = (key: string) => ({
    stateDirectory: state, key, protectedRoots: [source], acquire: () => store.acquire('opencode-data-' + key),
  });
  const layer = (key: string) => {
    const env = openCodeEnvironment([], baseEnv, 'linux', 'write');
    const sandbox = openCodeWriteSandbox(copy, cli, configDir, env, runtime(key));
    const cliCall = (...argv: string[]) => invoke([...sandbox.args, '--bind', copy, copy], copy, cli, argv, env);
    const sqlOrFS = (script: string, dataArgs = sandbox.dataArgs) => invoke([
      ...dataArgs, '--ro-bind', node, `${OPEN_CODE_RUNTIME}/test-node`, '--bind', copy, copy,
    ], copy, `${OPEN_CODE_RUNTIME}/test-node`, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script], env);
    return { ...sandbox, cliCall, sqlOrFS };
  };

  // Retain live WAL/SHM containing committed credentials absent from the DB's
  // checkpoint. These are the only native files hashed by this test.
  const native = new DatabaseSync(originalDB);
  try {
    native.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0`);
    native.prepare('INSERT INTO account VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('fixture-id', fictionalAccount, 'https://accounts.example.invalid', fictionalSecret, fictionalSecret, 100, 1, 1);
    native.prepare('INSERT INTO control_account VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(fictionalAccount, 'https://control.example.invalid', fictionalSecret, fictionalSecret, 100, 1, 1, 1);
    native.prepare('INSERT INTO credential (id, integration_id, label, value, time_created, time_updated) VALUES (?,?,?,?,1,1)')
      .run('fixture-unsafe-label', 'openai', `Pasted ${pastedSecret}`, JSON.stringify({ type: 'key', key: pastedSecret }));
    assert.ok(lstatSync(originalDB + '-wal').size > 0);
    const before = nativeSnapshot(originalDB);
    assert.ok(before.every(Boolean));

    const releases = [runtime('first').acquire(), runtime('second').acquire()];
    try {
      const first = layer('first');
      const second = layer('second');
      assert.throws(runtime('first').acquire, { code: 'STATE_BUSY' });
      await Promise.all([first, second].map(async sandbox => {
        await prepareOpenCodeWriteData(bwrap, sandbox.dataArgs, sandbox.fresh);
        sandbox.markReady();
      }));
      assert.equal(first.cliCall('debug', 'paths', 'db'), OPEN_CODE_DATABASE);
      assert.equal(first.cliCall('debug', 'paths', 'data'), OPEN_CODE_NATIVE_DATA);
      const list = first.cliCall('auth', 'list', '--standalone', '--format', 'json');
      const integrationLabels = new Map((JSON.parse(list) as Array<{ id: string; connections: Array<{ label?: string }> }>)
        .map(integration => [integration.id, integration.connections.map(connection => connection.label)]));
      assert.ok(integrationLabels.get('openai')?.includes(publicLabel), 'the CLI lists the pre-existing OpenAI connection');
      assert.ok(integrationLabels.get('anthropic')?.includes(secondLabel), 'the CLI lists the pre-existing Anthropic connection');
      assert.ok(!list.includes(fictionalSecret), 'the CLI did not disclose the fixture credential');

      first.sqlOrFS(`
        import assert from 'node:assert/strict';
        import {existsSync, writeFileSync} from 'node:fs';
        import {DatabaseSync} from 'node:sqlite';
        assert.throws(() => writeFileSync(${JSON.stringify(OPEN_CODE_ORIGINAL_DATA + '/opencode.db')}, 'forbidden'), {code:'EROFS'});
        const data = new DatabaseSync(${JSON.stringify(OPEN_CODE_DATABASE)}, {readOnly:true});
        assert.equal(data.prepare('SELECT count(*) AS count FROM account').get().count, 1);
        assert.equal(data.prepare('SELECT count(*) AS count FROM control_account').get().count, 1);
        data.close();
        assert.equal(existsSync(${JSON.stringify(siblingData)}), false);
        assert.equal(existsSync(${JSON.stringify(source)}), false);
        writeFileSync('inner.txt', 'private work');
      `);
      assert.equal(readFileSync(path.join(copy, 'inner.txt'), 'utf8'), 'private work');
      assert.equal(readFileSync(path.join(source, 'inner.txt'), 'utf8'), 'original');

      // A one-shot `api --standalone` request does not start a model turn or
      // load the CLI's agent roster. Exercise its native permission engine
      // with the rules the CLI resolved for the actual delegated agent.
      const agents = JSON.parse(first.cliCall('debug', 'agents', '--standalone')) as Array<{ id: string; permissions: unknown[] }>;
      const agent = agents.find(entry => entry.id === OPENCODE_WRITE_AGENT);
      assert.ok(agent);
      const { data: session } = JSON.parse(first.cliCall('api', '--standalone', 'post', '/api/session', '--data', JSON.stringify({
        title: 'overlay fixture session', permissions: agent.permissions,
      })));
      assert.match(session.id, /^ses_/);
      assert.equal(session.location.directory, copy);
      const permissions = `/api/session/${session.id}/permission`;
      for (const [resource, expected] of [['.', 'deny'], ['..', 'deny'], ['../outside.txt', 'deny'], ['/outside.txt', 'deny'], ['inner.txt', 'allow']]) {
        const { data: decision } = JSON.parse(first.cliCall('api', '--standalone', 'post', permissions, '--data', JSON.stringify({
          action: 'edit', resources: [resource],
        })));
        assert.equal(decision.effect, expected, `edit ${resource}`);
      }
      assert.ok(JSON.parse(first.cliCall('session', 'list', '--standalone', '--format', 'json')).some(
        (entry: { id: string; directory: string }) => entry.id === session.id && entry.directory === copy));
      assert.ok(!JSON.parse(second.cliCall('session', 'list', '--standalone', '--format', 'json')).some(
        (entry: { id: string }) => entry.id === session.id));
      assert.deepEqual(await compareOpenCodeWriteCredentials(bwrap, first.comparisonArgs, true), { status: 'unchanged' });
      assert.equal((await compareOpenCodeWriteCredentials(bwrap, first.comparisonArgs, false)).status, 'unavailable');

      first.sqlOrFS(`
        import {DatabaseSync} from 'node:sqlite';
        const data = new DatabaseSync(${JSON.stringify(OPEN_CODE_DATABASE)});
        data.prepare('UPDATE account SET refresh_token=?').run('fictional-refreshed-account');
        data.prepare('UPDATE control_account SET access_token=?').run('fictional-refreshed-control');
        data.prepare('UPDATE credential SET value=?, label=? WHERE id=?')
          .run(JSON.stringify({type:'key',key:'fictional-refreshed-provider'}), 'upper-label-forbidden', ${JSON.stringify(credential.id)});
        data.prepare('UPDATE credential SET value=? WHERE id=?')
          .run(JSON.stringify({type:'key',key:'fictional-anthropic-refresh'}), ${JSON.stringify(secondCredential.id)});
        data.prepare('UPDATE credential SET value=? WHERE id=?')
          .run('{"type":"key","key":"fictional-hidden-refresh"}', 'fixture-unsafe-label');
        data.prepare('INSERT INTO credential (id, integration_id, label, value, time_created, time_updated) VALUES (?,?,?,?,1,1)')
          .run('fixture-upper-id', 'upper-integration-forbidden', 'upper-new-account-forbidden', '{"type":"key","key":"upper-only-fictional-key"}');
        data.close();
      `);
      const check = await compareOpenCodeWriteCredentials(bwrap, first.comparisonArgs, true);
      assert.deepEqual(check, { status: 'changed', accounts: 1, controlAccounts: 1, providerCredentials: 4,
        affectedAccounts: [
          { kind: 'account', label: fictionalAccount },
          { kind: 'control_account', label: fictionalAccount },
          { kind: 'credential', provider: 'anthropic', label: secondLabel },
          { kind: 'credential', provider: 'openai', label: publicLabel },
        ],
        unidentified: 2,
        identificationNotice: 'Some changes could not be matched to a safe original account label. Legacy account rows do not identify an integration in OpenCode 2.4.3.',
        message: 'OpenCode credentials differ from the original. The affected accounts or provider connections may require a new login outside this task.' });
      assert.ok(!/fictional|fixture-id|upper-.*-forbidden/.test(JSON.stringify(check)), 'credential check emits only original public metadata and counts');
      assert.deepEqual(await compareOpenCodeWriteCredentials(bwrap, second.comparisonArgs, true), { status: 'unchanged' });
      second.sqlOrFS(`
        import {DatabaseSync} from 'node:sqlite';
        const data = new DatabaseSync(${JSON.stringify(OPEN_CODE_DATABASE)});
        data.prepare('INSERT INTO credential (id, integration_id, label, value, time_created, time_updated) VALUES (?,?,?,?,1,1)')
          .run('upper-new-id', 'anthropic', 'upper-forbidden-label', '{"type":"key","key":"fictional-new-only"}');
        data.close();
      `);
      assert.deepEqual(await compareOpenCodeWriteCredentials(bwrap, second.comparisonArgs, true), {
        status: 'changed', accounts: 0, controlAccounts: 0, providerCredentials: 1, affectedAccounts: [], unidentified: 1,
        message: 'OpenCode credentials differ from the original. The affected accounts or provider connections may require a new login outside this task.',
        identificationNotice: 'Some changes could not be matched to a safe original account label.',
      });
      second.sqlOrFS(`
        import {DatabaseSync} from 'node:sqlite';
        const data = new DatabaseSync(${JSON.stringify(OPEN_CODE_DATABASE)});
        data.exec('ALTER TABLE credential RENAME TO unsupported_fixture_schema');
        data.close();
      `);
      const failed = await compareOpenCodeWriteCredentials(bwrap, second.comparisonArgs, true);
      assert.deepEqual(failed, { status: 'unavailable',
        message: 'OpenCode credential comparison could not be verified; a change requiring a new login may have gone undetected.' });

      // Fresh mount, same retained private data, no second profile or login.
      const resumed = layer('first');
      assert.equal(resumed.fresh, false);
      assert.ok(JSON.parse(resumed.cliCall('session', 'list', '--standalone', '--format', 'json')).some(
        (entry: { id: string }) => entry.id === session.id));
      assert.deepEqual(await compareOpenCodeWriteCredentials(bwrap, resumed.comparisonArgs, true), check);
      assert.deepEqual(nativeSnapshot(originalDB), before);
      for (const key of ['first', 'second']) {
        const runtime = path.join(state, 'opencode-data', key);
        const data = lstatSync(path.join(runtime, 'data', 'opencode'));
        assert.ok(data.isDirectory());
        assert.equal(data.mode & 0o777, 0o700);
        const marker = lstatSync(path.join(runtime, 'minimal-v1'));
        assert.ok(marker.isFile());
        assert.equal(marker.mode & 0o777, 0o600);
        removeOpenCodeWriteOverlay(state, key);
        assert.equal(existsSync(runtime), false);
      }
    } finally {
      for (const release of releases) release();
    }
    assert.deepEqual(nativeSnapshot(originalDB), before);
  } finally {
    native.close();
  }

  // The last fixture SQLite writer checkpointed its WAL and removed WAL/SHM.
  // Drive the actual adapter through policy verification and the real CLI
  // startup/session probe, then cancel before a turn can use a model.
  const checkpoint = nativeSnapshot(originalDB);
  assert.deepEqual(checkpoint.slice(1), [null, null]);
  const controller = new AbortController();
  const adapter = new OpenCodeExecutionAdapter({ executable: cli, env: baseEnv, bwrapPath: bwrap });
  let launches = 0;
  const result = await adapter.execute({ taskId: 'checkpointed', mode: 'write', workingDirectory: copy,
    role: 'implementer', prompt: 'fixture only' }, {
    writeRuntime: runtime('checkpointed'),
    signal: controller.signal,
    onProcessStarted: () => { launches++; },
    onProcessCleanup: () => controller.abort(),
  });
  assert.equal(launches, 1);
  assert.equal(result.status, 'cancelled');
  assert.equal(result.processCleanup?.verified, true);
  assert.deepEqual(result.openCodeCredentialCheck, { status: 'unchanged' });
  assert.deepEqual(nativeSnapshot(originalDB), checkpoint);
  t.diagnostic('The 2.4.3 permission engine evaluated the resolved agent rules through a fixture session; no model or worktree-removal tool was invoked.');
});

test('OpenCode counts-only credential checks from older snapshots still validate', () => {
  const previous = {
    status: 'changed', accounts: 1, controlAccounts: 0, providerCredentials: 0,
    message: 'OpenCode credentials differ from the original. The affected accounts or provider connections may require a new login outside this task.',
  };
  assert.deepEqual(openCodeCredentialCheckSchema.parse(previous), previous);
});

test('OpenCode reports only group/other write permission as a native mode refusal', { skip: process.platform !== 'linux' }, t => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'bg-oc-overlay-mode-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [copy, data, config, state] = ['copy', 'private-config-value', 'config', 'state']
    .map(name => path.join(root, name)) as [string, string, string, string];
  const lower = path.join(data, 'opencode');
  for (const directory of [copy, lower, config, state]) mkdirSync(directory, { mode: 0o700, recursive: true });
  const args = () => openCodeWriteSandbox(copy, realpathSync(process.execPath), config, { XDG_DATA_HOME: data },
    { stateDirectory: state, key: 'mode', protectedRoots: [] });
  const refused = (name: RegExp) => (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal((error as NodeJS.ErrnoException).code, 'OPENCODE_NATIVE_DATA_UNSAFE_MODE');
    assert.match(error.message, name);
    assert.match(error.message, /owner and group.*chmod g-w,o-rwx -- "<path[^"]*>"/);
    assert.match(error.message, /2\.4\.3.*worktrees.*agy/);
    assert.doesNotMatch(error.message, /private-config-value/);
    return true;
  };
  chmodSync(lower, 0o770);
  assert.throws(args, refused(/native OpenCode data directory/));
  chmodSync(lower, 0o700);
  const wal = path.join(lower, 'opencode.db-wal');
  writeFileSync(wal, '', { mode: 0o600 });
  chmodSync(wal, 0o602);
  assert.throws(args, refused(/opencode\.db-wal/));
  assert.equal(lstatSync(wal).mode & 0o777, 0o602);
  rmSync(wal);
  mkdirSync(wal, { mode: 0o700 });
  chmodSync(wal, 0o770);
  assert.throws(args, (error: NodeJS.ErrnoException) => {
    assert.equal(error.code, 'OPENCODE_WRITE_RUNTIME_UNAVAILABLE');
    assert.match(error.message, /opencode\.db-wal.*regular.*2\.4\.3.*worktrees.*agy/);
    assert.doesNotMatch(error.message, /chmod|private-config-value/);
    return true;
  });
});

test('OpenCode overlay paths refuse links, unsafe modes and protected overlap', { skip: process.platform !== 'linux' }, t => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'bg-oc-overlay-paths-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [copy, data, config, state] = ['copy', 'data', 'config', 'state'].map(name => path.join(root, name)) as [string, string, string, string];
  for (const directory of [copy, data, config, state]) mkdirSync(directory, { mode: 0o700 });
  const lower = path.join(data, 'opencode');
  symlinkSync(copy, lower);
  const store = new StateStore(state);
  const runtime = { stateDirectory: state, key: 'unsafe', protectedRoots: [], acquire: () => store.acquire('unsafe') };
  const args = () => openCodeWriteSandbox(copy, realpathSync(process.execPath), config, { XDG_DATA_HOME: data }, runtime);
  assert.throws(args, { code: 'OPENCODE_WRITE_UNCONTAINED' });
  rmSync(lower);
  mkdirSync(lower, { mode: 0o700 });
  symlinkSync(path.join(copy, 'elsewhere'), path.join(lower, 'opencode.db-wal'));
  assert.throws(args, { code: 'OPENCODE_WRITE_RUNTIME_UNAVAILABLE' });
  rmSync(path.join(lower, 'opencode.db-wal'));
  const unprivate = path.join(state, 'opencode-data');
  mkdirSync(unprivate, { mode: 0o755 });
  chmodSync(unprivate, 0o755);
  assert.throws(args, { code: 'OPENCODE_WRITE_RUNTIME_UNAVAILABLE' });
  const release = runtime.acquire();
  try {
    assert.throws(() => removeOpenCodeWriteOverlay(state, runtime.key), { code: 'OPENCODE_WRITE_RUNTIME_CLEANUP_FAILED' });
  } finally {
    release();
  }
  assert.equal(existsSync(unprivate), true);
});

test('OpenCode overlay never treats an existing bind alias as the writable copy', { skip: process.platform !== 'linux' }, t => {
  const detection = detectBubblewrap();
  if (process.env.BLACK_GRAVITY_REQUIRE_BWRAP === '1') assert.ok(detection.available, detection.reason ?? 'Bubblewrap unavailable');
  if (!detection.available) return t.skip('Requires Bubblewrap mount namespace');
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'bg-oc-overlay-alias-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [copy, lower, config, state, protectedDirectory] =
    ['copy', 'opencode', 'config', 'state', 'source'].map(name => path.join(root, name)) as [string, string, string, string, string];
  for (const directory of [copy, lower, config, state, protectedDirectory]) mkdirSync(directory, { mode: 0o700 });
  const protectedChild = path.join(protectedDirectory, 'child');
  mkdirSync(protectedChild);
  const modules = fileURLToPath(new URL('../../', import.meta.url));
  const executable = realpathSync(process.execPath);
  const sandboxModule = new URL('../src/opencode-write-sandbox.js', import.meta.url);
  const code = `
import assert from 'node:assert/strict';
import {openCodeWriteSandbox} from ${JSON.stringify(sandboxModule.href)};
const [copy, config, state, project, data] = process.argv.slice(1);
assert.throws(() => openCodeWriteSandbox(copy, process.execPath, config, {XDG_DATA_HOME: data}, {
  stateDirectory: state, key: 'alias', protectedRoots: [project], acquire: () => () => {},
}), {code:'OPENCODE_WRITE_UNCONTAINED'});
`;
  const result = spawnSync(detection.path!, [
    ...openCodeSandboxBase(), '--ro-bind', root, root,
    '--ro-bind', modules, modules,
    '--ro-bind', executable, executable,
    '--ro-bind', protectedChild, copy, '--chdir', OPEN_CODE_RUNTIME, '--',
    executable, '--input-type=module', '-e', code, copy, config, state, protectedDirectory, root,
  ], { cwd: '/', env: { HOME: OPEN_CODE_RUNTIME, TMPDIR: OPEN_CODE_RUNTIME }, timeout: 10_000, stdio: 'ignore' });
  assert.equal(result.status, 0);
});
