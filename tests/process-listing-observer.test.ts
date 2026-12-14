import assert from 'node:assert/strict';
import { test } from 'node:test';
import { listWindowsProcessSnapshot, type ProcessIdentity } from '../src/process-tree.js';
import { withoutListingObserver } from '../src/windows-process-listing.js';
import { confirmProcessContainerExit, listProcessContainerSnapshot } from '../src/windows-processcontainer.js';

const spawnedAt = Date.UTC(2025, 0, 1);
const observer = { pid: process.pid + 10, createdAt: spawnedAt + 200 };
const self = { pid: process.pid, parentPid: 1, createdAt: spawnedAt - 5000 };
const observerRow = { ...observer, parentPid: self.pid };
const helper = { pid: observer.pid + 1, parentPid: observer.pid, createdAt: observer.createdAt + 1 };
const survivor = { pid: observer.pid + 2, parentPid: observer.pid, createdAt: spawnedAt + 100 };
const unknown = { pid: observer.pid + 3, parentPid: observer.pid, createdAt: undefined };
const equal = { pid: observer.pid + 4, parentPid: observer.pid, createdAt: observer.createdAt };
const reused = { pid: observer.pid + 5, parentPid: self.pid, createdAt: observer.createdAt + 500 };

type Row = { pid: number; parentPid: number; createdAt: number | undefined };

function fileTime(ms: number, ticks = 0n): bigint {
  return (BigInt(ms) + 11644473600000n) * 10000n + ticks;
}

function row({ pid, parentPid, createdAt }: Row, ticks = 0n): string {
  return `${pid} ${parentPid} ${createdAt === undefined ? '?' : fileTime(createdAt, ticks)}`;
}

function identity({ pid, parentPid, createdAt }: Row): ProcessIdentity {
  return { pid, parentPid, start: String(createdAt ?? Number.NaN) };
}

function confirm(pid: number, processes: ProcessIdentity[]): Promise<boolean> {
  return confirmProcessContainerExit({ pid, spawnedAt, processGroup: false }, undefined, undefined, async () => processes);
}

test('observer filter keeps uncertain parentage and third-party PID reuse', async () => {
  const filtered = withoutListingObserver([self, observerRow, helper, survivor, unknown, equal, reused], observer);
  assert.deepEqual(filtered, [self, survivor, unknown, equal, reused]);
  assert.deepEqual(withoutListingObserver([observerRow, helper, unknown], { pid: observer.pid }), [helper, unknown]);
  assert.deepEqual(withoutListingObserver([observerRow, helper, unknown]), [observerRow, helper, unknown]);
  assert.equal(await confirm(observer.pid, filtered.map(identity)), false);
  assert.equal(await confirm(reused.pid, filtered.map(identity)), false);
});

const listings = [
  { name: 'ProcessContainer', read: (output: string) => listProcessContainerSnapshot(undefined, async () => output), keepsUnknown: true },
  { name: 'Generic Windows listing', read: async (output: string) => {
    const snapshot = await listWindowsProcessSnapshot(undefined, async () => output);
    return { observer: snapshot.observer, processes: snapshot.processes.map(identity) };
  }, keepsUnknown: false },
];

const header = `observer ${observer.pid} ${fileTime(observer.createdAt, 1000n)}`;
const processRows = [row(self), row(observerRow, 1000n), row(helper)];

for (const { name, read, keepsUnknown } of listings) {
  const snapshot = (rows: string[], report = header) =>
    read([report, ...processRows, ...rows].join('\r\n'));

  test(`${name} excludes the observer and its newer helper`, async () => {
    const listed = await snapshot([]);
    assert.deepEqual(listed.observer, observer);
    assert.deepEqual(listed.processes, [identity(self)]);
    assert.equal(await confirm(observer.pid, listed.processes), true);
    assert.equal(await confirm(helper.pid, listed.processes), true);
  });

  test(`${name} keeps a survivor whose parent PID was reused by the observer`, async () => {
    const { processes } = await snapshot([row(survivor)]);
    assert.deepEqual(processes, [identity(self), identity(survivor)]);
    assert.equal(await confirm(observer.pid, processes), false);
  });

  test(`${name} keeps children with equal or indistinguishable creation times`, async () => {
    // A later FILETIME in the same millisecond ties after truncation.
    const later = { ...equal, pid: equal.pid + 10 };
    const { processes } = await snapshot([row(equal, 1000n), row(later, 9000n)]);
    assert.deepEqual(processes, [identity(self), identity(equal), identity(later)]);
  });

  test(`${name} handles unknown creation times`, async () => {
    // The generic script omits undated rows and its parser also discards them.
    // The shared filter keeps the undated row when given one.
    const { processes } = await snapshot([row(unknown)]);
    assert.deepEqual(processes, [identity(self), ...(keepsUnknown ? [identity(unknown)] : [])]);
    const undated = await snapshot([], `observer ${observer.pid} ?`);
    assert.deepEqual(undated.observer, { pid: observer.pid, createdAt: undefined });
    assert.deepEqual(undated.processes, [identity(self), identity(helper)]);
  });

  test(`${name} keeps a third party that reused the workload PID`, async () => {
    const { processes } = await snapshot([row(reused)]);
    assert.deepEqual(processes, [identity(self), identity(reused)]);
    assert.equal(await confirm(reused.pid, processes), false);
  });

  test(`${name} keeps all processes when observer metadata is absent`, async () => {
    const listed = await read(processRows.join('\r\n'));
    assert.equal(listed.observer, undefined);
    assert.deepEqual(listed.processes, [identity(self), identity(observerRow), identity(helper)]);
  });

  test(`${name} rejects malformed, duplicate or misplaced observer metadata`, async () => {
    for (const report of [
      `observer ${observer.pid} invalid`,
      `observer 0 ${fileTime(observer.createdAt)}`,
      `observer ${observer.pid} 9999999999999999999`,
      `${header}\r\nobserver ${observer.pid} invalid`,
    ]) {
      await assert.rejects(snapshot([], report), /Could not read the Windows process listing/);
    }
    await assert.rejects(snapshot([header]), /Could not read the Windows process listing/);
    await assert.rejects(read([...processRows, header].join('\r\n')), /Could not read the Windows process listing/);
  });
}

test('ProcessContainer still rejects malformed process rows with a valid observer', async () => {
  await assert.rejects(
    listProcessContainerSnapshot(undefined, async () => `${header}\r\n${row(self)}\r\n10 1 invalid`),
    /Could not read the Windows process listing/,
  );
});

test('ProcessContainer requires process rows even when observer metadata is optional', async () => {
  for (const output of ['', header]) {
    await assert.rejects(listProcessContainerSnapshot(undefined, async () => output), /Could not read the Windows process listing/);
  }
});
