import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { ensureAgentGuard } from '../src/agent-config.js';
import { CliAdapter } from '../src/cli-adapter.js';
import { loadConfig } from '../src/config.js';
import { prepareCraft } from '../src/craft.js';
import type { ExecutionAdapter } from '../src/execution-contract.js';
import { git } from '../src/host-git.js';
import { createProjectCopy, PROCESS_CLEANUP_MARKER_NAME, readProcessCleanupMarkerSync, upsertProcessCleanupMarkerEntrySync } from '../src/isolation.js';
import * as processTree from '../src/process-tree.js';
import { copyLockName, StateStore } from '../src/state-store.js';
import { TaskManager } from '../src/task-manager.js';
import type { TaskRecord } from '../src/types.js';
import { archiveTaskCheckpoint } from '../src/workspace-archive.js';
import { canonicalWorkspacePaths, readWorkspaceMetadata, writeWorkspaceMetadata } from '../src/workspace-paths.js';
import { waitForTask } from './wait-for-task.js';

const OLD_BOOT = '11111111-1111-4111-8111-111111111111';
const NEW_BOOT = '22222222-2222-4222-8222-222222222222';
const OLD_START = `${OLD_BOOT}:123`;
const unverified = { code: 'PROCESS_CLEANUP_UNVERIFIED' };
const outsideLinux = process.platform !== 'linux';
const linuxFixture = { skip: outsideLinux && 'Synthetic OpenCode write workspace fixtures require Linux' };
const linuxProc = { skip: outsideLinux && 'Requires Linux /proc process identities' };
const { BOOT_UNAVAILABLE_START, currentTaskOwner, readBootId, readProcessStart } = processTree;

const executor: ExecutionAdapter = {
  identity: { id: 'fixture-opencode', provider: 'opencode', version: '3' },
  capabilities: { write: 'supported', resume: 'supported' },
  async execute(request) {
    return {
      taskId: request.taskId,
      status: 'completed',
      session: request.session ?? { id: 'fixture-session' },
      response: 'Finished the fixture turn.',
    };
  },
};

function createCraftSnapshot(root: string): string {
  const directory = path.join(root, 'craft');
  const skills = ['anti-ai-code', 'anti-ai-security'];
  const files = skills.map(name => {
    const relative = `skills/${name}/SKILL.md`;
    const target = path.join(directory, relative);
    const content = `---\nname: ${name}\ndescription: Test definition.\n---\nFixture skill.\n`;
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
    return { path: relative, bytes: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex'), mediaType: 'text/markdown' };
  });
  writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify({
    schemaVersion: 1, origin: 'https://github.com/Zythenth/anti-ai-craft', revision: 'a'.repeat(40), version: '0.0.1', skills, files,
  }));
  return directory;
}

interface FixtureOptions {
  platform?: NodeJS.Platform;
  bootId?: () => string | undefined;
  start?: string;
  pid?: number;
  containment?: 'contained' | 'tracked';
  foreignOwner?: boolean;
  processContainerPending?: boolean;
  archived?: boolean;
  retentionLimit?: number;
}

async function fixture(t: TestContext, options: FixtureOptions = {}) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'bg-cleanup-reboot-')));
  const homeSettings = ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME'].map(key => [key, process.env[key]] as const);
  let manager: TaskManager | undefined;
  t.after(async () => {
    try { await manager?.shutdown(); }
    finally {
      for (const [key, value] of homeSettings) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
  for (const [key] of homeSettings) process.env[key] = root;
  const workingDirectory = path.join(root, 'repo');
  const stateDirectory = path.join(root, 'state');
  await git(root, ['-c', 'init.templateDir=', 'init', '--quiet', workingDirectory]);
  writeFileSync(path.join(workingDirectory, 'README.md'), 'baseline\n');
  await git(workingDirectory, ['add', 'README.md']);
  const config = loadConfig({
    BRIDGE_STATE_DIRECTORY: stateDirectory,
    BRIDGE_WINDOWS_NODE_CACHE_DIRECTORY: path.join(root, 'windows-runtimes'),
    BRIDGE_ANTI_AI_CRAFT_DIRECTORY: createCraftSnapshot(root),
    BRIDGE_TEST_EXECUTOR: 'agy',
    MAX_RETAINED_TASKS: String(options.retentionLimit ?? 100),
  });
  const store = new StateStore(stateDirectory);
  const runtimeOptions = {
    agyProjectsDirectory: path.join(root, 'agy-projects'),
    linuxBwrapDetection: { available: false, reason: 'unsupported-platform' },
    platform: options.platform ?? ('linux' as const),
    bootId: options.bootId ?? (() => NEW_BOOT),
  };
  const tasks = new TaskManager(new CliAdapter(config), config, executor, runtimeOptions);
  manager = tasks;
  assert.equal(tasks.isStateDirectoryUsable(), true);
  const taskId = randomUUID();
  const lineageId = randomUUID();
  const craft = await prepareCraft(config);
  const project = await createProjectCopy(workingDirectory, undefined, undefined, config, craft.permanent, undefined, {
    stateDirectory, taskId, lineageId,
  });
  await ensureAgentGuard(project, 'write');
  writeFileSync(path.join(project.copyDirectory, 'README.md'), 'interrupted edit\n');
  if (options.archived) {
    const manifest = await archiveTaskCheckpoint({ stateDirectory, taskId, lineageId, mode: 'write', project });
    project.archiveSha256 = manifest.manifestSha256;
    project.archivedAt = manifest.archivedAt;
    const { metadataPath } = canonicalWorkspacePaths(stateDirectory, workingDirectory);
    const meta = readWorkspaceMetadata(metadataPath);
    assert.ok(meta);
    writeWorkspaceMetadata(metadataPath, { ...meta, currentTaskId: undefined, currentLineageId: undefined });
  }
  const spawnedAt = new Date().toISOString();
  const pid = options.pid ?? 2_147_483_647;
  const start = options.start ?? OLD_START;
  const containment = options.containment ?? 'contained';
  const prompt = 'Interrupted fixture turn';
  const record: TaskRecord = {
    taskId, pid, workingDirectory, prompt, mode: 'write', status: 'failed', createdAt: spawnedAt,
    startedAt: spawnedAt, completedAt: spawnedAt, sessionId: 'fixture-session',
    error: { code: 'SERVER_RESTARTED', message: 'Previous execution was interrupted' },
    copyDirectory: project.copyDirectory, includedFiles: project.includedFiles, providedSkills: project.providedSkills,
    execution: {
      provider: 'opencode', adapterId: executor.identity.id, adapterVersion: executor.identity.version,
      requested: { model: null, effort: null }, observed: { model: null, status: 'not-observable' },
    },
    processCleanup: { verified: false, spawnedAt, checkedAt: spawnedAt, remaining: 1, containment, start },
  };
  store.save({
    ...(options.foreignOwner ? currentTaskOwner(randomUUID()) : tasks['taskOwner']),
    record, project, events: [], cursor: 0,
    options: {
      workingDirectory, prompt, mode: 'write', provider: 'opencode', craft: craft.selection,
      ...(options.processContainerPending ? { processContainerSpawnedAt: spawnedAt } : {}),
    },
  });
  upsertProcessCleanupMarkerEntrySync(project, { launchId: randomUUID(), taskId, provider: 'opencode', pid, spawnedAt, containment, start });
  const markerPath = path.join(project.gitDirectory, PROCESS_CLEANUP_MARKER_NAME);
  const markerBefore = readFileSync(markerPath, 'utf8');
  assert.equal(tasks.status(taskId).processCleanup?.verified, false);
  const freshRun = () => tasks.run({ prompt: 'Start a new turn on the same root', workingDirectory });
  const resume = () => tasks.resume({ prompt: 'Continue the interrupted turn', workingDirectory }, taskId);
  const preview = () => tasks.preview(taskId);
  const discard = () => tasks.discard(taskId);
  const saved = () => store.load().find(task => task.record.taskId === taskId);
  return { taskId, project, markerPath, markerBefore, tasks, store, freshRun, resume, preview, discard, saved };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function assertReleased(f: Fixture): void {
  assert.equal(existsSync(f.markerPath), false);
  const retained = f.saved();
  assert.equal(retained?.record.processCleanup?.verified, true);
  assert.equal(retained?.record.processCleanup?.remaining, 0);
  assert.deepEqual(retained?.events.filter(event => event.type === 'process.cleanup').map(event => event.data), [{
    verified: true, reason: 'boot-id-changed', recordedBootId: OLD_BOOT, currentBootId: NEW_BOOT,
  }]);
}

function assertStillBlocked(f: Fixture): void {
  assert.equal(readFileSync(f.markerPath, 'utf8'), f.markerBefore);
  assert.equal(f.saved()?.record.processCleanup?.verified, false);
  assert.ok(f.saved()?.project);
}

async function assertNewTurn(f: Fixture): Promise<void> {
  const queued = await f.freshRun();
  const completed = await waitForTask(f.tasks, queued.taskId);
  assert.equal(completed.status, 'completed', JSON.stringify(completed.error));
  assert.equal(completed.copyDirectory, f.project.copyDirectory);
  assert.equal(existsSync(f.markerPath), false);
}

async function assertRefused(f: Fixture, operation: 'preview' | 'resume' | 'discard'): Promise<void> {
  await assert.rejects(f[operation], unverified);
  assertStillBlocked(f);
  await assert.rejects(f.freshRun, unverified);
  assertStillBlocked(f);
}

async function liveLinuxLaunch(t: TestContext) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  await once(child, 'spawn');
  const exited = once(child, 'exit');
  t.after(async () => {
    child.kill();
    await exited;
  });
  const pid = child.pid;
  const boot = readBootId();
  assert.ok(pid && boot);
  const ticks = readProcessStart(pid);
  assert.ok(ticks);
  return { pid, boot, ticks, child };
}

test('launchEndedByReboot requires Linux and two different valid boot IDs', () => {
  assert.ok('launchEndedByReboot' in processTree && typeof processTree.launchEndedByReboot === 'function');
  const { launchEndedByReboot } = processTree;
  const check = (start: string | undefined, bootId: string | undefined, platform: NodeJS.Platform = 'linux') =>
    launchEndedByReboot(start, { platform, bootId: () => bootId });
  assert.equal(check(OLD_START, NEW_BOOT), true);
  assert.equal(check(OLD_START, OLD_BOOT), false);
  assert.equal(check(OLD_START, undefined), false);
  assert.equal(check(OLD_START, 'invalid-boot'), false);
  assert.equal(check(OLD_START, NEW_BOOT, 'win32'), false);
  assert.equal(check(OLD_START, NEW_BOOT, 'darwin'), false);
  for (const start of [undefined, '123', BOOT_UNAVAILABLE_START, 'bad-boot:123', `${OLD_BOOT}:`, `${OLD_BOOT}:-1`, `${OLD_BOOT}:1.2`]) {
    assert.equal(check(start, NEW_BOOT), false, String(start));
  }
});

test('launchEndedByReboot defaults to the host platform', () => {
  assert.equal(processTree.launchEndedByReboot(OLD_START, { bootId: () => NEW_BOOT }), process.platform === 'linux');
});

test('preview releases the live copy after a proven reboot', linuxFixture, async t => {
  const f = await fixture(t);
  assert.match((await f.preview()).patch ?? '', /\+interrupted edit/);
  assertReleased(f);
  await assertNewTurn(f);
});

test('preview releases an archived copy after a proven reboot', linuxFixture, async t => {
  const f = await fixture(t, { archived: true });
  assert.match((await f.preview()).patch ?? '', /\+interrupted edit/);
  assertReleased(f);
  await assertNewTurn(f);
});

test('resume releases the copy after a proven reboot', linuxFixture, async t => {
  const f = await fixture(t);
  const queued = await f.resume();
  const completed = await waitForTask(f.tasks, queued.taskId);
  assert.equal(completed.status, 'completed', JSON.stringify(completed.error));
  assert.equal(completed.sessionId, 'fixture-session');
  assert.equal(completed.copyDirectory, f.project.copyDirectory);
  assertReleased(f);
  await assertNewTurn(f);
});

test('discard releases the copy after a proven reboot', linuxFixture, async t => {
  const f = await fixture(t);
  assert.ok((await f.discard()).discardedAt);
  assert.equal(existsSync(f.project.copyDirectory), false);
  assertReleased(f);
  await assertNewTurn(f);
});

test('archived preview leaves cleanup unchanged while the copy or snapshot lock is held', linuxFixture, async t => {
  const f = await fixture(t, { archived: true });
  for (const lock of [copyLockName(f.project.copyDirectory), `task-${f.taskId}`]) {
    const release = f.store.acquire(lock);
    try {
      await assert.rejects(f.preview, unverified);
      assertStillBlocked(f);
    } finally { release(); }
  }
  assert.ok((await f.preview()).sha256);
  assertReleased(f);
});

test('a reboot releases only matching marker entries for the task', linuxFixture, async t => {
  const f = await fixture(t);
  const [matching] = readProcessCleanupMarkerSync(f.project)!.entries;
  assert.ok(matching);
  const differentStart = { ...matching, launchId: randomUUID(), start: `${OLD_BOOT}:999` };
  const differentTask = { ...matching, launchId: randomUUID(), taskId: randomUUID() };
  upsertProcessCleanupMarkerEntrySync(f.project, differentStart);
  upsertProcessCleanupMarkerEntrySync(f.project, differentTask);
  await assert.rejects(f.discard, unverified);
  assert.deepEqual(readProcessCleanupMarkerSync(f.project)?.entries, [differentStart, differentTask]);
  assert.equal(f.saved()?.record.processCleanup?.verified, true);
  await assert.rejects(f.freshRun, unverified);
});

for (const operation of ['preview', 'resume', 'discard'] as const) {
  test(`${operation} refuses a live contained launch on the same boot`, linuxProc, async t => {
    const { pid, boot, ticks, child } = await liveLinuxLaunch(t);
    const f = await fixture(t, { pid, bootId: () => boot, start: `${boot}:${ticks}` });
    await assertRefused(f, operation);
    assert.equal(child.signalCode, null);
    assert.equal(readProcessStart(pid), ticks);
  });

  test(`${operation} refuses when the current boot ID is unreadable`, linuxFixture, async t => {
    await assertRefused(await fixture(t, { bootId: () => undefined }), operation);
  });
}

test('discard refuses a reused root PID on the same boot', linuxProc, async t => {
  const { pid, boot, ticks } = await liveLinuxLaunch(t);
  const f = await fixture(t, { pid, bootId: () => boot, start: `${boot}:${BigInt(ticks) + 1n}` });
  await assertRefused(f, 'discard');
  assert.equal(readProcessStart(pid), ticks);
});

test('discard refuses an absent root and process group on the same boot', linuxProc, async t => {
  const boot = readBootId();
  const child = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  assert.ok(boot && child.pid && child.status === 0);
  assert.equal(readProcessStart(child.pid), undefined);
  assert.throws(() => process.kill(-child.pid, 0), { code: 'ESRCH' });
  await assertRefused(await fixture(t, { pid: child.pid, bootId: () => boot, start: `${boot}:123` }), 'discard');
});

const refusalCases: ReadonlyArray<[string, FixtureOptions]> = [
  ['a start containing only ticks', { start: '123' }],
  ['the boot-unavailable start sentinel', { start: BOOT_UNAVAILABLE_START }],
  ['a task owned by another server', { foreignOwner: true }],
  ['pending ProcessContainer cleanup', { processContainerPending: true }],
  ['a contained task on win32', { platform: 'win32' }],
  ['a contained task on darwin', { platform: 'darwin' }],
];

for (const [reason, options] of refusalCases) {
  test(`discard refuses ${reason}`, linuxFixture, async t => {
    await assertRefused(await fixture(t, options), 'discard');
  });
}

const afterRetention = () => Date.now() + 365 * 24 * 3600_000;

test('retention cleanup discards a contained task after a proven reboot', linuxFixture, async t => {
  const f = await fixture(t);
  assert.deepEqual((await f.tasks.cleanup(afterRetention())).discardedTaskIds, [f.taskId]);
  assert.ok(f.saved()?.record.discardedAt);
  assertReleased(f);
  await assertNewTurn(f);
});

test('retention cleanup keeps a contained task on the same boot', linuxFixture, async t => {
  const f = await fixture(t, { bootId: () => OLD_BOOT });
  assert.deepEqual((await f.tasks.cleanup(afterRetention())).discardedTaskIds, []);
  assertStillBlocked(f);
  await assert.rejects(f.freshRun, unverified);
});

test('retention eviction frees a slot after a proven reboot', linuxFixture, async t => {
  const f = await fixture(t, { retentionLimit: 1 });
  await assertNewTurn(f);
  assert.equal(f.saved(), undefined);
});

test('retention eviction keeps a contained task on the same boot', linuxFixture, async t => {
  const f = await fixture(t, { retentionLimit: 1, bootId: () => OLD_BOOT });
  await assert.rejects(f.freshRun, { code: 'QUEUE_FULL', message: /unconfirmed process cleanup/ });
  assertStillBlocked(f);
  await assert.rejects(f.preview, unverified);
});

test('tracked cleanup still reconciles a reused root PID on the same boot', linuxProc, async t => {
  const { pid, boot, ticks } = await liveLinuxLaunch(t);
  const f = await fixture(t, {
    pid, start: `${boot}:${BigInt(ticks) + 1n}`, containment: 'tracked',
    bootId: () => { throw new Error('Tracked cleanup must use process reconciliation'); },
  });
  assert.ok((await f.discard()).discardedAt);
  assert.equal(f.saved()?.record.processCleanup?.verified, true);
  assert.equal(f.saved()?.events.some(event => event.type === 'process.cleanup'), false);
  assert.equal(existsSync(f.markerPath), false);
  assert.equal(readProcessStart(pid), ticks);
});
