import assert from 'node:assert/strict';
import { execFile, type ExecFileException } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

test('Windows PowerShell stdout survives execFile timeout', {
  skip: process.platform !== 'win32' && 'Requires Windows PowerShell',
  timeout: 40_000,
}, async () => {
  const root = process.env.SystemRoot || 'C:\\Windows';
  const cwd = path.win32.join(root, 'System32');
  const executable = path.win32.join(cwd, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = "[Console]::WriteLine('BG_MXC_INSPECT_PHASE start'); Start-Sleep -Seconds 60";
  await assert.rejects(promisify(execFile)(executable,
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { cwd, encoding: 'utf8', windowsHide: true, timeout: 10_000, maxBuffer: 8192 }), (error: unknown) => {
    assert.ok(error instanceof Error);
    const failure = error as ExecFileException & { stdout: string };
    assert.equal(failure.killed, true);
    assert.match(failure.stdout, /^BG_MXC_INSPECT_PHASE start\r?$/m);
    return true;
  }, 'Expected execFile to time out while Windows PowerShell was still sleeping');
});
