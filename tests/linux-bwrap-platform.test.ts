import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import test, { type TestContext } from 'node:test';
import { executeLinuxTest } from '../src/linux-executor.js';

const command = { executable: 'node', args: ['--version'] };
const copy = String.raw`C:\workspace\copy`;

function denySubprocesses(t: TestContext) {
  const unexpected = () => { throw new Error('unexpected subprocess'); };
  const launch = t.mock.method(childProcess, 'spawn', unexpected);
  const probe = t.mock.method(childProcess, 'spawnSync', unexpected);
  syncBuiltinESMExports();
  t.after(() => {
    const calls = [launch.mock.callCount(), probe.mock.callCount()];
    launch.mock.restore();
    probe.mock.restore();
    syncBuiltinESMExports();
    assert.deepEqual(calls, [0, 0]);
  });
}

test('a terminal Bubblewrap refusal requires no Linux path or mount evidence', async t => {
  denySubprocesses(t);
  const inventory = t.mock.fn(() => undefined);
  await assert.rejects(executeLinuxTest(command, copy, {
    timeoutSeconds: 1, collectBwrapExclusions: inventory,
    detection: { available: false, code: 'LINUX_USER_NAMESPACES_BLOCKED', reason: 'already unavailable' },
  }), { code: 'LINUX_USER_NAMESPACES_BLOCKED', message: 'already unavailable' });
  assert.equal(inventory.mock.callCount(), 0);
});

test('an injected positive detection cannot launch Bubblewrap on an unsupported platform', async t => {
  denySubprocesses(t);
  t.mock.property(process, 'platform', 'win32');
  const inventory = t.mock.fn(() => undefined);
  await assert.rejects(executeLinuxTest(command, copy, {
    timeoutSeconds: 1, collectBwrapExclusions: inventory,
    detection: { available: true, path: process.execPath },
  }), { code: 'LINUX_BWRAP_MISSING', message: 'unsupported-platform' });
  assert.equal(inventory.mock.callCount(), 0);
});

test('a positive detection on Linux still requires complete exclusions', { skip: process.platform !== 'linux' }, async t => {
  denySubprocesses(t);
  const inventory = t.mock.fn(() => undefined);
  await assert.rejects(executeLinuxTest(command, copy, {
    timeoutSeconds: 1, collectBwrapExclusions: inventory,
    detection: { available: true, path: process.execPath },
  }), { code: 'LINUX_BWRAP_EXCLUSIONS_UNVERIFIED' });
  assert.equal(inventory.mock.callCount(), 1);
});
