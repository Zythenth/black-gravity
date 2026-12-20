import assert from 'node:assert/strict';
import childProcesses from 'node:child_process';
import { link, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { CliAdapter } from '../src/cli-adapter.js';
import { loadConfig } from '../src/config.js';
import { TaskManager } from '../src/task-manager.js';
import { detectBubblewrap, executeLinuxTest } from '../src/linux-executor.js';
import { BwrapMountHistory } from '../src/bwrap-mount-trust.js';
import { directMountEntry, directMountLayout, mockBwrapMounts } from './bwrap-mount-fixture.js';
import { inspectMigrationMarker, MIGRATION_MARKER } from '../src/state-migration.js';

const linux = { skip: process.platform !== 'linux' };

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bwrap-continuity-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = async (name: string) => {
    const target = path.join(root, name);
    await mkdir(target);
    return target;
  };
  const bin = await dir('bin');
  const file = path.join(bin, 'bwrap');
  await writeFile(file, '', { mode: 0o700 });
  const { device } = directMountEntry(file);
  const mount = (id: number, parent: number, origin: string, point: string, type = 'ext4') =>
    `${id} ${parent} ${device} ${origin} ${point} rw - ${type} fixture rw\n`;
  const base = directMountLayout();
  const at = (point: string, origin: string, id: string) => (name: string) =>
    name === point || name.startsWith(point + '/') ? directMountEntry(path.join(origin, path.relative(point, name)), id) :
      directMountEntry(name);
  return { root, dir, bin, file, base, mount, at };
}

test('a later admission or retry cannot discard a previously verified mount origin', linux, async t => {
  const { dir, bin, base, mount, at } = await fixture(t);
  const excluded = await dir('excluded');
  const additional = await dir('learned');
  const history = new BwrapMountHistory();
  let origin = await dir('known-origin');
  let layout = base + mount(2, 1, origin, excluded);
  let probes = 0;
  const options = { env: { PATH: bin }, untrustedDirectories: [excluded], mountHistory: history,
    readMountInfo: () => layout, inspectMountEntry: (name: string) => at(excluded, origin, '2')(name), runner: () => { probes++; return { status: 0, signal: null }; } };
  assert.equal(detectBubblewrap(options).available, true);
  assert.equal(detectBubblewrap({ ...options, untrustedDirectories: [additional] }).available, true);
  assert.equal(probes, 6);
  // The name no longer occurs in the current list. The earlier origin must
  // still be checked; removing a name is not evidence of continuity.
  origin = await dir('changed-origin');
  layout = base + mount(2, 1, origin, excluded);
  assert.equal(detectBubblewrap({ ...options, untrustedDirectories: [additional] }).code, 'LINUX_BWRAP_EXCLUSIONS_UNVERIFIED');
  assert.equal(detectBubblewrap({ ...options, env: { PATH: '' } }).code, 'LINUX_BWRAP_EXCLUSIONS_UNVERIFIED');
  assert.equal(probes, 6);
});

test('an exclusion origin changed during preparation refuses the final launch', linux, async t => {
  const { dir, file, base, mount, at } = await fixture(t);
  const state = await dir('state');
  const exclusion = await dir('excluded');
  const copy = await realpath(await mkdtemp(path.join(os.tmpdir(), 'black-gravity-copy-')));
  t.after(() => rm(copy, { recursive: true, force: true }));
  const spawn = t.mock.method(childProcesses, 'spawn', () => { throw new Error('fixture stopped spawn'); });
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  let stage = 0;
  const before = await dir('before');
  const after = await dir('after');
  const origin = () => stage < 2 ? before : after;
  const options = { timeoutSeconds: 1, stateDirectory: state, bwrapExcludedDirectories: [exclusion],
    mountHistory: new BwrapMountHistory(), detection: { available: true, path: file },
    collectBwrapExclusions: () => { stage++; return [exclusion]; },
    readMountInfo: () => base + mount(2, 1, origin(), exclusion),
    inspectMountEntry: (name: string) => at(exclusion, origin(), '2')(name) };
  await assert.rejects(executeLinuxTest({ executable: '/usr/bin/true', args: [] }, copy, options),
    { code: 'LINUX_BWRAP_EXCLUSIONS_UNVERIFIED' });
  assert.equal(spawn.mock.callCount(), 0);
  assert.equal(stage, 2);
});

test('multiple links never establish Bubblewrap identity', linux, async t => {
  const { root, bin, file, base } = await fixture(t);
  await link(file, path.join(root, 'inert-second-link'));
  let probes = 0;
  const options = { env: { PATH: bin }, untrustedDirectories: [], readMountInfo: () => base,
    runner: () => { probes++; return { status: 0, signal: null }; } };
  assert.equal(detectBubblewrap(options).code, 'LINUX_BWRAP_IDENTITY_UNVERIFIED');
  assert.equal(probes, 0);
});

test('conflicting mount stacks and unproved filesystem layers refuse before probing', linux, async t => {
  const { base, bin, mount } = await fixture(t);
  let mountId = '3';
  let layout = base + mount(2, 1, '/lower', bin) + mount(3, 2, '/different', bin);
  let probes = 0;
  const options = { env: { PATH: bin }, untrustedDirectories: [], readMountInfo: () => layout,
    inspectMountEntry: (name: string) => directMountEntry(name, name === bin || name.startsWith(bin + '/') ? mountId : '1'),
    runner: () => { probes++; return { status: 0, signal: null }; } };
  assert.equal(detectBubblewrap(options).code, 'LINUX_BWRAP_IDENTITY_UNVERIFIED');
  mountId = '2';
  layout = base + mount(2, 1, '/opaque', bin, 'overlay');
  assert.equal(detectBubblewrap(options).code, 'LINUX_BWRAP_IDENTITY_UNVERIFIED');
  assert.equal(probes, 0);
});

test('a basic namespace result does not relabel an isolated UID refusal as a network failure', () => {
  const options = { platform: 'linux' as const, bwrapPath: '/usr/bin/bwrap',
    runner: (_file: string, args: readonly string[]) => args[0] === '--version' || args.includes('--share-net')
      ? { status: 0, signal: null } : { status: 1, signal: null, stderr: 'bwrap: setting up uid map: Permission denied Bearer example-secret' } };
  const result = detectBubblewrap(options);
  assert.equal(result.code, 'LINUX_ISOLATED_USER_NAMESPACE_BLOCKED');
  assert.doesNotMatch(result.reason ?? '', /example-secret/);
  assert.equal(detectBubblewrap({ ...options, requireNetworkIsolation: false }).available, true);
});

test('invalid migration skip elements and counts never verify an origin', linux, async t => {
  const { root } = await fixture(t);
  const marker = path.join(root, MIGRATION_MARKER);
  assert.equal(inspectMigrationMarker(root).kind, 'absent');
  const valid = { version: 1, source: path.join(root, 'origin'), completedAt: '2026-12-18T00:00:00.000Z',
    files: 0, bytes: 0, sha256: '0'.repeat(64), skipped: [{ path: 'one/lock', reason: 'lock' }], skippedTotal: 1 };
  for (const malformed of [{ skipped: [null] }, { skipped: [{ path: '../elsewhere', reason: 'lock' }] },
    { skipped: [{ path: 'lock', reason: 3 }] }, { skippedTotal: 0 }, { files: -1 }, { kept: ['windows-runtimes', 'windows-runtimes'] }]) {
    await writeFile(marker, JSON.stringify({ ...valid, ...malformed }));
    assert.equal(inspectMigrationMarker(root).kind, 'unknown');
  }
  await writeFile(marker, JSON.stringify(valid));
  assert.equal(inspectMigrationMarker(root).kind, 'verified');
});

test('equivalent direct mount views remain eligible and private-network refusal stays distinct', linux, async t => {
  const { dir, base, bin, mount, at } = await fixture(t);
  const same = await dir('same');
  await writeFile(path.join(same, 'bwrap'), '', { mode: 0o700 });
  const layout = base + mount(2, 1, same, bin) + mount(3, 2, same, bin);
  const options = { env: { PATH: bin }, untrustedDirectories: [], readMountInfo: () => layout,
    inspectMountEntry: at(bin, same, '3'),
    runner: (_file: string, args: readonly string[]) => args[0] === '--version' || args.includes('--share-net')
      ? { status: 0, signal: null } : { status: 1, signal: null, stderr: 'bwrap: loopback: Failed to create NETLINK_ROUTE socket: Operation not permitted' } };
  assert.equal(detectBubblewrap(options).code, 'LINUX_NETWORK_NAMESPACE_BLOCKED');
  assert.equal(detectBubblewrap({ ...options, requireNetworkIsolation: false }).available, true);
});

test('an automatic fallback cannot use a different state mount after the preview', linux, async t => {
  const { dir, mount } = await fixture(t);
  const state = await dir('state');
  const empty = await dir('no-bwrap');
  const previousPath = process.env.PATH;
  process.env.PATH = empty;
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  });
  let changed = false;
  mockBwrapMounts(t, () => mount(changed ? 3 : 2, 99, '/', '/'), () => changed ? '3' : '2');
  const config = loadConfig({ BRIDGE_STATE_DIRECTORY: state });
  const tasks = new TaskManager(new CliAdapter(config), config);
  const task = {
    taskId: 'aaaaaaaa-0000-4000-8000-aaaaaaaaaaaa', sessionId: 'fixture', mode: 'write', workingDirectory: state,
  } as ReturnType<TaskManager['status']>;
  const record = (tasks as unknown as { tasks: Map<string, unknown> }).tasks;
  record.set(task.taskId, { record: task });
  t.mock.method(tasks, 'status', () => task);
  t.mock.method(tasks as unknown as { assertProcessesReconciled: () => Promise<void> }, 'assertProcessesReconciled', async () => {});
  t.mock.method(tasks, 'preview', async () => {
    changed = true;
    return { sha256: '0'.repeat(64) } as Awaited<ReturnType<TaskManager['preview']>>;
  });
  const run = t.mock.method(tasks, 'run', async () => task);
  await assert.rejects(tasks.startTests(task.taskId, '0'.repeat(64), { executable: '/usr/bin/true', args: [] }),
    { code: 'LINUX_BWRAP_EXCLUSIONS_UNVERIFIED' });
  assert.equal(run.mock.callCount(), 0);
});
