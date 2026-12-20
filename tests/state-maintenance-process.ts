import assert from 'node:assert/strict';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';

import { TaskManager } from '../src/task-manager.js';
import { CliAdapter } from '../src/cli-adapter.js';
import { loadConfig } from '../src/config.js';
const [state = '', temp = ''] = process.argv.slice(2);
assert.equal(path.basename(state), 'state');
assert.ok(path.basename(path.dirname(state)).startsWith('bg-capacity-'));
assert.ok(path.isAbsolute(state));
assert.equal(path.join(path.dirname(state), 'maintenance-temp'), temp);
assert.equal(path.relative(temp, os.tmpdir()), '');
const config = loadConfig({ BRIDGE_STATE_DIRECTORY: state });
const tasks = new TaskManager(new CliAdapter(config), config, undefined, { linuxBwrapDetection: { available: false } });
const observe = tasks as unknown as { recoverPendingProcessContainers(): Promise<void> };
const real = observe.recoverPendingProcessContainers.bind(tasks);
observe.recoverPendingProcessContainers = async () => {
  const release = once(process, 'message');
  process.send!({ stage: 'inside', temp: os.tmpdir() });
  const [message] = await release;
  assert.equal(message, 'release');
  await real();
};
await tasks.maintain();
await tasks.shutdown();
process.disconnect!();
