import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { AgyExecutionAdapter, confirmCleanupByIdentity } from '../src/agy-execution-adapter.js';
import { CliAdapter } from '../src/cli-adapter.js';
import { loadConfig } from '../src/config.js';
import { createProjectCopy, PROCESS_CLEANUP_MARKER_NAME, upsertProcessCleanupMarkerEntrySync } from '../src/isolation.js';
import { logTaskEvent } from '../src/logger.js';
import * as processTree from '../src/process-tree.js';
import { StateStore } from '../src/state-store.js';
import { TaskManager } from '../src/task-manager.js';
import type { TaskRecord } from '../src/types.js';

const testOptions = { timeout: 90_000 };
const realSetTimeout = setTimeout;
const realClearTimeout = clearTimeout;
const privateDetail = 'Raw error at /private/listing for pid 987654321';
const pid = 2_147_483_647;
const boot = '11111111-1111-4111-8111-111111111111';
const now = Date.now();
const launch = { pid, spawnedAt: now, processGroup: false };
const windowsRoot = { pid, parentPid: 1, start: String(now) };
const linuxRoot = { pid, parentPid: 1, start: '123' };
const windowsHeader = 'observer 42 ?\n';

async function waitFor<T>(pending: Promise<T>, event: string, observed: () => unknown): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = realSetTimeout(() => reject(new Error(`Did not observe ${event}; observed ${JSON.stringify(observed())}`)), 30_000);
    })]);
  } finally {
    realClearTimeout(timer);
  }
}

function listingError(cause: processTree.ProcessListingCause): processTree.ProcessListingError {
  return new processTree.ProcessListingError(cause, privateDetail);
}

function assertReason(cleanup: processTree.ProcessCleanup, code: string, cause?: string) {
  assert.equal(cleanup.verified, false, `${code}: cleanup must stay unverified`);
  assert.deepEqual(cleanup.reason, { code, ...(cause === undefined ? {} : { cause }) }, `Expected the closed cleanup reason ${code}`);
}

function fakeChild() {
  return Object.assign(new childProcess.ChildProcess(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: () => true,
  });
}

function closeWith(child: ReturnType<typeof fakeChild>, output: string, code = 0): void {
  queueMicrotask(() => {
    child.stdout.end(output);
    child.stderr.end();
    child.emit('close', code, null);
  });
}

function mockSpawn(t: TestContext, implementation: (...args: Parameters<typeof childProcess.spawn>) => childProcess.ChildProcess) {
  const mocked = t.mock.method(childProcess, 'spawn', implementation);
  syncBuiltinESMExports();
  return () => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  };
}

test('Owned process reconciliation reports unavailable PIDs, failed lists and surviving processes', testOptions, async t => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const observed = { pid, parentPid: 1, createdAt: now };
  const restoreSpawn = mockSpawn(t, () => {
    const child = fakeChild();
    closeWith(child, '');
    return child;
  });
  const originalKill = process.kill.bind(process);
  t.mock.method(process, 'kill', (...args: Parameters<typeof process.kill>) => args[0] === -pid ? true : originalKill(...args));
  try {
    Object.defineProperty(process, 'platform', { ...descriptor, value: 'win32' });
    const root = { ...launch, processGroup: true };
    const unavailable = { ...root, pid: undefined };
    assertReason(await processTree.reconcileOwnedProcesses(unavailable), 'pid-unavailable');
    assertReason(await processTree.reconcileOwnedProcesses(root, {
      list: async () => { throw new Error(privateDetail); },
    }), 'listing-failed', 'other');
    let attemptedCleanup = false;
    const repeatFailure = await waitFor(processTree.reconcileOwnedProcesses(root, {
      graceMs: 0,
      list: async () => {
        if (attemptedCleanup) throw listingError('exit-code');
        attemptedCleanup = true;
        return [observed];
      },
    }), 'the follow-up owned process listing', () => ({ attemptedCleanup }));
    assertReason(repeatFailure, 'listing-failed', 'exit-code');
    assert.equal(repeatFailure.remaining.length, 1);
    assertReason(await waitFor(processTree.reconcileOwnedProcesses(root, {
      graceMs: 0, list: async () => [observed],
    }), 'owned Windows process reconciliation', () => ({ platform: process.platform })), 'processes-remaining');
    Object.defineProperty(process, 'platform', { ...descriptor, value: 'linux' });
    assertReason(await processTree.reconcileOwnedProcesses(unavailable), 'pid-unavailable');
    assertReason(await processTree.reconcileOwnedProcesses(root, { graceMs: 0 }), 'process-group-alive');
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
    restoreSpawn();
  }
});

test('Cancellation before close preserves the cleanup reason when an owned child remains', testOptions, async t => {
  const config = loadConfig({});
  const cli = new CliAdapter(config);
  const child = Object.assign(fakeChild(), { pid, stdin: new PassThrough() });
  t.mock.method(cli, 'spawnTask', (..._args: Parameters<CliAdapter['spawnTask']>) =>
    child as unknown as ReturnType<CliAdapter['spawnTask']>);
  const controller = new AbortController();
  let listed = 0;
  const adapter = new AgyExecutionAdapter(cli, config, { write: 'supported' }, {
    async listProcesses() {
      listed += 1;
      if (listed > 1) throw listingError('exit-code');
      return [{ pid: pid - 1, parentPid: pid, start: String(Date.now()) }];
    },
  });
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const restoreSpawn = mockSpawn(t, (_executable, args) => {
    const killer = fakeChild();
    closeWith(killer, '');
    if (Array.isArray(args) && args[1] === String(pid)) closeWith(child, '', 1);
    return killer;
  });
  let cleanup: unknown;
  try {
    Object.defineProperty(process, 'platform', { ...descriptor, value: 'win32' });
    const result = await waitFor(adapter.execute({
      taskId: randomUUID(), workingDirectory: process.cwd(), prompt: 'Write a fixture file', role: 'implementer', mode: 'write',
    }, {
      signal: controller.signal,
      onProcessStarted: () => controller.abort(),
      onEvent(type, data) {
        if (type === 'process.cleanup') cleanup = data;
      },
    }), 'cleanup after cancellation', () => ({ listed }));
    assert.equal(result.status, 'cancelled');
    const event = cleanup as { remaining?: number; initialReason?: unknown; unconfirmedReason?: unknown } | undefined;
    assert.ok(event, 'Expected a process.cleanup event');
    assert.equal(event.remaining, 1);
    assert.deepEqual(event.initialReason, { code: 'listing-failed', cause: 'exit-code' });
    assert.deepEqual(event.unconfirmedReason, event.initialReason);
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
    restoreSpawn();
  }
});

test('Launch identity reconciliation reports why a valid list does not prove exit', testOptions, async () => {
  const win = { platform: 'win32' as const, graceMs: 0, list: async () => [windowsRoot] };
  const linux = { platform: 'linux' as const, graceMs: 0, bootId: () => boot };
  const reconcile = processTree.reconcileLaunchIdentity;
  assertReason(await reconcile({ ...launch, pid: undefined }, win), 'pid-unavailable');
  assertReason(await reconcile({ ...launch, spawnedAt: Infinity }, win), 'spawned-at-invalid');
  assertReason(await reconcile(launch, win), 'start-missing');
  assertReason(await reconcile({ ...launch, start: windowsRoot.start }, win), 'pid-alive');
  assertReason(await reconcile({ ...launch, start: 'unrecognized' }, linux), 'start-unparseable');
  assertReason(await reconcile({ ...launch, start: `${boot}:${linuxRoot.start}` }, {
    ...linux, bootId: () => undefined,
  }), 'boot-id-unavailable');
  assertReason(await reconcile({ ...launch, start: '1' }, {
    ...win, list: async () => [{ ...windowsRoot, start: 'unrecognized' }],
  }), 'start-unparseable');
  assertReason(await reconcile({ ...launch, processGroup: true }, {
    ...linux, list: async () => [], signal: () => undefined,
  }), 'process-group-alive');
  const descendant = { pid: pid - 1, parentPid: pid, start: String(now - 1000) };
  for (const list of [[descendant], [windowsRoot, descendant]]) {
    assertReason(await reconcile({ ...launch, start: '1' }, {
      ...win, list: async () => list,
    }), 'windows-leftovers');
  }
});

for (const cause of ['timeout', 'exit-code', 'invalid-output', 'spawn-error', 'output-limit', 'aborted', 'other'] as const) {
  test(`Process listing failures report only the ${cause} cause`, testOptions, async t => {
    const controller = new AbortController();
    let spawnCount = 0;
    let message: string | undefined;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const restore = mockSpawn(t, () => {
      spawnCount += 1;
      if (cause === 'spawn-error') throw new Error(privateDetail);
      const child = fakeChild();
      if (cause === 'exit-code') closeWith(child, '', 7);
      if (cause === 'output-limit') queueMicrotask(() => child.stdout?.emit('data', Buffer.alloc(16 * 1024 * 1024 + 1)));
      return child;
    });
    try {
      const list = async () => {
        try {
          if (cause === 'invalid-output') {
            await processTree.listWindowsProcessSnapshot(undefined, async () => `observer ${privateDetail}\n`);
          } else if (cause === 'other') {
            throw new Error(privateDetail);
          } else {
            await processTree.listWindowsProcessSnapshot({ signal: controller.signal });
          }
          return [];
        } catch (error) {
          message = (error as Error).message;
          throw error;
        }
      };
      const pending = processTree.reconcileLaunchIdentity(launch, { platform: 'win32', list });
      if (cause === 'timeout') t.mock.timers.tick(15_000);
      if (cause === 'aborted') controller.abort(new Error(privateDetail));
      const result = await waitFor(pending, `the ${cause} cleanup result`, () => ({ spawnCount, message }));
      assertReason(result, 'listing-failed', cause);
      const expected = {
        timeout: 'Process listing timed out after 15s',
        'exit-code': 'Process listing exited with code 7',
        'invalid-output': 'Could not read the Windows process listing',
        'spawn-error': privateDetail,
        'output-limit': 'Process listing stdout exceeded 16 MiB',
        aborted: privateDetail,
        other: privateDetail,
      };
      assert.equal(message, expected[cause], 'The existing listing error message must be preserved');
      if (cause === 'aborted') {
        await assert.rejects(processTree.listWindowsProcessSnapshot({ signal: controller.signal }),
          { cause: 'aborted', message: privateDetail });
        assert.equal(spawnCount, 1, 'The second, already aborted listing must not spawn');
      }
    } finally {
      restore();
    }
  });
}

test('Identity confirmation distinguishes an insufficient window, a failed list and an abort', testOptions, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  let listCalls = 0;
  const options = {
    platform: 'win32' as const,
    deadlineAt: now + 16_000,
    list: async () => { listCalls += 1; throw listingError('invalid-output'); },
  };
  const skipped = await confirmCleanupByIdentity(launch, { ...options, deadlineAt: undefined });
  assert.equal(listCalls, 0);
  assertReason(skipped, 'confirmation-window-insufficient');
  assertReason(await confirmCleanupByIdentity(launch, options), 'listing-failed', 'invalid-output');
  assert.equal(listCalls, 1);

  let signal: AbortSignal | undefined;
  let finishList: ((rows: processTree.ProcessIdentity[]) => void) | undefined;
  const pending = confirmCleanupByIdentity(launch, {
    ...options,
    list: value => {
      signal = value;
      return new Promise(resolve => { finishList = resolve; });
    },
  });
  try {
    t.mock.timers.tick(15_499);
    assert.equal(signal?.aborted, false);
    t.mock.timers.tick(1);
    assert.equal(signal?.aborted, true);
    finishList?.([]);
    const result = await waitFor(pending, 'aborted confirmation', () => ({ aborted: signal?.aborted }));
    assert.equal(result.verified, false, 'A listing returned after abort is never proof of exit');
    assert.deepEqual(result.reason, { code: 'confirmation-aborted', elapsedMs: 15_500 });
  } finally {
    finishList?.([]);
  }
});

async function previewFixture(t: TestContext, scenario: string) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'bg-cleanup-reason-')));
  const workingDirectory = path.join(root, 'repo');
  const stateDirectory = path.join(root, 'state');
  const config = loadConfig({ BRIDGE_STATE_DIRECTORY: stateDirectory, BRIDGE_TEST_EXECUTOR: 'agy' });
  const tasks = new TaskManager(new CliAdapter(config), config);
  t.after(async () => {
    t.mock.timers.reset();
    try { await tasks.shutdown(); }
    finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  });
  const state = new StateStore(stateDirectory);
  const taskId = randomUUID();
  mkdirSync(workingDirectory);
  execFileSync('git', ['init', '--quiet', workingDirectory]);
  writeFileSync(path.join(workingDirectory, 'source.txt'), 'source\n');
  const project = await createProjectCopy(workingDirectory, undefined, undefined, config, [], undefined, {
    stateDirectory, taskId, lineageId: randomUUID(),
  });
  const otherOwner = processTree.currentTaskOwner(randomUUID());
  const spawnedAt = new Date(now).toISOString();
  const start = scenario === 'pid-alive'
    ? process.platform === 'win32' ? windowsRoot.start : `${processTree.readBootId()}:${linuxRoot.start}`
    : undefined;
  const record: TaskRecord = {
    taskId, pid, workingDirectory, copyDirectory: project.copyDirectory, includedFiles: project.includedFiles,
    prompt: 'Write a fixture file', status: 'failed', mode: 'write', createdAt: spawnedAt, completedAt: spawnedAt,
    processCleanup: { verified: false, remaining: 0, spawnedAt, checkedAt: spawnedAt, containment: 'tracked', start },
  };
  state.save({
    ...(scenario === 'foreign-owner' ? otherOwner : tasks['taskOwner']),
    record, project, cursor: 0, events: [], options: { workingDirectory, prompt: record.prompt, mode: 'write', provider: 'agy' },
  });
  upsertProcessCleanupMarkerEntrySync(project, {
    launchId: randomUUID(), taskId, provider: 'agy', pid, spawnedAt, start,
    containment: scenario === 'untracked-entry' ? 'none' : 'tracked',
  });
  return { tasks, state, taskId, otherOwner, markerPath: path.join(project.gitDirectory, PROCESS_CLEANUP_MARKER_NAME) };
}

function mockPreviewListing(t: TestContext, scenario: string) {
  const matched = scenario === 'pid-alive' || scenario === 'start-missing';
  const timeout = processTree.PROCESS_LISTING_TIMEOUT_MS;
  let listed = 0;
  const realNow = Date.now;
  t.mock.method(Date, 'now', () => realNow() + (listed >= 2 ? 3100 : 0));
  if (process.platform === 'win32') {
    if (scenario === 'timeout') t.mock.timers.enable({ apis: ['setTimeout'] });
    const spawn = childProcess.spawn;
    const restore = mockSpawn(t, (...args) => {
      if (path.basename(args[0]).toLowerCase() !== 'powershell.exe') return spawn(...args);
      listed += 1;
      const child = fakeChild();
      if (scenario === 'timeout') {
        queueMicrotask(() => t.mock.timers.tick(timeout));
      } else {
        const row = `${pid} 1 ${(BigInt(now) + 11644473600000n) * 10000n}\n`;
        closeWith(child, scenario === 'invalid-output' ? `observer ${privateDetail}\n` : windowsHeader + (matched ? row : ''));
      }
      return child;
    });
    return { listed: () => listed, restore };
  }

  const readdir = fsPromises.readdir;
  const readFile = fsPromises.readFile;
  const directories = t.mock.method(fsPromises, 'readdir', (async (...args: unknown[]) => {
    if (args[0] !== '/proc') return Reflect.apply(readdir, fsPromises, args);
    listed += 1;
    if (scenario === 'timeout' || scenario === 'invalid-output') throw listingError(scenario);
    return matched ? [String(pid)] : [];
  }) as typeof readdir);
  const files = t.mock.method(fsPromises, 'readFile', (async (...args: unknown[]) => {
    if (args[0] !== `/proc/${pid}/stat`) return Reflect.apply(readFile, fsPromises, args);
    return `${pid} (fixture) S 1 ${'0 '.repeat(17)}${linuxRoot.start}`;
  }) as typeof readFile);
  syncBuiltinESMExports();
  return {
    listed: () => listed,
    restore() {
      files.mock.restore();
      directories.mock.restore();
      syncBuiltinESMExports();
    },
  };
}

for (const [scenario, reason] of [
  ['timeout', 'listing-failed/timeout'],
  ['invalid-output', 'listing-failed/invalid-output'],
  ['start-missing', 'start-missing'],
  ['pid-alive', 'pid-alive'],
  ['untracked-entry', 'untracked-entry'],
  ['foreign-owner', 'foreign-owner'],
  ['snapshot-lock-unavailable', 'snapshot-lock-unavailable'],
  ['owner-changed', 'owner-changed'],
  ['task-not-writable', 'task-not-writable'],
] as const) {
  test(`Preview reports ${reason} for the blocking marker entry`, testOptions, async t => {
    const f = await previewFixture(t, scenario);
    const markerBefore = readFileSync(f.markerPath, 'utf8');
    const eventsBefore = f.tasks.readEvents(f.taskId).events;
    const listing = mockPreviewListing(t, scenario);
    const release = scenario === 'snapshot-lock-unavailable' ? f.state.acquire(`task-${f.taskId}`) : undefined;
    let restoreOwner: (() => void) | undefined;
    try {
      const state = f.tasks['state'];
      const readOwner = state.readTaskOwner.bind(state);
      if (scenario === 'owner-changed' || scenario === 'task-not-writable') {
        let readsAfterListing = 0;
        const owner = t.mock.method(state, 'readTaskOwner', (...args: Parameters<typeof readOwner>) => {
          if (args[0] === f.taskId && listing.listed() > 0) {
            readsAfterListing += 1;
            if (readsAfterListing >= (scenario === 'owner-changed' ? 1 : 2)) return f.otherOwner;
          }
          return readOwner(...args);
        });
        restoreOwner = () => owner.mock.restore();
      }
      await assert.rejects(waitFor(f.tasks.preview(f.taskId), 'the preview refusal', () => ({
        taskId: f.taskId, reason, listed: listing.listed(),
      })), (error: Error & { code?: string }) => {
        assert.equal(error.code, 'PROCESS_CLEANUP_UNVERIFIED');
        assert.ok(error.message.includes(` [cleanup: ${f.taskId}=${reason}]`), `Expected the marker entry reason, got ${error.message}`);
        assert.doesNotMatch(error.message, /\/private\/listing|987654321|Raw error/);
        return true;
      });
    } finally {
      restoreOwner?.();
      release?.();
      listing.restore();
    }
    assert.equal(readFileSync(f.markerPath, 'utf8'), markerBefore, 'Preview must not write diagnostics to the marker');
    assert.deepEqual(f.tasks.readEvents(f.taskId).events, eventsBefore, 'Preview must not add task events');
  });
}

test('Cleanup logs copy only allowlisted fields and valid reason values', testOptions, t => {
  const stderr = t.mock.method(process.stderr, 'write');
  const taskId = 'fixture-task';
  const fields = { verified: false, remaining: 0, confirmedLater: false, cleanupMs: 17, afterDeadlineMs: 3 };
  const extras = { copyDirectory: '/private/listing', method: 'process-identity', message: privateDetail, pid: 987654321 };
  const unconfirmedReason = { code: 'listing-failed', cause: 'timeout', elapsedMs: 15_000 };
  const initialReason = { code: 'process-group-alive' };
  logTaskEvent(taskId, 'process.cleanup', {
    ...fields, ...extras,
    reason: privateDetail,
    unconfirmedReason: { ...unconfirmedReason, ...extras },
    initialReason: { ...initialReason, cause: privateDetail, elapsedMs: 1.25 },
  });
  const [call] = stderr.mock.calls;
  assert.equal(stderr.mock.callCount(), 1, 'A cleanup event must produce exactly one log line');
  const line = String(call?.arguments[0]);
  assert.match(line, /^[^\n]+\n$/);
  const { timestamp, ...entry } = JSON.parse(line);
  assert.ok(Number.isFinite(Date.parse(timestamp)));
  assert.deepEqual(entry, { taskId, type: 'process.cleanup', ...fields, unconfirmedReason, initialReason });
  assert.doesNotMatch(line, /\/private\/listing|987654321|Raw error/);

  logTaskEvent(taskId, 'process.cleanup', {
    verified: true, reason: 'boot-id-changed', recordedBootId: boot, initialReason: { code: privateDetail },
  });
  const { timestamp: rebootTimestamp, ...reboot } = JSON.parse(String(stderr.mock.calls[1]?.arguments[0]));
  assert.ok(Number.isFinite(Date.parse(rebootTimestamp)));
  assert.deepEqual(reboot, { taskId, type: 'process.cleanup', verified: true, reason: 'boot-id-changed' });
});
