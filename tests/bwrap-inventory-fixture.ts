import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import type { TestContext } from 'node:test';
import type { StateStore, StoredTask } from '../src/state-store.js';

export function retainedSnapshot(taskId: string, workingDirectory: string, copyDirectory?: string): StoredTask {
  const options = { workingDirectory, prompt: 'retained inventory fixture', mode: 'read-only' as const };
  const createdAt = new Date().toISOString();
  return {
    ownerPid: process.pid, options, events: [], cursor: 0,
    record: { ...options, taskId, copyDirectory, createdAt, completedAt: createdAt, status: 'completed' },
  };
}

export function onInventoryOpen(t: TestContext, beforeOpen: (file: string) => void) {
  const { openSync, constants } = fs;
  const inventoryFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const mock = t.mock.method(fs, 'openSync', (...args: Parameters<typeof openSync>) => {
    if (typeof args[0] === 'string' && args[1] === inventoryFlags) beforeOpen(args[0]);
    return openSync(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
}

export function cycleMaintenanceLock(store: StateStore, directory: string) {
  const before = fs.statSync(directory, { bigint: true });
  store.acquire('maintenance')();
  const after = fs.statSync(directory, { bigint: true });
  // A coarse filesystem clock can give the create and unlink the old timestamp.
  if (before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs) {
    fs.utimesSync(directory, after.atime, Number(after.mtimeNs / 1_000_000_000n) - 1);
  }
}
