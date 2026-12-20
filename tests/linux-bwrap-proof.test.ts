import assert from 'node:assert/strict';
import childProcesses from 'node:child_process';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { CliAdapter } from '../src/cli-adapter.js';
import { loadConfig } from '../src/config.js';
import { detectBubblewrap, executeLinuxTest } from '../src/linux-executor.js';
import { MIGRATION_MARKER } from '../src/state-migration.js';
import { directMountEntry, mockBwrapMounts } from './bwrap-mount-fixture.js';
import { TaskManager } from '../src/task-manager.js';

const linux = { skip: process.platform !== 'linux' };
const absent = { available: false, code: 'LINUX_BWRAP_MISSING' };
const taskId = 'aaaaaaaa-0000-4000-8000-aaaaaaaaaaaa';

async function fixture(t: TestContext) {
  mockBwrapMounts(t);
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bwrap-proof-')));
  const state = path.join(root, 'state');
  await mkdir(state);
  t.after(() => rm(root, { recursive: true, force: true }));
  const manager = (backend?: string) => {
    const config = loadConfig({ BRIDGE_STATE_DIRECTORY: state, BRIDGE_TEST_EXECUTOR: backend });
    return new TaskManager(new CliAdapter(config), config, undefined, { linuxBwrapDetection: absent });
  };
  return { root, state, manager };
}

test('partial evidence of a snapshot owned in memory cannot authorize a probe or fallback', linux, async t => {
  const { root, state, manager } = await fixture(t);
  const tasks = manager();
  const known = path.join(root, 'known-copy');
  const baseline = path.join(root, 'known-baseline');
  const snapshot = path.join(state, taskId + '.json');
  // Deliberately invalid only outside the path projection, which is initially complete.
  await writeFile(snapshot, JSON.stringify({ record: { copyDirectory: known }, project: { copyDirectory: known, gitDirectory: baseline } }));
  assert.equal(tasks.testExecutorStatus().selected, 'agy');
  (tasks as unknown as { tasks: Map<string, unknown> }).tasks.set(taskId, { owned: true, record: { status: 'running' } });
  await writeFile(snapshot, JSON.stringify({ record: { copyDirectory: known }, project: { copyDirectory: known, gitDirectory: 'relative' } }));
  assert.equal(tasks.testExecutorStatus().linuxBwrap?.code, 'LINUX_BWRAP_EXCLUSIONS_UNVERIFIED');
  assert.equal(tasks.testExecutorStatus().selected, 'linux-bwrap');
  await rm(snapshot);
  assert.ok(tasks['linuxBwrapExclusions']()?.includes(baseline), 'a known deny-only path remains in memory');
});

test('an invalid migration marker is not absence and does not erase a verified origin', linux, async t => {
  const { root, state, manager } = await fixture(t);
  const tasks = manager();
  const origin = path.join(root, 'migration-origin');
  await mkdir(origin);
  const marker = path.join(state, MIGRATION_MARKER);
  assert.equal(tasks.testExecutorStatus().selected, 'agy');
  await writeFile(marker, JSON.stringify({ version: 1, source: origin, completedAt: new Date().toISOString(),
    files: 0, bytes: 0, sha256: '0'.repeat(64), skipped: [], skippedTotal: 0 }));
  assert.ok(tasks['linuxBwrapExclusions']()?.includes(origin));
  await writeFile(marker, '{');
  assert.equal(tasks.testExecutorStatus().linuxBwrap?.code, 'LINUX_BWRAP_EXCLUSIONS_UNVERIFIED');
  await rm(marker);
  assert.ok(tasks['linuxBwrapExclusions']()?.includes(origin));
});

test('simulated bind origin and ambiguous mount views are refused before executing a probe', linux, async t => {
  const { root } = await fixture(t);
  const denied = path.join(root, 'excluded');
  const visible = path.join(root, 'visible');
  await mkdir(denied);
  await mkdir(visible);
  const file = path.join(visible, 'bwrap');
  await writeFile(file, '', { mode: 0o700 });
  await writeFile(path.join(denied, 'bwrap'), '', { mode: 0o700 });
  const { device: id } = directMountEntry(file);
  const base = `1 99 ${id} / / rw - ext4 none rw\n`;
  let layout = base + `2 1 ${id} ${denied} ${visible} rw - ext4 none rw\n`;
  let calls = 0;
  const options = { untrustedDirectories: [denied], env: { PATH: visible }, readMountInfo: () => layout,
    inspectMountEntry: (name: string) => layout !== base && (name === visible || name === file)
      ? directMountEntry(path.join(denied, path.relative(visible, name)), layout.includes('alternate') ? '3' : '2')
      : directMountEntry(name),
    runner: () => { calls++; return { status: 0, signal: null }; } };
  assert.equal(detectBubblewrap(options).code, 'LINUX_BWRAP_UNTRUSTED');
  layout += `3 1 ${id} /alternate ${visible} rw - ext4 none rw\n`;
  assert.equal(detectBubblewrap(options).code, 'LINUX_BWRAP_IDENTITY_UNVERIFIED');
  assert.equal(calls, 0);
  layout = base;
  assert.equal(detectBubblewrap(options).available, true);
  assert.equal(calls, 3);
});

test('a compound basic probe failure is never inferred to be namespace denial', () => {
  for (const detail of ['bwrap: failed to mount /proc: Permission denied', 'true: command failed', 'bwrap: Permission denied']) {
    const options = { platform: 'linux' as const, bwrapPath: '/usr/bin/bwrap',
      runner: (_file: string, args: readonly string[]) => args[0] === '--version' ?
        { status: 0, signal: null } : { status: 1, signal: null, stderr: detail } };
    assert.equal(detectBubblewrap(options).code, 'LINUX_BWRAP_PROBE_FAILED');
  }
});

test('indeterminate isolated probe is distinct from network refusal and leaves shared capability intact', () => {
  const options = { platform: 'linux' as const, bwrapPath: '/usr/bin/bwrap',
    runner: (_file: string, args: readonly string[]) => args[0] === '--version' || args.includes('--share-net')
      ? { status: 0, signal: null } : { status: null, signal: 'SIGTERM' as const } };
  assert.equal(detectBubblewrap(options).code, 'LINUX_BWRAP_PROBE_FAILED');
  assert.equal(detectBubblewrap({ ...options, requireNetworkIsolation: false }).available, true);
});

test('a new exclusion found after async setup stops launch even with an unchanged executable', linux, async t => {
  const { root, state } = await fixture(t);
  const copy = await realpath(await mkdtemp(path.join(os.tmpdir(), 'black-gravity-copy-')));
  t.after(() => rm(copy, { recursive: true, force: true }));
  const bin = path.join(root, 'inert-bin');
  await mkdir(bin);
  const executable = path.join(bin, 'bwrap');
  await writeFile(executable, '', { mode: 0o700 });
  const launch = t.mock.method(childProcesses, 'spawn', () => { throw new Error('fixture stopped spawn'); });
  syncBuiltinESMExports();
  t.after(() => { launch.mock.restore(); syncBuiltinESMExports(); });
  let reads = 0;
  const options = { stateDirectory: state, timeoutSeconds: 1, detection: { available: true, path: executable },
    collectBwrapExclusions: () => ++reads === 1 ? [] : [bin] };
  await assert.rejects(executeLinuxTest({ executable: '/usr/bin/true', args: [] }, copy, options), { code: 'LINUX_BWRAP_UNTRUSTED' });
  assert.equal(launch.mock.callCount(), 0);
  assert.ok(reads >= 2);
});

test('an automatic fallback cannot cross a preview await with an incomplete inventory', linux, async t => {
  const { state, manager } = await fixture(t);
  const automatic = manager();
  const explicit = manager('agy');
  const sha256 = '0'.repeat(64);
  for (const tasks of [automatic, explicit]) {
    // Stub the task lifecycle boundaries; neither path launches a provider.
    const testTask = { taskId, sessionId: 'fixture', mode: 'write', workingDirectory: state } as ReturnType<TaskManager['status']>;
    t.mock.method(tasks, 'status', () => testTask);
    const records = (tasks as unknown as { tasks: Map<string, unknown> }).tasks;
    records.set(taskId, { record: testTask });
    t.mock.method(tasks as unknown as { assertProcessesReconciled: () => Promise<void> }, 'assertProcessesReconciled', async () => {});
    t.mock.method(tasks, 'preview', async () => {
      await writeFile(path.join(state, taskId + '.json'), '{');
      return { sha256 } as Awaited<ReturnType<TaskManager['preview']>>;
    });
    const fallback = t.mock.method(tasks, 'run', async () => testTask);
    const request = tasks.startTests(taskId, sha256, { executable: '/usr/bin/true', args: [] });
    if (tasks === automatic) {
      await assert.rejects(request, { code: 'LINUX_BWRAP_EXCLUSIONS_UNVERIFIED' });
      assert.equal(fallback.mock.callCount(), 0);
    } else {
      await request;
      assert.equal(fallback.mock.callCount(), 1);
    }
  }
});


test('trust evidence changed during the version probe stops the next probe', linux, async t => {
  const { root } = await fixture(t);
  const excluded = path.join(root, 'excluded');
  const bin = path.join(root, 'bin');
  await mkdir(excluded);
  await mkdir(bin);
  const file = path.join(bin, 'bwrap');
  await writeFile(file, '', { mode: 0o700 });
  await writeFile(path.join(excluded, 'bwrap'), '', { mode: 0o700 });
  const { device } = directMountEntry(file);
  const base = `1 99 ${device} / / rw - ext4 none rw\n`;
  let layout = base;
  const calls: string[] = [];
  const options = { env: { PATH: bin }, untrustedDirectories: [excluded], readMountInfo: () => layout,
    inspectMountEntry: (name: string) => layout !== base && (name === bin || name === file)
      ? directMountEntry(path.join(excluded, path.relative(bin, name)), '2') : directMountEntry(name),
    runner: (_file: string, args: readonly string[]) => {
      calls.push(args[0]!);
      layout = base + `2 1 ${device} ${excluded} ${bin} rw - ext4 none rw\n`;
      return { status: 0, signal: null };
    } };
  assert.equal(detectBubblewrap(options).code, 'LINUX_BWRAP_UNTRUSTED');
  assert.deepEqual(calls, ['--version']);
});

test('explicit agy selection is preserved even when Linux discovery is not eligible', linux, async t => {
  const { state, manager } = await fixture(t);
  const explicit = manager('agy');
  await writeFile(path.join(state, taskId + '.json'), '{');
  assert.equal(explicit.testExecutorStatus().selected, 'agy');
  assert.equal(explicit.testExecutorStatus().explicit, true);
});
