import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { confirmCleanupByIdentity } from '../src/agy-execution-adapter.js';
import {
  listWindowsProcesses, ProcessListingError, reconcileLaunchIdentity, reconcileOwnedProcesses, reconcileTrackedProcesses,
  type ProcessCleanup, type ProcessIdentity,
} from '../src/process-tree.js';
import { confirmProcessContainerExit, recoverProcessContainer } from '../src/windows-processcontainer.js';

const realSetTimeout = setTimeout;
const realClearTimeout = clearTimeout;
const launch = { pid: 1_900_000_000, spawnedAt: 100_000, processGroup: false };
const observed = { pid: launch.pid, parentPid: 1, createdAt: launch.spawnedAt };
const root = { pid: observed.pid, parentPid: observed.parentPid, start: String(observed.createdAt) };
const child = { pid: root.pid + 1, parentPid: root.pid, start: root.start };
const windows = { platform: 'win32' as const };
const linux = { platform: 'linux' as const };
const mac = { platform: 'darwin' as const };

function useClock(t: TestContext) {
  const start = launch.spawnedAt;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  return {
    elapsed: () => Date.now() - start,
    async advance(...intervals: number[]) {
      for (const ms of intervals) {
        t.mock.timers.tick(ms);
        await new Promise<void>(resolve => setImmediate(resolve));
      }
    },
  };
}

function later<T>(ms: number, value: T): Promise<T> {
  return new Promise(resolve => setTimeout(resolve, ms, value));
}

async function within<T>(pending: Promise<T>, ceilingMs: number, elapsed: () => number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const result = await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = realSetTimeout(() => reject(new Error(`Cleanup did not resolve within its ${ceilingMs}ms simulated ceiling`)), 1000);
    })]);
    assert.ok(elapsed() <= ceilingMs);
    return result;
  } finally {
    realClearTimeout(timer);
  }
}

function hangingKill() {
  const attempts: Array<{ pid: number; signal?: AbortSignal }> = [];
  return {
    attempts,
    kill(pid: number, signal?: AbortSignal): Promise<void> {
      attempts.push({ pid, signal });
      return new Promise(() => {});
    },
  };
}

function mockSpawn(t: TestContext, child: childProcess.ChildProcess) {
  const spawn = t.mock.method(childProcess, 'spawn', (..._args: Parameters<typeof childProcess.spawn>) => child);
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });
  return spawn;
}

test('A timed-out PowerShell listing does not wait for close or confirm cleanup', async t => {
  const clock = useClock(t);
  const listing = Object.assign(new childProcess.ChildProcess(), { stdout: new PassThrough(), stderr: new PassThrough() });
  const stop = t.mock.method(listing, 'kill', () => true);
  mockSpawn(t, listing);
  const pending = reconcileOwnedProcesses(launch, { ...windows, list: listWindowsProcesses });
  await clock.advance(15_000);
  const cleanup = await within(pending, 15_000, clock.elapsed);
  assert.equal(stop.mock.callCount(), 1);
  assert.equal(cleanup.verified, false);
  assert.deepEqual(cleanup.reason, { code: 'listing-failed', cause: 'timeout' });
});

for (const kind of ['owned', 'tracked'] as const) {
  test(`The default ${kind} taskkill process is terminated even if it never closes`, async t => {
    const clock = useClock(t);
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const killer = new childProcess.ChildProcess();
    const stop = t.mock.method(killer, 'kill', () => true);
    t.mock.method(killer, 'unref', () => {});
    const spawn = mockSpawn(t, killer);
    Object.defineProperty(process, 'platform', { ...descriptor, value: 'win32' });
    try {
      let listings = 0;
      const list = async <T>(target: T): Promise<T[]> => ++listings === 1 ? [target] : [];
      const pending = kind === 'owned'
        ? reconcileOwnedProcesses(launch, { graceMs: 0, list: () => list(observed) })
        : reconcileTrackedProcesses(root, [], { graceMs: 0, list: () => list(root) });
      await clock.advance(0, 14_999);
      assert.equal(spawn.mock.callCount(), 1);
      assert.match(String(spawn.mock.calls[0]?.arguments[0]), /taskkill\.exe$/i);
      assert.equal(listings, 1);
      assert.equal(stop.mock.callCount(), 0);
      await clock.advance(1);
      const cleanup = await within(pending, 15_000, clock.elapsed);
      assert.equal(stop.mock.callCount(), 1);
      assert.equal(listings, 2);
      assert.equal(cleanup.verified, true);
    } finally {
      Object.defineProperty(process, 'platform', descriptor);
    }
  });
}

for (const kind of ['owned', 'tracked', 'launch identity'] as const) {
  test(`A hung ${kind} taskkill is aborted and cannot decide cleanup`, async t => {
    const clock = useClock(t);
    const { attempts, kill } = hangingKill();
    let listings = 0;
    let pending: Promise<ProcessCleanup>;
    if (kind === 'owned') {
      pending = reconcileOwnedProcesses(launch, { ...windows, graceMs: 0, kill, list: async () =>
        ++listings === 1 ? [observed, { pid: child.pid, parentPid: root.pid, createdAt: observed.createdAt }] : [],
      });
    } else if (kind === 'tracked') {
      pending = reconcileTrackedProcesses(root, [], { ...windows, graceMs: 0, killWindows: kill, verifyIdentity: () => true,
        list: async () => { listings++; return [root, child]; },
      });
    } else {
      pending = reconcileLaunchIdentity({ ...launch, start: root.start }, {
        ...windows, graceMs: 0, killWindows: kill, currentStart: () => root.start,
        async list() {
          if (++listings === 1) return [root, child];
          throw new ProcessListingError('timeout', 'fixture timeout');
        },
      });
    }
    await clock.advance(0, 14_999);
    assert.equal(listings, 1);
    assert.equal(attempts.length, 1);
    const abortedBeforeDeadline = attempts[0]?.signal?.aborted;
    await clock.advance(1);
    const cleanup = await within(pending, 15_000, clock.elapsed);
    assert.equal(abortedBeforeDeadline, false);
    assert.equal(listings, 2);
    assert.deepEqual(attempts.map(attempt => attempt.pid), [root.pid]);
    assert.equal(attempts[0]?.signal?.aborted, true);
    assert.equal(cleanup.verified, kind === 'owned');
    assert.equal(cleanup.remaining.length, kind === 'owned' ? 0 : 2);
    assert.deepEqual(cleanup.reason, kind === 'launch identity' ? { code: 'listing-failed', cause: 'timeout' } : undefined);
  });
}

for (const kind of ['tracked', 'launch identity'] as const) {
  test(`The ${kind} grace loop shares the initial taskkill deadline`, async t => {
    const clock = useClock(t);
    const hung = hangingKill();
    let listed = 0;
    const list = async () => {
      listed++;
      if (listed === 1) return [root];
      if (listed === 2) return [root, child];
      return [];
    };
    const killWindows = (pid: number, signal?: AbortSignal) =>
      pid === root.pid ? later(11_000, undefined) : hung.kill(pid, signal);
    const pending = kind === 'tracked'
      ? reconcileTrackedProcesses(root, [], { ...windows, list, killWindows, verifyIdentity: () => true })
      : reconcileLaunchIdentity({ ...launch, start: root.start }, { ...windows, list, killWindows, currentStart: () => root.start });
    await clock.advance(0, 11_000, 100, 3899);
    assert.deepEqual(hung.attempts.map(attempt => attempt.pid), [child.pid]);
    assert.equal(hung.attempts[0]?.signal?.aborted, false);
    assert.equal(listed, 2);
    await clock.advance(1);
    assert.equal((await within(pending, 15_000, clock.elapsed)).verified, true);
    assert.equal(hung.attempts[0]?.signal?.aborted, true);
    assert.equal(listed, 3, 'a timeout during grace still needs a later valid listing');
  });
}

test('agy Windows cleanup can confirm in one slow valid listing', async t => {
  const clock = useClock(t);
  const pending = reconcileOwnedProcesses(launch, { ...windows, list: () => later(15_000, []) });
  await clock.advance(15_000);
  assert.equal((await within(pending, 15_000, clock.elapsed)).verified, true);
});

test('agy Windows cleanup with surviving targets returns within 48 seconds', async t => {
  const clock = useClock(t);
  const { attempts, kill } = hangingKill();
  let listings = 0;
  const pending = reconcileOwnedProcesses(launch, { ...windows, kill, list: () =>
    later(++listings === 2 ? 2499 : 15_000, [observed]),
  });
  await clock.advance(15_000, 15_000, 250, 2499, 250);
  assert.equal(clock.elapsed(), 32_999);
  assert.equal(listings, 3);
  assert.equal(attempts[0]?.signal?.aborted, true);
  await clock.advance(15_000);
  const outcome = await within(pending, 48_000, clock.elapsed);
  assert.deepEqual(outcome.reason, { code: 'processes-remaining' });
  assert.deepEqual(outcome.remaining, [observed]);
});

test('agy Windows cleanup uses only one more listing after the initial listing fails', async t => {
  const clock = useClock(t);
  let confirmations = 0;
  const pending = reconcileOwnedProcesses(launch, { ...windows, async list() {
    await later(15_000, undefined);
    throw new ProcessListingError('timeout', 'fixture timeout');
  } }).then(initial => {
    assert.deepEqual(initial.reason, { code: 'listing-failed', cause: 'timeout' });
    assert.deepEqual(initial.remaining, []);
    return confirmCleanupByIdentity(launch, { ...windows, minimumWindowMs: 16_000, list: () => {
      confirmations++;
      return later(15_000, [root]);
    } });
  });
  await clock.advance(15_000, 15_000);
  assert.deepEqual((await within(pending, 30_000, clock.elapsed)).reason, { code: 'start-missing' });
  assert.equal(confirmations, 1);
});

for (const { platform } of [windows, mac, linux]) {
  test(`OpenCode tracked cleanup with bounded listings stays within its ${platform} ceiling`, async t => {
    const clock = useClock(t);
    const hung = hangingKill();
    const identity = platform === 'darwin' ? { ...root, start: 'Mon Jan  1 00:00:00 2024' } : root;
    let listings = 0;
    const pending = reconcileTrackedProcesses(identity, [], {
      platform, ...(platform === 'win32' ? { killWindows: hung.kill } : { kill: () => {} }),
      verifyIdentity: () => true,
      list: () => later(++listings === 2 ? 2799 : 15_000, [identity]),
    });
    await clock.advance(15_000);
    if (platform === 'win32') {
      await clock.advance(15_000);
      assert.equal(hung.attempts[0]?.signal?.aborted, true);
    }
    await clock.advance(100, 2799, 100, 15_000);
    const outcome = await within(pending, platform === 'win32' ? 48_000 : 33_000, clock.elapsed);
    assert.equal(listings, 3);
    assert.equal(outcome.verified, false);
    assert.equal(outcome.remaining[0]?.pid, root.pid);
  });
}

for (const { platform } of [mac, linux]) {
  test(`agy POSIX group probing on ${platform} ends at 3 seconds before identity confirmation`, async t => {
    const clock = useClock(t);
    const group = { ...launch, processGroup: true };
    const killProcess = process.kill.bind(process);
    const kill = t.mock.method(process, 'kill', (...args: Parameters<typeof process.kill>) =>
      args[0] === -launch.pid ? true : killProcess(...args));
    const pending = reconcileOwnedProcesses(group, { platform }).then(initial => {
      assert.deepEqual(initial.reason, { code: 'process-group-alive' });
      assert.equal(clock.elapsed(), 3000);
      return confirmCleanupByIdentity(group, {
        platform, minimumWindowMs: 16_000, list: () =>
          platform === 'linux' ? new Promise<ProcessIdentity[]>(() => {}) : later(15_000, [root]),
      });
    });
    await clock.advance(...Array<number>(30).fill(100), platform === 'linux' ? 15_500 : 15_000);
    const outcome = await within(pending, platform === 'linux' ? 18_500 : 18_000, clock.elapsed);
    assert.ok(kill.mock.calls.some(call => call.arguments[1] === 'SIGKILL'));
    assert.equal(outcome.verified, false);
    assert.equal(outcome.reason?.code, platform === 'linux' ? 'confirmation-aborted' : 'start-missing');
  });
}

for (const { platform } of [windows, mac]) {
  test(`Task manager identity cleanup on ${platform} without a recorded start uses one listing`, async t => {
    const clock = useClock(t);
    const pending = reconcileLaunchIdentity(launch, { platform, list: () => later(15_000, [root]) });
    await clock.advance(15_000);
    assert.deepEqual((await within(pending, 15_000, clock.elapsed)).reason, { code: 'start-missing' });
  });
}

test('Windows identity cleanup observes leftovers when the launch root is absent', async t => {
  const clock = useClock(t);
  const pending = reconcileLaunchIdentity(launch, { ...windows, list: () => later(15_000, [child]) });
  await clock.advance(15_000);
  const outcome = await within(pending, 15_000, clock.elapsed);
  assert.deepEqual(outcome.reason, { code: 'windows-leftovers' });
  assert.equal(outcome.remaining[0]?.pid, child.pid);
});

test('Linux identity grace does not bound an ungated /proc listing', async t => {
  const clock = useClock(t);
  const boot = '11111111-1111-4111-8111-111111111111';
  let listings = 0;
  const pending = reconcileLaunchIdentity({ ...launch, start: `${boot}:${root.start}` }, {
    ...linux, bootId: () => boot, currentStart: () => root.start, signal: () => {},
    list: () => later(++listings === 1 ? 15_000 : 20_000, [root]),
  });
  await clock.advance(15_000, 100, 20_000);
  assert.deepEqual((await within(pending, 35_100, clock.elapsed)).reason, { code: 'pid-alive' });
  assert.ok(clock.elapsed() > 33_000);
});

for (const kind of ['missing start', 'matching start', 'live abort'] as const) {
  test(`ProcessContainer exit confirmation: ${kind}`, async t => {
    const clock = useClock(t);
    const controller = new AbortController();
    if (kind === 'live abort') setTimeout(() => controller.abort(), 10_000);
    const self = { pid: process.pid, parentPid: 1, start: '1' };
    let listings = 0;
    const pending = confirmProcessContainerExit(
      kind === 'missing start' ? launch : { ...launch, start: root.start }, controller.signal, undefined,
      signal => new Promise((resolve, reject) => {
        listings++;
        const first = listings === 1;
        const abort = () => {
          clearTimeout(timer);
          reject(signal?.reason);
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', abort);
          resolve(first && kind !== 'missing start' ? [self, root] : [self]);
        }, kind === 'live abort' && first ? 9000 : 15_000);
        signal?.addEventListener('abort', abort, { once: true });
      }),
    );
    const ceiling = kind === 'missing start' ? 15_000 : kind === 'matching start' ? 30_000 : 10_000;
    if (kind === 'live abort') await clock.advance(9000, 1000);
    else if (kind === 'matching start') await clock.advance(15_000, 15_000);
    else await clock.advance(15_000);
    assert.equal(await within(pending, ceiling, clock.elapsed), kind !== 'live abort');
    assert.equal(listings, kind === 'missing start' ? 1 : 2);
  });
}

test('ProcessContainer recovery without a PID needs one inspection to check for a controller', async t => {
  const clock = useClock(t);
  const directory = { directory: 'fixture', dev: '1', ino: '1', birthtimeNs: '1' };
  let inspections = 0;
  const pending = recoverProcessContainer({ ...launch, pid: undefined }, 'fixture', { scratch: directory, log: directory }, undefined, () => {
    inspections++;
    return later(15_000, false);
  });
  await clock.advance(15_000);
  assert.equal(await within(pending, 15_000, clock.elapsed), false);
  assert.equal(inspections, 1);
});
