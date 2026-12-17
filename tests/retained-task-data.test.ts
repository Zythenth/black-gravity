import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs, { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { CliAdapter } from '../src/cli-adapter.js';
import { DEFAULT_PROJECT_LIMITS, loadConfig } from '../src/config.js';
import { createProjectCopy, discardProjectCopy } from '../src/isolation.js';
import { currentTaskOwner, taskOwnerExitProven, type TaskOwner } from '../src/process-tree.js';
import { copyLockName, StateStore } from '../src/state-store.js';
import { TaskManager } from '../src/task-manager.js';
import type { TaskRecord } from '../src/types.js';
import { canonicalWorkspacePaths } from '../src/workspace-paths.js';
import { waitForTask } from './wait-for-task.js';

const mockAgy = fileURLToPath(new URL('../../tests/mock-agy.mjs', import.meta.url));
const hour = 3600_000;

function fixture(t: TestContext, overrides: NodeJS.ProcessEnv = {}, symlinkStateAncestor = false) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'bg-retained-data-')));
  let stateParent = root;
  if (symlinkStateAncestor) {
    const target = path.join(root, 'state-parent');
    mkdirSync(target);
    stateParent = path.join(root, 'state-parent-link');
    symlinkSync(target, stateParent, 'dir');
  }
  const state = path.join(stateParent, 'state');
  const config = loadConfig({
    AGY_PATH: process.execPath, BRIDGE_STATE_DIRECTORY: state, COPY_RETENTION_HOURS: '1', ...overrides,
  });
  const store = new StateStore(state);
  const managers: TaskManager[] = [];
  t.after(async () => {
    try { for (const tasks of managers) await tasks.shutdown(); }
    finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  });
  return {
    root, state, store,
    manager() {
      const tasks = new TaskManager(new CliAdapter(config, [mockAgy]), config);
      managers.push(tasks);
      return tasks;
    },
    project(name: string) {
      const workingDirectory = path.join(root, name);
      execFileSync('git', ['init', '--quiet', workingDirectory], { windowsHide: true });
      writeFileSync(path.join(workingDirectory, 'source.txt'), 'source');
      return workingDirectory;
    },
    archive: (id: string) => path.join(state, 'task-archives', id),
    receipt: (id: string) => path.join(state, 'execution-receipts', `${id}.jsonl`),
    evidence: (id: string) => path.join(state, 'discard-evidence', `${id}.json.gz`),
  };
}

async function complete(tasks: TaskManager, workingDirectory: string, previous?: TaskRecord) {
  const options = { workingDirectory, mode: 'read-only' as const, prompt: 'consult: fixture' };
  const task = previous ? await tasks.resume(options, previous.taskId) : await tasks.run(options);
  const result = await waitForTask(tasks, task.taskId);
  assert.equal(result.status, 'completed', JSON.stringify(result.error));
  return result;
}

test('regression: cap eviction removes an obsolete archive and execution receipt from a retained lineage', async t => {
  const f = fixture(t, { MAX_RETAINED_TASKS: '2' });
  const tasks = f.manager();
  const source = f.project('source');
  const first = await complete(tasks, source);
  const second = await complete(tasks, source, first);
  assert.ok(existsSync(f.archive(first.taskId)) && existsSync(f.receipt(first.taskId)));
  await complete(tasks, f.project('other'));
  assert.ok(!existsSync(path.join(f.state, `${first.taskId}.json`)));
  assert.ok(!existsSync(f.archive(first.taskId)) && !existsSync(f.receipt(first.taskId)));
  assert.ok(existsSync(f.archive(second.taskId)) && existsSync(f.receipt(second.taskId)));
  assert.equal(JSON.parse(gunzipSync(readFileSync(f.evidence(first.taskId))).toString()).reason, 'cap');
});

test('preservation: cap eviction keeps the checkpoint needed by the admitted continuation', async t => {
  const f = fixture(t, { MAX_RETAINED_TASKS: '1' });
  const tasks = f.manager();
  const source = f.project('source');
  const first = await complete(tasks, source);
  const next = await complete(tasks, source, first);
  assert.equal(next.sessionId, first.sessionId);
  assert.deepEqual(tasks.list().map(task => task.taskId), [next.taskId]);
  assert.ok(existsSync(f.archive(first.taskId)));
});

test('preservation: age retention skips young and locked copies and discard preserves the source', async t => {
  const f = fixture(t);
  const tasks = f.manager();
  const source = f.project('source');
  const task = await complete(tasks, source);
  const otherSource = f.project('other');
  const other = await complete(tasks, otherSource);
  assert.deepEqual((await tasks.cleanup()).discardedTaskIds, []);
  const unlock = f.store.acquire(copyLockName(task.copyDirectory!));
  const expiry = Date.parse(task.completedAt!) + hour;
  try {
    assert.deepEqual((await tasks.cleanup(expiry)).discardedTaskIds, []);
    assert.ok(existsSync(f.archive(task.taskId)));
  } finally { unlock(); }
  assert.deepEqual((await tasks.cleanup(expiry)).discardedTaskIds, [task.taskId]);
  assert.ok((await tasks.discard(other.taskId)).discardedAt);
  assert.equal(readFileSync(path.join(source, 'source.txt'), 'utf8'), 'source');
  assert.equal(readFileSync(path.join(otherSource, 'source.txt'), 'utf8'), 'source');
});

test('regression: explicit cleanup reports orphans and leaves referenced or locked files in place', async t => {
  const f = fixture(t);
  const tasks = f.manager();
  const kept = await complete(tasks, f.project('kept'));
  const { project } = f.store.load().find(item => item.record.taskId === kept.taskId)!;
  const data = path.join(f.state, 'opencode-data');
  const legacy = path.join(data, `${copyLockName(project!.copyDirectory)}-${project!.lineageId}`);
  const id = randomUUID();
  const locked = randomUUID();
  const key = 'copy-' + '1'.repeat(64) + '-' + randomUUID();
  const orphanData = path.join(data, key);
  const lockedKey = 'copy-' + '2'.repeat(64) + '-' + randomUUID();
  const lockedData = path.join(data, lockedKey);
  for (const directory of [f.archive(id), f.archive(locked), path.join(legacy, 'upper'), orphanData, lockedData]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(directory, 'fixture'), 'abc');
  }
  writeFileSync(f.receipt(id), 'receipt');
  writeFileSync(f.receipt(locked), 'locked');
  await tasks.maintain();
  assert.ok(existsSync(orphanData), 'periodic maintenance leaves existing orphans for the explicit sweep');
  const unlock = f.store.acquire(`task-${locked}`);
  const unlockData = f.store.acquire(`opencode-data-${lockedKey}`);
  try {
    const result = await tasks.cleanup();
    assert.deepEqual(result, {
      discardedTaskIds: [], legacyOpenCodeTaskIds: [kept.taskId],
      removedOrphans: { archives: [id], receipts: [`${id}.jsonl`], openCodeData: [key], bytes: 13, count: 3 },
    });
    for (const target of [f.archive(id), f.receipt(id), orphanData]) assert.ok(!existsSync(target));
    for (const target of [lockedData, f.archive(locked), f.receipt(locked), f.archive(kept.taskId), f.receipt(kept.taskId), legacy]) {
      assert.ok(existsSync(target), target);
    }
  } finally { unlockData(); unlock(); }
});

test('regression: orphan sweep keeps OpenCode data referenced before its locks are acquired', async t => {
  const f = fixture(t);
  const tasks = f.manager();
  const workingDirectory = f.project('source');
  const { copyDirectory, gitDirectory } = canonicalWorkspacePaths(f.state, workingDirectory);
  const lineageId = randomUUID();
  const copyLock = copyLockName(copyDirectory);
  const key = `${copyLock}-${lineageId}`;
  const data = path.join(f.state, 'opencode-data', key);
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const taskId = randomUUID();
  const createdAt = new Date().toISOString();
  const options = { workingDirectory, prompt: 'fixture' };
  const acquire = StateStore.prototype.acquire;
  t.mock.method(StateStore.prototype, 'acquire', function (this: StateStore, name: string) {
    if (name === copyLock) {
      f.store.save({
        ...currentTaskOwner(randomUUID()), options, events: [], cursor: 0,
        record: { ...options, taskId, copyDirectory, status: 'completed', createdAt, completedAt: createdAt },
        project: { sourceDirectory: workingDirectory, copyDirectory, gitDirectory,
          workspaceStateDirectory: f.state, lineageId, baseline: new Map(), includedFiles: [] },
      });
    }
    return acquire.call(this, name);
  });

  assert.equal((await tasks.cleanup()).removedOrphans, undefined);
  assert.equal(f.store.load()[0]?.record.taskId, taskId);
  assert.ok(existsSync(data));
});

test('regression: orphan sweep stops at a newly quarantined snapshot and reports prior removals', async t => {
  const f = fixture(t);
  const tasks = f.manager();
  const ids = [randomUUID(), randomUUID(), randomUUID()].sort();
  for (const id of ids) mkdirSync(f.archive(id), { recursive: true, mode: 0o700 });
  const unreadable = path.join(f.state, `${randomUUID()}.json`);
  const acquire = StateStore.prototype.acquire;
  t.mock.method(StateStore.prototype, 'acquire', function (this: StateStore, name: string) {
    if (name === `task-${ids[1]}`) writeFileSync(unreadable, '{');
    return acquire.call(this, name);
  });

  assert.deepEqual((await tasks.cleanup()).removedOrphans, {
    archives: ids.slice(0, 1), receipts: [], openCodeData: [], bytes: 0, count: 1,
  });
  assert.ok(!existsSync(f.archive(ids[0]!)));
  for (const id of ids.slice(1)) assert.ok(existsSync(f.archive(id)));
});

test('regression: orphan sweep removes leftover archives and receipts of discarded tasks', async t => {
  const f = fixture(t);
  const tasks = f.manager();
  const { taskId } = await complete(tasks, f.project('source'));
  assert.ok((await tasks.discard(taskId)).discardedAt);
  mkdirSync(f.archive(taskId), { recursive: true, mode: 0o700 });
  mkdirSync(path.dirname(f.receipt(taskId)), { recursive: true, mode: 0o700 });
  writeFileSync(f.receipt(taskId), 'leftover');

  assert.deepEqual((await tasks.cleanup()).removedOrphans, {
    archives: [taskId], receipts: [`${taskId}.jsonl`], openCodeData: [], bytes: 8, count: 2,
  });
  assert.ok(!existsSync(f.archive(taskId)));
  assert.ok(!existsSync(f.receipt(taskId)));
});

test('regression: cleanup discards a legacy copy under a symlinked temporary root', async t => {
  const f = fixture(t);
  const tasks = f.manager();
  const source = f.project('source');
  const task = await complete(tasks, source);
  await tasks.shutdown();
  const snapshot = f.store.load().find(item => item.record.taskId === task.taskId)!;
  const temp = path.join(f.root, 'temp');
  const alias = path.join(f.root, 'temp-link');
  mkdirSync(temp);
  symlinkSync(temp, alias, 'junction');
  t.mock.method(os, 'tmpdir', () => alias);
  const copyDirectory = path.join(alias, 'black-gravity-copy-legacy');
  const gitDirectory = path.join(alias, 'black-gravity-baseline-legacy');
  for (const directory of [copyDirectory, gitDirectory]) mkdirSync(directory, { mode: 0o700 });
  f.store.save({
    ...snapshot,
    record: { ...snapshot.record, copyDirectory },
    project: { sourceDirectory: snapshot.record.workingDirectory, copyDirectory, gitDirectory, baseline: new Map(), includedFiles: [] },
  });

  const restarted = f.manager();
  assert.deepEqual((await restarted.cleanup(Date.parse(task.completedAt!) + hour)).discardedTaskIds, [task.taskId]);
  assert.ok(!existsSync(copyDirectory));
  assert.ok(!existsSync(gitDirectory));
  assert.equal(readFileSync(path.join(source, 'source.txt'), 'utf8'), 'source');
});

test('preservation: cleanup refuses a symlink inside the state directory', async t => {
  const f = fixture(t);
  const tasks = f.manager();
  const task = await complete(tasks, f.project('source'));
  const parent = path.dirname(task.copyDirectory!);
  const relocated = path.join(f.root, 'relocated');
  renameSync(parent, relocated);
  symlinkSync(relocated, parent, 'junction');

  await assert.rejects(tasks.cleanup(Date.now(), false), { code: 'UNSAFE_PROJECT_PATH' });
  assert.ok(existsSync(path.join(relocated, path.basename(task.copyDirectory!), 'source.txt')));
});

function mountPoint(file: string): string {
  return file.replace(/[\\ \t\n]/g, char => '\\' + char.charCodeAt(0).toString(8).padStart(3, '0'));
}

async function withMountInfo(t: TestContext, mountInfo: string, run: () => Promise<void>): Promise<void> {
  const read = fs.readFileSync;
  const mock = t.mock.method(fs, 'readFileSync', ((...args: Parameters<typeof read>) =>
    args[0] === '/proc/self/mountinfo' ? mountInfo : read(...args)) as typeof read);
  syncBuiltinESMExports();
  try {
    await run();
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
}

test('regression: orphan sweep allows a mounted ancestor but skips a mounted target', { skip: process.platform !== 'linux' }, async t => {
  const f = fixture(t);
  const tasks = f.manager();
  const orphan = f.receipt(randomUUID());
  const mounted = f.receipt(randomUUID());
  const orphanKey = `copy-${'1'.repeat(64)}-${randomUUID()}`;
  const mountedKey = `copy-${'2'.repeat(64)}-${randomUUID()}`;
  const orphanData = path.join(f.state, 'opencode-data', orphanKey);
  const mountedData = path.join(f.state, 'opencode-data', mountedKey);
  for (const directory of [orphanData, mountedData]) mkdirSync(directory, { recursive: true, mode: 0o700 });
  mkdirSync(path.dirname(orphan), { recursive: true, mode: 0o700 });
  for (const receipt of [orphan, mounted]) writeFileSync(receipt, 'fixture');
  const mountInfo = [
    `31 24 0:42 /subvolume ${mountPoint(f.state)} rw - btrfs /dev/fixture rw`,
    `32 31 0:43 /mounted-receipt ${mountPoint(mounted)} rw - ext4 /dev/fixture rw`,
    `33 31 0:44 /mounted-data ${mountPoint(mountedData)} rw - ext4 /dev/fixture rw`,
  ].join('\n');
  await withMountInfo(t, mountInfo, async () => {
    const { removedOrphans } = await tasks.cleanup();
    assert.deepEqual(removedOrphans?.receipts, [path.basename(orphan)]);
    assert.deepEqual(removedOrphans?.openCodeData, [orphanKey]);
    assert.ok(!existsSync(orphan));
    assert.ok(!existsSync(orphanData));
    assert.ok(existsSync(mounted));
    assert.ok(existsSync(mountedData));
  });
});

test('regression: orphan sweep skips a mount below an archive reached through a symlinked state ancestor', { skip: process.platform !== 'linux' }, async t => {
  const f = fixture(t, {}, true);
  const tasks = f.manager();
  const orphanId = randomUUID();
  const orphan = f.archive(orphanId);
  const mounted = path.join(f.archive(randomUUID()), 'mounted');
  mkdirSync(orphan, { recursive: true, mode: 0o700 });
  mkdirSync(mounted, { recursive: true, mode: 0o700 });
  const fixtureFile = path.join(mounted, 'fixture');
  writeFileSync(fixtureFile, 'keep');
  const mountInfo = `31 24 0:42 /mounted-data ${mountPoint(realpathSync.native(mounted))} rw - ext4 /dev/fixture rw`;

  await withMountInfo(t, mountInfo, async () => {
    const { removedOrphans } = await tasks.cleanup();
    assert.deepEqual(removedOrphans?.archives, [orphanId]);
    assert.ok(!existsSync(orphan));
    assert.equal(readFileSync(fixtureFile, 'utf8'), 'keep');
  });
});

test('regression: maintenance sweeps old marked directories with a dead owner only', { skip: process.platform !== 'linux' }, async t => {
  const f = fixture(t);
  const moduleUrl = new URL('../src/process-tree.js', import.meta.url).href;
  const dead = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e',
    `import { currentTaskOwner } from ${JSON.stringify(moduleUrl)}; console.log(JSON.stringify(currentTaskOwner('fixture')));`,
  ], { encoding: 'utf8' })) as TaskOwner;
  const live = currentTaskOwner('fixture');
  if (!taskOwnerExitProven(dead)) {
    t.skip('Requires a readable Linux boot and PID namespace');
    return;
  }
  const temp = path.join(f.root, 'temp');
  mkdirSync(temp);
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = temp;
  t.after(() => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  });
  function directory(suffix: string, owner?: TaskOwner) {
    const dir = path.join(temp, `bg-opencode-config-${suffix}`);
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(path.join(dir, 'file'), 'temporary bytes');
    if (owner) {
      const { dev, ino, birthtimeNs } = lstatSync(dir, { bigint: true });
      writeFileSync(`${dir}.black-gravity-owner.json`, JSON.stringify({
        version: 1, dev: String(dev), ino: String(ino), birthtimeNs: String(birthtimeNs), ...owner,
      }), { mode: 0o600 });
    }
    return dir;
  }
  const old = directory('dead00', dead);
  const running = directory('live00', live);
  const unknown = directory('anon00');
  const earlierBoot = directory('boot00', {
    ...live, ownerStart: `${live.ownerStart?.startsWith('00000000') ? '11111111' : '00000000'}-0000-4000-8000-000000000000:1`,
  });
  const tasks = f.manager();
  await tasks.maintain();
  assert.ok(existsSync(old), 'a fresh directory must survive even after the owner exits');
  await tasks.maintain(Date.now() + 2 * hour);
  assert.ok(!existsSync(old) && !existsSync(earlierBoot));
  assert.ok(existsSync(running) && existsSync(unknown));
});

test('regression: temporary project storage records its owner outside the copied files', { skip: process.platform !== 'linux' }, async t => {
  const f = fixture(t);
  const project = await createProjectCopy(f.project('project'), undefined, undefined, DEFAULT_PROJECT_LIMITS);
  const markers = [project.copyDirectory, project.gitDirectory].map(directory => `${directory}.black-gravity-owner.json`);
  try {
    const owner = currentTaskOwner('fixture');
    for (const marker of markers) {
      const stat = lstatSync(marker);
      assert.equal(stat.mode & 0o777, 0o600);
      const parsed = JSON.parse(readFileSync(marker, 'utf8'));
      assert.equal(parsed.ownerPid, owner.ownerPid);
      assert.equal(parsed.ownerStart, owner.ownerStart);
      assert.equal(parsed.ownerPidNamespace, owner.ownerPidNamespace);
    }
  } finally { await discardProjectCopy(project); }
  for (const marker of markers) assert.ok(!existsSync(marker));
});

test('regression: size retention removes the oldest eligible lineage before time expiry', async t => {
  const f = fixture(t, { MAX_RETAINED_TASK_BYTES: '900000' });
  const tasks = f.manager();
  const first = await complete(tasks, f.project('first'));
  const second = await complete(tasks, f.project('second'));
  for (const task of [first, second]) writeFileSync(path.join(f.archive(task.taskId), 'padding'), Buffer.alloc(640_000));
  const result = await tasks.cleanup();
  assert.deepEqual(result.discardedTaskIds, [first.taskId]);
  assert.ok('sizeRetention' in result);
  const report = result.sizeRetention as { limitBytes: number; retainedBytes: number; discardedTaskIds: string[] };
  assert.equal(report.limitBytes, 900_000);
  assert.ok(report.retainedBytes >= 640_000 && report.retainedBytes <= report.limitBytes);
  assert.deepEqual(report.discardedTaskIds, [first.taskId]);
  assert.equal(tasks.status(second.taskId).discardedAt, undefined);
  assert.ok(!existsSync(f.archive(first.taskId)) && existsSync(f.archive(second.taskId)));
  assert.equal(JSON.parse(gunzipSync(readFileSync(f.evidence(first.taskId))).toString()).reason, 'size');
});

for (const method of ['manual', 'time'] as const) {
  test(`regression: ${method} discard preserves all persisted events after a restart`, async t => {
    const f = fixture(t, { EVENT_BUFFER_SIZE: '4', MAX_RETAINED_TASKS: '1' });
    const tasks = f.manager();
    const first = await complete(tasks, f.project('source'));
    const preview = await tasks.preview(first.taskId);
    await tasks.shutdown();
    const snapshot = f.store.load().find(item => item.record.taskId === first.taskId)!;
    for (let i = 0; i < 12; i++) snapshot.events.push({
      taskId: first.taskId, sequence: ++snapshot.cursor, timestamp: first.completedAt!, type: 'fixture.persisted', data: { i },
    });
    f.store.save(snapshot);
    const restarted = f.manager();
    if (method === 'manual') {
      await restarted.discard(first.taskId);
    } else {
      assert.deepEqual((await restarted.cleanup(Date.now() + 2 * hour)).discardedTaskIds, [first.taskId]);
      const file = f.evidence(first.taskId);
      const evidence = JSON.parse(gunzipSync(readFileSync(file)).toString());
      assert.equal(evidence.reason, 'time');
      assert.deepEqual(evidence.events.map((event: { sequence: number }) => event.sequence), snapshot.events.map(event => event.sequence));
      assert.equal(evidence.record.status, 'completed');
      assert.equal(evidence.record.completedAt, first.completedAt);
      assert.equal(evidence.record.exitCode, first.exitCode);
      assert.equal(evidence.record.mode, 'read-only');
      assert.equal(evidence.previewSha256, preview.sha256);
      assert.deepEqual(evidence.receipt, first.agentPolicyReceipt);
      if (process.platform !== 'win32') assert.equal(lstatSync(file).mode & 0o777, 0o600);
    }
    const after = f.store.load().find(item => item.record.taskId === first.taskId)!;
    assert.deepEqual(after.events.slice(0, -1), snapshot.events);
    assert.equal(after.events.at(-1)?.type, 'copy.discarded');
    if (method === 'time') {
      await complete(restarted, f.project('next'));
      const evidence = JSON.parse(gunzipSync(readFileSync(f.evidence(first.taskId))).toString());
      assert.equal(evidence.reason, 'cap');
      assert.equal(evidence.previewSha256, preview.sha256);
      assert.equal(evidence.events.at(-1)?.type, 'copy.discarded');
    }
  });
}

test('regression: damaged copies stay for the diagnosis window and expire with evidence', async t => {
  const f = fixture(t);
  const tasks = f.manager();
  const task = await complete(tasks, f.project('source'));
  const { project } = f.store.load().find(item => item.record.taskId === task.taskId)!;
  const marker = `${project!.gitDirectory}.opencode-write-damaged`;
  writeFileSync(marker, `${task.taskId}\n`, { mode: 0o600 });
  assert.deepEqual((await tasks.cleanup()).discardedTaskIds, []);
  assert.ok(existsSync(marker));
  assert.deepEqual((await tasks.cleanup(Date.now() + 2 * hour)).discardedTaskIds, [task.taskId]);
  assert.ok(!existsSync(marker) && !existsSync(f.archive(task.taskId)));
  assert.ok(existsSync(f.evidence(task.taskId)));
});
