import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test, { type TestContext } from 'node:test';
import { CliAdapter } from '../src/cli-adapter.js';
import { loadConfig } from '../src/config.js';
import { recordedProcessStart, taskOwnerExitProven } from '../src/process-tree.js';
import { TaskManager } from '../src/task-manager.js';

function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'bg-task-owner-'));
  const config = loadConfig({ BRIDGE_STATE_DIRECTORY: root, AGY_PATH: process.execPath, BRIDGE_TEST_EXECUTOR: 'agy' });
  const managers: TaskManager[] = [];
  t.after(async () => {
    for (const manager of managers) await manager.shutdown();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    manager: () => {
      const value = new TaskManager(new CliAdapter(config), config);
      managers.push(value);
      return value;
    },
    seed: (status: 'running' | 'completed', owner: object) => {
      const id = randomUUID();
      const file = path.join(root, id + '.json');
      const createdAt = new Date().toISOString();
      const task = { prompt: 'fixture', workingDirectory: root };
      const bytes = JSON.stringify({
        version: 1, ownerId: randomUUID(), redacted: true, ...owner,
        cursor: 0, events: [], options: task,
        record: { taskId: id, status, createdAt, ...task },
      });
      writeFileSync(file, bytes);
      return { id, file, bytes };
    },
  };
}

test('sharing a PID does not authorize a second TaskManager to write past a live task owner', t => {
  const f = fixture(t);
  f.manager();
  const samePid = f.seed('completed', { ownerPid: process.pid });
  const second = f.manager();
  assert.equal(second.status(samePid.id).status, 'completed');
  assert.throws(() => second.setDeliveryMode(samePid.id, 'messages'), { code: 'TASK_OWNED_BY_OTHER_SERVER' });
  assert.equal(readFileSync(samePid.file, 'utf8'), samePid.bytes);
});

test('Windows owner checks use signal zero and recheck absence instead of trusting a reused PID', t => {
  const owner = { ownerPid: process.pid + 1 };
  let errorCode: string | undefined = 'ESRCH';
  const probe = t.mock.method(process, 'kill', (pid: number, signal?: NodeJS.Signals | number) => {
    assert.equal(pid, owner.ownerPid);
    assert.equal(signal, 0);
    if (errorCode) throw Object.assign(new Error('fake Windows process query failure'), { code: errorCode });
    return true;
  });
  assert.equal(taskOwnerExitProven(owner, 'win32'), true);
  errorCode = undefined;
  assert.equal(taskOwnerExitProven(owner, 'win32'), false);
  errorCode = 'EPERM';
  assert.equal(taskOwnerExitProven(owner, 'win32'), false);
  errorCode = 'EACCES';
  assert.equal(taskOwnerExitProven(owner, 'win32'), false);
  assert.equal(taskOwnerExitProven({ ownerPid: process.pid }, 'win32'), false);
  assert.equal(taskOwnerExitProven({ ownerPid: 0x80000000 }, 'win32'), false);
  assert.equal(probe.mock.callCount(), 4);
});

test('only a provable owner exit recovers a Linux snapshot, including PID reuse, ambiguity and namespaces', { skip: process.platform !== 'linux' }, t => {
  const current = recordedProcessStart(process.pid);
  assert.match(current ?? '', /^[0-9a-f-]+:\d+$/);
  const namespace = readlinkSync('/proc/self/ns/pid');
  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  assert.ok(child.pid > 0 && child.status === 0);
  const [boot, ticks] = current!.split(':');
  const f = fixture(t);
  f.manager();
  const preserved = [
    f.seed('running', { ownerPid: process.pid, ownerStart: current, ownerPidNamespace: namespace }),
    f.seed('running', { ownerPid: child.pid, ownerStart: 'boot-unavailable', ownerPidNamespace: namespace }),
    f.seed('running', { ownerPid: child.pid, ownerStart: current, ownerPidNamespace: 'pid:[0]' }),
  ];
  const recovered = [
    f.seed('running', { ownerPid: child.pid, ownerStart: current, ownerPidNamespace: namespace }),
    f.seed('running', { ownerPid: process.pid, ownerStart: `${boot}:${BigInt(ticks!) + 1n}`, ownerPidNamespace: namespace }),
    f.seed('running', { ownerPid: process.pid, ownerStart: '00000000-0000-4000-8000-000000000001:1' }),
  ];
  const second = f.manager();
  for (const item of preserved) {
    assert.equal(second.status(item.id).status, 'running');
    assert.equal(readFileSync(item.file, 'utf8'), item.bytes);
  }
  for (const item of recovered) {
    assert.equal(second.status(item.id).error?.code, 'SERVER_RESTARTED');
    assert.notEqual(readFileSync(item.file, 'utf8'), item.bytes);
  }
});
