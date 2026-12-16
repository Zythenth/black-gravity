import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { link, lstat, mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { ControlledCliAdapter } from './controlled-cli-adapter.js';
import { loadConfig } from '../src/config.js';
import type { GroupDefinition, PeerDelivery } from '../src/group-contract.js';
import * as groupManager from '../src/group-manager.js';
import { GroupStore } from '../src/group-store.js';
import { discardProjectCopy, setPrepareWaitHookForTesting, type ProjectCopy } from '../src/isolation.js';
import { logTaskEvent } from '../src/logger.js';
import { StateStore } from '../src/state-store.js';
import { TaskManager } from '../src/task-manager.js';
import { BridgeError, type RunOptions } from '../src/types.js';

class HeldAdapter extends ControlledCliAdapter {
  calls: Array<{ key: string; options: RunOptions; finish: (response?: string) => void; emitPeer: (message: PeerInput) => void }> = [];

  override spawnTask(options: RunOptions, _model: string | undefined, cwd: string): ChildProcessWithoutNullStreams {
    const child = new EventEmitter() as ChildProcessWithoutNullStreams, stdout = new PassThrough(), sessionId = options.sessionId ?? randomUUID();
    const finish = (response = 'Public result reference.') => {
      if (child.exitCode !== null) return;
      if (options.agentPolicy) {
        const hook = spawnSync(process.execPath, ['bridge-execution-hook.mjs'], { cwd: path.join(cwd, '.agents'), windowsHide: true, encoding: 'utf8',
          input: JSON.stringify({ toolCall: { name: 'finish', args: {} }, workspacePaths: [cwd], conversationId: sessionId }) });
        assert.equal(hook.status, 0, hook.stderr); assert.equal(JSON.parse(hook.stdout).decision, 'allow');
      }
      stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response,
        usage: { input_tokens: 8, output_tokens: 2, total_tokens: 10 } } }) + '\n');
      stdout.end(); Object.assign(child, { exitCode: 0 }); child.emit('close', 0);
    };
    Object.assign(child, { stdin: new PassThrough(), stdout, stderr: new PassThrough(), exitCode: null, killed: false,
      kill: () => { Object.assign(child, { killed: true }); finish(); return true; } });
    this.calls.push({ key: options.group?.nodeKey ?? 'standalone', options: structuredClone(options), finish,
      emitPeer: message => stdout.write(JSON.stringify({ event: 'step_update', step_update: {
        step_type: 'agent_response', text_delta: envelope(message), step_index: 1,
      } }) + '\n') });
    setImmediate(() => stdout.write(JSON.stringify({ event: 'init', conversation_id: sessionId }) + '\n'));
    return child;
  }
}

type PeerInput = { messageId: string; toNode: string; text: string };
const envelope = (input: PeerInput) => '<black-gravity-peer-message>' + JSON.stringify(input) + '</black-gravity-peer-message>';
const peerInput = (): PeerInput => ({ messageId: randomUUID(), toNode: 'b', text: 'Peer body for delivery tests.' });

type Fixture = { source: string; stateDirectory: string; tasks: TaskManager; adapter: HeldAdapter; store: GroupStore };
async function fixture(body: (value: Fixture) => Promise<void>) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'black-gravity-peer-delivery-')), source = path.join(root, 'source');
  await mkdir(source); execFileSync('git', ['init', '--quiet'], { cwd: source }); await writeFile(path.join(source, 'source.txt'), 'fixture\n');
  const config = loadConfig({ BRIDGE_STATE_DIRECTORY: path.join(root, 'state'), BRIDGE_TEST_EXECUTOR: 'agy', MAX_CONCURRENT_TASKS: '2' });
  const adapter = new HeldAdapter(config), tasks = new TaskManager(adapter, config);
  try { await body({ source: await realpath(source), stateDirectory: config.stateDirectory, tasks, adapter, store: new GroupStore(config.stateDirectory) }); }
  finally {
    await tasks.shutdown();
    for (const project of new Map(new StateStore(config.stateDirectory).load().flatMap(item => item.project ? [[item.project.copyDirectory, item.project] as const] : [])).values()) {
      await discardProjectCopy(project);
    }
    assert.equal(path.relative(path.resolve(os.tmpdir()), path.dirname(path.resolve(root))), '');
    assert.ok(path.basename(root).startsWith('black-gravity-peer-delivery-'));
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function until(predicate: () => boolean, description: string) {
  const deadline = Date.now() + 60_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw Error(`Fixture timed out waiting for ${description}`);
    await delay(20);
  }
}

function peerDefinition(source: string, routes: Array<{ from: string; to: string }> = [{ from: 'a', to: 'b' }]): GroupDefinition {
  return { workingDirectory: source, title: 'Peer delivery fixture', peerRoutes: routes, jobs: [
    { key: 'a', owner: 'implementer', dependsOn: [], task: { prompt: 'Read A', mode: 'read-only' } },
    { key: 'b', owner: 'implementer', dependsOn: [], task: { prompt: 'Read B', mode: 'read-only' } },
  ] };
}

async function startGroup({ tasks }: Fixture, definition: GroupDefinition) {
  const group = await tasks.groups.create(randomUUID(), definition);
  tasks.groups.start(group.groupId, group.definitionSha256);
  return group;
}

async function startWithCompletedTarget(f: Fixture, withDependent = false) {
  const definition = peerDefinition(f.source);
  definition.jobs.reverse();
  if (withDependent) definition.jobs.push({ key: 'join', owner: 'implementer', dependsOn: ['a', 'b'], task: { prompt: 'Read joined result', mode: 'read-only' } });
  const group = await startGroup(f, definition);
  await until(() => f.adapter.calls.length === 1, 'target launch');
  assert.equal(f.adapter.calls[0]!.key, 'b');
  f.adapter.calls[0]!.finish();
  await until(() => f.adapter.calls.length === 2, 'source launch after target completion');
  assert.equal(f.adapter.calls[1]!.key, 'a');
  const targetId = f.store.read(group.groupId).nodes.b!.taskId!;
  assert.equal(f.tasks.status(targetId).status, 'completed');
  return { ...group, targetId, sender: f.adapter.calls[1]! };
}

function firstReceipt(tasks: TaskManager, groupId: string) {
  return tasks.groups.peerReceipts(groupId).receipts[0];
}

async function finishContinuation({ tasks, adapter }: Fixture, groupId: string, message: PeerInput) {
  const continuations = () => adapter.calls.filter(call => call.options.peerOrigin?.messageId === message.messageId);
  await until(() => firstReceipt(tasks, groupId)?.state === 'failed' ||
    (firstReceipt(tasks, groupId)?.state === 'sent' && continuations().length > 0), 'a sent peer receipt and continuation');
  const page = tasks.groups.peerReceipts(groupId);
  assert.equal(page.receipts.length, 1);
  assert.equal(page.receipts[0]!.state, 'sent', JSON.stringify(page.receipts[0]!.error));
  assert.equal(page.receipts[0]!.error, undefined);
  assert.equal(continuations().length, 1);
  assert.equal(continuations()[0]!.options.prompt, message.text);
  continuations()[0]!.finish();
}

function holdPreparation() {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let held: { project: ProjectCopy; taskId?: string } | undefined;
  setPrepareWaitHookForTesting((_point, info) => { held = info; return gate; });
  return {
    async ready() {
      await until(() => !!held, 'the isolated copy to reach onCreated');
      const { project, taskId } = held!;
      assert.ok(taskId);
      await assert.rejects(lstat(path.join(project.gitDirectory, 'HEAD')), { code: 'ENOENT' });
      return taskId;
    },
    release() { setPrepareWaitHookForTesting(undefined); release(); },
  };
}

function overrideRetryLimit(limitMs: number | undefined) {
  if ('setPeerRetryLimitForTesting' in groupManager && typeof groupManager.setPeerRetryLimitForTesting === 'function') {
    groupManager.setPeerRetryLimitForTesting(limitMs);
  }
}

function beforePeerDispatch(tasks: TaskManager, before: () => void | Promise<void>) {
  const original = tasks.sendMessage;
  tasks.sendMessage = async (...args) => {
    if (args[3]) {
      const wait = before();
      if (wait) await wait;
    }
    return original.apply(tasks, args);
  };
  return () => { tasks.sendMessage = original; };
}

function stderrLines(t: TestContext) {
  const write = t.mock.method(process.stderr, 'write');
  return () => write.mock.calls.map(call => String(call.arguments[0]));
}

test('peer dispatch retries the real target presence check while its copy is being prepared', async () => {
  await fixture(async f => {
    const { tasks, adapter } = f, message = peerInput(), definition = peerDefinition(f.source);
    definition.jobs[1]!.dependsOn = ['a'];
    const { groupId } = await startGroup(f, definition);
    await until(() => adapter.calls.length === 1, 'source launch');
    const preparation = holdPreparation(), original = tasks.sendMessage;
    const refusals: string[] = [];
    let firstDispatch = true;
    tasks.sendMessage = async (...args) => {
      if (firstDispatch && args[3]) {
        firstDispatch = false;
        await preparation.ready();
      }
      try { return await original.apply(tasks, args); }
      catch (error) {
        if (args[3] && error instanceof BridgeError) refusals.push(error.code);
        throw error;
      }
    };
    try {
      adapter.calls[0]!.finish(envelope(message));
      const targetId = await preparation.ready();
      await until(() => refusals.length >= 2 || firstReceipt(tasks, groupId)?.state === 'failed', 'two real preparation refusals');
      assert.equal(tasks.status(targetId).status, 'starting');
      const receipts = tasks.groups.peerReceipts(groupId).receipts;
      assert.doesNotMatch(JSON.stringify(receipts), /COPY_MISSING|Discard the task/);
      assert.ok(refusals.length >= 2);
      assert.deepEqual([...new Set(refusals)], ['COPY_PREPARING']);
      assert.equal(receipts[0]!.state, 'pending');
      assert.equal(tasks.groups.status(groupId).state, 'running');
    } finally { preparation.release(); tasks.sendMessage = original; }
    await until(() => adapter.calls.length === 2 && firstReceipt(tasks, groupId)?.state === 'queued', 'the target turn with queued peer input');
    adapter.calls[1]!.finish();
    await finishContinuation(f, groupId, message);
    await until(() => tasks.groups.status(groupId).state === 'completed', 'group completion');
    assert.doesNotMatch(JSON.stringify(tasks.groups.peerReceipts(groupId)), /COPY_MISSING|Discard the task/);
  });
});

test('direct sendMessage reports COPY_PREPARING for its own task with a missing baseline HEAD', async () => {
  await fixture(async ({ source, tasks, adapter }) => {
    const preparation = holdPreparation();
    let taskId: string | undefined;
    try {
      const task = await tasks.run({ workingDirectory: source, prompt: 'Read source', mode: 'read-only' });
      taskId = await preparation.ready();
      assert.equal(taskId, task.taskId);
      assert.equal(tasks.status(taskId).status, 'starting');
      await assert.rejects(tasks.sendMessage(taskId, randomUUID(), 'Direct input'), error => {
        assert.ok(error instanceof BridgeError);
        assert.equal(error.code, 'COPY_PREPARING', error.message);
        assert.doesNotMatch(error.message, /Discard the task/);
        return true;
      });
    } finally { preparation.release(); }
    assert.ok(taskId);
    const preparedId = taskId;
    await until(() => adapter.calls.length === 1, 'prepared task launch');
    adapter.calls[0]!.finish();
    await until(() => tasks.status(preparedId).status === 'completed', 'prepared task completion');
  });
});

test('startTests checks a queued resume but does not mistake another task’s preparation for its own', async () => {
  await fixture(async ({ source, tasks, adapter }) => {
    const original = await tasks.run({ workingDirectory: source, prompt: 'Inspect the project', mode: 'write' });
    await until(() => adapter.calls.length === 1, 'original task launch');
    adapter.calls[0]!.finish();
    await until(() => tasks.status(original.taskId).status === 'completed', 'original task completion');
    const { sha256 } = await tasks.preview(original.taskId, false);
    const preparation = holdPreparation();
    try {
      const other = await tasks.run({ workingDirectory: source, prompt: 'Read the project', mode: 'read-only' });
      assert.equal(await preparation.ready(), other.taskId);
      const resumed = await tasks.resume({ workingDirectory: source, prompt: 'Continue the original task' }, original.taskId);
      try {
        assert.equal(resumed.status, 'queued');
        assert.ok(resumed.sessionId);
        await assert.rejects(tasks.startTests(resumed.taskId, sha256, { executable: 'node', args: ['--version'] }), { code: 'COPY_MISSING' });
      } finally { await tasks.cancel(resumed.taskId); }
    } finally { preparation.release(); }
  });
});

test('sendMessage still accepts input for the previous fenced task while the next copy is being prepared', async () => {
  await fixture(async f => {
    const { tasks, adapter, store } = f, definition = peerDefinition(f.source);
    definition.jobs[1]!.dependsOn = ['a'];
    const { groupId } = await startGroup(f, definition);
    await until(() => adapter.calls.length === 1, 'previous task launch');
    const previousId = store.read(groupId).nodes.a!.taskId!;
    const preparation = holdPreparation();
    try {
      adapter.calls[0]!.finish();
      assert.notEqual(await preparation.ready(), previousId);
      assert.equal(tasks.status(previousId).status, 'completed');
      const messageId = randomUUID();
      const accepted = <T>(operation: string, result: Promise<T>) => result.catch((error: unknown) => {
        const code = error instanceof BridgeError ? error.code : 'non-BridgeError';
        const frame = error instanceof Error ? error.stack?.split('\n').find(line => /^\s+at .*[/\\]src[/\\].*:\d+:\d+\)?$/.test(line)) : undefined;
        assert.fail(`Expected ${operation} to accept the previous task; observed ${code}; first in-repo frame: ${frame?.trim() ?? '(none)'}`);
      });
      const preview = await accepted('preview', tasks.preview(previousId, false));
      assert.match(preview.sha256, /^[a-f0-9]{64}$/);
      const { receipt } = await accepted('sendMessage', tasks.sendMessage(previousId, messageId, 'x'));
      assert.equal(receipt.messageId, messageId);
      assert.ok(receipt.state === 'queued' || receipt.state === 'sent', `Expected acceptance; observed ${receipt.error?.code ?? receipt.state}; first in-repo frame: (none)`);
    } finally { preparation.release(); }
  });
});

for (const code of ['TASK_NOT_READY', 'STATE_BUSY']) {
  test(`${code} retries several refusals and delivers once without pausing`, async () => {
    await fixture(async f => {
      const { tasks } = f, message = peerInput();
      const { groupId, sender } = await startWithCompletedTarget(f);
      if (code === 'STATE_BUSY') overrideRetryLimit(1);
      let refused = 0;
      const restore = beforePeerDispatch(tasks, () => {
        assert.equal(tasks.groups.status(groupId).state, 'running');
        if (refused < 3) {
          assert.equal(firstReceipt(tasks, groupId)?.state, 'pending');
          refused++;
          throw new BridgeError(code, 'Injected refusal');
        }
      });
      try {
        sender.finish(envelope(message));
        await finishContinuation(f, groupId, message);
        await until(() => tasks.groups.status(groupId).state === 'completed', 'group completion without a resume');
        assert.equal(refused, 3);
      } finally { restore(); overrideRetryLimit(undefined); }
    });
  });
}

test('a persistent transient refusal exhausts its retry window and pauses with its original code', async () => {
  await fixture(async f => {
    const { tasks } = f, { groupId, sender } = await startWithCompletedTarget(f);
    overrideRetryLimit(300);
    const attempts: number[] = [];
    const restore = beforePeerDispatch(tasks, () => {
      attempts.push(performance.now());
      throw new BridgeError('PROCESS_CLEANUP_UNVERIFIED', 'Injected cleanup refusal');
    });
    try {
      sender.finish(envelope(peerInput()));
      await until(() => firstReceipt(tasks, groupId)?.state === 'failed', 'a failed receipt');
      const status = tasks.groups.status(groupId);
      assert.equal(status.state, 'paused');
      assert.equal(status.resumeRequired, true);
      assert.equal(status.error?.code, 'PEER_DELIVERY_FAILED');
      assert.deepEqual(status.error?.cause, { errorClass: 'BridgeError', code: 'PROCESS_CLEANUP_UNVERIFIED' });
      assert.deepEqual(firstReceipt(tasks, groupId)?.error, {
        code: 'PROCESS_CLEANUP_UNVERIFIED', message: 'Peer input was not accepted', cause: { category: 'transient-exhausted' },
      });
      assert.ok(attempts.length >= 2 && performance.now() - attempts[0]! >= 300, JSON.stringify(attempts));
    } finally { restore(); overrideRetryLimit(undefined); }
  });
});

test('STATE_BUSY from send and group locking preserves the retry window until resume', async t => {
  await fixture(async f => {
    const { tasks, store } = f, { groupId, definitionSha256, sender } = await startWithCompletedTarget(f);
    const retryLimitMs = 300, refusals: number[] = [];
    overrideRetryLimit(retryLimitMs);
    let interleaveStateBusy = true, blockGroupWrite = false, groupWriteBlocked = false;
    const acquire = StateStore.prototype.acquire;
    t.mock.method(StateStore.prototype, 'acquire', function(this: StateStore, ...args: Parameters<StateStore['acquire']>) {
      if (blockGroupWrite && args[0] === 'group-' + groupId) {
        blockGroupWrite = false;
        groupWriteBlocked = true;
        throw new BridgeError('STATE_BUSY', 'Injected group write contention');
      }
      return acquire.apply(this, args);
    });
    const restore = beforePeerDispatch(tasks, async () => {
      if (interleaveStateBusy && refusals.length === 1) {
        interleaveStateBusy = false;
        await delay(retryLimitMs);
        throw new BridgeError('STATE_BUSY', 'Injected state contention');
      }
      if (refusals.length === 1 && !groupWriteBlocked) blockGroupWrite = true;
      refusals.push(performance.now());
      throw new BridgeError('TASK_NOT_READY', 'Injected readiness refusal');
    });
    const exhausted = async () => {
      await until(() => firstReceipt(tasks, groupId)?.state === 'failed', 'an exhausted peer delivery');
      const status = tasks.groups.status(groupId);
      assert.equal(status.state, 'paused');
      assert.equal(status.error?.code, 'PEER_DELIVERY_FAILED');
      assert.deepEqual(firstReceipt(tasks, groupId)?.error, {
        code: 'TASK_NOT_READY', message: 'Peer input was not accepted', cause: { category: 'transient-exhausted' },
      });
      assert.ok(refusals.length >= 2 && performance.now() - refusals[0]! >= retryLimitMs, JSON.stringify(refusals));
      return store.read(groupId).peerDeliveries![0]!.transportId;
    };
    try {
      sender.finish(envelope(peerInput()));
      const transportId = await exhausted();
      assert.equal(groupWriteBlocked, true);
      assert.equal(refusals.length, 3, 'Both attempts to record exhaustion must use the original window');
      refusals.length = 0;
      tasks.groups.start(groupId, definitionSha256);
      assert.equal(await exhausted(), transportId);
    } finally { restore(); overrideRetryLimit(undefined); }
  });
});

test('a cancelled target keeps its cancelled PEER_TARGET_FAILED receipt and pauses the group', async () => {
  await fixture(async f => {
    const { tasks, adapter, store } = f;
    const { groupId } = await startGroup(f, peerDefinition(f.source));
    await until(() => adapter.calls.length === 1 && !!store.read(groupId).nodes.b!.taskId, 'source launch and queued target admission');
    assert.equal(adapter.calls[0]!.key, 'a');
    const targetId = store.read(groupId).nodes.b!.taskId!;
    assert.equal((await tasks.cancel(targetId)).status, 'cancelled');
    adapter.calls[0]!.emitPeer(peerInput());
    await until(() => firstReceipt(tasks, groupId)?.error?.code === 'PEER_TARGET_FAILED', 'a stopped target receipt');
    const receipt = firstReceipt(tasks, groupId)!;
    assert.equal(receipt.state, 'cancelled');
    assert.equal(receipt.error?.message, 'Target stopped before delivery');
    const status = tasks.groups.status(groupId);
    assert.equal(status.state, 'paused');
    assert.equal(status.resumeRequired, true);
    assert.equal(status.error?.code, 'PEER_DELIVERY_FAILED');
    assert.deepEqual(status.error?.cause, { errorClass: 'BridgeError', code: 'PEER_TARGET_FAILED' });
    assert.deepEqual(receipt.error, {
      code: 'PEER_TARGET_FAILED', message: 'Target stopped before delivery', cause: { category: 'definitive' },
    });
    assert.equal(adapter.calls.length, 1);
    adapter.calls[0]!.finish();
  });
});

test('a definitive refusal blocks dependents until the same persisted delivery is resumed', async () => {
  await fixture(async f => {
    const { tasks, adapter, store } = f, message = peerInput();
    const { groupId, definitionSha256, sender } = await startWithCompletedTarget(f, true);
    const restore = beforePeerDispatch(tasks, () => { throw new BridgeError('INBOX_FULL', 'Injected inbox refusal'); });
    try {
      sender.finish(envelope(message));
      await until(() => firstReceipt(tasks, groupId)?.state === 'failed', 'a failed receipt');
      const status = tasks.groups.status(groupId);
      assert.equal(status.state, 'paused');
      assert.equal(status.error?.code, 'PEER_DELIVERY_FAILED');
      assert.deepEqual(status.error?.cause, { errorClass: 'BridgeError', code: 'INBOX_FULL' });
      assert.equal(status.nodes.find(node => node.key === 'join')?.taskId, undefined);
      assert.equal(tasks.list().some(task => task.group?.nodeKey === 'join'), false);
    } finally { restore(); }
    const delivery = store.read(groupId).peerDeliveries![0]!;
    tasks.groups.start(groupId, definitionSha256);
    await finishContinuation(f, groupId, message);
    const resumed = store.read(groupId).peerDeliveries![0]!;
    for (const field of ['transportId', 'messageId', 'targetTaskId', 'text', 'sha256'] as const) assert.equal(resumed[field], delivery[field], field);
    assert.equal(resumed.state, 'sent');
    await until(() => adapter.calls.length === 4, 'dependent launch');
    assert.equal(adapter.calls[3]!.key, 'join'); adapter.calls[3]!.finish();
    await until(() => tasks.groups.status(groupId).state === 'completed', 'group completion after resume');
    assert.equal(tasks.list().filter(task => task.sourceMessage?.messageId === delivery.transportId).length, 1);
  });
});

test('group status lists bounded delivery counts and failure identifiers without bodies or transport IDs', async () => {
  await fixture(async ({ source, tasks, store }) => {
    const { groupId } = await tasks.groups.create(randomUUID(), peerDefinition(source)), record = store.read(groupId);
    assert.equal('deliveries' in tasks.groups.status(groupId), false);
    const text = peerInput().text, sha256 = createHash('sha256').update(text).digest('hex');
    const states: Array<Pick<PeerDelivery, 'state' | 'error'>> = [
      { state: 'cancelled', error: { code: 'GROUP_CANCELLED', message: 'Group stopped before delivery' } },
      { state: 'cancelled', error: { code: 'PEER_TARGET_FAILED', message: 'Peer input was not accepted' } },
      ...Array.from({ length: 21 }, () => ({ state: 'failed' as const, error: { code: 'INBOX_FULL', message: 'Peer input was not accepted' } })),
      { state: 'pending' }, { state: 'queued' }, { state: 'sent' },
    ];
    const sourceTaskId = randomUUID(), targetTaskId = randomUUID();
    record.peerDeliveries = states.map(({ state, error }) => ({
      state, ...(error ? { error } : {}), sourceTaskId, targetTaskId, sourceNode: 'a', toNode: 'b',
      messageId: randomUUID(), transportId: randomUUID(), text, sha256,
      ...(state === 'sent' ? { continuationTaskId: randomUUID() } : {}),
    }));
    store.write(record);
    const status = tasks.groups.status(groupId);
    assert.ok('deliveries' in status);
    assert.deepEqual(status.deliveries, {
      counts: { pending: 1, queued: 1, sent: 1, failed: 21, cancelled: 2 }, truncated: true,
      failed: record.peerDeliveries.slice(1, 21).map(item => ({ messageId: item.messageId, fromNode: 'a', toNode: 'b', code: item.error!.code })),
    });
    const json = JSON.stringify(status);
    for (const hidden of ['peerDeliveries', 'transportId', record.peerDeliveries[0]!.transportId, text, sha256]) assert.equal(json.includes(hidden), false, hidden);
  });
});

test('a deleted baseline HEAD is definitive and the receipt identifies the missing entry', async () => {
  await fixture(async f => {
    const { tasks, store } = f, { groupId, targetId, sender } = await startWithCompletedTarget(f), message = peerInput();
    const project = store.state.load().find(item => item.record.taskId === targetId)?.project;
    assert.ok(project);
    const head = path.join(project.gitDirectory, 'HEAD'), content = await readFile(head);
    await unlink(head);
    try {
      sender.emitPeer(message);
      await until(() => firstReceipt(tasks, groupId)?.state === 'failed', 'a missing baseline receipt');
      assert.deepEqual(firstReceipt(tasks, groupId)?.error, {
        code: 'COPY_MISSING', message: 'Peer input was not accepted', cause: { category: 'definitive', missingEntry: 'baseline-head' },
      });
      assert.equal(tasks.groups.status(groupId).error?.code, 'PEER_DELIVERY_FAILED');
    } finally { await writeFile(head, content); }
    sender.finish();
  });
});

test('definitive peer failure emits only safe delivery fields on the retained target and in stderr', async t => {
  await fixture(async f => {
    const { tasks, store } = f, message = peerInput();
    const { groupId, targetId, sender } = await startWithCompletedTarget(f);
    const lines = stderrLines(t), restore = beforePeerDispatch(tasks, () => { throw new BridgeError('INBOX_FULL', message.text); });
    try {
      sender.finish(envelope(message));
      await until(() => firstReceipt(tasks, groupId)?.state === 'failed', 'a failed peer receipt');
      const events = tasks.readEvents(targetId).events.filter(event => event.type.startsWith('peer.delivery-'));
      const expected = { groupId, messageId: message.messageId, fromNode: 'a', toNode: 'b', code: 'INBOX_FULL', category: 'definitive' };
      assert.deepEqual(events.map(({ type, data }) => ({ type, data })), [{ type: 'peer.delivery-failed', data: expected }]);
      const [log, ...extra] = lines().filter(line => line.includes('"type":"peer.delivery-failed"'));
      assert.ok(log); assert.equal(extra.length, 0);
      const { timestamp, ...entry } = JSON.parse(log);
      assert.equal(typeof timestamp, 'string');
      assert.deepEqual(entry, { taskId: targetId, type: 'peer.delivery-failed', ...expected });
      assert.equal(log.includes(message.text), false);
      const transportId = store.read(groupId).peerDeliveries![0]!.transportId;
      logTaskEvent(targetId, 'peer.delivery-failed', { ...expected, fromNode: f.source, missingEntry: f.source, text: message.text, transportId });
      const unsafe = lines().at(-1)!;
      for (const value of [f.source, 'fromNode', 'missingEntry', message.text, 'transportId', transportId]) assert.equal(unsafe.includes(value), false, value);
    } finally { restore(); }
  });
});

test('a contended target snapshot skips failure reporting and leaves the group paused', async t => {
  await fixture(async f => {
    const { tasks, store } = f, { groupId, targetId, sender } = await startWithCompletedTarget(f);
    const lines = stderrLines(t);
    let releaseSnapshot: (() => void) | undefined;
    const restore = beforePeerDispatch(tasks, () => {
      releaseSnapshot = store.state.acquire('task-' + targetId);
      throw new BridgeError('INBOX_FULL', 'Injected inbox refusal');
    });
    try {
      sender.finish(envelope(peerInput()));
      await until(() => firstReceipt(tasks, groupId)?.state === 'failed', 'a failed receipt with the target snapshot locked');
      assert.ok(releaseSnapshot);
      const status = tasks.groups.status(groupId);
      assert.equal(status.state, 'paused');
      assert.equal(status.error?.code, 'PEER_DELIVERY_FAILED');
      const receipt = firstReceipt(tasks, groupId)!;
      assert.equal(receipt.error?.code, 'INBOX_FULL');
      for (const id of [targetId, receipt.sourceTaskId]) {
        assert.equal(tasks.readEvents(id).events.some(event => event.type === 'peer.delivery-failed'), false);
      }
      assert.equal(lines().some(line => line.includes('"type":"peer.delivery-failed"')), false);
    } finally { releaseSnapshot?.(); restore(); }
  });
});

test('failure reporting refreshes retention and falls back to the source if the target was removed', async () => {
  await fixture(async f => {
    const { tasks, store } = f, message = peerInput();
    const { groupId, targetId, sender } = await startWithCompletedTarget(f);
    const restore = beforePeerDispatch(tasks, () => {
      const release = store.state.acquire('task-' + targetId);
      try { store.state.drop(targetId); } finally { release(); }
      throw new BridgeError('TASK_NOT_FOUND', 'Injected removal during dispatch');
    });
    try {
      sender.finish(envelope(message));
      await until(() => firstReceipt(tasks, groupId)?.state === 'failed', 'a failed receipt after target removal');
      assert.throws(() => tasks.status(targetId), { code: 'TASK_NOT_FOUND' });
      assert.equal(tasks.groups.status(groupId).error?.code, 'PEER_DELIVERY_FAILED');
      const receipt = firstReceipt(tasks, groupId)!;
      const events = tasks.readEvents(receipt.sourceTaskId).events.filter(event => event.type === 'peer.delivery-failed');
      assert.deepEqual(events.map(event => event.data), [{
        groupId, messageId: message.messageId, fromNode: 'a', toNode: 'b', code: 'TASK_NOT_FOUND', category: 'definitive',
      }]);
    } finally { restore(); }
  });
});

async function deniedRoute(f: Fixture, workflow = false) {
  const { tasks, adapter, store } = f, message = peerInput(), definition = peerDefinition(f.source, []);
  definition.jobs[1]!.dependsOn = ['a'];
  if (workflow) {
    definition.workflow = { finalNode: 'b' };
    for (const job of definition.jobs) job.task.acceptanceCriteria = [{ id: 'inspection', description: 'Inspection grounded in the selected files' }];
  }
  const { groupId } = await startGroup(f, definition);
  await until(() => adapter.calls.length === 1, 'source launch');
  adapter.calls[0]!.emitPeer(message);
  await until(() => firstReceipt(tasks, groupId)?.state === 'failed', 'a denied peer receipt');
  const receipt = firstReceipt(tasks, groupId)!;
  assert.equal(receipt.error?.code, 'PEER_ROUTE_DENIED');
  assert.equal(tasks.groups.status(groupId).state, 'running');
  assert.equal(store.read(groupId).nodes.b!.taskId, undefined);
  return { groupId, message, receipt };
}

test('preservation: an unselected route keeps its receipt message without pausing or adding a continuation', async () => {
  await fixture(async f => {
    const { tasks, adapter } = f, { groupId, receipt } = await deniedRoute(f);
    assert.equal(receipt.error?.message, 'This directed peer route was not selected');
    adapter.calls[0]!.finish();
    await until(() => adapter.calls.length === 2, 'target launch');
    adapter.calls[1]!.finish();
    await until(() => tasks.groups.status(groupId).state === 'failed', 'group ending failed without a resume');
    assert.equal(adapter.calls.some(call => !!call.options.peerOrigin), false);
  });
});

test('route denials emit a failed event on the source when the target is not admitted', async () => {
  await fixture(async f => {
    const { tasks } = f, { groupId, message, receipt } = await deniedRoute(f);
    assert.deepEqual(receipt.error, {
      code: 'PEER_ROUTE_DENIED', message: 'This directed peer route was not selected', cause: { category: 'route-denied' },
    });
    assert.deepEqual(tasks.readEvents(receipt.sourceTaskId).events.filter(event => event.type.startsWith('peer.delivery-')).map(({ type, data }) => ({ type, data })), [
      { type: 'peer.delivery-failed', data: { groupId, messageId: message.messageId, fromNode: 'a', toNode: 'b', code: 'PEER_ROUTE_DENIED', category: 'route-denied' } },
    ]);
  });
});

test('workflow collection releases the registry before reporting a denied route', async () => {
  await fixture(async f => {
    const { groupId, message, receipt } = await deniedRoute(f, true);
    const events = f.tasks.readEvents(receipt.sourceTaskId).events.filter(event => event.type === 'peer.delivery-failed');
    assert.deepEqual(events.map(event => event.data), [{
      groupId, messageId: message.messageId, fromNode: 'a', toNode: 'b', code: 'PEER_ROUTE_DENIED', category: 'route-denied',
    }]);
    assert.equal(f.tasks.groups.status(groupId).state, 'running');
  });
});

test('ambiguous acceptance adds a pending receipt error and emits only an unverified event', async () => {
  await fixture(async f => {
    const { tasks, store } = f, message = peerInput();
    const { groupId, definitionSha256, targetId, sender } = await startWithCompletedTarget(f);
    const original = tasks.sendMessage;
    tasks.sendMessage = async (...args) => {
      const result = await original.apply(tasks, args);
      if (args[3]) throw Error('Acknowledgment lost after acceptance');
      return result;
    };
    try {
      sender.finish(envelope(message));
      await until(() => tasks.groups.status(groupId).state === 'paused', 'a paused ambiguous acknowledgment');
      assert.equal(tasks.groups.status(groupId).error?.code, 'PEER_DISPATCH_UNVERIFIED');
      const receipt = firstReceipt(tasks, groupId)!;
      assert.equal(receipt.state, 'pending');
      const expected = { groupId, messageId: message.messageId, fromNode: 'a', toNode: 'b', code: 'PEER_DISPATCH_UNVERIFIED', category: 'unverified' };
      assert.deepEqual(tasks.readEvents(targetId).events.filter(event => event.type.startsWith('peer.delivery-')).map(({ type, data }) => ({ type, data })), [
        { type: 'peer.delivery-unverified', data: expected },
      ]);
      assert.deepEqual(receipt.error, {
        code: expected.code, message: 'Delivery acknowledgment is unavailable; inspect the persisted input before resuming', cause: { category: 'unverified' },
      });
    } finally { tasks.sendMessage = original; }
    const transportId = store.read(groupId).peerDeliveries![0]!.transportId;
    tasks.groups.start(groupId, definitionSha256);
    await finishContinuation(f, groupId, message);
    assert.equal(store.read(groupId).peerDeliveries![0]!.transportId, transportId);
    await until(() => tasks.groups.status(groupId).state === 'completed', 'group completion after acknowledgment recovery');
  });
});

test('group read logs distinct sanitized causes for invalid JSON, hard links and profile mismatch', async t => {
  await fixture(async ({ source, stateDirectory, tasks, store }) => {
    const { groupId } = await tasks.groups.create(randomUUID(), peerDefinition(source));
    const file = path.join(stateDirectory, `group-${groupId}.json`), alias = file + '.link';
    const original = await readFile(file), record = store.read(groupId);
    const contentMarker = 'INVALID_GROUP_CONTENT_MARKER', lines = stderrLines(t), prefix = 'Group state rejected: ';
    const rejected = (cause: { errorClass: string; check: string; reason?: string }) => {
      assert.throws(() => store.read(groupId), error => {
        assert.ok(error instanceof BridgeError);
        assert.equal(error.code, 'INVALID_STATE');
        assert.equal(error.message, 'Invalid private group state');
        assert.deepEqual(error.cause, cause);
        return true;
      });
      const log = lines().at(-1)!;
      assert.ok(log.startsWith(prefix)); assert.ok(log.endsWith('\n'));
      assert.deepEqual(JSON.parse(log.slice(prefix.length)), { groupId, ...cause });
      assert.equal(log.includes(file), false);
      assert.equal(log.includes(source), false);
      assert.equal(log.includes(contentMarker), false);
    };
    try {
      await writeFile(file, `{"marker":"${contentMarker}"`);
      rejected({ errorClass: 'SyntaxError', check: 'json' });
      await writeFile(file, original);
      await link(file, alias);
      try { rejected({ errorClass: 'Error', check: 'unsafe-file', reason: 'nlink' }); }
      finally { await unlink(alias); }
      await writeFile(file, JSON.stringify({ ...record, profiles: {} }));
      rejected({ errorClass: 'Error', check: 'profiles' });
      assert.equal(lines().filter(line => line.startsWith(prefix)).length, 3);
    } finally { await writeFile(file, original); }
  });
});

test('a normal peer delivery goes from queued to sent with exactly one continuation', async () => {
  await fixture(async f => {
    const { tasks, adapter } = f, message = peerInput(), definition = peerDefinition(f.source);
    definition.jobs[1]!.dependsOn = ['a'];
    const { groupId } = await startGroup(f, definition);
    await until(() => adapter.calls.length === 1, 'source launch');
    const restore = beforePeerDispatch(tasks, () => until(() => adapter.calls.length === 2, 'prepared target launch'));
    try {
      adapter.calls[0]!.finish(envelope(message));
      await until(() => firstReceipt(tasks, groupId)?.state === 'queued', 'a queued peer receipt while the target runs');
    } finally { restore(); }
    assert.equal(adapter.calls[1]!.key, 'b');
    assert.equal(adapter.calls.some(call => !!call.options.peerOrigin), false);
    adapter.calls[1]!.finish();
    await finishContinuation(f, groupId, message);
    await until(() => tasks.groups.status(groupId).state === 'completed', 'group completion');
  });
});
