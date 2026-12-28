import assert from 'node:assert/strict';
import childProcesses from 'node:child_process';
import fs from 'node:fs';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { CliAdapter } from '../src/cli-adapter.js';
import { loadConfig } from '../src/config.js';
import { detectBubblewrap, executeLinuxTest } from '../src/linux-executor.js';
import { MIGRATION_MARKER } from '../src/state-migration.js';
import { StateStore } from '../src/state-store.js';
import { cycleMaintenanceLock, onInventoryOpen, retainedSnapshot } from './bwrap-inventory-fixture.js';
import { directMountEntry, directMountLayout, mockBwrapMounts } from './bwrap-mount-fixture.js';
import { TaskManager } from '../src/task-manager.js';

const linux = { skip: process.platform !== 'linux' };
const absent = { available: false, code: 'LINUX_BWRAP_MISSING' };
const taskId = 'aaaaaaaa-0000-4000-8000-aaaaaaaaaaaa';

async function fixture(t: TestContext) {
  mockBwrapMounts(t);
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bwrap-proof-')));
  const state = path.join(root, 'state');
  await mkdir(state);
  t.after(() => rm(root, { recursive: true, force: true }));
  const manager = (backend?: string) => {
    const config = loadConfig({ BRIDGE_STATE_DIRECTORY: state, BRIDGE_TEST_EXECUTOR: backend });
    return new TaskManager(new CliAdapter(config), config, undefined, { linuxBwrapDetection: absent });
  };
  return { root, state, manager };
}

test('partial evidence of a snapshot owned in memory cannot authorize a probe or fallback', linux, async t => {
  const { root, state, manager } = await fixture(t);
  const tasks = manager();
  const known = path.join(root, 'known-copy');
  const baseline = path.join(root, 'known-baseline');
  const snapshot = path.join(state, taskId + '.json');
  // Deliberately invalid only outside the path projection, which is initially complete.
  await writeFile(snapshot, JSON.stringify({ record: { copyDirectory: known }, project: { copyDirectory: known, gitDirectory: baseline } }));
  assert.equal(tasks.testExecutorStatus().selected, 'agy');
  (tasks as unknown as { tasks: Map<string, unknown> }).tasks.set(taskId, { owned: true, record: { status: 'running' } });
  await writeFile(snapshot, JSON.stringify({ record: { copyDirectory: known }, project: { copyDirectory: known, gitDirectory: 'relative' } }));
  assert.equal(tasks.testExecutorStatus().linuxBwrap?.code, 'LINUX_BWRAP_EXCLUSIONS_UNVERIFIED');
  assert.equal(tasks.testExecutorStatus().selected, 'linux-bwrap');
  await rm(snapshot);
  assert.ok(tasks['linuxBwrapExclusions']()?.includes(baseline), 'a known deny-only path remains in memory');
});

test('an invalid migration marker is not absence and does not erase a verified origin', linux, async t => {
  const { root, state, manager } = await fixture(t);
  const tasks = manager();
  const origin = path.join(root, 'migration-origin');
  await mkdir(origin);
  const marker = path.join(state, MIGRATION_MARKER);
  assert.equal(tasks.testExecutorStatus().selected, 'agy');
  await writeFile(marker, JSON.stringify({ version: 1, source: origin, completedAt: new Date().toISOString(),
    files: 0, bytes: 0, sha256: '0'.repeat(64), skipped: [], skippedTotal: 0 }));
  assert.ok(tasks['linuxBwrapExclusions']()?.includes(origin));
  await writeFile(marker, '{');
  assert.equal(tasks.testExecutorStatus().linuxBwrap?.code, 'LINUX_BWRAP_EXCLUSIONS_UNVERIFIED');
  await rm(marker);
  assert.ok(tasks['linuxBwrapExclusions']()?.includes(origin));
});

test('simulated bind origin and ambiguous mount views are refused before executing a probe', linux, async t => {
  const { root } = await fixture(t);
  const denied = path.join(root, 'excluded');
  const visible = path.join(root, 'visible');
  await mkdir(denied);
  await mkdir(visible);
  const file = path.join(visible, 'bwrap');
  await writeFile(file, '', { mode: 0o700 });
  await writeFile(path.join(denied, 'bwrap'), '', { mode: 0o700 });
  const { device: id } = directMountEntry(file);
  const base = `1 99 ${id} / / rw - ext4 none rw\n`;
  let layout = base + `2 1 ${id} ${denied} ${visible} rw - ext4 none rw\n`;
  let calls = 0;
  const options = { untrustedDirectories: [denied], env: { PATH: visible }, readMountInfo: () => layout,
    inspectMountEntry: (name: string) => layout !== base && (name === visible || name === file)
      ? directMountEntry(path.join(denied, path.relative(visible, name)), layout.includes('alternate') ? '3' : '2')
      : directMountEntry(name),
    runner: () => { calls++; return { status: 0, signal: null }; } };
  assert.equal(detectBubblewrap(options).code, 'LINUX_BWRAP_UNTRUSTED');
  layout += `3 1 ${id} /alternate ${visible} rw - ext4 none rw\n`;
  assert.equal(detectBubblewrap(options).code, 'LINUX_BWRAP_IDENTITY_UNVERIFIED');
  assert.equal(calls, 0);
  layout = base;
  assert.equal(detectBubblewrap(options).available, true);
  assert.equal(calls, 3);
});

test('a compound basic probe failure is never inferred to be namespace denial', () => {
  for (const detail of ['bwrap: failed to mount /proc: Permission denied', 'true: command failed', 'bwrap: Permission denied']) {
    const options = { platform: 'linux' as const, bwrapPath: '/usr/bin/bwrap',
      runner: (_file: string, args: readonly string[]) => args[0] === '--version' ?
        { status: 0, signal: null } : { status: 1, signal: null, stderr: detail } };
    assert.equal(detectBubblewrap(options).code, 'LINUX_BWRAP_PROBE_FAILED');
  }
});

test('indeterminate isolated probe is distinct from network refusal and leaves shared capability intact', () => {
  const options = { platform: 'linux' as const, bwrapPath: '/usr/bin/bwrap',
    runner: (_file: string, args: readonly string[]) => args[0] === '--version' || args.includes('--share-net')
      ? { status: 0, signal: null } : { status: null, signal: 'SIGTERM' as const } };
  assert.equal(detectBubblewrap(options).code, 'LINUX_BWRAP_PROBE_FAILED');
  assert.equal(detectBubblewrap({ ...options, requireNetworkIsolation: false }).available, true);
});

test('a new exclusion found after async setup stops launch even with an unchanged executable', linux, async t => {
  const { root, state } = await fixture(t);
  const copy = await realpath(await mkdtemp(path.join(os.tmpdir(), 'black-gravity-copy-')));
  t.after(() => rm(copy, { recursive: true, force: true }));
  const bin = path.join(root, 'inert-bin');
  await mkdir(bin);
  const executable = path.join(bin, 'bwrap');
  await writeFile(executable, '', { mode: 0o700 });
  const launch = t.mock.method(childProcesses, 'spawn', () => { throw new Error('fixture stopped spawn'); });
  syncBuiltinESMExports();
  t.after(() => { launch.mock.restore(); syncBuiltinESMExports(); });
  let reads = 0;
  const options = { stateDirectory: state, timeoutSeconds: 1, detection: { available: true, path: executable },
    collectBwrapExclusions: () => ++reads === 1 ? [] : [bin] };
  await assert.rejects(executeLinuxTest({ executable: '/usr/bin/true', args: [] }, copy, options), { code: 'LINUX_BWRAP_UNTRUSTED' });
  assert.equal(launch.mock.callCount(), 0);
  assert.ok(reads >= 2);
});

test('an automatic fallback cannot cross a preview await with an incomplete inventory', linux, async t => {
  const { state, manager } = await fixture(t);
  const automatic = manager();
  const explicit = manager('agy');
  const sha256 = '0'.repeat(64);
  for (const tasks of [automatic, explicit]) {
    // Stub the task lifecycle boundaries; neither path launches a provider.
    const testTask = { taskId, sessionId: 'fixture', mode: 'write', workingDirectory: state } as ReturnType<TaskManager['status']>;
    t.mock.method(tasks, 'status', () => testTask);
    const records = (tasks as unknown as { tasks: Map<string, unknown> }).tasks;
    records.set(taskId, { record: testTask });
    t.mock.method(tasks as unknown as { assertProcessesReconciled: () => Promise<void> }, 'assertProcessesReconciled', async () => {});
    t.mock.method(tasks, 'preview', async () => {
      await writeFile(path.join(state, taskId + '.json'), '{');
      return { sha256 } as Awaited<ReturnType<TaskManager['preview']>>;
    });
    const fallback = t.mock.method(tasks, 'run', async () => testTask);
    const request = tasks.startTests(taskId, sha256, { executable: '/usr/bin/true', args: [] });
    if (tasks === automatic) {
      await assert.rejects(request, { code: 'LINUX_BWRAP_EXCLUSIONS_UNVERIFIED' });
      assert.equal(fallback.mock.callCount(), 0);
    } else {
      await request;
      assert.equal(fallback.mock.callCount(), 1);
    }
  }
});


test('trust evidence changed during the version probe stops the next probe', linux, async t => {
  const { root } = await fixture(t);
  const excluded = path.join(root, 'excluded');
  const bin = path.join(root, 'bin');
  await mkdir(excluded);
  await mkdir(bin);
  const file = path.join(bin, 'bwrap');
  await writeFile(file, '', { mode: 0o700 });
  await writeFile(path.join(excluded, 'bwrap'), '', { mode: 0o700 });
  const { device } = directMountEntry(file);
  const base = `1 99 ${device} / / rw - ext4 none rw\n`;
  let layout = base;
  const calls: string[] = [];
  const options = { env: { PATH: bin }, untrustedDirectories: [excluded], readMountInfo: () => layout,
    inspectMountEntry: (name: string) => layout !== base && (name === bin || name === file)
      ? directMountEntry(path.join(excluded, path.relative(bin, name)), '2') : directMountEntry(name),
    runner: (_file: string, args: readonly string[]) => {
      calls.push(args[0]!);
      layout = base + `2 1 ${device} ${excluded} ${bin} rw - ext4 none rw\n`;
      return { status: 0, signal: null };
    } };
  assert.equal(detectBubblewrap(options).code, 'LINUX_BWRAP_UNTRUSTED');
  assert.deepEqual(calls, ['--version']);
});

test('explicit agy selection is preserved even when Linux discovery is not eligible', linux, async t => {
  const { state, manager } = await fixture(t);
  const explicit = manager('agy');
  await writeFile(path.join(state, taskId + '.json'), '{');
  assert.equal(explicit.testExecutorStatus().selected, 'agy');
  assert.equal(explicit.testExecutorStatus().explicit, true);
});

const otherTaskId = 'bbbbbbbb-0000-4000-8000-bbbbbbbbbbbb';
const inventoryRefused = 'LINUX_BWRAP_EXCLUSIONS_UNVERIFIED';

async function inventoryFixture(t: TestContext) {
  const { root, state, manager } = await fixture(t);
  const tasks = manager();
  const store = new StateStore(state);
  const snapshot = path.join(state, taskId + '.json');
  const otherSnapshot = path.join(state, otherTaskId + '.json');
  const copy = path.join(root, 'retained-copy');
  const otherCopy = path.join(root, 'other-copy');
  await Promise.all([mkdir(copy), mkdir(otherCopy)]);
  store.save(retainedSnapshot(taskId, root, copy));
  fs.utimesSync(state, 1, 1);
  return { root, state, tasks, store, snapshot, otherSnapshot, copy, otherCopy };
}

function countInventoryListings(t: TestContext, state: string, onListing?: (listing: number) => void) {
  let listings = 0;
  const { readdirSync } = fs;
  const mock = t.mock.method(fs, 'readdirSync', ((...args: Parameters<typeof readdirSync>) => {
    if (args[0] === state) {
      listings++;
      onListing?.(listings);
    }
    return Reflect.apply(readdirSync, fs, args);
  }) as typeof readdirSync);
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  return () => listings;
}

function changeInventoryOnce(t: TestContext, state: string, afterChange?: () => void) {
  return countInventoryListings(t, state, listing => {
    if (listing !== 1) return;
    fs.utimesSync(state, 1, 2);
    afterChange?.();
  });
}

function afterFirstRootStat(t: TestContext, root: string, action: () => void) {
  const { statSync } = fs;
  let seen = false;
  const mock = t.mock.method(fs, 'statSync', ((...args: Parameters<typeof statSync>) => {
    const stat = Reflect.apply(statSync, fs, args);
    if (args[0] === root && !seen) {
      seen = true;
      action();
    }
    return stat;
  }) as typeof statSync);
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
}

function withFileRead(t: TestContext, read: (file: Parameters<typeof fs.readFileSync>[0], original: () => string | Buffer) => string | Buffer,
  check: () => void) {
  const { readFileSync } = fs;
  const mock = t.mock.method(fs, 'readFileSync', ((...args: Parameters<typeof readFileSync>) =>
    read(args[0], () => Reflect.apply(readFileSync, fs, args))) as typeof readFileSync);
  syncBuiltinESMExports();
  try { check(); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
}

for (const [description, change] of [
  ['a maintenance lock taken and released during the read does not refuse', 'lock'],
  ['health accepts a snapshot saved by a neighbour during the read', 'save'],
] as const) {
  test(`inventory reread: ${description}`, linux, async t => {
    const { root, state, tasks, store, snapshot, otherCopy } = await inventoryFixture(t);
    let changed = false;
    onInventoryOpen(t, file => {
      if (file !== snapshot || changed) return;
      changed = true;
      if (change === 'lock') cycleMaintenanceLock(store, state);
      else store.save(retainedSnapshot(taskId, root, otherCopy));
    });
    assert.equal(tasks.testExecutorStatus().linuxBwrap?.code, absent.code);
    assert.equal(changed, true);
  });
}

test('inventory reread: a real save rereads only the rewritten snapshot and reuse ends with the verification', linux, async t => {
  const { root, tasks, store, snapshot, otherSnapshot, copy, otherCopy } = await inventoryFixture(t);
  store.save(retainedSnapshot(otherTaskId, root));
  let changedOpens = 0, unchangedOpens = 0;
  onInventoryOpen(t, file => {
    if (file === snapshot) changedOpens++;
    if (file === otherSnapshot && ++unchangedOpens === 1) store.save(retainedSnapshot(taskId, root, otherCopy));
  });
  const exclusions = tasks['linuxBwrapExclusions']();
  assert.ok(exclusions?.includes(copy));
  assert.ok(exclusions?.includes(otherCopy));
  assert.deepEqual([changedOpens, unchangedOpens], [2, 1]);
  assert.equal(tasks.testExecutorStatus().linuxBwrap?.code, absent.code);
  assert.deepEqual([changedOpens, unchangedOpens], [3, 2]);
});

test('inventory reread: invalid bytes from a changing descriptor do not make the next version invalid', linux, async t => {
  const { tasks, snapshot, copy } = await inventoryFixture(t);
  const valid = fs.readFileSync(snapshot, 'utf8');
  fs.writeFileSync(snapshot, '{');
  let rewritten = false;
  withFileRead(t, (file, original) => {
    const text = original();
    if (!rewritten && typeof file === 'number' && fs.readlinkSync(`/proc/self/fd/${file}`) === snapshot) {
      rewritten = true;
      fs.writeFileSync(snapshot, valid);
    }
    return text;
  }, () => {
    assert.ok(tasks['linuxBwrapExclusions']()?.includes(copy));
  });
  assert.equal(rewritten, true);
});

for (const stays of [true, false]) {
  test(`inventory reread: ${stays ? 'a new snapshot is included' : 'a transient snapshot never listed does not refuse'}`, linux, async t => {
    const { root, tasks, store, snapshot, otherSnapshot, otherCopy } = await inventoryFixture(t);
    let published = false;
    onInventoryOpen(t, file => {
      if (file !== snapshot || published) return;
      published = true;
      store.save(retainedSnapshot(otherTaskId, root, otherCopy));
      if (!stays) fs.rmSync(otherSnapshot);
    });
    const exclusions = tasks['linuxBwrapExclusions']();
    assert.ok(exclusions);
    assert.equal(exclusions.includes(otherCopy), stays);
    assert.equal(published, true);
  });
}

test('inventory reread: a snapshot removed after reading keeps its exclusions', linux, async t => {
  const { state, tasks, snapshot, copy } = await inventoryFixture(t);
  const listings = countInventoryListings(t, state, listing => {
    if (listing === 2) fs.rmSync(snapshot);
  });
  const exclusions = tasks['linuxBwrapExclusions']();
  assert.ok(exclusions?.includes(copy));
  assert.ok(listings() > 2);
  assert.equal(fs.existsSync(snapshot), false);
});

test('inventory reread: a listed snapshot that vanishes before the open refuses only this verification', linux, async t => {
  const { state, tasks, snapshot, copy } = await inventoryFixture(t);
  const listings = countInventoryListings(t, state);
  let removed = false;
  onInventoryOpen(t, file => {
    if (file !== snapshot || removed) return;
    removed = true;
    fs.rmSync(snapshot);
  });
  assert.equal(tasks.testExecutorStatus().linuxBwrap?.code, inventoryRefused);
  assert.equal(removed, true);
  assert.ok(listings() <= 2);
  assert.equal(tasks.testExecutorStatus().linuxBwrap?.code, absent.code);
  assert.equal(tasks['linuxBwrapExclusions']()?.includes(copy), false);
});

test('inventory reread: a read version cannot cover a later observed rewrite that vanishes unread', linux, async t => {
  const { root, tasks, store, snapshot, otherSnapshot, copy, otherCopy } = await inventoryFixture(t);
  store.save(retainedSnapshot(otherTaskId, root));
  let rewritten = false;
  onInventoryOpen(t, file => {
    if (file !== otherSnapshot || rewritten) return;
    rewritten = true;
    store.save(retainedSnapshot(taskId, root, otherCopy));
  });
  afterFirstRootStat(t, copy, () => fs.rmSync(snapshot));
  assert.equal(tasks.testExecutorStatus().linuxBwrap?.code, inventoryRefused);
  const exclusions = tasks['linuxBwrapExclusions']();
  assert.ok(exclusions);
  assert.ok(exclusions.includes(copy));
  assert.equal(exclusions.includes(otherCopy), false);
  assert.equal(fs.existsSync(snapshot), false);
});

for (const problem of ['invalid', 'unreadable', 'symlink'] as const) {
  test(`inventory reread: a stable ${problem} snapshot refuses without another pass`, linux, async t => {
    if (problem === 'unreadable' && process.getuid?.() === 0) {
      t.skip('Permission checks are bypassed when running as root');
      return;
    }
    const { state, tasks, snapshot, otherSnapshot } = await inventoryFixture(t);
    if (problem === 'invalid') fs.writeFileSync(snapshot, '{');
    if (problem === 'unreadable') fs.chmodSync(snapshot, 0o000);
    if (problem === 'symlink') {
      fs.renameSync(snapshot, otherSnapshot + '.target');
      fs.symlinkSync(otherSnapshot + '.target', snapshot);
    }
    const listings = changeInventoryOnce(t, state);
    assert.equal(tasks.testExecutorStatus().linuxBwrap?.code, inventoryRefused);
    assert.ok(listings() >= 1 && listings() <= 2);
  });
}

test('inventory reread: replacing the state directory refuses without another pass', linux, async t => {
  const { root, state, tasks, snapshot, copy } = await inventoryFixture(t);
  const replacement = path.join(root, 'replacement');
  new StateStore(replacement).save(retainedSnapshot(taskId, root, copy));
  let replaced = false;
  onInventoryOpen(t, file => {
    if (file !== snapshot || replaced) return;
    replaced = true;
    fs.renameSync(state, path.join(root, 'previous-state'));
    fs.renameSync(replacement, state);
  });
  const listings = countInventoryListings(t, state);
  assert.equal(tasks.testExecutorStatus().linuxBwrap?.code, inventoryRefused);
  assert.equal(replaced, true);
  assert.ok(listings() <= 2);
});

for (const [description, problem] of [
  ['an invalid migration marker', 'invalid'],
  ['a changed migration marker source', 'source'],
  ['a metadata-only migration marker change', 'metadata'],
] as const) {
  test(`inventory reread: ${description} refuses without another pass`, linux, async t => {
    const { root, state, tasks, snapshot, otherCopy } = await inventoryFixture(t);
    const file = path.join(state, MIGRATION_MARKER);
    const marker = { version: 1, source: root, completedAt: new Date().toISOString(),
      files: 0, bytes: 0, sha256: '0'.repeat(64), skipped: [], skippedTotal: 0 };
    fs.writeFileSync(file, problem === 'invalid' ? '{' : JSON.stringify(marker));
    let changed = false;
    if (problem !== 'invalid') {
      const updated = problem === 'source' ? { ...marker, source: otherCopy } : { ...marker, files: 1 };
      onInventoryOpen(t, name => {
        if (name !== snapshot || changed) return;
        changed = true;
        fs.writeFileSync(file, JSON.stringify(updated));
      });
    }
    const listings = countInventoryListings(t, state);
    assert.equal(tasks.testExecutorStatus().linuxBwrap?.code, inventoryRefused);
    assert.equal(changed, problem !== 'invalid');
    assert.ok(listings() <= 2);
  });
}

test('inventory reread: a mount table that changes during mount verification still refuses immediately', linux, async t => {
  const { state, tasks } = await inventoryFixture(t);
  let reads = 0;
  const listings = countInventoryListings(t, state);
  withFileRead(t, (file, original) => {
    if (file !== '/proc/self/mountinfo') return original();
    const table = directMountLayout();
    return ++reads === 1 ? table : table.replace('fixture', 'changed');
  }, () => {
    assert.equal(tasks.testExecutorStatus().linuxBwrap?.code, inventoryRefused);
  });
  assert.equal(reads, 2);
  assert.equal(listings(), 2);
});

test('inventory reread: changes during every pass refuse after three passes', linux, async t => {
  const { state, tasks } = await inventoryFixture(t);
  t.mock.method(process.hrtime, 'bigint', () => 0n);
  const listings = countInventoryListings(t, state, listing => fs.utimesSync(state, 1, listing + 1));
  assert.equal(tasks.testExecutorStatus().linuxBwrap?.code, inventoryRefused);
  assert.equal(listings(), 6);
});

test('inventory reread: no additional pass starts after 500 ms', linux, async t => {
  const { state, tasks } = await inventoryFixture(t);
  let now = 0n;
  t.mock.method(process.hrtime, 'bigint', () => now);
  const listings = changeInventoryOnce(t, state, () => { now = 501_000_000n; });
  assert.equal(tasks.testExecutorStatus().linuxBwrap?.code, inventoryRefused);
  assert.equal(listings(), 2);
});

test('inventory reread: a symlink in a discarded pass leaves both destinations excluded', linux, async t => {
  const { root, state, tasks, store, copy, otherCopy } = await inventoryFixture(t);
  const link = path.join(root, 'copy-link');
  fs.symlinkSync(copy, link);
  store.save(retainedSnapshot(taskId, root, link));
  fs.utimesSync(state, 1, 1);
  changeInventoryOnce(t, state);
  afterFirstRootStat(t, copy, () => {
    fs.rmSync(link);
    fs.symlinkSync(otherCopy, link);
  });
  const exclusions = tasks['linuxBwrapExclusions']();
  for (const location of [link, copy, otherCopy]) assert.ok(exclusions?.includes(location), location);
});

test('inventory reread: an unresolved root refuses without another pass and retains other roots', linux, async t => {
  const { root, state, tasks, store, snapshot, otherSnapshot, copy } = await inventoryFixture(t);
  const link = path.join(root, 'dangling');
  const target = path.join(root, 'missing-target');
  fs.symlinkSync(target, link);
  store.save(retainedSnapshot(taskId, root, link));
  store.save(retainedSnapshot(otherTaskId, root, copy));
  fs.utimesSync(state, 1, 1);
  const listings = changeInventoryOnce(t, state);
  assert.equal(tasks.testExecutorStatus().linuxBwrap?.code, inventoryRefused);
  assert.equal(listings(), 2);

  fs.rmSync(snapshot);
  fs.rmSync(otherSnapshot);
  await mkdir(target);
  const exclusions = tasks['linuxBwrapExclusions']();
  assert.ok(exclusions?.includes(copy));
  assert.ok(exclusions?.includes(target));
});

test('inventory reread: accepted reread is followed by a fresh mount check', linux, async t => {
  const { state, tasks, copy } = await inventoryFixture(t);
  const before = directMountLayout(), after = before.replace(/^1 /, '2 ');
  let table = before;
  const observed: string[] = [];
  const listings = changeInventoryOnce(t, state);
  afterFirstRootStat(t, copy, () => { table = after; });
  withFileRead(t, (file, original) => {
    if (file !== '/proc/self/mountinfo') return original();
    observed.push(table);
    return table;
  }, () => {
    assert.equal(tasks.testExecutorStatus().linuxBwrap?.code, inventoryRefused);
  });
  assert.ok(listings() > 2);
  assert.deepEqual(observed, [after, after]);
});
