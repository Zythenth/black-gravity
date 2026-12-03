import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

assert.equal(process.platform, 'win32');
const [sdkDirectory, image, imageTar] = process.argv.slice(2);
assert.ok(sdkDirectory, 'Provide the disposable directory containing @microsoft/mxc-sdk@1.1.0');
assert.equal(Boolean(image), Boolean(imageTar), 'Provide both the WSLC Node image name and its local tar, or neither');
const fixtures = path.dirname(fileURLToPath(import.meta.url));
const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'black-gravity-mxc-study-')));
process.env.TEMP = process.env.TMP = root;
const workingDirectory = path.join(root, 'work');
const outside = path.join(root, 'outside.txt');
const reportPath = path.join(root, 'report.json');
const sdkRoot = path.resolve(sdkDirectory, 'node_modules', '@microsoft', 'mxc-sdk');
const manifest = JSON.parse(await readFile(path.join(sdkRoot, 'package.json'), 'utf8'));
assert.equal(manifest.version, '1.1.0');
const report = { sdk: manifest.version, os: os.release(), arch: process.arch, node: process.version,
  uv: process.versions.uv, started: new Date().toISOString(), rows: [] };
const save = () => writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const psQuote = value => "'" + value.replaceAll("'", "''") + "'";
const bin = path.join(sdkRoot, 'bin', process.arch === 'arm64' ? 'arm64' : 'x64');
const signatures = ['wxc-exec.exe', 'mxc_ffi.dll', 'wslcsdk.dll'].map(name => psQuote(path.join(bin, name))).join(',');
const ps = script => JSON.parse(execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
  Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', timeout: 30000, windowsHide: true }));
const errorData = error => ({ code: error.code, message: error.message, stack: error.stack });
console.log(`Report: ${reportPath}`);
await save();

try {
  report.host = ps(`
    $os = Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion'
    $admin = (New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    $sac = (Get-MpComputerStatus -ErrorAction SilentlyContinue).SmartAppControlState
    $files = @(${signatures}) | ForEach-Object {
      if (Test-Path -LiteralPath $_) {
        $sig = Get-AuthenticodeSignature -LiteralPath $_
        @{path=$_;status=$sig.Status.ToString();subject=$sig.SignerCertificate.Subject;thumbprint=$sig.SignerCertificate.Thumbprint}
      }
    }
    ConvertTo-Json -Depth 5 -InputObject @{edition=$os.EditionID;build="$($os.CurrentBuild).$($os.UBR)";elevated=$admin;smartAppControl=$sac;files=@($files)}`);
  assert.equal(report.host.elevated, false, 'Use a non-elevated terminal');
  assert.ok(['on', 'enforced', '1'].includes(String(report.host.smartAppControl).toLowerCase()), 'Could not confirm Smart App Control is On');
  const source = path.join(bin, 'wxc-exec.exe');
  const result = await promisify(execFile)(source, ['--help'], { cwd: root, windowsHide: true, timeout: 20000 })
    .catch(error => ({ error: errorData(error), stdout: error.stdout, stderr: error.stderr }));
  report.rows.push({ backend: 'standalone', project: 'executor-help', ...result });
} catch (error) {
  report.preflightError = errorData(error);
  await save();
  throw error;
}

await mkdir(workingDirectory);
await writeFile(outside, 'outside canary');
for (const fixture of ['capture.cjs', 'protections.cjs']) {
  await copyFile(path.join(fixtures, fixture), path.join(workingDirectory, fixture));
}
const quote = value => {
  assert.ok(!/["\r\n]/.test(value), 'Unsupported quote or newline in Windows path');
  return `"${value}"`;
};
const netOff = { egress: { default: 'deny' }, ingress: { default: 'deny', hostLoopback: 'deny' } };
const server = net.createServer(socket => socket.destroy());
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});
const port = String(server.address().port);
try {
  const requireSdk = createRequire(path.resolve(sdkDirectory, 'package.json'));
  const { getPlatformSupport, probe, run } = await import(pathToFileURL(requireSdk.resolve('@microsoft/mxc-sdk/v1')).href);
  report.platform = getPlatformSupport();
  async function measure(backend, project, request) {
    const started = new Date().toISOString();
    const start = performance.now();
    let result, error, compatibility;
    try { compatibility = await probe(request); }
    catch (cause) { compatibility = { error: errorData(cause) }; }
    try { result = await run(request); }
    catch (cause) { error = errorData(cause); }
    const outcome = result?.timedOut ? 'timed-out' : !error && result?.exitCode === 0 ? 'exited-zero' : 'failed';
    const row = { backend, project, started, ms: Math.round(performance.now() - start), compatibility, result, error, outcome };
    report.rows.push(row);
    await save();
    return row;
  }
  const request = {
    containment: { type: 'processcontainer' }, workingDirectory, timeoutMs: 20000, network: netOff,
    filesystem: { readonlyPaths: [path.dirname(process.execPath)], readwritePaths: [workingDirectory], deniedPaths: [outside] },
  };
  const host = await promisify(execFile)(process.execPath, ['./protections.cjs', outside, '127.0.0.1', port, 'allowed'],
    { cwd: workingDirectory, timeout: 10000 });
  report.rows.push({ backend: 'host', project: 'canary-positive', ...host });
  const capture = await measure('processcontainer', 'capture', {
    ...request, command: `${quote(process.execPath)} capture.cjs`,
  });
  capture.captureConfirmed = capture.result?.stdout?.includes('CAPTURE_OK') === true;
  const positive = { egress: { default: 'allow' }, ingress: { default: 'allow', hostLoopback: 'allow' } };
  for (const [project, network] of [['denials-and-descendant', netOff], ['network-enabled-control', positive]]) {
    await rm(path.join(workingDirectory, 'child-ready.txt'), { force: true });
    const row = await measure('processcontainer', project, {
      ...request, network, command: `${quote(process.execPath)} protections.cjs ${quote(outside)} 127.0.0.1 ${port}`,
    });
    const output = row.result?.stdout ?? '';
    const child = Number(/LIVE_CHILD_PID=(\d+)/.exec(output)?.[1]);
    let childGone = null;
    if (child) {
      try { process.kill(child, 0); childGone = false; }
      catch (error) { if (error.code === 'ESRCH') childGone = true; }
    }
    row.checks = {
      child, childGone, canaryUnchanged: await readFile(outside, 'utf8') === 'outside canary',
      outsideReadDenied: /"operation":"outside-read","code":"(?:EACCES|EPERM)"/.test(output),
      outsideWriteDenied: /"operation":"outside-write","code":"(?:EACCES|EPERM)"/.test(output),
      insideWritable: output.includes('INSIDE_WRITE_OK'),
      network: output.split(/\r?\n/).find(line => line.includes('"operation":"network"')),
    };
  }
  // Explicitly denied paths do not establish a default-deny read boundary.
  await measure('processcontainer', 'unlisted-outside-read', {
    ...request, filesystem: { ...request.filesystem, deniedPaths: [] },
    command: `${quote(process.execPath)} -p ${quote("require('node:fs').readFileSync(process.argv[1], 'utf8')")} ${quote(outside)}`,
  });
  if (image && imageTar) {
    const script = (await readFile(path.join(fixtures, 'capture.cjs'), 'utf8')).replace('if (require.main === module) module.exports();', 'module.exports();');
    const encoded = Buffer.from(script).toString('base64');
    const row = await measure('wslc', 'capture', {
      containment: { type: 'wslc', config: { image, imageTarPath: await realpath(imageTar), storagePath: path.join(root, 'wslc-cache') } },
      command: `node -e "eval(Buffer.from('${encoded}','base64').toString())"`,
      timeoutMs: 60000, network: netOff,
    });
    row.image = image;
    row.captureConfirmed = row.result?.stdout?.includes('CAPTURE_OK') === true;
  } else {
    report.rows.push({ backend: 'wslc', project: 'capture', outcome: 'not-run-local-image-not-provided' });
  }
} catch (error) {
  report.failure = errorData(error);
  process.exitCode = 1;
} finally {
  await new Promise(resolve => server.close(resolve));
  try {
    report.codeIntegrity = ps(`
      $ErrorActionPreference = 'Stop'
      $log = 'Microsoft-Windows-CodeIntegrity/Operational'
      if (!(Get-WinEvent -ListLog $log).IsEnabled) { throw 'Code Integrity channel disabled' }
      try {
        $events = @(Get-WinEvent -FilterHashtable @{LogName=$log; StartTime=[datetime]${psQuote(report.started)}; Id=3033,3034,3076,3077,3089,3118})
      } catch {
        if ($_.FullyQualifiedErrorId -notlike 'NoMatchingEventsFound*') { throw }
        $events = @()
      }
      $records = @($events | Where-Object { $_.ToXml() -match 'wxc-exec|mxc_ffi|wslcsdk|wxc-wslc-daemon|black-gravity-mxc-study' } |
        ForEach-Object { @{ id=$_.Id; record=$_.RecordId; utc=$_.TimeCreated.ToUniversalTime().ToString('o'); xml=$_.ToXml() } })
      ConvertTo-Json -Depth 5 -InputObject @{available=$true;records=$records}`);
  } catch (error) { report.codeIntegrity = { available: false, error: errorData(error) }; }
  report.finished = new Date().toISOString();
  await save();
}
