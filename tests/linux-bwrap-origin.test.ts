import assert from 'node:assert/strict';
import subprocess from 'node:child_process';
import fs from 'node:fs';
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { BwrapMountHistory, verifyBwrapMounts } from '../src/bwrap-mount-trust.js';
import { CliAdapter } from '../src/cli-adapter.js';
import { loadConfig } from '../src/config.js';
import { detectBubblewrap } from '../src/linux-executor.js';
import { TaskManager } from '../src/task-manager.js';
import { directMountEntry, directMountLayout, mockBwrapMounts } from './bwrap-mount-fixture.js';

const linux = { skip: process.platform !== 'linux' };
const command = { executable: '/usr/bin/true', args: [] };
const sha256 = '0'.repeat(64);
const accepted = { status: 0, signal: null };

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bwrap-origin-')));
  const saved = process.env.PATH;
  t.after(async () => {
    if (saved === undefined) delete process.env.PATH;
    else process.env.PATH = saved;
    await rm(root, { recursive: true, force: true });
  });
  const dir = async (name: string) => {
    const result = path.join(root, name);
    await mkdir(result, { recursive: true });
    return result;
  };
  const bin = await dir('bin');
  const file = path.join(bin, 'bwrap');
  await writeFile(file, '', { mode: 0o700 });
  const { device } = directMountEntry(file);
  const bind = (id: string, origin: string, visible: string) => `${id} 1 ${device} ${origin} ${visible} rw - ext4 fixture rw\n`;
  return { dir, file, bin, bind };
}

test('mount-origin evidence from health is shared by later admissions and contradictions remain latched', linux, async t => {
  const { dir, bin } = await fixture(t);
  const state = await dir('state');
  const empty = await dir('empty');
  process.env.PATH = empty;
  let mountId = '1';
  mockBwrapMounts(t, () => directMountLayout().replace(/^1 /, mountId + ' '), () => mountId);
  const config = loadConfig({ BRIDGE_STATE_DIRECTORY: state });
  const manager = new TaskManager(new CliAdapter(config), config);
  assert.equal(manager.testExecutorStatus().selected, 'agy');
  const record = {
    taskId: 'aaaaaaaa-0000-4000-8000-aaaaaaaaaaaa', sessionId: 'fixture', mode: 'write', workingDirectory: state,
  } as ReturnType<TaskManager['status']>;
  t.mock.method(manager, 'status', () => record);
  (manager as unknown as { tasks: Map<string, unknown> }).tasks.set(record.taskId, { record });
  t.mock.method(manager as unknown as { assertProcessesReconciled(): Promise<void> }, 'assertProcessesReconciled', async () => {});
  t.mock.method(manager, 'preview', async () => ({ sha256 }) as Awaited<ReturnType<TaskManager['preview']>>);
  const fallback = t.mock.method(manager, 'run', async () => record);
  const spawn = t.mock.method(subprocess, 'spawnSync', () => ({ ...accepted, stdout: '', stderr: '' }));
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  mountId = '2';
  const checks = [() => manager.startTests(record.taskId, sha256, command),
    async () => { mountId = '1'; process.env.PATH = bin; return manager.startTests(record.taskId, sha256, command); }];
  for (const check of checks) await assert.rejects(check(), { code: 'LINUX_BWRAP_EXCLUSIONS_UNVERIFIED' });
  assert.equal(fallback.mock.callCount(), 0);
  assert.equal(spawn.mock.callCount(), 0);
});

test('a transient unreadable mount inventory is not fabricated drift', linux, async t => {
  const { dir } = await fixture(t);
  const config = loadConfig({ BRIDGE_STATE_DIRECTORY: await dir('state') });
  process.env.PATH = await dir('empty');
  let incomplete = false;
  mockBwrapMounts(t, () => {
    if (incomplete) throw Object.assign(new Error('fixture unavailable'), { code: 'EIO' });
    return directMountLayout();
  });
  const manager = new TaskManager(new CliAdapter(config), config);
  assert.equal(manager.testExecutorStatus().linuxBwrap?.code, 'LINUX_BWRAP_MISSING');
  incomplete = true;
  assert.equal(manager.testExecutorStatus().linuxBwrap?.code, 'LINUX_BWRAP_EXCLUSIONS_UNVERIFIED');
  incomplete = false;
  assert.equal(manager.testExecutorStatus().linuxBwrap?.code, 'LINUX_BWRAP_MISSING');
});

test('different directory spellings are compared by directory identity, not case or prefix', linux, async t => {
  const { dir } = await fixture(t);
  mockBwrapMounts(t);
  const excluded = await dir('known');
  const apparent = await dir('KNOWN');
  await writeFile(path.join(apparent, 'bwrap'), '', { mode: 0o700 });
  let same = true;
  let probes = 0;
  const options = {
    env: { PATH: apparent }, untrustedDirectories: [excluded], readMountInfo: directMountLayout,
    inspectMountEntry: (name: string) => directMountEntry(same && name === apparent ? excluded : name),
    runner: () => { probes++; return accepted; },
  };
  assert.equal(detectBubblewrap(options).code, 'LINUX_BWRAP_UNTRUSTED');
  assert.equal(probes, 0);
  same = false;
  assert.equal(detectBubblewrap(options).available, true);
  assert.equal(probes, 3);
});

test('origins of nested mounts under a differently-spelled exclusion are denied', linux, async t => {
  const { dir, bin, bind } = await fixture(t);
  mockBwrapMounts(t);
  const excluded = await dir('known');
  const apparent = await dir('KNOWN/nested');
  await writeFile(path.join(apparent, 'bwrap'), '', { mode: 0o700 });
  const readMountInfo = () => directMountLayout() + bind('2', bin, apparent);
  let same = true;
  let probes = 0;
  const options = {
    env: { PATH: bin }, untrustedDirectories: [excluded], readMountInfo,
    inspectMountEntry: (name: string) => name === apparent ? directMountEntry(bin, '2') :
      directMountEntry(same && name === path.dirname(apparent) ? excluded : name),
    runner: () => { probes++; return accepted; },
  };
  assert.equal(detectBubblewrap(options).code, 'LINUX_BWRAP_UNTRUSTED');
  assert.equal(probes, 0);
  same = false;
  assert.equal(detectBubblewrap(options).available, true);
  assert.equal(probes, 3);
});

test('a mount coordinate without correlated directory identity cannot authorize a probe', linux, async t => {
  const { dir, bin, bind } = await fixture(t);
  mockBwrapMounts(t);
  const apparent = await dir('apparent');
  const independent = await dir('independent');
  await writeFile(path.join(independent, 'bwrap'), '', { mode: 0o700 });
  const layout = directMountLayout() + bind('2', apparent, bin);
  let probes = 0;
  const options = {
    env: { PATH: bin }, untrustedDirectories: [], readMountInfo: () => layout,
    inspectMountEntry: (name: string) => name === bin || name.startsWith(bin + '/')
      ? directMountEntry(path.join(independent, path.relative(bin, name)), '2') : directMountEntry(name),
    runner: () => { probes++; return accepted; },
  };
  // The mount table and the fd agree on the device. The advertised origin
  // does not contain the directory and file identities seen at the candidate.
  assert.equal(detectBubblewrap(options).code, 'LINUX_BWRAP_IDENTITY_UNVERIFIED');
  assert.equal(probes, 0);
});

test('OpenCode eligibility needs only a version and an isolated namespace probe', linux, async t => {
  const { dir, file } = await fixture(t);
  const untrustedDirectory = await dir('copy');
  const calls: string[][] = [];
  const runner = (_file: string, args: readonly string[]) => {
    calls.push([...args]);
    return args.includes('--share-net') ? { status: 1, signal: null, stderr: 'bwrap: unavailable in fixture' } : accepted;
  };
  assert.equal(detectBubblewrap({ untrustedDirectory, bwrapPath: file, runner }).available, true);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], ['--version']);
  assert.ok(calls[1]?.includes('--unshare-all') && !calls[1].includes('--share-net'));
  const strict = { untrustedDirectories: [], bwrapPath: file, readMountInfo: directMountLayout,
    inspectMountEntry: (name: string) => directMountEntry(name), runner };
  assert.equal(detectBubblewrap(strict).code, 'LINUX_BWRAP_PROBE_FAILED');
});

test('OpenCode uses sanitized independent classifications for UID, network and unknown isolation failures', linux, async t => {
  const { dir, file } = await fixture(t);
  const untrustedDirectory = await dir('copy');
  const uid = 'bwrap: setting up uid map: Permission denied Bearer example-secret';
  const network = 'bwrap: loopback: Failed to create NETLINK_ROUTE socket: Operation not permitted';
  for (const [stderr, code] of [[uid, 'LINUX_ISOLATED_USER_NAMESPACE_BLOCKED'], [network, 'LINUX_NETWORK_NAMESPACE_BLOCKED'],
    [uid + '\n' + network, 'LINUX_BWRAP_PROBE_FAILED'], ['bwrap: permission denied', 'LINUX_BWRAP_PROBE_FAILED']] as const) {
    const result = detectBubblewrap({ untrustedDirectory, bwrapPath: file,
      runner: (_file, args) => args[0] === '--version' || args.includes('--share-net') ? accepted : { status: 1, signal: null, stderr } });
    assert.equal(result.code, code);
    assert.doesNotMatch(result.reason ?? '', /example-secret|bwrap-origin-/);
  }
});

test('a different directory at the same exclusion coordinate refuses later selection', linux, async t => {
  const { dir } = await fixture(t);
  const root = await dir('known');
  const replacement = await dir('other');
  let observed = root;
  const history = new BwrapMountHistory();
  const options = { mountHistory: history, env: { PATH: '' }, readMountInfo: directMountLayout,
    inspectMountEntry: (name: string) => directMountEntry(name === root ? observed : name) };
  assert.equal(detectBubblewrap({ ...options, untrustedDirectories: [root] }).code, 'LINUX_BWRAP_MISSING');
  observed = replacement;
  assert.equal(detectBubblewrap({ ...options, untrustedDirectories: [] }).code, 'LINUX_BWRAP_EXCLUSIONS_UNVERIFIED');
  observed = root;
  assert.equal(detectBubblewrap({ ...options, untrustedDirectories: [] }).code, 'LINUX_BWRAP_EXCLUSIONS_UNVERIFIED');
});

test('historical directory identities take part in descendant inventory even after a name disappears', linux, async t => {
  const { dir, bind } = await fixture(t);
  const root = await dir('known');
  const other = await dir('other');
  const child = await dir('other/child');
  const projected = await dir('projected');
  const savedEntry = directMountEntry(root);
  const history = new BwrapMountHistory();
  let layout = directMountLayout();
  const options = { history, readMountInfo: () => layout,
    inspectMountEntry: (name: string) => name === other ? savedEntry :
      name === child ? directMountEntry(projected, '2') : directMountEntry(name) };
  assert.equal(verifyBwrapMounts([], [root], options).kind, 'verified');
  await rm(root, { recursive: true });
  assert.equal(verifyBwrapMounts([], [], options).kind, 'verified');
  layout += bind('2', projected, child);
  assert.equal(verifyBwrapMounts([], [], options).kind, 'unknown-exclusions');
  assert.equal(history.conflicted, true);
});

test('a non-global direct filesystem root is its own verified anchor', linux, async t => {
  const { dir } = await fixture(t);
  const anchor = await dir('volume');
  const layout = directMountLayout() + `2 1 0:2 / ${anchor} rw - tmpfs volume rw\n`;
  const options = { readMountInfo: () => layout,
    inspectMountEntry: (name: string) => path.resolve(name) === anchor
      ? { ...directMountEntry(anchor, '2'), device: '0:2' } : directMountEntry(name) };
  assert.equal(verifyBwrapMounts([anchor], [], options).kind, 'verified');
  assert.equal(verifyBwrapMounts([], [anchor], options).kind, 'verified');
});

test('a matching device does not substitute for the declared parent mount', linux, async t => {
  const { dir, bind } = await fixture(t);
  const excluded = await dir('excluded');
  const projected = await dir('projected');
  const visible = await dir('visible');
  const child = await dir('visible/child');
  const extra = await dir('extra');
  let parent = '1';
  const options = { env: { PATH: '' }, untrustedDirectories: [excluded],
    readMountInfo: () => directMountLayout() + bind('2', projected, visible) +
      bind('3', extra, child).replace(/^3 1 /, `3 ${parent} `),
    inspectMountEntry: (name: string) => name === visible ? directMountEntry(projected, '2') :
      name === child ? directMountEntry(extra, '3') : directMountEntry(name) };
  assert.equal(detectBubblewrap(options).code, 'LINUX_BWRAP_EXCLUSIONS_UNVERIFIED');
  parent = '2';
  assert.equal(detectBubblewrap(options).code, 'LINUX_BWRAP_MISSING');
});

test('a positive directory contradiction persists when the rest of its origin cannot be read', linux, async t => {
  const { dir } = await fixture(t);
  const excluded = await dir('excluded');
  const root = path.dirname(excluded);
  const replacement = await dir('replacement');
  const history = new BwrapMountHistory();
  let observed = excluded;
  let unavailable: string | undefined;
  const options = { history, readMountInfo: directMountLayout,
    inspectMountEntry: (name: string) => {
      if (name === unavailable) throw Object.assign(new Error('fixture unreadable'), { code: 'EIO' });
      return directMountEntry(name === excluded ? observed : name);
    } };
  assert.equal(verifyBwrapMounts([], [excluded], options).kind, 'verified');
  unavailable = excluded;
  assert.equal(verifyBwrapMounts([], [], options).kind, 'unknown-exclusions');
  assert.equal(history.conflicted, false);
  unavailable = undefined;
  assert.equal(verifyBwrapMounts([], [], options).kind, 'verified');
  observed = replacement;
  unavailable = root;
  assert.equal(verifyBwrapMounts([], [], options).kind, 'unknown-exclusions');
  assert.equal(history.conflicted, true);
  observed = excluded;
  unavailable = undefined;
  assert.equal(verifyBwrapMounts([], [], options).kind, 'unknown-exclusions');
});

test('an ambiguous stack outside the verified exclusion closure is not a candidate dependency', linux, async t => {
  const { dir, bin } = await fixture(t);
  const excluded = await dir('excluded');
  const foreign = await dir('volume');
  const stacked = await dir('volume/stacked');
  const nested = await dir('volume/stacked/nested');
  const backing = await dir('backing');
  const lowerExclusion = await dir('backing/excluded');
  const row = (id: number, parent: number, point: string, device = id) =>
    `${id} ${parent} 0:${device} / ${point} rw - tmpfs fixture rw\n`;
  const layout = directMountLayout() + row(2, 1, foreign) + row(3, 2, stacked) +
    row(4, 3, stacked) + row(5, 4, nested) + row(6, 1, backing, 3);
  const options = {
    readMountInfo: () => layout,
    inspectMountEntry: (name: string) => {
      const at = path.resolve(name);
      const backingPath = at === backing || at.startsWith(backing + '/');
      const id = backingPath ? '6' : at === nested ? '5' : at === stacked ? '4' : at === foreign ? '2' : '1';
      return { ...directMountEntry(name, id), device: `0:${backingPath ? '3' : id}` };
    },
  };
  assert.equal(verifyBwrapMounts([bin], [excluded], options).kind, 'verified');
  assert.equal(verifyBwrapMounts([stacked], [excluded], options).kind, 'unknown');
  assert.equal(verifyBwrapMounts([], [foreign], options).kind, 'unknown-exclusions');
  // The visible layer is still outside the exclusion's device set, but a
  // lower parent layer can participate and may not be discarded.
  assert.equal(verifyBwrapMounts([], [lowerExclusion], options).kind, 'unknown-exclusions');
});

test('a raw root identity contradiction survives unavailable mount ID metadata', linux, async t => {
  const { dir } = await fixture(t);
  const excluded = await dir('excluded');
  const previous = path.join(path.dirname(excluded), 'previous');
  mockBwrapMounts(t);
  const history = new BwrapMountHistory();
  assert.equal(verifyBwrapMounts([], [excluded], { history }).kind, 'verified');

  const read = fs.readFileSync;
  let missingFdInfo = true;
  const hook = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof read>) => {
    const target = args[0];
    if (missingFdInfo && typeof target === 'string' && /^\/proc\/self\/fdinfo\/\d+$/.test(target) &&
        fs.readlinkSync(target.replace('/fdinfo/', '/fd/')) === excluded) {
      throw Object.assign(new Error('fixture unavailable'), { code: 'EIO' });
    }
    return Reflect.apply(read, fs, args);
  });
  syncBuiltinESMExports();
  t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });
  assert.equal(verifyBwrapMounts([], [], { history }).kind, 'unknown-exclusions');
  assert.equal(history.conflicted, false);

  await rename(excluded, previous);
  await writeFile(excluded, '');
  assert.equal(verifyBwrapMounts([], [], { history }).kind, 'unknown-exclusions');
  assert.equal(history.conflicted, true);
  await rm(excluded);
  await rename(previous, excluded);
  missingFdInfo = false;
  assert.equal(verifyBwrapMounts([], [], { history }).kind, 'unknown-exclusions');
});

test('a correlated mount ID change at a frozen directory survives an unreadable second snapshot', linux, async t => {
  const { dir, bind } = await fixture(t);
  const root = await dir('excluded');
  const history = new BwrapMountHistory();
  let layout = directMountLayout();
  let rootId = '1';
  let failReread = false;
  let reads = 0;
  const options = { history, readMountInfo: () => {
    if (++reads === 2 && failReread) throw Object.assign(new Error('fixture unavailable'), { code: 'EIO' });
    return layout;
  }, inspectMountEntry: (name: string) => directMountEntry(name, name === root ? rootId : '1') };
  const check = () => { reads = 0; return verifyBwrapMounts([], [root], options).kind; };
  assert.equal(check(), 'verified');
  rootId = '2';
  failReread = true;
  assert.equal(check(), 'unknown-exclusions');
  assert.equal(history.conflicted, false); // No matching mount table entry yet.
  layout += bind('2', root, root);
  assert.equal(check(), 'unknown-exclusions');
  assert.equal(reads, 2);
  assert.equal(history.conflicted, true);
  rootId = '1';
  layout = directMountLayout();
  failReread = false;
  assert.equal(check(), 'unknown-exclusions');
});
