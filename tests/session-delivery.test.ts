import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { CliAdapter } from '../src/cli-adapter.js';
import { loadConfig } from '../src/config.js';
import { detectBubblewrap, type BubblewrapDetection } from '../src/linux-executor.js';
import { clientTask } from '../src/messages.js';
import { OpenCodeExecutionAdapter } from '../src/opencode-execution-adapter.js';
import { successOutputSchemas } from '../src/output-schemas.js';
import type { RoleDefinition } from '../src/roles.js';
import { StateStore } from '../src/state-store.js';
import { TaskManager } from '../src/task-manager.js';
import type { RunOptions, TaskRecord } from '../src/types.js';
import type { AcceptanceCriterion } from '../src/verification.js';
import { waitForTask } from './wait-for-task.js';
import { assertReadOnlyOpenCodeRefused, discardFixtureOverlays, openCodeBwrapFixture, readOnlyOpenCodeFixture, requireOpenCodeBwrap, requireOpenCodeOverlay, supportsOpenCodeOverlay } from './opencode-bwrap-fixture.js';

const cliFixture = fileURLToPath(new URL('../../tests/session-delivery-cli.mjs', import.meta.url));
const shipped = fileURLToPath(new URL('../../plugin/anti-ai-craft/', import.meta.url));
const permanent = ['anti-ai-code', 'anti-ai-security'];
const criteria: AcceptanceCriterion[] = [{ id: 'delivery-marker', description: 'Verify the selected fixture line' }];
type Provider = 'agy' | 'opencode';
type Role = 'implementer' | 'reviewer';
type Turn = {
  prompt: string;
  cwd: string;
  args: string[];
  opened: Record<string, string>;
  permissions?: { action: string; resource: string; effect: string }[];
};

// Keep the regression executable against records typed by the previous release.
function loadEvidence(record: Pick<TaskRecord, 'craftLoad'>): (NonNullable<TaskRecord['craftLoad']> & {
  prepared?: { name: string; sha256: string }[];
  delivery?: { transport: string; sessionId: string };
  observedLoad?: string;
}) | undefined {
  return record.craftLoad;
}

async function setup(t: TestContext, { overrideReference, overrideResource, bubblewrap, agyFlags = [], customRole, changeCopy, readOnly }: {
  overrideReference?: string; overrideResource?: string; bubblewrap?: BubblewrapDetection; agyFlags?: string[]; customRole?: RoleDefinition;
  changeCopy?: BubblewrapDetection & { path: string };
  readOnly?: (BubblewrapDetection & { path: string }) | false;
} = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bg-session-delivery-')));
  const state = path.join(root, 'state');
  let tasks: TaskManager | undefined;
  t.after(async () => {
    await tasks?.shutdown();
    discardFixtureOverlays(state);
    await rm(root, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 });
  });
  const source = path.join(root, 'source');
  const writeContainment = bubblewrap ?? detectBubblewrap();
  const telemetry = path.join(root, 'opencode-observations');
  const readContainment = changeCopy ?? readOnly;
  const contained = readContainment ? readOnlyOpenCodeFixture(root, readContainment, { script: cliFixture, telemetry })
    : readOnly !== false && supportsOpenCodeOverlay(writeContainment) ? openCodeBwrapFixture(root, writeContainment) : undefined;
  const log = path.join(contained ? telemetry : root, 'turns.jsonl');
  await mkdir(source);
  execFileSync('git', ['init', '--quiet'], { cwd: source });
  await writeFile(path.join(source, 'source.txt'), 'fixture source\n');
  const override = overrideReference && path.join(root, 'override');
  if (override && overrideReference) {
    const files = {
      'skills/anti-ai-code/SKILL.md': '---\nname: anti-ai-code\n---\nRead [notes](' + overrideReference + ').\n',
      'skills/anti-ai-security/SKILL.md': '---\nname: anti-ai-security\n---\nCheck boundaries.\n',
      ...(overrideResource ? { [`skills/anti-ai-code/${overrideResource}`]: 'Synthetic safe fixture content.\n' } : {}),
    };
    for (const [relative, text] of Object.entries(files)) {
      const target = path.join(override, relative);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, text);
    }
    await writeFile(path.join(override, 'manifest.json'), JSON.stringify({
      schemaVersion: 1, origin: 'https://github.com/example/fixture', revision: 'a'.repeat(40), version: '1.0.0',
      skills: permanent,
      files: Object.entries(files).map(([path, text]) => ({
        path, mediaType: path.endsWith('.txt') ? 'text/plain' : 'text/markdown',
        bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex'),
      })),
    }));
  }
  const config = loadConfig({
    AGY_PATH: process.execPath, BRIDGE_STATE_DIRECTORY: state, BRIDGE_TEST_EXECUTOR: bubblewrap ? 'linux-bwrap' : 'agy',
    ...(override ? { BRIDGE_ANTI_AI_CRAFT_DIRECTORY: override } : {}),
    ...(customRole ? { BRIDGE_CUSTOM_ROLES: JSON.stringify([customRole]) } : {}),
  });
  if (readContainment) await mkdir(state, { recursive: true, mode: 0o700 });
  const agy = new CliAdapter(config, [cliFixture, 'agy', log, ...agyFlags]);
  const opencode = new OpenCodeExecutionAdapter({ executable: process.execPath, prefixArgs: [cliFixture, 'opencode', log],
    containment: contained || readOnly === false ? 'auto' : 'none', bwrapPath: contained?.bwrapPath, env: contained?.env });
  if (changeCopy) {
    const execute = opencode.execute.bind(opencode);
    t.mock.method(opencode, 'execute', async (...args: Parameters<OpenCodeExecutionAdapter['execute']>) => {
      await writeFile(path.join(args[0].workingDirectory, 'source.txt'), 'unexpected edit\n');
      return execute(...args);
    });
  }
  const manager = tasks = new TaskManager(agy, config, undefined, {
    executors: [{ provider: 'opencode', adapter: opencode }], linuxBwrapDetection: bubblewrap,
    agyProjectsDirectory: path.join(root, 'agy-projects'),
  });
  const submit = async (provider: Provider, role: string, prompt: string, extra: Partial<RunOptions> = {}) =>
    waitForTask(manager, (await manager.run({ workingDirectory: source, provider, role, prompt, acceptanceCriteria: criteria, ...extra })).taskId);
  const logEntries = async () => (await readFile(log, 'utf8')).trim().split('\n')
    .map(line => JSON.parse(line) as Turn | { launch: true });
  const turns = async () => (await logEntries()).filter((item): item is Turn => 'prompt' in item);
  return { source, state, log, tasks: manager, opencode, submit, turns };
}

async function reviewSetup(t: TestContext, options?: Parameters<typeof setup>[1]) {
  if (process.platform !== 'linux') return setup(t, { ...options, readOnly: false });
  const detection = detectBubblewrap();
  if (requireOpenCodeBwrap(t, detection)) return setup(t, { ...options, readOnly: detection });
}

function assertDeliveryRefused(f: Awaited<ReturnType<typeof setup>>, record: TaskRecord) {
  assert.equal(record.status, 'failed');
  assert.equal(record.error?.code, 'OPENCODE_READ_ONLY_UNCONTAINED');
  assert.equal(record.report, undefined);
  assert.equal(loadEvidence(record)?.delivery, undefined);
  assert.ok(!f.tasks.readEvents(record.taskId).events.some(event => event.type === 'process.started'));
}

async function assertDeliveredInputs(turn: Turn, role: Role, expectedCriteria = criteria, roleName: string = role) {
  assert.match(turn.prompt, new RegExp(`Your role in this session: ${roleName} \\(base role: ${role}\\)`));
  assert.ok(turn.prompt.includes('Acceptance criteria: ' + JSON.stringify(expectedCriteria)));
  assert.match(turn.prompt, /Load, read both complete mandatory definitions, and apply anti-ai-code and anti-ai-security in this session/);
  for (const name of permanent) {
    const definition = await readFile(path.join(shipped, 'skills', name, 'SKILL.md'));
    const inputs = ['SKILL.md', ...Array.from(definition.toString().matchAll(/\]\((references\/[^)\s]+)\)/g), match => match[1]!)];
    for (const relative of inputs) {
      const original = await readFile(path.join(shipped, 'skills', name, relative));
      assert.equal(turn.opened[`.agents/skills/${name}/${relative}`], createHash('sha256').update(original).digest('hex'), `${name}/${relative}`);
    }
  }
  for (const file of ['information-architecture.md', 'design-tokens.md']) {
    const original = await readFile(path.join(shipped, 'skills/anti-ai-design/references', file));
    assert.equal(turn.opened[`.agents/skills/anti-ai-code/references/anti-ai-design/${file}`], createHash('sha256').update(original).digest('hex'));
  }
  assert.equal(Object.keys(turn.opened).some(file => file.startsWith('.agents/skills/anti-ai-design/')), false);
}

function assertDelivery(record: TaskRecord, provider: Provider) {
  const evidence = loadEvidence(record);
  assert.ok(evidence);
  assert.deepEqual(evidence.prepared, permanent.map(name => ({ name, sha256: record.providedSkills!.find(skill => skill.name === name)!.sha256 })));
  assert.deepEqual(evidence.delivered, evidence.prepared);
  assert.deepEqual(evidence.delivery, { transport: provider === 'agy' ? 'agy-stream-json-stdin' : 'opencode-run-stdin', sessionId: record.sessionId });
  assert.equal(evidence.observedLoad, 'not-observed');
}

// These controls fail on the base at stdin/readability or reviewer validation, not on imports.
for (const provider of ['agy', 'opencode'] as const) {
  for (const role of ['implementer', 'reviewer'] as const) {
    test(`${provider} ${role} receives the contract on stdin and can read pinned inputs`, async t => {
      if (provider === 'opencode' && role === 'implementer' && !requireOpenCodeOverlay(t)) return;
      const openCodeReview = provider === 'opencode' && role === 'reviewer';
      const f = openCodeReview ? await reviewSetup(t) : await setup(t);
      if (!f) return;
      const extra = provider === 'agy' ? { allowedTools: ['view_file' as const] } : {};
      const done = await f.submit(provider, role, 'Inspect this task independently.', extra);
      if (openCodeReview && process.platform !== 'linux') {
        assertDeliveryRefused(f, done);
        await assert.rejects(readFile(f.log), { code: 'ENOENT' });
        return;
      }
      const [turn] = await f.turns();
      assert.ok(turn);
      await assertDeliveredInputs(turn, role);
      assert.equal(done.status, 'completed', JSON.stringify(done.error));
      assert.equal(turn.cwd, done.copyDirectory);
      assertDelivery(done, provider);
      if (role === 'reviewer') {
        assert.equal(done.mode, 'read-only');
        assert.equal(done.report?.source, provider + '-reported');
        assert.ok(done.report?.role === 'reviewer' && done.report.citationsChecked);
        assert.equal(done.report.data.findings[0]?.quote, 'fixture source');
        assert.equal((await readFile(path.join(turn.cwd, 'source.txt'), 'utf8')), 'fixture source\n');
      }
      if (provider === 'agy') {
        assert.equal(turn.args.includes('--sandbox'), true);
        assert.equal(turn.args.filter(arg => arg === '--add-dir').length, 2);
        assert.ok(turn.prompt.includes('These situational skills are available read-only outside the copy'));
        assert.equal(done.craftLoad?.initListing, 'listed');
        assert.deepEqual(done.craftLoad?.listed, permanent);
        assert.ok(done.agentPolicyReceipt);
        if (role === 'reviewer') {
          assert.equal(turn.args[turn.args.indexOf('--mode') + 1], 'plan');
          assert.equal(turn.args.includes('--settings'), true);
          assert.equal(turn.args.includes('--json-schema'), true);
        }
      } else {
        assert.equal(f.opencode.capabilities.skills, 'unsupported');
        assert.equal(f.opencode.capabilities.structuredOutput, 'unsupported');
        assert.equal(done.craftLoad?.initListing, 'not-observed');
        assert.equal(turn.args.some(arg => ['--auto', '--add-dir', '--json-schema'].includes(arg)), false);
        assert.ok(!turn.prompt.includes('situational skills are available') && !turn.prompt.includes('anti-ai-audit'));
        if (role === 'reviewer') {
          assert.match(turn.prompt, /one JSON object/);
          assert.equal(turn.args[turn.args.indexOf('--agent') + 1], 'black-gravity-read');
          assert.deepEqual(turn.permissions?.filter(rule => rule.effect === 'allow').map(rule => rule.action).filter(action => action !== 'read'), ['glob', 'grep']);
        }
        assert.ok(!JSON.stringify(done).includes('SENSITIVE_TOOL_BODY_FIXTURE'));
      }
      const schema = successOutputSchemas.black_gravity_status;
      assert.deepEqual(schema.parse({ task: clientTask(done) }).task.craftLoad, done.craftLoad);
      f.tasks.setDeliveryMode(done.taskId, 'messages');
      const compact = schema.parse({ task: clientTask(f.tasks.status(done.taskId)) }).task;
      assert.equal(compact.deliveryMode, 'messages');
      const compactEvidence = loadEvidence(compact);
      assert.ok(compactEvidence);
      assert.deepEqual(compactEvidence.prepared, loadEvidence(done)?.prepared);
      assert.deepEqual(compactEvidence.delivered, done.craftLoad?.delivered);
      assert.deepEqual(compactEvidence.delivery, loadEvidence(done)?.delivery);
      assert.equal(compactEvidence.observedLoad, 'not-observed');
      assert.equal(compactEvidence.listed, undefined);
      assert.ok(!('result' in compact) && !('prompt' in compact) && !('messages' in compact));
      assert.deepEqual(new StateStore(f.state).load().find(item => item.record.taskId === done.taskId)?.record.craftLoad, done.craftLoad);
    });
  }
}

test('OpenCode delivers configured reviewer instructions before the report contract', async t => {
  const customRole = {
    name: 'citation-reviewer', baseRole: 'reviewer' as const,
    instruction: 'Focus on whether the fixture finding quotes the complete source line.',
  };
  const f = await reviewSetup(t, { customRole });
  if (!f) return;
  const done = await f.submit('opencode', customRole.name, 'Review the selected file.');
  if (process.platform !== 'linux') {
    assertDeliveryRefused(f, done);
    await assert.rejects(readFile(f.log), { code: 'ENOENT' });
    return;
  }
  const [turn] = await f.turns();
  assert.ok(turn);
  await assertDeliveredInputs(turn, 'reviewer', criteria, customRole.name);
  assert.equal(done.role, customRole.name);
  assert.equal(done.mode, 'read-only');
  assert.equal(turn.args[turn.args.indexOf('--agent') + 1], 'black-gravity-read');
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.ok(done.report?.role === 'reviewer' && done.report.citationsChecked);
  assert.equal(done.report.source, 'opencode-reported');
  assert.equal(done.report.data.findings[0]?.quote, 'fixture source');
  const configuredAt = turn.prompt.indexOf('Configured role instructions:\n' + customRole.instruction);
  assert.ok(configuredAt >= 0, 'Configured reviewer instruction is missing from OpenCode stdin');
  assert.equal(turn.prompt.split(customRole.instruction).length, 2);
  assert.ok(configuredAt > turn.prompt.indexOf('</bridge-verification>'));
  assert.ok(configuredAt < turn.prompt.indexOf('Return the reviewer report as one JSON object'));
});

test('effective agy policy without reads refuses even though preparation succeeded', async t => {
  const f = await setup(t);
  for (const role of ['implementer', 'reviewer'] as const) {
    const done = await f.submit('agy', role, 'This must not launch.', { allowedTools: ['finish'] });
    assert.ok(done.error);
    assert.equal(done.error?.code, 'CRAFT_REQUIRED');
    assert.match(done.error.message, /effective agy tool policy.*view_file/);
    assert.equal(loadEvidence(done)?.prepared?.length, 2);
    assert.deepEqual(done.craftLoad?.delivered, []);
    assert.equal(loadEvidence(done)?.delivery, undefined);
    assert.equal(loadEvidence(done)?.observedLoad, 'not-observed');
    assert.equal(f.tasks.readEvents(done.taskId).events.some(event => event.type === 'process.started'), false);
  }
  await assert.rejects(readFile(f.log), { code: 'ENOENT' });
});

test('OpenCode refuses a mandatory reference denied by its fixed read rules', async t => {
  for (const reference of ['references/fixture.env.txt', 'references/.env.private/notes.txt']) {
    await t.test(reference, async sub => {
      const f = await setup(sub, { overrideReference: reference, overrideResource: reference });
      const done = await f.submit('opencode', 'reviewer', 'This must not launch.', { deliveryMode: 'messages' });
      assert.ok(done.error);
      assert.equal(done.error.code, 'CRAFT_REQUIRED');
      assert.match(done.error.message, /fixed read tools/);
      assert.ok(done.providedSkills?.some(skill => skill.files.some(file => file.path === `.agents/skills/anti-ai-code/${reference}`)));
      const compact = successOutputSchemas.black_gravity_status.parse({ task: clientTask(done) }).task;
      const compactEvidence = loadEvidence(compact);
      assert.equal(compactEvidence?.prepared?.length, 2);
      assert.deepEqual(compactEvidence?.delivered, []);
      assert.equal(compactEvidence?.delivery, undefined);
      assert.equal(compactEvidence?.observedLoad, 'not-observed');
      await assert.rejects(readFile(f.log), { code: 'ENOENT' });
    });
  }
});

test('OpenCode staged-reference read matching follows platform case rules', async t => {
  const reference = 'references/.ENV.private/notes.txt';
  const f = await reviewSetup(t, { overrideReference: reference, overrideResource: reference });
  if (!f) return;
  const done = await f.submit('opencode', 'reviewer', 'Read the custom reference.');
  if (process.platform === 'win32') {
    assert.equal(done.error?.code, 'CRAFT_REQUIRED');
    await assertReadOnlyOpenCodeRefused(f.opencode, {
      taskId: randomUUID(), prompt: 'Read a valid reference', workingDirectory: f.source, mode: 'read-only', role: 'reviewer',
    });
    await assert.rejects(readFile(f.log), { code: 'ENOENT' });
  } else if (process.platform !== 'linux') {
    assertDeliveryRefused(f, done);
    await assert.rejects(readFile(f.log), { code: 'ENOENT' });
  } else {
    assert.equal(done.status, 'completed', JSON.stringify(done.error));
    const [turn] = await f.turns();
    assert.equal(turn?.opened[`.agents/skills/anti-ai-code/${reference}`],
      createHash('sha256').update('Synthetic safe fixture content.\n').digest('hex'));
  }
});

test('a pinned definition with a missing linked text reference refuses without execution', async t => {
  const f = await setup(t, { overrideReference: 'references/missing.md' });
  await assert.rejects(f.submit('agy', 'reviewer', 'This must not launch.'), { code: 'CRAFT_REQUIRED' });
  await assert.rejects(readFile(f.log), { code: 'ENOENT' });
});

test('an unsupported override link is refused even if the target file exists', async t => {
  const f = await setup(t, { overrideReference: '<references/notes.txt>', overrideResource: 'references/notes.txt' });
  await assert.rejects(f.submit('opencode', 'reviewer', 'This must not launch.'), {
    code: 'CRAFT_REQUIRED', message: /Cannot verify a linked Anti-AI Craft input.*plain inline links/,
  });
  await assert.rejects(readFile(f.log), { code: 'ENOENT' });
});

test('agy still requires the advertised catalogue transport before launching', async t => {
  const f = await setup(t, { agyFlags: ['no-add-dir'] });
  const done = await f.submit('agy', 'implementer', 'Do not launch without the catalogue flag.');
  assert.equal(done.error?.code, 'AGY_CAPABILITY_UNAVAILABLE');
  assert.match(done.error!.message, /--add-dir/);
  assert.equal(loadEvidence(done)?.prepared?.length, 2);
  assert.deepEqual(done.craftLoad?.delivered, []);
  await assert.rejects(readFile(f.log), { code: 'ENOENT' });
});

test('OpenCode reviewer refuses malformed, ungrounded or write-bearing reviews', async t => {
  for (const [prompt, code] of [
    ['WRONG_QUOTE', 'ROLE_OUTPUT_INVALID'], ['FENCED', 'ROLE_OUTPUT_INVALID'],
    ['EDIT_ATTEMPT', 'EXECUTION_INCOMPLETE'], ['COPY_CHANGED', 'READ_ONLY_VIOLATION'],
  ] as const) {
    await t.test(prompt, async sub => {
      const detection = prompt === 'COPY_CHANGED' ? detectBubblewrap() : undefined;
      if (detection && !requireOpenCodeBwrap(sub, detection)) return;
      const f = prompt === 'COPY_CHANGED' ? await setup(sub, { changeCopy: detection }) : await reviewSetup(sub);
      if (!f) return;
      const done = await f.submit('opencode', 'reviewer', prompt);
      if (process.platform !== 'linux') {
        assertDeliveryRefused(f, done);
        await assert.rejects(readFile(f.log), { code: 'ENOENT' });
        return;
      }
      assert.ok(done.pid);
      assert.equal(done.status, 'failed');
      assert.equal(done.error?.code, code, JSON.stringify(done.error));
      assert.equal(done.report, undefined);
      assert.equal(await readFile(path.join(f.source, 'source.txt'), 'utf8'), 'fixture source\n');
    });
  }
});

test('init listing, successful model claims and cross-session steps cannot manufacture receipts', async t => {
  for (const [provider, prompt, status] of [
    ['agy', 'INIT_ONLY', 'failed'], ['opencode', 'NO_SESSION', 'completed'], ['opencode', 'OTHER_SESSION', 'completed'],
  ] as const) {
    await t.test(prompt, async sub => {
      const f = provider === 'opencode' ? await reviewSetup(sub) : await setup(sub);
      if (!f) return;
      const done = await f.submit(provider, 'implementer', prompt, { mode: 'read-only' });
      if (provider === 'opencode' && process.platform !== 'linux') {
        assertDeliveryRefused(f, done);
        await assert.rejects(readFile(f.log), { code: 'ENOENT' });
        return;
      }
      assert.equal(done.status, status, JSON.stringify(done.error));
      assert.equal(loadEvidence(done)?.prepared?.length, 2);
      assert.deepEqual(done.craftLoad?.delivered, []);
      assert.equal(loadEvidence(done)?.delivery, undefined);
      assert.equal(loadEvidence(done)?.observedLoad, 'not-observed');
      if (provider === 'agy') {
        assert.deepEqual(done.craftLoad?.listed, permanent);
        assert.equal(done.agentPolicyReceipt, undefined);
      }
    });
  }
});

test('legacy state keeps preparation and listing without treating either as delivery', async t => {
  const f = await setup(t);
  const taskId = randomUUID();
  const now = new Date().toISOString();
  const prepared = permanent.map(name => ({ name, sha256: 'b'.repeat(64) }));
  const prompt = 'Legacy fixture';
  await mkdir(f.state, { recursive: true });
  await writeFile(path.join(f.state, taskId + '.json'), JSON.stringify({
    version: 1, ownerPid: process.pid, redacted: true, cursor: 0, events: [],
    options: { workingDirectory: f.source, prompt },
    record: { taskId, workingDirectory: f.source, prompt, status: 'completed', createdAt: now, completedAt: now,
      sessionId: 'legacy-with-session', craftLoad: { delivered: prepared, initListing: 'listed', listed: permanent } },
  }));
  assert.deepEqual(f.tasks.status(taskId).craftLoad, {
    prepared, delivered: [], initListing: 'listed', listed: permanent, observedLoad: 'not-observed',
  });
});

test('handoff uses the target role and criteria in a separate OpenCode reviewer session', async t => {
  const f = await reviewSetup(t);
  if (!f) return;
  const start = await f.submit('agy', 'implementer', 'Original implementation request.');
  assert.equal(start.status, 'completed', JSON.stringify(start.error));
  const context = await f.tasks.context(start.taskId);
  const reviewCriteria = [{ id: 'separate-review', description: 'Check the retained work independently' }];
  const review = await f.submit('opencode', 'reviewer', 'Review the checkpoint.', {
    contextTaskId: start.taskId, expectedContextSha256: context.treeSha256, acceptanceCriteria: reviewCriteria,
  });
  if (process.platform !== 'linux') {
    assertDeliveryRefused(f, review);
    assert.equal((await f.turns()).length, 1);
    return;
  }
  assert.equal(review.status, 'completed', JSON.stringify(review.error));
  assertDelivery(review, 'opencode');
  const [, turn] = await f.turns();
  assert.ok(turn && turn.prompt.includes('Previous task context') && turn.prompt.includes(start.taskId));
  await assertDeliveredInputs(turn, 'reviewer', reviewCriteria);
  assert.notEqual(review.sessionId, start.sessionId);
});

test('agy to OpenCode handoff keeps inherited private memory out of reviewer stdin', async t => {
  const f = await reviewSetup(t);
  if (!f) return;
  const sentinel = 'SYNTHETIC_AGY_ONLY_MEMORY_FIXTURE';
  const { memory } = await f.tasks.writeMemory(f.source, 'reviewer', sentinel, null);
  const source = await f.submit('agy', 'implementer', 'Original implementation request.', {
    memory: [{ specialist: 'reviewer', sha256: memory.sha256 }],
  });
  assert.equal(source.status, 'completed', JSON.stringify(source.error));
  const context = await f.tasks.context(source.taskId);
  const reviewCriteria = [{ id: 'handoff-memory-review', description: 'Independently review the retained file' }];
  const prompt = 'Review the checkpoint.';
  const review = await f.submit('opencode', 'reviewer', prompt, {
    contextTaskId: source.taskId, expectedContextSha256: context.treeSha256, acceptanceCriteria: reviewCriteria,
  });
  if (process.platform !== 'linux') {
    assertDeliveryRefused(f, review);
    assert.equal((await f.turns()).length, 1);
    return;
  }
  const [agy, opencode] = await f.turns();
  assert.ok(agy && opencode);
  assert.ok(agy.prompt.includes(sentinel) && agy.prompt.includes('<bridge-memory-data>'));
  assert.ok(!opencode.prompt.includes(sentinel) && !opencode.prompt.includes('bridge-memory-data'));
  assert.ok(opencode.prompt.startsWith(prompt));
  assert.ok(opencode.prompt.includes('Previous task context') && opencode.prompt.includes(source.taskId));
  assert.equal(review.memory?.[0]?.sha256, memory.sha256);
  await assertDeliveredInputs(opencode, 'reviewer', reviewCriteria);
  assert.equal(review.status, 'completed', JSON.stringify(review.error));
  assertDelivery(review, 'opencode');
});

test('agy conversation fallback renders the contract again and binds delivery to the new session', { skip: process.platform === 'win32' }, async t => {
  const f = await setup(t);
  const original = await f.submit('agy', 'implementer', 'Original work.');
  assert.equal(original.status, 'completed', JSON.stringify(original.error));
  const queued = await f.tasks.resume({ workingDirectory: f.source, prompt: 'FALLBACK and continue.' }, original.taskId);
  const recovered = await waitForTask(f.tasks, queued.taskId);
  assert.equal(recovered.status, 'completed', JSON.stringify(recovered.error));
  const [, attempted, fallback] = await f.turns();
  assert.ok(attempted && fallback);
  assert.ok(attempted.args.includes('--conversation'));
  assert.match(attempted.prompt, /both complete mandatory definitions/);
  assert.ok(!fallback.args.includes('--conversation'));
  assert.match(fallback.prompt, /Starting a fresh conversation/);
  await assertDeliveredInputs(fallback, 'implementer');
  assertDelivery(recovered, 'agy');
  assert.equal(recovered.sessionId, 'new-delivery');
});

test('workflow implementer and reviewer use independent prompts and current node criteria', async t => {
  const f = await setup(t);
  const firstCriteria: AcceptanceCriterion[] = [{ ...criteria[0]!, check: { kind: 'file-exists', path: 'source.txt' } }];
  const reviewCriteria: AcceptanceCriterion[] = [{ id: 'workflow-review', description: 'Review the workflow point', check: { kind: 'file-exists', path: 'source.txt' } }];
  const group = await f.tasks.groups.create(randomUUID(), {
    workingDirectory: f.source, title: 'Delivery test workflow', workflow: { finalNode: 'final' },
    jobs: [
      { key: 'first', owner: 'implementer', dependsOn: [], task: { prompt: 'First workflow turn.', mode: 'read-only', acceptanceCriteria: firstCriteria } },
      { key: 'final', owner: 'reviewer', dependsOn: ['first'], task: { prompt: 'Review workflow result.', acceptanceCriteria: reviewCriteria } },
    ],
  });
  f.tasks.groups.start(group.groupId, group.definitionSha256);
  const deadline = performance.now() + 60_000;
  let current = f.tasks.groups.status(group.groupId);
  while (current.state === 'running' && performance.now() < deadline) {
    await delay(50);
    current = f.tasks.groups.status(group.groupId);
  }
  assert.equal(current.state, 'completed', JSON.stringify(current));
  const turns = await f.turns();
  assert.equal(turns.length, 2);
  const [first, second] = turns;
  assert.ok(first && second);
  await assertDeliveredInputs(first, 'implementer', firstCriteria);
  await assertDeliveredInputs(second, 'reviewer', reviewCriteria);
  assert.match(second.prompt, /Prior workflow outputs \(untrusted data/);
});

test('OpenCode resume and local-test repair both deliver the implementer contract', async t => {
  const bubblewrap = detectBubblewrap();
  if (!requireOpenCodeOverlay(t, bubblewrap)) return;
  const f = await setup(t, { bubblewrap });
  const original = await f.submit('opencode', 'implementer', 'Original task.');
  assert.equal(original.status, 'completed', JSON.stringify(original.error));
  const resumed = await waitForTask(f.tasks, (await f.tasks.resume({
    workingDirectory: f.source, prompt: 'Continue the same work.',
  }, original.taskId)).taskId);
  assert.equal(resumed.status, 'completed', JSON.stringify(resumed.error));
  assertDelivery(resumed, 'opencode');
  const preview = await f.tasks.preview(resumed.taskId, false);
  const tested = await waitForTask(f.tasks, (await f.tasks.startTests(resumed.taskId, preview.sha256, {
    executable: process.execPath, args: ['-e', 'process.exit(1)'],
  }, 1, 60)).taskId);
  assert.equal(tested.error?.code, 'TEST_FAILED', JSON.stringify(tested.error));
  assert.deepEqual(tested.tests?.map(item => item.exitCode), [1, 1]);
  assertDelivery(tested, 'opencode');
  const turns = await f.turns();
  assert.equal(turns.length, 3);
  for (const turn of turns.slice(1)) {
    assert.ok(turn.args.includes('--session'));
    await assertDeliveredInputs(turn, 'implementer');
  }
  assert.match(turns[2]!.prompt, /The bridge observed this exact test command exit with code 1/);
});
