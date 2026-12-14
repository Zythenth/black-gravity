import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { channel, tracingChannel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import path from 'node:path';
import { test } from 'node:test';
import { listProcessIdentities, type ProcessIdentity } from '../src/process-tree.js';
import { processContainerExecutor } from '../src/windows-processcontainer.js';

async function checkListing(list: () => Promise<ProcessIdentity[]>, child: ChildProcess, childPid: number): Promise<void> {
  const launches = new Map<ChildProcess, string[]>();
  const onSpawn = (message: unknown) => {
    const spawned = (message as { process?: ChildProcess } | undefined)?.process;
    if (!spawned || spawned === child) return;
    queueMicrotask(() => {
      if (typeof spawned.spawnfile !== 'string' || path.win32.basename(spawned.spawnfile).toLowerCase() !== 'powershell.exe' ||
          launches.has(spawned)) return;
      const stdout: string[] = [];
      launches.set(spawned, stdout);
      spawned.stdout?.on('data', (chunk: Buffer | string) => stdout.push(String(chunk)));
    });
  };
  const channels = [channel('child_process'), tracingChannel('child_process.spawn').end];
  for (const events of channels) events.subscribe(onSpawn);
  let processes: ProcessIdentity[];
  try {
    processes = await list();
  } finally {
    for (const events of channels) events.unsubscribe(onSpawn);
  }

  assert.equal(launches.size, 1, 'expected one listing PowerShell');
  const [launch] = launches;
  assert.ok(launch);
  const [observer, stdout] = launch;
  const pid = observer.pid;
  assert.ok(pid, 'listing PowerShell did not spawn');
  assert.equal(processes.find(proc => proc.pid === pid), undefined, `PowerShell observer ${pid} appears in its own listing`);

  const report = /^observer (\d+) (\d+)\r?$/m.exec(stdout.join(''));
  assert.ok(report, 'listing PowerShell did not report its creation time');
  assert.equal(Number(report[1]), pid);
  const createdAt = Number(BigInt(report[2]!) / 10000n - 11644473600000n);
  assert.equal(processes.find(proc => proc.parentPid === pid && Number(proc.start) > createdAt), undefined,
    `a helper of PowerShell observer ${pid} appears in the listing`);
  assert.equal(processes.find(proc => proc.pid === childPid)?.parentPid, process.pid, 'the live child must remain listed');
  assert.ok(processes.some(proc => proc.pid === process.pid), 'the test process must remain listed');
}

test('Windows listings exclude their own PowerShell without hiding a live child', { skip: process.platform !== 'win32' }, async t => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  try {
    await once(child, 'spawn');
    const pid = child.pid;
    assert.ok(pid);
    assert.doesNotThrow(() => process.kill(pid, 0));

    await t.test('generic process identities', () => checkListing(listProcessIdentities, child, pid));
    await t.test('ProcessContainer identities', () => checkListing(processContainerExecutor.listIdentities, child, pid));
  } finally {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  }
});
