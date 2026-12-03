import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { writeProject } from './matrix.mjs';
import { detectBubblewrap, executeLinuxTest } from '../../dist/src/linux-executor.js';

assert.equal(process.platform, 'linux');
assert.notEqual(process.getuid(), 0, 'Use an ordinary WSL user');
const release = await readFile('/proc/sys/kernel/osrelease', 'utf8');
assert.match(release, /WSL2/i, 'WSL2 required');
const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'black-gravity-wsl-study-')));
process.env.TMPDIR = directory;
const copy = await mkdtemp(path.join(directory, 'black-gravity-copy-'));
const outside = path.join(directory, 'outside.txt');
const detection = detectBubblewrap({ untrustedDirectory: copy });
const report = { alternative: 'E', release: release.trim(), node: process.version, uv: process.versions.uv, detection, rows: [] };
const save = () => writeFile(path.join(directory, 'report.json'), JSON.stringify(report, null, 2) + '\n');
console.log(`Report: ${path.join(directory, 'report.json')}`);
await save();
if (!detection.available) throw Error(detection.reason);
await writeFile(outside, 'outside canary');
await writeProject(copy, false, path.dirname(fileURLToPath(import.meta.url)));
const server = net.createServer(socket => socket.destroy());
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});
const port = String(server.address().port);

async function row(project, action) {
  const start = performance.now();
  let result;
  try { result = await action(); }
  catch (error) { result = { outcome: 'failed', error: { code: error.code, message: error.message } }; }
  report.rows.push({ project, ms: Math.round(performance.now() - start), ...result });
  await save();
}

function sandbox(args, network = false, timeoutSeconds = 20) {
  return executeLinuxTest({ executable: process.execPath, args }, copy, {
    detection, timeoutSeconds, stateDirectory: path.join(directory, 'state'),
    sandbox: { readPaths: [], writePaths: [], network, childProcesses: true, maxOutputChars: 12000 },
  });
}

try {
  await row('host-canary', async () => {
    // Asynchronous execution lets the same process service the control listener.
    const result = await promisify(execFile)(process.execPath, ['./protections.cjs', outside, '127.0.0.1', port, 'allowed'],
      { cwd: copy, timeout: 10000 });
    return { ...result, outcome: result.stdout.includes('"operation":"network","result":"allowed"') ? 'passed' : 'failed' };
  });
  for (const network of [false, true]) {
    await row(network ? 'network-enabled-control' : 'denials-and-descendant-control', async () => {
      await rm(path.join(copy, 'child-ready.txt'), { force: true });
      const result = await sandbox(['./protections.cjs', outside, '127.0.0.1', port, 'hidden'], network);
      const checks = {
        readDenied: /"operation":"outside-read","code":"(?:ENOENT|EACCES|EPERM)"/.test(result.output),
        writeDenied: /"operation":"outside-write","code":"(?:ENOENT|EACCES|EPERM|EROFS)"/.test(result.output),
        canaryUnchanged: await readFile(outside, 'utf8') === 'outside canary',
        insideWritable: result.output.includes('INSIDE_WRITE_OK'),
        childStarted: /LIVE_CHILD_PID=\d+/.test(result.output),
        processesReaped: result.processesReaped,
        networkObserved: result.output.split(/\r?\n/).find(line => line.includes('"operation":"network"')),
      };
      const networkMatches = network ? /"result":"allowed"/.test(checks.networkObserved ?? '')
        : /"code":"(?:ECONNREFUSED|EACCES|EPERM|ENETUNREACH)"/.test(checks.networkObserved ?? '');
      return { ...result, checks,
        outcome: result.exitCode === 0 && Object.entries(checks).filter(([key]) => key !== 'networkObserved')
          .every(([, value]) => value === true) && networkMatches ? 'passed' : 'failed-or-inconclusive' };
    });
  }
  await row('capture', async () => {
    const result = await sandbox(['./capture.cjs']);
    return { ...result, outcome: result.exitCode === 0 && result.processesReaped && result.output.includes('CAPTURE_OK') ? 'passed' : 'failed' };
  });
  await row('timeout', async () => {
    const result = await sandbox(['-e', "console.log('TIMEOUT_STARTED'); setInterval(() => {}, 1000)"], false, 4);
    return { ...result, outcome: result.processesReaped && result.output.includes('TIMEOUT_STARTED') &&
      /timed out/i.test(result.error ?? '') ? 'timeout-detected' : 'failed' };
  });
} finally {
  await new Promise(resolve => server.close(resolve));
}
