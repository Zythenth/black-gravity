import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { CliAdapter } from '../src/cli-adapter.js';
import { loadConfig } from '../src/config.js';
import { TaskManager } from '../src/task-manager.js';
import type { RunOptions } from '../src/types.js';
import { waitForTask } from './wait-for-task.js';

const agyFixture = String.raw`
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const [log, settingsFlag, ...args] = process.argv.slice(1);
const flag = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
if (args.includes('--version')) {
  console.log('1.2.11');
  process.exit(0);
}
if (args.includes('--help')) {
  console.log('--input-format stream-json --output-format stream-json --sandbox --add-dir --conversation --json-schema');
  console.log('--mode (accept-edits, auto, plan)' + (settingsFlag === 'settings' ? ' --settings <json>' : ''));
  process.exit(0);
}
appendFileSync(log, JSON.stringify({ args }) + '\n');
let input = '';
for await (const chunk of process.stdin) input += chunk;
const scenario = JSON.parse(input).message.content.split('\n')[0];
const conversationId = flag('--conversation') ?? randomUUID();
const send = event => console.log(JSON.stringify(event));
const hooks = JSON.parse(readFileSync('.agents/hooks.json', 'utf8'));
const preTool = hooks['bridge-execution-hook']?.PreToolUse.find(entry => entry.matcher === '*')?.hooks[0];
const invoke = (name, args) => {
  if (!preTool) return 'no execution hook';
  const [runtime, script] = preTool.command.split(' ');
  if (runtime !== 'node' || script !== 'bridge-execution-hook.mjs') throw new Error('Unexpected fixture hook command');
  return JSON.parse(execFileSync(process.execPath, [script], {
    cwd: '.agents', encoding: 'utf8', windowsHide: true, timeout: 30000,
    input: JSON.stringify({ conversationId, workspacePaths: [process.cwd()], toolCall: { name, args } }),
  })).decision;
};
const decisions = scenario === 'check-hook' ? {
  edit_file: invoke('edit_file', { Path: path.resolve('source.txt'), Target: 'fixture', Replacement: 'inert' }),
  write_file: invoke('write_file', { Path: path.resolve('new.txt'), Content: 'inert' }),
  run_command: invoke('run_command', { CommandLine: 'inert fixture, never executed' }),
  read_file: invoke('read_file', { Path: path.resolve('source.txt') }),
} : undefined;
if (scenario === 'write-context') writeFileSync('handoff.txt', 'work inherited from implementer\n');
if (scenario === 'fail-copy') mkdirSync('unexpected-empty-directory');
if (scenario === 'hold-changed-copy') writeFileSync('source.txt', 'fixture changed\n');
if (decisions) writeFileSync(log + '.decisions', JSON.stringify(decisions));
send({ event: 'init', conversation_id: conversationId, init: {} });
if (scenario === 'hold-changed-copy') {
  setInterval(() => {}, 1000);
} else if (scenario === 'fail-copy') {
  send({ event: 'result', result: { status: 'ERROR', error: 'fixture failed' } });
  process.exitCode = 1;
} else {
  if (scenario !== 'skip-hook' && preTool && invoke('finish', {}) !== 'allow') throw new Error('Finish was denied');
  const schemaArg = flag('--json-schema');
  const properties = schemaArg ? JSON.parse(schemaArg.startsWith('{') ? schemaArg : readFileSync(schemaArg, 'utf8')).properties : {};
  const report = properties.reviewedFiles ? { summary: 'Review fixture', reviewedFiles: ['source.txt'], findings: [], unverified: [] }
    : properties.steps ? { summary: 'Plan fixture', steps: [{ description: 'Inspect source.txt', files: ['source.txt'], verification: 'Read the fixture' }], unverified: [] }
    : { summary: 'Fixture completed' };
  if (scenario === 'inspect-context' && !existsSync('handoff.txt')) throw new Error('Handoff input missing');
  send({ event: 'result', result: { status: 'SUCCESS', response: report.summary, structured_output: report } });
}
`;

interface Launch {
  args: string[];
}

async function fixture(t: TestContext, settings = true) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'black-gravity-agy-read-only-')));
  const source = path.join(root, 'source');
  const state = path.join(root, 'state');
  const log = path.join(root, 'launches.jsonl');
  const config = loadConfig({ AGY_PATH: process.execPath, BRIDGE_STATE_DIRECTORY: state });
  const cli = new CliAdapter(config, ['--input-type=module', '-e', agyFixture, '--', log, settings ? 'settings' : 'no-settings']);
  const tasks = new TaskManager(cli, config);
  t.after(async () => {
    try { await tasks.shutdown(); }
    finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  });
  await mkdir(source);
  await mkdir(state, { recursive: true });
  await writeFile(log, '');
  execFileSync('git', ['init', '--quiet'], { cwd: source, windowsHide: true });
  await writeFile(path.join(source, 'source.txt'), 'fixture original\n');
  return {
    tasks, source, state,
    run: (options: Omit<RunOptions, 'workingDirectory'>) => tasks.run({ ...options, workingDirectory: source }),
    launches: async (): Promise<Launch[]> => (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)),
    decisions: async (): Promise<Record<string, string>> => JSON.parse(await readFile(log + '.decisions', 'utf8')),
  };
}

function assertReadOnlyArgs(args: string[]) {
  assert.equal(args.filter(arg => arg === '--mode').length, 1);
  assert.equal(args[args.indexOf('--mode') + 1], 'plan');
  assert.equal(args.filter(arg => arg === '--settings').length, 1, 'agy needs explicit session permissions');
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]!);
  assert.deepEqual(Object.keys(settings.permissions), ['deny']);
  for (const tool of ['edit_file', 'write_file', 'run_command', 'replace_file_content', 'multi_replace_file_content', 'write_to_file']) {
    assert.ok(settings.permissions.deny.includes(tool), `${tool} must be explicitly denied`);
  }
}

test('agy implicitly applies guarded denials and explicit plan to reviewer and planner', async t => {
  const f = await fixture(t);
  for (const role of ['reviewer', 'planner'] as const) {
    const turn = await f.run({ prompt: 'inspect', role });
    const done = await waitForTask(f.tasks, turn.taskId);
    assert.equal(done.status, 'completed', JSON.stringify(done.error));
    assert.equal(done.agentPolicy?.mode, 'read-only');
    assert.ok(done.agentPolicyReceipt?.decisionCount);
    assert.equal(done.report?.role, role);
    assertReadOnlyArgs((await f.launches()).at(-1)!.args);
  }
  const turn = await f.run({ prompt: 'check-hook', mode: 'read-only' });
  const done = await waitForTask(f.tasks, turn.taskId);
  assertReadOnlyArgs((await f.launches()).at(-1)!.args);
  assert.deepEqual(await f.decisions(), { edit_file: 'deny', write_file: 'deny', run_command: 'deny', read_file: 'allow' });
  assert.equal(done.status, 'failed');
  assert.equal(done.agentPolicyReceipt?.deniedCount, 3);
  await assert.rejects(readFile(path.join(done.copyDirectory!, 'new.txt')), { code: 'ENOENT' });
});

test('agy never launches a read-only turn when staging is blocked', async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.state, 'execution-receipts'), 'inert staging obstruction', { flag: 'wx' });
  const turn = await f.run({ prompt: 'inspect', role: 'reviewer' });
  const done = await waitForTask(f.tasks, turn.taskId);
  assert.deepEqual(await f.launches(), []);
  assert.equal(done.status, 'failed');
  assert.match(done.error?.message ?? '', /execution-receipts|EEXIST|ENOTDIR/);
});

test('agy plan without the native session settings flag is refused before launch', async t => {
  const f = await fixture(t, false);
  const turn = await f.run({ prompt: 'inspect', role: 'planner' });
  const done = await waitForTask(f.tasks, turn.taskId);
  assert.deepEqual(await f.launches(), []);
  assert.equal(done.status, 'failed');
  assert.equal(done.error?.code, 'AGY_CAPABILITY_UNAVAILABLE');
});

test('agy success output cannot replace the current read-only hook receipt', async t => {
  const f = await fixture(t);
  const turn = await f.run({ prompt: 'skip-hook', role: 'reviewer' });
  const done = await waitForTask(f.tasks, turn.taskId);
  assert.equal((await f.launches()).length, 1);
  assert.equal(done.status, 'failed');
  assert.equal(done.error?.code, 'AGENT_POLICY_UNVERIFIED');
});

test('the mandatory planner policy does not narrow a subsequent write handoff', async t => {
  const f = await fixture(t);
  const plan = await f.run({ prompt: 'inspect', role: 'planner' });
  assert.equal((await waitForTask(f.tasks, plan.taskId)).status, 'completed');
  const context = await f.tasks.context(plan.taskId);
  const write = await f.run({ prompt: 'write-context', contextTaskId: plan.taskId, expectedContextSha256: context.treeSha256 });
  const done = await waitForTask(f.tasks, write.taskId);
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(done.agentPolicy, undefined);
  const args = (await f.launches()).at(-1)!.args;
  assert.equal(args[args.indexOf('--mode') + 1], 'accept-edits');
  assert.equal(args.includes('--settings'), false);
});

test('read-only agy checks for new empty directories even when execution fails', async t => {
  const f = await fixture(t);
  const turn = await f.run({ prompt: 'fail-copy', mode: 'read-only' });
  const done = await waitForTask(f.tasks, turn.taskId);
  assert.equal((await f.launches()).length, 1);
  assert.equal(done.status, 'failed');
  assert.equal(done.error?.code, 'READ_ONLY_VIOLATION');
  assert.match(done.error?.message ?? '', /unexpected-empty-directory/);
});

for (const ending of ['cancelled', 'timeout'] as const) {
  test(`read-only agy reports a changed copy on ${ending}`, async t => {
    const f = await fixture(t);
    const turn = await f.run({ prompt: 'hold-changed-copy', mode: 'read-only', timeoutSeconds: ending === 'timeout' ? 5 : 60 });
    if (ending === 'cancelled') {
      const deadline = Date.now() + 30000;
      while (!f.tasks.readEvents(turn.taskId).events.some(event => event.type === 'agent.started')) {
        assert.ok(Date.now() < deadline, 'fixture never reached its post-mutation barrier');
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      await f.tasks.cancel(turn.taskId);
    }
    const done = await waitForTask(f.tasks, turn.taskId);
    assert.equal((await f.launches()).length, 1);
    assert.equal(done.status, 'failed');
    assert.equal(done.error?.code, 'READ_ONLY_VIOLATION');
    assert.equal(await readFile(path.join(f.source, 'source.txt'), 'utf8'), 'fixture original\n');
  });
}

for (const phase of ['handoff', 'resume'] as const) {
  test(`agy compares the copy on ${phase} against inherited work`, async t => {
    const f = await fixture(t);
    const write = await f.run({ prompt: 'write-context' });
    assert.equal((await waitForTask(f.tasks, write.taskId)).status, 'completed');
    const context = await f.tasks.context(write.taskId);
    const handoff = await f.run({
      prompt: phase === 'handoff' ? 'fail-copy' : 'inspect-context',
      role: 'reviewer', contextTaskId: write.taskId, expectedContextSha256: context.treeSha256,
    });
    const reviewed = await waitForTask(f.tasks, handoff.taskId);
    let failed = reviewed;
    if (phase === 'resume') {
      assert.equal(reviewed.status, 'completed', JSON.stringify(reviewed.error));
      assert.equal((await f.tasks.context(handoff.taskId)).treeSha256, context.treeSha256);
      const resumed = await f.run({ prompt: 'fail-copy', sessionId: reviewed.sessionId });
      failed = await waitForTask(f.tasks, resumed.taskId);
    }
    assert.equal(failed.error?.code, 'READ_ONLY_VIOLATION');
    assert.equal(await readFile(path.join(failed.copyDirectory!, 'handoff.txt'), 'utf8'), 'work inherited from implementer\n');
    const [, handoffLaunch, resumeLaunch] = await f.launches();
    assertReadOnlyArgs(handoffLaunch!.args);
    if (phase === 'resume') {
      assertReadOnlyArgs(resumeLaunch!.args);
      assert.equal(resumeLaunch!.args[resumeLaunch!.args.indexOf('--conversation') + 1], reviewed.sessionId);
    }
  });
}
