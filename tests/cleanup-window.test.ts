import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AgyExecutionAdapter, confirmCleanupByIdentity } from '../src/agy-execution-adapter.js';
import { CliAdapter } from '../src/cli-adapter.js';
import { loadConfig } from '../src/config.js';
import { PROCESS_CLEANUP_MARKER_NAME } from '../src/isolation.js';
import * as processTree from '../src/process-tree.js';
import { TaskManager } from '../src/task-manager.js';
import type { BridgeEvent, TaskRecord } from '../src/types.js';

const mockAgy = fileURLToPath(new URL('../../tests/mock-agy.mjs', import.meta.url));
const windows = process.platform === 'win32';
const realSetTimeout = setTimeout;
const realClearTimeout = clearTimeout;
const realNow = Date.now;
const testOptions = { timeout: 120_000 };
const terminalEvent = /^task\.(completed|failed|cancelled|timeout)$/;
const rawListingError = 'listing failed at /private/fixture for pid 987654321';

function gate<T>() {
  let release!: (value: T) => void;
  const ready = new Promise<T>(resolve => { release = resolve; });
  return { ready, release };
}

function observe(t: TestContext, tasks: TaskManager) {
  const events: BridgeEvent[] = [];
  const listeners = new Set<() => void>();
  const store = tasks['events'];
  const append = store.append.bind(store);
  t.mock.method(store, 'append', (...args: Parameters<typeof append>) => {
    const event = append(...args);
    events.push(event);
    for (const listener of listeners) listener();
    return event;
  });
  return {
    events,
    async wait<T>(taskId: string, label: string, ready: Promise<T>, beforeTerminal = false): Promise<T> {
      let watchdog: NodeJS.Timeout | undefined;
      let check: (() => void) | undefined;
      try {
        return await Promise.race([ready, new Promise<never>((_, reject) => {
          const fail = () => reject(new Error(`Did not observe ${label}: ${JSON.stringify({
            record: tasks.status(taskId), events: events.filter(event => event.taskId === taskId).map(event => event.type),
          })}`));
          watchdog = realSetTimeout(fail, 45_000);
          if (beforeTerminal) {
            check = () => {
              if (events.some(event => event.taskId === taskId && terminalEvent.test(event.type))) fail();
            };
            listeners.add(check);
            check();
          }
        })]);
      } finally {
        realClearTimeout(watchdog);
        if (check) listeners.delete(check);
      }
    },
    async event(taskId: string, label: string, matches: (event: BridgeEvent) => boolean): Promise<BridgeEvent> {
      const found = gate<BridgeEvent>();
      const check = () => {
        const event = events.find(event => event.taskId === taskId && matches(event));
        if (event) found.release(event);
      };
      listeners.add(check);
      try {
        check();
        return await this.wait(taskId, label, found.ready);
      } finally {
        listeners.delete(check);
      }
    },
    async finished(taskId: string): Promise<TaskRecord> {
      await this.event(taskId, 'a terminal task event', event => terminalEvent.test(event.type));
      return tasks.status(taskId);
    },
  };
}

interface FixtureOptions {
  list?: (signal?: AbortSignal) => Promise<processTree.ProcessIdentity[]>;
  probe?: () => boolean | undefined;
  holdChild?: boolean;
  nativeTest?: boolean;
}

async function fixture(t: TestContext, options: FixtureOptions = {}) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'bg-cleanup-window-')));
  const workingDirectory = path.join(root, 'repo');
  const stateDirectory = path.join(root, 'state');
  const managers: TaskManager[] = [];
  t.after(async () => {
    t.mock.timers.reset();
    try { for (const manager of managers) await manager.shutdown(); }
    finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  });
  mkdirSync(workingDirectory);
  execFileSync('git', ['init', '--quiet', workingDirectory]);
  writeFileSync(path.join(workingDirectory, 'source.txt'), 'source');
  const config = loadConfig({
    AGY_PATH: process.execPath,
    DEFAULT_TIMEOUT_SECONDS: '30',
    BRIDGE_STATE_DIRECTORY: stateDirectory,
    BRIDGE_TEST_EXECUTOR: options.nativeTest ? (windows ? 'windows-lpac' : 'linux-bwrap') : 'agy',
  });
  const cli = new CliAdapter(config, [mockAgy, ...(options.holdChild ? [`barrier-dir=${path.join(root, 'barrier')}`] : [])]);
  const discovery = await cli.discover();
  assert.equal(discovery.installed, true, discovery.error ?? 'Mock agy was not discovered');

  let closedPid: number | undefined;
  const spawn = cli.spawnTask.bind(cli);
  const spawns = t.mock.method(cli, 'spawnTask', (...args: Parameters<typeof spawn>) => {
    closedPid = undefined;
    const child = spawn(...args);
    child.once('close', () => { closedPid = child.pid; });
    return child;
  });
  if (!windows && options.probe) {
    const realKill = process.kill.bind(process);
    t.mock.method(process, 'kill', (...args: Parameters<typeof process.kill>) => {
      const [pid, signal] = args;
      if (closedPid !== undefined && pid === -closedPid) {
        if (signal === 0) {
          const alive = options.probe!();
          if (alive === true) return true;
          if (alive === false) throw Object.assign(new Error('Fixture group ended'), { code: 'ESRCH' });
        }
        if (signal === 'SIGKILL' || signal === 'SIGTERM') return true;
      }
      return realKill(...args);
    });
  }
  const execution = options.list ? new AgyExecutionAdapter(cli, config, undefined, { listProcesses: options.list }) : undefined;
  const tasks = options.nativeTest
    ? new TaskManager(cli, config, execution, { linuxBwrapDetection: { available: true } })
    : new TaskManager(cli, config, execution);
  managers.push(tasks);
  const observed = observe(t, tasks);
  const start = (timeoutSeconds?: number) => tasks.run({ prompt: 'write:cleanup', workingDirectory, timeoutSeconds });
  const projectFor = (taskId: string) => {
    const saved = JSON.parse(readFileSync(path.join(stateDirectory, `${taskId}.json`), 'utf8')) as {
      project: { copyDirectory: string; gitDirectory: string };
    };
    return saved.project;
  };
  const recover = () => {
    const recovered = new TaskManager(cli, config);
    managers.push(recovered);
    return recovered;
  };
  return { tasks, observed, start, root, stateDirectory, workingDirectory, spawns, projectFor, recover };
}

function cleanupEvent(events: BridgeEvent[], taskId: string) {
  const cleanup = events.find(event => event.taskId === taskId && event.type === 'process.cleanup');
  assert.ok(cleanup, 'Expected a process.cleanup event');
  return cleanup.data as {
    confirmedLater?: boolean; afterDeadlineMs?: number;
    unconfirmedReason?: unknown; initialReason?: unknown;
  };
}

for (const needsConfirmation of [false, true]) {
  test(needsConfirmation
    ? 'Post-exit reconciliation can fail past the execution deadline and a valid list can still confirm'
    : 'Post-exit reconciliation can verify cleanup past the execution deadline', testOptions, async t => {
    const reconciling = gate<void>();
    const releaseSnapshot = gate<void>();
    let groupAlive = true;
    const f = await fixture(t, {
      probe() {
        reconciling.release();
        return groupAlive;
      },
      async list(signal) {
        if (!signal) {
          reconciling.release();
          await releaseSnapshot.ready;
          if (needsConfirmation) throw new Error(rawListingError);
        } else {
          groupAlive = false;
        }
        return [];
      },
    });
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: realNow() });
    const queued = await f.start(1);
    try {
      await f.observed.wait(queued.taskId, 'child close with the first reconciliation held', reconciling.ready, true);
      t.mock.timers.tick(3100);
      groupAlive = needsConfirmation;
      releaseSnapshot.release();
      const result = await f.observed.finished(queued.taskId);
      assert.equal(result.status, 'completed', 'Post-exit work must not time out a process that closed on time');
      assert.equal(result.processCleanup?.verified, true, 'A valid cleanup observation must verify the task');
      const cleanup = cleanupEvent(f.observed.events, queued.taskId);
      assert.ok((cleanup.afterDeadlineMs ?? 0) > 0, 'Cleanup must finish past the simulated execution deadline');
      if (needsConfirmation) {
        assert.equal(cleanup.confirmedLater, true);
        assert.deepEqual(cleanup.initialReason, windows ? { code: 'listing-failed', cause: 'other' } : { code: 'process-group-alive' });
      }
      assert.equal(f.observed.events.some(event => event.type === 'task.timeout'), false);
    } finally {
      groupAlive = false;
      releaseSnapshot.release();
    }
  });
}

for (const failRecovery of [true, false]) {
  test(`Missing copy yields COPY_MISSING when recovery listing ${failRecovery ? 'would fail' : 'works'}`, testOptions, async t => {
    let offset = 0;
    let groupState: 'initial' | 'grace' | 'confirmation' | 'recovery' = 'initial';
    let recoveryProbes = 0;
    let confirmationCalls = 0;
    t.mock.method(Date, 'now', () => realNow() + offset);
    const f = await fixture(t, {
      probe() {
        if (groupState === 'recovery') {
          recoveryProbes += 1;
          return failRecovery;
        }
        if (groupState === 'confirmation') return false;
        if (groupState === 'initial') {
          groupState = 'grace';
          offset = 16_500;
        } else {
          offset = 19_600;
          queueMicrotask(() => { groupState = 'confirmation'; });
        }
        return true;
      },
      list: windows ? async signal => {
        if (!signal) {
          offset = 16_500;
          throw new Error('Process listing timed out after 15s');
        }
        confirmationCalls += 1;
        return processTree.listProcessIdentities({ signal });
      } : undefined,
    });
    const queued = await f.start();
    const completed = await f.observed.finished(queued.taskId);
    assert.equal(completed.status, 'completed', JSON.stringify(completed.error));
    assert.ok(offset >= 16_500 && offset < 30_000, 'First reconciliation must leave less than 16 seconds to confirm');
    const project = f.projectFor(queued.taskId);
    assert.equal(project.copyDirectory, completed.copyDirectory);
    const markerPath = path.join(project.gitDirectory, PROCESS_CLEANUP_MARKER_NAME);
    const markerBeforePreview = existsSync(markerPath);
    await f.tasks.shutdown();
    rmSync(project.copyDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    assert.equal(existsSync(project.gitDirectory), true);
    const recovered = f.recover();
    const tasksBefore = recovered.list().map(task => task.taskId);
    const eventsBefore = recovered.readEvents(queued.taskId).events.length;
    const spawnsBefore = f.spawns.mock.callCount();
    await assert.rejects(recovered.resume({
      prompt: 'write:again', workingDirectory: f.workingDirectory,
    }, queued.taskId), { code: 'COPY_MISSING' });
    assert.equal(f.spawns.mock.callCount(), spawnsBefore);
    assert.deepEqual(recovered.list().map(task => task.taskId), tasksBefore);
    assert.equal(recovered.readEvents(queued.taskId).events.length, eventsBefore);
    for (const taskId of tasksBefore) {
      const starts = recovered.readEvents(taskId).events.filter(event => event.type === 'process.started').length;
      assert.equal(starts, taskId === queued.taskId ? 1 : 0);
    }
    assert.equal(existsSync(project.copyDirectory), false);
    assert.equal(readFileSync(path.join(f.workingDirectory, 'source.txt'), 'utf8'), 'source');
    assert.equal(existsSync(path.join(f.workingDirectory, 'BLACK_GRAVITY_TEST.md')), false);

    groupState = 'recovery';
    const systemRoot = process.env.SystemRoot;
    const badRoot = path.join(f.root, 'missing-system-root');
    const spawnSpy = t.mock.method(childProcess, 'spawn');
    syncBuiltinESMExports();
    try {
      if (windows && failRecovery) process.env.SystemRoot = badRoot;
      await assert.rejects(recovered.preview(queued.taskId), { code: 'COPY_MISSING' },
        'The first manager must clear cleanup so a broken recovery listing cannot mask the missing copy');
      if (failRecovery) {
        assert.equal(completed.processCleanup?.verified, true);
        assert.equal(markerBeforePreview, false, 'No cleanup marker should exist before recovery');
        assert.equal(recoveryProbes, 0, 'Preview must not probe the closed process group');
        if (windows) {
          assert.equal(confirmationCalls, 1);
          assert.equal(spawnSpy.mock.calls.some(call => String(call.arguments[0]).startsWith(badRoot)), false,
            'Preview must not invoke the broken Windows listing');
        }
      }
    } finally {
      if (systemRoot === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = systemRoot;
      spawnSpy.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(recovered.readEvents(queued.taskId).events.length, eventsBefore);
    assert.ok((await recovered.discard(queued.taskId)).discardedAt);
  });
}

test('Identity confirmation uses one clock reading for its minimum window and keeps a longer task deadline', testOptions, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const windowMs = processTree.CLEANUP_CONFIRMATION_WINDOW_MS;
  const launch = { pid: 4242, spawnedAt: 0, processGroup: false };
  let now = 100;
  let listCalls = 0;
  const options = {
    platform: 'win32' as const,
    deadlineAt: 0,
    now: () => now++,
    minimumWindowMs: windowMs,
    list: async () => { listCalls += 1; return []; },
  };
  assert.equal((await confirmCleanupByIdentity(launch, options)).verified, true,
    'The exact minimum must still admit a listing when the clock advances on every read');
  assert.equal(now, 101, 'Confirmation must read the clock once before listing');
  assert.equal((await confirmCleanupByIdentity(launch, { ...options, deadlineAt: NaN })).verified, true,
    'A non-finite deadline must still allow the minimum window');
  assert.equal(listCalls, 2);
  assert.equal(windowMs, processTree.PROCESS_LISTING_TIMEOUT_MS + 1000);
  assert.equal(windowMs, 16_000);

  let signal: AbortSignal | undefined;
  const listing = gate<processTree.ProcessIdentity[]>();
  const pending = confirmCleanupByIdentity(launch, {
    ...options, now: () => 0, deadlineAt: 21_000,
    list: observed => { signal = observed; return listing.ready; },
  });
  try {
    assert.ok(signal, 'Expected the longer-deadline listing to start');
    t.mock.timers.tick(windowMs);
    assert.equal(signal.aborted, false, 'The minimum must not shorten a longer task deadline');
    listing.release([]);
    assert.equal((await pending).verified, true);
  } finally {
    listing.release([]);
  }

  const skipped = await confirmCleanupByIdentity(launch, { platform: 'win32', deadlineAt: 0, list: options.list });
  assert.equal(skipped.verified, false);
  assert.equal(listCalls, 2, 'Without a minimum window, an expired deadline must skip the listing');
  assert.deepEqual(skipped.reason, { code: 'confirmation-window-insufficient' });
});

test('Timeout before process close leaves cleanup unverified without an identity confirmation', testOptions, async t => {
  let confirmed = 0;
  const reconciling = gate<void>();
  const f = await fixture(t, {
    holdChild: true,
    probe() {
      reconciling.release();
      return true;
    },
    async list(signal) {
      if (signal) confirmed += 1;
      else reconciling.release();
      throw new Error(rawListingError);
    },
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: realNow() });
  const queued = await f.start(1);
  await f.observed.event(queued.taskId, 'process.started for the held child', event => event.type === 'process.started');
  const child = f.spawns.mock.calls[0]?.result;
  assert.ok(child?.pid && child.exitCode === null && child.signalCode === null);
  try {
    t.mock.timers.tick(1001);
    await f.observed.wait(queued.taskId, 'post-exit reconciliation after the task timed out', reconciling.ready, true);
    t.mock.timers.tick(3100);
    const result = await f.observed.finished(queued.taskId);
    assert.equal(result.status, 'timeout');
    assert.equal(result.processCleanup?.verified, false);
    assert.equal(confirmed, 0, 'Termination before close must skip confirmation');
    assert.deepEqual(cleanupEvent(f.observed.events, queued.taskId).unconfirmedReason, { code: 'confirmation-skipped-terminated' });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});

test('A native-test repair confirms cleanup while the native test deadline remains armed', testOptions, async t => {
  let repair = false;
  const reconciling = gate<void>();
  const listing = gate<AbortSignal>();
  const release = gate<void>();
  let groupAlive = true;
  const f = await fixture(t, {
    nativeTest: true,
    probe() {
      if (!repair) return undefined;
      reconciling.release();
      return groupAlive;
    },
    async list(signal) {
      if (!repair) return [];
      if (!signal) {
        reconciling.release();
        throw new Error(rawListingError);
      }
      groupAlive = false;
      listing.release(signal);
      await release.ready;
      return [];
    },
  });
  const source = await f.start();
  const finished = await f.observed.finished(source.taskId);
  assert.equal(finished.status, 'completed', JSON.stringify(finished.error));
  const preview = await f.tasks.preview(source.taskId);
  const nativeCommand = f.tasks as unknown as { executeLocalCommand: TaskManager['executeLocalCommand'] };
  t.mock.method(nativeCommand, 'executeLocalCommand', async (...args: Parameters<TaskManager['executeLocalCommand']>) => {
    const [, request] = args;
    repair = true;
    const failed = { nonce: randomUUID(), exitCode: 1, output: '', truncated: false };
    return request.backend === 'windows-lpac'
      ? { ...failed, sandbox: 'windows-lpac' as const, profileDeleted: true, aliasesDeleted: true as const, pathMappings: [] }
      : { ...failed, sandbox: 'linux-bwrap' as const, processesReaped: true };
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: realNow() });
  const queued = await f.tasks.startTests(source.taskId, preview.sha256, { executable: process.execPath, args: ['-e', 'process.exit(1)'] }, 1, 10);
  try {
    await f.observed.wait(queued.taskId, 'the repair child close and first reconciliation', reconciling.ready, true);
    t.mock.timers.tick(3100);
    const signal = await f.observed.wait(queued.taskId, 'the repair confirmation listing without a step deadline', listing.ready, true);
    t.mock.timers.tick(7001);
    assert.equal(signal.aborted, false, 'The native test deadline must not abort the repair confirmation listing');
    release.release();
    const result = await f.observed.finished(queued.taskId);
    assert.equal(result.status, 'timeout', 'The native test timer must still cover the repair');
    assert.equal(result.processCleanup?.verified, true);
    assert.equal(cleanupEvent(f.observed.events, queued.taskId).confirmedLater, true);
    assert.equal(existsSync(path.join(f.projectFor(queued.taskId).gitDirectory, PROCESS_CLEANUP_MARKER_NAME)), false);
  } finally {
    groupAlive = false;
    release.release();
  }
});

test('TaskManager logs the initial and final cleanup reasons without listing details', testOptions, async t => {
  const stderr = t.mock.method(process.stderr, 'write');
  const reconciling = gate<void>();
  const f = await fixture(t, {
    probe() { reconciling.release(); return true; },
    async list(signal) { throw new Error(`${rawListingError} (${signal ? 'confirmation' : 'initial'})`); },
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: realNow() });
  const queued = await f.start();
  if (!windows) {
    await f.observed.wait(queued.taskId, 'the first process-group probe', reconciling.ready, true);
    t.mock.timers.tick(3100);
  }
  await f.observed.finished(queued.taskId);
  const lines = stderr.mock.calls.map(call => String(call.arguments[0]))
    .filter(line => line.includes('"type":"process.cleanup"') && line.includes(queued.taskId));
  assert.equal(lines.length, 1, 'Expected one process.cleanup JSON line on stderr');
  const logged = JSON.parse(lines[0]!);
  const initialReason = windows ? { code: 'listing-failed', cause: 'other' } : { code: 'process-group-alive' };
  const unconfirmedReason = { code: 'listing-failed', cause: 'other' };
  const listingDetails = /\/private\/fixture|987654321|listing failed at/;
  assert.deepEqual(logged.initialReason, initialReason);
  assert.deepEqual(logged.unconfirmedReason, unconfirmedReason);
  assert.doesNotMatch(lines[0]!, listingDetails);

  const persisted = JSON.parse(readFileSync(path.join(f.stateDirectory, `${queued.taskId}.json`), 'utf8')) as {
    record: TaskRecord; events: BridgeEvent[];
  };
  const marker = readFileSync(path.join(f.projectFor(queued.taskId).gitDirectory, PROCESS_CLEANUP_MARKER_NAME), 'utf8');
  assert.ok(persisted.record.processCleanup, 'Expected processCleanup in the persisted task record');
  for (const data of [JSON.stringify(persisted.record.processCleanup), marker]) {
    assert.doesNotMatch(data, /"reason"|unconfirmedReason|initialReason|listing-failed|process-group-alive/);
    assert.doesNotMatch(data, listingDetails);
  }
  const event = cleanupEvent(persisted.events, queued.taskId);
  assert.deepEqual(event.initialReason, initialReason);
  assert.deepEqual(event.unconfirmedReason, unconfirmedReason);
  assert.doesNotMatch(JSON.stringify(event), listingDetails);
});

test('Cancellation during identity confirmation still completes cleanup and cancels the task', testOptions, async t => {
  const reconciling = gate<void>();
  const listing = gate<AbortSignal>();
  const release = gate<void>();
  let groupAlive = true;
  const f = await fixture(t, {
    probe() { reconciling.release(); return groupAlive; },
    async list(signal) {
      if (!signal) throw new Error(rawListingError);
      groupAlive = false;
      listing.release(signal);
      await release.ready;
      return [];
    },
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: realNow() });
  const queued = await f.start(30);
  try {
    if (!windows) {
      await f.observed.wait(queued.taskId, 'the first process-group probe', reconciling.ready, true);
      t.mock.timers.tick(3100);
    }
    const signal = await f.observed.wait(queued.taskId, 'the identity confirmation listing', listing.ready, true);
    await f.tasks.cancel(queued.taskId);
    t.mock.timers.tick(1000);
    assert.equal(signal.aborted, false, 'Task cancellation must leave the confirmation window open');
    release.release();
    const result = await f.observed.finished(queued.taskId);
    assert.equal(result.status, 'cancelled');
    assert.equal(result.processCleanup?.verified, true);
    assert.equal(cleanupEvent(f.observed.events, queued.taskId).confirmedLater, true);
  } finally {
    groupAlive = false;
    release.release();
  }
});
