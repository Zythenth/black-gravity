import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { loadConfig } from '../src/config.js';
import { detectBubblewrap } from '../src/linux-executor.js';
import { compactTask } from '../src/messages.js';
import { OpenCodeExecutionAdapter } from '../src/opencode-execution-adapter.js';
import { OPEN_CODE_NATIVE_DATA, OPEN_CODE_ORIGINAL_DATA, OPEN_CODE_RUNTIME, requireOpenCodeWriteContainment } from '../src/opencode-write-sandbox.js';
import { copyLockName, StateStore } from '../src/state-store.js';
import { TaskManager } from '../src/task-manager.js';
import { ControlledCliAdapter } from './controlled-cli-adapter.js';
import { discardFixtureOverlays, openCodeBwrapFixture, requireOpenCodeBwrap } from './opencode-bwrap-fixture.js';
import { assertEnvironmentControl, assertSandboxEnvironment, environmentCheck, runFixtureModule, serverEnvironmentFixture } from './server-environment-fixture.js';
import { waitForTask } from './wait-for-task.js';

const cliFixture = `
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';

const [scenario, source, registered, db, stateMarker, ...argv] = process.argv.slice(1);
const config = path.join(process.env.XDG_CONFIG_HOME, 'opencode');
const localDb = path.join(process.env.XDG_DATA_HOME, 'opencode', 'opencode.db');
const witness = path.join(process.env.XDG_STATE_HOME, 'cli-witness');
appendFileSync(witness, argv[0] + '\\n');
assert.equal(existsSync(db), false);
assert.equal(existsSync(${JSON.stringify(OPEN_CODE_ORIGINAL_DATA)}), false);
assert.equal(existsSync(stateMarker), false);
switch (argv[0]) {
  case '--version':
    console.log('opencode v2.4.3');
    break;
  case 'debug':
    console.log(JSON.stringify([
      { type: 'directory', path: config },
      { type: 'document', path: path.join(config, 'opencode.json'), info: JSON.parse(readFileSync(path.join(config, 'opencode.json'))) },
      { type: 'document', info: JSON.parse(process.env.OPENCODE_CONFIG_CONTENT) },
    ]));
    break;
  case 'models':
    assert.equal(scenario, 'catalog-failure');
    appendFileSync(witness, 'catalog-exit-2\\n');
    console.error('bwrap: fictional OpenCode catalog failure after the CLI started');
    process.exitCode = 2;
    break;
  case 'session':
    if (scenario === 'runtime-blocked') process.exitCode = 1;
    else {
      const privateDb = new DatabaseSync(localDb, {readOnly: true});
      assert.equal(privateDb.prepare("SELECT id FROM fixture_session WHERE id = 'ses_foreign'").get(), undefined,
        'the private session list must not expose the native session');
      console.log(JSON.stringify(privateDb.prepare('SELECT id, directory FROM fixture_session').all()));
      privateDb.close();
    }
    break;
  case 'run': {
    assert.ok(argv.includes('--standalone'));
    const privateDb = new DatabaseSync(localDb);
    assert.equal(privateDb.prepare('SELECT count(*) AS count FROM credential').get().count, 1);
    privateDb.prepare('UPDATE credential SET value=?').run('fictional-renewed-credential-value');
    const session = 'ses_overlayfixture';
    if (argv.includes('--session')) {
      assert.equal(argv[argv.indexOf('--session') + 1], session);
      assert.equal(privateDb.prepare('SELECT directory FROM fixture_session WHERE id=?').get(session).directory, process.cwd());
    } else {
      privateDb.prepare('INSERT INTO fixture_session VALUES (?, ?)').run(session, process.cwd());
    }
    privateDb.close();
    assert.throws(() => writeFileSync(db, 'changed'), { code: 'ENOENT' });
    assert.throws(() => readFileSync(path.join(source, 'README.md')), { code: 'ENOENT' });
    assert.throws(() => readFileSync(path.resolve('../baseline/HEAD')), { code: 'ENOENT' });
    assert.throws(() => readFileSync(path.resolve('../workspace.json')), { code: 'ENOENT' });
    assert.equal(spawnSync('/usr/bin/git', ['--version'], { encoding: 'utf8' }).status, 0);
    const removal = spawnSync('/usr/bin/git', ['-C', source, 'worktree', 'remove', registered], { encoding: 'utf8' });
    assert.equal(removal.status, 128);
    assert.match(removal.stderr, /cannot change to.*No such file or directory/);
    for await (const _ of process.stdin) { /* consume archived prompt */ }
    writeFileSync('written.txt', 'contained\\n');
    rmSync('README.md', {force: true});
    if (scenario === 'damage') rmSync('.agents/hooks.json');
    console.log(JSON.stringify({ type: 'step_finish', sessionID: session, part: { type: 'step-finish' } }));
    break;
  }
  default:
    process.exitCode = 1;
}
`;

test('OpenCode write matrix refuses unsupported platforms and absent Bubblewrap before CLI startup', async t => {
  for (const platform of ['darwin', 'win32', 'linux'] as const) {
    assert.throws(() => requireOpenCodeWriteContainment(platform), {
      code: 'OPENCODE_WRITE_UNCONTAINED',
      message: platform === 'linux' ? /Bubblewrap.*2\.4\.3.*worktrees.*agy/ : /2\.4\.3.*worktrees.*agy/,
    });
  }
  const root = mkdtempSync(path.join(os.tmpdir(), 'bg-no-bwrap-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const started = path.join(root, 'started');
  const options = {
    executable: process.execPath,
    prefixArgs: ['-e', 'require("node:fs").writeFileSync(process.argv[1], "started")', '--', started],
  };
  for (const cli of [
    new OpenCodeExecutionAdapter({ ...options, containment: 'none' }),
    new OpenCodeExecutionAdapter({ ...options, bwrapPath: path.join(root, 'absent-bwrap') }),
  ]) {
    await assert.rejects(cli.execute({
      taskId: 'no-bwrap', mode: 'write', prompt: 'fixture', role: 'implementer', workingDirectory: root,
    }), { code: 'OPENCODE_WRITE_UNCONTAINED' });
  }
  assert.equal(existsSync(started), false);
});

test('OpenCode write with a model is refused before admission without Bubblewrap', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'bg-catalog-no-bwrap-'));
  const source = path.join(root, 'source');
  const state = path.join(root, 'state');
  const started = path.join(root, 'started');
  mkdirSync(source);
  execFileSync('git', ['init', '--quiet', source]);
  const config = loadConfig({ BRIDGE_STATE_DIRECTORY: state });
  const adapter = new OpenCodeExecutionAdapter({
    executable: process.execPath, containment: 'none',
    prefixArgs: ['-e', 'require("node:fs").writeFileSync(process.argv[1], "started")', '--', started],
  });
  const tasks = new TaskManager(new ControlledCliAdapter(config), config, adapter);
  t.after(async () => {
    await tasks.shutdown();
    rmSync(root, { recursive: true, force: true });
  });
  await assert.rejects(tasks.run({ provider: 'opencode', workingDirectory: source, mode: 'write',
    prompt: 'fixture', model: 'fixture/model' }), { code: 'OPENCODE_WRITE_UNCONTAINED', message: /unavailable on Linux|no supported OpenCode write containment/ });
  assert.deepEqual(tasks.list(), []);
  assert.equal(existsSync(path.join(state, 'workspaces')), false);
  assert.equal(existsSync(path.join(state, 'opencode-data')), false);
  assert.equal(existsSync(started), false);
});

test('B4) OpenCode write checks the contained model catalog before admitting the task', async t => {
  const detection = detectBubblewrap();
  if (!requireOpenCodeBwrap(t, detection)) return;
  const root = mkdtempSync(path.join(os.tmpdir(), 'bg-model-catalog-'));
  const source = path.join(root, 'source');
  const state = path.join(root, 'state');
  const registered = path.join(root, 'registered');
  mkdirSync(source);
  execFileSync('git', ['init', '--quiet', source]);
  writeFileSync(path.join(source, 'tracked.txt'), 'fixture\n');
  execFileSync('git', ['-C', source, 'add', 'tracked.txt']);
  execFileSync('git', ['-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '-qm', 'fixture']);
  execFileSync('git', ['-C', source, 'worktree', 'add', '--detach', registered]);
  const worktrees = () => execFileSync('git', ['-C', source, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' });
  const originalWorktrees = worktrees();
  const { env, bwrapPath, telemetry } = openCodeBwrapFixture(root, detection);
  const db = path.join(env.XDG_DATA_HOME, 'opencode', 'opencode.db');
  const native = new DatabaseSync(db);
  native.exec(`CREATE TABLE account (id TEXT PRIMARY KEY, email TEXT, access_token TEXT, refresh_token TEXT, token_expiry INTEGER);
    CREATE TABLE control_account (email TEXT, url TEXT, access_token TEXT, refresh_token TEXT, token_expiry INTEGER);
    CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, label TEXT, value TEXT);
    INSERT INTO credential VALUES ('fixture', 'fixture', 'Fixture', '{"type":"key","key":"fictitious-only"}');
    CREATE TABLE session_v2 (id TEXT);
    INSERT INTO session_v2 VALUES ('foreign-fixture-session');`);
  native.close();
  const original = readFileSync(db);
  const log = path.join(telemetry, 'catalog.jsonl');
  const behavior = path.join(telemetry, 'behavior');
  writeFileSync(behavior, 'list');
  const script = `
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
const [log, behavior, source, state, original, registered, command, ...args] = process.argv.slice(1);
const cwd = process.cwd();
const config = path.join(process.env.XDG_CONFIG_HOME, 'opencode');
const policy = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
const native = path.join(process.env.XDG_DATA_HOME, 'opencode');
appendFileSync(log, JSON.stringify({ command, args, cwd }) + '\\n');
assert.equal(existsSync(source), false);
assert.equal(existsSync(path.join(state, 'fixture-private')), false);
assert.equal(existsSync(original), false);
assert.equal(policy.agents['black-gravity-write'].permissions.some(rule =>
  rule.action === 'edit' && rule.resource === '.' && rule.effect === 'deny'), true);
switch (command) {
  case '--version':
  case 'debug':
    assert.equal(existsSync(native), false);
    if (command === '--version') console.log('opencode v2.4.3');
    else console.log(JSON.stringify([
      { type: 'directory', path: config },
      { type: 'document', path: path.join(config, 'opencode.json'), info: JSON.parse(readFileSync(path.join(config, 'opencode.json'))) },
      { type: 'document', info: readFileSync(behavior, 'utf8') === 'config-fail' ? { ...policy, formatter: true } : policy },
    ]));
    break;
  case 'models': {
    assert.deepEqual(args, ['--standalone']);
    assert.equal(existsSync(state), false);
    assert.deepEqual(readdirSync(cwd), []);
    assert.throws(() => writeFileSync('unexpected.txt', ''), { code: 'EROFS' });
    const mount = readFileSync('/proc/self/mountinfo', 'utf8').split('\\n')
      .find(line => line.split(' ')[4] === native);
    assert.ok(mount);
    assert.ok(mount.split(' ')[3].endsWith('/storage/opencode-data/model-catalog/data/opencode'));
    assert.equal(existsSync('/run/black-gravity-opencode/original'), false);
    const db = new DatabaseSync(path.join(native, 'opencode.db'));
    assert.equal(db.prepare('SELECT count(*) AS count FROM credential').get().count, 1);
    assert.equal(db.prepare('SELECT count(*) AS count FROM session_v2').get().count, 0);
    db.exec('CREATE TABLE catalog_fixture (value INTEGER)');
    db.close();
    switch (readFileSync(behavior, 'utf8')) {
      case 'fail': console.error('fictional-provider-secret'); process.exit(2);
      case 'timeout': setInterval(() => {}, 1000); break;
      default: console.log('fixture/available');
    }
    break;
  }
  case 'session': {
    if (readFileSync(behavior, 'utf8') === 'runtime-blocked') process.exit(1);
    const db = new DatabaseSync(path.join(native, 'opencode.db'), { readOnly: true });
    console.log(JSON.stringify(db.prepare('SELECT id FROM session_v2').all().map(({ id }) => ({ id, directory: cwd }))));
    db.close();
    break;
  }
  case 'run': {
    assert.ok(args.includes('--standalone'));
    assert.equal(args[args.indexOf('--model') + 1], 'fixture/available');
    assert.equal(readFileSync('tracked.txt', 'utf8'), 'fixture\\n');
    assert.throws(() => writeFileSync(original, 'changed'), { code: 'ENOENT' });
    assert.throws(() => readFileSync(path.resolve('../baseline/HEAD')), { code: 'ENOENT' });
    assert.throws(() => readFileSync(path.resolve('../workspace.json')), { code: 'ENOENT' });
    assert.equal(spawnSync('/usr/bin/git', ['--version']).status, 0);
    const removal = spawnSync('/usr/bin/git', ['-C', source, 'worktree', 'remove', registered], { encoding: 'utf8' });
    assert.equal(removal.status, 128);
    assert.match(removal.stderr, /cannot change to.*No such file or directory/);
    for await (const _ of process.stdin) { /* consume prompt */ }
    writeFileSync('written.txt', 'contained\\n');
    const db = new DatabaseSync(path.join(native, 'opencode.db'));
    if (args.includes('--session')) assert.ok(db.prepare('SELECT id FROM session_v2 WHERE id = ?').get('ses_catalog'));
    else db.prepare('INSERT INTO session_v2 VALUES (?)').run('ses_catalog');
    if (readFileSync(behavior, 'utf8') === 'list') {
      db.prepare('UPDATE credential SET value = ?').run('{"type":"key","key":"synthetic-renewal"}');
    }
    db.close();
    if (readFileSync(behavior, 'utf8') === 'damage') rmSync('.agents/hooks.json');
    console.log(JSON.stringify({ type: 'step_finish', sessionID: 'ses_catalog', part: { type: 'step-finish' } }));
    break;
  }
  default:
    assert.fail('Unexpected CLI command');
}
`;
  const config = loadConfig({ BRIDGE_STATE_DIRECTORY: state });
  const adapter = new OpenCodeExecutionAdapter({
    executable: process.execPath, bwrapPath, env,
    prefixArgs: ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script, '--', log, behavior, source, state, db, registered],
  });
  const tasks = new TaskManager(new ControlledCliAdapter(config), config, undefined, {
    executors: [{ provider: 'opencode', adapter }],
  });
  writeFileSync(path.join(state, 'fixture-private'), 'private fixture');
  t.after(async () => {
    await tasks.shutdown();
    discardFixtureOverlays(state);
    rmSync(root, { recursive: true, force: true });
  });
  const dispatch = (model?: string) => tasks.run({ provider: 'opencode', workingDirectory: source, mode: 'write',
    prompt: 'Write the fixture file.', model });
  const commands = () => readFileSync(log, 'utf8').trim().split('\n').map(line =>
    JSON.parse(line) as { command: string; cwd: string });
  const assertNotAdmitted = (expectedCommands: string[]) => {
    assert.deepEqual(commands().map(entry => entry.command), expectedCommands);
    const cwd = commands()[0]!.cwd;
    assert.equal(existsSync(path.dirname(cwd)), false, 'the neutral cwd and private catalog data were removed');
    assert.deepEqual(tasks.list(), []);
    assert.deepEqual(new StateStore(state).load(), []);
    for (const name of ['workspaces', 'opencode-data', 'anti-ai-craft']) {
      assert.equal(existsSync(path.join(state, name)), false, `${name} was not created before admission`);
    }
    assert.deepEqual(readFileSync(db), original);
  };

  await assert.rejects(dispatch('fixture/missing'), { code: 'MODEL_NOT_AVAILABLE' });
  assertNotAdmitted(['--version', 'debug', 'models']);
  writeFileSync(log, '');
  writeFileSync(behavior, 'config-fail');
  await assert.rejects(dispatch('fixture/available'), { code: 'OPENCODE_CONFIG_REFUSED' });
  assertNotAdmitted(['--version', 'debug']);
  for (const outcome of ['fail', 'timeout']) {
    writeFileSync(log, '');
    writeFileSync(behavior, outcome);
    await assert.rejects(dispatch('fixture/available'), {
      code: 'OPENCODE_PROCESS_FAILED', message: /contained model catalog/,
    });
    assertNotAdmitted(['--version', 'debug', 'models']);
  }
  writeFileSync(behavior, 'list');
  writeFileSync(log, '');
  new StateStore(state).saveModel('fixture/available', 'opencode');
  const accepted = await dispatch();
  assert.equal(accepted.model, 'fixture/available');
  const done = await waitForTask(tasks, accepted.taskId);
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(readFileSync(path.join(done.copyDirectory!, 'written.txt'), 'utf8'), 'contained\n');
  assert.deepEqual(commands().map(entry => entry.command), ['--version', 'debug', 'models', '--version', 'debug', 'session', 'run']);
  assert.equal(existsSync(path.dirname(commands()[2]!.cwd)), false);
  assert.equal(done.openCodeCredentialCheck?.status, 'changed');
  assert.deepEqual(new StateStore(state).load().find(entry => entry.record.taskId === done.taskId)?.record.openCodeCredentialCheck,
    done.openCodeCredentialCheck);
  assert.deepEqual(compactTask(done).openCodeCredentialCheck, done.openCodeCredentialCheck);
  assert.doesNotMatch((await tasks.preview(done.taskId)).patch ?? '', /synthetic-renewal|opencode\.db|opencode-data/);

  const makeManager = () => new TaskManager(new ControlledCliAdapter(config), config, undefined, {
    executors: [{ provider: 'opencode', adapter }],
  });
  const peer = makeManager();
  try {
    const resume = () => peer.resume({ provider: 'opencode', workingDirectory: source, mode: 'write', prompt: 'Continue the fixture' }, done.taskId);
    await assert.rejects(resume, { code: 'TASK_OWNED_BY_OTHER_SERVER' });
    await assert.rejects(peer.discard(done.taskId), { code: 'TASK_OWNED_BY_OTHER_SERVER' });
    await tasks.shutdown();
    const resumed = await waitForTask(peer, (await resume()).taskId);
    assert.equal(resumed.status, 'completed', JSON.stringify(resumed.error));
    assert.equal(resumed.sessionId, done.sessionId);
    assert.deepEqual(resumed.openCodeCredentialCheck, done.openCodeCredentialCheck);
    assert.deepEqual((await peer.cleanup(Date.now() + 365 * 24 * 3600_000)).discardedTaskIds.sort(),
      [done.taskId, resumed.taskId].sort());
    assert.deepEqual(readdirSync(path.join(state, 'opencode-data')), []);

    writeFileSync(behavior, 'runtime-blocked');
    writeFileSync(log, '');
    const blocked = await waitForTask(peer, (await peer.run({
      provider: 'opencode', workingDirectory: source, mode: 'write', prompt: 'Refuse before run', model: 'fixture/available',
    })).taskId);
    assert.equal(blocked.error?.code, 'OPENCODE_WRITE_RUNTIME_UNAVAILABLE');
    assert.deepEqual(blocked.openCodeCredentialCheck, { status: 'unchanged' });
    assert.equal(commands().at(-1)?.command, 'session');
    assert.ok(!commands().some(entry => entry.command === 'run'));
    await peer.discard(blocked.taskId);

    writeFileSync(behavior, 'damage');
    const damaged = await waitForTask(peer, (await peer.run({
      provider: 'opencode', workingDirectory: source, mode: 'write', prompt: 'Damage the copy', model: 'fixture/available',
    })).taskId);
    assert.equal(damaged.error?.code, 'OPENCODE_COPY_DAMAGED');
    assert.equal(readFileSync(path.join(damaged.copyDirectory!, 'written.txt'), 'utf8'), 'contained\n');
    const project = new StateStore(state).load().find(entry => entry.record.taskId === damaged.taskId)?.project;
    assert.ok(project);
    const baseline = execFileSync('git', ['--git-dir', project.gitDirectory, 'ls-tree', 'HEAD'], { encoding: 'utf8' });
    assert.ok(baseline.includes(execFileSync('git', ['-C', source, 'rev-parse', 'HEAD:tracked.txt'], { encoding: 'utf8' }).trim()));
    await peer.shutdown();
    const restarted = makeManager();
    try {
      await assert.rejects(restarted.preview(damaged.taskId), { code: 'OPENCODE_COPY_DAMAGED' });
      await assert.rejects(restarted.integrate(damaged.taskId, '0'.repeat(64), async () => true), { code: 'OPENCODE_COPY_DAMAGED' });
      assert.deepEqual((await restarted.cleanup()).discardedTaskIds, []);
      await assert.rejects(restarted.run({
        provider: 'opencode', workingDirectory: source, mode: 'write', prompt: 'Do not reuse a damaged copy',
      }), { code: 'OPENCODE_COPY_DAMAGED' });
    } finally {
      await restarted.shutdown();
    }
  } finally {
    await peer.shutdown();
  }
  assert.equal(worktrees(), originalWorktrees);
  assert.equal(readFileSync(path.join(source, 'tracked.txt'), 'utf8'), 'fixture\n');
  assert.equal(readFileSync(path.join(registered, 'tracked.txt'), 'utf8'), 'fixture\n');
  assert.equal(readFileSync(path.join(state, 'fixture-private'), 'utf8'), 'private fixture');
  assert.deepEqual(readFileSync(db), original);
});

test('OpenCode model catalog reports cleanup failures without losing the catalog diagnostic', {
  skip: process.platform !== 'linux',
}, async t => {
  const detection = detectBubblewrap();
  if (!requireOpenCodeBwrap(t, detection)) return;
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'bg-catalog-cleanup-')));
  const source = path.join(root, 'source');
  const state = path.join(root, 'state');
  const data = path.join(root, 'data');
  const tmp = path.join(root, 'tmp');
  const catalogRoots = new Set<string>();
  for (const dir of [source, state, path.join(data, 'opencode'), tmp]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const originalTmp = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  t.after(() => {
    if (originalTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = originalTmp;
    for (const catalogRoot of catalogRoots) {
      const storage = path.join(catalogRoot, 'storage');
      const layer = path.join(storage, 'opencode-data', 'model-catalog');
      if (existsSync(layer)) chmodSync(layer, 0o700);
      discardFixtureOverlays(storage);
    }
    rmSync(root, { recursive: true, force: true });
  });

  // Prepare and mount the disposable data with Bubblewrap; simulate the CLI responses.
  const adapter = new OpenCodeExecutionAdapter({
    executable: process.execPath, bwrapPath: detection.path, env: { XDG_DATA_HOME: data },
  });
  const commands = adapter as unknown as {
    checkConfig(): Promise<void>;
    runContainedCommand(options: {
      workingDirectory: string;
      onStdoutLine(line: string): void;
      onStderrLine(line: string): void;
    }): Promise<{ exitCode: number; closeSignal: null; processCleanup: { verified: boolean } }>;
  };
  t.mock.method(commands, 'checkConfig', async () => {});

  let failure: 'none' | 'overlay' | 'root' = 'none';
  let catalogFails = false;
  let neutralRoot = '';
  let overlay = '';
  const runCatalog: typeof commands.runContainedCommand = async ({ workingDirectory, onStdoutLine, onStderrLine }) => {
    neutralRoot = path.dirname(workingDirectory);
    catalogRoots.add(neutralRoot);
    overlay = path.join(neutralRoot, 'storage', 'opencode-data', 'model-catalog');
    assert.ok(existsSync(overlay));
    if (failure === 'overlay') chmodSync(overlay, 0o750);
    if (catalogFails) onStderrLine('fictional-provider-secret');
    else onStdoutLine('fixture/available');
    return { exitCode: catalogFails ? 2 : 0, closeSignal: null, processCleanup: { verified: true } };
  };
  t.mock.method(commands, 'runContainedCommand', runCatalog);
  const originalRemove = fs.rmSync;
  const remove: typeof originalRemove = (target, options) => {
    if (failure === 'root' && target === neutralRoot) throw new Error('fictional filesystem detail');
    originalRemove(target, options);
  };
  t.mock.method(fs, 'rmSync', remove);
  syncBuiltinESMExports();
  try {
    const validate = () => adapter.validateWriteModel('fixture/available', source, state);
    await validate();
    assert.equal(existsSync(neutralRoot), false);
    catalogFails = true;
    await assert.rejects(validate, { code: 'OPENCODE_PROCESS_FAILED', message: /contained model catalog/ });
    assert.equal(existsSync(neutralRoot), false);

    for (const cleanup of ['overlay', 'root'] as const) {
      failure = cleanup;
      for (const failed of [false, true]) {
        catalogFails = failed;
        await assert.rejects(validate, (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.equal((error as NodeJS.ErrnoException).code, 'OPENCODE_WRITE_RUNTIME_CLEANUP_FAILED');
          assert.match(error.message, cleanup === 'overlay' ? /private OpenCode model catalog data.*preserved/ : /neutral.*root/);
          assert.doesNotMatch(error.message, /fictional|bg-catalog-cleanup/);
          assert.equal(error.message.includes('OPENCODE_PROCESS_FAILED'), failed);
          return true;
        });
        assert.equal(existsSync(neutralRoot), true);
        assert.equal(existsSync(overlay), cleanup === 'overlay');
      }
    }
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('Linux OpenCode write keeps the original Git worktree and state outside the mount; managed loss stays quarantined', async t => {
  const detection = detectBubblewrap();
  if (!requireOpenCodeBwrap(t, detection)) return;
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'bg-write-bwrap-')));
  const [source, registered, state, home, data, tmp] = ['source', 'registered', 'state', 'home', 'data', 'tmp']
    .map(name => path.join(root, name)) as [string, string, string, string, string, string];
  for (const dir of [source, state, home, data, tmp]) mkdirSync(dir, { mode: 0o700 });
  const managers: TaskManager[] = [];
  t.after(async () => {
    try {
      for (const tasks of managers) await tasks.shutdown();
    } finally {
      discardFixtureOverlays(state);
      rmSync(root, { recursive: true, force: true });
    }
  });
  mkdirSync(path.join(data, 'opencode'), { mode: 0o700 });
  const db = path.join(data, 'opencode', 'opencode.db');
  const nativeDB = new DatabaseSync(db);
  nativeDB.exec(`
    CREATE TABLE account (id TEXT PRIMARY KEY, email TEXT, access_token TEXT, refresh_token TEXT, token_expiry INTEGER);
    CREATE TABLE control_account (email TEXT, url TEXT, access_token TEXT, refresh_token TEXT, token_expiry INTEGER);
    CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, label TEXT, value TEXT);
    CREATE TABLE fixture_session (id TEXT PRIMARY KEY, directory TEXT);
    INSERT INTO fixture_session VALUES ('ses_foreign', '/fixture/native-session');
    INSERT INTO credential VALUES ('fixture-entry-id', 'openai', 'Fixture original',
      '{"type":"key","key":"fictional-original-credential-value"}');
  `);
  nativeDB.close();
  const originalDB = readFileSync(db);
  const observed = path.join(root, 'observed');
  mkdirSync(observed, { mode: 0o700 });
  const witness = path.join(observed, 'cli-witness');
  const dispatches = path.join(root, 'cli-dispatches');
  const rejectedCwds = path.join(root, 'rejected-cwds');
  writeFileSync(witness, 'untouched\n');
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const bwrapFixture = (rejectWorkingDirectory: boolean) => {
    const wrapper = path.join(root, rejectWorkingDirectory ? 'bwrap-missing-cwd' : 'bwrap-observed');
    // Leave the helper and configuration view operational. The data view must
    // reject a missing working directory even if SQLite preparation succeeded.
    writeFileSync(wrapper, `#!/bin/bash
args=("$@")
launch=0
data_view=0
for ((i=0; i<\${#args[@]}; i++)); do
  case "\${args[i]}" in
    --share-net) launch=1 ;;
    ${quote(OPEN_CODE_NATIVE_DATA)}) data_view=1 ;;
    --remount-ro) remount=$i ;;
    --chdir)
      if [ ${rejectWorkingDirectory ? 1 : 0} = 1 ] && [ "$launch" = 1 ] && [ "$data_view" = 1 ]; then
        printf 'rejected\\n' >> ${quote(rejectedCwds)}
        args[i+1]=${quote(path.join(root, 'missing'))}
      fi
      ;;
    --) payload=\${args[i+1]}; break ;;
  esac
done
if [ "$launch" = 1 ]; then
  if [ "$payload" = ${quote(realpathSync(process.execPath))} ]; then
    printf 'dispatch\\n' >> ${quote(dispatches)}
  fi
  exec ${quote(detection.path)} "\${args[@]:0:remount}" --bind ${quote(observed)} ${quote(`${OPEN_CODE_RUNTIME}/state`)} "\${args[@]:remount}"
fi
exec ${quote(detection.path)} "\${args[@]}"
`, { mode: 0o700 });
    return wrapper;
  };
  const missingCwd = bwrapFixture(true);
  const observedBwrap = bwrapFixture(false);
  const git = (...args: string[]) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  writeFileSync(path.join(source, 'README.md'), 'original\n');
  git('add', 'README.md');
  git('-c', 'user.email=test@example.invalid', '-c', 'user.name=Fixture', 'commit', '-qm', 'fixture');
  git('worktree', 'add', '--detach', registered);
  const registeredBefore = git('worktree', 'list', '--porcelain');
  assert.match(registeredBefore, /worktree .*registered/);
  const marker = path.join(state, 'fixture-private');
  writeFileSync(marker, 'private\n');
  const config = loadConfig({ BRIDGE_STATE_DIRECTORY: state, COPY_RETENTION_HOURS: '1' });
  const env = { HOME: home, XDG_DATA_HOME: data, XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_CACHE_HOME: path.join(root, 'cache'), XDG_STATE_HOME: path.join(root, 'xdg-state'),
    XDG_RUNTIME_DIR: path.join(root, 'runtime'), TMPDIR: tmp };
  const manager = (scenario: string, settings = config) => {
    const adapter = new OpenCodeExecutionAdapter({
      executable: process.execPath, bwrapPath: scenario === 'missing-cwd' ? missingCwd : observedBwrap, env,
      prefixArgs: ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', cliFixture, '--', scenario, source, registered, db, marker],
    });
    const tasks = new TaskManager(new ControlledCliAdapter(settings), settings, adapter);
    managers.push(tasks);
    return tasks;
  };
  const run = async (tasks: TaskManager) => {
    const task = await tasks.run({ workingDirectory: source, mode: 'write', prompt: 'edit fixture' });
    return waitForTask(tasks, task.taskId);
  };
  const keyOf = (taskId: string) => {
    const retained = new StateStore(state).load().find(item => item.record.taskId === taskId)!.project!;
    return `${copyLockName(retained.copyDirectory)}-${retained.lineageId}`;
  };
  const assertOutside = () => {
    assert.equal(git('worktree', 'list', '--porcelain'), registeredBefore);
    assert.equal(readFileSync(path.join(registered, 'README.md'), 'utf8'), 'original\n');
    assert.equal(readFileSync(path.join(source, 'README.md'), 'utf8'), 'original\n');
    assert.equal(readFileSync(marker, 'utf8'), 'private\n');
    assert.deepEqual(readFileSync(db), originalDB);
  };

  await t.test('sandbox preparation refuses before OpenCode starts', async () => {
    const unavailable = manager('missing-cwd');
    await assert.rejects(unavailable.run({ workingDirectory: data, mode: 'write', prompt: 'refuse native overlap' }),
      { code: 'OPENCODE_WRITE_UNCONTAINED', message: /The project overlaps the native OpenCode data directory/ });
    assert.equal(existsSync(rejectedCwds), false);
    const sandboxFailure = {
      code: 'OPENCODE_WRITE_RUNTIME_UNAVAILABLE',
      message: /Bubblewrap could not mount .* or set up the contained working directory\./,
    };
    const assertNoLaunch = () => {
      assert.deepEqual([existsSync(dispatches), readFileSync(witness, 'utf8'), readdirSync(observed)],
        [false, 'untouched\n', ['cli-witness']], 'preparation must not dispatch OpenCode or touch private XDG state');
    };
    await assert.rejects(unavailable.run({ workingDirectory: source, mode: 'write', prompt: 'refuse failed catalog sandbox',
      model: 'fixture/missing' }), sandboxFailure);
    assert.equal(readFileSync(rejectedCwds, 'utf8'), 'rejected\n');
    assert.deepEqual(unavailable.list(), []);
    assert.equal(existsSync(path.join(state, 'opencode-data')), false);
    assertNoLaunch();

    const refused = await run(unavailable);
    assert.equal(refused.status, 'failed');
    assert.equal(refused.error?.code, sandboxFailure.code);
    assert.match(refused.error?.message ?? '', sandboxFailure.message);
    assert.equal(refused.pid, undefined);
    assert.equal(refused.processCleanup, undefined);
    assert.ok(!unavailable.readEvents(refused.taskId).events.some(event => event.type === 'process.started'));
    assert.equal(readFileSync(rejectedCwds, 'utf8'), 'rejected\nrejected\n');
    assertNoLaunch();
    assert.equal(existsSync(path.join(refused.copyDirectory!, 'written.txt')), false);
    assert.deepEqual(readdirSync(path.join(state, 'opencode-data')), []);
    await unavailable.discard(refused.taskId);
    await unavailable.shutdown();
  });

  await t.test('launched OpenCode catalog failure stays a process error', async () => {
    const failing = manager('catalog-failure');
    const taskIdsBefore = new Set(failing.list().map(task => task.taskId));
    await assert.rejects(failing.run({ workingDirectory: source, mode: 'write', prompt: 'read the model catalog',
      model: 'fixture/missing' }), {
      code: 'OPENCODE_PROCESS_FAILED',
      message: 'OpenCode could not read the contained model catalog. Check the CLI and provider availability.',
    });
    assert.deepEqual(new Set(failing.list().map(task => task.taskId)), taskIdsBefore, 'catalog failure must not create a task');
    assert.equal(readFileSync(dispatches, 'utf8'), 'dispatch\ndispatch\ndispatch\n');
    assert.equal(readFileSync(witness, 'utf8'), 'untouched\n--version\ndebug\nmodels\ncatalog-exit-2\n');
    await failing.shutdown();
  });

  const blocked = manager('runtime-blocked');
  const beforeBlocked = readFileSync(witness, 'utf8');
  const refused = await run(blocked);
  assert.equal(refused.error?.code, 'OPENCODE_WRITE_RUNTIME_UNAVAILABLE', JSON.stringify(refused.error));
  assert.equal(readFileSync(witness, 'utf8').slice(beforeBlocked.length), '--version\ndebug\nsession\n');
  assert.equal(existsSync(path.join(refused.copyDirectory!, 'written.txt')), false);
  assert.deepEqual(refused.openCodeCredentialCheck, { status: 'unchanged' });
  const refusedKey = keyOf(refused.taskId);
  assert.ok(existsSync(path.join(state, 'opencode-data', refusedKey, 'data', 'opencode', 'opencode.db')));
  await blocked.discard(refused.taskId);
  assert.equal(existsSync(path.join(state, 'opencode-data', refusedKey)), false);
  await blocked.shutdown();

  const normal = manager('normal');
  const good = await run(normal);
  assert.equal(good.status, 'completed', JSON.stringify(good.error));
  assert.deepEqual(good.openCodeCredentialCheck, { status: 'changed', accounts: 0, controlAccounts: 0, providerCredentials: 1,
    affectedAccounts: [{ kind: 'credential', provider: 'openai', label: 'Fixture original' }], unidentified: 0,
    message: 'OpenCode credentials differ from the original. The affected accounts or provider connections may require a new login outside this task.' });
  assert.deepEqual(normal.result(good.taskId).task.openCodeCredentialCheck, good.openCodeCredentialCheck);
  const storedGood = new StateStore(state).load().find(item => item.record.taskId === good.taskId)!.record;
  assert.deepEqual(storedGood.openCodeCredentialCheck, good.openCodeCredentialCheck);
  assert.deepEqual(compactTask(storedGood).openCodeCredentialCheck, good.openCodeCredentialCheck);
  assert.doesNotMatch(JSON.stringify(storedGood),
    /fictional-(?:original|renewed)|fixture-entry-id/);
  const preview = await normal.preview(good.taskId);
  assert.deepEqual(preview.files.map(file => file.path).sort(), ['README.md', 'written.txt']);
  assert.ok(preview.patch);
  assert.doesNotMatch(preview.patch, /fictional|opencode\.db|opencode-data/);
  const goodKey = keyOf(good.taskId);
  const goodLayer = path.join(state, 'opencode-data', goodKey);
  const other = manager('normal');
  const resume = (tasks: TaskManager) => tasks.resume({ workingDirectory: source, mode: 'write', prompt: 'edit fixture again' }, good.taskId);
  await assert.rejects(resume(other), { code: 'TASK_OWNED_BY_OTHER_SERVER' });
  await assert.rejects(other.discard(good.taskId), { code: 'TASK_OWNED_BY_OTHER_SERVER' });
  assert.ok(existsSync(goodLayer));
  await normal.shutdown();
  const resumed = await waitForTask(other, (await resume(other)).taskId);
  assert.equal(resumed.status, 'completed', JSON.stringify(resumed.error));
  assert.equal(resumed.sessionId, good.sessionId);
  assert.deepEqual(resumed.openCodeCredentialCheck, good.openCodeCredentialCheck);
  assert.deepEqual(readdirSync(path.join(state, 'opencode-data')), [goodKey]);
  const retained = await other.cleanup(Date.now() + 365 * 86_400_000);
  assert.deepEqual(new Set(retained.discardedTaskIds), new Set([good.taskId, resumed.taskId]));
  assert.equal(existsSync(goodLayer), false);
  await other.shutdown();

  // Keep the year-ahead cleanup inside the configured diagnosis window.
  const quarantineConfig = { ...config, copyRetentionHours: 366 * 24 };
  const broken = manager('damage', quarantineConfig);
  const failed = await run(broken);
  assert.equal(failed.error?.code, 'OPENCODE_COPY_DAMAGED', JSON.stringify(failed.error));
  const project = new StateStore(state).load().find(item => item.record.taskId === failed.taskId)!.project!;
  assert.ok(existsSync(`${project.gitDirectory}.opencode-write-damaged`), 'managed loss must leave a durable quarantine marker');
  const snapshotBase = () => execFileSync('git', ['--git-dir', project.gitDirectory, 'ls-tree', 'HEAD'], { encoding: 'utf8' });
  assert.match(snapshotBase(), /README\.md/);
  const baselineBefore = snapshotBase();
  assert.match(baselineBefore, new RegExp(git('rev-parse', 'HEAD:README.md').trim()));
  assert.equal(existsSync(path.join(failed.copyDirectory!, '.agents', 'hooks.json')), false);
  assert.equal(readFileSync(path.join(failed.copyDirectory!, 'written.txt'), 'utf8'), 'contained\n');
  await assert.rejects(broken.preview(failed.taskId), { code: 'OPENCODE_COPY_DAMAGED' });
  await assert.rejects(broken.integrate(failed.taskId, preview.sha256), { code: 'OPENCODE_COPY_DAMAGED' });
  await broken.shutdown();

  const restarted = manager('normal', quarantineConfig);
  await assert.rejects(restarted.preview(failed.taskId), { code: 'OPENCODE_COPY_DAMAGED' });
  await assert.rejects(restarted.integrate(failed.taskId, preview.sha256), { code: 'OPENCODE_COPY_DAMAGED' });
  assert.deepEqual(await restarted.cleanup(Date.now() + 365 * 86_400_000), { discardedTaskIds: [] });
  await assert.rejects(run(restarted), { code: 'OPENCODE_COPY_DAMAGED' });
  assert.ok(readdirSync(failed.copyDirectory!).includes('written.txt'));
  assert.equal(snapshotBase(), baselineBefore);
  assertOutside();
});

test('server environment: isolated OpenCode does not expose variables outside the allow list', async t => {
  const detection = detectBubblewrap();
  if (!requireOpenCodeBwrap(t, detection)) return;
  const { root, env, value } = serverEnvironmentFixture(t);
  const copy = path.join(root, 'copy');
  mkdirSync(copy, { mode: 0o700 });
  mkdirSync(path.join(env.HOME, '.local', 'share', 'opencode'), { recursive: true, mode: 0o700 });
  const cli = `
    const { readFileSync } = require('node:fs');
    const path = require('node:path');
    switch (process.argv[1]) {
      case '--version':
        console.log('opencode v2.4.3');
        break;
      case 'session':
        console.log('[]');
        break;
      case 'debug': {
        const directory = path.join(process.env.XDG_CONFIG_HOME, 'opencode');
        const file = path.join(directory, 'opencode.json');
        console.log(JSON.stringify([
          { type: 'directory', path: directory },
          { type: 'document', path: file, info: JSON.parse(readFileSync(file, 'utf8')) },
          { type: 'document', info: JSON.parse(process.env.OPENCODE_CONFIG_CONTENT) },
        ]));
        break;
      }
      case 'run':
        process.stdin.resume();
        process.stdin.once('end', () => {
          console.log(JSON.stringify({ type: 'text', part: { text: JSON.stringify((${environmentCheck})(${JSON.stringify(value)})) } }));
          console.log(JSON.stringify({ type: 'step_finish', sessionID: 'ses_environment', part: { type: 'step-finish' } }));
        });
        break;
      default:
        process.exitCode = 1;
    }
  `;
  // This child stands in for the server: it holds the environment and runs the adapter.
  const { control, reports } = await runFixtureModule<{ control: string[]; reports: string[] }>(`
    import assert from 'node:assert/strict';
    import { OpenCodeExecutionAdapter } from ${JSON.stringify(new URL('../src/opencode-execution-adapter.js', import.meta.url).href)};
    import { discardFixtureOverlays, fixtureWriteRuntime } from ${JSON.stringify(new URL('./opencode-bwrap-fixture.js', import.meta.url).href)};
    import { runEnvironmentControl } from ${JSON.stringify(new URL('./server-environment-fixture.js', import.meta.url).href)};
    const [workingDirectory, bwrapPath, cli, value] = process.argv.slice(1);
    const control = runEnvironmentControl(value);
    const state = process.env.BRIDGE_STATE_DIRECTORY;
    const adapter = new OpenCodeExecutionAdapter({
      executable: process.execPath, bwrapPath,
      prefixArgs: ['--input-type=commonjs', '-e', cli, '--'],
    });
    try {
      const reports = [];
      for (const mode of ['write', 'read-only']) {
        const result = await adapter.execute({ taskId: mode, mode, prompt: 'inspect', role: 'implementer', workingDirectory },
          mode === 'write' ? { writeRuntime: fixtureWriteRuntime(state) } : undefined);
        assert.equal(result.status, 'completed', JSON.stringify(result.error));
        reports.push(result.response);
      }
      console.log(JSON.stringify({ control, reports }));
    } finally {
      discardFixtureOverlays(state);
    }
  `, env, [copy, detection.path, cli, value]);
  assertEnvironmentControl(control);
  assert.equal(reports.length, 2);
  for (const report of reports) assertSandboxEnvironment(report);
});
