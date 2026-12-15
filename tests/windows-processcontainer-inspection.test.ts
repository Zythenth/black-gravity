import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectWindows } from '../src/windows-processcontainer.js';

const root = 'D:\\Windows';
const input = { node: 'D:\\fixture\\node.exe', architecture: true };
const start = 'BG_MXC_INSPECT_PHASE start\r\n';
const authenticode = 'BG_MXC_INSPECT_PHASE authenticode\r\n';

test('System Node inspection strips only phase markers on success', async () => {
  for (const result of ['v24.0.0', 'unsigned', 'unsupported', 'architecture-unverified']) {
    assert.equal(await inspectWindows(root, input, undefined, async (_file, args) => {
      assert.deepEqual(args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-EncodedCommand']);
      const script = Buffer.from(args[3]!, 'base64').toString('utf16le');
      assert.deepEqual([...script.matchAll(/WriteLine\('BG_MXC_INSPECT_PHASE (\w+)'\)/g)].map(match => match[1]),
        ['start', 'cim', 'authenticode', 'version']);
      return { stdout: start + authenticode + result + '\r\n' };
    }), result);
  }

  for (const otherInput of [{ listProcesses: true } as const, { orphanLogArgument: 'fixture' }]) {
    assert.equal(await inspectWindows(root, otherInput, undefined, async () => ({ stdout: start + 'sample' })),
      start + 'sample');
  }
});

test('A failed Node inspection reports only the last valid phase and elapsed time', async () => {
  const stdout = start + authenticode + 'BG_MXC_INSPECT_PHASE version private-token\r\nv24.0.0\r\nD:\\private';
  await assert.rejects(inspectWindows(root, input, undefined, async () => {
    throw Object.assign(new Error('private command and output'), { killed: true, signal: 'SIGTERM', stdout });
  }), {
    code: 'WINDOWS_PROCESSCONTAINER_NODE_UNAVAILABLE',
    message: /^Windows PowerShell timed out while verifying system Node\.js \[inspect: phase=authenticode elapsedMs=\d+\]$/,
  });

  await assert.rejects(inspectWindows(root, input, undefined, async () => {
    throw Object.assign(new Error('private command and output'), { stdout: 'BG_MXC_INSPECT_PHASE other\r\nunsigned' });
  }), {
    code: 'WINDOWS_PROCESSCONTAINER_NODE_UNAVAILABLE',
    message: /^Could not verify system Node\.js; check Windows PowerShell and the Node\.js installation \[inspect: elapsedMs=\d+\]$/,
  });
});
