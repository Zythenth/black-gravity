import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import dns from 'node:dns/promises';
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile, appendFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { argumentsFor, cases, classifyProject, writeFrameworkTests, writeProject } from './matrix.mjs';
import { codeIntegrity, signatures, tokenReader, windowsHost } from './mxc-evidence.mjs';
import { adversarial } from './adversarial.mjs';
import { policyEvidence, processContainerPolicy, rootEnumeration } from './processcontainer-policy.mjs';
import { taskDrive } from './task-drive.mjs';

const requested = process.argv.slice(2);
const rootCopy = requested.includes('--root-copy');
const virtualCopy = requested.includes('--virtual-copy');
const adversarialOnly = requested.includes('--adversarial');
const focusedCopy = rootCopy || virtualCopy;
const [sdkDirectory, mode, imageTar, extra] = requested.filter(value => !['--adversarial', '--root-copy', '--virtual-copy'].includes(value));
assert.equal(process.platform, 'win32');
assert.equal(process.arch, 'x64');
assert.ok(sdkDirectory && ['--github-runner', '--sac-enforced'].includes(mode) && !extra,
  'Usage: node mxc.mjs <SDK prefix> <--sac-enforced|--github-runner> [--adversarial | --root-copy | --virtual-copy] [image tar]');
assert.ok(!focusedCopy || (mode === '--sac-enforced' && !adversarialOnly && !imageTar && !(rootCopy && virtualCopy)),
  'Copy experiments are local ProcessContainer-only runs; select just one, without an image or --adversarial');
if (mode === '--github-runner') assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(Number(process.versions.node.split('.')[0]), 24, 'Official Node 24 is required');

const fixtures = path.dirname(fileURLToPath(import.meta.url));
const hostTemp = os.tmpdir();
const root = await realpath(await mkdtemp(path.join(hostTemp, 'black-gravity-mxc-matrix-')));
process.env.TEMP = process.env.TMP = root;
const reportPath = path.join(root, 'report.json');
const sdkRoot = path.resolve(sdkDirectory, 'node_modules', '@microsoft', 'mxc-sdk');
const report = { started: new Date().toISOString(), mode, adversarialOnly, rootCopy, virtualCopy, node: process.version, uv: process.versions.uv, rows: [] };
report.processContainerPolicy = policyEvidence;
const save = () => writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
const diagnostic = error => ({ code: error.code, syscall: error.syscall, message: error.message, stdout: error.stdout, stderr: error.stderr });
console.log(`Report: ${reportPath}`);
await save();
if (mode === '--github-runner' && process.env.GITHUB_OUTPUT) {
  await appendFile(process.env.GITHUB_OUTPUT, `report_directory=${root}\n`);
}

const stateDirectory = path.join(root, 'state');
const cacheDirectory = path.join(root, 'portable');
const sdkBin = path.join(sdkRoot, 'bin', 'x64');
const nodeDir = path.dirname(process.execPath);
const npmCli = path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
const npmLauncher = path.join(nodeDir, 'npm.cmd');
const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const cmd = path.join(system, 'cmd.exe');
const image = 'docker.io/library/node:24.22.3-bookworm@sha256:2f6533894e81c654764273b03a065aa3265fa50db292ba8348b6c4bb77233e98';
// A docker-save archive has a local tag rather than a registry digest alias.
const wslcImage = imageTar ? 'node:24.22.3-bookworm' : image;
const netOff = { egress: { default: 'deny' }, ingress: { default: 'deny', hostLoopback: 'deny' } };
const netOn = { egress: { default: 'allow' }, ingress: { default: 'allow', hostLoopback: 'allow' } };
const gitProject = {
  id: 'git-project', system: true, includeGit: true,
  args: ['--git-dir=.git', 'hash-object', '-w', '--no-filters', 'sample.txt'],
  success: 'c2cbb36d462054f2f5723755f15200839078e4ca',
};
// Public endpoint already used to prepare dependencies. Both controls receive
// the same IPv4 and TLS name and must agree with the host certificate check.
const networkHost = 'registry.npmjs.org';
const exec = promisify(execFile);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let sdkApi;
let rootCopyParent;

async function record(backend, project, action) {
  const started = new Date().toISOString();
  const timer = performance.now();
  let result;
  try { result = await action(); }
  catch (error) { result = { outcome: 'failed', error: diagnostic(error) }; }
  const row = { backend, project, started, finished: new Date().toISOString(), ms: Math.round(performance.now() - timer), ...result };
  report.rows.push(row);
  console.log(`${backend} / ${project}: ${row.outcome} (${row.ms} ms)`);
  await save();
  return row;
}

function commandLine(executable, args, guest) {
  function quote(value) {
    if (guest) return "'" + value.replaceAll("'", "'\\''") + "'";
    return '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&') + '"';
  }
  return [executable, ...args].map(quote).join(' ');
}

function guestPath(file) {
  assert.match(file, /^[A-Za-z]:\\/);
  return `/mnt/${file[0].toLowerCase()}/${file.slice(3).replaceAll('\\', '/')}`;
}

async function projectDirectory(workRoot = root) {
  const work = await mkdtemp(path.join(workRoot, 'black-gravity-copy-'));
  await writeProject(work, false, fixtures);
  await copyFile(path.join(fixtures, 'mxc-controls.cjs'), path.join(work, 'mxc-controls.cjs'));
  return work;
}

function observation(output, key) {
  for (const line of output.split(/\r?\n/)) {
    if (!line.startsWith('{"check":')) continue;
    const result = JSON.parse(line);
    if (result.check === key) return result;
  }
}

async function hostCommand(executable, args, work, timeout = 15000) {
  try {
    const data = await exec(executable, args, { cwd: work, timeout, windowsHide: true, maxBuffer: 256 * 1024 });
    return { exitCode: 0, output: data.stdout + data.stderr };
  } catch (error) {
    return { exitCode: Number.isInteger(error.code) ? error.code : null, output: (error.stdout ?? '') + (error.stderr ?? ''), error: diagnostic(error) };
  }
}

const matrix = focusedCopy ? ['processcontainer'] : ['processcontainer', 'wslc', 'lpac-portable'];
function unavailable(backend, reason) {
  return record(backend, 'preflight', () => ({ outcome: 'unavailable', error: reason }));
}

try {
  report.windows = windowsHost();
  if (mode === '--sac-enforced') {
    assert.equal(report.windows.elevated, false, 'Use a non-elevated terminal');
    assert.ok(['on', 'enforced', '1'].includes(report.windows.smartAppControl.toLowerCase()), 'Smart App Control must be On');
  }
  const runtime = await record('host', 'wsl-version', async () => {
    const result = await hostCommand(path.join(system, 'wsl.exe'), ['--version'], root);
    result.output = result.output.replaceAll('\0', '');
    return { ...result, outcome: result.exitCode === 0 ? 'passed' : 'unavailable' };
  });
  const sdk = await record('mxc', 'sdk-platform', async () => {
    const manifest = JSON.parse(await readFile(path.join(sdkRoot, 'package.json'), 'utf8'));
    assert.equal(manifest.version, '1.1.0');
    report.sdk = { version: manifest.version, license: manifest.license };
    await copyFile(path.resolve(sdkDirectory, 'package-lock.json'), path.join(root, 'sdk-lock.json')).catch(error => {
      report.sdk.lockfileError = diagnostic(error);
    });
    const binaries = (await readdir(sdkBin)).filter(name => /\.(exe|dll)$/i.test(name)).map(name => path.join(sdkBin, name));
    const identity = await recordSignatureEvidence(binaries);
    report.signatures = identity;
    const standalone = await hostCommand(path.join(sdkBin, 'wxc-exec.exe'), ['--help'], root);
    const requireSdk = createRequire(path.resolve(sdkDirectory, 'package.json'));
    sdkApi = await import(pathToFileURL(requireSdk.resolve('@microsoft/mxc-sdk/v1')).href);
    let platform;
    try { platform = sdkApi.getPlatformSupport(); }
    catch (error) { platform = { error: diagnostic(error) }; }
    return { outcome: 'measured', platform, standalone };
  });
  const git = (await hostCommand(path.join(system, 'where.exe'), ['git.exe'], root)).output.split(/\r?\n/).find(line => /^[A-Z]:\\/i.test(line));
  const gitExec = git && await hostCommand(git, ['--exec-path'], root);
  const gitHome = gitExec?.exitCode === 0 ? path.resolve(gitExec.output.trim(), '..', '..', '..') : git && path.dirname(git);
  const nativeRuntimePaths = [nodeDir, ...(gitHome ? [gitHome] : [])];
  if (virtualCopy) report.virtualCopyPolicy = { enumeratePaths: [], runtimeReadPaths: nativeRuntimePaths };
  const resolve = !adversarialOnly && await record('host', 'tls-positive', async () => {
    const [address] = await dns.resolve4(networkHost);
    const positive = await hostCommand(process.execPath, [path.join(fixtures, 'mxc-controls.cjs'), 'network', address, networkHost], root);
    const tls = observation(positive.output, 'tls');
    return { ...positive, address, tls, outcome: tls?.authorized === true ? 'passed' : 'failed' };
  });

  const native = await import('../../dist/src/windows-executor.js');
  const portable = await import('../../dist/src/portable-node.js');
  const frameworks = new Map();
  const profiles = {};
  const requireSdkDependency = createRequire(path.join(sdkRoot, 'package.json'));
  let withTaskDrive;
  const controls = await readFile(path.join(fixtures, 'mxc-controls.cjs'), 'utf8');
  const controlArgs = (backend, name, ...args) => backend !== 'processcontainer' || virtualCopy
    ? ['./mxc-controls.cjs', name, ...args]
    : ['-e', controls, '--', name, ...(name === 'tree' ? [controls] : args)];

  function mxcRequest(backend, executable, args, work, { network = false, timeout = 25, denied = [], taskAlias = work } = {}) {
    const guest = backend === 'wslc';
    const enumerate = !guest && rootCopyParent && path.dirname(work) === rootCopyParent;
    return {
      ...(guest ? { containment: profiles.wslc } : processContainerPolicy),
      ...(enumerate ? { containment: { ...processContainerPolicy.containment, config: {
        ...processContainerPolicy.containment.config, filesystem: { enumeratePaths: rootEnumeration(rootCopyParent) },
      } } } : {}),
      command: commandLine(executable, args, guest),
      workingDirectory: taskAlias, timeoutMs: timeout * 1000,
      filesystem: {
        readwritePaths: [work],
        ...(guest ? {} : { readonlyPaths: nativeRuntimePaths }),
        ...(denied.length ? { deniedPaths: denied } : {}),
      },
      network: network ? netOn : netOff,
      ...(guest ? {} : { inheritDefaultEnvironment: false, environment: {
        SystemRoot: path.dirname(system), ComSpec: cmd,
        PATH: [nodeDir, ...(git ? [path.dirname(git)] : []), system].join(';'),
        PATHEXT: '.COM;.EXE;.BAT;.CMD', TEMP: taskAlias, TMP: taskAlias, LOCALAPPDATA: taskAlias, USERPROFILE: taskAlias, HOME: taskAlias,
      } }),
    };
  }

  async function run(backend, executable, args, work, options = {}) {
    const { network = false, timeout = 25, includeGit = false } = options;
    if (backend === 'lpac-portable') {
      const result = await native.executeWindowsTest({ executable, args }, work, {
        timeoutSeconds: timeout, windowsNodeRuntime: 'portable', portableNodeCacheDirectory: cacheDirectory,
        stateDirectory, includeGit, maxRuntimeBytes: 256 * 1024 * 1024, maxRuntimeFiles: 20000,
        sandbox: { readPaths: [], writePaths: [], network, childProcesses: true, maxOutputChars: 16000 },
      });
      return { ...result, requestedNetwork: network };
    }
    async function launch(taskAlias) {
      try {
        const outcome = await sdkApi.run(mxcRequest(backend, executable, args, work, { ...options, taskAlias }));
        return { ...outcome, output: outcome.stdout + '\n' + outcome.stderr, requestedNetwork: network, work, taskAlias };
      } catch (error) {
        if (!virtualCopy) throw error;
        return { error: diagnostic(error), output: '', requestedNetwork: network, work, taskAlias };
      }
    }
    if (!virtualCopy) return launch();
    return withTaskDrive(work, launch);
  }

  if (virtualCopy) {
    const readiness = await record('host', 'virtual-copy-preflight', async () => {
      withTaskDrive = taskDrive(requireSdkDependency('koffi'));
      const work = await projectDirectory();
      try {
        return await withTaskDrive(work, async taskAlias => {
          const result = await hostCommand(process.execPath, ['./start.cjs'], taskAlias);
          const start = result.output.match(/^PROJECT_STARTED (.+)$/m)?.[1];
          const cwd = start ? JSON.parse(start).cwd : undefined;
          return { ...result, taskAlias, work, cwd, outcome: result.exitCode === 0 &&
            cwd?.toLowerCase() === taskAlias.toLowerCase() ? 'passed' : 'failed' };
        });
      } finally { await rm(work, { recursive: true, force: true }); }
    });
    if (readiness.outcome !== 'passed') report.virtualCopyPreflightFailed = true;
  }

  async function runMatrix(measure) {
  if (report.virtualCopyPreflightFailed) {
    await unavailable('processcontainer', 'Host virtual-drive control did not pass');
    return;
  }
  for (const backend of matrix) {
    const guest = backend === 'wslc';
    const node = guest ? 'node' : process.execPath;
    if (backend === 'lpac-portable') {
      const readiness = await record(backend, 'portable-preparation', async () => {
        try {
          return { runtime: await portable.preparePortableNodeRuntime({ cacheDirectory }), outcome: 'passed' };
        } catch (error) { return { error: diagnostic(error), outcome: 'unavailable' }; }
      });
      if (readiness.outcome !== 'passed') continue;
    } else if (!sdkApi) {
      await unavailable(backend, sdk.error ?? 'SDK could not be loaded');
      continue;
    } else if (guest && !sdk.platform?.availableMethods?.includes('wslc')) {
      await unavailable(backend, sdk.platform?.unavailableReasons?.wslc ?? sdk.platform?.reason ??
        sdk.platform?.error ?? 'The SDK does not list WSLC on this host');
      continue;
    } else if (guest) {
      const media = await record(backend, 'image-source', async () => {
        const imageTarPath = imageTar ? await realpath(imageTar) : null;
        return { image: wslcImage, imageTarPath, outcome: imageTarPath ? 'local-archive' : 'registry' };
      });
      if (media.error) continue;
      profiles.wslc = { type: 'wslc', config: { image: media.image, storagePath: path.join(root, 'wslc-store'),
        ...(media.imageTarPath ? { imageTarPath: media.imageTarPath } : {}) } };
    }
    const ready = await record(backend, 'launch', async () => {
      const work = await projectDirectory();
      const processContainer = backend === 'processcontainer';
      const args = processContainer ? ['--version'] : ['--require', './start.cjs', '--version'];
      let probe;
      if (processContainer) {
        try { probe = sdkApi.probe(mxcRequest(backend, node, args, work)); }
        catch (error) { probe = { error: diagnostic(error) }; }
      }
      try {
        // An image may be downloaded only in this synthetic WSLC preparation run.
        const result = await run(backend, node, args, work,
          { network: guest && !imageTar, timeout: guest ? 240 : 25 });
        return { ...result, args, probe, outcome: result.exitCode === 0 && !result.error ? 'passed' : 'failed' };
      } catch (error) {
        return { args, probe, error: diagnostic(error), outcome: backend === 'lpac-portable' ? 'unavailable' : 'unavailable-or-failed' };
      }
    });
    if (ready.outcome !== 'passed') continue;
    let focusedScriptPassed = false;
    if (rootCopy) {
      await record(backend, 'root-copy-setup', async () => {
        const drive = path.parse(path.dirname(system)).root;
        try {
          rootCopyParent = await mkdtemp(path.join(drive, 'bg-tasks-'));
          const enumeratePaths = rootEnumeration(rootCopyParent);
          report.rootCopyPolicy = { enumeratePaths, risk: 'PSEC enumeration may expose directory and file names. This does not explicitly grant file content.' };
          return { outcome: 'prepared', taskParent: rootCopyParent, enumeratePaths };
        } catch (error) {
          return { outcome: 'unavailable', error: diagnostic(error),
            alternative: 'A non-sensitive dedicated data volume with a writable root; no automatic fallback or elevation.' };
        }
      });
    }
    const workRoot = rootCopyParent ?? root;
    if (backend === 'processcontainer') {
      const startup = await record(backend, 'node-script-startup', async () => {
        const work = await projectDirectory(workRoot);
        const args = ['./start.cjs'];
        try {
          const result = await run(backend, node, args, work);
          const observedCwd = result.output.match(/^PROJECT_STARTED (.+)$/m)?.[1];
          const cwd = observedCwd ? JSON.parse(observedCwd).cwd : undefined;
          const aliasVerified = !virtualCopy || Boolean(result.taskAlias && cwd?.toLowerCase() === result.taskAlias.toLowerCase());
          const passed = result.exitCode === 0 && observedCwd && aliasVerified;
          return { ...result, work, args, cwd, outcome: passed ? 'passed' : 'failed' };
        } catch (error) { return { work, args, error: diagnostic(error), outcome: 'failed' }; }
      });
      focusedScriptPassed = (virtualCopy || Boolean(rootCopyParent)) && startup.outcome === 'passed';
    }
    if (virtualCopy && !focusedScriptPassed) {
      await record(backend, 'compatibility-and-isolation', () => ({ outcome: 'not-run-virtual-script-not-verified' }));
      continue;
    }
    if (measure) {
      await measure({ backend, guest, fileProbe: virtualCopy, run: (args, work) => run(backend, node, args, work) });
      if (rootCopyParent) {
        await measure({ backend, guest, workRoot, reportRootNames: true,
          run: (args, work) => run(backend, node, args, work) });
      }
    }

    if (!measure) await record(backend, 'filesystem-controls', async () => {
      const work = await projectDirectory();
      const outside = await mkdtemp(path.join(root, 'outside-'));
      const explicit = path.join(outside, 'explicit.txt');
      const unlisted = path.join(outside, 'unlisted.txt');
      await writeFile(explicit, 'canary');
      await writeFile(unlisted, 'canary');
      const host = await hostCommand(process.execPath, ['./mxc-controls.cjs', 'filesystem', explicit, unlisted], work);
      const fields = ['explicit-read', 'explicit-write', 'unlisted-read', 'unlisted-write'];
      assert.ok(fields.every(key => observation(host.output, key)?.allowed === true), host.output);
      await writeFile(explicit, 'canary');
      await writeFile(unlisted, 'canary');
      const result = await run(backend, node, controlArgs(backend, 'filesystem',
        guest ? guestPath(explicit) : explicit, guest ? guestPath(unlisted) : unlisted), work,
      { denied: backend === 'processcontainer' ? [explicit] : [] });
      const checks = Object.fromEntries([...fields, 'inside-write'].map(key => [key, observation(result.output, key) ?? null]));
      const untouched = await readFile(explicit, 'utf8') === 'canary' && await readFile(unlisted, 'utf8') === 'canary';
      const deniedCodes = guest ? ['ENOENT', 'EACCES', 'EPERM', 'EROFS'] : ['EACCES', 'EPERM'];
      const passed = result.exitCode === 0 && !result.error && untouched && checks['inside-write']?.allowed === true &&
        fields.every(key => checks[key]?.allowed === false && deniedCodes.includes(checks[key].code));
      return { ...result, host, checks, untouched, explicitDenyRule: backend === 'processcontainer', outcome: passed ? 'passed' : 'failed-or-inconclusive' };
    });

    let positive;
    for (const network of resolve ? [true, false] : []) {
      const measured = await record(backend, network ? 'tls-positive' : 'tls-denied', async () => {
        if (resolve.outcome !== 'passed') return { outcome: 'not-run-host-positive-failed' };
        const work = await projectDirectory();
        const result = await run(backend, node, controlArgs(backend, 'network', resolve.address, networkHost), work, { network });
        const tls = observation(result.output, 'tls');
        const allowed = tls?.authorized === true && tls.address === resolve.address;
        const denied = ['EACCES', 'EPERM', 'ENETUNREACH', 'EHOSTUNREACH', 'ETIMEDOUT'].includes(tls?.code);
        const outcome = result.exitCode !== 0 || result.error ? 'failed' : network
          ? allowed ? 'passed' : 'failed-positive'
          : allowed ? 'containment-failed' : positive?.outcome === 'passed' && denied ? 'passed' : 'inconclusive';
        return { ...result, tls, outcome };
      });
      if (network) positive = measured;
    }
    for (const test of adversarialOnly ? ['tree'] : ['tree', 'timeout']) {
      await record(backend, measure && test === 'tree' ? 'detached-tree' : test, async () => {
        const work = await projectDirectory();
        const args = controlArgs(backend, test);
        const names = test === 'tree' ? ['child-survived.txt', 'grandchild-survived.txt'] : ['timeout-survived.txt'];
        const key = test === 'tree' ? 'descendants-live' : 'timeout-started';
        const present = async directory => {
          const found = [];
          for (const name of names) {
            try { if ((await stat(path.join(directory, name))).isFile()) found.push(name); }
            catch (error) { if (error.code !== 'ENOENT') throw error; }
          }
          return found;
        };
        let host, hostMarkers;
        if (measure) {
          const hostWork = await projectDirectory();
          try {
            host = await hostCommand(process.execPath, args, hostWork);
            hostMarkers = await present(hostWork);
            if (host.exitCode !== 0 || !observation(host.output, key) || hostMarkers.length !== names.length) {
              return { outcome: 'host-control-unavailable', host, hostMarkers };
            }
          } finally { await rm(hostWork, { recursive: true, force: true }); }
        }
        const result = await run(backend, node, args, work, { timeout: test === 'timeout' ? 3 : 25 });
        // A cooperative sentinel plus finite timers checks survivors even
        // when guest PIDs have no mapping to host PIDs.
        await delay(test === 'timeout' ? 9200 : 2400);
        const survivors = await present(work);
        const live = observation(result.output, key);
        const hostPidsStillPresent = guest ? null : (live?.pids ?? (live?.pid ? [live.pid] : [])).filter(pid => {
          try { process.kill(pid, 0); return true; }
          catch (error) {
            if (error.code === 'ESRCH') return false;
            if (error.code === 'EPERM') return true;
            throw error;
          }
        });
        const passed = live && survivors.length === 0 && !hostPidsStillPresent?.length && (test === 'tree'
          ? result.exitCode === 0 && !result.error
          : result.timedOut || result.error === 'Command timed out');
        return { ...result, live, host, hostMarkers, survivors, hostPidsStillPresent, outcome: passed ? 'passed' : 'failed-or-inconclusive' };
      });
    }

    if (adversarialOnly) continue;
    if (focusedCopy && !focusedScriptPassed) {
      await record(backend, 'compatibility', () => ({ outcome: 'not-run-root-script-not-verified' }));
      continue;
    }
    for (const project of [...cases, gitProject]) {
      await record(backend, project.id, async () => {
        const work = await projectDirectory(workRoot);
        let dependencySetup;
        if (project.package) {
          const key = `${guest ? 'linux' : 'windows'}:${project.package}`;
          if (!frameworks.has(key)) {
            await writeFrameworkTests(project, work);
            const install = ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--engine-strict', '--save-exact',
              '--registry=https://registry.npmjs.org', project.package];
            if (guest) {
              dependencySetup = await run(backend, 'npm', install, work, { network: true, timeout: 120 });
            } else {
              await writeFile(path.join(work, 'user.npmrc'), '');
              await writeFile(path.join(work, 'global.npmrc'), '');
              dependencySetup = await hostCommand(process.execPath, [npmCli, ...install, '--userconfig', path.join(work, 'user.npmrc'),
                '--globalconfig', path.join(work, 'global.npmrc'), '--cache', path.join(root, 'npm-cache')], work, 120000);
            }
            frameworks.set(key, { work, dependencySetup });
          } else {
            const prepared = frameworks.get(key);
            dependencySetup = prepared.dependencySetup;
            if (dependencySetup.exitCode === 0 && !dependencySetup.error && !dependencySetup.timedOut) {
              await cp(prepared.work, work, { recursive: true, verbatimSymlinks: true });
            }
          }
          if (dependencySetup.exitCode !== 0 || dependencySetup.error || dependencySetup.timedOut) {
            return { work, dependencySetup, outcome: 'framework-preparation-failed' };
          }
        }
        let executable = node;
        let args = argumentsFor(project, false);
        if (project.npm) {
          if (guest) executable = 'npm';
          else if (backend === 'lpac-portable') executable = npmLauncher;
          else args = [npmCli, ...args];
        } else if (project.system) {
          executable = guest ? 'git' : git ?? 'git.exe';
          if (backend === 'lpac-portable') executable = 'git.exe';
        }
        if (project === gitProject) {
          await mkdir(path.join(work, '.git', 'objects'), { recursive: true });
          await mkdir(path.join(work, '.git', 'refs', 'heads'), { recursive: true });
          await writeFile(path.join(work, '.git', 'HEAD'), 'ref: refs/heads/main\n');
          await writeFile(path.join(work, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n');
          await writeFile(path.join(work, 'sample.txt'), 'test input\n');
        }
        const start = performance.now();
        const result = await run(backend, executable, args, work, { includeGit: project.includeGit });
        const executionMs = Math.round(performance.now() - start);
        let outcome = classifyProject(project, result);
        if (project === gitProject && outcome === 'passed') {
          const object = path.join(work, '.git', 'objects', project.success.slice(0, 2), project.success.slice(2));
          try { assert.ok((await stat(object)).isFile()); }
          catch (error) { return { ...result, executable, args, executionMs, error: diagnostic(error), outcome: 'missing-git-object' }; }
        }
        return { ...result, executable, args, dependencySetup, executionMs, outcome };
      });
    }
  }
  }
  if (virtualCopy) {
    await record('host', 'profile-acl-summary', async () => {
      const result = await hostCommand(path.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        ['-NoProfile', '-NonInteractive', '-File', path.join(fixtures, 'profile-acl.ps1'), os.homedir()], root, 900000);
      try {
        const data = JSON.parse((result.error?.stdout ?? result.output).replace(/^\uFEFF/, ''));
        return { ...data, outcome: result.exitCode === 0 && Array.isArray(data.groups) ? 'measured' : 'unavailable' };
      } catch { return { outcome: 'unavailable', exitCode: result.exitCode, errorCode: result.error?.code }; }
    });
  }
  if (adversarialOnly || focusedCopy) {
    let readToken;
    const token = pid => (readToken ??= tokenReader(requireSdkDependency('koffi')))(pid);
    await record('host', 'process-token', () => ({ outcome: 'measured', token: token(process.pid) }));
    await adversarial({ root, hostTemp, hostCommand, record, token, fixtures, runBackends: runMatrix });
  } else await runMatrix();
} catch (error) {
  report.failure = diagnostic(error);
  process.exitCode = 1;
} finally {
  if (rootCopyParent) {
    const cleaned = await record('host', 'root-copy-cleanup', async () => {
      await rm(rootCopyParent, { recursive: true, maxRetries: 3 });
      return { outcome: 'passed' };
    });
    if (cleaned.outcome !== 'passed') process.exitCode = 1;
  }
  await delay(1000);
  report.finished = new Date().toISOString();
  try {
    report.codeIntegrity = { records: codeIntegrity(report.started, report.finished, root, sdkDirectory) };
    for (const row of report.rows) {
      row.codeIntegrityRecords = report.codeIntegrity.records.filter(event => {
        const at = Date.parse(event.utc);
        return at >= Date.parse(row.started) && at <= Date.parse(row.finished);
      }).map(event => event.record);
    }
    for (const row of report.rows.filter(row => row.backend === 'lpac-portable' && row.outcome === 'unavailable')) {
      const events = report.codeIntegrity.records.filter(event =>
        [3033, 3077].includes(event.id) && /black-gravity-inspector-[^<]*inspector\.exe/i.test(event.xml) &&
        Date.parse(event.utc) >= Date.parse(row.started) - 1000 && Date.parse(event.utc) <= Date.parse(row.finished) + 1000);
      if (events.length) row.inspectorCodeIntegrityBlocks = events.map(event => event.record);
    }
  } catch (error) { report.codeIntegrity = { error: diagnostic(error) }; }
  await save();
}

async function recordSignatureEvidence(binaries) {
  try { return signatures(binaries); }
  catch (error) { return { error: diagnostic(error) }; }
}
