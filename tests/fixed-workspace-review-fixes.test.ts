import assert from 'node:assert/strict';
import { execFileSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, promises as fsPromises, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { buildAgentGuardFiles, ensureAgentGuard } from '../src/agent-config.js';
import { AgyExecutionAdapter, classifyConversationNotFound } from '../src/agy-execution-adapter.js';
import { CliAdapter, formatResumeNotice, taskPrompt, type Model } from '../src/cli-adapter.js';
import { loadConfig, type Config } from '../src/config.js';
import { captureArchivePreviewAndBaseline, createProjectCopy, discardProjectCopy, fingerprintProjectCopy, previewProjectCopy, snapshotReadOnlyCopy } from '../src/isolation.js';
import { TaskManager } from '../src/task-manager.js';
import { BridgeError, type RunOptions } from '../src/types.js';
import { archiveDirectoryFor, archiveTaskCheckpoint, loadVerifiedTaskArchive, restoreTaskCheckpointIntoWorkspace } from '../src/workspace-archive.js';
import { canonicalWorkspacePaths, readWorkspaceMetadata } from '../src/workspace-paths.js';
import { ControlledCliAdapter } from './controlled-cli-adapter.js';
import { waitForTask } from './wait-for-task.js';

async function createRepo(parent: string, name: string): Promise<string> {
  const repo = path.join(parent, name);
  await mkdir(repo, { recursive: true });
  execFileSync('git', ['init', '--quiet', repo]);
  await writeFile(path.join(repo, 'source.txt'), 'original-source\n', 'utf8');
  return await realpath(repo);
}

test('read-only snapshot verifies fixed guards without charging the project budget', async t => {
  const root = await realpath(mkdtempSync(path.join(os.tmpdir(), 'bg-read-only-budget-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const repo = await createRepo(root, 'repo');
  const payload = await readFile(path.join(repo, 'source.txt'));
  const config = loadConfig({ BRIDGE_STATE_DIRECTORY: path.join(root, 'state') });
  const limits = { ...config, maxCopyFiles: 1, maxCopyBytes: payload.length };
  const project = await createProjectCopy(repo, ['source.txt'], undefined, limits);
  t.after(() => discardProjectCopy(project));
  assert.equal(project.executionPolicy, undefined);
  await ensureAgentGuard(project, 'read-only');
  const guards = buildAgentGuardFiles(project.copyDirectory, await realpath(project.copyDirectory), 'read-only');
  const [guard] = guards;
  assert.ok(guard);

  const snapshot = await snapshotReadOnlyCopy(project, project.baseline, limits);
  assert.ok(snapshot.has('source.txt'));
  for (const file of guards) assert.ok(snapshot.has(file.path));
  await assert.rejects(snapshotReadOnlyCopy(project, project.baseline, { ...limits, maxCopyBytes: payload.length - 1 }), { code: 'COPY_LIMIT_EXCEEDED' });

  const guardPath = path.join(project.copyDirectory, guard.path);
  const bytes = await readFile(guardPath);
  const sameSizeChanged = Buffer.from(bytes);
  sameSizeChanged[0] = sameSizeChanged[0]! ^ 1;
  await writeFile(guardPath, sameSizeChanged);
  await assert.rejects(snapshotReadOnlyCopy(project, project.baseline, limits), { code: 'READ_ONLY_VIOLATION' });
  await writeFile(guardPath, Buffer.concat([bytes, Buffer.from('\n')]));
  await assert.rejects(snapshotReadOnlyCopy(project, project.baseline, limits), { code: 'READ_ONLY_VIOLATION' });
});

class ScriptedReviewAdapter extends ControlledCliAdapter {
  private readonly adapterConfig: Config;
  calls: Array<{ options: RunOptions; cwd: string; promptText: string; args: string[] }> = [];
  nextBehavior: (ctx: { options: RunOptions; cwd: string; promptText: string; conversationId: string }) => {
    status?: 'SUCCESS' | 'ERROR';
    exitCode?: number;
    conversationId?: string;
    omitSessionId?: boolean;
    errorText?: string;
    stderrText?: string;
    emitToolStep?: boolean;
    response?: string;
    structuredOutput?: unknown;
    onRun?: () => void;
  } = () => ({ status: 'SUCCESS', exitCode: 0 });

  constructor(config: Config) {
    super(config);
    this.adapterConfig = config;
  }

  override async listModels(): Promise<Model[]> {
    return [{ id: 'mock-pro', name: 'Mock Pro' }];
  }

  override spawnTask(options: RunOptions, model: string | undefined, cwd: string): ChildProcessWithoutNullStreams {
    const child = new EventEmitter() as ChildProcessWithoutNullStreams;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let closed = false;
    const closeOnce = (code: number) => {
      if (closed) return;
      closed = true;
      Object.assign(child, { exitCode: code });
      stdout.end();
      stderr.end();
      child.emit('close', code);
    };
    Object.assign(child, {
      pid: undefined,
      stdin,
      stdout,
      stderr,
      exitCode: null,
      killed: false,
      kill() {
        Object.assign(child, { killed: true });
        closeOnce(1);
        return true;
      },
    });
    const args = [
      '--sandbox',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--print-timeout', `${options.timeoutSeconds ?? this.adapterConfig.defaultTimeoutSeconds}s`,
    ];
    if (!options.sessionId) args.push('--new-project');
    args.push('--mode', options.mode === 'read-only' ? 'plan' : 'accept-edits');
    if (model) args.push('--model', model);
    if (options.sessionId) args.push('--conversation', options.sessionId);
    const promptText = taskPrompt(options, this.adapterConfig.maxPromptChars);
    const defaultConversationId = options.sessionId ?? `session-${this.calls.length + 1}`;
    this.calls.push({ options: structuredClone(options), cwd, promptText, args });
    stdin.end(JSON.stringify({ event: 'user', message: { content: promptText } }) + '\n');
    const plan = this.nextBehavior({ options, cwd, promptText, conversationId: defaultConversationId });
    const conversationId = plan.conversationId ?? defaultConversationId;
    setImmediate(() => {
      if (closed) return;
      try {
        if (!plan.omitSessionId) {
          stdout.write(JSON.stringify({ event: 'init', conversation_id: conversationId, init: { cwd, args } }) + '\n');
        }
        if (plan.emitToolStep) {
          stdout.write(JSON.stringify({
            event: 'step_update',
            step_update: { step_index: 0, step_type: 'tool', tool_name: 'view_file', state: 'DONE', tool_info: {} },
          }) + '\n');
        }
        plan.onRun?.();
        if (closed) return;
        if (existsSync(path.join(cwd, '.agents', 'bridge-execution-hook.mjs')) && (plan.status ?? 'SUCCESS') === 'SUCCESS') {
          execFileSync(process.execPath, ['bridge-execution-hook.mjs'], {
            cwd: path.join(cwd, '.agents'),
            windowsHide: true,
            encoding: 'utf8',
            input: JSON.stringify({ toolCall: { name: 'finish', args: {} }, workspacePaths: [cwd], conversationId }),
          });
        }
        if (plan.stderrText) {
          stderr.write(plan.stderrText);
        }
        const status = plan.status ?? 'SUCCESS';
        stdout.write(JSON.stringify({
          event: 'result',
          result: {
            ...(plan.omitSessionId ? {} : { conversation_id: conversationId }),
            status,
            response: plan.response ?? (status === 'SUCCESS' ? promptText : ''),
            ...(plan.structuredOutput !== undefined ? { structured_output: plan.structuredOutput } : {}),
            ...(status === 'ERROR' ? { error: plan.errorText ?? 'scripted failure' } : {}),
          },
        }) + '\n');
        closeOnce(plan.exitCode ?? (status === 'SUCCESS' ? 0 : 1));
      } catch (error) {
        stderr.write(String(error));
        closeOnce(1);
      }
    });
    return child;
  }
}

function unarchiveTaskSnapshot(stateDir: string, taskId: string): void {
  rmSync(archiveDirectoryFor(stateDir, taskId), { recursive: true, force: true });
  const snapshotPath = path.join(stateDir, `${taskId}.json`);
  const snap = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
    project: { archivedAt?: string; archiveSha256?: string };
  };
  delete snap.project.archivedAt;
  delete snap.project.archiveSha256;
  writeFileSync(snapshotPath, JSON.stringify(snap), 'utf8');
}

test('B1: restoring older same-lineage task A refuses when newer sibling B is unarchived occupant, leaving bytes and metadata intact', async t => {
  const root = await realpath(mkdtempSync(path.join(os.tmpdir(), 'bg-b1-resume-')));
  const stateDir = path.join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  const repo = await createRepo(root, 'repo');
  const config = loadConfig({
    AGY_PATH: process.execPath,
    DEFAULT_TIMEOUT_SECONDS: '30',
    BRIDGE_TEST_EXECUTOR: 'agy',
    BRIDGE_STATE_DIRECTORY: stateDir,
  });
  const managers: TaskManager[] = [];
  t.after(async () => {
    for (const manager of managers) await manager.shutdown();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const adapter1 = new ScriptedReviewAdapter(config);
  const tasks1 = new TaskManager(adapter1, config);
  managers.push(tasks1);

  adapter1.nextBehavior = ({ cwd }) => ({
    status: 'SUCCESS',
    conversationId: 'conv-lineage-a',
    onRun: () => { writeFileSync(path.join(cwd, 'alpha.txt'), 'alpha-from-A\n', 'utf8'); },
  });
  const taskA = await waitForTask(tasks1, (await tasks1.run({ prompt: 'step A', workingDirectory: repo })).taskId);
  assert.equal(taskA.status, 'completed', JSON.stringify(taskA.error));

  adapter1.nextBehavior = ({ cwd }) => ({
    status: 'SUCCESS',
    conversationId: 'conv-lineage-b',
    onRun: () => { writeFileSync(path.join(cwd, 'beta.txt'), 'precious-unarchived-B\n', 'utf8'); },
  });
  const taskB = await waitForTask(tasks1, (await tasks1.resume({ prompt: 'step B', workingDirectory: repo }, taskA.taskId)).taskId);
  assert.equal(taskB.status, 'completed', JSON.stringify(taskB.error));
  await tasks1.shutdown();

  // Make newer same-lineage occupant B unarchived.
  unarchiveTaskSnapshot(stateDir, taskB.taskId);
  const canonical = canonicalWorkspacePaths(stateDir, repo);
  assert.equal(readWorkspaceMetadata(canonical.metadataPath)?.currentTaskId, taskB.taskId);

  const adapter2 = new ScriptedReviewAdapter(config);
  const tasks2 = new TaskManager(adapter2, config);
  managers.push(tasks2);

  // Resuming older same-lineage task A MUST refuse without wiping B or launching adapter.
  await assert.rejects(
    () => tasks2.resume({ prompt: 'attempt resume older A', workingDirectory: repo }, taskA.taskId),
    err => err instanceof BridgeError && err.code === 'TASK_NOT_READY',
  );
  assert.equal(adapter2.calls.length, 0);
  assert.equal(readFileSync(path.join(canonical.copyDirectory, 'beta.txt'), 'utf8'), 'precious-unarchived-B\n');
  assert.equal(readWorkspaceMetadata(canonical.metadataPath)?.currentTaskId, taskB.taskId);

  // Native agy test targeting older task A (distinct sessionId) also refuses without wiping unarchived sibling B.
  const previewA = await tasks2.preview(taskA.taskId);
  await assert.rejects(
    () => tasks2.startTests(taskA.taskId, previewA.sha256, { executable: 'node', args: ['-v'] }),
    err => err instanceof BridgeError && err.code === 'TASK_NOT_READY',
  );
  assert.equal(adapter2.calls.length, 0);
  assert.equal(readFileSync(path.join(canonical.copyDirectory, 'beta.txt'), 'utf8'), 'precious-unarchived-B\n');
  assert.equal(readWorkspaceMetadata(canonical.metadataPath)?.currentTaskId, taskB.taskId);

  // Positive control: resuming exact positive occupant B in-place is allowed and preserves B's bytes.
  let observedBeta = '';
  adapter2.nextBehavior = ({ cwd }) => ({
    status: 'SUCCESS',
    conversationId: 'conv-lineage-b',
    onRun: () => { observedBeta = readFileSync(path.join(cwd, 'beta.txt'), 'utf8'); },
  });
  const resumedB = await waitForTask(tasks2, (await tasks2.resume({ prompt: 'continue exact occupant B', workingDirectory: repo }, taskB.taskId)).taskId);
  assert.equal(resumedB.status, 'completed', JSON.stringify(resumedB.error));
  assert.equal(observedBeta, 'precious-unarchived-B\n');
});

test('B1: local native-test executor refuses to wipe an unarchived occupant when restoring parent checkpoint', async t => {
  const root = await realpath(mkdtempSync(path.join(os.tmpdir(), 'bg-b1-native-test-')));
  const stateDir = path.join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  const repo = await createRepo(root, 'repo');
  const config = loadConfig({
    AGY_PATH: process.execPath,
    DEFAULT_TIMEOUT_SECONDS: '30',
    BRIDGE_TEST_EXECUTOR: 'linux-bwrap',
    BRIDGE_STATE_DIRECTORY: stateDir,
  });
  const managers: TaskManager[] = [];
  t.after(async () => {
    for (const manager of managers) await manager.shutdown();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const adapter1 = new ScriptedReviewAdapter(config);
  const tasks1 = new TaskManager(adapter1, config, undefined, {
    linuxBwrapDetection: { available: true, path: '/nonexistent/bwrap-should-not-launch', version: '0.11.1' },
  });
  managers.push(tasks1);

  adapter1.nextBehavior = ({ cwd }) => ({
    status: 'SUCCESS',
    conversationId: 'conv-parent-a',
    onRun: () => { writeFileSync(path.join(cwd, 'a.txt'), 'from-A\n', 'utf8'); },
  });
  const taskA = await waitForTask(tasks1, (await tasks1.run({
    prompt: 'task A',
    workingDirectory: repo,
    acceptanceCriteria: [{ id: 'a1', description: 'a.txt exists', check: { kind: 'file-contains', path: 'a.txt', text: 'from-A' } }],
  })).taskId);
  assert.equal(taskA.status, 'completed');

  adapter1.nextBehavior = ({ cwd }) => ({
    status: 'SUCCESS',
    conversationId: 'conv-other-c',
    onRun: () => { writeFileSync(path.join(cwd, 'c.txt'), 'precious-unarchived-C\n', 'utf8'); },
  });
  const taskC = await waitForTask(tasks1, (await tasks1.run({ prompt: 'task C', workingDirectory: repo })).taskId);
  assert.equal(taskC.status, 'completed');
  await tasks1.shutdown();

  // Leave occupant C unarchived while starting a local native test on archived task A.
  unarchiveTaskSnapshot(stateDir, taskC.taskId);
  const canonical = canonicalWorkspacePaths(stateDir, repo);

  const adapter2 = new ScriptedReviewAdapter(config);
  const tasks2 = new TaskManager(adapter2, config, undefined, {
    linuxBwrapDetection: { available: true, path: '/nonexistent/bwrap-should-not-launch', version: '0.11.1' },
  });
  managers.push(tasks2);

  const previewA = await tasks2.preview(taskA.taskId);
  const testTask = await waitForTask(
    tasks2,
    (await tasks2.startTests(taskA.taskId, previewA.sha256, { executable: 'node', args: ['-v'] })).taskId,
  );
  assert.equal(testTask.status, 'failed');
  assert.equal(testTask.error?.code, 'TASK_NOT_READY');
  assert.equal(adapter2.calls.length, 0);
  assert.equal(readFileSync(path.join(canonical.copyDirectory, 'c.txt'), 'utf8'), 'precious-unarchived-C\n');
  assert.equal(readWorkspaceMetadata(canonical.metadataPath)?.currentTaskId, taskC.taskId);
  // N1: refused pre-prepare test MUST NOT archive C's foreign bytes under testTask.taskId, MUST NOT be resumable, and MUST NOT shadow A.
  assert.equal(existsSync(archiveDirectoryFor(stateDir, testTask.taskId)), false);
  await assert.rejects(
    () => tasks2.resume({ prompt: 'cannot resume refused test', workingDirectory: repo }, testTask.taskId),
    err => err instanceof BridgeError && err.code === 'INVALID_SESSION',
  );
  // Discarding C leaves A as the latest valid task in A's lineage so A can still be verified and integrated cleanly.
  await tasks2.discard(taskC.taskId);
  const verifiedA = await tasks2.verify(taskA.taskId, previewA.sha256, [{
    criterionId: 'a1', verdict: 'passed', path: 'a.txt', line: 1, quote: 'from-A', explanation: 'verified A',
  }]);
  assert.equal(verifiedA.status, 'passed');
  const integratedA = await tasks2.integrate(taskA.taskId, previewA.sha256);
  assert.equal(integratedA.sha256, previewA.sha256);
  assert.equal(await readFile(path.join(repo, 'a.txt'), 'utf8'), 'from-A\n');
  assert.equal(existsSync(path.join(repo, 'c.txt')), false);
});

test('N2: startTests on agy backend restores displaced parent archive, publishes child taskId, keeps parent immutable during repair, enforces POLICY_TEST_EXECUTOR_UNAVAILABLE, and rejects unpinned archives', async t => {
  const root = await realpath(mkdtempSync(path.join(os.tmpdir(), 'bg-n2-agy-test-')));
  const stateDir = path.join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  const repo = await createRepo(root, 'repo');

  const mockCliPath = path.join(root, 'n2-agy-cli.mjs');
  writeFileSync(mockCliPath, `
import { execSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.2.11'); process.exit(0); }
if (args.includes('--help')) {
  console.log('Usage: agy --sandbox --input-format stream-json --output-format stream-json --mode plan accept-edits --model --conversation --new-project --add-dir --json-schema models');
  process.exit(0);
}
if (args[0] === 'models') { console.log('mock-pro Mock Pro'); process.exit(0); }
let stdin = '';
for await (const chunk of process.stdin) stdin += chunk;
const prompt = JSON.parse(stdin.trim()).message.content;
const convIdx = args.indexOf('--conversation');
const convId = convIdx >= 0 ? args[convIdx + 1] : (prompt.includes('task B') ? 'conv-b' : 'conv-a');
console.log(JSON.stringify({ event: 'init', conversation_id: convId, init: { model: 'mock-pro' } }));
const nativeMatch = prompt.match(/<bridge-test-command>(.*?)<\\/bridge-test-command>/s);
if (nativeMatch) {
  const req = JSON.parse(nativeMatch[1]);
  if (!existsSync(path.join(process.cwd(), 'a.txt')) || existsSync(path.join(process.cwd(), 'b.txt'))) {
    process.stderr.write('wrong workspace bytes before native test\\n');
    process.exit(45);
  }
  if (readFileSync(path.join(process.cwd(), 'a.txt'), 'utf8') !== 'from-parent-A\\n') {
    process.stderr.write('parent A bytes mismatch\\n');
    process.exit(46);
  }
  for (let i = 0; i < req.maxAttempts; i++) {
    const out = execSync(req.commandLine, { cwd: process.cwd(), encoding: 'utf8', windowsHide: true, shell: process.platform === 'win32' ? 'powershell.exe' : '/bin/sh' });
    console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: i, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { parameters: { CommandLine: req.commandLine }, output: out } } }));
    const receiptB64 = out.trim().split('\\n').at(-1).split(':').at(-1);
    const parsed = JSON.parse(Buffer.from(receiptB64, 'base64').toString('utf8'));
    if (parsed.exitCode === 0) break;
    writeFileSync(path.join(process.cwd(), 'a.txt'), 'repaired-by-child\\n', 'utf8');
  }
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'repaired and passed' } }));
  process.exit(0);
}
if (prompt.includes('task A')) {
  writeFileSync(path.join(process.cwd(), 'a.txt'), 'from-parent-A\\n', 'utf8');
} else if (prompt.includes('task B')) {
  writeFileSync(path.join(process.cwd(), 'b.txt'), 'from-displacing-B\\n', 'utf8');
}
console.log(JSON.stringify({ event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'done' } }));
process.exit(0);
`, 'utf8');

  const config = loadConfig({
    AGY_PATH: process.execPath,
    DEFAULT_TIMEOUT_SECONDS: '30',
    BRIDGE_TEST_EXECUTOR: 'agy',
    BRIDGE_STATE_DIRECTORY: stateDir,
  });
  const cli = new CliAdapter(config, [mockCliPath]);
  await cli.discover();
  const tasks = new TaskManager(cli, config);
  t.after(async () => {
    await tasks.shutdown();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const taskA = await waitForTask(tasks, (await tasks.run({ prompt: 'task A', workingDirectory: repo })).taskId);
  assert.equal(taskA.status, 'completed', JSON.stringify(taskA.error));
  const previewA = await tasks.preview(taskA.taskId);

  // Displace A in the canonical workspace with task B.
  const taskB = await waitForTask(tasks, (await tasks.run({ prompt: 'task B', workingDirectory: repo })).taskId);
  assert.equal(taskB.status, 'completed', JSON.stringify(taskB.error));
  const canonical = canonicalWorkspacePaths(stateDir, repo);
  assert.equal(readWorkspaceMetadata(canonical.metadataPath)?.currentTaskId, taskB.taskId);

  // startTests on displaced parent A with repair (retries: 1) restores A's archive, publishes child taskId, and edits only child.
  const command = {
    executable: process.execPath,
    args: ['-e', "const fs=require('node:fs');process.exit(fs.readFileSync('a.txt','utf8')==='repaired-by-child\\n'?0:9)"],
  };
  const childTest = await waitForTask(tasks, (await tasks.startTests(taskA.taskId, previewA.sha256, command, 1, 20)).taskId);
  assert.equal(childTest.status, 'completed', JSON.stringify(childTest.error));
  assert.deepEqual(childTest.tests?.map(entry => entry.exitCode), [9, 0]);
  assert.equal(readWorkspaceMetadata(canonical.metadataPath)?.currentTaskId, childTest.taskId);
  const childReady = tasks.readEvents(childTest.taskId).events.find(e => e.type === 'copy.ready')?.data as { preparationMs?: number; scopeSha256?: string } | undefined;
  assert.equal(typeof childReady?.preparationMs, 'number');
  assert.match(childReady?.scopeSha256 ?? '', /^[a-f0-9]{64}$/);

  // Parent A remains immutable: same preview hash and original bytes.
  const previewAAfter = await tasks.preview(taskA.taskId);
  assert.equal(previewAAfter.sha256, previewA.sha256);
  const patchA = await tasks.readPatch(taskA.taskId, previewA.sha256, 'a.txt');
  assert.ok(patchA.text.includes('from-parent-A'));
  assert.equal(patchA.text.includes('repaired-by-child'), false);

  // Child test task has its own distinct patch with repaired bytes.
  const previewChild = await tasks.preview(childTest.taskId);
  assert.notEqual(previewChild.sha256, previewA.sha256);
  const patchChild = await tasks.readPatch(childTest.taskId, previewChild.sha256, 'a.txt');
  assert.ok(patchChild.text.includes('repaired-by-child'));

  // Guarded backend contract: tasks with agentPolicy cannot use agy backend for startTests.
  const guardedAdapter = new ScriptedReviewAdapter(config);
  const guardedState = path.join(root, 'state-guarded');
  mkdirSync(guardedState, { recursive: true });
  const guardedConfig = loadConfig({
    AGY_PATH: process.execPath,
    DEFAULT_TIMEOUT_SECONDS: '30',
    BRIDGE_TEST_EXECUTOR: 'agy',
    BRIDGE_STATE_DIRECTORY: guardedState,
  });
  const guardedTasks = new TaskManager(guardedAdapter, guardedConfig);
  t.after(async () => { await guardedTasks.shutdown(); });
  const guarded = await waitForTask(guardedTasks, (await guardedTasks.run({
    prompt: 'guarded task',
    workingDirectory: repo,
    allowedTools: ['view_file', 'write_to_file'],
    mcpServers: [],
  })).taskId);
  assert.equal(guarded.status, 'completed', JSON.stringify(guarded.error));
  const guardedPreview = await guardedTasks.preview(guarded.taskId);
  await assert.rejects(
    () => guardedTasks.startTests(guarded.taskId, guardedPreview.sha256, { executable: process.execPath, args: ['-v'] }),
    err => err instanceof BridgeError && err.code === 'POLICY_TEST_EXECUTOR_UNAVAILABLE',
  );
});

test('B2: createProjectCopy and restoreTaskCheckpointIntoWorkspace atomically invalidate occupant before first mutation and preserve safe archive reads and integration', async t => {
  const root = await realpath(mkdtempSync(path.join(os.tmpdir(), 'bg-b2-fence-')));
  const stateDir = path.join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  const repo = await createRepo(root, 'repo');
  const config = loadConfig({
    AGY_PATH: process.execPath,
    DEFAULT_TIMEOUT_SECONDS: '30',
    BRIDGE_TEST_EXECUTOR: 'agy',
    BRIDGE_STATE_DIRECTORY: stateDir,
  });
  const adapter = new ScriptedReviewAdapter(config);
  const tasks = new TaskManager(adapter, config);
  t.after(async () => {
    await tasks.shutdown();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  adapter.nextBehavior = ({ cwd }) => ({
    status: 'SUCCESS',
    onRun: () => { writeFileSync(path.join(cwd, 'x-work.txt'), 'verified-X-bytes\n', 'utf8'); },
  });
  const taskX = await waitForTask(tasks, (await tasks.run({
    prompt: 'create X',
    workingDirectory: repo,
    acceptanceCriteria: [{ id: 'x1', description: 'x-work exists', check: { kind: 'file-contains', path: 'x-work.txt', text: 'verified-X-bytes' } }],
  })).taskId);
  assert.equal(taskX.status, 'completed', JSON.stringify(taskX.error));
  const previewX = await tasks.preview(taskX.taskId);
  const verifiedX = await tasks.verify(taskX.taskId, previewX.sha256, [{
    criterionId: 'x1', verdict: 'passed', path: 'x-work.txt', line: 1, quote: 'verified-X-bytes', explanation: 'verified X',
  }]);
  assert.equal(verifiedX.status, 'passed');

  adapter.nextBehavior = ({ cwd }) => ({
    status: 'SUCCESS',
    onRun: () => { writeFileSync(path.join(cwd, 'y-work.txt'), 'foreign-Y-bytes\n', 'utf8'); },
  });
  const taskY = await waitForTask(tasks, (await tasks.run({ prompt: 'create Y', workingDirectory: repo })).taskId);
  assert.equal(taskY.status, 'completed', JSON.stringify(taskY.error));

  const canonical = canonicalWorkspacePaths(stateDir, repo);

  // Restore X cleanly so X is the live occupant before fault injection.
  await restoreTaskCheckpointIntoWorkspace({
    stateDirectory: stateDir,
    sourceTaskId: taskX.taskId,
    targetTaskId: taskX.taskId,
    targetLineageId: randomUUID(),
    limits: config,
  });
  assert.equal(readWorkspaceMetadata(canonical.metadataPath)?.currentTaskId, taskX.taskId);

  // 1. Preflight failure in createProjectCopy leaves old occupant X and its bytes untouched.
  await assert.rejects(
    () => createProjectCopy(repo, ['nonexistent.txt'], undefined, config, [], undefined, {
      stateDirectory: stateDir,
      lineageId: randomUUID(),
      taskId: randomUUID(),
    }),
    err => err instanceof BridgeError && err.code === 'INVALID_INCLUDE_PATH',
  );
  assert.equal(readWorkspaceMetadata(canonical.metadataPath)?.currentTaskId, taskX.taskId);
  assert.equal(readFileSync(path.join(canonical.copyDirectory, 'x-work.txt'), 'utf8'), 'verified-X-bytes\n');

  // 2. Post-first-mutation failure in createProjectCopy leaves metadata invalidated (never naming X).
  let invalidatedBeforeCallback = false;
  await assert.rejects(
    () => createProjectCopy(
      repo,
      undefined,
      () => {
        invalidatedBeforeCallback = readWorkspaceMetadata(canonical.metadataPath)?.currentTaskId === undefined;
        throw new Error('injected post-empty createProjectCopy fault');
      },
      config,
      [],
      undefined,
      { stateDirectory: stateDir, lineageId: randomUUID(), taskId: randomUUID() },
    ),
    /injected post-empty createProjectCopy fault/,
  );
  assert.equal(invalidatedBeforeCallback, true);
  assert.equal(readWorkspaceMetadata(canonical.metadataPath)?.currentTaskId, undefined);
  assert.equal(existsSync(path.join(canonical.copyDirectory, 'x-work.txt')), false);

  // Safe archive reads still return X's verified preview/patch/verification despite the emptied workspace.
  const previewXAfterCreateFault = await tasks.preview(taskX.taskId);
  assert.equal(previewXAfterCreateFault.sha256, previewX.sha256);
  const patchXAfterCreateFault = await tasks.readPatch(taskX.taskId, previewX.sha256, 'x-work.txt');
  assert.ok(patchXAfterCreateFault.text.includes('verified-X-bytes'));

  // 3. Restore X cleanly, then inject fault during restore of Y after foreign bytes are written (before-publish).
  await restoreTaskCheckpointIntoWorkspace({
    stateDirectory: stateDir,
    sourceTaskId: taskX.taskId,
    targetTaskId: taskX.taskId,
    targetLineageId: randomUUID(),
    limits: config,
  });
  assert.equal(readWorkspaceMetadata(canonical.metadataPath)?.currentTaskId, taskX.taskId);

  let invalidatedBeforeFirstMutation = false;
  let oldBytesStillPresentAtInvalidate = false;
  await assert.rejects(
    () => restoreTaskCheckpointIntoWorkspace({
      stateDirectory: stateDir,
      sourceTaskId: taskY.taskId,
      targetTaskId: randomUUID(),
      targetLineageId: randomUUID(),
      limits: config,
      onStage: stage => {
        if (stage === 'after-invalidate') {
          invalidatedBeforeFirstMutation = readWorkspaceMetadata(canonical.metadataPath)?.currentTaskId === undefined;
          oldBytesStillPresentAtInvalidate = existsSync(path.join(canonical.copyDirectory, 'x-work.txt'));
        }
        if (stage === 'before-publish') {
          assert.equal(existsSync(path.join(canonical.copyDirectory, 'y-work.txt')), true);
          throw new Error('injected before-publish restore fault');
        }
      },
    }),
    /injected before-publish restore fault/,
  );
  assert.equal(invalidatedBeforeFirstMutation, true);
  assert.equal(oldBytesStillPresentAtInvalidate, true);
  const fencedMeta = readWorkspaceMetadata(canonical.metadataPath);
  assert.equal(fencedMeta?.currentTaskId, undefined);
  assert.equal(fencedMeta?.fencedReason, 'restore');
  assert.equal(typeof fencedMeta?.fencedAt, 'string');

  // Negative guards on fenced failed-prep:
  // (a) Missing fenced metadata refuses integration with COPY_MISSING.
  const savedFencedMetaRaw = readFileSync(canonical.metadataPath, 'utf8');
  writeFileSync(canonical.metadataPath, JSON.stringify({
    version: 1,
    sourceDirectory: repo,
    rootKey: canonical.rootKey,
    updatedAt: new Date().toISOString(),
  }) + '\n', 'utf8');
  await assert.rejects(
    () => tasks.integrate(taskX.taskId, previewX.sha256),
    err => err instanceof BridgeError && err.code === 'COPY_MISSING',
  );
  writeFileSync(canonical.metadataPath, savedFencedMetaRaw, 'utf8');

  // (b) Cleanup fence marker present in baseline refuses integration with GIT_CLEANUP_UNVERIFIED.
  const fenceMarkerPath = path.join(canonical.gitDirectory, 'CLEANUP_UNVERIFIED');
  writeFileSync(fenceMarkerPath, JSON.stringify({ code: 'GIT_CLEANUP_UNVERIFIED', version: 1 }) + '\n', 'utf8');
  await assert.rejects(
    () => tasks.integrate(taskX.taskId, previewX.sha256),
    err => err instanceof BridgeError && err.code === 'GIT_CLEANUP_UNVERIFIED',
  );
  rmSync(fenceMarkerPath, { force: true });

  // Preview, verify, and integrate for X safely use X's archive under verified fenced failed-prep metadata and never publish Y's foreign bytes.
  const previewXAfterRestoreFault = await tasks.preview(taskX.taskId);
  assert.equal(previewXAfterRestoreFault.sha256, previewX.sha256);
  assert.deepEqual(previewXAfterRestoreFault.files.map(f => f.path), ['x-work.txt']);
  const integrated = await tasks.integrate(taskX.taskId, previewX.sha256);
  assert.equal(integrated.sha256, previewX.sha256);
  assert.equal(await readFile(path.join(repo, 'x-work.txt'), 'utf8'), 'verified-X-bytes\n');
  assert.equal(existsSync(path.join(repo, 'y-work.txt')), false);
  const metaAfterIntegrate = readWorkspaceMetadata(canonical.metadataPath);
  assert.equal(metaAfterIntegrate?.currentTaskId, taskX.taskId);
  assert.equal(metaAfterIntegrate?.fencedAt, undefined);
  assert.equal(metaAfterIntegrate?.fencedReason, undefined);
});

test('B3: formatResumeNotice forbids period, colon, semicolon and exclamation anywhere and excludes raw prompt and patch', async t => {
  const withConv = formatResumeNotice({
    hasConversation: true,
    previousTaskId: randomUUID(),
    previousStatus: 'failed',
    knownCause: 'timeout: process failed! see err.log; retry',
  });
  assert.equal(/[.:;!]/.test(withConv), false, withConv);
  assert.equal(withConv.includes('done so far:'), false);
  assert.equal(withConv.includes('; remaining:'), false);

  const withoutConv = formatResumeNotice({
    hasConversation: false,
    previousTaskId: randomUUID(),
    previousStatus: 'failed',
    knownCause: 'error: conversation stale.id; missing!',
    doneFiles: ['src/app.ts', 'weird:name;bang!.txt'],
    remainingSummary: 'finish: step 1. check; done!',
  });
  assert.equal(/[.:;!]/.test(withoutConv), false, withoutConv);
  assert.equal(withoutConv.includes('done so far:'), false);
  assert.equal(withoutConv.includes('; remaining:'), false);
  assert.equal(withoutConv.includes('diff --git'), false);
  assert.ok(withoutConv.includes('2 changed files'));

  // Classifier unit checks (N4): require explicit provider conversation diagnostic tied to exact requested conversation ID;
  // reject wrong IDs, bare generic "session", missing IDs, auth/quota/server errors, and ordinary failures.
  assert.equal(classifyConversationNotFound('Conversation abc-123 not found', 'abc-123')?.code, 'AGY_CONVERSATION_NOT_FOUND');
  assert.equal(classifyConversationNotFound('Error: no such conversation abc-123', 'abc-123')?.code, 'AGY_CONVERSATION_NOT_FOUND');
  assert.equal(classifyConversationNotFound('failed to resume conversation abc-123', 'abc-123')?.code, 'AGY_CONVERSATION_NOT_FOUND');
  assert.equal(classifyConversationNotFound('conversation not found: abc-123', 'abc-123')?.code, 'AGY_CONVERSATION_NOT_FOUND');
  assert.equal(classifyConversationNotFound('Conversation other-999 not found', 'abc-123'), undefined);
  assert.equal(classifyConversationNotFound('Conversation ABC-123 not found', 'abc-123'), undefined);
  assert.equal(classifyConversationNotFound('Error: no such conversation id', 'abc-123'), undefined);
  assert.equal(classifyConversationNotFound('session abc-123 not found', 'abc-123'), undefined);
  assert.equal(classifyConversationNotFound('failed to resume session abc-123', 'abc-123'), undefined);
  assert.equal(classifyConversationNotFound('authentication required: conversation abc-123 not found', 'abc-123'), undefined);
  assert.equal(classifyConversationNotFound('401 unauthorized: conversation abc-123 not found', 'abc-123'), undefined);
  assert.equal(classifyConversationNotFound('quota exceeded: conversation abc-123 not found', 'abc-123'), undefined);
  assert.equal(classifyConversationNotFound('file not found: src/app.ts', 'abc-123'), undefined);
  assert.equal(classifyConversationNotFound('internal server error', 'abc-123'), undefined);
  assert.equal(classifyConversationNotFound('rate limit exceeded', 'abc-123'), undefined);

  // Verify TaskManager never puts raw new prompt into remainingSummary.
  const root = await realpath(mkdtempSync(path.join(os.tmpdir(), 'bg-b3-noprompt-')));
  const stateDir = path.join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  const repo = await createRepo(root, 'repo');
  const config = loadConfig({
    AGY_PATH: process.execPath,
    DEFAULT_TIMEOUT_SECONDS: '30',
    BRIDGE_TEST_EXECUTOR: 'agy',
    BRIDGE_STATE_DIRECTORY: stateDir,
  });
  const adapter = new ScriptedReviewAdapter(config);
  const tasks = new TaskManager(adapter, config);
  t.after(async () => {
    await tasks.shutdown();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  adapter.nextBehavior = ({ cwd }) => ({
    status: 'ERROR',
    exitCode: 1,
    omitSessionId: true,
    onRun: () => { writeFileSync(path.join(cwd, 'part.ts'), 'export const x = 1;\n', 'utf8'); },
  });
  const failed = await waitForTask(tasks, (await tasks.run({
    prompt: 'initial work',
    workingDirectory: repo,
    acceptanceCriteria: [{ id: 'c1', description: 'part exists', check: { kind: 'file-exists', path: 'part.ts' } }],
  })).taskId);
  assert.equal(failed.status, 'failed');

  adapter.nextBehavior = () => ({ status: 'SUCCESS' });
  const rawFollowup = 'RAW_NEW_PROMPT_MARKER_999: please finish step 1. and verify!';
  const resumed = await waitForTask(tasks, (await tasks.resume({ prompt: rawFollowup, workingDirectory: repo }, failed.taskId)).taskId);
  assert.equal(resumed.status, 'completed', JSON.stringify(resumed.error));
  const call = adapter.calls.at(-1)!;
  const noticeLine = call.promptText.split('\n').find(line => line.startsWith('Starting a fresh conversation'));
  assert.ok(noticeLine, call.promptText);
  assert.equal(/[.:;!]/.test(noticeLine), false, noticeLine);
  assert.equal(noticeLine.includes('RAW_NEW_PROMPT_MARKER_999'), false, noticeLine);
  assert.ok(noticeLine.includes('part ts'), noticeLine);
});

test('B3: stale conversation ID with provider-reported absence starts fresh after safe checks while generic errors and unverified cleanup stay refused', async t => {
  const root = await realpath(mkdtempSync(path.join(os.tmpdir(), 'bg-b3-stale-conv-')));
  const stateDir = path.join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  const repo = await createRepo(root, 'repo');

  // Real subprocess mock CLI script so real process exit proof (processCleanup.verified) is exercised.
  const mockCliPath = path.join(root, 'stale-conv-cli.mjs');
  const behaviorFile = path.join(root, 'behavior.json');
  const logFile = path.join(root, 'invocations.jsonl');
  writeFileSync(mockCliPath, `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.2.11'); process.exit(0); }
if (args.includes('--help')) {
  console.log('Usage: agy --sandbox --input-format stream-json --output-format stream-json --mode plan accept-edits --model --conversation --new-project --add-dir --json-schema models');
  process.exit(0);
}
if (args[0] === 'models') { console.log('mock-pro Mock Pro'); process.exit(0); }
let stdin = '';
for await (const chunk of process.stdin) stdin += chunk;
const prompt = JSON.parse(stdin.trim()).message.content;
const convIdx = args.indexOf('--conversation');
const convId = convIdx >= 0 ? args[convIdx + 1] : null;
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ convId, args, prompt }) + '\\n', 'utf8');
const mode = JSON.parse(readFileSync(${JSON.stringify(behaviorFile)}, 'utf8')).mode;
if (mode === 'initial') {
  writeFileSync(path.join(process.cwd(), 'checkpoint.ts'), 'export const step = 1;\\n', 'utf8');
  console.log(JSON.stringify({ event: 'init', conversation_id: 'stale-conv-123', init: { model: 'mock-pro' } }));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'stale-conv-123', status: 'SUCCESS', response: 'saved checkpoint' } }));
  process.exit(0);
}
if (mode === 'generic-error' && convId === 'stale-conv-123') {
  process.stderr.write('internal backend failure\\n');
  process.exit(1);
}
if (mode === 'wrong-id' && convId === 'stale-conv-123') {
  process.stderr.write('Error: conversation other-conv-999 not found\\n');
  process.exit(1);
}
if (mode === 'auth-and-missing' && convId === 'stale-conv-123') {
  process.stderr.write('authentication required\\nError: conversation stale-conv-123 not found\\n');
  process.exit(1);
}
if (mode === 'quota-and-missing' && convId === 'stale-conv-123') {
  process.stderr.write('429 rate limit exceeded: conversation stale-conv-123 not found\\n');
  process.exit(1);
}
if (mode === 'response-then-missing' && convId === 'stale-conv-123') {
  console.log(JSON.stringify({ event: 'result', result: { status: 'ERROR', response: 'partial model output', error: 'Conversation stale-conv-123 not found' } }));
  process.exit(1);
}
if (mode === 'tool-then-missing' && convId === 'stale-conv-123') {
  console.log(JSON.stringify({ event: 'init', conversation_id: 'stale-conv-123', init: {} }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 0, step_type: 'tool', tool_name: 'view_file', state: 'DONE', tool_info: {} } }));
  console.log(JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'Conversation stale-conv-123 not found' } }));
  process.exit(1);
}
if (mode === 'mutate-then-missing' && convId === 'stale-conv-123') {
  writeFileSync(path.join(process.cwd(), 'mutated.txt'), 'side-effect\\n', 'utf8');
  process.stderr.write('Conversation stale-conv-123 not found\\n');
  process.exit(1);
}
if (mode === 'stale-absent') {
  if (convId === 'stale-conv-123') {
    process.stderr.write('Error: conversation stale-conv-123 not found\\n');
    process.exit(1);
  }
  const existing = readFileSync(path.join(process.cwd(), 'checkpoint.ts'), 'utf8');
  if (!existing.includes('step = 1')) process.exit(44);
  console.log(JSON.stringify({ event: 'init', conversation_id: 'fresh-conv-456', init: { model: 'mock-pro' } }));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'fresh-conv-456', status: 'SUCCESS', response: 'completed in fresh conversation' } }));
  process.exit(0);
}
process.exit(2);
`, 'utf8');

  const config = loadConfig({
    AGY_PATH: process.execPath,
    DEFAULT_TIMEOUT_SECONDS: '30',
    BRIDGE_TEST_EXECUTOR: 'agy',
    BRIDGE_STATE_DIRECTORY: stateDir,
  });
  const cli = new CliAdapter(config, [mockCliPath]);
  await cli.discover();
  const tasks = new TaskManager(cli, config);
  t.after(async () => {
    await tasks.shutdown();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const readInvocations = () => existsSync(logFile)
    ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { convId: string | null; args: string[]; prompt: string })
    : [];

  // Initial completed task with conversation ID 'stale-conv-123'.
  writeFileSync(behaviorFile, JSON.stringify({ mode: 'initial' }), 'utf8');
  const initial = await waitForTask(tasks, (await tasks.run({ prompt: 'create checkpoint', workingDirectory: repo })).taskId);
  assert.equal(initial.status, 'completed', JSON.stringify(initial.error));
  assert.equal(initial.sessionId, 'stale-conv-123');

  // 1. Generic error -> MUST NOT fall back.
  writeFileSync(behaviorFile, JSON.stringify({ mode: 'generic-error' }), 'utf8');
  const beforeGeneric = readInvocations().length;
  const genericFail = await waitForTask(tasks, (await tasks.resume({ prompt: 'try resume generic', workingDirectory: repo }, initial.taskId)).taskId);
  assert.equal(genericFail.status, 'failed');
  assert.equal(genericFail.error?.code, 'AGY_PROCESS_FAILED');
  assert.equal(readInvocations().length, beforeGeneric + 1);

  // 1b. Wrong conversation ID -> MUST NOT fall back.
  writeFileSync(behaviorFile, JSON.stringify({ mode: 'wrong-id' }), 'utf8');
  const beforeWrongId = readInvocations().length;
  const wrongIdFail = await waitForTask(tasks, (await tasks.resume({ prompt: 'try resume wrong id', workingDirectory: repo }, initial.taskId)).taskId);
  assert.equal(wrongIdFail.status, 'failed');
  assert.equal(wrongIdFail.error?.code, 'AGY_PROCESS_FAILED');
  assert.equal(readInvocations().length, beforeWrongId + 1);

  // 1c. Auth error prioritized over absent on stderr -> MUST NOT fall back.
  writeFileSync(behaviorFile, JSON.stringify({ mode: 'auth-and-missing' }), 'utf8');
  const beforeAuth = readInvocations().length;
  const authFail = await waitForTask(tasks, (await tasks.resume({ prompt: 'try resume auth', workingDirectory: repo }, initial.taskId)).taskId);
  assert.equal(authFail.status, 'failed');
  assert.equal(authFail.error?.code, 'AGY_AUTH_REQUIRED');
  assert.equal(readInvocations().length, beforeAuth + 1);

  // 1d. Quota/rate-limit error prioritized over absent on stderr -> MUST NOT fall back.
  writeFileSync(behaviorFile, JSON.stringify({ mode: 'quota-and-missing' }), 'utf8');
  const beforeQuota = readInvocations().length;
  const quotaFail = await waitForTask(tasks, (await tasks.resume({ prompt: 'try resume quota', workingDirectory: repo }, initial.taskId)).taskId);
  assert.equal(quotaFail.status, 'failed');
  assert.equal(quotaFail.error?.code, 'AGY_PROCESS_FAILED');
  assert.equal(readInvocations().length, beforeQuota + 1);

  // 1e. Model response text emitted with missing error -> MUST NOT fall back.
  writeFileSync(behaviorFile, JSON.stringify({ mode: 'response-then-missing' }), 'utf8');
  const beforeResp = readInvocations().length;
  const respFail = await waitForTask(tasks, (await tasks.resume({ prompt: 'try resume resp', workingDirectory: repo }, initial.taskId)).taskId);
  assert.equal(respFail.status, 'failed');
  assert.equal(respFail.error?.code, 'AGY_PROCESS_FAILED');
  assert.equal(readInvocations().length, beforeResp + 1);

  // 2. Tool step executed before missing error -> MUST NOT fall back.
  writeFileSync(behaviorFile, JSON.stringify({ mode: 'tool-then-missing' }), 'utf8');
  const beforeTool = readInvocations().length;
  const toolFail = await waitForTask(tasks, (await tasks.resume({ prompt: 'try resume tool', workingDirectory: repo }, initial.taskId)).taskId);
  assert.equal(toolFail.status, 'failed');
  assert.equal(toolFail.error?.code, 'AGY_PROCESS_FAILED');
  assert.equal(readInvocations().length, beforeTool + 1);

  // 3. Workspace mutated during failed attempt -> MUST NOT fall back.
  writeFileSync(behaviorFile, JSON.stringify({ mode: 'mutate-then-missing' }), 'utf8');
  const beforeMutate = readInvocations().length;
  const mutateFail = await waitForTask(tasks, (await tasks.resume({ prompt: 'try resume mutate', workingDirectory: repo }, initial.taskId)).taskId);
  assert.equal(mutateFail.status, 'failed');
  assert.equal(mutateFail.error?.code, 'AGY_CONVERSATION_NOT_FOUND');
  assert.equal(readInvocations().length, beforeMutate + 1);

  // 4. Reliably identified absent conversation with verified clean process exit and unchanged workspace -> falls back ONCE to fresh conversation.
  writeFileSync(behaviorFile, JSON.stringify({ mode: 'stale-absent' }), 'utf8');
  const beforeStale = readInvocations().length;
  const rawFollowup = 'FOLLOWUP_SECRET_TEXT_42: continue! now.';
  const recovered = await waitForTask(tasks, (await tasks.resume({ prompt: rawFollowup, workingDirectory: repo }, initial.taskId)).taskId);
  assert.equal(recovered.status, 'completed', JSON.stringify(recovered.error));
  assert.equal(recovered.sessionId, 'fresh-conv-456');
  const invocationsAfter = readInvocations();
  assert.equal(invocationsAfter.length, beforeStale + 2);
  const firstAttempt = invocationsAfter[beforeStale]!;
  const secondAttempt = invocationsAfter[beforeStale + 1]!;
  assert.equal(firstAttempt.convId, 'stale-conv-123');
  assert.equal(secondAttempt.convId, null);
  assert.equal(secondAttempt.args.includes('--conversation'), false);
  assert.equal(secondAttempt.args.includes('--new-project'), true);
  const noticeLine = secondAttempt.prompt.split('\n').find(line => line.startsWith('Starting a fresh conversation'));
  assert.ok(noticeLine, secondAttempt.prompt);
  assert.equal(/[.:;!]/.test(noticeLine), false, noticeLine);
  assert.equal(noticeLine.includes('FOLLOWUP_SECRET_TEXT_42'), false, noticeLine);
  assert.ok(noticeLine.includes('checkpoint ts'), noticeLine);
  assert.ok(tasks.readEvents(recovered.taskId).events.some(event => event.type === 'session.fallback'));

  // 5. Missing proof of process exit -> MUST NOT fall back even when provider reports conversation absent.
  const createSeededScenario = async (name: string) => {
    const scenarioState = path.join(root, name);
    mkdirSync(scenarioState, { recursive: true });
    const scenarioConfig = loadConfig({
      AGY_PATH: process.execPath,
      DEFAULT_TIMEOUT_SECONDS: '30',
      BRIDGE_TEST_EXECUTOR: 'agy',
      BRIDGE_STATE_DIRECTORY: scenarioState,
    });
    const scenarioExecutor = new AgyExecutionAdapter(cli, scenarioConfig);
    const scenarioTasks = new TaskManager(cli, scenarioConfig, scenarioExecutor);
    t.after(async () => { await scenarioTasks.shutdown(); });
    writeFileSync(behaviorFile, JSON.stringify({ mode: 'initial' }), 'utf8');
    const seededBase = await waitForTask(
      scenarioTasks,
      (await scenarioTasks.run({ prompt: 'base task', workingDirectory: repo })).taskId,
    );
    assert.equal(seededBase.status, 'completed', JSON.stringify(seededBase.error));
    assert.equal(seededBase.processCleanup?.verified, true, JSON.stringify(seededBase.processCleanup));
    return { scenarioExecutor, scenarioTasks, seededBase };
  };

  const {
    scenarioExecutor: unverifiedExecutor,
    scenarioTasks: unverifiedTasks,
    seededBase: unverifiedBase,
  } = await createSeededScenario('state-unverified');
  const realUnverifiedExecute = unverifiedExecutor.execute.bind(unverifiedExecutor);
  let executeCalls = 0;
  unverifiedExecutor.execute = (async (request, hooks) => {
    executeCalls += 1;
    if (request.session?.id) {
      const nowIso = new Date().toISOString();
      return {
        taskId: request.taskId,
        status: 'failed',
        error: { code: 'AGY_CONVERSATION_NOT_FOUND', message: 'Conversation stale-conv-123 not found' },
        spawnedPid: 999999,
        processCleanup: { verified: false, spawnedAt: nowIso, checkedAt: nowIso, remaining: 1, containment: 'tracked' },
      };
    }
    return realUnverifiedExecute(request, hooks as never);
  }) as typeof unverifiedExecutor.execute;

  const refusedUnverified = await waitForTask(
    unverifiedTasks,
    (await unverifiedTasks.resume({ prompt: 'must not fallback without exit proof', workingDirectory: repo }, unverifiedBase.taskId)).taskId,
  );
  assert.equal(refusedUnverified.status, 'failed');
  assert.equal(refusedUnverified.error?.code, 'AGY_CONVERSATION_NOT_FOUND');
  assert.equal(executeCalls, 1);

  // 6. Missing spawnedPid AND missing processCleanup (no PID + no proof) -> MUST NOT fall back.
  const {
    scenarioExecutor: noPidExecutor,
    scenarioTasks: noPidTasks,
    seededBase: noPidBase,
  } = await createSeededScenario('state-no-pid');
  const realNoPidExecute = noPidExecutor.execute.bind(noPidExecutor);
  let noPidCalls = 0;
  noPidExecutor.execute = (async (request, hooks) => {
    noPidCalls += 1;
    if (request.session?.id) {
      return {
        taskId: request.taskId,
        status: 'failed',
        error: { code: 'AGY_CONVERSATION_NOT_FOUND', message: 'Conversation stale-conv-123 not found' },
      };
    }
    return realNoPidExecute(request, hooks as never);
  }) as typeof noPidExecutor.execute;

  const refusedNoPid = await waitForTask(
    noPidTasks,
    (await noPidTasks.resume({ prompt: 'must not fallback with no pid and no cleanup proof', workingDirectory: repo }, noPidBase.taskId)).taskId,
  );
  assert.equal(refusedNoPid.status, 'failed');
  assert.equal(refusedNoPid.error?.code, 'AGY_CONVERSATION_NOT_FOUND');
  assert.equal(noPidCalls, 1);

  // 7. Prior allowed execution policy receipt decision (decisionCount > 0, deniedCount === 0) -> MUST NOT fall back.
  const policyState = path.join(root, 'state-policy-decision');
  mkdirSync(policyState, { recursive: true });
  const policyConfig = loadConfig({
    AGY_PATH: process.execPath,
    DEFAULT_TIMEOUT_SECONDS: '30',
    BRIDGE_TEST_EXECUTOR: 'agy',
    BRIDGE_STATE_DIRECTORY: policyState,
  });
  const policyAdapter = new ScriptedReviewAdapter(policyConfig);
  const policyExecutor = new AgyExecutionAdapter(policyAdapter, policyConfig);
  const policyTasks = new TaskManager(policyAdapter, policyConfig, policyExecutor);
  t.after(async () => { await policyTasks.shutdown(); });

  const policyBase = await waitForTask(policyTasks, (await policyTasks.run({
    prompt: 'guarded base',
    workingDirectory: repo,
    allowedTools: ['view_file', 'write_to_file'],
    mcpServers: [],
  })).taskId);
  assert.equal(policyBase.status, 'completed', JSON.stringify(policyBase.error));

  const realPolicyExecute = policyExecutor.execute.bind(policyExecutor);
  let policyExecCalls = 0;
  policyExecutor.execute = (async (request, hooks) => {
    policyExecCalls += 1;
    if (request.session?.id) {
      const cwd = (hooks as { spawnWorkingDirectory?: string } | undefined)?.spawnWorkingDirectory ?? request.workingDirectory;
      execFileSync(process.execPath, ['bridge-execution-hook.mjs'], {
        cwd: path.join(cwd, '.agents'),
        windowsHide: true,
        encoding: 'utf8',
        input: JSON.stringify({ toolCall: { name: 'finish', args: {} }, workspacePaths: [cwd], conversationId: request.session.id }),
      });
      const nowIso = new Date().toISOString();
      return {
        taskId: request.taskId,
        status: 'failed',
        error: { code: 'AGY_CONVERSATION_NOT_FOUND', message: `Conversation ${request.session.id} not found` },
        spawnedPid: process.pid,
        processCleanup: { verified: true, spawnedAt: nowIso, checkedAt: nowIso, remaining: 0, containment: 'tracked' },
      };
    }
    return realPolicyExecute(request, hooks as never);
  }) as typeof policyExecutor.execute;

  const refusedPolicyDecision = await waitForTask(
    policyTasks,
    (await policyTasks.resume({ prompt: 'must not fallback after allowed receipt decision', workingDirectory: repo }, policyBase.taskId)).taskId,
  );
  assert.equal(refusedPolicyDecision.status, 'failed');
  assert.equal(refusedPolicyDecision.error?.code, 'AGY_CONVERSATION_NOT_FOUND');
  assert.equal(policyExecCalls, 1);
});

test('metrics: records measured preparationMs and scopeSha256 across fresh, restored resume, and handoff while preserving baseline, receipts and taskId reads', async t => {
  const root = await realpath(mkdtempSync(path.join(os.tmpdir(), 'bg-metrics-prep-')));
  const stateDir = path.join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  const repo = await createRepo(root, 'repo');
  const config = loadConfig({
    AGY_PATH: process.execPath,
    DEFAULT_TIMEOUT_SECONDS: '30',
    BRIDGE_TEST_EXECUTOR: 'agy',
    BRIDGE_STATE_DIRECTORY: stateDir,
  });
  const adapter = new ScriptedReviewAdapter(config);
  const tasks = new TaskManager(adapter, config);
  t.after(async () => {
    await tasks.shutdown();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const canonical = canonicalWorkspacePaths(stateDir, repo);

  // 1. Fresh task
  adapter.nextBehavior = ({ cwd }) => ({
    status: 'SUCCESS',
    onRun: () => { writeFileSync(path.join(cwd, 'one.txt'), 'one-bytes\n', 'utf8'); },
  });
  const fresh = await waitForTask(tasks, (await tasks.run({
    prompt: 'fresh work',
    workingDirectory: repo,
    allowedTools: ['view_file', 'write_to_file'],
    mcpServers: [],
  })).taskId);
  assert.equal(fresh.status, 'completed', JSON.stringify(fresh.error));
  const freshReady = tasks.readEvents(fresh.taskId).events.find(e => e.type === 'copy.ready')?.data as { preparationMs?: number; scopeSha256?: string } | undefined;
  assert.equal(typeof freshReady?.preparationMs, 'number');
  assert.ok(freshReady!.preparationMs! >= 0);
  assert.match(freshReady?.scopeSha256 ?? '', /^[a-f0-9]{64}$/);
  assert.equal(typeof readWorkspaceMetadata(canonical.metadataPath)?.lastPreparedDurationMs, 'number');

  // 2. Displace fresh task with a second task so resuming fresh forces a checkpoint restore.
  adapter.nextBehavior = ({ cwd }) => ({
    status: 'SUCCESS',
    onRun: () => { writeFileSync(path.join(cwd, 'two.txt'), 'two-bytes\n', 'utf8'); },
  });
  const second = await waitForTask(tasks, (await tasks.run({
    prompt: 'second work',
    workingDirectory: repo,
    allowedTools: ['view_file', 'write_to_file'],
    mcpServers: [],
  })).taskId);
  assert.equal(second.status, 'completed', JSON.stringify(second.error));

  // 3. Restored resume of first task
  adapter.nextBehavior = ({ cwd }) => ({
    status: 'SUCCESS',
    onRun: () => {
      assert.equal(readFileSync(path.join(cwd, 'one.txt'), 'utf8'), 'one-bytes\n');
      assert.equal(existsSync(path.join(cwd, 'two.txt')), false);
    },
  });
  const restored = await waitForTask(tasks, (await tasks.resume({ prompt: 'resume first', workingDirectory: repo }, fresh.taskId)).taskId);
  assert.equal(restored.status, 'completed', JSON.stringify(restored.error));
  const restoredReady = tasks.readEvents(restored.taskId).events.find(e => e.type === 'copy.ready')?.data as { preparationMs?: number; scopeSha256?: string } | undefined;
  assert.equal(typeof restoredReady?.preparationMs, 'number');
  assert.ok(restoredReady!.preparationMs! >= 0);
  assert.match(restoredReady?.scopeSha256 ?? '', /^[a-f0-9]{64}$/);
  assert.equal(typeof readWorkspaceMetadata(canonical.metadataPath)?.lastPreparedDurationMs, 'number');
  assert.notEqual(restored.agentPolicyReceipt?.sha256, fresh.agentPolicyReceipt?.sha256);

  // 4. Handoff from first task (contextTaskId)
  const ctx = await tasks.context(fresh.taskId);
  adapter.nextBehavior = () => ({
    status: 'SUCCESS',
    response: 'reviewed first work',
    structuredOutput: {
      summary: 'reviewed first work',
      reviewedFiles: ['one.txt'],
      findings: [],
      unverified: ['host build not executed in mock'],
    },
  });
  const handoff = await waitForTask(tasks, (await tasks.run({
    prompt: 'review first work',
    workingDirectory: repo,
    contextTaskId: fresh.taskId,
    expectedContextSha256: ctx.treeSha256,
    role: 'reviewer',
    mode: 'read-only',
  })).taskId);
  assert.equal(handoff.status, 'completed', JSON.stringify(handoff.error));
  const handoffReady = tasks.readEvents(handoff.taskId).events.find(e => e.type === 'copy.ready')?.data as { preparationMs?: number; scopeSha256?: string } | undefined;
  assert.equal(typeof handoffReady?.preparationMs, 'number');
  assert.ok(handoffReady!.preparationMs! >= 0);
  assert.match(handoffReady?.scopeSha256 ?? '', /^[a-f0-9]{64}$/);
  assert.equal(typeof readWorkspaceMetadata(canonical.metadataPath)?.lastPreparedDurationMs, 'number');

  // All prior tasks stay inspectable by taskId with their own files.
  assert.deepEqual((await tasks.preview(fresh.taskId)).files.map(f => f.path), ['one.txt']);
  assert.deepEqual((await tasks.preview(second.taskId)).files.map(f => f.path), ['two.txt']);
});

test('missing read-only CLI capability leaves the current workspace occupant intact', async t => {
  const root = await realpath(mkdtempSync(path.join(os.tmpdir(), 'bg-policy-capability-')));
  const stateDirectory = path.join(root, 'state');
  const repo = await createRepo(root, 'repo');
  const config = loadConfig({ AGY_PATH: process.execPath, BRIDGE_STATE_DIRECTORY: stateDirectory });
  const adapter = new ScriptedReviewAdapter(config);
  const tasks = new TaskManager(adapter, config);
  t.after(async () => {
    await tasks.shutdown();
    await rm(root, { recursive: true, force: true });
  });

  const prior = await waitForTask(tasks, (await tasks.run({
    prompt: 'Create a checkpoint',
    workingDirectory: repo,
    allowedTools: ['view_file', 'write_to_file'],
  })).taskId);
  assert.equal(prior.status, 'completed', JSON.stringify(prior.error));
  const workspace = canonicalWorkspacePaths(stateDirectory, repo);
  const before = await readFile(workspace.metadataPath);
  assert.equal(readWorkspaceMetadata(workspace.metadataPath)?.currentTaskId, prior.taskId);
  const discovery = await adapter.discover();
  const incompatible = { ...discovery, capabilities: { ...discovery.capabilities, readOnlyMode: false } };
  t.mock.method(adapter, 'getDiscovery', () => incompatible);
  t.mock.method(adapter, 'discover', async () => incompatible);
  const calls = adapter.calls.length;

  const result = await waitForTask(tasks, (await tasks.run({
    prompt: 'Inspect the project',
    workingDirectory: repo,
    role: 'reviewer',
  })).taskId);
  assert.equal(result.error?.code, 'AGY_CAPABILITY_UNAVAILABLE');
  assert.equal(adapter.calls.length, calls);
  assert.equal(readWorkspaceMetadata(workspace.metadataPath)?.currentTaskId, prior.taskId);
  assert.deepEqual(await readFile(workspace.metadataPath), before);
  assert.equal(existsSync(archiveDirectoryFor(stateDirectory, result.taskId)), false);
});

for (const route of ['fresh copy', 'handoff', 'archived resume'] as const) {
  test(`read-only ${route} preserves the previous occupant when cancelled before the fence`, async t => {
    const root = await realpath(mkdtempSync(path.join(os.tmpdir(), 'bg-cancel-before-fence-')));
    const stateDirectory = path.join(root, 'state');
    const repo = await createRepo(root, 'repo');
    const config = loadConfig({ AGY_PATH: process.execPath, BRIDGE_STATE_DIRECTORY: stateDirectory });
    const adapter = new ScriptedReviewAdapter(config);
    const tasks = new TaskManager(adapter, config);
    t.after(async () => {
      await tasks.shutdown();
      await rm(root, { recursive: true, force: true });
    });

    const reviewOptions = { prompt: 'Review the source', workingDirectory: repo, role: 'reviewer', mode: 'read-only' } as const;
    let resumeSourceId: string | undefined;
    if (route === 'archived resume') {
      adapter.nextBehavior = () => ({
        structuredOutput: { summary: 'Reviewed the source', reviewedFiles: ['source.txt'], findings: [], unverified: ['Host build not run'] },
      });
      const review = await waitForTask(tasks, (await tasks.run(reviewOptions)).taskId);
      assert.equal(review.status, 'completed', JSON.stringify(review.error));
      resumeSourceId = review.taskId;
    }

    adapter.nextBehavior = ({ cwd }) => ({
      onRun: () => writeFileSync(path.join(cwd, 'work.txt'), 'previous occupant\n', 'utf8'),
    });
    const prior = await waitForTask(tasks, (await tasks.run({
      prompt: 'Create a checkpoint with work.txt',
      workingDirectory: repo,
      allowedTools: ['view_file', 'write_to_file'],
    })).taskId);
    assert.equal(prior.status, 'completed', JSON.stringify(prior.error));
    const workspace = canonicalWorkspacePaths(stateDirectory, repo);
    assert.equal(readWorkspaceMetadata(workspace.metadataPath)?.currentTaskId, prior.taskId);
    const priorFiles = [workspace.metadataPath, path.join(workspace.copyDirectory, 'work.txt'), path.join(workspace.gitDirectory, 'HEAD')];
    const priorBytes = await Promise.all(priorFiles.map(file => readFile(file)));
    const priorArchive = await loadVerifiedTaskArchive(stateDirectory, prior.taskId, { verifyAllBlobs: true });
    const sourceArchive = resumeSourceId
      ? await loadVerifiedTaskArchive(stateDirectory, resumeSourceId, { verifyAllBlobs: true })
      : priorArchive;
    const context = route === 'handoff' ? await tasks.context(prior.taskId) : undefined;
    const sourceEntry = sourceArchive.manifest.files.find(entry => entry.path === 'source.txt');
    assert.ok(sourceEntry);
    // The copy checks the source file; the restore verifies its archived blob before touching the workspace.
    const probePath = route === 'fresh copy'
      ? path.join(repo, 'source.txt')
      : path.join(sourceArchive.archiveDirectory, 'blobs', sourceEntry.sha256);

    const previousCalls = adapter.calls.length;
    let cancelledTaskId: string | undefined;
    let result;
    try {
      t.mock.method(fsPromises, 'lstat', new Proxy(fsPromises.lstat, {
        async apply(target, receiver, args) {
          const stat = await Reflect.apply(target, receiver, args);
          if (args[0] === probePath && !cancelledTaskId) {
            const starting = tasks.list().find(task => task.status === 'starting');
            if (starting) {
              cancelledTaskId = starting.taskId;
              await tasks.cancel(starting.taskId);
            }
          }
          return stat;
        },
      }));
      syncBuiltinESMExports();
      const started = resumeSourceId
        ? await tasks.resume({ prompt: 'Continue the review', workingDirectory: repo }, resumeSourceId)
        : await tasks.run({
            ...reviewOptions,
            ...(context ? { contextTaskId: prior.taskId, expectedContextSha256: context.treeSha256 } : {}),
          });
      result = await waitForTask(tasks, started.taskId);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }

    assert.equal(cancelledTaskId, result.taskId, 'cancel during the helper’s pre-fence file check');
    assert.equal(result.status, 'cancelled');
    assert.equal(result.error?.code, 'TASK_CANCELLED');
    assert.equal(adapter.calls.length, previousCalls);
    assert.equal(existsSync(archiveDirectoryFor(stateDirectory, result.taskId)), false);
    for (const [index, file] of priorFiles.entries()) {
      assert.deepEqual(await readFile(file), priorBytes[index], file);
    }
    for (const { manifest } of new Set([priorArchive, sourceArchive])) {
      await loadVerifiedTaskArchive(stateDirectory, manifest.taskId, { expectedManifestSha256: manifest.manifestSha256, verifyAllBlobs: true });
    }
  });
}

for (const [fault, title] of [
  ['unreadable', 'a fresh read-only task does not publish an occupant on an unreadable receipt'],
  ['cleanup', 'a fresh read-only task reports unpublished receipt cleanup failure'],
  ['cancelled', 'a fresh read-only task does not publish an occupant when cancelled during preparation'],
  [undefined, 'a fresh read-only task launches with its published policy and archives its own receipt'],
] as const) {
  test(title, async t => {
    const root = await realpath(mkdtempSync(path.join(os.tmpdir(), 'bg-policy-fresh-receipt-')));
    const stateDirectory = path.join(root, 'state');
    const receiptsDirectory = path.join(stateDirectory, 'execution-receipts');
    await mkdir(stateDirectory, { recursive: true });
    const repo = await createRepo(root, 'repo');
    const config = loadConfig({
      AGY_PATH: process.execPath,
      DEFAULT_TIMEOUT_SECONDS: '30',
      BRIDGE_STATE_DIRECTORY: stateDirectory,
    });
    const adapter = new ScriptedReviewAdapter(config);
    const tasks = new TaskManager(adapter, config);
    t.after(async () => {
      await tasks.shutdown();
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    adapter.nextBehavior = () => ({ onRun: () => {} });
    const prior = await waitForTask(tasks, (await tasks.run({
      prompt: 'Create a prior checkpoint',
      workingDirectory: repo,
      allowedTools: ['view_file', 'write_to_file'],
    })).taskId);
    assert.equal(prior.status, 'completed', JSON.stringify(prior.error));
    const { manifest: priorArchive } = await loadVerifiedTaskArchive(stateDirectory, prior.taskId, { verifyAllBlobs: true });
    assert.ok(priorArchive.receipt);
    const priorReceiptPath = priorArchive.receipt.receiptPath;
    const priorReceiptBytes = await readFile(priorReceiptPath);
    const workspace = canonicalWorkspacePaths(stateDirectory, repo);
    assert.equal(readWorkspaceMetadata(workspace.metadataPath)?.currentTaskId, prior.taskId);
    const before = adapter.calls.length;
    const observations: Array<string | undefined> = [];
    const isNewReceipt = (file: unknown): file is string =>
      typeof file === 'string' && path.dirname(file) === receiptsDirectory && file.endsWith('.jsonl') && file !== priorReceiptPath;
    let occupantAtLaunch: string | undefined;
    let receiptPrefix = '';
    let result;
    try {
      if (fault) {
        t.mock.method(fsPromises, 'lstat', new Proxy(fsPromises.lstat, {
          async apply(target, receiver, args) {
            const stat = await Reflect.apply(target, receiver, args);
            const file = args[0];
            if (isNewReceipt(file) && typeof stat.size === 'number') {
              observations.push(readWorkspaceMetadata(workspace.metadataPath)?.currentTaskId);
              if (fault !== 'cancelled') stat.size = 1024 * 1024 + 1;
              else if (observations.length === 1) await tasks.cancel(path.basename(file, '.jsonl'));
            }
            return stat;
          },
        }));
        if (fault === 'cleanup') {
          t.mock.method(fsPromises, 'unlink', new Proxy(fsPromises.unlink, {
            apply(target, receiver, args) {
              if (isNewReceipt(args[0])) {
                return Promise.reject(Object.assign(new Error('EACCES: fixture blocked cleanup of the new receipt'), { code: 'EACCES' }));
              }
              return Reflect.apply(target, receiver, args);
            },
          }));
        }
      } else {
        const conversationId = 'fresh-review';
        const policyPath = path.join(workspace.copyDirectory, '.agents', 'bridge-execution-policy.json');
        t.mock.method(fsPromises, 'writeFile', new Proxy(fsPromises.writeFile, {
          async apply(target, receiver, args) {
            const written = await Reflect.apply(target, receiver, args);
            if (args[0] === policyPath) {
              const { executionId, receiptPath, policy } = JSON.parse(args[1] as string);
              assert.equal(receiptPath, path.join(receiptsDirectory, `${executionId}.jsonl`));
              assert.ok(isNewReceipt(receiptPath));
              // Only the decision appended during launch should count for this turn.
              receiptPrefix = JSON.stringify({ executionId, policySha256: policy.sha256, conversationId, toolName: 'view_file', decision: 'allow' }) + '\n';
              await fsPromises.appendFile(receiptPath, receiptPrefix);
            }
            return written;
          },
        }));
        adapter.nextBehavior = () => {
          occupantAtLaunch = readWorkspaceMetadata(workspace.metadataPath)?.currentTaskId;
          return {
            conversationId,
            structuredOutput: { summary: 'Reviewed the source', reviewedFiles: ['source.txt'], findings: [], unverified: ['Host build not run'] },
          };
        };
      }
      syncBuiltinESMExports();
      result = await waitForTask(tasks, (await tasks.run({
        prompt: 'Read the source',
        workingDirectory: repo,
        role: 'reviewer',
        mode: 'read-only',
      })).taskId);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }

    const metadata = readWorkspaceMetadata(workspace.metadataPath);
    const receiptPath = path.join(receiptsDirectory, `${result.taskId}.jsonl`);
    if (fault) {
      assert.equal(result.status, fault === 'cancelled' ? 'cancelled' : 'failed');
      if (fault === 'cleanup') {
        assert.equal(result.error?.code, 'EXECUTION_POLICY_CLEANUP_FAILED');
        assert.match(result.error?.message ?? '', /RECEIPT_LIMIT_EXCEEDED/);
        assert.match(result.error?.message ?? '', /fixture blocked cleanup of the new receipt/);
      } else {
        assert.equal(result.error?.code, fault === 'cancelled' ? 'TASK_CANCELLED' : 'RECEIPT_LIMIT_EXCEEDED');
      }
      assert.equal(adapter.calls.length, before);
      assert.ok(observations.length > 0, 'the receipt read must be exercised');
      assert.equal(metadata?.currentTaskId, undefined, 'preparation failure must not publish a new occupant');
      assert.ok(observations.every(occupant => occupant === undefined), 'receipt verification must happen before publication');
      assert.equal(metadata?.currentLineageId, undefined);
      assert.equal(metadata?.fencedReason, 'prepare');
      assert.equal(existsSync(path.join(workspace.copyDirectory, '.agents', 'bridge-execution-hook.mjs')), false);
      assert.equal(existsSync(archiveDirectoryFor(stateDirectory, result.taskId)), false);
      assert.equal(existsSync(receiptPath), fault === 'cleanup');
    } else {
      assert.equal(result.status, 'completed', JSON.stringify(result.error));
      assert.equal(adapter.calls.length, before + 1);
      assert.equal(occupantAtLaunch, result.taskId);
      assert.equal(metadata?.currentTaskId, result.taskId);
      assert.equal(metadata?.fencedAt, undefined);
      assert.ok(receiptPrefix);
      assert.equal(result.agentPolicyReceipt?.decisionCount, 1);
      const { manifest } = await loadVerifiedTaskArchive(stateDirectory, result.taskId, { verifyAllBlobs: true });
      assert.equal(manifest.mode, 'read-only');
      assert.equal(manifest.executionPolicy?.executionId, result.taskId);
      assert.ok(manifest.receipt);
      assert.equal(manifest.receipt.executionId, result.taskId);
      assert.equal(manifest.receipt.receiptPath, receiptPath);
      assert.ok(manifest.receipt.bytes > Buffer.byteLength(receiptPrefix));
    }
    await loadVerifiedTaskArchive(stateDirectory, prior.taskId, { expectedManifestSha256: priorArchive.manifestSha256, verifyAllBlobs: true });
    assert.deepEqual(await readFile(priorReceiptPath), priorReceiptBytes);
  });
}

for (const route of ['handoff', 'live resume', 'archived resume'] as const) {
  for (const fault of ['preparation', 'verification', undefined] as const) {
    const outcome = fault
      ? `rejects policy ${fault} failure before publication`
      : 'launches with its published policy and archives its own receipt';
    test(`read-only ${route} ${outcome}`, async t => {
      const root = await realpath(mkdtempSync(path.join(os.tmpdir(), 'bg-policy-publication-')));
      const stateDirectory = path.join(root, 'state');
      await mkdir(stateDirectory, { recursive: true });
      const repo = await createRepo(root, 'repo');
      const config = loadConfig({
        AGY_PATH: process.execPath,
        DEFAULT_TIMEOUT_SECONDS: '30',
        BRIDGE_TEST_EXECUTOR: 'agy',
        BRIDGE_STATE_DIRECTORY: stateDirectory,
      });
      const adapter = new ScriptedReviewAdapter(config);
      const tasks = new TaskManager(adapter, config);
      t.after(async () => {
        await tasks.shutdown();
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      });

      const workspace = canonicalWorkspacePaths(stateDirectory, repo);
      const sourceFile = path.join(repo, 'source.txt');
      const sourceBytes = await readFile(sourceFile);
      const writeCheckpoint = async (file: string) => {
        adapter.nextBehavior = ({ cwd }) => ({
          onRun: () => writeFileSync(path.join(cwd, file), `${file} checkpoint\n`, 'utf8'),
        });
        const result = await waitForTask(tasks, (await tasks.run({
          prompt: `Write ${file}`,
          workingDirectory: repo,
          allowedTools: ['view_file', 'write_to_file'],
          mcpServers: [],
        })).taskId);
        assert.equal(result.status, 'completed', JSON.stringify(result.error));
        return result;
      };
      const write = await writeCheckpoint('work.txt');
      const context = await tasks.context(write.taskId);
      const review = {
        summary: 'Reviewed work.txt',
        reviewedFiles: ['work.txt'],
        findings: [],
        unverified: ['Host build not run'],
      };
      const startHandoff = () => tasks.run({
        prompt: 'Review the write checkpoint',
        workingDirectory: repo,
        contextTaskId: write.taskId,
        expectedContextSha256: context.treeSha256,
        role: 'reviewer',
        mode: 'read-only',
      });
      const priorTasks = [write];
      let reviewTaskId: string | undefined;
      if (route !== 'handoff') {
        adapter.nextBehavior = () => ({ structuredOutput: review });
        const initialReview = await waitForTask(tasks, (await startHandoff()).taskId);
        assert.equal(initialReview.status, 'completed', JSON.stringify(initialReview.error));
        reviewTaskId = initialReview.taskId;
        priorTasks.push(initialReview);
        if (route === 'archived resume') priorTasks.push(await writeCheckpoint('displaced.txt'));
      }
      assert.equal(readWorkspaceMetadata(workspace.metadataPath)?.currentTaskId, priorTasks.at(-1)!.taskId);
      const checkpoints = await Promise.all(priorTasks.map(async ({ taskId }) => {
        const { manifest } = await loadVerifiedTaskArchive(stateDirectory, taskId, { verifyAllBlobs: true });
        assert.ok(manifest.receipt);
        const receiptPath = manifest.receipt.receiptPath;
        return { taskId, sha256: manifest.manifestSha256, receiptPath, receiptBytes: await readFile(receiptPath) };
      }));
      const receiptsDirectory = path.dirname(checkpoints[0]!.receiptPath);
      assert.equal(receiptsDirectory, path.join(stateDirectory, 'execution-receipts'));
      const hook = '.agents/bridge-execution-hook.mjs';
      const observed: {
        launch?: { occupant?: string; receipts: string[]; bytes: string };
        receiptMkdir?: { occupant?: string };
        verification?: { occupant?: string };
      } = {};
      adapter.nextBehavior = ({ cwd }) => {
        if (!fault) {
          assert.equal(cwd, workspace.copyDirectory);
          assert.ok(readFileSync(path.join(cwd, hook)).length > 0);
          observed.launch = {
            occupant: readWorkspaceMetadata(workspace.metadataPath)?.currentTaskId,
            receipts: readdirSync(receiptsDirectory),
            bytes: readFileSync(path.join(cwd, 'work.txt'), 'utf8'),
          };
        }
        return { structuredOutput: review };
      };

      const previousCalls = adapter.calls.length;
      try {
        if (fault) {
          // Keep the previous policy readable; inject the fault only in the new staging or verification.
          t.mock.method(fsPromises, 'mkdir', new Proxy(fsPromises.mkdir, {
            apply(target, receiver, args) {
              if (args[0] === receiptsDirectory) {
                observed.receiptMkdir = { occupant: readWorkspaceMetadata(workspace.metadataPath)?.currentTaskId };
                if (fault === 'preparation') {
                  return Promise.reject(Object.assign(new Error('EACCES: fixture blocked mkdir of execution-receipts'), { code: 'EACCES' }));
                }
              }
              return Reflect.apply(target, receiver, args);
            },
          }));
          if (fault === 'verification') {
            t.mock.method(fsPromises, 'readFile', new Proxy(fsPromises.readFile, {
              async apply(target, receiver, args) {
                const content = await Reflect.apply(target, receiver, args);
                if (!observed.receiptMkdir || observed.verification || args[0] !== path.join(workspace.copyDirectory, hook)) {
                  return content;
                }
                assert.ok(Buffer.isBuffer(content) && content.length > 0);
                observed.verification = { occupant: readWorkspaceMetadata(workspace.metadataPath)?.currentTaskId };
                const wrongBytes = Buffer.from(content);
                wrongBytes[0] = wrongBytes[0]! ^ 1;
                return wrongBytes;
              },
            }));
          }
          syncBuiltinESMExports();
        }

        const started = reviewTaskId
          ? await tasks.resume({ prompt: 'Continue the review', workingDirectory: repo }, reviewTaskId)
          : await startHandoff();
        const result = await waitForTask(tasks, started.taskId);
        const metadata = readWorkspaceMetadata(workspace.metadataPath);
        if (fault) {
          assert.equal(result.status, 'failed');
          if (fault === 'preparation') {
            assert.equal(result.error?.code, 'AGY_PROCESS_FAILED');
            assert.match(result.error?.message ?? '', /fixture blocked mkdir of execution-receipts/);
          } else {
            assert.equal(result.error?.code, 'EXECUTION_POLICY_VERIFICATION_FAILED');
            assert.match(result.error?.message ?? '', /File hash mismatch for \.agents\/bridge-execution-hook\.mjs/);
          }
          assert.equal(adapter.calls.length, previousCalls);
          assert.equal(metadata?.currentTaskId, undefined, 'policy failure must not publish the failed task');
          assert.ok(observed.receiptMkdir);
          assert.equal(observed.receiptMkdir.occupant, undefined);
          if (fault === 'verification') {
            assert.ok(observed.verification);
            assert.equal(observed.verification.occupant, undefined);
          }
          if (route === 'live resume') {
            assert.equal(readFileSync(path.join(workspace.copyDirectory, 'work.txt'), 'utf8'), 'work.txt checkpoint\n');
          }
          assert.equal(metadata?.currentLineageId, undefined);
          assert.equal(metadata?.fencedReason, route === 'live resume' ? 'prepare' : 'restore');
          assert.equal(existsSync(path.join(workspace.copyDirectory, hook)), false);
          assert.equal(existsSync(archiveDirectoryFor(stateDirectory, result.taskId)), false);
          assert.equal(existsSync(path.join(receiptsDirectory, `${result.taskId}.jsonl`)), false);
          await assert.rejects(tasks.preview(result.taskId), { code: 'TASK_NOT_READY' });
          await assert.rejects(tasks.resume({ prompt: 'Retry the failed turn', workingDirectory: repo }, result.taskId), { code: 'INVALID_SESSION' });
        } else {
          assert.equal(result.status, 'completed', JSON.stringify(result.error));
          assert.equal(adapter.calls.length, previousCalls + 1);
          assert.equal(observed.launch?.occupant, result.taskId);
          assert.equal(observed.launch?.bytes, 'work.txt checkpoint\n');
          assert.equal(metadata?.currentTaskId, result.taskId);
          assert.equal(metadata?.fencedAt, undefined);
          assert.ok(result.agentPolicyReceipt);
          assert.equal(result.agentPolicyReceipt.deniedCount, 0);
          const { manifest } = await loadVerifiedTaskArchive(stateDirectory, result.taskId, { verifyAllBlobs: true });
          assert.equal(manifest.mode, 'read-only');
          assert.equal(manifest.executionPolicy?.executionId, result.taskId);
          assert.equal(manifest.executionPolicy?.policy.sha256, result.agentPolicy?.sha256);
          assert.ok(manifest.receipt);
          const { executionId, bytes, receiptPath } = manifest.receipt;
          assert.equal(executionId, result.taskId);
          assert.ok(bytes > 0);
          assert.ok(observed.launch?.receipts.includes(path.basename(receiptPath)));
          assert.equal(checkpoints.some(checkpoint => checkpoint.receiptPath === receiptPath), false);
          assert.equal((await tasks.preview(result.taskId)).sha256, manifest.patchSha256);
        }
      } finally {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      }

      assert.deepEqual(await readFile(sourceFile), sourceBytes);
      for (const file of ['work.txt', 'displaced.txt']) assert.equal(existsSync(path.join(repo, file)), false);
      for (const checkpoint of checkpoints) {
        const { manifest } = await loadVerifiedTaskArchive(stateDirectory, checkpoint.taskId, {
          expectedManifestSha256: checkpoint.sha256,
          verifyAllBlobs: true,
        });
        assert.equal((await tasks.preview(checkpoint.taskId)).sha256, manifest.patchSha256);
        assert.deepEqual(await readFile(checkpoint.receiptPath), checkpoint.receiptBytes);
      }
    });
  }
}

test('E89: captureArchivePreviewAndBaseline matches previewProjectCopy + fingerprintProjectCopy on unchanged fast path and changed diff path, and rejects TOCTOU HEAD swap', async t => {
  const root = await realpath(mkdtempSync(path.join(os.tmpdir(), 'bg-e89-capture-')));
  const stateDir = path.join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  const repo = await createRepo(root, 'repo');
  await mkdir(path.join(repo, 'sub'), { recursive: true });
  await writeFile(path.join(repo, 'sub', 'nested.txt'), 'nested-bytes\n', 'utf8');
  await writeFile(path.join(repo, 'empty.bin'), Buffer.alloc(0));
  if (process.platform !== 'win32') {
    await writeFile(path.join(repo, 'script.sh'), '#!/bin/sh\necho ok\n', 'utf8');
    await chmod(path.join(repo, 'script.sh'), 0o755);
  }
  const config = loadConfig({
    AGY_PATH: process.execPath,
    DEFAULT_TIMEOUT_SECONDS: '30',
    BRIDGE_TEST_EXECUTOR: 'agy',
    BRIDGE_STATE_DIRECTORY: stateDir,
  });
  t.after(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const project = await createProjectCopy(repo, undefined, undefined, config, [], undefined, {
    stateDirectory: stateDir,
    lineageId: randomUUID(),
    taskId: randomUUID(),
  });

  // 1. Unchanged fast path matches previewProjectCopy + fingerprintProjectCopy byte for byte.
  const capturedUnchanged = await captureArchivePreviewAndBaseline(project, config);
  const expectedPreviewUnchanged = await previewProjectCopy(project, config);
  const expectedTreeUnchanged = await fingerprintProjectCopy(project, config);
  assert.deepEqual(capturedUnchanged.preview, expectedPreviewUnchanged);
  assert.equal(capturedUnchanged.treeSha256, expectedTreeUnchanged);

  const expectedPaths = ['empty.bin', ...(process.platform !== 'win32' ? ['script.sh'] : []), 'source.txt', 'sub/nested.txt']
    .sort((a, b) => a.localeCompare(b));
  assert.deepEqual(capturedUnchanged.baselineBlobs.map(b => b.path), expectedPaths);
  const emptyEntry = capturedUnchanged.baselineBlobs.find(b => b.path === 'empty.bin')!;
  assert.equal(emptyEntry.bytes.length, 0);
  assert.equal(emptyEntry.mode, 0o644);
  if (process.platform !== 'win32') {
    const scriptEntry = capturedUnchanged.baselineBlobs.find(b => b.path === 'script.sh')!;
    assert.equal(scriptEntry.mode, 0o755);
  }

  // 1b. Gitignored directory in an otherwise unchanged copy falls back cleanly and matches previewProjectCopy + fingerprintProjectCopy.
  const repoIgnored = await createRepo(root, 'repo-ignored');
  await writeFile(path.join(repoIgnored, '.gitignore'), 'ignored-out/\n', 'utf8');
  const projectIgnored = await createProjectCopy(repoIgnored, undefined, undefined, config);
  t.after(() => {
    rmSync(projectIgnored.copyDirectory, { recursive: true, force: true });
    rmSync(projectIgnored.gitDirectory, { recursive: true, force: true });
  });
  await mkdir(path.join(projectIgnored.copyDirectory, 'ignored-out'), { recursive: true });
  await writeFile(path.join(projectIgnored.copyDirectory, 'ignored-out', 'artifact.txt'), 'ignored-artifact\n', 'utf8');
  const capturedIgnored = await captureArchivePreviewAndBaseline(projectIgnored, config);
  const expectedPreviewIgnored = await previewProjectCopy(projectIgnored, config);
  const expectedTreeIgnored = await fingerprintProjectCopy(projectIgnored, config);
  assert.deepEqual(capturedIgnored.preview, expectedPreviewIgnored);
  assert.equal(capturedIgnored.treeSha256, expectedTreeIgnored);
  assert.deepEqual(capturedIgnored.preview.files, []);

  // 2. Modified, added, and deleted files fall back to verified-worktree diff and match byte for byte.
  await writeFile(path.join(project.copyDirectory, 'source.txt'), 'modified-source\n', 'utf8');
  await writeFile(path.join(project.copyDirectory, 'added.txt'), 'added-bytes\n', 'utf8');
  await rm(path.join(project.copyDirectory, 'empty.bin'));

  const capturedChanged = await captureArchivePreviewAndBaseline(project, config);
  const expectedPreviewChanged = await previewProjectCopy(project, config);
  const expectedTreeChanged = await fingerprintProjectCopy(project, config);
  assert.deepEqual(capturedChanged.preview, expectedPreviewChanged);
  assert.equal(capturedChanged.treeSha256, expectedTreeChanged);
  assert.deepEqual(capturedChanged.preview.files, [
    { status: 'A', path: 'added.txt' },
    { status: 'D', path: 'empty.bin' },
    { status: 'M', path: 'source.txt' },
  ]);
  assert.deepEqual(capturedChanged.baselineBlobs, capturedUnchanged.baselineBlobs);

  // 3. Mode-only change on non-Windows takes diff path and matches previewProjectCopy + fingerprintProjectCopy.
  if (process.platform !== 'win32') {
    const projectMode = await createProjectCopy(repo, undefined, undefined, config);
    t.after(() => {
      rmSync(projectMode.copyDirectory, { recursive: true, force: true });
      rmSync(projectMode.gitDirectory, { recursive: true, force: true });
    });
    await chmod(path.join(projectMode.copyDirectory, 'script.sh'), 0o644);
    const capturedMode = await captureArchivePreviewAndBaseline(projectMode, config);
    const expectedPreviewMode = await previewProjectCopy(projectMode, config);
    const expectedTreeMode = await fingerprintProjectCopy(projectMode, config);
    assert.deepEqual(capturedMode.preview, expectedPreviewMode);
    assert.equal(capturedMode.treeSha256, expectedTreeMode);
    assert.deepEqual(capturedMode.preview.files, [{ status: 'M', path: 'script.sh' }]);
  }

  // 4. TOCTOU HEAD swap during unchanged fast path rejects with CONTEXT_CHANGED.
  const projectToctou = await createProjectCopy(repo, undefined, undefined, config);
  t.after(() => {
    rmSync(projectToctou.copyDirectory, { recursive: true, force: true });
    rmSync(projectToctou.gitDirectory, { recursive: true, force: true });
  });
  const firstHead = execFileSync('git', ['--git-dir=' + projectToctou.gitDirectory, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const secondHead = execFileSync(
    'git',
    ['--git-dir=' + projectToctou.gitDirectory, '-c', 'user.name=Test', '-c', 'user.email=test@invalid.local', 'commit-tree', `${firstHead}^{tree}`, '-p', firstHead, '-m', 'second'],
    { encoding: 'utf8' },
  ).trim();
  let reads = 0;
  let swapped = false;
  const baseSkills = projectToctou.providedSkills;
  Object.defineProperty(projectToctou, 'providedSkills', {
    configurable: true,
    get() {
      reads += 1;
      if (!swapped && reads === 5) {
        swapped = true;
        execFileSync('git', ['--git-dir=' + projectToctou.gitDirectory, 'update-ref', 'HEAD', secondHead]);
      }
      return baseSkills;
    },
  });
  await assert.rejects(
    () => captureArchivePreviewAndBaseline(projectToctou, config),
    err => err instanceof BridgeError && err.code === 'CONTEXT_CHANGED',
  );
  assert.equal(swapped, true);
});

test('E89: live-occupant resume with pre-attempt tree reuse detects pre-resume disk edit and refuses absent-conversation fallback if files changed during failed attempt', async t => {
  const root = await realpath(mkdtempSync(path.join(os.tmpdir(), 'bg-e89-live-resume-')));
  const mockCliPath = path.join(root, 'live-resume-cli.mjs');
  const behaviorFile = path.join(root, 'behavior.json');
  const logFile = path.join(root, 'invocations.jsonl');
  writeFileSync(mockCliPath, `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.2.11'); process.exit(0); }
if (args.includes('--help')) {
  console.log('Usage: agy --sandbox --input-format stream-json --output-format stream-json --mode plan accept-edits --model --conversation --new-project --add-dir --json-schema models');
  process.exit(0);
}
if (args[0] === 'models') { console.log('mock-pro Mock Pro'); process.exit(0); }
let stdin = '';
for await (const chunk of process.stdin) stdin += chunk;
JSON.parse(stdin.trim());
const convIdx = args.indexOf('--conversation');
const convId = convIdx >= 0 ? args[convIdx + 1] : null;
const checkpointPath = path.join(process.cwd(), 'checkpoint.txt');
const observedCheckpoint = existsSync(checkpointPath) ? readFileSync(checkpointPath, 'utf8') : null;
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ convId, observedCheckpoint }) + '\\n', 'utf8');
const mode = JSON.parse(readFileSync(${JSON.stringify(behaviorFile)}, 'utf8')).mode;
if (mode === 'initial') {
  writeFileSync(checkpointPath, 'v1\\n', 'utf8');
  console.log(JSON.stringify({ event: 'init', conversation_id: 'live-conv-1', init: { model: 'mock-pro' } }));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'live-conv-1', status: 'SUCCESS', response: 'saved v1' } }));
  process.exit(0);
}
if (mode === 'mutate-then-missing' && convId === 'live-conv-1') {
  writeFileSync(path.join(process.cwd(), 'mutated.txt'), 'mutated-during-attempt\\n', 'utf8');
  process.stderr.write('Error: conversation live-conv-1 not found\\n');
  process.exit(1);
}
if (mode === 'revert-to-v1-then-missing' && convId === 'live-conv-1') {
  writeFileSync(checkpointPath, 'v1\\n', 'utf8');
  process.stderr.write('Error: conversation live-conv-1 not found\\n');
  process.exit(1);
}
if (mode === 'clean-missing-or-fresh') {
  if (convId === 'live-conv-1') {
    process.stderr.write('Error: conversation live-conv-1 not found\\n');
    process.exit(1);
  }
  console.log(JSON.stringify({ event: 'init', conversation_id: 'fresh-conv-2', init: { model: 'mock-pro' } }));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'fresh-conv-2', status: 'SUCCESS', response: 'fresh completed' } }));
  process.exit(0);
}
process.exit(2);
`, 'utf8');

  const managers: TaskManager[] = [];
  t.after(async () => {
    for (const manager of managers) await manager.shutdown();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const readInvocations = () => existsSync(logFile)
    ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { convId: string | null; observedCheckpoint: string | null })
    : [];

  const setupCase = async (name: string) => {
    const repo = await createRepo(root, `repo-${name}`);
    const stateDir = path.join(root, `state-${name}`);
    mkdirSync(stateDir, { recursive: true });
    const config = loadConfig({
      AGY_PATH: process.execPath,
      DEFAULT_TIMEOUT_SECONDS: '30',
      BRIDGE_TEST_EXECUTOR: 'agy',
      BRIDGE_STATE_DIRECTORY: stateDir,
    });
    const cli = new CliAdapter(config, [mockCliPath]);
    await cli.discover();
    const tasks = new TaskManager(cli, config);
    managers.push(tasks);
    writeFileSync(behaviorFile, JSON.stringify({ mode: 'initial' }), 'utf8');
    const base = await waitForTask(tasks, (await tasks.run({ prompt: 'create v1', workingDirectory: repo })).taskId);
    assert.equal(base.status, 'completed', JSON.stringify(base.error));
    return { repo, stateDir, tasks, base, canonical: canonicalWorkspacePaths(stateDir, repo) };
  };

  // 1. Unchanged live-occupant resume: mutating during failed attempt refuses fallback.
  const case1 = await setupCase('unchanged-mutated');
  writeFileSync(behaviorFile, JSON.stringify({ mode: 'mutate-then-missing' }), 'utf8');
  const before1 = readInvocations().length;
  const failed1 = await waitForTask(case1.tasks, (await case1.tasks.resume({ prompt: 'resume 1', workingDirectory: case1.repo }, case1.base.taskId)).taskId);
  assert.equal(failed1.status, 'failed');
  assert.equal(failed1.error?.code, 'AGY_CONVERSATION_NOT_FOUND');
  assert.equal(readInvocations().length, before1 + 1);

  // 2. Pre-resume disk edit + attempt reverts back to archived v1 -> Node verification detects pre-resume edit,
  //    falls back to fingerprintProjectCopy, and refuses absent-conversation fallback when attempt reverts to v1.
  const case2 = await setupCase('pre-edit-reverted');
  writeFileSync(path.join(case2.canonical.copyDirectory, 'checkpoint.txt'), 'pre-resume-disk-edit\n', 'utf8');
  writeFileSync(behaviorFile, JSON.stringify({ mode: 'revert-to-v1-then-missing' }), 'utf8');
  const before2 = readInvocations().length;
  const failed2 = await waitForTask(case2.tasks, (await case2.tasks.resume({ prompt: 'resume 2', workingDirectory: case2.repo }, case2.base.taskId)).taskId);
  assert.equal(failed2.status, 'failed');
  assert.equal(failed2.error?.code, 'AGY_CONVERSATION_NOT_FOUND');
  assert.equal(readInvocations().length, before2 + 1);

  // 3. Pre-resume disk edit + clean no-op failed attempt -> detects pre-resume edit, computes live tree hash,
  //    and allows absent-conversation fallback once while preserving pre-resume disk edit.
  const case3 = await setupCase('pre-edit-clean');
  writeFileSync(path.join(case3.canonical.copyDirectory, 'checkpoint.txt'), 'pre-resume-disk-edit\n', 'utf8');
  writeFileSync(behaviorFile, JSON.stringify({ mode: 'clean-missing-or-fresh' }), 'utf8');
  const before3 = readInvocations().length;
  const recovered3 = await waitForTask(case3.tasks, (await case3.tasks.resume({ prompt: 'resume 3', workingDirectory: case3.repo }, case3.base.taskId)).taskId);
  assert.equal(recovered3.status, 'completed', JSON.stringify(recovered3.error));
  assert.equal(recovered3.sessionId, 'fresh-conv-2');
  const inv3 = readInvocations().slice(before3);
  assert.equal(inv3.length, 2);
  assert.equal(inv3[0]!.convId, 'live-conv-1');
  assert.equal(inv3[1]!.convId, null);
  assert.equal(inv3[1]!.observedCheckpoint, 'pre-resume-disk-edit\n');
});

test('R1: live-occupant resume refuses absent-conversation fallback when archived gitignored file is unignored and deleted during failed attempt', async t => {
  const root = await realpath(mkdtempSync(path.join(os.tmpdir(), 'bg-r1-ignored-')));
  const stateDir = path.join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  const repo = await createRepo(root, 'repo');
  mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
  writeFileSync(path.join(repo, '.git', 'info', 'exclude'), 'scratch.txt\n', 'utf8');

  const mockCliPath = path.join(root, 'r1-cli.mjs');
  const behaviorFile = path.join(root, 'behavior.json');
  const logFile = path.join(root, 'invocations.jsonl');
  writeFileSync(mockCliPath, `
import { appendFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.2.11'); process.exit(0); }
if (args.includes('--help')) {
  console.log('Usage: agy --sandbox --input-format stream-json --output-format stream-json --mode plan accept-edits --model --conversation --new-project --add-dir --json-schema models');
  process.exit(0);
}
if (args[0] === 'models') { console.log('mock-pro Mock Pro'); process.exit(0); }
let stdin = '';
for await (const chunk of process.stdin) stdin += chunk;
JSON.parse(stdin.trim());
const convIdx = args.indexOf('--conversation');
const convId = convIdx >= 0 ? args[convIdx + 1] : null;
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ convId }) + '\\n', 'utf8');
const mode = JSON.parse(readFileSync(${JSON.stringify(behaviorFile)}, 'utf8')).mode;
if (mode === 'initial') {
  writeFileSync(path.join(process.cwd(), 'scratch.txt'), 'ignored-when-archived\\n', 'utf8');
  console.log(JSON.stringify({ event: 'init', conversation_id: 'r1-conv-1', init: { model: 'mock-pro' } }));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'r1-conv-1', status: 'SUCCESS', response: 'created scratch' } }));
  process.exit(0);
}
if (mode === 'delete-scratch-then-missing' && convId === 'r1-conv-1') {
  rmSync(path.join(process.cwd(), 'scratch.txt'), { force: true });
  process.stderr.write('Error: conversation r1-conv-1 not found\\n');
  process.exit(1);
}
process.exit(2);
`, 'utf8');

  const config = loadConfig({
    AGY_PATH: process.execPath,
    DEFAULT_TIMEOUT_SECONDS: '30',
    BRIDGE_TEST_EXECUTOR: 'agy',
    BRIDGE_STATE_DIRECTORY: stateDir,
  });
  const cli = new CliAdapter(config, [mockCliPath]);
  await cli.discover();
  const tasks = new TaskManager(cli, config);
  t.after(async () => {
    await tasks.shutdown();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  writeFileSync(behaviorFile, JSON.stringify({ mode: 'initial' }), 'utf8');
  const initial = await waitForTask(tasks, (await tasks.run({ prompt: 'create scratch', workingDirectory: repo })).taskId);
  assert.equal(initial.status, 'completed', JSON.stringify(initial.error));

  const archive = await loadVerifiedTaskArchive(stateDir, initial.taskId);
  assert.equal(archive.manifest.files.some(entry => entry.path === 'scratch.txt'), true);

  // Unignore scratch.txt in source .git/info/exclude before resuming.
  writeFileSync(path.join(repo, '.git', 'info', 'exclude'), '', 'utf8');

  writeFileSync(behaviorFile, JSON.stringify({ mode: 'delete-scratch-then-missing' }), 'utf8');
  const invocationsBefore = existsSync(logFile)
    ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).length
    : 0;
  const resumed = await waitForTask(tasks, (await tasks.resume({ prompt: 'resume after unignore', workingDirectory: repo }, initial.taskId)).taskId);
  assert.equal(resumed.status, 'failed');
  assert.equal(resumed.error?.code, 'AGY_CONVERSATION_NOT_FOUND');
  const invocationsAfter = readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).length;
  assert.equal(invocationsAfter - invocationsBefore, 1);
});

test('R2: captureArchivePreviewAndBaseline tracks POSIX owner-execute bit (0o755 -> 0o655) matching Git 100755/100644 semantics', async t => {
  if (process.platform === 'win32') return;
  const root = await realpath(mkdtempSync(path.join(os.tmpdir(), 'bg-r2-mode-')));
  const stateDir = path.join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  const repo = await createRepo(root, 'repo');
  await writeFile(path.join(repo, 'script.sh'), '#!/bin/sh\necho ok\n', 'utf8');
  await chmod(path.join(repo, 'script.sh'), 0o755);
  const config = loadConfig({
    AGY_PATH: process.execPath,
    DEFAULT_TIMEOUT_SECONDS: '30',
    BRIDGE_TEST_EXECUTOR: 'agy',
    BRIDGE_STATE_DIRECTORY: stateDir,
  });
  const project = await createProjectCopy(repo, undefined, undefined, config);
  t.after(() => {
    rmSync(project.copyDirectory, { recursive: true, force: true });
    rmSync(project.gitDirectory, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  await chmod(path.join(project.copyDirectory, 'script.sh'), 0o655);
  const captured = await captureArchivePreviewAndBaseline(project, config);
  const expectedPreview = await previewProjectCopy(project, config);
  const expectedTree = await fingerprintProjectCopy(project, config);
  assert.deepEqual(captured.preview, expectedPreview);
  assert.equal(captured.treeSha256, expectedTree);
  assert.deepEqual(captured.preview.files, [{ status: 'M', path: 'script.sh' }]);
});

test('R3: captureArchivePreviewAndBaseline rejects late HEAD swap during verifyManagedCopy in unchanged fast path with CONTEXT_CHANGED', async t => {
  const root = await realpath(mkdtempSync(path.join(os.tmpdir(), 'bg-r3-late-head-')));
  const stateDir = path.join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  const repo = await createRepo(root, 'repo');
  const config = loadConfig({
    AGY_PATH: process.execPath,
    DEFAULT_TIMEOUT_SECONDS: '30',
    BRIDGE_TEST_EXECUTOR: 'agy',
    BRIDGE_STATE_DIRECTORY: stateDir,
  });
  const project = await createProjectCopy(repo, undefined, undefined, config);
  t.after(() => {
    rmSync(project.copyDirectory, { recursive: true, force: true });
    rmSync(project.gitDirectory, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const firstHead = execFileSync('git', ['--git-dir=' + project.gitDirectory, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const secondHead = execFileSync(
    'git',
    ['--git-dir=' + project.gitDirectory, '-c', 'user.name=Test', '-c', 'user.email=test@invalid.local', 'commit-tree', `${firstHead}^{tree}`, '-p', firstHead, '-m', 'second'],
    { encoding: 'utf8' },
  ).trim();

  let reads = 0;
  let swapped = false;
  const baseSkills = project.providedSkills;
  Object.defineProperty(project, 'providedSkills', {
    configurable: true,
    get() {
      reads += 1;
      // 6th read occurs inside verifyManagedCopy after inspectCopyFiles completes.
      if (!swapped && reads === 6) {
        swapped = true;
        execFileSync('git', ['--git-dir=' + project.gitDirectory, 'update-ref', 'HEAD', secondHead]);
      }
      return baseSkills;
    },
  });

  await assert.rejects(
    () => captureArchivePreviewAndBaseline(project, config),
    err => err instanceof BridgeError && err.code === 'CONTEXT_CHANGED',
  );
  assert.equal(swapped, true);
});

test('R4: restoreTaskCheckpointIntoWorkspace rejects newly blocked baseline file with CONTEXT_CHANGED while keeping BLOCKED_FILE_DETECTED for generated secrets and archiving', async t => {
  const root = await realpath(mkdtempSync(path.join(os.tmpdir(), 'bg-r4-restore-error-')));
  const stateDir = path.join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  const repo = await createRepo(root, 'repo');
  const config = loadConfig({
    AGY_PATH: process.execPath,
    DEFAULT_TIMEOUT_SECONDS: '30',
    BRIDGE_TEST_EXECUTOR: 'agy',
    BRIDGE_STATE_DIRECTORY: stateDir,
  });
  t.after(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const taskId = randomUUID();
  const lineageId = randomUUID();
  const project = await createProjectCopy(repo, undefined, undefined, config, [], undefined, {
    stateDirectory: stateDir,
    lineageId,
    taskId,
  });
  await writeFile(path.join(project.copyDirectory, 'added.txt'), 'generated-work\n', 'utf8');
  const manifest = await archiveTaskCheckpoint({
    stateDirectory: stateDir,
    taskId,
    lineageId,
    mode: 'write',
    project,
    limits: config,
  });

  // Generated blocked file still throws BLOCKED_FILE_DETECTED even when baselineBlockedAsContextChanged is true.
  await assert.rejects(
    () => captureArchivePreviewAndBaseline(project, { ...config, secretExclusions: ['added.txt'] }, { baselineBlockedAsContextChanged: true }),
    err => err instanceof BridgeError && err.code === 'BLOCKED_FILE_DETECTED',
  );

  // Archiving a checkpoint with a blocked baseline file still throws BLOCKED_FILE_DETECTED.
  await assert.rejects(
    () => archiveTaskCheckpoint({
      stateDirectory: stateDir,
      taskId: randomUUID(),
      lineageId,
      mode: 'write',
      project,
      limits: { ...config, secretExclusions: ['source.txt'] },
    }),
    err => err instanceof BridgeError && err.code === 'BLOCKED_FILE_DETECTED',
  );

  // Restore with baseline file newly blocked by secret policy -> CONTEXT_CHANGED (not BLOCKED_FILE_DETECTED).
  await assert.rejects(
    () => restoreTaskCheckpointIntoWorkspace({
      stateDirectory: stateDir,
      sourceTaskId: taskId,
      expectedManifestSha256: manifest.manifestSha256,
      targetTaskId: randomUUID(),
      targetLineageId: randomUUID(),
      limits: { ...config, secretExclusions: ['source.txt'] },
    }),
    err => err instanceof BridgeError && err.code === 'CONTEXT_CHANGED',
  );
});
