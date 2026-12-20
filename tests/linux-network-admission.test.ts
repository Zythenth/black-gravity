import assert from 'node:assert/strict';
import subprocess, { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { CliAdapter } from '../src/cli-adapter.js';
import { loadConfig } from '../src/config.js';
import type { ExecutionAdapter } from '../src/execution-contract.js';
import { resolveSandboxSelection, sandboxPolicySchema } from '../src/sandbox-policy.js';
import { TaskManager } from '../src/task-manager.js';
import { detectBubblewrap, executeLinuxTest, type BwrapSyncRunner } from '../src/linux-executor.js';
import { mockBwrapMounts } from './bwrap-mount-fixture.js';
import { ControlledCliAdapter } from './controlled-cli-adapter.js';

function simulate(basic: boolean, isolated: boolean): BwrapSyncRunner {
  return (_file, args) => {
    if (args.includes('--version')) return { status: 0, signal: null, stdout: 'bubblewrap 0.12.0' };
    assert.ok(args.includes('--unshare-all') && args.includes('--unshare-user'));
    assert.equal(args.at(-1), 'true');
    if (!basic) return { status: 1, signal: null, stderr: 'bwrap: Creating new namespace failed: Operation not permitted' };
    if (!isolated && !args.includes('--share-net')) return { status: 1, signal: null,
      stderr: 'bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted\nAuthorization: Bearer example-sensitive-value' };
    return { status: 0, signal: null };
  };
}

function probe(basic: boolean, isolated: boolean, requireNetworkIsolation = true) {
  const options = { platform: 'linux' as const, bwrapPath: '/usr/bin/bwrap',
    runner: simulate(basic, isolated), requireNetworkIsolation };
  return detectBubblewrap(options);
}

test('isolated admission distinguishes a network namespace refusal without exposing credentials', () => {
  const status = probe(true, false);
  assert.equal(status.available, false);
  assert.equal(status.code, 'LINUX_NETWORK_NAMESPACE_BLOCKED');
  assert.doesNotMatch(status.reason!, /example-sensitive-value/);
});

test('shared-network admission requires only the basic namespaces', () => {
  assert.equal(probe(true, false, false).available, true);
});

test('a basic namespace failure still refuses both network modes', () => {
  for (const isolated of [true, false]) {
    const status = probe(false, false, isolated);
    assert.equal(status.available, false);
    assert.equal(status.code, 'LINUX_USER_NAMESPACES_BLOCKED');
  }
});

test('working namespaces still admit both network modes', () => {
  for (const isolated of [true, false]) assert.equal(probe(true, true, isolated).available, true);
});

test('automatic selection retains Bubblewrap when only network isolation is unavailable', { skip: process.platform !== 'linux' }, async t => {
  const state = await mkdtemp(path.join(os.tmpdir(), 'bwrap-state-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const config = loadConfig({ BRIDGE_STATE_DIRECTORY: state });
  const manager = new TaskManager(new CliAdapter(config), config, undefined, {
    linuxBwrapDetection: { available: false, code: 'LINUX_NETWORK_NAMESPACE_BLOCKED' },
  });
  assert.equal(manager.testExecutorStatus().selected, 'linux-bwrap');
});

test('a cached shared probe never admits an isolated command; an isolated refusal does not block a shared command',
  { skip: process.platform !== 'linux' }, async t => {
    const bin = await mkdtemp(path.join(os.tmpdir(), 'bwrap-bin-'));
    t.after(() => rm(bin, { recursive: true, force: true }));
    const copy = await mkdtemp(path.join(os.tmpdir(), 'black-gravity-copy-'));
    t.after(() => rm(copy, { recursive: true, force: true }));
    mockBwrapMounts(t);
    const bwrap = path.join(bin, 'bwrap');
    await writeFile(bwrap, '', { mode: 0o700 });
    let sharedProbes = 0;
    let isolatedProbes = 0;
    const runner = interceptBubblewrap(t, (file, args) => {
      assert.equal(file, bwrap);
      if (args[0] !== '--version') {
        if (args.includes('--share-net')) sharedProbes++;
        else isolatedProbes++;
      }
      return simulate(true, false)(file, args, { timeout: 5000, encoding: 'utf8' });
    });
    const stopped = new Error('fixture stopped the shared launch before spawn');
    const launches: string[][] = [];
    const child = t.mock.method(subprocess, 'spawn', (file: string, args: string[]) => {
      assert.equal(file, bwrap);
      assert.ok(args.includes('--share-net'));
      launches.push(args);
      throw stopped;
    });
    syncBuiltinESMExports();
    t.after(() => { child.mock.restore(); syncBuiltinESMExports(); });
    const original = process.env.PATH;
    t.after(() => { if (original === undefined) delete process.env.PATH; else process.env.PATH = original; });
    process.env.PATH = bin;
    const shared = { requireNetworkIsolation: false, useCache: true };
    assert.equal(detectBubblewrap(shared).available, true);
    assert.equal(detectBubblewrap().code, 'LINUX_NETWORK_NAMESPACE_BLOCKED');
    const command = { executable: 'true', args: [] };
    await assert.rejects(executeLinuxTest(command, copy, { timeoutSeconds: 5 }), { code: 'LINUX_NETWORK_NAMESPACE_BLOCKED' });
    const state = path.join(bin, 'state');
    const selection = (network: boolean, requested?: { network: boolean }) =>
      resolveSandboxSelection(sandboxPolicySchema.parse({ network }), requested, copy, state, []);
    await assert.rejects(selection(false, { network: true }), { code: 'SANDBOX_PERMISSION_DENIED' });
    assert.equal((await selection(true)).network, false);
    await assert.rejects(executeLinuxTest(command, copy, { timeoutSeconds: 5,
      sandbox: await selection(true, { network: true }) }), stopped);
    assert.equal(launches.length, 1);
    assert.equal(sharedProbes, 2);
    assert.equal(isolatedProbes, 1);
    assert.equal(runner.mock.callCount(), 5);
  });

function interceptBubblewrap(t: TestContext, run: (file: string, args: readonly string[]) => ReturnType<BwrapSyncRunner>) {
  const original = subprocess.spawnSync;
  const mocked = t.mock.method(subprocess, 'spawnSync', (file: string, args: readonly string[], options: unknown) => {
    if (/^(?:bwrap|bin-first|bin-second)$/.test(path.basename(file))) {
      return { stdout: '', stderr: '', ...run(file, args) };
    }
    return Reflect.apply(original, subprocess, [file, args, options]);
  });
  syncBuiltinESMExports();
  t.after(() => { mocked.mock.restore(); syncBuiltinESMExports(); });
  return mocked;
}

async function identityFixture(t: TestContext): Promise<string> {
  mockBwrapMounts(t);
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bwrap-identity-')));
  const previousPath = process.env.PATH;
  t.after(async () => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

test('a PATH alias must be reprobed after its canonical destination changes', { skip: process.platform !== 'linux' }, async t => {
  const root = await identityFixture(t);
  const bin = path.join(root, 'bwrap');
  const first = path.join(root, 'bin-first');
  const second = path.join(root, 'bin-second');
  for (const name of [first, second]) await writeFile(name, '', { mode: 0o700 });
  const probed: string[] = [];
  interceptBubblewrap(t, (file, args) => {
    if (args[0] === '--version') probed.push(file);
    return { status: file === first ? 0 : 1, signal: null };
  });
  await symlink(first, bin);
  process.env.PATH = root;
  assert.equal(detectBubblewrap().available, true);
  await unlink(bin);
  await symlink(second, bin);
  assert.equal(detectBubblewrap({ untrustedDirectory: path.join(root, 'copy') }).available, false);
  assert.equal(detectBubblewrap().available, false);
  assert.deepEqual(probed, [first, second, second]);
});

test('a replacement at the same canonical path must be reprobed', { skip: process.platform !== 'linux' }, async t => {
  const root = await identityFixture(t);
  const bin = path.join(root, 'bwrap');
  const replacement = path.join(root, 'replacement');
  await writeFile(bin, '', { mode: 0o700 });
  await writeFile(replacement, '', { mode: 0o700 });
  let replaced = false;
  const mock = interceptBubblewrap(t, () => ({ status: replaced ? 1 : 0, signal: null }));
  process.env.PATH = root;
  assert.equal(detectBubblewrap({ requireNetworkIsolation: false }).available, true);
  await rename(replacement, bin);
  replaced = true;
  assert.equal(detectBubblewrap({ requireNetworkIsolation: false }).available, false);
  assert.equal(mock.mock.callCount(), 3);
});

test('startup discovery ignores canonical PATH destinations in bridge state', { skip: process.platform !== 'linux' }, async t => {
  const root = await identityFixture(t);
  const state = path.join(root, 'state');
  const alias = path.join(root, 'bin');
  await mkdir(state);
  await writeFile(path.join(state, 'bwrap'), '', { mode: 0o700 });
  await symlink(state, alias);
  process.env.PATH = alias;
  const config = loadConfig({ BRIDGE_STATE_DIRECTORY: state });
  const status = new TaskManager(new CliAdapter(config), config).testExecutorStatus();
  assert.equal(status.linuxBwrap?.code, 'LINUX_BWRAP_UNTRUSTED');
});

test('test admission ignores a PATH entry inside the retained copy', { skip: process.platform !== 'linux' }, async t => {
  const root = await identityFixture(t);
  const source = path.join(root, 'source');
  const alias = path.join(root, 'bin');
  await mkdir(source);
  execFileSync('git', ['init', '--quiet', source]);
  await writeFile(path.join(source, 'source.txt'), 'fixture\n');
  const fake: ExecutionAdapter = {
    identity: { provider: 'agy', id: 'fixture', version: '1.0.0' },
    capabilities: { read: 'supported', write: 'supported', sandbox: 'supported', structuredOutput: 'supported', resume: 'supported' },
    async execute(request) {
      return { taskId: request.taskId, status: 'completed', session: { id: 'fixture' }, response: 'done' };
    },
  };
  const config = loadConfig({ BRIDGE_STATE_DIRECTORY: path.join(root, 'state'), BRIDGE_TEST_EXECUTOR: 'linux-bwrap' });
  const inactiveBin = path.join(root, 'unavailable');
  await mkdir(inactiveBin);
  await writeFile(path.join(inactiveBin, 'bwrap'), '', { mode: 0o700 });
  interceptBubblewrap(t, file => {
    assert.equal(file, path.join(inactiveBin, 'bwrap'));
    return { status: 1, signal: null };
  });
  const originalPath = process.env.PATH;
  const setPath = (value: string | undefined) => {
    if (value === undefined) delete process.env.PATH;
    else process.env.PATH = value;
  };
  setPath(inactiveBin);
  const manager = new TaskManager(new ControlledCliAdapter(config), config, fake);
  setPath(originalPath);
  const task = await manager.run({ prompt: 'Read the test fixture', workingDirectory: source, deliveryMode: 'events' });
  assert.equal((await manager.wait(task.taskId)).status, 'completed');
  const copy = manager.status(task.taskId).copyDirectory!;
  await writeFile(path.join(copy, 'bwrap'), '', { mode: 0o700 });
  await symlink(copy, alias);
  const preview = await manager.preview(task.taskId);
  const tools = path.join(root, 'tools');
  await mkdir(tools);
  await symlink('/usr/bin/git', path.join(tools, 'git'));
  setPath([alias, tools].join(path.delimiter));
  try {
    await assert.rejects(manager.startTests(task.taskId, preview.sha256, { executable: '/usr/bin/true', args: [] }),
      { code: 'LINUX_BWRAP_UNTRUSTED', message: 'bwrap candidates are inside excluded directories' });
  } finally {
    setPath(originalPath);
  }
  assert.equal(manager.list().length, 1);
});

test('launch discovery and preflight retain exclusions for a legacy copy outside bridge state',
  { skip: process.platform !== 'linux' }, async t => {
    const root = await identityFixture(t);
    const legacy = path.join(root, 'legacy-copy');
    const alias = path.join(root, 'bin');
    await mkdir(legacy);
    await writeFile(path.join(legacy, 'bwrap'), '', { mode: 0o700 });
    await symlink(legacy, alias);
    process.env.PATH = alias;

    const command = { executable: '/usr/bin/true', args: [] };
    // No working copy exists, so neither path can launch a test command.
    const copy = path.join(root, 'missing-copy');
    const launchOptions = {
      timeoutSeconds: 5, stateDirectory: path.join(root, 'state'), bwrapExcludedDirectories: [legacy],
    };
    await assert.rejects(executeLinuxTest(command, copy, launchOptions),
      { code: 'LINUX_BWRAP_UNTRUSTED', message: 'bwrap candidates are inside excluded directories' });
    await assert.rejects(executeLinuxTest(command, copy, {
      ...launchOptions, detection: { available: true, path: path.join(alias, 'bwrap') },
    }), { code: 'LINUX_BWRAP_UNTRUSTED', message: /excluded directory/ });
  });

async function quarantineCopyHints(state: string, recordCopy: string, projectCopy: string, baseline = projectCopy): Promise<string> {
  const taskId = randomUUID();
  await mkdir(state, { recursive: true });
  // The deliberately incomplete snapshot preserves only the location hints.
  await writeFile(path.join(state, taskId + '.json'), JSON.stringify({
    record: { copyDirectory: recordCopy }, project: { copyDirectory: projectCopy, gitDirectory: baseline },
  }));
  return taskId;
}

test('startup excludes all retained legacy paths named by quarantined snapshots',
  { skip: process.platform !== 'linux' }, async t => {
    const root = await identityFixture(t);
    const state = path.join(root, 'state');
    const recordCopy = await mkdtemp(path.join(os.tmpdir(), 'black-gravity-copy-'));
    const projectCopy = await mkdtemp(path.join(os.tmpdir(), 'agy-mcp-copy-'));
    const baseline = await mkdtemp(path.join(os.tmpdir(), 'black-gravity-baseline-'));
    t.after(async () => {
      for (const directory of [recordCopy, projectCopy, baseline]) await rm(directory, { recursive: true, force: true });
    });
    for (const directory of [recordCopy, projectCopy, baseline]) await writeFile(path.join(directory, 'bwrap'), '', { mode: 0o700 });
    const taskId = await quarantineCopyHints(state, recordCopy, projectCopy, baseline);
    const config = loadConfig({ BRIDGE_STATE_DIRECTORY: state });

    // Each directory is independently the only candidate. No candidate should be probed.
    for (const directory of [recordCopy, projectCopy, baseline]) {
      process.env.PATH = directory;
      const manager = new TaskManager(new CliAdapter(config), config);
      assert.deepEqual(manager.lastQuarantinedTasks(), [{ taskId, reason: 'invalid-snapshot' }]);
      assert.equal(manager.testExecutorStatus().linuxBwrap?.code, 'LINUX_BWRAP_UNTRUSTED');
    }
  });

test('an unverifiable exclusion stays on Bubblewrap and reports a sanitized refusal instead of falling back',
  { skip: process.platform !== 'linux' }, async t => {
    const root = await identityFixture(t);
    const state = path.join(root, 'state');
    const missingCopy = path.join(root, 'missing-copy');
    const danglingCopy = path.join(root, 'unresolved-copy');
    await symlink(path.join(root, 'unavailable-target'), danglingCopy);
    process.env.PATH = root;
    const config = loadConfig({ BRIDGE_STATE_DIRECTORY: state });
    const manager = new TaskManager(new CliAdapter(config), config);
    const expectedRefusal = { available: false, code: 'LINUX_BWRAP_EXCLUSIONS_UNVERIFIED',
      reason: 'bwrap exclusion directories could not be verified' };

    // A genuinely missing copy and no eligible bwrap keep the historical default.
    await quarantineCopyHints(state, missingCopy, missingCopy);
    manager.quarantinedTasks();
    assert.equal(manager.testExecutorStatus().selected, 'agy');

    await quarantineCopyHints(state, danglingCopy, danglingCopy);
    manager.quarantinedTasks();
    for (const current of [manager, new TaskManager(new CliAdapter(config), config)]) {
      assert.deepEqual(current.testExecutorStatus(), { selected: 'linux-bwrap', explicit: false, linuxBwrap: expectedRefusal });
    }
    assert.deepEqual(detectBubblewrap({
      untrustedDirectories: [danglingCopy], bwrapPath: '/usr/bin/true',
      runner: () => assert.fail('unverifiable exclusion must prevent probing'),
    }), expectedRefusal);
    await assert.rejects(executeLinuxTest({ executable: '/usr/bin/true', args: [] }, missingCopy, {
      timeoutSeconds: 5, stateDirectory: state, bwrapExcludedDirectories: [danglingCopy],
      detection: { available: true, path: '/usr/bin/true' },
    }), { code: expectedRefusal.code, message: expectedRefusal.reason });
  });
