import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CliAdapter } from '../src/cli-adapter.js';
import { loadConfig } from '../src/config.js';
import { currentTaskOwner } from '../src/process-tree.js';
import { copyLockName, StateLockContention, StateStore } from '../src/state-store.js';
import { TaskManager } from '../src/task-manager.js';
import type { RunOptions } from '../src/types.js';
import { readProcessCleanupMarkerSync, upsertProcessCleanupMarkerEntrySync, type ProjectCopy } from '../src/isolation.js';
import { waitForTask } from './wait-for-task.js';

const mockAgy = fileURLToPath(new URL('../../tests/mock-agy.mjs', import.meta.url));

async function fixture(t: TestContext, retention: number, backend: 'agy' | 'linux-bwrap' = 'agy') {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bg-shared-retention-'));
  const state = path.join(root, 'state');
  const config = loadConfig({
    AGY_PATH: process.execPath, BRIDGE_TEST_EXECUTOR: backend, BRIDGE_STATE_DIRECTORY: state,
    MAX_RETAINED_TASKS: String(retention), BRIDGE_APPROVAL_MODE: 'ask',
  });
  const adapter = new CliAdapter(config, [mockAgy]);
  const managers: TaskManager[] = [];
  t.after(async () => {
    for (const manager of managers) await manager.shutdown();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await adapter.discover();
  return {
    store: new StateStore(state),
    manager() {
      const manager = new TaskManager(adapter, config, undefined, backend === 'linux-bwrap'
        ? { linuxBwrapDetection: { available: true, path: process.execPath } }
        : undefined);
      managers.push(manager);
      return manager;
    },
    async project(name: string): Promise<RunOptions> {
      const workingDirectory = path.join(root, name);
      execFileSync('git', ['init', '--quiet', workingDirectory]);
      await writeFile(path.join(workingDirectory, 'source.txt'), name);
      return { workingDirectory, prompt: 'write:test' };
    },
    snapshot(taskId: string) { return path.join(state, `${taskId}.json`); },
  };
}

async function complete(tasks: TaskManager, options: RunOptions) {
  const task = await waitForTask(tasks, (await tasks.run(options)).taskId);
  assert.equal(task.status, 'completed', JSON.stringify(task.error));
  assert.ok(task.copyDirectory);
  return task;
}

type CopyOperation = {
  withProject<T>(project: ProjectCopy, operation: () => Promise<T>, options?: {
    cleanupGuard?: boolean; allowMissingCopyIf?: () => Promise<boolean>; lockHeld?: boolean;
  }): Promise<T>;
};

test('admission at capacity evicts the reloaded record after discarding a copy from a closed owner', async t => {
  const f = await fixture(t, 1);
  const original = f.manager();
  const old = await complete(original, await f.project('old'));
  await original.shutdown();
  const before = await readFile(f.snapshot(old.taskId));
  const replacement = f.manager();
  assert.deepEqual(await readFile(f.snapshot(old.taskId)), before);

  const next = await complete(replacement, await f.project('new'));
  assert.deepEqual(replacement.list().map(task => task.taskId), [next.taskId]);
  await assert.rejects(readFile(f.snapshot(old.taskId)), { code: 'ENOENT' });
  await assert.rejects(readFile(path.join(old.copyDirectory!, 'source.txt')), { code: 'ENOENT' });
});

test('resume keeps its copy lock while retiring another lineage on that copy', async t => {
  const f = await fixture(t, 2);
  const original = f.manager();
  const options = await f.project('project');
  const older = await complete(original, options);
  const target = await complete(original, options);
  assert.equal(older.copyDirectory, target.copyDirectory);
  await original.shutdown();

  const admitting = f.manager();
  const peer = f.manager();
  const copyOperation = admitting as unknown as CopyOperation;
  const withProject = copyOperation.withProject.bind(copyOperation);
  let attempted = false;
  copyOperation.withProject = async (project, operation, options) => {
    if (options?.cleanupGuard === false && !attempted) {
      attempted = true;
      await assert.rejects(peer.discard(target.taskId), { code: 'STATE_BUSY' });
    }
    return withProject(project, operation, options);
  };

  const resumed = await admitting.resume({ ...options, prompt: 'consult:resume' }, target.taskId);
  assert.equal((await waitForTask(admitting, resumed.taskId)).status, 'completed');
  assert.equal(attempted, true);
  await assert.rejects(readFile(f.snapshot(older.taskId)), { code: 'ENOENT' });
  assert.equal(admitting.status(target.taskId).discardedAt, undefined);
});

test('retention skips the copy lock held by local execution before its project is published', async t => {
  const f = await fixture(t, 3);
  const tasks = f.manager();
  const activeProject = await f.project('active');
  const retained = await complete(tasks, activeProject);
  const other = await complete(tasks, await f.project('other'));
  const nextProject = await f.project('next');

  const internal = tasks as unknown as {
    moveLegacyWorkspace(source: string, task?: object, recoverNative?: boolean): Promise<void>;
  };
  const migrate = internal.moveLegacyWorkspace.bind(internal);
  const barrier = new EventEmitter();
  let resumeExecution!: () => void;
  const executionReleased = new Promise<void>(resolve => { resumeExecution = resolve; });
  internal.moveLegacyWorkspace = async (source, task, recoverNative) => {
    if (task && source === retained.workingDirectory) {
      barrier.emit('copy-locked');
      await executionReleased;
    }
    return migrate(source, task, recoverNative);
  };

  try {
    const [active] = await Promise.all([
      tasks.run(activeProject),
      once(barrier, 'copy-locked', { signal: AbortSignal.timeout(120_000) }),
    ]);
    assert.equal(tasks.status(active.taskId).copyDirectory, undefined);
    const next = await tasks.run(nextProject);
    assert.equal(tasks.status(retained.taskId).discardedAt, undefined);
    await assert.rejects(readFile(f.snapshot(other.taskId)), { code: 'ENOENT' });
    resumeExecution();
    for (const task of [active, next]) {
      assert.equal((await waitForTask(tasks, task.taskId)).status, 'completed');
    }
  } finally {
    resumeExecution();
  }
});

test('stale automatic discard and persistence leave the new owner bytes intact', async t => {
  const f = await fixture(t, 2);
  const original = f.manager();
  const task = await complete(original, await f.project('project'));
  await original.shutdown();

  const stale = f.manager();
  const winner = f.manager();
  const copyOperation = stale as unknown as CopyOperation;
  const withProject = copyOperation.withProject.bind(copyOperation);
  let adopted: Buffer | undefined;
  copyOperation.withProject = async (project, operation, options) => {
    if (!adopted) {
      winner.setDeliveryMode(task.taskId, 'messages');
      adopted = await readFile(f.snapshot(task.taskId));
      stale.events.append(task.taskId, 'delivery.updated', { deliveryMode: 'events' });
    }
    return withProject(project, operation, options);
  };

  assert.deepEqual(await stale.cleanup(Date.now() + 365 * 24 * 3600_000), { discardedTaskIds: [] });
  assert.ok(adopted);
  assert.deepEqual(await readFile(f.snapshot(task.taskId)), adopted);
  assert.equal(stale.status(task.taskId).deliveryMode, 'messages');
  assert.equal(await readFile(path.join(task.copyDirectory!, 'source.txt'), 'utf8'), 'project');
});

test('integration rechecks ownership after approval and final verification before applying the patch', async t => {
  const f = await fixture(t, 2);
  const original = f.manager();
  const options = await f.project('project');
  const file = 'BLACK_GRAVITY_TEST.md';
  const quote = 'Antigravity MCP bridge test successful.';
  const task = await complete(original, { ...options, acceptanceCriteria: [
    { id: 'created', description: 'Create the requested file', check: { kind: 'file-exists', path: file } },
  ] });
  const preview = await original.preview(task.taskId);
  await original.verify(task.taskId, preview.sha256, [
    { criterionId: 'created', verdict: 'passed', path: file, line: 1, quote, explanation: 'Reviewed the new file' },
  ]);
  await original.shutdown();

  const integrating = f.manager();
  const rival = f.manager();
  const { taskId } = task;
  const internal = integrating as unknown as {
    requireVerification(task: object, sha256: string, archive?: object): Promise<void>;
  };
  const verify = internal.requireVerification.bind(internal);
  let approved = false;
  let adopted: Buffer | undefined;
  internal.requireVerification = async (task, sha256, archive) => {
    await verify(task, sha256, archive);
    if (approved) {
      rival.setDeliveryMode(taskId, 'messages');
      adopted = await readFile(f.snapshot(taskId));
    }
  };
  await assert.rejects(integrating.integrate(taskId, preview.sha256, async () => {
    approved = true;
    return true;
  }), { code: 'TASK_OWNED_BY_OTHER_SERVER' });
  assert.ok(adopted);
  await assert.rejects(readFile(path.join(options.workingDirectory, file)), { code: 'ENOENT' });
  assert.deepEqual(await readFile(f.snapshot(taskId)), adopted);
});

test('recovery reloads a legacy task adopted during cache preparation', async t => {
  const f = await fixture(t, 2);
  const original = f.manager();
  const options = await f.project('project');
  const originalTask = await complete(original, options);
  await original.shutdown();
  const reader = f.manager();
  const owner = f.store.readTaskOwner(originalTask.taskId);
  assert.ok(owner);
  const taskId = randomUUID();
  const record = { taskId, prompt: options.prompt, workingDirectory: options.workingDirectory, status: 'completed' as const, createdAt: new Date().toISOString() };
  const legacy = { version: 1, ...owner, record, options, cursor: 0, events: [] };
  await writeFile(f.snapshot(taskId), JSON.stringify(legacy));
  const winner = currentTaskOwner(randomUUID());
  const readOwner = StateStore.prototype.readTaskOwner;
  let changed = false;
  t.mock.method(StateStore.prototype, 'readTaskOwner', function (this: StateStore, id: string) {
    if (id === taskId && !changed) {
      changed = true;
      f.store.save({ ...legacy, ...winner, record: { ...record, deliveryMode: 'messages' } });
    }
    return readOwner.call(this, id);
  });

  assert.equal(reader.status(taskId).deliveryMode, 'messages');
  assert.equal(changed, true);
  assert.equal(f.store.readTaskOwner(taskId)?.ownerId, winner.ownerId);
});

test('recovery does not publish an interrupted transition when a required sibling write lost ownership during staging', async t => {
  const f = await fixture(t, 3);
  const original = f.manager();
  const options = await f.project('project');
  const sibling = await complete(original, options);
  const next = await original.resume({ ...options, prompt: 'consult:resume' }, sibling.taskId);
  const interrupted = await waitForTask(original, next.taskId);
  assert.equal(interrupted.status, 'completed');
  await original.shutdown();
  const reader = f.manager();
  const stored = f.store.load();
  const retained = stored.find(entry => entry.record.taskId === sibling.taskId)!;
  const stopped = stored.find(entry => entry.record.taskId === interrupted.taskId)!;
  const messageId = randomUUID();
  retained.record.inbox = [{
    taskId: sibling.taskId, messageId, text: 'pending input', receivedAt: new Date().toISOString(),
    receipt: { taskId: sibling.taskId, messageId, state: 'queued' },
  }];
  f.store.save(retained);
  f.store.save({ ...stopped, record: { ...stopped.record, status: 'running', pid: undefined, completedAt: undefined } });
  const before = await readFile(f.snapshot(interrupted.taskId));

  const readOwner = StateStore.prototype.readTaskOwner;
  const winner = currentTaskOwner(randomUUID());
  let changed = false;
  t.mock.method(StateStore.prototype, 'readTaskOwner', function (this: StateStore, id: string) {
    if (id === sibling.taskId && !changed) {
      changed = true;
      f.store.save({ ...retained, ...winner });
    }
    return readOwner.call(this, id);
  });

  assert.equal(reader.status(interrupted.taskId).status, 'running');
  assert.equal(changed, true);
  assert.deepEqual(await readFile(f.snapshot(interrupted.taskId)), before);
  const saved = f.store.load().find(entry => entry.record.taskId === sibling.taskId);
  assert.equal(saved?.ownerId, winner.ownerId);
  assert.equal(saved?.record.inbox?.[0]?.receipt.state, 'queued');
});

test('retention and maintenance continue past a genuinely contended copy lock', async t => {
  const f = await fixture(t, 2);
  const tasks = f.manager();
  const locked = await complete(tasks, await f.project('locked'));
  const other = await complete(tasks, await f.project('other'));
  const lockName = copyLockName(locked.copyDirectory!);
  const release = f.store.acquire(lockName);
  try {
    if (process.platform === 'linux') {
      const lockFile = path.join(path.dirname(f.snapshot(locked.taskId)), `${lockName}.lock`);
      const { pid, token, ownerStart, ownerPidNamespace } = JSON.parse(await readFile(lockFile, 'utf8'));
      assert.ok(ownerStart && ownerPidNamespace);
      await writeFile(lockFile, JSON.stringify({ pid, token, ownerStart, ownerPidNamespace }));
    }
    const next = await complete(tasks, await f.project('next'));
    await assert.rejects(readFile(f.snapshot(other.taskId)), { code: 'ENOENT' });
    assert.equal(tasks.status(locked.taskId).discardedAt, undefined);
    assert.equal(await tasks.maintain(Date.now() + 365 * 24 * 3600_000), undefined);
    assert.deepEqual(tasks.maintenanceIssues, []);
    assert.ok(tasks.status(next.taskId).discardedAt);
    await assert.rejects(tasks.discard(locked.taskId), { code: 'STATE_BUSY' });
  } finally { release(); }
});

test('tracked cleanup preserves its marker if another bridge adopts the task before publication', async t => {
  const f = await fixture(t, 2);
  const original = f.manager();
  const task = await complete(original, await f.project('project'));
  await original.shutdown();
  const checking = f.manager();
  const rival = f.manager();
  const stored = f.store.load().find(entry => entry.record.taskId === task.taskId);
  assert.ok(stored?.project);
  const project = stored.project;
  const spawnedAt = new Date().toISOString();
  const exited = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  assert.equal(exited.status, 0);
  assert.ok(exited.pid > 0);
  upsertProcessCleanupMarkerEntrySync(project, {
    launchId: randomUUID(), taskId: task.taskId, provider: 'agy', pid: exited.pid,
    containment: 'tracked', spawnedAt,
  });
  const marker = readProcessCleanupMarkerSync(project);
  const acquire = StateStore.prototype.acquire;
  let adopted = false;
  t.mock.method(StateStore.prototype, 'acquire', function (this: StateStore, name: string) {
    if (name === `task-${task.taskId}` && !adopted) {
      adopted = true;
      rival.setDeliveryMode(task.taskId, 'messages');
    }
    return acquire.call(this, name);
  });

  await assert.rejects(checking.preview(task.taskId), { code: 'PROCESS_CLEANUP_UNVERIFIED' });
  assert.equal(adopted, true);
  assert.deepEqual(readProcessCleanupMarkerSync(project), marker);
  assert.equal(rival.status(task.taskId).deliveryMode, 'messages');
});

test('native test admission revalidates its source after an unrelated retention discard', { skip: process.platform !== 'linux' }, async t => {
  const f = await fixture(t, 2, 'linux-bwrap');
  const original = f.manager();
  const older = await complete(original, await f.project('older'));
  const source = await complete(original, await f.project('source'));
  const preview = await original.preview(source.taskId);
  await original.shutdown();

  const admitting = f.manager();
  const peer = f.manager();
  const internal = admitting as unknown as CopyOperation & { pump(): void };
  t.mock.method(internal, 'pump', () => {});
  const withProject = internal.withProject.bind(internal);
  let discarded = false;
  internal.withProject = async (project, operation, options) => {
    if (!discarded && options?.cleanupGuard === false && project.copyDirectory === older.copyDirectory) {
      await peer.discard(source.taskId);
      discarded = true;
    }
    return withProject(project, operation, options);
  };

  await assert.rejects(admitting.startTests(source.taskId, preview.sha256, { executable: process.execPath, args: ['-e', ''] }), { code: 'TASK_NOT_READY' });
  assert.equal(discarded, true);
  assert.deepEqual(admitting.list().map(task => task.taskId), [source.taskId]);
  assert.ok(admitting.status(source.taskId).discardedAt);
});

test('retrying a queued inbox message does not acknowledge an unpublished receipt', async t => {
  const f = await fixture(t, 2);
  const tasks = f.manager();
  t.mock.method(tasks as unknown as { pump(): void }, 'pump', () => {});
  const { taskId } = await tasks.run(await f.project('queued'));
  const messageId = randomUUID();
  const submit = () => tasks.sendMessage(taskId, messageId, 'continue after the first turn');
  const save = StateStore.prototype.save;
  let rejectSave = true;
  t.mock.method(StateStore.prototype, 'save', function (this: StateStore, snapshot: Parameters<StateStore['save']>[0]) {
    if (rejectSave && snapshot.record.taskId === taskId && snapshot.record.inbox?.length) {
      throw Object.assign(new Error('inbox snapshot write failed'), { code: 'EIO' });
    }
    return save.call(this, snapshot);
  });

  try {
    await assert.rejects(submit, { code: 'EIO' });
    await assert.rejects(submit, { code: 'EIO' });
    assert.equal(f.store.load()[0]?.record.inbox, undefined);
  } finally {
    rejectSave = false;
  }
  const { receipt } = await submit();
  assert.equal(receipt.state, 'queued');
  assert.deepEqual(f.store.load()[0]?.record.inbox?.map(item => item.receipt), [receipt]);
});

test('cancellation persists its terminal state while a sibling snapshot lock is held', async t => {
  const f = await fixture(t, 3);
  const original = f.manager();
  const options = await f.project('project');
  const sibling = await complete(original, options);
  await original.shutdown();
  const successor = f.manager();
  t.mock.method(successor as unknown as { pump(): void }, 'pump', () => {});
  const next = await successor.resume({ ...options, prompt: 'consult:resume' }, sibling.taskId);
  const retained = f.store.load().find(task => task.record.taskId === sibling.taskId);
  assert.ok(retained && retained.ownerId !== f.store.readTaskOwner(next.taskId)?.ownerId);
  const messageId = randomUUID();
  retained.record.inbox = [{
    messageId, taskId: sibling.taskId, text: 'pending input', receivedAt: new Date().toISOString(),
    receipt: { messageId, taskId: sibling.taskId, state: 'queued' },
  }];
  f.store.save(retained);
  const before = await readFile(f.snapshot(sibling.taskId));
  const release = f.store.acquire(`task-${sibling.taskId}`);
  try {
    let failure: unknown;
    try { await successor.cancel(next.taskId); } catch (error) { failure = error; }
    const saved = f.store.load().find(task => task.record.taskId === next.taskId);
    assert.equal(saved?.record.status, 'cancelled', String(failure));
    assert.equal(failure, undefined);
    assert.equal(saved.record.error?.code, 'TASK_CANCELLED');
    assert.equal(saved.events.filter(event => event.type === 'task.cancelled').length, 1);
    assert.deepEqual(await readFile(f.snapshot(sibling.taskId)), before);
  } finally { release(); }
});

test('lock acquisition retries when the holder releases after EEXIST', async t => {
  const f = await fixture(t, 1);
  const name = `task-${randomUUID()}`;
  const file = path.join(path.dirname(f.snapshot('test')), `${name}.lock`);
  const releaseHolder = f.store.acquire(name);
  const write = fs.writeFileSync;
  let released = false;
  const hook = t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof write>) => {
    try {
      return write(...args);
    } catch (error) {
      if (args[0] === file && (error as NodeJS.ErrnoException).code === 'EEXIST' && !released) {
        releaseHolder();
        released = true;
      }
      throw error;
    }
  });
  syncBuiltinESMExports();
  try {
    const release = f.store.acquire(name);
    try { assert.equal(released, true); } finally { release(); }
    await assert.rejects(readFile(file), { code: 'ENOENT' });
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
    releaseHolder();
  }
});

test('lock acquisition recognizes the live holder after creation finishes', async t => {
  const f = await fixture(t, 1);
  const name = `task-${randomUUID()}`;
  const file = path.join(path.dirname(f.snapshot('test')), `${name}.lock`);
  const token = randomUUID();
  const { ownerPid: pid, ownerStart, ownerPidNamespace } = currentTaskOwner(token);
  const payload = JSON.stringify({ version: 1, pid, ownerStart, ownerPidNamespace, token });
  await writeFile(file, '', { flag: 'wx', mode: 0o600 });
  const stat = fs.lstatSync;
  let published = false;
  const hook = t.mock.method(fs, 'lstatSync', ((...args: Parameters<typeof stat>) => {
    const observed = stat(...args);
    if (args[0] === file && Number(observed?.size) === 0 && !published) {
      fs.writeFileSync(file, payload);
      published = true;
    }
    return observed;
  }) as typeof stat);
  syncBuiltinESMExports();
  try {
    assert.throws(() => {
      const release = f.store.acquire(name);
      release();
    }, StateLockContention);
    assert.equal(published, true);
    assert.equal(await readFile(file, 'utf8'), payload);
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
});

const unverifiableLockRecord = '{"version":1,"pid":';

async function withUnverifiableLock(t: TestContext, lockFile: string, operation: () => Promise<void>) {
  const write = fs.writeFileSync;
  let published = false;
  const hook = t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof write>) => {
    if (args[0] === lockFile && !published) {
      write(lockFile, unverifiableLockRecord, { flag: 'wx', mode: 0o600 });
      published = true;
    }
    return write(...args);
  });
  syncBuiltinESMExports();
  try {
    await operation();
    assert.equal(published, true);
    assert.equal(await readFile(lockFile, 'utf8'), unverifiableLockRecord);
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
    if (published) await rm(lockFile, { force: true });
  }
}

test('startup defers interrupted recovery while its snapshot lock cannot be verified', async t => {
  const f = await fixture(t, 3);
  const original = f.manager();
  const interrupted = await complete(original, await f.project('interrupted'));
  const unaffected = await complete(original, await f.project('unaffected'));
  await original.shutdown();

  const stored = f.store.load().find(task => task.record.taskId === interrupted.taskId);
  assert.ok(stored);
  f.store.save({ ...stored, record: { ...stored.record, status: 'running', pid: undefined, completedAt: undefined } });
  const before = await readFile(f.snapshot(interrupted.taskId));
  const lockFile = path.join(path.dirname(f.snapshot(interrupted.taskId)), `task-${interrupted.taskId}.lock`);
  let restarting!: TaskManager;
  await withUnverifiableLock(t, lockFile, async () => {
    restarting = f.manager();
    assert.equal(await readFile(lockFile, 'utf8'), unverifiableLockRecord);
    assert.deepEqual(restarting.configurationIssues, []);
    assert.equal(restarting.status(unaffected.taskId).status, 'completed');
    assert.equal(restarting.status(interrupted.taskId).status, 'running');
    assert.deepEqual(await readFile(f.snapshot(interrupted.taskId)), before);
  });
  assert.equal(restarting.status(interrupted.taskId).error?.code, 'SERVER_RESTARTED');
  const saved = f.store.load().find(task => task.record.taskId === interrupted.taskId);
  assert.equal(saved?.record.status, 'failed');
  assert.equal(saved.events.filter(event => event.type === 'task.failed').length, 1);
});

async function withUnverifiableCopyLock(t: TestContext, lockFile: string, operation: () => Promise<void>) {
  const link = fs.linkSync;
  let published = false;
  const hook = t.mock.method(fs, 'linkSync', (source: fs.PathLike, destination: fs.PathLike) => {
    // Copy locks publish by linking a fully written record into the final path.
    if (destination === lockFile && !published) {
      fs.writeFileSync(lockFile, unverifiableLockRecord, { flag: 'wx', mode: 0o600 });
      published = true;
    }
    return link(source, destination);
  });
  syncBuiltinESMExports();
  try {
    await operation();
    assert.equal(published, true);
    assert.equal(await readFile(lockFile, 'utf8'), unverifiableLockRecord);
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
    if (published) await rm(lockFile, { force: true });
  }
}

test('retention evicts another candidate when the first copy lock cannot be verified', async t => {
  const f = await fixture(t, 3);
  const tasks = f.manager();
  const options = await f.project('locked');
  const first = await complete(tasks, options);
  const resumed = await tasks.resume({ ...options, prompt: 'consult:resume' }, first.taskId);
  const sibling = await waitForTask(tasks, resumed.taskId);
  assert.equal(sibling.status, 'completed');
  assert.equal(sibling.copyDirectory, first.copyDirectory);
  const other = await complete(tasks, await f.project('other'));
  const before = await readFile(f.snapshot(first.taskId));
  const lockFile = path.join(path.dirname(f.snapshot(first.taskId)), `${copyLockName(first.copyDirectory!)}.lock`);

  await withUnverifiableCopyLock(t, lockFile, async () => {
    const next = await complete(tasks, await f.project('next'));
    await assert.rejects(readFile(f.snapshot(other.taskId)), { code: 'ENOENT' });
    assert.equal(tasks.status(next.taskId).status, 'completed');
    assert.equal(tasks.status(resumed.taskId).discardedAt, undefined);
    assert.deepEqual(await readFile(f.snapshot(first.taskId)), before);
  });
});

test('maintenance discards another copy when the first copy lock cannot be verified', async t => {
  const f = await fixture(t, 3);
  const tasks = f.manager();
  const locked = await complete(tasks, await f.project('locked'));
  const other = await complete(tasks, await f.project('other'));
  const before = await readFile(f.snapshot(locked.taskId));
  const lockFile = path.join(path.dirname(f.snapshot(locked.taskId)), `${copyLockName(locked.copyDirectory!)}.lock`);

  await withUnverifiableCopyLock(t, lockFile, async () => {
    assert.equal(await tasks.maintain(Date.now() + 365 * 24 * 3600_000), undefined);
    assert.deepEqual(tasks.maintenanceIssues, []);
    assert.ok(tasks.status(other.taskId).discardedAt);
    await assert.rejects(tasks.discard(locked.taskId), { code: 'STATE_BUSY' });
    assert.deepEqual(await readFile(f.snapshot(locked.taskId)), before);
  });
});
