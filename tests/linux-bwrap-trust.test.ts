import assert from 'node:assert/strict';
import { renameSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { CliAdapter } from '../src/cli-adapter.js';
import { loadConfig } from '../src/config.js';
import { detectBubblewrap, executeLinuxTest } from '../src/linux-executor.js';
import { BwrapMountHistory } from '../src/bwrap-mount-trust.js';
import { mockBwrapMounts } from './bwrap-mount-fixture.js';
import { MIGRATION_MARKER } from '../src/state-migration.js';
import { TaskManager } from '../src/task-manager.js';

const linux = { skip: process.platform !== 'linux' };

async function fixture(t: TestContext) {
  mockBwrapMounts(t);
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bwrap-trust-')));
  const originalPath = process.env.PATH;
  t.after(async () => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    await rm(root, { recursive: true, force: true });
  });
  const dir = async (name: string) => {
    const result = path.join(root, name);
    await mkdir(result);
    return result;
  };
  return { root, dir };
}

const mustNotProbe = () => assert.fail('an excluded or unverifiable candidate must not be probed');
const candidate = (directory: string) => path.join(directory, 'bwrap');

test('only genuine absence is missing; found but excluded or unverifiable candidates are distinct', linux, async t => {
  const { root, dir } = await fixture(t);
  const excluded = await dir('excluded');
  const alias = path.join(root, 'alias');
  await symlink(excluded, alias);
  const options = { env: { PATH: alias }, untrustedDirectories: [excluded], runner: mustNotProbe };
  assert.equal(detectBubblewrap(options).code, 'LINUX_BWRAP_MISSING', 'an excluded PATH directory need not contain a candidate');
  // An ordinary existing file is sufficient evidence of a rejected candidate.
  await writeFile(candidate(excluded), '', { mode: 0o600 });
  assert.equal(detectBubblewrap(options).code, 'LINUX_BWRAP_UNTRUSTED');

  const unknown = await dir('unknown');
  await symlink(path.join(root, 'missing-target'), candidate(unknown));
  assert.equal(detectBubblewrap({ ...options, env: { PATH: unknown } }).code, 'LINUX_BWRAP_IDENTITY_UNVERIFIED');
  await rm(candidate(unknown));
  assert.equal(detectBubblewrap({ ...options, env: { PATH: unknown } }).code, 'LINUX_BWRAP_MISSING');
});

test('a PATH directory alias is excluded even when the candidate points back outside', linux, async t => {
  const { root, dir } = await fixture(t);
  const excluded = await dir('excluded');
  const eligible = await dir('eligible');
  await writeFile(candidate(eligible), '', { mode: 0o700 });
  await symlink(candidate(eligible), candidate(excluded));
  const alias = path.join(root, 'alias');
  await symlink(excluded, alias);
  const options = { untrustedDirectories: [excluded], runner: mustNotProbe };
  assert.equal(detectBubblewrap({ ...options, env: { PATH: alias } }).code, 'LINUX_BWRAP_UNTRUSTED');

  const calls: string[] = [];
  const status = detectBubblewrap({ ...options, env: { PATH: [alias, eligible].join(path.delimiter) },
    runner: file => { calls.push(file); return { status: 0, signal: null }; } });
  assert.equal(status.available, true);
  assert.deepEqual(calls, Array<string>(3).fill(candidate(eligible)));
});

test('a changed candidate is refused before combining any later probe results', linux, async t => {
  const { root } = await fixture(t);
  const file = candidate(root);
  const replacement = path.join(root, 'replacement');
  await writeFile(file, '', { mode: 0o700 });
  await writeFile(replacement, '', { mode: 0o700 });
  const calls: string[] = [];
  const status = detectBubblewrap({ env: { PATH: root }, untrustedDirectories: [], runner: (_file, args) => {
    calls.push(args[0]!);
    if (calls.length === 1) renameSync(replacement, file);
    return { status: 0, signal: null };
  } });
  assert.deepEqual(calls, ['--version']);
  assert.equal(status.code, 'LINUX_BWRAP_IDENTITY_UNVERIFIED');
  assert.doesNotMatch(status.reason ?? '', /replacement|bwrap-trust-/);
});

test('candidate probe errors are not absence and retain a sanitized diagnostic', linux, async t => {
  const { root } = await fixture(t);
  await writeFile(candidate(root), '', { mode: 0o700 });
  const versionFailure = detectBubblewrap({ env: { PATH: root }, runner: () => ({
    status: 1, signal: null, stderr: 'Permission denied. Authorization: Bearer example-sensitive-value',
  }) });
  assert.equal(versionFailure.code, 'LINUX_BWRAP_PROBE_FAILED');
  assert.doesNotMatch(versionFailure.reason ?? '', /example-sensitive-value/);
  const basicFailure = detectBubblewrap({ env: { PATH: root }, runner: (_file, args) => args[0] === '--version'
    ? { status: 0, signal: null }
    : { status: 1, signal: null, stderr: 'bwrap: setting up uid map: Permission denied' } });
  assert.equal(basicFailure.code, 'LINUX_USER_NAMESPACES_BLOCKED');
});

test('automatic selection reevaluates trust without falling back for rejected candidates', linux, async t => {
  const { dir } = await fixture(t);
  const state = await dir('state');
  const empty = await dir('empty');
  process.env.PATH = empty;
  const config = loadConfig({ BRIDGE_STATE_DIRECTORY: state });
  const manager = new TaskManager(new CliAdapter(config), config);
  assert.equal(manager.testExecutorStatus().selected, 'agy');
  await writeFile(candidate(state), '', { mode: 0o600 });
  process.env.PATH = state;
  assert.deepEqual(manager.testExecutorStatus(), { selected: 'linux-bwrap', explicit: false,
    linuxBwrap: { available: false, code: 'LINUX_BWRAP_UNTRUSTED', reason: 'bwrap candidates are inside excluded directories' } });
  process.env.PATH = empty;
  assert.equal(manager.testExecutorStatus().selected, 'agy');
});

test('trust exclusions use all known storage paths without treating source or sibling names as private copies', linux, async t => {
  const { dir } = await fixture(t);
  const [state, migration, workspace, execution, copy, git, recordOnly, archiveCopy, archiveGit, preparing,
    pending, recovered, retainedGit, previous, quarantineRecord, quarantineProject, quarantineGit, source, unrelated] =
    await Promise.all(['state', 'origin', 'workspace', 'execution', 'copy', 'baseline-explicit', 'record-only', 'archive-copy',
      'archive-git', 'preparing-copy', 'pending-copy', 'recovered-copy', 'retained-git', 'previous-attempt',
      'quarantine-record', 'quarantine-project', 'quarantine-git', 'source', 'baseline-copy'].map(dir)) as
      [string, string, string, string, string, string, string, string, string, string, string, string, string, string,
        string, string, string, string, string];
  await writeFile(path.join(state, MIGRATION_MARKER), JSON.stringify({ version: 1, source: migration,
    completedAt: new Date().toISOString(), files: 0, bytes: 0, sha256: '0'.repeat(64), skipped: [], skippedTotal: 0 }));
  const config = loadConfig({ BRIDGE_STATE_DIRECTORY: state });
  const manager = new TaskManager(new CliAdapter(config), config, undefined, {
    linuxBwrapDetection: { available: false, code: 'LINUX_BWRAP_MISSING' },
  });
  type ProjectFixture = { copyDirectory: string; gitDirectory: string; sourceDirectory?: string; workspaceStateDirectory?: string;
    executionStateDirectory?: string; archiveSha256?: string };
  const stateFixtures = manager as unknown as {
    tasks: Map<string, { record: { status: string; copyDirectory?: string }; project?: ProjectFixture; bwrapExcludedDirectories?: string[] }>;
  };
  stateFixtures.tasks.set('active', { record: { status: 'running' },
    project: { copyDirectory: copy, gitDirectory: git, sourceDirectory: source, workspaceStateDirectory: workspace, executionStateDirectory: execution } });
  stateFixtures.tasks.set('record-only', { record: { status: 'failed', copyDirectory: recordOnly } });
  stateFixtures.tasks.set('archive', { record: { status: 'completed' },
    project: { copyDirectory: archiveCopy, gitDirectory: archiveGit, archiveSha256: '0'.repeat(64) } });
  stateFixtures.tasks.set('pending', { record: { status: 'queued', copyDirectory: pending } });
  stateFixtures.tasks.set('preparation', { record: { status: 'starting' }, project: { copyDirectory: preparing, gitDirectory: retainedGit } });
  stateFixtures.tasks.set('recovered', { record: { status: 'failed' }, project: { copyDirectory: recovered, gitDirectory: retainedGit } });
  stateFixtures.tasks.set('retry', { record: { status: 'running' }, bwrapExcludedDirectories: [previous] });
  await writeFile(path.join(state, 'bbbbbbbb-0000-4000-8000-bbbbbbbbbbbb.json'), JSON.stringify({
    record: { copyDirectory: quarantineRecord }, project: { copyDirectory: quarantineProject, gitDirectory: quarantineGit },
  }));

  const exclusions = manager['linuxBwrapExclusions']();
  assert.deepEqual(new Set(exclusions), new Set([state, migration, workspace, execution, copy, git, recordOnly, archiveCopy,
    archiveGit, preparing, pending, recovered, retainedGit, previous, quarantineRecord, quarantineProject, quarantineGit]));
  assert.ok(!exclusions?.includes(source) && !exclusions?.includes(unrelated));
  await writeFile(path.join(state, 'cccccccc-0000-4000-8000-cccccccccccc.json'), '{');
  assert.equal(manager['linuxBwrapExclusions'](), undefined);
});

test('launch refuses both the explicit baseline and an earlier attempt’s snapshot', linux, async t => {
  const { root, dir } = await fixture(t);
  const [git, earlier] = await Promise.all([dir('non-derived-baseline'), dir('earlier-copy')]);
  const copy = path.join(root, 'missing-copy');
  const options = { timeoutSeconds: 1, stateDirectory: path.join(root, 'state'), gitDirectory: git,
    bwrapExcludedDirectories: [earlier] };
  const command = { executable: '/usr/bin/true', args: [] };

  for (const directory of [git, earlier]) {
    // Supplied detection exercises the launch guard, not discovery. The
    // absent copy ensures this assertion never launches a workload.
    await writeFile(candidate(directory), '', { mode: 0o700 });
    await assert.rejects(executeLinuxTest(command, copy, {
      ...options, detection: { available: true, path: candidate(directory) },
    }), { code: 'LINUX_BWRAP_UNTRUSTED' });
  }
});

test('a later attempt retains the scope learned by an earlier attempt after quarantine changes', linux, async t => {
  const { root, dir } = await fixture(t);
  const [state, retired, baseline, newBaseline] = await Promise.all(
    [dir('state'), dir('retained-legacy'), dir('baseline'), dir('new-baseline')]);
  await writeFile(candidate(retired), '', { mode: 0o700 });
  const config = loadConfig({ BRIDGE_STATE_DIRECTORY: state, BRIDGE_TEST_EXECUTOR: 'linux-bwrap' });
  const manager = new TaskManager(new CliAdapter(config), config, undefined, {
    linuxBwrapDetection: { available: true, path: candidate(retired) },
  });
  const copy = path.join(root, 'missing-copy');
  const source = path.join(root, 'source');
  const attemptTask = {
    record: { workingDirectory: source, mode: 'write' },
    project: { copyDirectory: copy, gitDirectory: baseline },
    bwrapExcludedDirectories: [copy, baseline],
    bwrapMountHistory: new BwrapMountHistory(),
  };
  const request: Parameters<TaskManager['executeLocalCommand']>[1] = {
    backend: 'linux-bwrap', executable: '/usr/bin/true', args: [],
    expectedSha256: '0'.repeat(64), policySha256: '0'.repeat(64), maxAttempts: 2,
    sandbox: { network: false, childProcesses: true, readPaths: [], writePaths: [], maxOutputChars: 1024 },
  };
  const quarantine = path.join(state, 'aaaaaaaa-0000-4000-8000-aaaaaaaaaaaa.json');
  await writeFile(quarantine, JSON.stringify({ record: {}, project: { copyDirectory: copy, gitDirectory: retired } }));
  const run = () => manager['executeLocalCommand'](
    attemptTask as unknown as Parameters<TaskManager['executeLocalCommand']>[0], request, 1, Date.now() + 1000);
  await assert.rejects(run(), { message: /excluded directory/ });
  await rm(quarantine);
  attemptTask.project = { copyDirectory: path.join(root, 'new-missing-copy'), gitDirectory: newBaseline };
  await assert.rejects(run(), { code: 'LINUX_BWRAP_UNTRUSTED' });
  assert.ok(attemptTask.bwrapExcludedDirectories.includes(retired));
  assert.ok(attemptTask.bwrapExcludedDirectories.includes(newBaseline));
});
