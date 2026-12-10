import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CliAdapter } from '../src/cli-adapter.js';
import { loadConfig } from '../src/config.js';
import {
  PROCESS_CLEANUP_MARKER_NAME, readProcessCleanupMarkerSync, removeProcessCleanupMarkerEntriesSync,
  removeProcessCleanupMarkerEntrySync, upsertProcessCleanupMarkerEntrySync, type ProcessCleanupMarkerEntry,
} from '../src/isolation.js';
import { readBootId } from '../src/process-tree.js';
import { TaskManager } from '../src/task-manager.js';

const spawnedAt = new Date().toISOString();
const legacyEntries = [
  { launchId: 'started', taskId: randomUUID(), provider: 'agy', containment: 'tracked', spawnedAt, pid: 10, start: '123' },
  { launchId: 'unidentified', taskId: randomUUID(), provider: 'linux-bwrap', containment: 'tracked', spawnedAt, pid: 11 },
  { launchId: 'contained', taskId: randomUUID(), provider: 'windows-lpac', containment: 'contained', spawnedAt },
  { launchId: 'none', taskId: randomUUID(), provider: 'opencode', containment: 'none', spawnedAt },
  { launchId: 'legacy', taskId: randomUUID(), provider: 'agy', spawnedAt, pid: 12 },
] as const satisfies readonly ProcessCleanupMarkerEntry[];

test('existing providers ignore unknown fields when reading, rewriting and removing marker entries', async t => {
  const gitDirectory = await mkdtemp(path.join(os.tmpdir(), 'bg-cleanup-format-'));
  t.after(() => rm(gitDirectory, { recursive: true, force: true }));
  const project = { gitDirectory };
  const file = path.join(gitDirectory, PROCESS_CLEANUP_MARKER_NAME);
  const marker = (entries: readonly unknown[]) => ({ version: 1, entries });
  const extra = { otherField: ['legacy'], processContainerStorage: { arbitrary: 'ignored' } };

  assert.equal(readProcessCleanupMarkerSync(project), undefined);
  await writeFile(file, JSON.stringify(marker(legacyEntries.map(entry => ({ ...entry, ...extra })))));
  assert.deepEqual(readProcessCleanupMarkerSync(project), marker(legacyEntries));
  for (const entry of legacyEntries) {
    const incoming: ProcessCleanupMarkerEntry = { ...entry };
    Object.assign(incoming, extra);
    upsertProcessCleanupMarkerEntrySync(project, incoming);
  }
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), marker(legacyEntries));

  removeProcessCleanupMarkerEntriesSync(project, ['contained', 'legacy', 'absent']);
  const remaining = legacyEntries.filter(entry => entry.launchId !== 'contained' && entry.launchId !== 'legacy');
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), marker(remaining));
  for (const entry of remaining) removeProcessCleanupMarkerEntrySync(project, entry.launchId);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  assert.equal(readProcessCleanupMarkerSync(project), undefined);

  for (const raw of [
    '{', '{"version":2,"entries":[]}', '{"version":1,"entries":{}}',
    ...[null, { ...legacyEntries[0], launchId: '' }, { ...legacyEntries[0], spawnedAt: 'invalid' },
      { ...legacyEntries[0], pid: 0 }, { ...legacyEntries[0], start: '' },
      { ...legacyEntries[0], containment: 'unknown' }].map(entry => JSON.stringify(marker([legacyEntries[1], entry]))),
  ]) {
    await writeFile(file, raw);
    assert.throws(() => readProcessCleanupMarkerSync(project), { code: 'PROCESS_CLEANUP_UNVERIFIED' });
    assert.throws(() => upsertProcessCleanupMarkerEntrySync(project, legacyEntries[0]), { code: 'PROCESS_CLEANUP_UNVERIFIED' });
    assert.throws(() => removeProcessCleanupMarkerEntrySync(project, 'started'), { code: 'PROCESS_CLEANUP_UNVERIFIED' });
    assert.equal(await readFile(file, 'utf8'), raw);
  }
  await rm(file);
  await mkdir(file);
  assert.throws(() => readProcessCleanupMarkerSync(project), { code: 'PROCESS_CLEANUP_UNVERIFIED' });
});

test('ProcessContainer markers round-trip signed directory identifiers and reject invalid entries before writing', async t => {
  const gitDirectory = await mkdtemp(path.join(os.tmpdir(), 'bg-cleanup-format-'));
  t.after(() => rm(gitDirectory, { recursive: true, force: true }));
  const project = { gitDirectory };
  const scratch = { directory: path.join(gitDirectory, 'black-gravity-scratch-test'),
    dev: '-1', ino: '-9223372036854775808', birthtimeNs: '123' };
  const entry = { ...legacyEntries[0], provider: 'windows-processcontainer', processContainerStorage: {
    scratch, log: { ...scratch, directory: path.join(gitDirectory, 'black-gravity-mxc-test') },
  } };
  const file = path.join(gitDirectory, PROCESS_CLEANUP_MARKER_NAME);
  for (const processContainerStorage of [undefined, { ...entry.processContainerStorage, scratch: { ...scratch, ino: 'invalid' } }]) {
    assert.throws(() => upsertProcessCleanupMarkerEntrySync(project, { ...entry, processContainerStorage }), { code: 'PROCESS_CLEANUP_UNVERIFIED' });
    await assert.rejects(readFile(file), { code: 'ENOENT' });
  }
  upsertProcessCleanupMarkerEntrySync(project, entry);
  assert.deepEqual(readProcessCleanupMarkerSync(project), { version: 1, entries: [entry] });
  removeProcessCleanupMarkerEntrySync(project, entry.launchId);
  assert.equal(readProcessCleanupMarkerSync(project), undefined);
});

test('TaskManager release reconciles legacy markers by identity and retains a mixed marker until every entry is confirmed', async t => {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'bg-cleanup-release-'));
  const config = loadConfig({ BRIDGE_STATE_DIRECTORY: path.join(root, 'state'), BRIDGE_TEST_EXECUTOR: 'agy' });
  const tasks = new TaskManager(new CliAdapter(config), config);
  t.after(async () => {
    await tasks.shutdown();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const manager = tasks as unknown as {
    confirmRootCleanupForRelease(project: { gitDirectory: string; copyDirectory: string }): Promise<unknown>;
  };
  const project = { gitDirectory: root, copyDirectory: path.join(root, 'copy') };
  const exited = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  assert.ifError(exited.error);
  assert.equal(exited.status, 0);
  assert.ok(exited.pid > 1);
  const identified = {
    ...legacyEntries[0], pid: exited.pid,
    start: process.platform === 'linux' ? `${readBootId()}:1` : String(Date.now()),
  };
  const unidentified = { ...legacyEntries[1], pid: exited.pid };
  const legacy = { ...legacyEntries[4], pid: exited.pid };
  for (const entry of [identified, unidentified, legacy]) upsertProcessCleanupMarkerEntrySync(project, entry);

  const blockingEntries = [
    legacyEntries[2], legacyEntries[3],
    { ...unidentified, launchId: 'live', taskId: randomUUID(), pid: process.pid },
    { ...unidentified, launchId: 'no-pid', taskId: randomUUID(), pid: undefined },
  ];
  for (const entry of blockingEntries) {
    upsertProcessCleanupMarkerEntrySync(project, entry);
    const marker = readProcessCleanupMarkerSync(project);
    assert.deepEqual(await manager.confirmRootCleanupForRelease(project),
      { confirmed: false, blockingTaskIds: [entry.taskId] });
    assert.deepEqual(readProcessCleanupMarkerSync(project), marker);
    removeProcessCleanupMarkerEntrySync(project, entry.launchId);
  }
  assert.deepEqual(await manager.confirmRootCleanupForRelease(project), { confirmed: true });
  assert.equal(readProcessCleanupMarkerSync(project), undefined);
});
