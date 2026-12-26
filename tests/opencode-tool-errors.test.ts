import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Model } from '../src/cli-adapter.js';
import { loadConfig } from '../src/config.js';
import { discardProjectCopy } from '../src/isolation.js';
import { detectBubblewrap } from '../src/linux-executor.js';
import { compactTask } from '../src/messages.js';
import { classifyOpenCodeReadToolError, OpenCodeExecutionAdapter } from '../src/opencode-execution-adapter.js';
import { taskRecordSchema } from '../src/output-schemas.js';
import { StateStore } from '../src/state-store.js';
import { TaskManager } from '../src/task-manager.js';
import type { AcceptanceCriterion } from '../src/verification.js';
import { ControlledCliAdapter } from './controlled-cli-adapter.js';
import { discardFixtureOverlays, openCodeBwrapFixture, readOnlyOpenCodeFixture, requireOpenCodeBwrap, requireOpenCodeOverlay } from './opencode-bwrap-fixture.js';
import { waitForTask } from './wait-for-task.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MOCK_OPENCODE = path.resolve(HERE, '../../tests/mock-opencode.mjs');

class OpenCodeTestCliAdapter extends ControlledCliAdapter {
  override async listModels(): Promise<Model[]> {
    return [
      { id: 'opencode-go/mock-flash', name: 'Mock Flash' },
      { id: 'opencode-go/mock-pro', name: 'Mock Pro' },
    ];
  }
}

interface MockToolErrorEntry {
  tool: string;
  status: string;
  error?: string;
  input?: Record<string, unknown>;
  callID?: string;
  writeFile?: string;
}

function createWorkspace(t: { after(fn: () => Promise<void> | void): void }) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'bg-oc-toolerr-'));
  const repoDir = path.join(root, 'repo');
  const stateDir = path.join(root, 'state');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(path.join(repoDir, 'README.md'), 'hello\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

  const managers: TaskManager[] = [];
  t.after(async () => {
    for (const manager of managers) {
      await manager.shutdown();
    }
    try {
      const copies = new Map(
        new StateStore(stateDir)
          .load()
          .filter(entry => entry.project)
          .map(entry => [entry.project!.copyDirectory, entry.project!]),
      );
      for (const project of copies.values()) {
        await discardProjectCopy(project);
      }
    } catch {
      // Cleanup ignores missing or partially initialized test snapshots.
    }
    discardFixtureOverlays(stateDir);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const config = loadConfig({
    BRIDGE_STATE_DIRECTORY: stateDir,
    BRIDGE_TEST_EXECUTOR: 'agy',
    AGY_PATH: process.execPath,
  });

  return {
    root,
    repoDir,
    stateDir,
    config,
    track(manager: TaskManager) {
      managers.push(manager);
      return manager;
    },
  };
}

function createToolErrorsTasks(
  ws: ReturnType<typeof createWorkspace>,
  name: string,
  entries: readonly MockToolErrorEntry[],
  write = false,
): TaskManager {
  const detection = detectBubblewrap();
  const writeFixture = write ? openCodeBwrapFixture(ws.root, detection) : undefined;
  const entriesFile = path.join(writeFixture?.telemetry ?? ws.root, `${name}.json`);
  writeFileSync(entriesFile, JSON.stringify(entries), 'utf8');
  const containment = writeFixture ?? readOnlyOpenCodeFixture(ws.root, { ...detection, path: detection.path! }, { readonlyFiles: [entriesFile] });
  const cli = new OpenCodeTestCliAdapter(ws.config);
  const adapter = new OpenCodeExecutionAdapter({
    executable: process.execPath,
    prefixArgs: [MOCK_OPENCODE, '--scenario', 'tool-errors', '--tool-errors', entriesFile],
    ...containment,
  });
  return ws.track(new TaskManager(cli, ws.config, adapter));
}

test('T1) read-only task classifies grep and read missing-path errors, emits task.tool-errors, persists, and exposes toolErrors in compactTask', async t => {
  if (!requireOpenCodeBwrap(t)) return;
  const ws = createWorkspace(t);
  const tasks = createToolErrorsTasks(ws, 't1', [
    {
      tool: 'grep',
      status: 'error',
      input: { path: 'src/state-store.ts' },
      error: 'Search path does not exist: src/state-store.ts',
    },
    {
      tool: 'read',
      status: 'error',
      input: { path: '{cwd}/nope.ts' },
      error: 'File not found: {cwd}/nope.ts',
    },
  ]);

  const queued = await tasks.run({
    prompt: 'Inspect missing paths',
    workingDirectory: ws.repoDir,
    mode: 'read-only',
    model: 'opencode-go/mock-flash',
  });
  const record = await waitForTask(tasks, queued.taskId);

  assert.equal(record.status, 'completed', JSON.stringify(record.error));
  assert.ok(record.copyDirectory);
  assert.equal(record.toolErrors?.total, 2);
  assert.equal(record.toolErrors?.items.length, 2);
  assert.deepEqual(record.toolErrors?.items, [
    {
      toolName: 'grep',
      path: 'src/state-store.ts',
      reason: 'Search path does not exist: src/state-store.ts',
    },
    {
      toolName: 'read',
      path: `${record.copyDirectory}/nope.ts`,
      reason: `File not found: ${record.copyDirectory}/nope.ts`,
    },
  ]);

  const toolErrorEvents = tasks.readEvents(queued.taskId, 0, 1000).events.filter(e => e.type === 'task.tool-errors');
  assert.equal(toolErrorEvents.length, 1);
  assert.deepEqual(toolErrorEvents[0]?.data, record.toolErrors);

  const publicResult = tasks.result(queued.taskId).task;
  assert.deepEqual(publicResult.toolErrors, record.toolErrors);

  const compact = compactTask(record);
  assert.deepEqual(compact.toolErrors, record.toolErrors);
  assert.deepEqual(taskRecordSchema.parse(compact).toolErrors, record.toolErrors);

  const persisted = new StateStore(ws.stateDir).load().find(item => item.record.taskId === queued.taskId);
  assert.deepEqual(persisted?.record.toolErrors, record.toolErrors);
});

test('read errors: a turn with a suggested file completes and confirms the requested effort', async t => {
  const detection = detectBubblewrap();
  if (!requireOpenCodeBwrap(t, detection)) return;
  const ws = createWorkspace(t);
  writeFileSync(path.join(ws.repoDir, 'tracked.txt'), 'fixture\n');
  writeFileSync(path.join(ws.repoDir, 'soma.txt'), 'suggested file\n');
  execFileSync('git', ['add', 'tracked.txt', 'soma.txt'], { cwd: ws.repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'Read error fixture'], { cwd: ws.repoDir, stdio: 'ignore' });

  const script = path.resolve(HERE, '../../tests/opencode-tool-errors-fixture.mjs');
  const telemetry = path.join(realpathSync(ws.root), 'telemetry');
  const journal = path.join(telemetry, 'launches.jsonl');
  const containment = readOnlyOpenCodeFixture(ws.root, detection, {
    script,
    telemetry,
    readonlyFiles: [path.resolve(HERE, '../../tests/opencode-effort-fixture.mjs')],
  });
  const adapter = new OpenCodeExecutionAdapter({
    executable: process.execPath,
    prefixArgs: [script, journal, 'confirmed'],
    ...containment,
  });
  const tasks = ws.track(new TaskManager(new ControlledCliAdapter(ws.config), ws.config, undefined, {
    executors: [{ provider: 'opencode', adapter }],
  }));

  const queued = await tasks.run({
    provider: 'opencode',
    prompt: 'Inspect the copy',
    workingDirectory: ws.repoDir,
    mode: 'read-only',
    model: 'openai/gpt-6.2-sol',
    effort: 'high',
  });
  const record = await waitForTask(tasks, queued.taskId);
  assert.equal(record.status, 'completed', JSON.stringify(record.error));
  assert.equal(record.error, undefined);
  assert.deepEqual(record.toolErrors, {
    total: 1,
    items: [{ toolName: 'read', path: 'soma-2.txt', reason: fileSuggestions('soma-2.txt', 'soma.txt') }],
  });
  const persisted = new StateStore(ws.stateDir).load().find(item => item.record.taskId === queued.taskId);
  assert.deepEqual(persisted?.record.toolErrors, record.toolErrors);
  const result = record.result as { effectiveEffort?: string; effortVerification?: string; response?: string } | undefined;
  assert.equal(result?.effectiveEffort, 'high');
  assert.equal(result?.effortVerification, 'confirmed');
  assert.equal(result?.response, 'Fixture reply');

  const launches: { argv: string[] }[] = readFileSync(journal, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(launches.at(-1)?.argv, ['session', 'export', 'ses_effortFixture', '--standalone', '--sanitize']);
});

test('T2) read-only task classifies missing-folder read, binary read, and glob missing-path errors', async t => {
  if (!requireOpenCodeBwrap(t)) return;
  const ws = createWorkspace(t);
  const tasks = createToolErrorsTasks(ws, 't2', [
    {
      tool: 'read',
      status: 'error',
      input: { path: 'missing/dir/file.ts' },
      error: 'File not found: missing/dir/file.ts\n\nThe folder {cwd}/missing does not exist. The nearest folder that does is {cwd}.',
    },
    {
      tool: 'read',
      status: 'error',
      input: { path: 'sub/b.dat' },
      error: 'Cannot read binary file: sub/b.dat',
    },
    {
      tool: 'glob',
      status: 'error',
      input: { path: 'nodir' },
      error: 'Search path does not exist: nodir',
    },
  ]);

  const queued = await tasks.run({
    prompt: 'Inspect missing folder, binary file, and missing glob folder',
    workingDirectory: ws.repoDir,
    mode: 'read-only',
    model: 'opencode-go/mock-flash',
  });
  const record = await waitForTask(tasks, queued.taskId);

  assert.equal(record.status, 'completed', JSON.stringify(record.error));
  assert.equal(record.toolErrors?.total, 3);
  assert.equal(record.toolErrors?.items.length, 3);
  assert.deepEqual(
    record.toolErrors?.items.map(item => ({ toolName: item.toolName, path: item.path })),
    [
      { toolName: 'read', path: 'missing/dir/file.ts' },
      { toolName: 'read', path: 'sub/b.dat' },
      { toolName: 'glob', path: 'nodir' },
    ],
  );
});

test('T3) write-mode task records toolErrors alongside completed write and allows preview and integration', async t => {
  if (!requireOpenCodeOverlay(t)) return;
  const ws = createWorkspace(t);
  const acceptanceCriteria: AcceptanceCriterion[] = [
    { id: 'added', description: 'Create added.txt', check: { kind: 'file-exists', path: 'added.txt' } },
  ];
  const tasks = createToolErrorsTasks(ws, 't3', [
    {
      tool: 'write',
      status: 'completed',
      input: { path: 'added.txt' },
      writeFile: 'added.txt',
    },
    {
      tool: 'grep',
      status: 'error',
      input: { path: 'missing-dir' },
      error: 'Search path does not exist: missing-dir',
    },
  ], true);

  const queued = await tasks.run({
    prompt: 'Add added.txt after checking missing-dir',
    workingDirectory: ws.repoDir,
    mode: 'write',
    model: 'opencode-go/mock-flash',
    acceptanceCriteria,
  });
  const record = await waitForTask(tasks, queued.taskId);

  assert.equal(record.status, 'completed', JSON.stringify(record.error));
  assert.equal(record.toolErrors?.total, 1);
  assert.deepEqual(record.toolErrors?.items, [
    {
      toolName: 'grep',
      path: 'missing-dir',
      reason: 'Search path does not exist: missing-dir',
    },
  ]);

  const preview = await tasks.preview(record.taskId);
  assert.deepEqual(preview.files, [{ status: 'A', path: 'added.txt' }]);

  const verification = await tasks.verify(record.taskId, preview.sha256, [
    {
      criterionId: 'added',
      verdict: 'passed',
      path: 'added.txt',
      line: 1,
      quote: 'x',
      explanation: 'Verified added.txt content',
    },
  ]);
  assert.equal(verification.status, 'passed');

  await tasks.integrate(record.taskId, preview.sha256, async () => true);
  assert.equal(readFileSync(path.join(ws.repoDir, 'added.txt'), 'utf8'), 'x');
});

test('T4) permission denials, outside paths, write-tool errors, disallowed tools, and unclassified errors remain EXECUTION_INCOMPLETE', async t => {
  const ws = createWorkspace(t);

  const cases: Array<{
    name: string;
    mode: 'read-only' | 'write';
    entries: MockToolErrorEntry[];
    expectedMessage?: string;
  }> = [
    {
      name: 'read-env-denied',
      mode: 'read-only',
      entries: [{ tool: 'read', status: 'error', input: { path: '.env' }, error: 'Permission denied: read' }],
    },
    {
      name: 'read-external-directory',
      mode: 'read-only',
      entries: [{ tool: 'read', status: 'error', input: { path: '../x' }, error: 'Permission denied: external_directory' }],
    },
    {
      name: 'read-missing-absolute-outside',
      mode: 'read-only',
      entries: [
        {
          tool: 'read',
          status: 'error',
          input: { path: '/definitely/outside/nope.ts' },
          error: 'File not found: /definitely/outside/nope.ts',
        },
      ],
    },
    {
      name: 'read-missing-relative-outside',
      mode: 'read-only',
      entries: [{ tool: 'read', status: 'error', input: { path: '../nope.ts' }, error: 'File not found: ../nope.ts' }],
    },
    {
      name: 'read-missing-multiline-with-permission',
      mode: 'read-only',
      entries: [
        {
          tool: 'read',
          status: 'error',
          input: { path: '{cwd}/a.ts' },
          error: 'File not found: {cwd}/a.ts\nPermission denied: read',
        },
      ],
    },
    {
      name: 'grep-invalid-regex',
      mode: 'read-only',
      entries: [
        {
          tool: 'grep',
          status: 'error',
          input: { pattern: '(' },
          error: 'Invalid regex pattern: rg: regex parse error:\n (',
        },
      ],
    },
    {
      name: 'write-mode-edit-missing-file',
      mode: 'write',
      entries: [{ tool: 'edit', status: 'error', input: { path: '{cwd}/nope.ts' }, error: 'File not found: {cwd}/nope.ts' }],
    },
    {
      name: 'write-mode-unable-to-write',
      mode: 'write',
      entries: [{ tool: 'write', status: 'error', input: { path: '{cwd}/sub' }, error: 'Unable to write {cwd}/sub' }],
    },
    {
      name: 'disallowed-skill-tool',
      mode: 'read-only',
      entries: [{ tool: 'skill', status: 'error', input: { name: 'nope' }, error: 'Unable to load skill nope' }],
    },
    {
      name: 'classified-grep-plus-external-directory',
      mode: 'read-only',
      entries: [
        { tool: 'grep', status: 'error', input: { path: 'missing.ts' }, error: 'Search path does not exist: missing.ts' },
        { tool: 'read', status: 'error', input: { path: '../x' }, error: 'Permission denied: external_directory' },
      ],
      expectedMessage: 'external_directory',
    },
    {
      name: 'read-inside-msg-outside-input',
      mode: 'read-only',
      entries: [{ tool: 'read', status: 'error', input: { path: '../outside.ts' }, error: 'File not found: {cwd}/inside.ts' }],
    },
  ];

  for (const item of cases) {
    await t.test(item.name, async st => {
      const write = item.mode === 'write';
      if (write && !requireOpenCodeOverlay(st)) return;
      if (!write && !requireOpenCodeBwrap(st)) return;
      const tasks = createToolErrorsTasks(ws, `t4-${item.name}`, item.entries, write);
      const queued = await tasks.run({
        prompt: `Run ${item.name}`,
        workingDirectory: ws.repoDir,
        mode: item.mode,
        model: 'opencode-go/mock-flash',
      });
      const record = await waitForTask(tasks, queued.taskId);
      assert.equal(record.status, 'failed', `${item.name}: expected failed`);
      assert.equal(record.error?.code, 'EXECUTION_INCOMPLETE', `${item.name}: expected EXECUTION_INCOMPLETE`);
      assert.equal(record.toolErrors, undefined, `${item.name}: expected no toolErrors`);
      if (item.expectedMessage) {
        assert.ok(
          record.error?.message.includes(item.expectedMessage),
          `${item.name}: expected message to include ${item.expectedMessage}, got ${record.error?.message}`,
        );
      }
      const toolErrorEvents = tasks.readEvents(queued.taskId, 0, 1000).events.filter(e => e.type === 'task.tool-errors');
      assert.equal(toolErrorEvents.length, 0, `${item.name}: expected no task.tool-errors event`);
    });
  }
});

test('T5) 60 distinct classified grep errors complete with total 60 and 50 items', async t => {
  if (!requireOpenCodeBwrap(t)) return;
  const ws = createWorkspace(t);
  const entries: MockToolErrorEntry[] = Array.from({ length: 60 }, (_, idx) => ({
    tool: 'grep',
    status: 'error',
    input: { path: `missing-${idx}.ts` },
    error: `Search path does not exist: missing-${idx}.ts`,
  }));
  const tasks = createToolErrorsTasks(ws, 't5', entries);

  const queued = await tasks.run({
    prompt: 'Trigger 60 grep missing path errors',
    workingDirectory: ws.repoDir,
    mode: 'read-only',
    model: 'opencode-go/mock-flash',
  });
  const record = await waitForTask(tasks, queued.taskId);

  assert.equal(record.status, 'completed', JSON.stringify(record.error));
  assert.equal(record.toolErrors?.total, 60);
  assert.equal(record.toolErrors?.items.length, 50);
  assert.equal(record.toolErrors?.items[0]?.path, 'missing-0.ts');
  assert.equal(record.toolErrors?.items[49]?.path, 'missing-49.ts');
});

test('T6) classifyOpenCodeReadToolError unit edge cases', t => {
  const ws = createWorkspace(t);
  const cwd = ws.repoDir;

  // Control characters in P, D, N are rejected.
  for (const badChar of ['\x00', '\t', '\n', '\r', '\x7f', '\u0085', '\u2028', '\u2029']) {
    assert.equal(
      classifyOpenCodeReadToolError('read', `File not found: a${badChar}b.ts`, { path: 'a.ts' }, cwd),
      undefined,
    );
    assert.equal(
      classifyOpenCodeReadToolError(
        'read',
        `File not found: a/b.ts\n\nThe folder a${badChar} does not exist. The nearest folder that does is .`,
        { path: 'a/b.ts' },
        cwd,
      ),
      undefined,
    );
    assert.equal(
      classifyOpenCodeReadToolError(
        'read',
        `File not found: a/b.ts\n\nThe folder a does not exist. The nearest folder that does is .${badChar}`,
        { path: 'a/b.ts' },
        cwd,
      ),
      undefined,
    );
  }

  // Non-read/search tools are rejected.
  assert.equal(classifyOpenCodeReadToolError('edit', 'File not found: nope.ts', { path: 'nope.ts' }, cwd), undefined);
  assert.equal(classifyOpenCodeReadToolError('write', 'File not found: nope.ts', { path: 'nope.ts' }, cwd), undefined);

  // Trailing text is rejected.
  assert.equal(
    classifyOpenCodeReadToolError('read', 'File not found: nope.ts\nextra', { path: 'nope.ts' }, cwd),
    undefined,
  );
  assert.equal(
    classifyOpenCodeReadToolError(
      'read',
      'File not found: a/b.ts\n\nThe folder a does not exist. The nearest folder that does is . trailing',
      { path: 'a/b.ts' },
      cwd,
    ),
    undefined,
  );

  // Relative escapes are rejected.
  for (const escape of ['../nope.ts', 'sub/../../nope.ts', '..']) {
    assert.equal(
      classifyOpenCodeReadToolError('grep', `Search path does not exist: ${escape}`, { path: 'ok.ts' }, cwd),
      undefined,
    );
  }

  // input.filePath or input.path outside the working directory is rejected.
  assert.equal(
    classifyOpenCodeReadToolError('read', 'File not found: inside.ts', { filePath: '../outside.ts' }, cwd),
    undefined,
  );
  assert.equal(
    classifyOpenCodeReadToolError('read', 'File not found: inside.ts', { filePath: '/definitely/outside/nope.ts' }, cwd),
    undefined,
  );
  assert.equal(
    classifyOpenCodeReadToolError('read', 'File not found: inside.ts', { path: '../outside.ts' }, cwd),
    undefined,
  );

  // Mismatched tool/message pairs are rejected.
  assert.equal(
    classifyOpenCodeReadToolError('read', 'Search path does not exist: inside.ts', { path: 'inside.ts' }, cwd),
    undefined,
  );
  assert.equal(
    classifyOpenCodeReadToolError('grep', 'File not found: inside.ts', { path: 'inside.ts' }, cwd),
    undefined,
  );

  // Valid inside-copy inputs classify and bound path/reason lengths.
  const valid = classifyOpenCodeReadToolError(
    'read',
    'File not found: src/..foo.ts',
    { filePath: 'src/..foo.ts' },
    cwd,
  );
  assert.deepEqual(valid, {
    toolName: 'read',
    path: 'src/..foo.ts',
    reason: 'File not found: src/..foo.ts',
  });

  const longRel = 'a'.repeat(1100);
  const bounded = classifyOpenCodeReadToolError(
    'grep',
    `Search path does not exist: ${longRel}`,
    { path: longRel },
    cwd,
  );
  assert.equal(bounded?.path?.length, 1000);
  assert.equal(bounded?.reason.length, 500);

  // Two-paragraph missing-folder read errors require D and N inside or equal to cwd.
  assert.equal(
    classifyOpenCodeReadToolError(
      'read',
      `File not found: nodir/x.ts\n\nThe folder /etc/nodir does not exist. The nearest folder that does is ${cwd}.`,
      { path: 'nodir/x.ts' },
      cwd,
    ),
    undefined,
  );
  assert.equal(
    classifyOpenCodeReadToolError(
      'read',
      `File not found: nodir/x.ts\n\nThe folder ${cwd}/nodir does not exist. The nearest folder that does is /etc.`,
      { path: 'nodir/x.ts' },
      cwd,
    ),
    undefined,
  );
  const realisticMissingDir = `File not found: nodir/x.ts\n\nThe folder ${cwd}/nodir does not exist. The nearest folder that does is ${cwd}.`;
  assert.deepEqual(
    classifyOpenCodeReadToolError(
      'read',
      realisticMissingDir,
      { path: 'nodir/x.ts' },
      cwd,
    ),
    {
      toolName: 'read',
      path: 'nodir/x.ts',
      reason: realisticMissingDir,
    },
  );
});

test('T7) duplicate callID is counted once and later unclassified event for the same callID still fails', async t => {
  if (!requireOpenCodeBwrap(t)) return;
  const ws = createWorkspace(t);

  const dupTasks = createToolErrorsTasks(ws, 't7-dup', [
    {
      callID: 'dup_1',
      tool: 'grep',
      status: 'error',
      input: { path: 'missing.ts' },
      error: 'Search path does not exist: missing.ts',
    },
    {
      callID: 'dup_1',
      tool: 'grep',
      status: 'error',
      input: { path: 'missing.ts' },
      error: 'Search path does not exist: missing.ts',
    },
  ]);
  const dupQueued = await dupTasks.run({
    prompt: 'Duplicate callID classified error',
    workingDirectory: ws.repoDir,
    mode: 'read-only',
    model: 'opencode-go/mock-flash',
  });
  const dupRecord = await waitForTask(dupTasks, dupQueued.taskId);
  assert.equal(dupRecord.status, 'completed', JSON.stringify(dupRecord.error));
  assert.equal(dupRecord.toolErrors?.total, 1);
  assert.equal(dupRecord.toolErrors?.items.length, 1);

  const mixedTasks = createToolErrorsTasks(ws, 't7-mixed', [
    {
      callID: 'mixed_1',
      tool: 'grep',
      status: 'error',
      input: { path: 'missing.ts' },
      error: 'Search path does not exist: missing.ts',
    },
    {
      callID: 'mixed_1',
      tool: 'read',
      status: 'error',
      input: { path: '.env' },
      error: 'Permission denied: read',
    },
  ]);
  const mixedQueued = await mixedTasks.run({
    prompt: 'Classified then unclassified on same callID',
    workingDirectory: ws.repoDir,
    mode: 'read-only',
    model: 'opencode-go/mock-flash',
  });
  const mixedRecord = await waitForTask(mixedTasks, mixedQueued.taskId);
  assert.equal(mixedRecord.status, 'failed');
  assert.equal(mixedRecord.error?.code, 'EXECUTION_INCOMPLETE');
  assert.equal(mixedRecord.toolErrors, undefined);
});

const suggestionHeader = '\n\nDid you mean one of these?';

function missingFile(reported: string): string {
  return `File not found: ${reported}`;
}

function missingFolder(reported: string, missing: string, nearest: string): string {
  return `${missingFile(reported)}\n\nThe folder ${missing} does not exist. The nearest folder that does is ${nearest}.`;
}

function withSuggestions(message: string, ...lines: string[]): string {
  return `${message}${suggestionHeader}\n${lines.join('\n')}`;
}

function fileSuggestions(reported: string, ...names: string[]): string {
  return withSuggestions(missingFile(reported), ...names.map(name => path.join(path.dirname(reported), name)));
}

function folderSuggestion(reported: string, missing: string, nearest: string, name: string): string {
  return withSuggestions(missingFolder(reported, missing, nearest), path.join(nearest, name));
}

function binaryRead(reported: string): string {
  return `Cannot read binary file: ${reported}`;
}

function mediaLimit(reported: string, limit = 20971520): string {
  return `Media exceeds ${limit} byte ingestion limit: ${reported}`;
}

function negativeOffset(reported: string): string {
  return `A negative offset only works for files, and ${reported} is a directory`;
}

function missingSearchPath(reported: string): string {
  return `Search path does not exist: ${reported}`;
}

function searchFile(reported: string): string {
  return `Search path is not a directory: ${reported}`;
}

test('read errors: suggestions, media limit and negative offset are tolerated', async t => {
  const cwd = createWorkspace(t).repoDir;
  const missingDir = path.join(cwd, 'docs-2');
  const nestedFile = path.join('src', 'util.ts');
  const absoluteFile = path.join(cwd, nestedFile);
  const media = path.join('assets', 'large.png');
  const directory = path.join('src', 'lib');
  const fileCases = [
    ['soma-2.txt suggests soma.txt', 'soma-2.txt', ['soma.txt']],
    ['AGENTS.md suggests .agents', 'AGENTS.md', ['.agents']],
    ['three suggestions', 'soma-2.txt', ['soma.txt', 'soma-1.txt', 'soma-3.txt']],
    ['a name with different case', 'util.ts', ['UTIL.TS']],
    ['a stem with a different extension', 'a.ts', ['a.js']],
    ['a suggestion contained in the requested name', 'notes-archive.txt', ['notes.txt']],
    ['a suggestion that contains the requested name', 'notes.txt', ['notes-archive.txt']],
    ['one typo in a four-letter stem', 'soma.txt', ['soba.txt']],
    ['two typos in a longer stem', 'notebook.txt', ['nateboak.txt']],
    ['a nested relative path', nestedFile, ['utils.ts']],
    ['a path starting with ./', './soma-2.txt', ['soma.txt']],
    ['an absolute path', absoluteFile, ['utils.ts']],
    ['a literal home path', '~/notes-2.txt', ['notes.txt']],
  ] as const;
  const folderCases = [
    ['an immediate missing folder for a relative path', path.join('docs-2', 'index.ts')],
    ['an immediate missing folder for an absolute path', path.join(missingDir, 'index.ts')],
    ['a missing folder two levels above a relative path', path.join('docs-2', 'api', 'index.ts')],
    ['a missing folder two levels above an absolute path', path.join(missingDir, 'api', 'index.ts')],
  ] as const;
  const matchingInput = { path: 'a.ts', filePath: 'a.ts' };
  const cases: ReadonlyArray<readonly [name: string, requested: string, message: string, input?: { filePath: string }]> = [
    ...fileCases.map(([name, requested, names]) => [name, requested, fileSuggestions(requested, ...names)] as const),
    ['filePath instead of path', 'soma-2.txt', fileSuggestions('soma-2.txt', 'soma.txt'), { filePath: 'soma-2.txt' }],
    ['missing file with matching path and filePath', 'a.ts', missingFile('a.ts'), matchingInput],
    ...folderCases.map(([name, requested]) => [name, requested, folderSuggestion(requested, missingDir, cwd, 'docs')] as const),
    ['media limit for a relative request', media, mediaLimit('assets/large.png')],
    ['media limit for a request starting with ./', `./${media}`, mediaLimit('assets/large.png')],
    ['media limit for an absolute request', path.join(cwd, media), mediaLimit('assets/large.png')],
    ['media limit with a curly apostrophe', "Sam's.png", mediaLimit('Sam\u2019s.png')],
    ['media limit with a narrow no-break space', 'large image.png', mediaLimit('large\u202fimage.png')],
    ['negative offset for a relative request', directory, negativeOffset('src/lib')],
    ['negative offset for a request starting with ./', `./${directory}`, negativeOffset('src/lib')],
    ['negative offset for an absolute request', path.join(cwd, directory), negativeOffset('src/lib')],
    ['negative offset for the working directory', '.', negativeOffset('.')],
    ['negative offset for an empty requested path', '', negativeOffset('.')],
  ];

  for (const [name, requested, message, input] of cases) {
    await t.test(`read errors: ${name}`, () => {
      assert.deepEqual(classifyOpenCodeReadToolError('read', message, input ?? { path: requested }, cwd), {
        toolName: 'read', path: requested, reason: message,
      });
    });
  }
});

test('read errors: a suggestion outside the copy is refused for a request inside it', t => {
  const cwd = createWorkspace(t).repoDir;
  const base = path.basename(cwd);
  const requested = path.join('..', base);
  const suggestedName = `${base}s`;
  const message = fileSuggestions(requested, suggestedName);
  const suggestion = message.slice(message.lastIndexOf('\n') + 1);

  assert.equal(path.resolve(cwd, requested), cwd);
  assert.equal(path.relative(cwd, path.resolve(cwd, suggestion)), path.join('..', suggestedName));
  assert.equal(classifyOpenCodeReadToolError('read', message, { path: requested }, cwd), undefined);
});

test('read errors: paths are matched through a linked working directory', async t => {
  const { root, repoDir } = createWorkspace(t);
  const real = realpathSync(repoDir);
  const link = path.join(root, 'linked-repo');
  symlinkSync(real, link, 'junction');

  const mediaRequest = path.join(real, 'assets', 'large.png');
  const folderRequest = path.join('docs-2', 'index.ts');
  const accepted = [
    ['media limit for the requested file', mediaRequest, mediaLimit(path.posix.join('assets', 'large.png'))],
    ['negative offset for the requested directory', path.join(real, 'src', 'lib'), negativeOffset(path.posix.join('src', 'lib'))],
    ['folder suggestion through the real path', folderRequest, folderSuggestion(folderRequest, path.join(real, 'docs-2'), real, 'docs')],
  ] as const;
  for (const [name, requested, message] of accepted) {
    await t.test(`read errors: ${name}`, () => {
      assert.deepEqual(classifyOpenCodeReadToolError('read', message, { path: requested }, link), {
        toolName: 'read', path: requested, reason: message,
      });
    });
  }

  await t.test('read errors: media limit for a different file is refused', () => {
    const message = mediaLimit(path.posix.join('assets', 'other.png'));
    assert.equal(classifyOpenCodeReadToolError('read', message, { path: mediaRequest }, link), undefined);
  });

  const reportedMedia = path.posix.join('..', path.basename(real), 'assets', 'large.png');
  const refused = [
    ['media limit', mediaRequest, mediaLimit(reportedMedia)],
    ['binary file', mediaRequest, binaryRead(reportedMedia)],
    ['negative offset', path.join(real, 'src', 'lib'), negativeOffset(path.posix.join('..', path.basename(real), 'src', 'lib'))],
  ] as const;
  for (const [name, requested, message] of refused) {
    await t.test(`read errors: ${name} climbing out of the link is refused`, () => {
      assert.equal(classifyOpenCodeReadToolError('read', message, { path: requested }, link), undefined);
    });
  }
});

test('search errors: a file given to glob is tolerated', async t => {
  const cwd = createWorkspace(t).repoDir;
  for (const [name, requested] of [
    ['a relative file', 'file.ts'],
    ['an absolute file', path.join(cwd, 'file.ts')],
  ] as const) {
    await t.test(`search errors: ${name}`, () => {
      const message = searchFile(requested);
      assert.deepEqual(classifyOpenCodeReadToolError('glob', message, { path: requested }, cwd), {
        toolName: 'glob', path: requested, reason: message,
      });
    });
  }
});

test('read errors: a message about another file inside the copy is refused', async t => {
  const cwd = createWorkspace(t).repoDir;
  const cases = [
    ['missing file', missingFile('other.ts'), 'requested.ts'],
    ['missing folder', missingFolder('docs/other.ts', path.join(cwd, 'docs'), cwd), 'docs/requested.ts'],
    ['binary file', binaryRead('other.bin'), 'requested.bin'],
    ['binary file with the same name in another folder', binaryRead('other/a.bin'), path.join('src', 'a.bin')],
  ] as const;
  for (const [name, message, requested] of cases) {
    await t.test(`read errors: ${name}`, () => {
      assert.equal(classifyOpenCodeReadToolError('read', message, { path: requested }, cwd), undefined);
    });
  }
});

test('search errors: a message about another path inside the copy is refused', async t => {
  const cwd = createWorkspace(t).repoDir;
  for (const tool of ['grep', 'glob']) {
    await t.test(`search errors: missing path from ${tool}`, () => {
      assert.equal(classifyOpenCodeReadToolError(tool, missingSearchPath('other'), { path: 'requested' }, cwd), undefined);
    });
  }
});

test('read errors: anything unexpected around suggestions is refused', async t => {
  const cwd = createWorkspace(t).repoDir;
  const requested = 'soma-2.txt';
  const suggestion = 'soma.txt';
  const denial = 'Permission denied: read';
  const badSuggestions = [
    ['unknown text', 'texto desconhecido'],
    ['an unrelated name in the right folder', 'unrelated.txt'],
    ['a similar name in another folder inside the copy', path.join('other', suggestion)],
    ['a similar name outside the copy', path.join('..', suggestion)],
    ['an unnormalised spelling', `.${path.sep}${suggestion}`],
    ['a repeated suggestion', suggestion, suggestion],
    ['the requested name as a suggestion', requested],
    ['four valid suggestions', suggestion, 'soma.md', 'soma-1.txt', 'soma-3.txt'],
    ['an empty suggestion block'],
    ['an empty line between suggestions', suggestion, '', 'soma.md'],
    ['a trailing line break', suggestion, ''],
    ['an unrelated line after a valid suggestion', suggestion, 'extra unrelated text'],
    ['a tab inside a similar name', 'soma-\t.txt'],
    ['a permission denial as the only suggestion', denial],
    ['a permission denial after a valid suggestion', suggestion, denial],
    ['text after the block separated by a blank line', suggestion, '', 'soma-1.txt was suggested'],
  ] as const;
  const nested = path.join('src', requested);
  const missingDir = path.join(cwd, 'docs-2');
  const folderRequest = path.join('docs-2', 'index.ts');
  const validFileMessage = fileSuggestions(requested, suggestion);
  const validFolderMessage = folderSuggestion(folderRequest, missingDir, cwd, 'docs');
  const deeperDir = path.join(cwd, 'src', 'docs-2');
  const deeperRequest = path.join('src', folderRequest);
  const homeDir = path.join(cwd, '~', 'docs');
  const parent = path.dirname(cwd);
  const dotSuggestion = fileSuggestions('..a', '.');
  assert.equal(dotSuggestion.split('\n').at(-1), '.');
  const cases: ReadonlyArray<readonly [name: string, message: string, input: unknown]> = [
    ...badSuggestions.map(([name, ...lines]) => [name, withSuggestions(missingFile(requested), ...lines), { path: requested }] as const),
    ['a longer suggestion for a two-letter stem', fileSuggestions('ab.ts', 'abc.ts'), { path: 'ab.ts' }],
    ['a two-letter suggestion contained in the requested stem', fileSuggestions('soma-2.txt', 'so.txt'), { path: 'soma-2.txt' }],
    ['two typos in a four-letter stem', fileSuggestions('soma.txt', 'zoba.txt'), { path: 'soma.txt' }],
    ['three typos in a longer stem', fileSuggestions('notebook.txt', 'natebiak.txt'), { path: 'notebook.txt' }],
    ['a name differing only by a look-alike character', fileSuggestions("Sam's.txt", 'Sam\u2019s.txt'), { path: "Sam's.txt" }],
    ['a dot as a suggestion for a name starting with two dots', dotSuggestion, { path: '..a' }],
    ['a bare name for a nested request', withSuggestions(missingFile(nested), suggestion), { path: nested }],
    ['a similar name in a subfolder of the right folder', withSuggestions(missingFile(nested), path.join('src', 'sub', suggestion)), { path: nested }],
    ['a header without a line break', `${missingFile(requested)}${suggestionHeader}`, { path: requested }],
    ['a permission denial that resembles the requested name', fileSuggestions(`${denial}s`, denial), { path: `${denial}s` }],
    ['a permission denial in place of the folder paragraph', 'File not found: a.ts\n\nThe folder Permission denied: read.', { path: 'a.ts' }],
    ['an empty missing folder in the folder paragraph', missingFolder('a.ts', '', '.'), { path: 'a.ts' }],
    ['an empty nearest folder in the folder paragraph', missingFolder('a.ts', 'docs', ''), { path: 'a.ts' }],
    ['a nearest folder outside the copy', folderSuggestion('index.ts', cwd, parent, `${path.basename(cwd)}s`), { path: 'index.ts' }],
    ['a nearest folder that is an ancestor but not the parent', folderSuggestion(deeperRequest, deeperDir, cwd, 'docs'), { path: deeperRequest }],
    ['a missing folder off the requested path', folderSuggestion(folderRequest, path.join(cwd, 'docs-3'), cwd, 'docs'), { path: folderRequest }],
    ['a missing folder equal to the requested path', folderSuggestion('docs-2', missingDir, cwd, 'docs'), { path: 'docs-2' }],
    [
      'an unnormalised missing folder',
      folderSuggestion(folderRequest, `${cwd}${path.sep}src${path.sep}..${path.sep}docs-2`, `${cwd}${path.sep}src${path.sep}..`, 'docs'),
      { path: folderRequest },
    ],
    ['a suggestion resembling the file instead of the folder', folderSuggestion(folderRequest, missingDir, cwd, 'index.md'), { path: folderRequest }],
    ['folder suggestions for a home path', folderSuggestion('~/docs/index.ts', homeDir, path.dirname(homeDir), 'docs-2'), { path: '~/docs/index.ts' }],
    ['file suggestions for another requested file', validFileMessage, { path: 'other.txt' }],
    ['folder suggestions for another requested file', validFolderMessage, { path: path.join('docs-2', 'other.ts') }],
    ['file suggestions with empty input', validFileMessage, {}],
    ['file suggestions with undefined input', validFileMessage, undefined],
    ['folder suggestions with empty input', validFolderMessage, {}],
    ['folder suggestions with undefined input', validFolderMessage, undefined],
  ];

  for (const [name, message, input] of cases) {
    await t.test(`read errors: ${name}`, () => {
      assert.equal(classifyOpenCodeReadToolError('read', message, input, cwd), undefined);
    });
  }
});

test('read errors: a relative missing folder is refused', () => {
  const requested = path.join('docs-2', 'index.ts');
  const message = folderSuggestion(requested, 'docs-2', '.', 'docs');
  assert.equal(classifyOpenCodeReadToolError('read', message, { path: requested }, process.cwd()), undefined);
});

test('read errors: a parent folder as a suggestion is refused', () => {
  const cwd = path.parse(process.cwd()).root;
  const message = fileSuggestions('...a', '..');
  assert.equal(message.split('\n').at(-1), '..');
  assert.equal(classifyOpenCodeReadToolError('read', message, { path: '...a' }, cwd), undefined);
});

test('read errors: other limits, other files and missing requests are refused', async t => {
  const cwd = createWorkspace(t).repoDir;
  const relativeErrors = [
    ['media limit', 'x.png', mediaLimit],
    ['negative offset', 'docs', negativeOffset],
    ['binary file', 'a.bin', binaryRead],
  ] as const;
  const conflictingInput = { path: 'a.ts', filePath: 'b.ts' };
  const cases = [
    ...relativeErrors.flatMap(([form, name, format]) => {
      const spellings = [
        ['a permission denial before a parent segment', `Permission denied: read/../${name}`, name],
        ['a parent segment that re-enters cwd', `../${path.basename(cwd)}/${name}`, name],
        ['a leading ./', `./${name}`, name],
        ['a doubled slash', `sub//${name}`, `sub/${name}`],
        ['a trailing slash', `${name}/`, name],
        ['an absolute path', path.join(cwd, name), name],
        ...(path.sep === '\\' ? [['backslash separators', `sub\\${name}`, `sub/${name}`]] as const : []),
      ] as const;
      return spellings.map(([description, reported, requested]) =>
        [`${form} with ${description}`, format(reported), { path: requested }] as const);
    }),
    ['missing file for path when filePath differs', missingFile('a.ts'), conflictingInput],
    ['missing file for filePath when path differs', missingFile('b.ts'), conflictingInput],
    ['media limit for filePath when path is a home path', mediaLimit('x.png'), { path: '~/x.png', filePath: 'x.png' }],
    ['media limit of 20971521 bytes', mediaLimit('x.png', 20971521), { path: 'x.png' }],
    ['media limit of 1024 bytes', mediaLimit('x.png', 1024), { path: 'x.png' }],
    ['media limit with trailing text', `${mediaLimit('x.png')}\nextra text`, { path: 'x.png' }],
    ['negative offset with trailing text', `${negativeOffset('docs')} extra text`, { path: 'docs' }],
    ['media limit for a different file', mediaLimit('other.png'), { path: 'x.png' }],
    ['negative offset for a different path', negativeOffset('other'), { path: 'docs' }],
    ['media limit for a file outside the copy', mediaLimit('../x.png'), { path: '../x.png' }],
    ['negative offset for a path outside the copy', negativeOffset('../docs'), { path: '../docs' }],
    ['media limit without a request', mediaLimit('x.png'), {}],
    ['negative offset without a request', negativeOffset('docs'), {}],
    ['media limit for a home path', mediaLimit('~/x.png'), { path: '~/x.png' }],
    ['negative offset for a home path', negativeOffset('~/docs'), { path: '~/docs' }],
    ['negative offset for a bare home request', negativeOffset('~'), { path: '~' }],
    ['binary file for a home request that resolves outside the copy', binaryRead('a.bin'), { path: '~/../../a.bin' }],
  ] as const;
  for (const [name, message, input] of cases) {
    await t.test(`read errors: ${name}`, () => {
      assert.equal(classifyOpenCodeReadToolError('read', message, input, cwd), undefined);
    });
  }
});

test('search errors: a file message without its own request is refused', async t => {
  const cwd = createWorkspace(t).repoDir;
  const message = searchFile('file.ts');
  const outside = path.join(cwd, '..', 'file.ts');
  const cases = [
    ['another path', message, { path: 'other.ts' }],
    ['trailing text', `${message}\nextra text`, { path: 'file.ts' }],
    ['no request', message, {}],
    ['a path outside the copy', searchFile(outside), { path: outside }],
  ] as const;
  for (const [name, error, input] of cases) {
    await t.test(`search errors: ${name}`, () => {
      assert.equal(classifyOpenCodeReadToolError('glob', error, input, cwd), undefined);
    });
  }
});

test('read errors: each message is refused from any other tool', async t => {
  const cwd = createWorkspace(t).repoDir;
  const folderRequest = path.join('docs-2', 'index.ts');
  const cases = [
    ['file suggestions', 'read', 'soma-2.txt', fileSuggestions('soma-2.txt', 'soma.txt')],
    ['folder suggestions', 'read', folderRequest, folderSuggestion(folderRequest, path.join(cwd, 'docs-2'), cwd, 'docs')],
    ['media limit', 'read', 'x.png', mediaLimit('x.png')],
    ['negative offset', 'read', 'docs', negativeOffset('docs')],
    ['search path is a file', 'glob', 'file.ts', searchFile('file.ts')],
  ] as const;
  for (const [name, toolName, requested, message] of cases) {
    const input = { path: requested };
    const prefix = toolName === 'glob' ? 'search errors: ' : 'read errors: ';
    await t.test(`${prefix}${name} is accepted from ${toolName}`, () => {
      assert.deepEqual(classifyOpenCodeReadToolError(toolName, message, input, cwd), {
        toolName, path: requested, reason: message,
      });
    });
    for (const tool of ['read', 'glob', 'grep', 'edit', 'write', 'patch']) {
      if (tool === toolName) continue;
      await t.test(`${prefix}${name} is refused from ${tool}`, () => {
        assert.equal(classifyOpenCodeReadToolError(tool, message, input, cwd), undefined);
      });
    }
  }
});

test('read errors: current forms keep their behaviour without a request or with a home path', async t => {
  const cwd = createWorkspace(t).repoDir;
  const cases = [
    ['missing file without a request', 'read', 'a.ts', missingFile('a.ts'), {}],
    ['missing folder without a request', 'read', 'docs/a.ts', missingFolder('docs/a.ts', path.join(cwd, 'docs'), cwd), {}],
    ['binary file without a request', 'read', 'src/a.bin', binaryRead('src/a.bin'), {}],
    ['binary file with a noncanonical path and no request', 'read', './a.bin', binaryRead('./a.bin'), {}],
    ['missing path without a grep request', 'grep', 'docs', missingSearchPath('docs'), {}],
    ['missing path without a glob request', 'glob', 'docs', missingSearchPath('docs'), {}],
    ['binary file with a home request', 'read', '~/copy/a.bin', binaryRead('a.bin'), { path: '~/copy/a.bin' }],
    ['binary file with a noncanonical path for a home request', 'read', '~/copy/a.bin', binaryRead('./a.bin'), { path: '~/copy/a.bin' }],
  ] as const;
  for (const [name, toolName, expectedPath, message, input] of cases) {
    const prefix = toolName === 'read' ? 'read errors: ' : 'search errors: ';
    await t.test(`${prefix}${name}`, () => {
      assert.deepEqual(classifyOpenCodeReadToolError(toolName, message, input, cwd), {
        toolName, path: expectedPath, reason: message,
      });
    });
  }
});

test('read errors: messages that were never recognised stay refused', async t => {
  const cwd = createWorkspace(t).repoDir;
  const cases = [
    ['read', 'Path is not a file or directory: a'],
    ['read', 'Path is not a file: a'],
    ['read', 'Limit must be a positive integer'],
    ['read', 'Unable to read a'],
    ['read', 'Permission denied: read'],
    ['read', 'Permission denied: external_directory'],
    ['glob', 'Search timed out after 30 seconds. Consider using a more specific path or pattern.'],
    ['glob', 'Invalid glob in pattern a'],
  ] as const;
  for (const [tool, message] of cases) {
    const prefix = tool === 'read' ? 'read errors: ' : 'search errors: ';
    await t.test(`${prefix}${message}`, () => {
      assert.equal(classifyOpenCodeReadToolError(tool, message, { path: 'a' }, cwd), undefined);
    });
  }
});
