import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildAgentGuardFiles, ensureAgentGuard } from '../src/agent-config.js';
import { resolveAgentPolicy } from '../src/agent-policy.js';
import { CliAdapter } from '../src/cli-adapter.js';
import { loadConfig } from '../src/config.js';
import { prepareCraft } from '../src/craft.js';
import { createProjectCopy, stageProjectExecutionPolicy } from '../src/isolation.js';
import { StateStore, copyLockName, type StoredTask } from '../src/state-store.js';
import { TaskManager } from '../src/task-manager.js';
import type { TaskRecord } from '../src/types.js';
import { archiveDirectoryFor, archiveTaskCheckpoint, loadVerifiedTaskArchive } from '../src/workspace-archive.js';
import { canonicalWorkspacePaths, ensureFixedWorkspaceLpacPermissions, verifyFixedWorkspaceLpacPermissions, workspaceKey, writeWorkspaceMetadata } from '../src/workspace-paths.js';
import { waitForTask } from './wait-for-task.js';

async function legacyFixture(t: TestContext, withReceipt: boolean) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fixed-copy-migration-')));
  const source = path.join(root, 'Project Name');
  const state = path.join(root, 'state');
  const registry = path.join(root, 'fixture-registry');
  const managers: TaskManager[] = [];
  t.after(async () => {
    for (const manager of managers) await manager.shutdown();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await mkdir(source);
  await mkdir(state);
  execFileSync('git', ['init', '--quiet'], { cwd: source });
  await writeFile(path.join(source, 'source.txt'), 'original\n');
  const config = loadConfig({ AGY_PATH: process.execPath, BRIDGE_STATE_DIRECTORY: state, BRIDGE_TEST_EXECUTOR: 'agy' });
  const cli = path.join(root, 'fixture-cli.mjs');
  await writeFile(cli, `
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.2.11'); process.exit(0); }
if (args.includes('--help')) {
  console.log('--input-format stream-json --output-format stream-json --sandbox --add-dir --conversation --new-project --json-schema --mode accept-edits plan models');
  process.exit(0);
}
if (args.includes('models')) { console.log('mock-pro Mock Pro'); process.exit(0); }
for await (const chunk of process.stdin) { void chunk; }
const id = args.includes('--conversation') ? args[args.indexOf('--conversation') + 1] : 'new-conversation';
if (existsSync('.agents/bridge-execution-hook.mjs')) {
  execFileSync(process.execPath, ['bridge-execution-hook.mjs'], {
    cwd: '.agents', input: JSON.stringify({ toolCall: { name: 'finish', args: {} }, workspacePaths: [process.cwd()], conversationId: id }),
  });
}
console.log(JSON.stringify({ event: 'init', conversation_id: id, init: {} }));
console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id: id, response: 'Fixture done' } }));
`);
  const manager = () => {
    const tasks = new TaskManager(new CliAdapter(config, [cli]), config, undefined, {
      agyProjectsDirectory: registry, linuxBwrapDetection: { available: false, code: 'LINUX_BWRAP_MISSING' },
    });
    managers.push(tasks);
    return tasks;
  };
  const rootKey = workspaceKey(source);
  const parent = path.join(state, 'workspaces', rootKey);
  const legacy = path.join(parent, 'copy');
  const named = path.join(parent, `project-name-${rootKey.slice(0, 16)}`);
  const metadataPath = path.join(parent, 'workspace.json');
  const taskId = randomUUID();
  const lineageId = randomUUID();
  const craft = await prepareCraft(config);
  await mkdir(parent, { recursive: true });
  // Assemble the old layout using normal baseline, guard, policy and archive writers.
  const project = await createProjectCopy(source, undefined, undefined, config, craft.permanent);
  const baseline = path.join(parent, 'baseline');
  await rename(project.copyDirectory, legacy);
  await rename(project.gitDirectory, baseline);
  Object.assign(project, { copyDirectory: legacy, gitDirectory: baseline, workspaceStateDirectory: state, lineageId });
  const updatedAt = new Date().toISOString();
  writeWorkspaceMetadata(metadataPath, { version: 1, sourceDirectory: source, rootKey, currentTaskId: taskId, currentLineageId: lineageId, updatedAt });
  await writeFile(path.join(legacy, 'source.txt'), 'checkpoint edit\n');
  const sessionId = 'retained-conversation';
  const agentPolicy = withReceipt ? resolveAgentPolicy({ allowedTools: ['finish'] }, config.allowedAgyTools, config.mcpCatalog, 'write', taskId) : undefined;
  if (agentPolicy) {
    await stageProjectExecutionPolicy(project, { policy: agentPolicy, stateDirectory: state, catalog: config.mcpCatalog, executionId: taskId }, config);
    execFileSync(process.execPath, ['bridge-execution-hook.mjs'], {
      cwd: path.join(legacy, '.agents'),
      input: JSON.stringify({ toolCall: { name: 'finish', args: {} }, workspacePaths: [legacy], conversationId: sessionId }),
    });
  } else {
    await ensureAgentGuard(project, 'write');
  }
  const manifest = await archiveTaskCheckpoint({ stateDirectory: state, taskId, lineageId, mode: 'write', project });
  project.archiveSha256 = manifest.manifestSha256;
  project.archivedAt = manifest.archivedAt;
  const prompt = 'Inspect the fixture.';
  const record: TaskRecord = {
    taskId, status: 'completed', mode: 'write', prompt, workingDirectory: source, copyDirectory: legacy, sessionId,
    agentPolicy, providedSkills: project.providedSkills, createdAt: updatedAt, completedAt: updatedAt,
  };
  const store = new StateStore(state);
  store.save({ record, options: { prompt, workingDirectory: source, mode: 'write', craft: craft.selection, agentPolicy },
    project, ownerPid: process.pid, events: [], cursor: 0 });
  const run = (tasks: TaskManager) => tasks.run({ workingDirectory: source, prompt });
  const resume = (tasks: TaskManager) => tasks.resume({ workingDirectory: source, prompt }, taskId);
  const complete = async (tasks: TaskManager, submitted: Promise<TaskRecord>) => {
    const finished = await waitForTask(tasks, (await submitted).taskId);
    assert.equal(finished.status, 'completed', JSON.stringify(finished.error));
    return finished;
  };
  return { state, source, legacy, named, store, taskId, sessionId, project, manifest, manager, complete, run, resume };
}

test('fixed copy migration preserves the directory, immutable archive and receipt across cold restart', { skip: process.platform === 'win32' }, async t => {
  const f = await legacyFixture(t, true);
  const archived = archiveDirectoryFor(f.state, f.taskId);
  const evidence = ['manifest.json', 'patch.diff', 'receipt.jsonl'].map(name => path.join(archived, name));
  evidence.push(f.project.executionPolicy!.receiptPath);
  const before = await Promise.all(evidence.map(file => readFile(file)));
  assert.ok(before[2]!.length > 0);
  assert.deepEqual(before[2], before[3]);
  const oldIdentity = await stat(f.legacy, { bigint: true });
  await writeFile(path.join(f.legacy, 'stale-build.tmp'), 'discard on preparation');
  const tasks = f.manager();
  assert.match((await tasks.preview(f.taskId)).patch!, /checkpoint edit/);
  const release = f.store.acquire(copyLockName(f.legacy));
  try {
    await assert.rejects(f.run(tasks), { code: 'STATE_BUSY' });
    assert.equal((await stat(f.legacy, { bigint: true })).ino, oldIdentity.ino);
  } finally { release(); }
  const fresh = await f.complete(tasks, f.run(tasks));
  assert.equal(fresh.copyDirectory, f.named);
  assert.equal((await stat(f.named, { bigint: true })).ino, oldIdentity.ino);
  await assert.rejects(stat(f.legacy), { code: 'ENOENT' });
  await assert.rejects(stat(path.join(f.named, 'stale-build.tmp')), { code: 'ENOENT' });
  await tasks.shutdown();

  const cold = f.manager();
  assert.equal(cold.status(f.taskId).copyDirectory, f.named);
  assert.equal((await cold.preview(f.taskId)).sha256, f.manifest.patchSha256);
  const resumed = await waitForTask(cold, (await f.resume(cold)).taskId);
  assert.equal(resumed.status, 'failed');
  assert.equal(resumed.error?.code, 'CRAFT_REQUIRED');
  assert.equal(cold.readEvents(resumed.taskId).events.some(event => event.type === 'process.started'), false);
  assert.equal(resumed.copyDirectory, f.named);
  assert.equal(resumed.sessionId, f.sessionId);
  assert.equal(await readFile(path.join(f.named, 'source.txt'), 'utf8'), 'checkpoint edit\n');
  assert.equal(await readFile(path.join(f.source, 'source.txt'), 'utf8'), 'original\n');
  assert.deepEqual(await Promise.all(evidence.map(file => readFile(file))), before);
});

test('moving the live fixed copy updates its verified guard before a resumed turn', { skip: process.platform === 'win32' }, async t => {
  const f = await legacyFixture(t, false);
  const tasks = f.manager();
  const resumed = await f.complete(tasks, f.resume(tasks));
  assert.equal(resumed.copyDirectory, f.named);
  assert.equal(resumed.sessionId, f.sessionId);
  assert.equal(await readFile(path.join(f.named, 'source.txt'), 'utf8'), 'checkpoint edit\n');
  for (const guard of buildAgentGuardFiles(f.named, f.named, 'write')) {
    assert.equal(await readFile(path.join(f.named, guard.path), 'utf8'), guard.content);
  }
});

test('fixed copy migration refuses to overwrite an occupied destination', { skip: process.platform === 'win32' }, async t => {
  const f = await legacyFixture(t, false);
  await mkdir(f.named);
  await writeFile(path.join(f.named, 'other.txt'), 'untouched\n');
  const tasks = f.manager();
  await assert.rejects(f.run(tasks), { code: 'TASK_NOT_READY' });
  assert.equal(await readFile(path.join(f.legacy, 'source.txt'), 'utf8'), 'checkpoint edit\n');
  assert.equal(await readFile(path.join(f.named, 'other.txt'), 'utf8'), 'untouched\n');
});

test('fixed copy migration retains the Windows permission pin at the new pathname', async t => {
  const f = await legacyFixture(t, false);
  const workspace = canonicalWorkspacePaths(f.state, f.source);
  const runIcacls = async ([directory]: string[]) => ({ stdout: `${directory} NT AUTHORITY\\SYSTEM:(OI)(CI)(F)\n`, stderr: '' });
  const options = { platform: 'win32' as const, runIcacls };
  await ensureFixedWorkspaceLpacPermissions({ ...workspace, copyDirectory: f.legacy }, f.source, options);
  await rename(f.legacy, f.named);
  await verifyFixedWorkspaceLpacPermissions(f.named, f.state, options);
  await assert.rejects(verifyFixedWorkspaceLpacPermissions(f.named, f.state, {
    platform: 'win32',
    runIcacls: async () => ({ stdout: `${f.named} NT AUTHORITY\\SYSTEM:(OI)(CI)(RX)\n`, stderr: '' }),
  }), { code: 'WINDOWS_LPAC_PERMISSIONS_INVALID' });
});

test('direct resume recovers an interrupted live legacy checkpoint before moving it', { skip: process.platform === 'win32' }, async t => {
  const f = await legacyFixture(t, true);
  const archivePath = archiveDirectoryFor(f.state, f.taskId);
  const savedArchive = `${archivePath}-fixture-original`;
  await rename(archivePath, savedArchive);
  const snapshot = f.store.load().find(item => item.record.taskId === f.taskId)!;
  const exited = spawnSync(process.execPath, ['-e', ''], { timeout: 5000, windowsHide: true });
  assert.equal(exited.status, 0);
  assert.ok(exited.pid);
  snapshot.ownerPid = exited.pid;
  snapshot.record.status = 'running';
  delete snapshot.record.completedAt;
  delete snapshot.project!.archivedAt;
  delete snapshot.project!.archiveSha256;
  f.store.save(snapshot);

  const tasks = f.manager();
  assert.equal(tasks.status(f.taskId).error?.code, 'SERVER_RESTARTED');
  assert.equal((await stat(f.legacy)).isDirectory(), true);
  await assert.rejects(stat(archivePath), { code: 'ENOENT' });
  const resumed = await waitForTask(tasks, (await f.resume(tasks)).taskId);
  assert.equal(resumed.status, 'failed');
  assert.equal(resumed.error?.code, 'CRAFT_REQUIRED');
  assert.equal(tasks.readEvents(resumed.taskId).events.some(event => event.type === 'process.started'), false);
  assert.equal(resumed.copyDirectory, f.named);
  assert.equal(resumed.sessionId, f.sessionId);
  assert.equal(await readFile(path.join(f.named, 'source.txt'), 'utf8'), 'checkpoint edit\n');
  await assert.rejects(stat(f.legacy), { code: 'ENOENT' });
  const recovered = await loadVerifiedTaskArchive(f.state, f.taskId, { verifyAllBlobs: true });
  assert.equal(recovered.manifest.copyDirectory, f.legacy);
  assert.equal(recovered.manifest.patchSha256, f.manifest.patchSha256);
  for (const name of ['patch.diff', 'receipt.jsonl']) {
    assert.deepEqual(await readFile(path.join(archivePath, name)), await readFile(path.join(savedArchive, name)));
  }
  const manifest = await readFile(path.join(archivePath, 'manifest.json'));
  await tasks.shutdown();
  const cold = f.manager();
  assert.equal((await cold.preview(f.taskId)).sha256, f.manifest.patchSha256);
  assert.deepEqual(await readFile(path.join(archivePath, 'manifest.json')), manifest);
});

test('a missing fixed copy does not hide retained legacy cleanup or checkpoint blockers', { skip: process.platform === 'win32' }, async t => {
  for (const condition of ['unverified cleanup', 'unarchived checkpoint', 'nonterminal record'] as const) {
    await t.test(condition, async t => {
      const f = await legacyFixture(t, false);
      const retained = f.store.load().find(item => item.record.taskId === f.taskId)!;
      if (condition === 'unverified cleanup') {
        retained.record.processCleanup = {
          verified: false, remaining: 0, containment: 'none',
          spawnedAt: retained.record.createdAt, checkedAt: retained.record.createdAt,
        };
      } else if (condition === 'unarchived checkpoint') {
        await rename(archiveDirectoryFor(f.state, f.taskId), path.join(f.state, 'held-archive'));
        delete retained.project!.archiveSha256;
        delete retained.project!.archivedAt;
      } else {
        retained.record.status = 'running';
      }
      f.store.save(retained);
      await rename(f.legacy, path.join(f.state, 'held-copy'));
      await rename(f.project.gitDirectory, path.join(f.state, 'held-baseline'));
      const tasks = f.manager();
      const code = condition === 'unverified cleanup' ? 'PROCESS_CLEANUP_UNVERIFIED' : 'TASK_NOT_READY';
      if (condition === 'nonterminal record') {
        const launched = await f.run(tasks);
        const ended = await waitForTask(tasks, launched.taskId);
        assert.equal(ended.error?.code, code);
      } else {
        await assert.rejects(f.run(tasks), { code });
      }
      await assert.rejects(stat(f.named), { code: 'ENOENT' });
      assert.equal(await readFile(path.join(f.state, 'held-copy', 'source.txt'), 'utf8'), 'checkpoint edit\n');
    });
  }
});

test('Windows retry chain matches a legacy record-only path to its named checkpoint', async t => {
  const f = await legacyFixture(t, false);
  const checkpoint = f.store.load().find(item => item.record.taskId === f.taskId)!;
  checkpoint.project!.copyDirectory = checkpoint.record.copyDirectory = f.named;
  f.store.save(checkpoint);
  const tasks = f.manager() as unknown as {
    resolveWindowsPrePrepRetryChain(source: StoredTask): { checkpointTask: StoredTask } | undefined;
  };
  const failed: StoredTask = {
    ...checkpoint, project: undefined, record: {
      ...checkpoint.record, taskId: randomUUID(), parentTaskId: f.taskId, copyDirectory: f.legacy,
      status: 'failed', usageProvenance: 'local-executor', error: { code: 'WINDOWS_EXECUTION_RECOVERY_FAILED', message: 'Fixture' },
    },
    options: {
      ...checkpoint.options, parentTaskId: f.taskId, parentArchiveSha256: f.manifest.manifestSha256,
      nativeTest: {
        backend: 'windows-lpac', executable: process.execPath, args: ['--version'], maxAttempts: 1,
        expectedSha256: f.manifest.patchSha256, policySha256: '0'.repeat(64),
        sandbox: { readPaths: [], writePaths: [], network: false, childProcesses: false, maxOutputChars: 1000 },
      },
    },
  };
  assert.equal(tasks.resolveWindowsPrePrepRetryChain(failed)?.checkpointTask.record.taskId, f.taskId);
  failed.record.copyDirectory = path.join(path.dirname(f.named), `other-${workspaceKey(f.source).slice(0, 16)}`);
  assert.equal(tasks.resolveWindowsPrePrepRetryChain(failed), undefined);
});
