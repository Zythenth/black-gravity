import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { successOutputSchemas } from '../src/output-schemas.js';
import { taskOwnerExitProven } from '../src/process-tree.js';
import { StateStore } from '../src/state-store.js';

async function observe<T>(read: () => T | undefined, message: string): Promise<T> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    assert.ok(Date.now() < deadline, message);
    await delay(25);
  }
}

test('three bridge servers share state with independent copies and a single adopter after exit', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bg-shared-servers-'));
  const stateDirectory = path.join(root, 'state');
  const clients = new Set<Client>();
  t.after(async () => {
    await Promise.all([...clients].map(client => client.close()));
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  async function connect(index: number) {
    const workingDirectory = path.join(root, `project-${index}`);
    execFileSync('git', ['init', '--quiet', workingDirectory]);
    await writeFile(path.join(workingDirectory, 'source.txt'), `project ${index}`);
    const client = new Client({ name: `shared-state-${index}`, version: '1' });
    clients.add(client);
    const transport = new StdioClientTransport({
      command: process.execPath, args: [fileURLToPath(new URL('./mcp-fixture.js', import.meta.url))], stderr: 'pipe',
      env: {
        ...process.env as Record<string, string>,
        BRIDGE_STATE_DIRECTORY: stateDirectory, BRIDGE_TOOL_PROFILE: 'full', MAX_RETAINED_TASKS: '12',
      },
    });
    let stderr = '';
    transport.stderr?.on('data', chunk => { stderr += String(chunk); });
    await client.connect(transport);
    const pid = transport.pid;
    assert.ok(pid);
    async function request(name: string, args: Record<string, unknown>) {
      return client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
    }
    return {
      client, pid, workingDirectory, request,
      diagnostics: () => stderr.split('\n').slice(0, -1).filter(line => line.includes('"type":"task.ownership-refused"')).map(line => JSON.parse(line)),
      async call(name: string, args: Record<string, unknown>) {
        const result = await request(name, args);
        assert.equal(result.isError, undefined, `${name}: ${JSON.stringify(result.structuredContent)}`);
        return result.structuredContent;
      },
    };
  }

  const servers = await Promise.all([1, 2, 3].map(connect));
  assert.equal(new Set(servers.map(server => server.pid)).size, 3);
  const store = new StateStore(stateDirectory);
  const snapshot = (taskId: string) => path.join(stateDirectory, `${taskId}.json`);
  async function completed(server: typeof servers[number], taskId: string) {
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      const waited = successOutputSchemas.black_gravity_wait.parse(await server.call('black_gravity_wait', { taskId, timeoutSeconds: 30 }));
      if (waited.ready) {
        const { task } = successOutputSchemas.black_gravity_status.parse(await server.call('black_gravity_status', { taskId }));
        assert.equal(task.status, 'completed', JSON.stringify(task.error));
        assert.equal(store.readTaskOwner(taskId)?.ownerPid, server.pid);
        return task;
      }
    }
    assert.fail(`Timed out waiting for task ${taskId}`);
  }
  // The registry serializes admission. Waits and execution can overlap across roots.
  const first: string[] = [];
  for (const server of servers) {
    const { task } = successOutputSchemas.black_gravity_dispatch.parse(await server.call('black_gravity_dispatch', {
      provider: 'agy', prompt: 'write:test', workingDirectory: server.workingDirectory,
    }));
    first.push(task.taskId);
  }
  const originals = await Promise.all(first.map((taskId, index) => completed(servers[index]!, taskId)));
  assert.equal(new Set(originals.map(task => task.copyDirectory)).size, 3);

  const resumed: string[] = [];
  for (const [index, server] of servers.entries()) {
    const { task } = successOutputSchemas.black_gravity_resume.parse(await server.call('black_gravity_resume', {
      taskId: originals[index]!.taskId, workingDirectory: server.workingDirectory, prompt: 'consult:resume',
    }));
    resumed.push(task.taskId);
  }

  const tested: string[] = [];
  for (const [index, task] of (await Promise.all(resumed.map((taskId, index) => completed(servers[index]!, taskId)))).entries()) {
    const server = servers[index]!;
    assert.equal(task.copyDirectory, originals[index]!.copyDirectory);
    const preview = successOutputSchemas.black_gravity_preview.parse(await server.call('black_gravity_preview', { taskId: task.taskId }));
    const { task: queued } = successOutputSchemas.black_gravity_test.parse(await server.call('black_gravity_test', {
      taskId: task.taskId, expectedSha256: preview.sha256,
      command: { executable: process.execPath, args: ['-e', `if (require('node:fs').readFileSync('source.txt', 'utf8') !== 'project ${index + 1}') process.exit(1)`] },
    }));
    tested.push(queued.taskId);
  }
  const finished = await Promise.all(tested.map((taskId, index) => completed(servers[index]!, taskId)));
  for (const [index, task] of finished.entries()) {
    const preview = successOutputSchemas.black_gravity_preview.parse(await servers[index]!.call('black_gravity_preview', { taskId: task.taskId }));
    assert.ok(preview.files.some(file => file.path === 'BLACK_GRAVITY_TEST.md'));
    assert.equal(preview.tests.at(-1)?.source, 'agy-tool');
    assert.equal(preview.tests.at(-1)?.exitCode, 0);
    assert.equal(preview.tests.at(-1)?.stale, false);
  }

  const [owner, ...contenders] = servers;
  const taskId = resumed[0]!;
  const originalOwner = store.readTaskOwner(taskId);
  assert.ok(owner && originalOwner);
  const archived = successOutputSchemas.black_gravity_preview.parse(await owner.call('black_gravity_preview', { taskId }));
  const legacyTaskId = randomUUID();
  const legacyOptions = { prompt: 'legacy retained record', workingDirectory: owner.workingDirectory };
  const legacyBytes = JSON.stringify({
    version: 1, ownerPid: owner.pid, cursor: 0, events: [], options: legacyOptions,
    record: { ...legacyOptions, taskId: legacyTaskId, status: 'completed', createdAt: new Date().toISOString() },
  }, null, 2);
  await writeFile(snapshot(legacyTaskId), legacyBytes);

  const update = (server: typeof servers[number]) =>
    server.request('black_gravity_record_test', { taskId, expectedSha256: archived.sha256, command: 'observed outside the bridge', exitCode: 0 });
  const bytesBefore = await readFile(snapshot(taskId));
  const denied = await update(contenders[0]!);
  assert.equal(denied.isError, true);
  assert.equal((denied.structuredContent as { error: { code: string } }).error.code, 'TASK_OWNED_BY_OTHER_SERVER');
  assert.deepEqual(await readFile(snapshot(taskId)), bytesBefore);

  await owner.client.close();
  clients.delete(owner.client);
  await observe(() => taskOwnerExitProven(originalOwner) || undefined, `Exit of server ${owner.pid} could not be confirmed`);
  const attempts = await Promise.all(contenders.map(update));
  assert.equal(attempts.filter(result => !result.isError).length, 1, JSON.stringify(attempts));
  const winnerIndex = attempts.findIndex(result => !result.isError);
  const winner = contenders[winnerIndex]!;
  const loser = contenders[1 - winnerIndex]!;
  const adopted = store.readTaskOwner(taskId);
  assert.equal(adopted?.ownerPid, winner.pid);
  const adoptedBytes = await readFile(snapshot(taskId));
  const afterAdoption = successOutputSchemas.black_gravity_preview.parse(await winner.call('black_gravity_preview', { taskId }));
  assert.equal(afterAdoption.tests.filter(entry => entry.source === 'client-reported').length, 1);

  const refused = await loser.request('black_gravity_discard', { taskId });
  assert.equal(refused.isError, true);
  assert.equal((refused.structuredContent as { error: { code: string } }).error.code, 'TASK_OWNED_BY_OTHER_SERVER');
  const diagnostic = await observe(() => loser.diagnostics().find(entry => entry.observed?.ownerPid === winner.pid),
    'Missing ownership diagnostic for the new owner');
  const loserTask = finished[servers.indexOf(loser)]!;
  assert.equal(diagnostic.code, 'TASK_OWNED_BY_OTHER_SERVER');
  assert.deepEqual(diagnostic.expected, JSON.parse(JSON.stringify(store.readTaskOwner(loserTask.taskId))));
  assert.deepEqual(diagnostic.observed, JSON.parse(JSON.stringify(adopted)));
  assert.deepEqual(Object.keys(diagnostic).sort(), ['code', 'expected', 'observed', 'type']);
  assert.deepEqual(await readFile(snapshot(taskId)), adoptedBytes);
  const legacy = successOutputSchemas.black_gravity_status.parse(await loser.call('black_gravity_status', { taskId: legacyTaskId }));
  assert.equal(legacy.task.status, 'completed');
  assert.equal(await readFile(snapshot(legacyTaskId), 'utf8'), legacyBytes);
  assert.equal(await readFile(path.join(finished[0]!.copyDirectory!, 'source.txt'), 'utf8'), 'project 1');
});
