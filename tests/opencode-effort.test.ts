import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import type { ExecutionRequest } from '../src/execution-contract.js';
import { discardProjectCopy, readProcessCleanupMarkerSync } from '../src/isolation.js';
import { detectBubblewrap } from '../src/linux-executor.js';
import { OpenCodeExecutionAdapter } from '../src/opencode-execution-adapter.js';
import { descendantIdentities, listProcessIdentities } from '../src/process-tree.js';
import { StateStore } from '../src/state-store.js';
import { TaskManager } from '../src/task-manager.js';
import { ControlledCliAdapter } from './controlled-cli-adapter.js';
import { assertReadOnlyOpenCodeRefused, discardFixtureOverlays, fixtureWriteRuntime, openCodeBwrapFixture, readOnlyOpenCodeFixture, requireOpenCodeBwrap, requireOpenCodeOverlay, trackContainedFixtureAsProcessTree } from './opencode-bwrap-fixture.js';
import { waitForTask } from './wait-for-task.js';

const script = fileURLToPath(new URL('../../tests/opencode-effort-fixture.mjs', import.meta.url));
const model = 'openai/gpt-6.2-sol';
const effort = 'high';
type Launch = { argv: string[]; cwd: string; pid: number; passwordPresent: boolean };
type EffortReceipt = { effectiveEffort?: string; effortVerification?: string; response?: string };

function fixture(t: TestContext, scenario: string, bwrapPath?: string, write = false, listDelayMs = 0) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'bg-opencode-effort-')));
  const workingDirectory = path.join(root, 'repo');
  const stateDirectory = path.join(root, 'state');
  const telemetry = path.join(root, 'telemetry');
  for (const directory of [workingDirectory, stateDirectory, telemetry]) mkdirSync(directory, { mode: 0o700 });
  const journal = path.join(telemetry, 'launches.jsonl');
  const launches = (): Launch[] => existsSync(journal)
    ? readFileSync(journal, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const writeFixture = write ? openCodeBwrapFixture(root, { available: true, path: bwrapPath! }, telemetry) : undefined;
  const readFixture = bwrapPath && !write
    ? readOnlyOpenCodeFixture(root, { available: true, path: bwrapPath }, { script, telemetry }) : undefined;
  const started: number[] = [];
  const adapter = new OpenCodeExecutionAdapter({
    executable: process.execPath,
    prefixArgs: [script, journal, scenario],
    containment: bwrapPath || process.platform !== 'linux' ? 'auto' : 'none',
    bwrapPath: writeFixture?.bwrapPath ?? readFixture?.bwrapPath,
    env: {
      ...(writeFixture?.env ?? readFixture?.env ?? process.env),
      HTTP_PROXY: 'http://127.0.0.1:1',
      OPENCODE_PASSWORD: 'must-not-be-inherited',
    },
    listProcesses: async () => {
      if (listDelayMs) await delay(listDelayMs);
      const list = await listProcessIdentities();
      if (scenario === 'unverified-client' && started.length === 2) return list.filter(item => item.pid !== started[1]);
      if (scenario === 'unverified-run' && started.length === 3) return list.filter(item => item.pid !== started[2]);
      return list;
    },
  });
  const request = { taskId: 'task', prompt: 'Inspect the copy', workingDirectory, model, effort, role: 'implementer',
    mode: 'read-only' } satisfies ExecutionRequest;
  const onProcessStarted = (value: number | undefined) => {
    if (value !== undefined) started.push(value);
  };
  const nativeData = writeFixture?.env.XDG_DATA_HOME;
  return { adapter, request, launches, onProcessStarted, started, workingDirectory, stateDirectory, nativeData };
}

async function containedEffortFixture(t: TestContext, scenario: string, { listDelayMs = 0, gated = false } = {}) {
  if (process.platform !== 'linux') {
    const f = fixture(t, scenario);
    await assertReadOnlyOpenCodeRefused(f.adapter, f.request);
    assert.deepEqual(f.launches(), []);
    return;
  }
  const detection = detectBubblewrap();
  if (!requireOpenCodeBwrap(t, detection)) return;
  const f = fixture(t, scenario, detection.path, false, listDelayMs);
  writeFileSync(path.join(f.workingDirectory, 'tracked.txt'), 'fixture\n');
  if (gated) trackContainedFixtureAsProcessTree(t, f.adapter, (_command, gateUtility) => gateUtility === true);
  return f;
}

function assertPrivateCatalog(launches: Launch[], workingDirectory: string, queryCount: number) {
  const [serve] = launches.filter(launch => launch.argv[0] === 'serve');
  assert.ok(serve);
  assert.equal(launches.filter(launch => launch.argv[0] === 'serve').length, 1);
  assert.notEqual(serve.cwd, workingDirectory);
  const clients = launches.filter(launch => launch.argv[0] === 'api');
  assert.equal(clients.length, queryCount);
  assert.equal(new Set(clients.map(client => client.argv[5])).size, 1);
  for (const client of clients) {
    assert.equal(client.cwd, serve.cwd);
    assert.equal(client.argv[3], `location[directory]=${workingDirectory}`);
  }
  assert.ok(launches.every(launch => launch.passwordPresent === ['serve', 'api'].includes(launch.argv[0]!)));
}

test('polls empty and partial catalogs on one private listener and attests only exported assistant metadata', async t => {
  const f = await containedEffortFixture(t, 'partial');
  if (!f) return;
  const result = await f.adapter.execute(f.request, { onProcessStarted: f.onProcessStarted });
  assert.equal(result.status, 'completed');
  assert.equal(result.processCleanup?.verified, true);
  assert.equal(result.effectiveEffort, effort);
  assert.equal((result.raw as EffortReceipt).effectiveEffort, effort);
  const calls = f.launches();
  assertPrivateCatalog(calls, f.workingDirectory, 3);
  assert.ok(f.started[0]);
  assert.throws(() => process.kill(f.started[0]!, 0), { code: 'ESRCH' });
  const run = calls.find(call => call.argv[0] === 'run')!;
  assert.deepEqual(run.argv.slice(run.argv.indexOf('--model')), ['--model', `${model}#${effort}`]);
  assert.equal(run.cwd, f.workingDirectory);
  assert.deepEqual(calls.at(-1)?.argv, ['session', 'export', 'ses_effortFixture', '--standalone', '--sanitize']);
});

test('fast catalog and export utilities verify cleanup after slow process enumeration with contained commands', async t => {
  const f = await containedEffortFixture(t, 'confirmed', { listDelayMs: 950, gated: true });
  if (!f) return;
  const reports = new Map<number, boolean>();
  const result = await f.adapter.execute(f.request, {
    onProcessStarted: f.onProcessStarted,
    onProcessCleanup: (cleanup, pid) => { if (pid !== undefined) reports.set(pid, cleanup.verified); },
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.effectiveEffort, effort);
  assert.equal(result.processCleanup?.verified, true);
  assert.deepEqual(f.launches().slice(-4).map(call => call.argv[0]), ['serve', 'api', 'run', 'session']);
  assert.equal(f.started.length, 4);
  assert.equal(reports.get(f.started[1]!), true);
  assert.equal(reports.get(f.started[3]!), true);
});

test('invalid effort or raw model suffix is refused before starting any CLI process', async t => {
  const f = fixture(t, 'partial');
  await assert.rejects(f.adapter.execute({ ...f.request, effort: 'High' as typeof effort }), { code: 'INVALID_EFFORT' });
  await assert.rejects(f.adapter.execute({ ...f.request, model: undefined }), { code: 'INVALID_EFFORT' });
  await assert.rejects(f.adapter.execute({ ...f.request, model: `${model}#high` }), { code: 'INVALID_MODEL' });
  assert.deepEqual(f.launches(), []);
});

for (const [scenario, code] of [
  ['missing', 'OPENCODE_EFFORT_UNAVAILABLE'],
  ['missing-model', 'MODEL_NOT_AVAILABLE'],
  ['invalid-json', 'OPENCODE_EFFORT_CATALOG_UNAVAILABLE'],
  ['legacy-catalog', 'OPENCODE_EFFORT_CATALOG_UNAVAILABLE'],
  ['wrong-location', 'OPENCODE_EFFORT_CATALOG_UNAVAILABLE'],
  ['malformed', 'OPENCODE_EFFORT_CATALOG_UNAVAILABLE'],
  ['ambiguous', 'OPENCODE_EFFORT_CATALOG_UNAVAILABLE'],
  ['duplicate-variant', 'OPENCODE_EFFORT_CATALOG_UNAVAILABLE'],
  ['bad-variant-id', 'OPENCODE_EFFORT_CATALOG_UNAVAILABLE'],
  ['bad-listener', 'OPENCODE_EFFORT_CATALOG_UNAVAILABLE'],
] as const) {
  test(`refuses ${scenario} without launching run`, async t => {
    const f = await containedEffortFixture(t, scenario);
    if (!f) return;
    const result = await f.adapter.execute(f.request, { onProcessStarted: f.onProcessStarted });
    assert.ok(result.status === 'failed');
    assert.equal(result.error.code, code);
    assert.doesNotMatch(result.error.message, /fixture-only trailing output/);
    assert.equal(result.processCleanup?.verified, true);
    const commands = f.launches().map(call => call.argv[0]);
    assert.ok(commands.includes('serve'));
    assert.equal(commands.includes('api'), scenario !== 'bad-listener');
    assert.ok(!commands.includes('run'));
  });
}

for (const [scenario, verification] of [
  ['mismatch', 'mismatch'],
  ['model-switch', 'mismatch'],
  ['bad-observed-variant', 'unavailable'],
  ['echo-only', 'unavailable'],
  ['user-echo', 'unavailable'],
  ['wrong-session', 'unavailable'],
  ['malformed-export', 'unavailable'],
  ['export-warning', 'unavailable'],
  ['run-warning', 'unavailable'],
] as const) {
  test(`does not attest effort on ${scenario}`, async t => {
    const f = await containedEffortFixture(t, scenario);
    if (!f) return;
    const result = await f.adapter.execute(f.request, { onProcessStarted: f.onProcessStarted });
    assert.ok(result.status === 'failed');
    assert.equal(result.processCleanup?.verified, true);
    const receipt = result.raw as EffortReceipt;
    assert.equal(result.effectiveEffort, undefined);
    assert.equal(receipt.effectiveEffort, undefined);
    assert.equal(receipt.effortVerification, verification);
    assert.equal(receipt.response, scenario === 'run-warning' ? '' : 'Fixture reply');
    assert.equal(result.error.code, verification === 'mismatch'
      ? 'OPENCODE_EFFORT_MISMATCH' : 'OPENCODE_EFFORT_VERIFICATION_UNAVAILABLE');
    const exported = f.launches().find(call => call.argv[1] === 'export');
    assert.ok(f.launches().some(call => call.argv[0] === 'run'));
    if (scenario === 'run-warning') {
      assert.equal(exported, undefined);
    } else {
      assert.ok(exported);
      assert.ok(f.started.at(-1));
      assert.throws(() => process.kill(f.started.at(-1)!, 0), { code: 'ESRCH' });
    }
  });
}

test('cancellation during catalog lookup reaps the client and server without starting run', async t => {
  const f = await containedEffortFixture(t, 'confirmed', { gated: true });
  if (!f) return;
  const controller = new AbortController();
  const pids: number[] = [];
  const result = await f.adapter.execute(f.request, {
    signal: controller.signal,
    onProcessStarted: pid => {
      f.onProcessStarted(pid);
      assert.ok(pid);
      pids.push(pid);
      if (pids.length === 2) controller.abort();
    },
  });
  assert.equal(result.status, 'cancelled');
  assert.equal(pids.length, 2);
  assert.equal(result.processCleanup?.verified, true);
  assert.ok(f.launches().every(call => !['api', 'run'].includes(call.argv[0]!)));
  if (process.platform !== 'win32') {
    for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  }
});

test('cancellation after the gated client starts reaps the foreground CLI and launcher', async t => {
  const f = await containedEffortFixture(t, 'blocked-client', { gated: true });
  if (!f) return;
  const controller = new AbortController();
  let client: Launch | undefined;
  let descendants: number[] = [];
  let capture: Promise<void> | undefined;
  let captureError: unknown;
  const watch = setInterval(() => {
    if (capture) return;
    client = f.launches().find(call => call.argv[0] === 'api');
    const launcher = f.started[1];
    if (!client || launcher === undefined) return;
    capture = listProcessIdentities().then(list => {
      descendants = descendantIdentities(list, launcher).map(proc => proc.pid);
    }).catch(error => { captureError = error; }).finally(() => controller.abort());
  }, 25);
  try {
    const result = await f.adapter.execute(f.request, {
      signal: controller.signal,
      onProcessStarted: f.onProcessStarted,
    });
    await capture;
    assert.equal(captureError, undefined);
    assert.ok(client);
    assert.equal(result.status, 'cancelled');
    assert.equal(result.processCleanup?.verified, true);
    assert.ok(f.launches().every(call => call.argv[0] !== 'run'));
    const live = await listProcessIdentities();
    assert.ok(descendants.length > 0);
    assert.ok(!live.some(proc => descendants.includes(proc.pid) || f.started.includes(proc.pid)));
  } finally {
    clearInterval(watch);
  }
});

test('a stop-send EPIPE leaves IPC open for the gated client reaping acknowledgement', async t => {
  const f = await containedEffortFixture(t, 'blocked-client', { gated: true });
  if (!f) return;
  const controller = new AbortController();
  const spawn = childProcess.spawn;
  let errorBeforeAcknowledgement = false;
  let connectedAfterError: boolean | undefined;
  let acknowledged = false;
  t.mock.method(childProcess, 'spawn', (...args: Parameters<typeof spawn>) => {
    const child = spawn(...args);
    const stdio = args[2]?.stdio;
    if (!Array.isArray(stdio) || !stdio.includes('ipc')) return child;

    child.on('message', (message: { utilityPid?: number; reaped?: boolean }) => {
      if (message.utilityPid !== undefined) controller.abort();
      if (message.reaped === true) acknowledged = true;
    });
    const send = child.send.bind(child);
    t.mock.method(child, 'send', (...args: Parameters<typeof child.send>) => {
      const callback = args.at(-1) as ((error: Error | null) => void) | undefined;
      if (args[0] !== 'stop' || typeof callback !== 'function') return send(...args);
      // Keep the real stop/reap exchange, but report a write error before
      // Node can deliver the launcher's acknowledgement.
      const sent = send(...args.map(value => value === callback ? () => {} : value) as Parameters<typeof child.send>);
      queueMicrotask(() => {
        errorBeforeAcknowledgement = child.connected && !acknowledged;
        callback(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
        connectedAfterError = child.connected;
      });
      return sent;
    });
    return child;
  });
  syncBuiltinESMExports();
  try {
    const result = await f.adapter.execute(f.request, { signal: controller.signal });
    assert.equal(errorBeforeAcknowledgement, true);
    assert.equal(connectedAfterError, true);
    assert.equal(acknowledged, true);
    assert.equal(result.status, 'cancelled');
    assert.equal(result.processCleanup?.verified, true);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('a launcher killed before identity capture cannot start the catalog client or attest cleanup', async t => {
  const f = await containedEffortFixture(t, 'confirmed', { listDelayMs: 950, gated: true });
  if (!f) return;
  const result = await f.adapter.execute(f.request, {
    onProcessStarted: pid => {
      f.onProcessStarted(pid);
      if (f.started.length === 2) process.kill(f.started[1]!, 'SIGKILL');
    },
  });
  assert.ok(result.status === 'failed');
  assert.equal(result.error.code, 'OPENCODE_EFFORT_CLEANUP_FAILED');
  assert.equal(result.processCleanup?.verified, false);
  assert.equal(f.started.length, 2);
  assert.ok(f.launches().every(call => !['api', 'run'].includes(call.argv[0]!)));
});

test('server cleanup cannot mask unverified catalog client cleanup', async t => {
  const f = await containedEffortFixture(t, 'unverified-client', { gated: true });
  if (!f) return;
  const reports = new Map<number, boolean>();
  const result = await f.adapter.execute(f.request, {
    onProcessStarted: f.onProcessStarted,
    onProcessCleanup: (cleanup, pid) => { if (pid !== undefined) reports.set(pid, cleanup.verified); },
  });
  assert.ok(result.status === 'failed');
  assert.equal(result.error.code, 'OPENCODE_EFFORT_CLEANUP_FAILED');
  assert.equal(result.processCleanup?.verified, false);
  const calls = f.launches();
  assert.ok(calls.every(call => !['api', 'run'].includes(call.argv[0]!)));
  assert.equal(reports.get(f.started[1]!), false);
  assert.equal(reports.get(f.started[0]!), true);
});

for (const hostAborts of [false, true]) {
  test(`effort session-list deadline with host ${hostAborts ? 'timeout' : 'still active'}`, async t => {
    const detection = detectBubblewrap();
    if (!requireOpenCodeBwrap(t, detection)) return;
    const f = fixture(t, 'confirmed', detection.path);
    const host = new AbortController();
    const sessionListDeadline = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    let deadlines = 0;
    t.mock.method(AbortSignal, 'timeout', (ms: number) => ++deadlines === 2 ? sessionListDeadline.signal : timeout(ms));
    const result = await f.adapter.execute({ ...f.request, session: { id: 'ses_effortFixture' } }, {
      signal: host.signal,
      onProcessStarted: f.onProcessStarted,
      onProcessLaunch: () => {
        sessionListDeadline.abort(new DOMException('Internal check elapsed', 'TimeoutError'));
        if (hostAborts) host.abort('timeout');
      },
    });
    assert.equal(deadlines, 2);
    assert.equal(f.started.length, 1);
    assert.ok(result.status !== 'completed');
    assert.equal(result.status, hostAborts ? 'timeout' : 'failed');
    assert.equal(result.error.code, hostAborts ? 'TASK_TIMEOUT' : 'OPENCODE_SESSION_NOT_FOUND');
    assert.ok(f.launches().every(call => !['serve', 'run'].includes(call.argv[0]!)));
  });
}

test('a no-effort turn still uses the base model and needs neither catalog nor session export', async t => {
  const f = await containedEffortFixture(t, 'partial');
  if (!f) return;
  const result = await f.adapter.execute({ ...f.request, effort: undefined });
  assert.equal(result.status, 'completed');
  assert.equal((result.raw as EffortReceipt).effectiveEffort, undefined);
  const calls = f.launches();
  assert.deepEqual(calls.map(call => call.argv[0]), ['--version', 'debug', 'run']);
  assert.equal(calls[2]?.argv.at(-1), model);
});

test('contained write verifies effort before run and checks cleanup and native credentials afterward', async t => {
  const detection = detectBubblewrap();
  if (!requireOpenCodeOverlay(t, detection)) return;
  const f = fixture(t, 'partial', detection.path!, true);
  const dbFile = path.join(f.nativeData!, 'opencode', 'opencode.db');
  writeFileSync(dbFile, '', { flag: 'wx', mode: 0o600 });
  const db = new DatabaseSync(dbFile);
  try {
    db.exec(`CREATE TABLE account (id, email, access_token, refresh_token, token_expiry);
      CREATE TABLE control_account (email, url, access_token, refresh_token, token_expiry);
      CREATE TABLE credential (id, integration_id, label, value);
      INSERT INTO credential VALUES ('fixture', 'fixture-provider', 'Fixture connection', '{"key":"synthetic-key"}');`);
  } finally {
    db.close();
  }
  const original = readFileSync(dbFile);
  writeFileSync(path.join(f.workingDirectory, 'tracked.txt'), 'fixture\n');
  writeFileSync(path.join(f.stateDirectory, 'catalog-private.txt'), 'private fixture\n');
  try {
    const result = await f.adapter.execute({ ...f.request, mode: 'write' }, {
      writeRuntime: fixtureWriteRuntime(f.stateDirectory),
    });
    assert.equal(result.status, 'completed');
    assert.equal((result.raw as EffortReceipt).effectiveEffort, effort);
    assert.equal(result.processCleanup?.containment, 'contained');
    assert.equal(result.processCleanup?.verified, true);
    assert.deepEqual(result.openCodeCredentialCheck, { status: 'unchanged' });
    assert.deepEqual(readFileSync(dbFile), original);
    assert.equal(existsSync(path.join(f.workingDirectory, 'catalog-write.txt')), false);
    const calls = f.launches();
    // The fixture journal reports namespace-local PIDs for contained launches.
    assert.deepEqual(calls.map(call => call.argv[0]).slice(-6), ['serve', 'api', 'api', 'api', 'run', 'session']);
    assert.equal(calls.at(-2)?.argv.at(-1), `${model}#${effort}`);
  } finally {
    discardFixtureOverlays(f.stateDirectory);
  }
});

function taskManagerFixture(f: ReturnType<typeof fixture>) {
  for (const args of [
    ['init'], ['add', '.'],
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture'],
  ]) {
    if (args[0] === 'add') writeFileSync(path.join(f.workingDirectory, 'README.md'), 'fixture\n');
    execFileSync('git', args, { cwd: f.workingDirectory, stdio: 'ignore' });
  }
  const config = loadConfig({ BRIDGE_STATE_DIRECTORY: f.stateDirectory, BRIDGE_TEST_EXECUTOR: 'agy', AGY_PATH: process.execPath });
  const manager = new TaskManager(new ControlledCliAdapter(config), config, undefined, {
    executors: [{ provider: 'opencode', adapter: f.adapter }],
  });
  const state = new StateStore(f.stateDirectory);
  const options = { provider: 'opencode', workingDirectory: f.workingDirectory, prompt: 'Inspect the copy', mode: 'read-only' } as const;
  const cleanup = async () => {
    await manager.shutdown();
    const copies = new Map(state.load().flatMap(item => item.project ? [[item.project.copyDirectory, item.project] as const] : []));
    for (const copy of copies.values()) await discardProjectCopy(copy);
  };
  return { manager, state, options, cleanup };
}

test('TaskManager discards positive effort evidence when the read-only copy fails final verification', async t => {
  const f = await containedEffortFixture(t, 'confirmed');
  if (!f) return;
  const execute = f.adapter.execute.bind(f.adapter);
  t.mock.method(f.adapter, 'execute', async (...args: Parameters<typeof execute>) => {
    const result = await execute(...args);
    assert.equal(result.status, 'completed');
    assert.equal(result.effectiveEffort, effort);
    writeFileSync(path.join(args[0].workingDirectory, 'README.md'), 'modified by the host fixture\n');
    return result;
  });
  const { manager, state, options, cleanup } = taskManagerFixture(f);
  try {
    const queued = await manager.run({ ...options, model, effort });
    const final = await waitForTask(manager, queued.taskId);
    assert.equal(final.status, 'failed');
    assert.equal(final.error?.code, 'READ_ONLY_VIOLATION');
    assert.equal(final.processCleanup?.verified, true);
    assert.deepEqual(f.launches().at(-1)?.argv, ['session', 'export', 'ses_effortFixture', '--standalone', '--sanitize']);
    const persisted = state.load().find(item => item.record.taskId === final.taskId)?.record;
    assert.ok(persisted);
    for (const record of [final, persisted]) {
      assert.deepEqual(record.execution?.requested, { model, effort });
      assert.equal(record.execution?.observed.effort, undefined);
      const receipt = record.result as EffortReceipt;
      assert.equal(receipt.response, 'Fixture reply');
      assert.equal(receipt.effectiveEffort, undefined);
      assert.equal(receipt.effortVerification, undefined);
    }
  } finally {
    await cleanup();
  }
});

test('TaskManager persists confirmed effort and resumes with the original requested effort', async t => {
  const detection = detectBubblewrap();
  if (!requireOpenCodeBwrap(t, detection)) return;
  const f = fixture(t, 'confirmed', detection.path);
  const { manager, state, options, cleanup } = taskManagerFixture(f);
  writeFileSync(path.join(f.workingDirectory, 'tracked.txt'), 'fixture\n');
  execFileSync('git', ['add', 'tracked.txt'], { cwd: f.workingDirectory });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false',
    'commit', '-m', 'Catalog probe fixture'], { cwd: f.workingDirectory });
  try {
    const queued = await manager.run({ ...options, model, effort });
    const first = await waitForTask(manager, queued.taskId);
    assert.equal(first.status, 'completed');
    const persisted = state.load().find(item => item.record.taskId === first.taskId);
    const identity = persisted?.record.execution;
    assert.ok(persisted?.project && identity);
    assert.deepEqual(identity.requested, { model, effort });
    assert.deepEqual(identity.observed, { model: null, status: 'not-observable', effort });
    assert.equal((persisted.record.result as EffortReceipt).effectiveEffort, effort);
    assert.equal((persisted.record.result as EffortReceipt).effortVerification, 'confirmed');
    assert.equal(readProcessCleanupMarkerSync(persisted.project), undefined);
    const oldObserved = { model: null, status: 'not-observable' } as const;
    const oldState = new StateStore(path.join(f.stateDirectory, 'old-effort-receipt'));
    const oldResult = {
      provider: 'opencode', containment: 'pid-namespace', exitCode: 0, signal: null,
      sessionID: first.sessionId, stepFinishes: 1, textParts: 1, toolCalls: [],
      protocolErrors: 0, truncated: false, response: 'Fixture reply',
    };
    oldState.save({
      ...persisted, project: undefined,
      record: { ...persisted.record, copyDirectory: undefined, result: oldResult, execution: { ...identity, observed: oldObserved } },
    });
    const oldReceipt = oldState.load()[0]?.record;
    assert.deepEqual(oldReceipt?.execution?.requested, { model, effort });
    assert.deepEqual(oldReceipt?.execution?.observed, oldObserved);
    assert.deepEqual(oldReceipt?.result, oldResult);
    await assert.rejects(manager.resume({ ...options, effort: 'low' }, first.taskId), { code: 'INVALID_EFFORT' });
    const next = await manager.resume(options, first.taskId);
    const resumed = await waitForTask(manager, next.taskId);
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.effort, effort);
    assert.equal(resumed.sessionId, first.sessionId);
    const runArgs = f.launches().filter(call => call.argv[0] === 'run').map(call => call.argv);
    assert.equal(runArgs.length, 2);
    assert.deepEqual(runArgs[1]?.slice(runArgs[1].indexOf('--model')), ['--model', `${model}#${effort}`, '--session', first.sessionId]);
  } finally {
    await cleanup();
  }
});

const effortSessionId = 'ses_effortFixture';

function assertEffortCommands(calls: Launch[], shouldExport: boolean) {
  const run = calls.find(call => call.argv[0] === 'run');
  assert.ok(run);
  const exports = calls.filter(call => call.argv[0] === 'session' && call.argv[1] === 'export');
  assert.deepEqual(exports.map(call => call.argv), shouldExport
    ? [['session', 'export', effortSessionId, '--standalone', '--sanitize']] : []);
  return run;
}

function assertEffortVerification(
  result: Awaited<ReturnType<OpenCodeExecutionAdapter['execute']>>,
  verification: 'confirmed' | 'mismatch' | 'unavailable',
  cleanupVerified = true,
) {
  const receipt = result.raw as EffortReceipt | undefined;
  assert.equal(receipt?.effortVerification, verification);
  assert.equal(result.processCleanup?.verified, cleanupVerified);
  const effectiveEffort = verification === 'confirmed' ? effort : undefined;
  assert.equal(result.effectiveEffort, effectiveEffort);
  assert.equal(receipt?.effectiveEffort, effectiveEffort);
  if (verification === 'confirmed') {
    assert.equal(result.status, 'completed');
  } else {
    assert.ok(result.status === 'failed');
    assert.equal(result.error.code, verification === 'mismatch'
      ? 'OPENCODE_EFFORT_MISMATCH' : 'OPENCODE_EFFORT_VERIFICATION_UNAVAILABLE');
  }
}

for (const [scenario, verification, resume = false] of [
  ['large-turn-start', 'confirmed'],
  ['large-turn-middle', 'confirmed'],
  ['large-turn-end', 'confirmed'],
  ['large-variant-mismatch-early', 'mismatch'],
  ['large-variant-mismatch-late', 'mismatch'],
  ['small-mismatch-missing-message', 'mismatch'],
  ['large-mismatch-missing-message', 'mismatch'],
  ['large-model-mismatch', 'mismatch'],
  ['large-provider-mismatch', 'mismatch'],
  ['large-over-limit-by-one', 'confirmed'],
  ['large-resume', 'confirmed', true],
  ['large-history-mismatch', 'confirmed'],
  ['large-escaped-content', 'confirmed'],
  ['large-at-limit', 'confirmed'],
  ['large-missing-variant', 'unavailable'],
  ['large-missing-message', 'unavailable'],
  ['large-duplicate-message', 'unavailable'],
  ['large-cut-json', 'unavailable'],
  ['large-trailing-text', 'unavailable'],
  ['large-mismatch-then-cut', 'unavailable'],
  ['large-other-array', 'unavailable'],
  ['large-oversized-message', 'unavailable'],
  ['large-oversized-envelope', 'unavailable'],
  ['raw-duplicate-messages', 'unavailable'],
  ['raw-escaped-duplicate-messages', 'unavailable'],
  ['raw-escaped-messages-first', 'unavailable'],
  ['raw-latched-duplicate-messages', 'unavailable'],
  ['raw-trailing-open-string', 'unavailable'],
  ['raw-stderr-only', 'unavailable'],
  ['raw-exit-code-only', 'unavailable'],
  ['raw-nested-messages', 'unavailable'],
  ['raw-null-messages', 'unavailable'],
  ['raw-numeric-message', 'unavailable'],
  ['raw-missing-message-comma', 'unavailable'],
  ['raw-two-documents', 'unavailable'],
  ['raw-line-break-in-string', 'unavailable'],
  ['large-under-limit-by-one', 'confirmed'],
  ['large-at-limit-no-final-break', 'confirmed'],
  ['large-at-limit-crlf', 'confirmed'],
  ['limit-line-below', 'confirmed'],
  ['limit-line-at', 'confirmed'],
  ['limit-line-above', 'unavailable'],
  ['limit-line-crlf', 'unavailable'],
  ['limit-history-below', 'confirmed'],
  ['limit-history-at', 'confirmed'],
  ['limit-history-above', 'unavailable'],
  ['limit-envelope-below', 'confirmed'],
  ['limit-envelope-at', 'confirmed'],
  ['limit-envelope-above', 'unavailable'],
] as const) {
  test(`reports effort verification as ${verification} for ${scenario}`, async t => {
    const f = await containedEffortFixture(t, scenario);
    if (!f) return;
    const request = resume ? { ...f.request, session: { id: effortSessionId } } : f.request;
    const result = await f.adapter.execute(request);
    const run = assertEffortCommands(f.launches(), true);
    assertEffortVerification(result, verification);
    if (resume) {
      assert.deepEqual(run.argv.slice(-2), ['--session', effortSessionId]);
      assert.equal(result.session?.id, effortSessionId);
    }
  });
}

for (const scenario of [
  'missing-step-message-id', 'conflicting-run-session-id', 'invalid-step-session-id', 'unverified-run',
] as const) {
  test(`skips effort export for ${scenario}`, async t => {
    const f = await containedEffortFixture(t, scenario);
    if (!f) return;
    const unverifiedRun = scenario === 'unverified-run';
    if (unverifiedRun) trackContainedFixtureAsProcessTree(t, f.adapter, command => command === 'run');
    const result = await f.adapter.execute(f.request, { onProcessStarted: f.onProcessStarted });
    assertEffortCommands(f.launches(), false);
    assertEffortVerification(result, 'unavailable', !unverifiedRun);
  });
}

for (const [scenario, command, subcommand] of [
  ['export-deadline', 'session', 'export'],
  ['cancelled-run', 'run', '--standalone'],
] as const) {
  const exportDeadline = scenario === 'export-deadline';
  const name = exportDeadline
    ? 'reports effort as unavailable after the export deadline'
    : 'reports cancellation during run without exporting effort';
  test(name, async t => {
    const f = await containedEffortFixture(t, scenario);
    if (!f) return;
    const controller = new AbortController();
    const exportTimeouts: number[] = [];
    if (exportDeadline) {
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      t.mock.method(AbortSignal, 'timeout', (ms: number) => {
        if (!f.launches().some(call => call.argv[0] === 'run')) return timeout(ms);
        exportTimeouts.push(ms);
        return controller.signal;
      });
    }
    const spawn = childProcess.spawn;
    t.mock.method(childProcess, 'spawn', (...args: Parameters<typeof spawn>) => {
      const child = spawn(...args);
      const argv = args[1];
      if (!Array.isArray(argv)) return child;
      const index = argv.indexOf(script);
      if (index !== -1 && argv[index + 3] === command && argv[index + 4] === subcommand) {
        child.stdout?.once('data', () => {
          controller.abort(exportDeadline ? new DOMException('Export deadline elapsed', 'TimeoutError') : undefined);
        });
      }
      return child;
    });
    syncBuiltinESMExports();
    try {
      const result = await f.adapter.execute(f.request, exportDeadline ? undefined : { signal: controller.signal });
      assert.equal(controller.signal.aborted, true);
      assertEffortCommands(f.launches(), exportDeadline);
      if (exportDeadline) {
        assert.deepEqual(exportTimeouts, [15_000]);
        assertEffortVerification(result, 'unavailable');
      } else {
        assert.ok(result.status === 'cancelled');
        assert.equal(result.error.code, 'TASK_CANCELLED');
        assert.equal(result.processCleanup?.verified, true);
        assert.equal(result.effectiveEffort, undefined);
      }
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
}
