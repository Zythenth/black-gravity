import assert from 'node:assert/strict';
import childProcess, { execFileSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { copyFile, cp, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { argumentsFor, cases, writeFrameworkTests, writeProject } from './matrix.mjs';

if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('Windows x64 required');
const flags = new Set(process.argv.slice(2));
for (const flag of flags) assert.ok(['--sac-enforced', '--github-runner', '--frameworks'].includes(flag), `Unknown argument: ${flag}`);
const hosted = flags.has('--github-runner');
assert.ok(hosted !== flags.has('--sac-enforced'), 'Select exactly one of --sac-enforced or --github-runner');
if (hosted) assert.equal(process.env.GITHUB_ACTIONS, 'true', 'The runner mode is only for GitHub Actions');
const fixtures = path.dirname(fileURLToPath(import.meta.url));
const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'black-gravity-runtime-study-')));
// Only this process and its children use the disposable temp, cache and state.
process.env.TEMP = process.env.TMP = root;
assert.equal(await realpath(os.tmpdir()), root);
const cacheDirectory = path.join(root, 'portable-cache');
const stateDirectory = path.join(root, 'state');
const outside = path.join(root, 'outside.txt');
const reportPath = path.join(root, 'report.json');
if (hosted && process.env.GITHUB_OUTPUT) {
  const { appendFile } = await import('node:fs/promises');
  await appendFile(process.env.GITHUB_OUTPUT, `research_path=${root}\n`);
}
const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const powershell = path.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const npm = path.join(path.dirname(process.execPath), 'npm.cmd');
const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
const scope = { readPaths: [], writePaths: [], network: false, childProcesses: true, maxOutputChars: 12000 };
const report = {
  started: new Date().toISOString(), host: { windows: os.release(), node: process.version, uv: process.versions.uv, executable: process.execPath },
  smartAppControl: { operatorConfirmed: !hosted, hosted }, rows: [],
};
const errorData = error => ({ code: error.code, message: error.message, stack: error.stack });
const save = () => writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
console.log(`Report: ${reportPath}`);
await save();

function shellJson(script) {
  return JSON.parse(execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], {
    encoding: 'utf8', windowsHide: true, timeout: 40000, maxBuffer: 8 * 1024 * 1024,
  }));
}

// Observe attempted starts and confirmed launches of the helpers even when
// the executable was blocked before it acquired a PID.
let row;
const originalSpawn = childProcess.spawn;
childProcess.spawn = function (executable, args, options) {
  const name = path.basename(executable).toLowerCase();
  if (!row || !['runner.exe', 'inspector.exe', 'csc.exe'].includes(name)) {
    return originalSpawn.call(this, executable, args, options);
  }
  const item = { executable, requested: new Date().toISOString(), started: false };
  row.launches.push(item);
  if (name === 'runner.exe') {
    try { item.action = JSON.parse(readFileSync(args[0], 'utf8')).action; } catch { /* no request available */ }
  }
  const child = originalSpawn.call(this, executable, args, options);
  child.once('spawn', () => { item.started = true; item.pid = child.pid; });
  child.once('error', error => { item.error = errorData(error); });
  child.once('close', (exitCode, signal) => { item.exitCode = exitCode; item.signal = signal; });
  return child;
};
syncBuiltinESMExports();
const { executeWindowsTest } = await import('../../dist/src/windows-executor.js');
const { preparePortableNodeRuntime, portableNodeStatus } = await import('../../dist/src/portable-node.js');

const stopFile = path.join(root, 'stop-observer');
const observations = path.join(root, 'processes.jsonl');
const psQuote = value => "'" + value.replaceAll("'", "''") + "'";
const observationScript = readFileSync(path.join(fixtures, 'observe.ps1'), 'utf8');
const observerCommand = `& {\n${observationScript}\n} ${process.pid} ${psQuote(stopFile)} ${psQuote(observations)}`;
const observer = spawn(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
  Buffer.from(observerCommand, 'utf16le').toString('base64')], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
let observerError = '';
observer.stderr.setEncoding('utf8').on('data', data => { observerError = (observerError + data).slice(-6000); });
const observerClosed = new Promise(resolve => {
  observer.once('error', error => { observerError += error.message; });
  observer.once('close', (exitCode, signal) => resolve({ exitCode, signal, stderr: observerError }));
});

const listener = net.createServer(socket => socket.destroy());
await new Promise((resolve, reject) => {
  listener.once('error', reject);
  listener.listen(0, '0.0.0.0', resolve);
});
const lan = Object.values(os.networkInterfaces()).flat().find(item => item.family === 'IPv4' && !item.internal);
const address = lan?.address ?? '127.0.0.1';
const port = String(listener.address().port);
report.networkProbe = { address, port, scope: 'same-host TCP listener; a failed capability-on control is inconclusive for LAN/internet' };
await writeFile(outside, 'outside canary');

const hostRun = (executable, args, cwd, timeout = 20000, env = process.env) => new Promise(resolve => {
  const child = spawn(executable, args, { cwd, env, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', error, timedOut = false;
  const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeout);
  const capture = data => { output = (output + data).slice(-12000); };
  child.stdout.setEncoding('utf8').on('data', capture);
  child.stderr.setEncoding('utf8').on('data', capture);
  child.once('error', cause => { error = errorData(cause); });
  child.once('close', (exitCode, signal) => {
    clearTimeout(timer);
    resolve({ exitCode, signal, error, output, timedOut });
  });
});

async function measure(alternative, project, run) {
  row = { alternative, project, started: new Date().toISOString(), launches: [] };
  const started = performance.now();
  try { Object.assign(row, await run()); }
  catch (error) { Object.assign(row, { outcome: 'failed', error: errorData(error) }); }
  row.finished = new Date().toISOString();
  row.ms = Math.round(performance.now() - started);
  report.rows.push(row);
  console.log(`${alternative} / ${project}: ${row.outcome} (${row.ms} ms)`);
  await save();
  const measured = row;
  row = undefined;
  return measured;
}

const compiler = path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
const unsigned = path.join(root, 'unsigned-control.exe');
const goExe = path.join(root, 'go-capture.exe');
const mode = alternative => alternative === 'C' ? 'portable' : 'system';
async function sandbox(executable, args, directory, alternative, { seconds = 20, network = false, includeGit = false } = {}) {
  const start = performance.now();
  const result = await executeWindowsTest({ executable, args }, directory, {
    timeoutSeconds: seconds, mode: 'write', stateDirectory, portableNodeCacheDirectory: cacheDirectory,
    windowsNodeRuntime: mode(alternative), sandbox: { ...scope, network },
    maxRuntimeBytes: 256 * 1024 * 1024, maxRuntimeFiles: 20000, includeGit,
  });
  return {
    executionMs: Math.round(performance.now() - start),
    exitCode: result.exitCode, error: result.error, output: result.output, truncated: result.truncated,
    sandbox: result.sandbox, pid: result.pid, portableNode: result.portableNode,
    profileDeleted: result.profileDeleted, aliasesDeleted: result.aliasesDeleted,
  };
}

const filterNetwork = output => output.split(/\r?\n/).find(line => line.includes('"operation":"network"'));
const accessDenied = output => ['outside-read', 'outside-write'].every(operation =>
  new RegExp(`"operation":"${operation}","code":"(?:EACCES|EPERM)"`).test(output));
function childGone(pid) {
  try { process.kill(pid, 0); return false; }
  catch (error) { return error.code === 'ESRCH' ? true : null; }
}

async function sampleProtections(alternative, network) {
  const directory = await mkdtemp(path.join(root, 'black-gravity-copy-'));
  await copyFile(path.join(fixtures, 'protections.cjs'), path.join(directory, 'protections.cjs'));
  const result = await sandbox(process.execPath, ['./protections.cjs', outside, address, port], directory, alternative, { network });
  const child = Number(/LIVE_CHILD_PID=(\d+)/.exec(result.output)?.[1]);
  const noChild = child > 0 ? childGone(child) : null;
  const networkObservation = filterNetwork(result.output);
  const denial = !network && /"code":"(?:EACCES|EPERM)"/.test(networkObservation ?? '');
  const connection = network && /"result":"allowed"/.test(networkObservation ?? '');
  const contentUnchanged = await readFile(outside, 'utf8') === 'outside canary';
  const checks = {
    outsideDenied: accessDenied(result.output), contentUnchanged,
    insideWritable: result.output.includes('INSIDE_WRITE_OK'),
    childPid: child || null, childGone: noChild, networkObservation,
  };
  return { ...result, network, checks,
    outcome: result.exitCode === 0 && !result.error && checks.outsideDenied && contentUnchanged &&
      checks.insideWritable && noChild === true && (denial || connection) ? 'passed' : 'inconclusive-or-failed',
  };
}

async function installFramework(project, directory) {
  if (!flags.has('--frameworks')) return { error: { message: 'Framework preparation not requested' } };
  await writeFrameworkTests(project, directory);
  const userConfig = path.join(root, 'user.npmrc');
  const globalConfig = path.join(root, 'global.npmrc');
  await writeFile(userConfig, '');
  await writeFile(globalConfig, '');
  return hostRun(process.execPath, [npmCli, 'install', '--no-audit', '--no-fund', '--ignore-scripts', '--save-exact',
    '--userconfig', userConfig, '--globalconfig', globalConfig, '--cache', path.join(root, 'npm-cache'),
    '--registry', 'https://registry.npmjs.org', '--engine-strict', project.package], directory, 90000);
}

function outcomeFor(project, result) {
  if (result.error === 'Command timed out' || result.timedOut) return 'timed-out';
  if (result.exitCode !== 0 || result.error) return 'failed';
  if (project.capture && !result.output.includes('CAPTURE_OK')) return 'missing-capture-evidence';
  if (project.success && !result.output.includes(project.success)) return 'missing-project-evidence';
  if (project.id === 'npm-lifecycle' && !/LIFECYCLE_PRE[\s\S]*PROJECT_STARTED[\s\S]*LIFECYCLE_POST/.test(result.output)) return 'missing-lifecycle-evidence';
  if ((project.files || project.nestedTest) && !/# pass [1-9]/.test(result.output)) return 'missing-test-evidence';
  return 'passed';
}

try {
  try {
    report.smartAppControl.observed = shellJson(
      "$value = (Get-MpComputerStatus -ErrorAction Stop).SmartAppControlState; ConvertTo-Json -InputObject $value");
  } catch (error) { report.smartAppControl.queryError = errorData(error); }
  const state = report.smartAppControl.observed;
  if (!hosted && state !== undefined && state !== null && !['on', 'enforced', '1'].includes(String(state).toLowerCase())) {
    throw Error(`Smart App Control query disagrees with operator: ${state}`);
  }
  const host = await mkdtemp(path.join(root, 'host-controls-'));
  await writeProject(host, false, fixtures);
  for (const singleProcess of [false, true]) {
    for (const project of cases.filter(item => item.isolationControl)) {
      await measure('control', `${project.id}-${singleProcess ? 'none' : 'default'}`, async () => {
        const result = await hostRun(process.execPath, argumentsFor(project, singleProcess), host);
        const shouldPass = singleProcess === (project.id === 'node-test-hidden-dependency');
        const matched = shouldPass ? outcomeFor(project, result) === 'passed'
          : result.exitCode === 1 && /# fail 1/.test(result.output) && result.output.includes('ERR_ASSERTION');
        return { ...result, shouldPass, outcome: matched ? 'expected-semantics' : 'unexpected-semantics-or-unsupported' };
      });
    }
  }
  await measure('control', 'host-permitted', async () => {
    const result = await hostRun(process.execPath, ['./protections.cjs', outside, address, port, 'allowed'], host);
    return { ...result, outcome: result.exitCode === 0 && /"operation":"network","result":"allowed"/.test(result.output) &&
      result.output.includes('INSIDE_WRITE_OK') ? 'passed' : 'failed' };
  });
  await measure('control', 'host-timeout', async () => {
    const result = await hostRun(process.execPath, ['-e', "console.log('HANG_CONTROL_STARTED'); setInterval(() => {}, 1000)"], host, 3000);
    return { ...result, outcome: result.timedOut && result.output.includes('HANG_CONTROL_STARTED') ? 'timeout-detected' : 'failed' };
  });
  await measure('control', 'unsigned-load', async () => {
    const source = path.join(root, 'unsigned-control.cs');
    await writeFile(source, 'public class Control { public static void Main() { System.Console.WriteLine("UNSIGNED_CONTROL_STARTED"); } }');
    const build = await hostRun(compiler, ['/nologo', '/target:exe', '/platform:x64', '/out:' + unsigned, source], host, 60000);
    if (build.exitCode !== 0) return { build, outcome: 'control-build-failed' };
    const result = await hostRun(unsigned, [], host);
    return { ...result, build, outcome: result.output.includes('UNSIGNED_CONTROL_STARTED') ? 'unsigned-ran' : 'launch-not-confirmed' };
  });
  await measure('control', 'lpac-pipe-api', async () => {
    const probe = path.join(root, 'pipe-probe.exe');
    const build = await hostRun(compiler, ['/nologo', '/target:exe', '/platform:x64', '/out:' + probe,
      path.resolve(fixtures, '..', 'windows-pipe-fixture.cs')], host, 60000);
    if (build.exitCode !== 0) return { build, outcome: 'control-build-failed' };
    const directory = await mkdtemp(path.join(root, 'black-gravity-copy-'));
    const result = await sandbox(probe, [], directory, 'D');
    return { ...result, build, outcome: result.exitCode === 0 && ['globalStdinCreate=5', 'globalStdoutCreate=5',
      'LOCAL\\StdinOpen=0', 'LOCAL\\StdoutOpen=0'].every(marker => result.output.includes(marker))
      ? 'expected-pipe-policy' : 'unverified-pipe-policy' };
  });
  await measure('C', 'portable-preparation', async () => {
    const runtime = await preparePortableNodeRuntime({ cacheDirectory });
    return { runtime, outcome: 'passed' };
  });
  await measure('C', 'portable-status', async () => {
    const status = await portableNodeStatus('portable', cacheDirectory);
    return { status, outcome: status.ready ? 'passed' : 'not-ready' };
  });
  const go = await measure('A', 'go-build', async () => {
    const env = { ...process.env, GOENV: 'off', GOWORK: 'off', GOTOOLCHAIN: 'local', GOPROXY: 'off', GOCACHE: path.join(root, 'go-cache'), CGO_ENABLED: '0' };
    const result = await hostRun('go.exe', ['build', '-trimpath', '-o', goExe, path.join(fixtures, 'capture.go')], host, 120000, env);
    return { ...result, outcome: result.exitCode === 0 ? 'passed' : 'go-unavailable-or-build-failed' };
  });
  const frameworks = new Map();
  for (const project of cases.filter(item => item.package)) {
    const directory = await mkdtemp(path.join(root, 'framework-host-'));
    await writeProject(directory, false, fixtures);
    const baseline = await measure('control', project.id, async () => {
      const preparation = await installFramework(project, directory);
      if (preparation.exitCode !== 0) return { preparation, outcome: 'framework-unavailable-or-install-failed' };
      const result = await hostRun(process.execPath, project.args, directory);
      return { preparation, ...result, outcome: outcomeFor(project, result) };
    });
    frameworks.set(project.id, { directory, baseline: baseline.outcome });
  }

  for (const alternative of ['A', 'B', 'C', 'D']) {
    for (const network of [false, true]) {
      await measure(alternative, network ? 'control-network-enabled' : 'control-lpac-denials-and-job',
        () => sampleProtections(alternative, network));
    }
    await measure(alternative, 'control-lpac-timeout', async () => {
      const directory = await mkdtemp(path.join(root, 'black-gravity-copy-'));
      const result = await sandbox(process.execPath, ['-e', "console.log('HANG_CONTROL_STARTED'); setInterval(() => {}, 1000)"], directory, alternative, { seconds: 4 });
      return { ...result, outcome: result.error === 'Command timed out' && result.output.includes('HANG_CONTROL_STARTED') ? 'timeout-detected' : 'failed' };
    });
    for (const project of cases) {
      await measure(alternative, project.id, async () => {
        const directory = await mkdtemp(path.join(root, 'black-gravity-copy-'));
        const singleProcess = alternative === 'B';
        await writeProject(directory, singleProcess, fixtures);
        if (project.package) {
          const framework = frameworks.get(project.id);
          if (framework.baseline !== 'passed') return { outcome: 'framework-host-baseline-failed', baseline: framework.baseline };
          await cp(framework.directory, directory, { recursive: true });
        }
        const executable = project.npm ? npm : project.system ? 'git.exe' : process.execPath;
        const args = argumentsFor(project, singleProcess);
        const result = await sandbox(executable, args, directory, alternative, { includeGit: project.includeGit });
        const isolation = project.isolationControl ? {
          shouldPassWithDefaultIsolation: project.id === 'node-test-isolation',
          expectedToPassInThisMode: singleProcess === (project.id === 'node-test-hidden-dependency'),
        } : undefined;
        return { executable, args, ...result, isolation, outcome: outcomeFor(project, result),
          ...(alternative === 'D' && result.error === 'Command timed out' && result.output.includes('CAPTURE_BEGIN') && !result.output.includes('CAPTURE_OK')
            ? { diagnostic: 'O comando expirou durante spawnSync com pipes capturados em LPAC. Compatível com a limitação de pipes do Node; a causa não é confirmada só pelo prazo.' } : {}),
        };
      });
    }
    if (alternative === 'A') {
      for (const includeGit of [false, true]) {
        await measure('A', includeGit ? 'go-migrated-git-capture' : 'go-migrated-capture', async () => {
          if (go.outcome !== 'passed') return { outcome: 'go-unavailable-or-build-failed' };
          const directory = await mkdtemp(path.join(root, 'black-gravity-copy-'));
          const result = await sandbox(goExe, includeGit ? ['git'] : [], directory, 'A', { includeGit });
          return { ...result, outcome: outcomeFor({ capture: true }, result) };
        });
      }
    }
  }
} finally {
  await new Promise(resolve => listener.close(resolve));
  await writeFile(stopFile, '');
  const observerDeadline = setTimeout(() => observer.kill(), 5000);
  report.processObserver = { file: observations, ...await observerClosed };
  clearTimeout(observerDeadline);
  await new Promise(resolve => setTimeout(resolve, 2000));
  try {
    const filter = root.replaceAll("'", "''");
    report.codeIntegrity = shellJson(`
      $ErrorActionPreference = 'Stop'
      $log = 'Microsoft-Windows-CodeIntegrity/Operational'
      $channel = Get-WinEvent -ListLog $log
      if (!$channel.IsEnabled) { throw 'Code Integrity channel disabled' }
      try {
        $events = @(Get-WinEvent -FilterHashtable @{LogName=$log; StartTime=[datetime]'${report.started}'; Id=3033,3034,3076,3077,3089,3118})
      } catch {
        if ($_.FullyQualifiedErrorId -notlike 'NoMatchingEventsFound*') { throw }
        $events = @()
      }
      $stem = '${path.basename(filter)}'
      $matching = @($events | Where-Object { $_.Message -like "*$stem*" -or $_.ToXml() -like "*$stem*" })
      $records = @($matching | ForEach-Object { @{id=$_.Id; utc=$_.TimeCreated.ToUniversalTime().ToString('o'); recordId=$_.RecordId; message=$_.Message; xml=$_.ToXml()} })
      ConvertTo-Json -InputObject @{available=$true; matchingEvents=$records} -Depth 5`);
  } catch (error) { report.codeIntegrity = { available: false, error: errorData(error) }; }
  // These sources survive staging; short-lived staged descendants may be
  // missing from sampling. The compiled helper sources are unsigned by construction.
  const signaturePaths = [process.execPath, compiler, unsigned, goExe, path.join(root, 'pipe-probe.exe'),
    ...report.rows.flatMap(entry => entry.runtime ? [entry.runtime.nodePath] : [])];
  try {
    const paths = signaturePaths.map(value => "'" + value.replaceAll("'", "''") + "'").join(',');
    report.signatures = shellJson(`
      $results = @(${paths}) | ForEach-Object {
        if (Test-Path -LiteralPath $_) {
          $sig = Get-AuthenticodeSignature -LiteralPath $_
          @{path=$_; status=$sig.Status.ToString(); subject=$sig.SignerCertificate.Subject}
        }
      }
      ConvertTo-Json -InputObject @($results) -Depth 4`);
  } catch (error) { report.signatures = { error: errorData(error) }; }
  for (const entry of report.rows) {
    const events = (report.codeIntegrity.matchingEvents ?? []).filter(event =>
      Date.parse(event.utc) >= Date.parse(entry.started) && Date.parse(event.utc) <= Date.parse(entry.finished));
    entry.codeIntegrityRecords = events.map(event => event.recordId);
    for (const launch of entry.launches) {
      const identifier = `${path.basename(path.dirname(launch.executable))}\\${path.basename(launch.executable)}`.toLowerCase();
      launch.blockRecords = events.filter(event => [3033, 3077].includes(event.id) &&
        `${event.message}\n${event.xml}`.toLowerCase().includes(identifier)).map(event => event.recordId);
    }
    if (entry.launches.some(launch => !launch.started && launch.blockRecords.length) ||
        (entry.project === 'unsigned-load' && events.some(event => [3033, 3077].includes(event.id) &&
          `${event.message}\n${event.xml}`.toLowerCase().includes('unsigned-control.exe')))) {
      entry.codeIntegrityBlockConfirmed = true;
    }
    if (entry.alternative === 'C' && cases.some(project => project.id === entry.project && !project.system) &&
        entry.outcome === 'passed' && !entry.portableNode) {
      entry.outcome = 'portable-runtime-not-verified';
    }
  }
  report.finished = new Date().toISOString();
  await save();
  console.log(`Report: ${reportPath}`);
}
