import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CliAdapter } from '../src/cli-adapter.js';
import { loadConfig, type Config, type TestExecutor } from '../src/config.js';
import { createProjectCopy, discardProjectCopy, fingerprintProjectCopy, previewProjectCopy, type ProjectCopy } from '../src/isolation.js';
import { detectBubblewrap } from '../src/linux-executor.js';
import { successOutputSchemas } from '../src/output-schemas.js';
import { sandboxSelectionSchema } from '../src/sandbox-policy.js';
import { StateStore } from '../src/state-store.js';
import { validateStructuredResult } from '../src/structured-results.js';
import { TaskManager } from '../src/task-manager.js';
import type { TaskRecord, TestEvidence } from '../src/types.js';
import { verifyCriteria, type AcceptanceCriterion, type ReviewEvidence } from '../src/verification.js';

const fixedTime = '2025-01-01T12:00:00.000Z';
const id = (index: number) => `22222222-2222-4222-8222-${String(index).padStart(12, '0')}`;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'black-gravity-test-inheritance-')));
  const source = path.join(root, 'source');
  const managers: TaskManager[] = [];
  let copy: ProjectCopy | undefined;
  t.after(async () => {
    await Promise.all(managers.map(manager => manager.shutdown()));
    if (copy) await discardProjectCopy(copy);
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  execFileSync('git', ['init', '--quiet', source]);
  await writeFile(path.join(source, 'source.txt'), 'fixture source\n');
  const configFor = (state: string, executor: TestExecutor | null = 'agy') => loadConfig({
    AGY_PATH: process.execPath, BRIDGE_TEST_EXECUTOR: executor ?? undefined, BRIDGE_STATE_DIRECTORY: path.join(root, state), MAX_RETAINED_TASKS: '6',
  });
  return { source, configFor, track(manager: TaskManager) { managers.push(manager); return manager; }, async makeCopy() {
    copy = await createProjectCopy(source);
    return copy;
  } };
}

async function fixtureManager(config: Config) {
  const adapter = new CliAdapter(config, [fileURLToPath(new URL('../../tests/mock-agy.mjs', import.meta.url))]);
  await adapter.discover();
  return new TaskManager(adapter, config);
}

async function waitForCompleted(tasks: TaskManager, taskId: string) {
  const waited = await tasks.wait(taskId, 0, 60);
  assert.equal(waited.ready, true, `Waiting for ${taskId} timed out`);
  const record = tasks.status(taskId);
  assert.equal(record.status, 'completed', JSON.stringify(record.error));
  return record;
}

function expectedSummary(entry: TestEvidence, sourceTaskId: string) {
  const { processContainer: _receipt, ...metadata } = entry;
  return { ...metadata, output: '', outputOmitted: true, outputSha256: entry.outputSha256 ?? digest(entry.output),
    inheritedFrom: entry.inheritedFrom ?? sourceTaskId };
}

test('ten executed test continuations keep bounded records, complete own receipts and inherited summaries after retention', { timeout: 300_000 }, async t => {
  const { source, configFor, track } = await fixture(t);
  const config = configFor('lineage');
  const tasks = track(await fixtureManager(config));
  const persisted = async (taskId: string) =>
    (JSON.parse(await readFile(path.join(config.stateDirectory, `${taskId}.json`), 'utf8')) as { record: TaskRecord }).record;
  async function completed(taskId: string) {
    const waited = await tasks.wait(taskId, 0, 60);
    assert.equal(waited.ready, true, `Waiting for ${taskId} timed out`);
    const record = await persisted(taskId);
    assert.equal(record.status, 'completed', JSON.stringify(record.error));
    return record;
  }
  const root = await completed((await tasks.run({ workingDirectory: source, prompt: 'write:test' })).taskId);
  assert.deepEqual(root.includedFiles, ['source.txt']);
  const { sha256 } = await tasks.preview(root.taskId);
  const outputPrefix = 'observed fixture output ';
  const output = outputPrefix + '.'.repeat(3400);
  const command = { executable: process.execPath, args: ['-e', `console.log(${JSON.stringify(outputPrefix)} + ".".repeat(3400))`] };
  const recorded = 'client fixture output ' + '.'.repeat(3400);
  for (let index = 0; index < 20; index++) {
    await tasks.recordTest(root.taskId, sha256, `client check ${index}`, 0, recorded);
  }
  const sizes: number[] = [];
  let previous = root.taskId;
  for (let index = 0; index < 10; index++) {
    const sourceTests = (await persisted(previous)).tests!;
    const queued = await tasks.startTests(previous, sha256, command, 0, 60);
    assert.equal(Object.hasOwn(queued, 'includedFiles'), false);
    const record = await completed(queued.taskId);
    assert.equal(Object.hasOwn(record, 'includedFiles'), false);
    assert.equal(tasks.includedFileCount(record.taskId), root.includedFiles?.length);
    sizes.push(JSON.stringify(record).length);
    assert.equal(record.tests?.length, 20);
    const inherited = record.tests!.slice(0, -1);
    assert.equal(inherited.filter(entry => entry.source === 'agy-tool').length, index);
    assert.deepEqual(inherited, sourceTests.slice(-19).map(entry => expectedSummary(entry, previous)));
    const own = record.tests!.at(-1)!;
    assert.equal(own.source, 'agy-tool');
    assert.equal(own.testTaskId, record.taskId);
    assert.equal(own.output, output);
    assert.equal(own.exitCode, 0);
    assert.equal(own.truncated, false);
    assert.equal(own.outputOmitted, undefined);
    previous = record.taskId;
  }
  assert.ok(Math.max(...sizes) - Math.min(...sizes) < 7000, JSON.stringify(sizes));
  assert.ok(Math.max(...sizes) < 32_000, JSON.stringify(sizes));
  assert.throws(() => tasks.status(root.taskId), { code: 'TASK_NOT_FOUND' });
  assert.deepEqual(tasks.quarantinedTasks(), []);
});

test('Windows pre-preparation retries summarize the evidence from the record that supplied it', {
  skip: process.platform === 'win32' && 'This admission test uses the off-Windows no-op recovery path',
  timeout: 120_000,
}, async t => {
  for (const fromCheckpoint of [true, false]) {
    await t.test(fromCheckpoint ? 'checkpoint evidence takes precedence' : 'failed task evidence is the fallback', async sub => {
      const { source, configFor, track } = await fixture(sub);
      const config = configFor('windows-retry', 'windows-lpac');
      const tasks = track(await fixtureManager(config));
      const checkpoint = await waitForCompleted(tasks, (await tasks.run({ workingDirectory: source, prompt: 'write:test' })).taskId);
      const { sha256 } = await tasks.preview(checkpoint.taskId);
      const checkpointTest = fromCheckpoint ? await tasks.recordTest(checkpoint.taskId, sha256, 'checkpoint check', 0, 'checkpoint output') : undefined;
      const store = new StateStore(config.stateDirectory);
      const parentArchiveSha256 = store.load().find(entry => entry.record.taskId === checkpoint.taskId)?.project?.archiveSha256;
      assert.ok(parentArchiveSha256, 'The completed checkpoint must have a persisted archive');
      const failedTest: TestEvidence = { command: 'failed task check', exitCode: 1, output: 'failed task output',
        source: 'client-reported', recordedAt: fixedTime, sha256 };
      const failedId = id(1);
      const options = { prompt: 'Pre-preparation failure fixture', workingDirectory: source, sessionId: checkpoint.sessionId,
        parentTaskId: checkpoint.taskId, parentArchiveSha256 };
      const command = { executable: process.execPath, args: ['-e', 'process.exit(0)'] };
      store.save({
        ownerPid: process.pid, cursor: 0, events: [],
        record: { prompt: options.prompt, workingDirectory: source, sessionId: checkpoint.sessionId, parentTaskId: checkpoint.taskId,
          taskId: failedId, status: 'failed', mode: 'write', createdAt: new Date(Date.parse(checkpoint.createdAt) + 1).toISOString(),
          usageProvenance: 'local-executor', error: { code: 'WINDOWS_EXECUTION_RECOVERY_FAILED', message: 'Fixture recovery failure' },
          tests: [failedTest] },
        options: { ...options, nativeTest: { ...command, expectedSha256: sha256, maxAttempts: 1, backend: 'windows-lpac',
          sandbox: sandboxSelectionSchema.parse({}), policySha256: store.loadSandboxPolicy().sha256 } },
      });
      // Exercise admission and persistence without launching a Windows workload.
      sub.mock.method(tasks as unknown as { pump(): void }, 'pump', () => {});
      const queued = await tasks.startTests(failedId, sha256, command);
      const saved = store.load().find(entry => entry.record.taskId === queued.taskId);
      assert.ok(saved);
      assert.equal(saved.options.parentCheckpointTaskId, checkpoint.taskId);
      assert.equal(saved.record.status, 'queued');
      assert.equal(Object.hasOwn(saved.record, 'includedFiles'), false);
      assert.deepEqual(saved.project?.includedFiles, checkpoint.includedFiles);
      assert.deepEqual(saved.record.tests, [expectedSummary(checkpointTest ?? failedTest, fromCheckpoint ? checkpoint.taskId : failedId)]);
    });
  }
});

test('Linux Bubblewrap continuations summarize the previous local receipt and omit the file list', { timeout: 180_000 }, async t => {
  const detection = process.platform === 'linux' ? detectBubblewrap() : undefined;
  if (!detection?.available) {
    const reason = detection ? `Bubblewrap unavailable (${detection.code}: ${detection.reason})` : 'Bubblewrap requires Linux';
    if (process.env.BLACK_GRAVITY_REQUIRE_BWRAP === '1') assert.fail(reason);
    t.skip(reason);
    return;
  }
  const { source, configFor, track } = await fixture(t);
  const config = configFor('linux-continuation', null);
  const tasks = track(await fixtureManager(config));
  assert.equal(tasks.testExecutorStatus().selected, 'linux-bwrap');
  assert.equal(tasks.testExecutorStatus().explicit, false);
  const origin = await waitForCompleted(tasks, (await tasks.run({ workingDirectory: source, prompt: 'write:test' })).taskId);
  const { sha256 } = await tasks.preview(origin.taskId);
  const command = { executable: process.execPath, args: ['-e', 'process.stdout.write("bwrap test output")'] };
  const parent = await waitForCompleted(tasks, (await tasks.startTests(origin.taskId, sha256, command, 0, 30)).taskId);
  const receipt = parent.tests?.at(-1);
  assert.equal(receipt?.source, 'linux-executor');
  assert.equal(receipt?.output, 'bwrap test output');
  const child = await waitForCompleted(tasks, (await tasks.startTests(parent.taskId, sha256, command, 0, 30)).taskId);
  const persisted = new StateStore(config.stateDirectory).load().find(entry => entry.record.taskId === child.taskId);
  assert.ok(persisted);
  assert.equal(Object.hasOwn(persisted.record, 'includedFiles'), false);
  assert.equal(tasks.includedFileCount(child.taskId), origin.includedFiles?.length);
  assert.deepEqual(persisted.record.tests?.slice(0, -1), [expectedSummary(receipt!, parent.taskId)]);
  assert.equal(persisted.record.tests?.at(-1)?.source, 'linux-executor');
  assert.equal(persisted.record.tests?.at(-1)?.output, 'bwrap test output');
});

type Decision = 'approved' | 'TESTS_FAILED' | 'TESTS_STALE';
type Compared = Awaited<ReturnType<typeof evaluate>>;

function taskFile(directory: string, taskId: string) {
  return path.join(directory, `${taskId}.json`);
}

async function evaluate(manager: TaskManager, taskId: string, sha256: string) {
  // Invoke the production integration gate without applying a patch to the shared fixture.
  const gate = manager as unknown as {
    tasks: ReadonlyMap<string, unknown>;
    requireVerification(task: unknown, sha256: string): Promise<void>;
  };
  manager.status(taskId);
  const retained = gate.tasks.get(taskId);
  assert.ok(retained);
  let decision: Decision = 'approved';
  try {
    await gate.requireVerification(retained, sha256);
  } catch (error) {
    assert.ok(error instanceof Error && 'code' in error);
    assert.ok(error.code === 'TESTS_FAILED' || error.code === 'TESTS_STALE', error.message);
    decision = error.code;
  }
  const snapshot = await manager.workflowSnapshot(taskId, taskId, 'verify', { requireTests: true }, fixedTime);
  assert.match(snapshot.checkpoint.validationSha256, /^[a-f0-9]{64}$/);
  return { decision, validationSha256: snapshot.checkpoint.validationSha256, phase: snapshot.phase };
}

test('summarized inherited evidence preserves integration decisions and workflow validation digests', { timeout: 120_000 }, async t => {
  const { source, configFor, track, makeCopy } = await fixture(t);
  const project = await makeCopy();
  await writeFile(path.join(project.copyDirectory, 'source.txt'), 'verified fixture\n');
  const { sha256 } = await previewProjectCopy(project);
  const treeSha256 = await fingerprintProjectCopy(project);
  const criteria: AcceptanceCriterion[] = [
    { id: 'file', description: 'Check the edited file', check: { kind: 'file-contains', path: 'source.txt', text: 'verified fixture' } },
  ];
  const reviews: ReviewEvidence[] = [
    { criterionId: 'file', verdict: 'passed', path: 'source.txt', line: 1, quote: 'verified fixture', explanation: 'Checked the isolated file' },
  ];
  const verification = { ...await verifyCriteria(project, sha256, criteria, reviews), checkedAt: fixedTime };
  assert.equal(verification.status, 'passed');
  const observed: TestEvidence = {
    command: 'check the source', exitCode: 0, sha256, treeSha256, beforeTreeSha256: treeSha256, beforeSha256: sha256,
    recordedAt: fixedTime, output: 'original stdout 🧪\n', source: 'linux-executor', sandbox: 'linux-bwrap',
    truncated: false, attempt: 1, sandboxPolicySha256: digest('policy'),
    portableNode: { buildId: 'fixture', nodeVersion: '24.0.0', libuvVersion: '1.0.0', sha256: digest('node') },
  };
  const large = Array.from({ length: 20 }, (_, index) => ({
    ...observed, command: `large check ${index}`, output: `stdout ${index}: ` + 'large output\n'.repeat(6000),
  }));
  const cases: Array<{ name: string; tests: TestEvidence[]; expected: Decision; originEvicted?: true; mixed?: true }> = [
    { name: 'failed earlier', tests: [{ ...observed, command: 'check a different file', exitCode: 1, executionError: 'failed' }, observed], expected: 'TESTS_FAILED' },
    { name: 'stale', tests: [{ ...observed, sha256: digest('earlier patch') }], expected: 'TESTS_STALE' },
    { name: 'approved', tests: [observed], expected: 'approved' },
    { name: 'origin evicted by retention', tests: [observed], expected: 'approved', originEvicted: true },
    { name: 'old-format origin and new-format child', tests: [observed, { ...observed, command: 'new child test' }], expected: 'approved', mixed: true },
    { name: 'large old state', tests: large, expected: 'approved' },
  ];

  const oldConfig = configFor('full-records'), newConfig = configFor('summaries');
  const oldStore = new StateStore(oldConfig.stateDirectory), newStore = new StateStore(newConfig.stateDirectory);
  const largePaths = Array.from({ length: 1500 }, (_, index) => `dir-${index}/${'f'.repeat(213)}.txt`);
  const comparisons: Array<{ scenario: string; taskId: string; old: Compared; candidate: Compared; base?: Compared }> = [];
  for (const [index, scenario] of cases.entries()) {
    const originId = id(index * 100 + 1), childId = id(index * 100 + 20);
    const group = { groupId: id(index * 100 + 99), rootTaskId: originId, nodeKey: 'verify',
      owner: 'implementer' as const, definitionSha256: digest(scenario.name) };
    const retainedProject = { ...project, lineageId: originId };
    const baseRecord = { workingDirectory: source, prompt: 'Deterministic snapshot fixture', status: 'completed' as const,
      mode: 'write' as const, sessionId: `fixture-session-${index}`, createdAt: fixedTime, copyDirectory: project.copyDirectory, group,
      structuredResult: validateStructuredResult({}, { result: 'fixture' }), acceptanceCriteria: criteria, verification };
    const save = (store: StateStore, record: TaskRecord) => store.save({ record, project: retainedProject,
      ownerPid: 2_147_483_646, cursor: 0, events: [],
      options: { prompt: record.prompt, workingDirectory: record.workingDirectory, group, sessionId: record.sessionId } });
    const inheritedLength = scenario.mixed ? scenario.tests.length - 1 : scenario.tests.length;
    const full = scenario.tests.map((entry, i) => ({ ...entry, testTaskId: i < inheritedLength ? originId : childId }));
    const inherited = full.slice(0, inheritedLength);
    const summaries: TestEvidence[] = inherited.map(entry => ({
      ...entry, output: '', outputSha256: digest(entry.output), outputOmitted: true, inheritedFrom: originId,
    }));
    const includedFiles = scenario.tests === large ? largePaths : project.includedFiles;
    if (!scenario.originEvicted) {
      const origin = { ...baseRecord, taskId: originId, includedFiles, tests: inherited };
      save(oldStore, origin);
      save(newStore, origin);
      // Extra retained old test tasks exercise loading a heavy lineage without recourse to its origins.
      if (scenario.tests === large) for (let offset = 2; offset <= 11; offset++) {
        const snapshot = { ...origin, taskId: id(index * 100 + offset), parentTaskId: id(index * 100 + offset - 1) };
        save(oldStore, snapshot);
        save(newStore, snapshot);
      }
    }
    const child = { ...baseRecord, taskId: childId, parentTaskId: originId, createdAt: '2025-01-01T12:01:00.000Z' };
    save(oldStore, { ...child, includedFiles, tests: full });
    save(newStore, { ...child, tests: [...summaries, ...full.slice(inheritedLength)] });
  }
  const old = track(new TaskManager(new CliAdapter(oldConfig), oldConfig));
  const candidate = track(new TaskManager(new CliAdapter(newConfig), newConfig));
  for (const [index, scenario] of cases.entries()) {
    await t.test(scenario.name, async () => {
      const taskId = id(index * 100 + 20);
      const file = taskFile(newConfig.stateDirectory, taskId);
      const before = await readFile(file);
      if (scenario.originEvicted) assert.throws(() => candidate.status(id(index * 100 + 1)), { code: 'TASK_NOT_FOUND' });
      const oldValues = await evaluate(old, taskId, sha256);
      const candidateValues = await evaluate(candidate, taskId, sha256);
      comparisons.push({ scenario: scenario.name, taskId, old: oldValues, candidate: candidateValues });
      assert.equal(oldValues.decision, scenario.expected);
      assert.equal(JSON.stringify(candidateValues), JSON.stringify(oldValues));

      const oldPreview = await old.preview(taskId), candidatePreview = await candidate.preview(taskId);
      assert.deepEqual(candidatePreview.tests.map(entry => entry.stale), oldPreview.tests.map(entry => entry.stale));
      const status = candidate.status(taskId);
      assert.equal(status.includedFiles, undefined);
      assert.equal(candidate.includedFileCount(taskId), project.includedFiles.length);
      // Public schemas accept both persisted formats after restart.
      successOutputSchemas.black_gravity_status.parse({ task: status });
      successOutputSchemas.black_gravity_preview.parse(candidatePreview);
      assert.deepEqual(await readFile(file), before);
    });
  }
  assert.deepEqual(candidate.quarantinedTasks(), []);

  const baseDist = process.env.BLACK_GRAVITY_EQUIVALENCE_BASE_DIST;
  const report = process.env.BLACK_GRAVITY_EQUIVALENCE_REPORT;
  const baseModule: typeof import('../src/task-manager.js') | undefined = baseDist
    ? await import(pathToFileURL(path.resolve(baseDist, 'src', 'task-manager.js')).href)
    : undefined;
  if (baseModule) assert.ok(!('listPage' in baseModule.TaskManager.prototype),
    'BLACK_GRAVITY_EQUIVALENCE_BASE_DIST must point to the pre-pagination build');
  await t.test('byte-for-byte comparison against the base build', async baseTest => {
    if (!baseModule) {
      baseTest.skip('BLACK_GRAVITY_EQUIVALENCE_BASE_DIST is not set; in-process comparisons ran');
      return;
    }
    const base = track(new baseModule.TaskManager(new CliAdapter(oldConfig), oldConfig));
    for (const values of comparisons) values.base = await evaluate(base, values.taskId, sha256);
    for (const values of comparisons) assert.equal(JSON.stringify(values.candidate), JSON.stringify(values.base), values.scenario);
  });

  const baseReadsNewRecords: Array<{ scenario: string; taskId: string; candidate: Compared; base: Compared }> = [];
  await t.test('base build preserves integration decisions and workflow phases on summarized records', async baseTest => {
    if (!baseModule) {
      baseTest.skip('BLACK_GRAVITY_EQUIVALENCE_BASE_DIST is not set');
      return;
    }
    const base = track(new baseModule.TaskManager(new CliAdapter(newConfig), newConfig));
    for (const { scenario, taskId, candidate } of comparisons) {
      baseReadsNewRecords.push({ scenario, taskId, candidate, base: await evaluate(base, taskId, sha256) });
    }
    for (const { scenario, candidate, base } of baseReadsNewRecords) {
      assert.equal(base.decision, candidate.decision, `${scenario}: integration decision`);
      assert.equal(base.phase, candidate.phase, `${scenario}: workflow phase`);
    }
  });
  if (report) await writeFile(report, JSON.stringify({ comparisons, baseReadsNewRecords }, null, 2) + '\n');
});
