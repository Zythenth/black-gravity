import assert from 'node:assert/strict';
import processes, { execFileSync, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import test, { type TestContext } from 'node:test';
import { waitForTask } from './wait-for-task.js';
import { CliAdapter } from '../src/cli-adapter.js';
import { loadConfig } from '../src/config.js';
import { createProjectCopy } from '../src/isolation.js';
import { OpenCodeExecutionAdapter } from '../src/opencode-execution-adapter.js';
import type { TaskOwner } from '../src/process-tree.js';
import { copyLockName, StateStore } from '../src/state-store.js';
import { TaskManager } from '../src/task-manager.js';
import { BridgeError, OPENCODE_WRITE_DATA_DIRECTORY, type TaskRecord } from '../src/types.js';
import { TASK_ARCHIVES_DIR_NAME, canonicalWorkspacePaths } from '../src/workspace-paths.js';

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-capacity-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const state = path.join(root, 'state'), source = path.join(root, 'project');
  fs.mkdirSync(source);
  const config = loadConfig({ BRIDGE_STATE_DIRECTORY: state, BRIDGE_TEST_EXECUTOR: 'agy', AGY_PATH: process.execPath });
  const adapter = new CliAdapter(config, [fileURLToPath(new URL('../../tests/mock-agy.mjs', import.meta.url))]);
  const manager = () => new TaskManager(adapter, config, undefined, { linuxBwrapDetection: { available: false } });
  return { root, state, source, config, adapter, manager };
}
const copyName = 'copy-' + '1'.repeat(64);
const full = () => Object.assign(new Error('Simulated write failure'), { code: 'ENOSPC' });

for (const prefix of ['', '{']) test('a failed copy-lock write of ' + prefix.length + ' bytes leaves the next owner free to acquire', t => {
  const { state } = fixture(t), store = new StateStore(state), lock = path.join(state, copyName + '.lock');
  const original = fs.writeFileSync;
  let failed = false;
  const hook = t.mock.method(fs, 'writeFileSync', ((target, data, options) => {
    if (!failed && (target === lock || (typeof target === 'number' && fs.readdirSync(state).some(name => name.startsWith(copyName + '.lock.'))))) {
      failed = true;
      original(target, prefix, options); // exclusive creation succeeds before the write runs out of space
      throw full();
    }
    return original(target, data, options);
  }) satisfies typeof fs.writeFileSync);
  syncBuiltinESMExports();
  try { assert.throws(() => store.acquire(copyName), { code: 'ENOSPC' }); }
  finally { hook.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(failed, true);
  new StateStore(state).acquire(copyName)();
});

test('an abandoned empty copy lock is recovered under the recovery gate', t => {
  const { state } = fixture(t), store = new StateStore(state), lock = path.join(state, copyName + '.lock');
  fs.writeFileSync(lock, '', { mode: 0o600 });
  const old = new Date(Date.now() - 3600_000);
  fs.utimesSync(lock, old, old);
  store.acquire(copyName)();
  assert.equal(fs.existsSync(lock), false);
});

test('an empty legacy record that publishes while recovery is taking the gate survives', t => {
  const { state } = fixture(t), store = new StateStore(state), file = path.join(state, copyName + '.lock');
  const old = new Date(Date.now() - 3600_000);
  fs.writeFileSync(file, ''); fs.utimesSync(file, old, old);
  const token = randomUUID(), published = JSON.stringify({ version: 1, pid: process.pid, token });
  const inspect = fs.lstatSync;
  let inspections = 0;
  const hook = t.mock.method(fs, 'lstatSync', ((...args: Parameters<typeof fs.lstatSync>) => {
    const stat = inspect(...args);
    if (args[0] === file && ++inspections === 2) fs.writeFileSync(file, published);
    return stat;
  }) as typeof fs.lstatSync);
  syncBuiltinESMExports();
  try {
    assert.throws(() => store.acquire(copyName), { code: 'STATE_BUSY' });
    assert.equal(fs.readFileSync(file, 'utf8'), published);
  } finally { hook.mock.restore(); syncBuiltinESMExports(); }
});

test('fresh empty, live and ambiguous copy locks remain protected', t => {
  const { state } = fixture(t), store = new StateStore(state), file = path.join(state, copyName + '.lock');
  const release = store.acquire(copyName);
  assert.throws(() => store.acquire(copyName), { code: 'STATE_BUSY' }); release();
  for (const value of ['', '{']) {
    fs.writeFileSync(file, value, { flag: 'wx' });
    assert.throws(() => store.acquire(copyName), { code: 'STATE_BUSY' });
    assert.equal(fs.readFileSync(file, 'utf8'), value);
    fs.unlinkSync(file);
  }
});

test('only the verified completed outcome survives a failed final snapshot write and restart', async t => {
  const { source, state, manager, adapter } = fixture(t);
  execFileSync('git', ['init', '--quiet', source]);
  fs.writeFileSync(path.join(source, 'source.txt'), 'fixture');
  await adapter.discover();
  const tasks = manager(), original = fs.writeFileSync;
  let failures = 0;
  const attempted = new AbortController();
  const hook = t.mock.method(fs, 'writeFileSync', ((target, data, options) => {
    if (typeof target === 'string' && path.dirname(target) === state && target.includes('.json.') && target.endsWith('.tmp') &&
        typeof data === 'string' && data.startsWith('{') && JSON.parse(data).record?.status === 'completed') {
      failures++; attempted.abort();
      throw full();
    }
    return original(target, data, options);
  }) satisfies typeof fs.writeFileSync);
  syncBuiltinESMExports();
  let id: string, evidence: TaskRecord;
  try {
    id = (await tasks.run({ prompt: 'test', workingDirectory: source })).taskId;
    await tasks.wait(id, 0, 60, attempted.signal).catch(error => { if (error.code !== 'WAIT_CANCELLED') throw error; });
    assert.ok(failures > 0, 'fixture must reach the final completed snapshot write');
    const before = evidence = new StateStore(state).load()[0]!.record;
    assert.notEqual(before.status, 'completed');
    const observer = manager();
    try { assert.equal(observer.status(id).status, before.status, 'do not take ownership from a live server'); }
    finally { await observer.shutdown(); }
  } finally { hook.mock.restore(); syncBuiltinESMExports(); await tasks.shutdown(); }
  const recovered = manager();
  try {
    assert.equal(recovered.status(id).status, 'completed');
    assert.ok(evidence.result);
    assert.equal(evidence.exitCode, 0);
    assert.equal(evidence.processCleanup?.verified, true);
    assert.equal(recovered.readEvents(id).events.filter(e => e.type === 'task.completed').length, 1);
  } finally { await recovered.shutdown(); }
});

test('missing or premature completion evidence keeps the interrupted outcome', async t => {
  const { source, state, manager } = fixture(t), store = new StateStore(state);
  const now = new Date().toISOString();
  const previous = manager();
  const owner = (previous as unknown as { taskOwner: TaskOwner }).taskOwner;
  await previous.shutdown();
  for (const scenario of ['no-result', 'nonzero', 'unclean', 'unfinished']) {
    const record: TaskRecord = { taskId: randomUUID(), status: 'running', workingDirectory: source, prompt: 'test', createdAt: now,
      result: scenario === 'no-result' ? undefined : { response: 'done' }, exitCode: scenario === 'nonzero' ? 1 : 0,
      processCleanup: { verified: scenario !== 'unclean', checkedAt: now, spawnedAt: now, remaining: 0 } };
    store.save({ ...owner, ...(scenario === 'unfinished' ? {} : { completionReady: true }), events: [], cursor: 0,
      record, options: { workingDirectory: source, prompt: 'test' } });
  }
  const tasks = manager();
  try {
    for (const { record } of store.load()) assert.equal(tasks.status(record.taskId).error?.code, 'SERVER_RESTARTED');
  } finally { await tasks.shutdown(); }
});

for (const op of ['dispatch', 'resume', 'test', 'copy', 'opencode']) {
  test('low free space stops ' + op + ' before preparation and reports the measurement', async t => {
    const { state, source, manager } = fixture(t);
    const store = new StateStore(state);
    const taskId = randomUUID(), sessionId = randomUUID();
    store.save({ ownerPid: process.pid, cursor: 0, events: [], record: { taskId, sessionId, prompt: 'test', workingDirectory: source,
      status: 'completed', mode: 'write', createdAt: new Date().toISOString() }, options: { prompt: 'test', workingDirectory: source } });
    const tasks = manager();
    const hook = t.mock.method(fs, 'statfsSync', () => ({ bsize: 1n, bavail: 123n }));
    const spawn = t.mock.method(processes, 'spawn', () => { throw Error('unexpected process'); });
    const spawnSync = t.mock.method(processes, 'spawnSync', () => { throw Error('unexpected process'); });
    syncBuiltinESMExports();
    try {
      const options = { workingDirectory: source, prompt: 'test' };
      const run = () => op === 'dispatch' ? tasks.run(options) : op === 'resume' ? tasks.resume(options, taskId) :
        op === 'test' ? tasks.startTests(taskId, 'a'.repeat(64), { executable: 'node', args: ['--version'] }) :
        op === 'copy' ? createProjectCopy(source) : new OpenCodeExecutionAdapter({ executable: process.execPath, containment: 'none' })
          .execute({ ...options, taskId, mode: 'read-only', role: 'reviewer' });
      await assert.rejects(run, { code: 'INSUFFICIENT_DISK_SPACE', message: /Free: 123 bytes; minimum: 10000000000 bytes; operation estimate: [1-9]\d* bytes/ });
      assert.equal(spawn.mock.callCount() + spawnSync.mock.callCount(), 0);
      assert.equal(store.load().length, 1);
      assert.equal(fs.existsSync(path.join(state, 'workspaces')), false);
    } finally { hook.mock.restore(); spawn.mock.restore(); spawnSync.mock.restore(); syncBuiltinESMExports(); await tasks.shutdown(); }
  });
}

test('storage preflight uses the configured margin plus the estimate and refuses an unknown measurement', async t => {
  const { source, config } = fixture(t);
  execFileSync('git', ['init', '--quiet', source]);
  const opts = loadConfig({ BRIDGE_MIN_FREE_BYTES: '20', MAX_COPY_BYTES: '2' });
  assert.equal(opts.minimumFreeBytes, 20);
  assert.throws(() => loadConfig({ BRIDGE_MIN_FREE_BYTES: '-1' }));
  let free: bigint | undefined = 25n;
  const stat = t.mock.method(fs, 'statfsSync', () => {
    if (free === undefined) throw Object.assign(Error(), { code: 'EACCES' });
    return { bsize: 1n, bavail: free };
  });
  syncBuiltinESMExports();
  try {
    const copy = () => createProjectCopy(source, undefined, undefined, { ...config, ...opts });
    await assert.rejects(copy, { code: 'INSUFFICIENT_DISK_SPACE', message: /25 bytes; minimum: 20 bytes; operation estimate: 6 bytes/ });
    free = 26n;
    await assert.rejects(copy, { code: 'ISOLATION_EMPTY' }); // exact boundary admits the ordinary Git preflight
    free = undefined;
    await assert.rejects(copy, { code: 'DISK_SPACE_UNVERIFIED' });
  } finally { stat.mock.restore(); syncBuiltinESMExports(); }
});

test('implicit resume budgets OpenCode before probing the retained provider', async t => {
  const { source, state, config, adapter, manager } = fixture(t);
  const previous = manager();
  const owner = (previous as unknown as { taskOwner: TaskOwner }).taskOwner;
  await previous.shutdown();
  const store = new StateStore(state);
  const cwd = fs.realpathSync.native(source);
  const project = canonicalWorkspacePaths(state, cwd);
  fs.mkdirSync(project.copyDirectory, { recursive: true });
  fs.mkdirSync(project.gitDirectory);
  const opencode = new OpenCodeExecutionAdapter({ executable: process.execPath });
  const probing = t.mock.method(opencode, 'availability', () => ({ available: false as const, reason: 'fixture adapter' }));
  const taskId = randomUUID(), sessionId = randomUUID();
  const record: TaskRecord = { taskId, sessionId, workingDirectory: cwd, copyDirectory: project.copyDirectory, prompt: 'test',
    mode: 'write', status: 'completed', createdAt: new Date().toISOString(),
    execution: { provider: 'opencode', adapterId: opencode.identity.id, adapterVersion: opencode.identity.version,
      requested: { model: null, effort: null }, observed: { model: null, status: 'not-observable' } } };
  store.save({ ...owner, record, cursor: 0, events: [], options: { prompt: 'test', workingDirectory: cwd },
    project: { ...project, workspaceStateDirectory: state, sourceDirectory: cwd, baseline: new Map(), includedFiles: [] } });
  assert.equal(store.load().length, 1);
  const tasks = new TaskManager(adapter, config, undefined, { linuxBwrapDetection: { available: false },
    executors: [{ provider: 'opencode', adapter: opencode }] });
  let available = 10_000_000_000n + BigInt(config.maxCopyBytes * 3) + BigInt(64 * 1024 ** 2) - 1n;
  const stat = t.mock.method(fs, 'statfsSync', () => ({ bsize: 1n, bavail: available }));
  syncBuiltinESMExports();
  try {
    const options = { workingDirectory: cwd, prompt: 'continue' };
    await assert.rejects(() => tasks.resume(options, taskId), { code: 'INSUFFICIENT_DISK_SPACE' });
    await assert.rejects(() => tasks.resume({ ...options, sessionId }), { code: 'INSUFFICIENT_DISK_SPACE' });
    assert.equal(probing.mock.callCount(), 0);
    available++;
    await assert.rejects(() => tasks.resume(options, taskId), { code: 'EXECUTOR_UNAVAILABLE' });
    assert.equal(probing.mock.callCount(), 1);
  } finally { stat.mock.restore(); syncBuiltinESMExports(); await tasks.shutdown(); }
});

for (const key of ['copyDirectory', 'gitDirectory'] as const) {
  for (const op of ['dispatch', 'copy']) test(op + ' measures the separate ' + key + ' volume before discovery', async t => {
    const { state, source, config, manager } = fixture(t);
    const tasks = manager();
    const cwd = fs.realpathSync.native(source);
    const workspace = canonicalWorkspacePaths(state, cwd);
    fs.mkdirSync(workspace[key], { recursive: true });
    const measurement = t.mock.method(fs, 'statfsSync', (target: fs.PathLike) => ({ bsize: 1n,
      bavail: target === workspace[key] ? 1n : 100_000_000_000n }));
    const processSpawns = t.mock.method(processes, 'spawn', () => { throw Error('unexpected process before volume checks'); });
    const processSpawnsSync = t.mock.method(processes, 'spawnSync', () => { throw Error('unexpected process before volume checks'); });
    syncBuiltinESMExports();
    try {
      const expected = { code: 'INSUFFICIENT_DISK_SPACE', message: /Free: 1 bytes/ };
      const run = () => op === 'dispatch' ? tasks.run({ workingDirectory: cwd, prompt: 'test' }) :
        createProjectCopy(cwd, undefined, undefined, config, [], undefined, { stateDirectory: state, taskId: randomUUID(), lineageId: randomUUID() });
      await assert.rejects(run, expected);
      assert.equal(processSpawns.mock.callCount() + processSpawnsSync.mock.callCount(), 0);
      assert.equal(new StateStore(state).load().length, 0);
    } finally {
      measurement.mock.restore(); processSpawns.mock.restore(); processSpawnsSync.mock.restore(); syncBuiltinESMExports(); await tasks.shutdown();
    }
  });
}

test('dispatch includes the combined bundle budget before provider probes or Craft installation', async t => {
  const { state, source, config, adapter } = fixture(t);
  const opencode = new OpenCodeExecutionAdapter({ executable: process.execPath });
  const probe = t.mock.method(opencode, 'availability', () => ({ available: false as const, reason: 'fixture adapter' }));
  const tasks = new TaskManager(adapter, config, undefined, { linuxBwrapDetection: { available: false },
    executors: [{ provider: 'opencode', adapter: opencode }] });
  const base = 10_000_000_000n + BigInt(3 * config.maxCopyBytes + 64 * 1024 ** 2);
  let free = base + 1024n * 1024n - 1n;
  const stat = t.mock.method(fs, 'statfsSync', () => ({ bsize: 1n, bavail: free }));
  syncBuiltinESMExports();
  try {
    const run = () => tasks.run({ workingDirectory: source, provider: 'opencode', prompt: 'test',
      skills: [{ name: 'fixture', content: 'Plan the example.', resources: [{ path: 'resource.txt', content: 'Reference' }] }] });
    await assert.rejects(run, { code: 'INSUFFICIENT_DISK_SPACE', message: /operation estimate: 873463808 bytes/ });
    assert.equal(probe.mock.callCount(), 0);
    assert.equal(fs.existsSync(path.join(state, 'anti-ai-craft')), false);
    assert.equal(new StateStore(state).load().length, 0);
    free++;
    await assert.rejects(run, { code: 'EXECUTOR_UNAVAILABLE' });
    assert.equal(probe.mock.callCount(), 1, 'the cap already includes the supplied skill');
  } finally { stat.mock.restore(); syncBuiltinESMExports(); await tasks.shutdown(); }
});

test('a refused test leaves interrupted snapshots intact until space permits normal recovery', async t => {
  const { source, state, manager } = fixture(t);
  const previous = manager();
  const owner = (previous as unknown as { taskOwner: TaskOwner }).taskOwner;
  await previous.shutdown();
  const tasks = manager(), store = new StateStore(state);
  const taskId = randomUUID(), interruptedId = randomUUID(), sessionId = randomUUID();
  const createdAt = new Date().toISOString();
  for (const [id, status] of [[taskId, 'completed'], [interruptedId, 'running']] as const) {
    store.save({ ...owner, cursor: 0, events: [], record: { taskId: id, status, sessionId, mode: 'write',
      prompt: 'test', workingDirectory: source, createdAt }, options: { prompt: 'test', workingDirectory: source } });
  }
  const file = path.join(state, interruptedId + '.json');
  const before = fs.readFileSync(file);
  let free = 1n;
  const stat = t.mock.method(fs, 'statfsSync', () => ({ bsize: 1n, bavail: free }));
  syncBuiltinESMExports();
  try {
    const run = () => tasks.startTests(taskId, 'a'.repeat(64), { executable: process.execPath, args: ['--version'] });
    await assert.rejects(run, { code: 'INSUFFICIENT_DISK_SPACE' });
    assert.deepEqual(fs.readFileSync(file), before, 'recovery must not write before the check');
    free = 100_000_000_000n;
    await assert.rejects(run, { code: 'TASK_NOT_READY' }); // fixture has no copy to test
    const after = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(after.record.error?.code, 'SERVER_RESTARTED');
  } finally { stat.mock.restore(); syncBuiltinESMExports(); await tasks.shutdown(); }
});

for (const rootName of [TASK_ARCHIVES_DIR_NAME, OPENCODE_WRITE_DATA_DIRECTORY]) {
  test('dispatch checks dedicated ' + rootName + ' before probing the provider', async t => {
    const { state, source, config, adapter } = fixture(t);
    const opencode = new OpenCodeExecutionAdapter({ executable: process.execPath });
    const probing = t.mock.method(opencode, 'availability', () => ({ available: false as const, reason: 'fixture adapter' }));
    const tasks = new TaskManager(adapter, config, undefined, { linuxBwrapDetection: { available: false },
      executors: [{ provider: 'opencode', adapter: opencode }] });
    const root = path.join(fs.realpathSync.native(state), rootName);
    fs.mkdirSync(root);
    const stat = fs.statfsSync;
    const measure = t.mock.method(fs, 'statfsSync', ((target: fs.PathLike, options: fs.StatFsOptions) => {
      if (target === root) return { bsize: 1n, bavail: 1n };
      stat(target, options); // preserve missing-target behavior for the ancestor check
      return { bsize: 1n, bavail: 100_000_000_000n };
    }) as typeof fs.statfsSync);
    syncBuiltinESMExports();
    try {
      await assert.rejects(() => tasks.run({ workingDirectory: source, prompt: 'test', provider: 'opencode' }),
        { code: 'INSUFFICIENT_DISK_SPACE', message: /Free: 1 bytes/ });
      assert.equal(probing.mock.callCount(), 0);
    } finally { measure.mock.restore(); syncBuiltinESMExports(); await tasks.shutdown(); }
  });
}

test('OpenCode preparation checks the actual private runtime data volume before acquiring it', async t => {
  const { state, source } = fixture(t);
  fs.mkdirSync(state);
  const key = 'fixture';
  const volume = path.join(state, OPENCODE_WRITE_DATA_DIRECTORY, key, 'data', 'opencode');
  fs.mkdirSync(volume, { recursive: true });
  const adapter = new OpenCodeExecutionAdapter({ executable: process.execPath, containment: 'none' });
  const measure = t.mock.method(fs, 'statfsSync', (target: fs.PathLike) => ({ bsize: 1n,
    bavail: target === volume ? 1n : 100_000_000_000n }));
  syncBuiltinESMExports();
  try {
    await assert.rejects(() => adapter.execute({ taskId: randomUUID(), mode: 'read-only', role: 'reviewer',
      prompt: 'test', workingDirectory: source }, { writeRuntime: { stateDirectory: state, key, protectedRoots: [],
      acquire: () => { throw Error('runtime changes happened before the preflight'); } } }),
    { code: 'INSUFFICIENT_DISK_SPACE', message: /Free: 1 bytes/ });
  } finally { measure.mock.restore(); syncBuiltinESMExports(); }
});

for (const scenario of ['aggregate low', 'runtime low', 'no repair', 'exact budget'] as const) {
  test('local test from OpenCode: ' + scenario, async t => {
    const { state, source, config, adapter, manager } = fixture(t);
    const previous = manager(), owner = (previous as unknown as { taskOwner: TaskOwner }).taskOwner;
    await previous.shutdown();
    const opencode = new OpenCodeExecutionAdapter({ executable: process.execPath });
    const tasks = new TaskManager(adapter, { ...config, testExecutor: 'windows-lpac' }, undefined, {
      linuxBwrapDetection: { available: false }, executors: [{ provider: 'opencode', adapter: opencode }] });
    const store = new StateStore(state), taskId = randomUUID(), lineageId = randomUUID(), interruptedId = randomUUID();
    const cwd = fs.realpathSync.native(source);
    execFileSync('git', ['init', '--quiet', cwd]);
    fs.writeFileSync(path.join(cwd, 'example.txt'), 'example');
    const project = await createProjectCopy(cwd, undefined, undefined, { ...config, minimumFreeBytes: 0 }, [], undefined,
      { stateDirectory: state, taskId, lineageId });
    const options = { prompt: 'test', workingDirectory: cwd };
    const record: TaskRecord = { ...options, taskId, sessionId: randomUUID(), mode: 'write', status: 'completed',
      copyDirectory: project.copyDirectory, createdAt: new Date().toISOString(),
      execution: { provider: 'opencode', adapterId: opencode.identity.id, adapterVersion: opencode.identity.version,
        requested: { model: null, effort: null }, observed: { model: null, status: 'not-observable' } } };
    store.save({ ...owner, record, options, project, cursor: 0, events: [] });
    const { sha256 } = await tasks.preview(taskId);
    store.save({ ...owner, record: { ...options, taskId: interruptedId, status: 'running', createdAt: record.createdAt },
      options, cursor: 0, events: [] });
    const interrupted = path.join(state, interruptedId + '.json'), before = fs.readFileSync(interrupted);
    const runtimeRoot = path.join(fs.realpathSync.native(state), OPENCODE_WRITE_DATA_DIRECTORY);
    const data = path.join(runtimeRoot, copyLockName(project.copyDirectory) + '-' + lineageId, 'data', 'opencode');
    fs.mkdirSync(data, { recursive: true });
    const total = BigInt(10_000_000_000 + config.maxCopyBytes * 3 + 64 * 1024 ** 2);
    const measured: string[] = [];
    const measurement = t.mock.method(fs, 'statfsSync', (target: fs.PathLike) => {
      measured.push(String(target));
      const lowData = (scenario === 'runtime low' || scenario === 'no repair') && target === data;
      return { bsize: 1n, bavail: lowData ? 1n : scenario === 'aggregate low' || scenario === 'no repair' ? total - 1n : total };
    });
    // No sandbox command or repair process is needed to observe dispatch to the local executor.
    const internals = tasks as unknown as { currentLinuxBwrapStatus(): unknown; executeWindowsNativeTest(): Promise<void> };
    const discovery = t.mock.method(internals, 'currentLinuxBwrapStatus', () => ({ available: false }));
    const local = t.mock.method(internals, 'executeWindowsNativeTest', async () => {
      throw new BridgeError('TEST_EXECUTION_UNVERIFIED', 'fixture reached local execution');
    });
    syncBuiltinESMExports();
    try {
      const run = () => tasks.startTests(taskId, sha256, { executable: 'node', args: ['--version'] }, scenario === 'no repair' ? 0 : 1);
      if (scenario === 'aggregate low' || scenario === 'runtime low') {
        await assert.rejects(run, { code: 'INSUFFICIENT_DISK_SPACE' });
        assert.deepEqual(fs.readFileSync(interrupted), before);
        assert.equal(discovery.mock.callCount(), 0);
        assert.equal(store.load().length, 2);
        assert.equal(local.mock.callCount(), 0);
      } else {
        const result = await waitForTask(tasks, (await run()).taskId);
        assert.equal(local.mock.callCount(), 1);
        assert.equal(result.error?.message, 'fixture reached local execution');
        assert.equal(JSON.parse(fs.readFileSync(interrupted, 'utf8')).record.error.code, 'SERVER_RESTARTED');
        assert.equal(measured.includes(data), scenario === 'exact budget');
        if (scenario === 'no repair') assert.equal(measured.includes(runtimeRoot), false);
      }
    } finally { measurement.mock.restore(); syncBuiltinESMExports(); await tasks.shutdown(); }
  });
}

for (const short of ['runtime state', 'SQLite data', 'neither'] as const) {
  test('OpenCode with separate volumes, low on ' + short, async t => {
    const { source, state } = fixture(t), key = 'fixture';
    const data = path.join(state, OPENCODE_WRITE_DATA_DIRECTORY, key, 'data', 'opencode');
    fs.mkdirSync(data, { recursive: true });
    const adapter = new OpenCodeExecutionAdapter({ executable: process.execPath, containment: 'none' });
    const discover = t.mock.method(adapter as unknown as { resolveBwrapPath(): undefined }, 'resolveBwrapPath', () => undefined);
    const acquire = t.mock.fn(() => { throw Error('runtime should not be acquired'); });
    const measure = t.mock.method(fs, 'statfsSync', (target: fs.PathLike) => ({ bsize: 1n,
      bavail: (target === state && short === 'runtime state') || (target === data && short === 'SQLite data') ? 1n : 100_000_000_000n }));
    syncBuiltinESMExports();
    try {
      await assert.rejects(() => adapter.execute({ taskId: randomUUID(), mode: 'read-only', role: 'reviewer',
        prompt: 'test', workingDirectory: source }, { writeRuntime: { stateDirectory: state, key, protectedRoots: [], acquire } }),
      { code: short === 'neither' ? 'OPENCODE_READ_ONLY_UNCONTAINED' : 'INSUFFICIENT_DISK_SPACE' });
      assert.equal(discover.mock.callCount(), short === 'neither' ? 1 : 0);
      assert.equal(acquire.mock.callCount(), 0);
      assert.deepEqual(fs.readdirSync(data), []);
    } finally { measure.mock.restore(); syncBuiltinESMExports(); }
  });
}

test('two servers sharing state enter only one startup maintenance pass', { timeout: 20000 }, async t => {
  const { root, state } = fixture(t);
  const temp = path.join(root, 'maintenance-temp');
  const outside = path.join(root, 'outside-scan-sentinel.txt');
  fs.mkdirSync(temp, { mode: 0o700 });
  fs.writeFileSync(outside, 'outside fixture temp', { flag: 'wx' });
  const sentinel = fs.statSync(outside);
  const tmp = t.mock.method(os, 'tmpdir', () => temp);
  const child = fork(fileURLToPath(new URL('./state-maintenance-process.js', import.meta.url)), [state, temp],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp } });
  const exit = once(child, 'exit');
  try {
    const [message] = await once(child, 'message');
    assert.deepEqual(message, { stage: 'inside', temp });
    const config = loadConfig({ BRIDGE_STATE_DIRECTORY: state });
    const other = new TaskManager(new CliAdapter(config), config, undefined, { linuxBwrapDetection: { available: false } });
    try {
      let entered = false;
      // Observe the actual maintenance boundary without replacing any lock or cleanup decision.
      const internals = other as unknown as { recoverPendingProcessContainers(): Promise<void> };
      const real = internals.recoverPendingProcessContainers.bind(other);
      t.mock.method(internals, 'recoverPendingProcessContainers', () => { entered = true; return real(); });
      assert.equal(await other.maintain(), undefined);
      assert.deepEqual(other.maintenanceIssues, []);
      assert.equal(entered, false, 'a second maintenance must not enter while the first is running');
      await assert.rejects(other.cleanup(), { code: 'STATE_BUSY' });
      child.send('release');
      assert.deepEqual(await exit, [0, null]);
      await other.maintain();
      assert.equal(entered, true, 'a later run proceeds normally');
      assert.equal(fs.readFileSync(outside, 'utf8'), 'outside fixture temp');
      const after = fs.statSync(outside);
      assert.deepEqual([after.dev, after.ino, after.mtimeMs], [sentinel.dev, sentinel.ino, sentinel.mtimeMs]);
    } finally { await other.shutdown(); }
  } finally {
    tmp.mock.restore();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exit;
  }
});
