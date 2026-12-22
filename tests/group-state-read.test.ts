import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { loadConfig } from '../src/config.js';
import { groupDefinitionSha256, type GroupDefinition, type GroupRecord } from '../src/group-contract.js';
import { GroupManager } from '../src/group-manager.js';
import { GroupStore } from '../src/group-store.js';
import type { TaskManager } from '../src/task-manager.js';
import { runWaitCommand } from '../src/wait-command.js';

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-group-read-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const config = loadConfig({ BRIDGE_STATE_DIRECTORY: path.join(root, 'state') });
  const store = new GroupStore(config.stateDirectory);
  const manager = new GroupManager({ list: () => [] } as unknown as TaskManager, config);
  const groupId = randomUUID(), now = new Date().toISOString();
  const definition: GroupDefinition = { workingDirectory: root, title: 'Read fixture', jobs: [
    { key: 'job', owner: 'implementer', dependsOn: [], task: { prompt: 'Observe' } },
  ] };
  const record: GroupRecord = { version: 1, groupId, definition, definitionSha256: groupDefinitionSha256(definition),
    profiles: { job: '0'.repeat(64) }, nodes: { job: { state: 'pending' } }, state: 'paused', createdAt: now, updatedAt: now };
  store.write(record);
  return { manager, store, record, file: path.join(fs.realpathSync.native(config.stateDirectory), 'group-' + groupId + '.json') };
}

// Only replace the target lookup; ancestry and all other filesystem calls stay native.
function observe<T extends fs.Stats | fs.BigIntStats = fs.Stats>(t: TestContext, file: string, fn: (stat: T, count: number) => T) {
  const original = fs.lstatSync;
  let count = 0;
  const hook = t.mock.method(fs, 'lstatSync', ((...args: Parameters<typeof fs.lstatSync>) => {
    if (args[0] !== file) return original(...args);
    count++;
    return fn(original(...args) as T, count);
  }) as typeof fs.lstatSync);
  syncBuiltinESMExports();
  t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });
  return () => count;
}

const storeUrl = new URL('../src/group-store.js', import.meta.url).href;
const writer = `
  import fs from 'node:fs';
  const [url, dir] = process.argv.slice(1), { GroupStore } = await import(url);
  const next = JSON.parse(fs.readFileSync(0, 'utf8')), store = new GroupStore(dir);
  const release = store.state.acquire('group-' + next.groupId);
  try { store.write(next); } finally { release(); }
`;

function publishReplacement(file: string, next: GroupRecord) {
  execFileSync(process.execPath, ['--input-type=module', '-e', writer, storeUrl, path.dirname(file)],
    { input: JSON.stringify(next), timeout: 15_000, windowsHide: true });
}

for (const operation of ['status', 'list', 'wait', 'peerReceipts'] as const) {
  test(operation + ' reads the replacement published by another process during lookup', async t => {
    const { manager, record, file } = fixture(t);
    const messageId = randomUUID(), stamp = '2030-02-01T00:00:00.000Z';
    const next: GroupRecord = { ...record, updatedAt: stamp, peerDeliveries: [{
      messageId, transportId: randomUUID(), sourceTaskId: randomUUID(), sourceNode: 'job', toNode: 'job',
      text: 'fixture', sha256: createHash('sha256').update('fixture').digest('hex'), state: 'pending',
    }] };
    const observations = observe(t, file, (stat, count) => {
      if (count !== 1) return stat;
      publishReplacement(file, next);
      // Model the syscall returning metadata from the old inode after the writer's actual rename.
      return Object.assign(stat, { nlink: 0 });
    });
    if (operation === 'peerReceipts') assert.equal(manager.peerReceipts(record.groupId).receipts[0]?.messageId, messageId);
    else {
      const result = operation === 'status' ? manager.status(record.groupId) : operation === 'list' ? manager.list()[0] :
        (await manager.wait(record.groupId, [], 1)).group;
      assert.equal(result?.updatedAt, stamp);
    }
    assert.ok(observations() >= 2);
  });
}

test('repeated detached observations refuse as contention without accepting the record', t => {
  const { store, record, file } = fixture(t);
  // A fifth lookup is a test failure, not an infinite loop if a regression removes the bound.
  const observations = observe(t, file, (stat, count) => { assert.ok(count <= 4); return Object.assign(stat, { nlink: 0 }); });
  assert.throws(() => store.read(record.groupId), { code: 'STATE_BUSY' });
  assert.ok(observations() > 1);
});

for (const retry of [false, true]) for (const reason of ['symlink', 'not-file', 'nlink', 'size'] as const) {
  test((retry ? 'a retry' : 'an initial lookup') + ' refuses an unsafe file: ' + reason, t => {
    const { store, record, file } = fixture(t);
    const observations = observe(t, file, (stat, count) => {
      if (retry && count === 1) return Object.assign(stat, { nlink: 0 });
      const unsafe = { symlink: { isFile: () => false, isSymbolicLink: () => true }, 'not-file': { isFile: () => false },
        nlink: { nlink: 2 }, size: { size: 5 * 1024 * 1024 + 1 } };
      return Object.assign(stat, unsafe[reason]);
    });
    assert.throws(() => store.read(record.groupId), { code: 'INVALID_STATE', cause: { errorClass: 'Error', check: 'unsafe-file', reason } });
    assert.equal(observations(), retry ? 2 : 1);
  });
}

test('a replacement still undergoes group identity validation', t => {
  const { store, record, file } = fixture(t);
  observe(t, file, (stat, count) => {
    if (count !== 1) return stat;
    fs.writeFileSync(file, JSON.stringify({ ...record, groupId: randomUUID() }));
    return Object.assign(stat, { nlink: 0 });
  });
  assert.throws(() => store.read(record.groupId), { code: 'INVALID_STATE', cause: { errorClass: 'Error', check: 'identity' } });
});

async function waitForGroup(file: string, groupId: string, args: string[] = []) {
  const lines: string[] = [];
  const exitCode = await runWaitCommand(['--state-directory', path.dirname(file), '--group', groupId, ...args],
    {}, line => lines.push(line), { pollIntervalMs: 1 });
  assert.equal(lines.length, 1);
  const { outcome, reason, groupState } = JSON.parse(lines[0]!);
  return { exitCode, outcome, reason, groupState };
}

test('wait --group polls again for the replacement published during lookup', async t => {
  const { record, file } = fixture(t);
  const next: GroupRecord = { ...record, state: 'cancelled', nodes: { job: { state: 'cancelled' } } };
  const observations = observe<fs.BigIntStats>(t, file, (stat, count) => {
    if (count !== 1) return stat;
    publishReplacement(file, next);
    return Object.assign(stat, { nlink: 0n });
  });
  assert.deepEqual(await waitForGroup(file, record.groupId),
    { exitCode: 12, outcome: 'group-ended', reason: 'GROUP_CANCELLED', groupState: 'cancelled' });
  assert.equal(observations(), 2);
});

test('wait --group reaches its deadline on repeated detached observations', async t => {
  const { record, file } = fixture(t);
  let now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now);
  t.after(() => clock.mock.restore());
  const observations = observe<fs.BigIntStats>(t, file, (stat, count) => {
    assert.ok(count <= 2);
    return Object.assign(stat, { nlink: 0n });
  });
  const pending = waitForGroup(file, record.groupId, ['--timeout', '1']);
  const initialLookups = observations();
  // Advance the clock while the first retry is waiting on the real poll timer.
  now += 1000;
  assert.deepEqual(await pending,
    { exitCode: 8, outcome: 'wait-deadline', reason: 'WAIT_DEADLINE', groupState: null });
  assert.equal(initialLookups, 1);
  assert.equal(observations(), 2);
});

const symlink = { isSymbolicLink: () => true };
const oversized = 5 * 1024 * 1024 + 1;

for (const { reason, attributes, links } of [
  { reason: 'symlink', attributes: symlink, links: [1n, 0n] },
  { reason: 'not-file', attributes: { isFile: () => false }, links: [1n, 0n] },
  { reason: 'multiple links', attributes: {}, links: [2n] },
  { reason: 'oversized', attributes: { size: BigInt(oversized) }, links: [1n, 0n] },
]) for (const nlink of links) {
  test(`wait --group refuses an unsafe file: ${reason} with nlink ${nlink}`, async t => {
    const { record, file } = fixture(t);
    const observations = observe<fs.BigIntStats>(t, file, (stat, count) =>
      count === 1 ? Object.assign(stat, attributes, { nlink }) : stat);
    assert.deepEqual(await waitForGroup(file, record.groupId),
      { exitCode: 1, outcome: 'error', reason: 'INVALID_STATE', groupState: null });
    assert.equal(observations(), 1);
  });
}

for (const { name, attributes, reason } of [
  { name: 'symlink', attributes: symlink, reason: 'symlink' },
  { name: 'oversized', attributes: { size: oversized }, reason: 'nlink' },
]) {
  test('GroupStore refuses a detached unsafe file without retrying: ' + name, t => {
    const { store, record, file } = fixture(t);
    const observations = observe(t, file, stat => Object.assign(stat, attributes, { nlink: 0 }));
    assert.throws(() => store.read(record.groupId), { code: 'INVALID_STATE', cause: { errorClass: 'Error', check: 'unsafe-file', reason } });
    assert.equal(observations(), 1);
  });
}

test('GroupStore reports a missing group when a detached observation is followed by removal', t => {
  const { store, record, file } = fixture(t);
  const observations = observe(t, file, stat => {
    fs.unlinkSync(file);
    return Object.assign(stat, { nlink: 0 });
  });
  assert.throws(() => store.read(record.groupId), { code: 'GROUP_NOT_FOUND' });
  assert.equal(observations(), 2);
});
