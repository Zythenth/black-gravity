import { execFile, spawn, type ChildProcessWithoutNullStreams, type ExecFileException, type ExecFileOptionsWithStringEncoding } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, lstatSync, realpathSync, type BigIntStats } from 'node:fs';
import { lstat, mkdtemp, open } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { ProcessContainerStorage } from './isolation.js';
import { mxc } from './mxc-pin.js';
import type { TestCommand } from './native-tests.js';
import { reconcileLaunchIdentity, startOrder, type ProcessIdentity, type RecordedLaunch } from './process-tree.js';
import type { SandboxSelection } from './sandbox-policy.js';
import { isWindowsDeviceName } from './skills.js';
import { containsCredential, redactDiagnostic } from './subprocess.js';
import { BridgeError } from './types.js';
import { grantPaths, redactExecutionDiagnostic, removeOwned } from './windows-executor.js';
import { fileTimeToMilliseconds, readWindowsProcessListing, windowsProcessListingScript, withoutListingObserver } from './windows-process-listing.js';
import { windowsInstallationRoot } from './windows-test-availability.js';
import { assertNoLinkAncestrySync } from './workspace-paths.js';

const probeMs = 5000, probeBytes = 64 * 1024, logBytes = 1024 * 1024;
export const processContainerTimeoutGraceMs = 1500;
const scratchPrefix = 'black-gravity-scratch-', logPrefix = 'black-gravity-mxc-';
const controls = /[\u0000-\u001f\u007f-\u009f]/;
const powershell = promisify(execFile);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const paths = z.array(z.string());
const tier = 'base-container';
const tempLineLimit = 64 * 1024;
const workloadUnavailableToken = 'workload-unavailable';
const tempPath = z.string().max(32767).refine(value => !controls.test(value));
const tempEnvironment = z.object({ TEMP: tempPath.nullable(), TMP: tempPath.nullable() }).strict();
const observedTemp = tempEnvironment.extend({ tmpdir: tempPath });
const tempReportSchema = z.union([
  z.object({ delivered: tempEnvironment, observed: observedTemp }).strict(),
  z.object({ delivered: tempEnvironment, error: z.enum(['scratch-unavailable', 'environment-unavailable']) }).strict(),
]);
export const processContainerReceiptSchema = z.object({
  policy: z.object({
    version: z.literal('1.0.0'), containerId: z.string().regex(/^[a-f0-9]{32}$/),
    containment: z.literal('processcontainer'),
    lifecycle: z.object({ destroyOnExit: z.literal(true), preservePolicy: z.literal(false) }).strict(),
    process: z.object({ commandLine: z.string(), cwd: z.string(),
      env: z.array(z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/)), timeout: z.number().int().positive() }).strict(),
    filesystem: z.object({ readwritePaths: paths, readonlyPaths: paths, deniedPaths: z.tuple([]) }).strict(),
    network: z.object({
      egress: z.object({ default: z.enum(['allow', 'deny']) }).strict(),
      ingress: z.object({ default: z.literal('deny'), hostLoopback: z.literal('deny') }).strict(),
    }).strict(),
    ui: z.object({ disable: z.literal(false), clipboard: z.literal('none'), injection: z.literal(false) }).strict(),
    processContainer: z.object({ leastPrivilege: z.literal(false), capabilities: z.tuple([]) }).strict(),
  }).strict(),
  policySha256: sha256, mxcVersion: z.literal(mxc.version), executableSha256: sha256,
  node: z.object({ path: z.string(), version: z.string() }).strict(),
  tier: z.literal(tier),
  temp: z.object({
    policy: z.object({ TEMP: tempPath, TMP: tempPath }).strict(),
    delivered: tempEnvironment,
    observed: observedTemp,
  }).strict(),
  workloadCommandLine: z.string(),
}).strict();
export type ProcessContainerReceipt = z.infer<typeof processContainerReceiptSchema>;

interface Settings {
  copyDirectory: string;
  stateDirectory: string;
  protectedPaths: string[];
  maxFiles: number;
  sandbox: SandboxSelection;
  managedMcpConfig: boolean;
  signal?: AbortSignal;
}

interface ExecutionSettings extends Settings {
  deadline: number;
  onLaunch: (storage: ProcessContainerStorage) => void;
  onProcess: (child: ChildProcessWithoutNullStreams, controllerClosed: AbortSignal) => void | Promise<void>;
  confirmExit?: () => Promise<boolean>;
  onExitConfirmed?: () => void;
  onCleanup: () => void;
}

interface Prepared {
  cwd: string;
  state: string;
  temp: string;
  root: string;
  node: ProcessContainerReceipt['node'];
  args: readonly string[];
  commandLine: string;
  grants: Awaited<ReturnType<typeof grantPaths>>;
}

function assertRunning(signal?: AbortSignal, deadline?: number): void {
  if (signal?.aborted) throw new BridgeError('TASK_CANCELLED', 'Test stopped before the ProcessContainer command could start');
  if (deadline !== undefined && Date.now() >= deadline) throw new BridgeError('TASK_TIMEOUT', 'ProcessContainer test timed out during preparation');
}

function failProbe(message: string): never {
  throw new BridgeError('WINDOWS_PROCESSCONTAINER_PROBE_FAILED', `ProcessContainer probe failed: ${message}`);
}

function processContainerWatchdogTimeout(): BridgeError {
  return new BridgeError('TASK_TIMEOUT', 'ProcessContainer exceeded the Windows policy timeout and was stopped');
}

function requireWindowsPath(value: string): void {
  if (!/^[a-z]:\\[^\\]/i.test(value) || controls.test(value) ||
      value.slice(3).split('\\').some(part => !part || /[:/<>"|?*]|[. ]$/.test(part) || isWindowsDeviceName(part))) {
    throw new BridgeError('UNSAFE_RUNTIME_PATH', 'ProcessContainer requires local physical Windows paths below a volume root');
  }
}

function physicalPath(value: string): string {
  requireWindowsPath(value);
  assertNoLinkAncestrySync(value);
  const canonical = realpathSync.native(value);
  requireWindowsPath(canonical);
  return canonical;
}

function contains(root: string, target: string): boolean {
  const relative = path.win32.relative(root, target);
  return relative === '' || (!path.win32.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..\\'));
}

function overlaps(left: string, right: string): boolean {
  return contains(left, right) || contains(right, left);
}

export function quoteWindowsArgument(value: string): string {
  if (controls.test(value)) throw new BridgeError('INVALID_TEST_COMMAND', 'ProcessContainer command arguments cannot contain control characters');
  if (value && !/[ "]/.test(value)) return value;
  return '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&') + '"';
}

function isSystemNodeDirectory(executable: string, nodeDirectory: string): boolean {
  const { dirname, isAbsolute, normalize, relative } = path.win32;
  if (!isAbsolute(executable)) return false;
  try { return relative(nodeDirectory, physicalPath(dirname(normalize(executable)))) === ''; }
  catch { return false; }
}

function installedNpmCli(cli: string): string {
  let stat;
  try { stat = lstatSync(cli); } catch { /* an unreadable entry is also unavailable */ }
  if (!stat?.isFile()) {
    throw new BridgeError('WINDOWS_PROCESSCONTAINER_NODE_UNAVAILABLE', 'Install npm in the signed system Node.js installation before running npm or npx');
  }
  return physicalPath(cli);
}

export function processContainerCommand(command: TestCommand, node: string, resolveCli = installedNpmCli) {
  const { basename, dirname, join } = path.win32;
  const filename = basename(command.executable);
  const kind = /^(node|npm|npx)(?:\.exe|\.cmd)?$/i.exec(filename)?.[1]?.toLowerCase();
  if (kind && !controls.test(command.executable)) {
    const nodeDirectory = dirname(node);
    if (filename === command.executable || isSystemNodeDirectory(command.executable, nodeDirectory)) {
      if (command.args.some(containsCredential)) {
        throw new BridgeError('INVALID_TEST_COMMAND', 'Remove credentials from ProcessContainer command arguments; Windows records the command line');
      }
      const cli = kind === 'node' ? undefined : resolveCli(join(nodeDirectory, 'node_modules', 'npm', 'bin', kind + '-cli.js'));
      const args = cli === undefined ? command.args : [cli, ...command.args];
      return { args, commandLine: [node, ...args].map(quoteWindowsArgument).join(' '), cli };
    }
  }
  throw new BridgeError('WINDOWS_PROCESSCONTAINER_COMMAND_UNSUPPORTED', 'Use node, npm, or npx from the signed system Node.js installation');
}

function minimalEnvironment(root: string) {
  return { SystemRoot: root, WINDIR: root, PATH: path.win32.join(root, 'System32') };
}

export function windowsPowerShellModulePath(root: string): string {
  const { join, parse, delimiter } = path.win32;
  const programFiles = join(parse(root).root, 'Program Files');
  return [
    join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
    join(programFiles, 'PowerShell', 'Modules'),
    join(programFiles, 'PowerShell', '7', 'Modules'),
    join(programFiles, 'WindowsPowerShell', 'Modules'),
  ].join(delimiter);
}

let nativeWindowsX64: boolean | undefined;
const inspectPhase = /^BG_MXC_INSPECT_PHASE (start|cim|authenticode|version)\r?(?:\n|$)/gm;

export async function inspectWindows(root: string, input: { node: string; architecture: boolean } | { orphanLogArgument: string } | { listProcesses: true },
  signal?: AbortSignal,
  run: (executable: string, args: string[], options: ExecFileOptionsWithStringEncoding) => Promise<{ stdout: string }> = powershell): Promise<string> {
  const script = `
    $ErrorActionPreference = 'Stop'
    $inputData = $env:BG_MXC_INSPECT | ConvertFrom-Json
    if ($inputData.listProcesses) {
      ${windowsProcessListingScript(true)}
      exit
    }
    if ($inputData.orphanLogArgument) {
      $controllers = @(Get-CimInstance Win32_Process -Filter "Name = 'wxc-exec.exe'")
      foreach ($controller in $controllers) {
        if (!$controller.CommandLine -or $controller.CommandLine.TrimEnd().EndsWith($inputData.orphanLogArgument)) { 'unconfirmed'; exit }
      }
      'absent'; exit
    }
    [Console]::WriteLine('BG_MXC_INSPECT_PHASE start')
    if ($inputData.architecture) {
      [Console]::WriteLine('BG_MXC_INSPECT_PHASE cim')
      try { $processors = @(Get-CimInstance Win32_Processor) }
      catch { 'architecture-unverified'; exit }
      if ($processors.Count -eq 0) { 'architecture-unverified'; exit }
      if (@($processors | Where-Object { $_.Architecture -ne 9 }).Count -ne 0) { 'unsupported'; exit }
    }
    [Console]::WriteLine('BG_MXC_INSPECT_PHASE authenticode')
    if ((Get-AuthenticodeSignature -LiteralPath $inputData.node).Status -ne 'Valid') { 'unsigned'; exit }
    [Console]::WriteLine('BG_MXC_INSPECT_PHASE version')
    (Get-Item -LiteralPath $inputData.node).VersionInfo.ProductVersion
  `;
  const cwd = path.win32.join(root, 'System32');
  const executable = path.win32.join(cwd, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const startedAt = performance.now();
  try {
    const { stdout } = await run(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { cwd, encoding: 'utf8', env: { ...minimalEnvironment(root), PSModulePath: windowsPowerShellModulePath(root), BG_MXC_INSPECT: JSON.stringify(input) },
        windowsHide: true, timeout: 15000, maxBuffer: 'listProcesses' in input ? 16 * 1024 * 1024 : 8192, signal });
    return ('node' in input ? stdout.replace(inspectPhase, '') : stdout).trim();
  } catch (error) {
    if (!('node' in input)) throw error;
    const elapsedMs = Math.trunc(performance.now() - startedAt);
    assertRunning(signal);
    const failure = error as (ExecFileException & { stdout?: string }) | undefined;
    const phase = typeof failure?.stdout === 'string' ? [...failure.stdout.matchAll(inspectPhase)].at(-1)?.[1] : undefined;
    const message = failure?.killed && failure.signal === 'SIGTERM'
      ? 'Windows PowerShell timed out while verifying system Node.js'
      : 'Could not verify system Node.js; check Windows PowerShell and the Node.js installation';
    throw new BridgeError('WINDOWS_PROCESSCONTAINER_NODE_UNAVAILABLE', `${message} [inspect: ${phase ? `phase=${phase} ` : ''}elapsedMs=${elapsedMs}]`);
  }
}

async function inspectProcessContainerProcesses(signal?: AbortSignal): Promise<string> {
  const root = await windowsInstallationRoot();
  if (!root) throw new Error('Could not resolve the Windows installation for the process listing');
  signal?.throwIfAborted();
  return inspectWindows(root, { listProcesses: true }, signal);
}

async function listProcessContainerIdentities(signal?: AbortSignal, inspect = inspectProcessContainerProcesses): Promise<ProcessIdentity[]> {
  return (await listProcessContainerSnapshot(signal, inspect)).processes;
}

export async function listProcessContainerSnapshot(signal?: AbortSignal, inspect = inspectProcessContainerProcesses) {
  const { observer, lines } = readWindowsProcessListing(await inspect(signal));
  if (lines.length === 0) throw new Error('Could not read the Windows process listing');
  const processes = lines.map(line => {
    const fields = /^(\d+) (\d+) (\d+|\?)$/.exec(line);
    if (!fields) throw new Error('Could not read the Windows process listing');
    const pid = Number(fields[1]), parentPid = Number(fields[2]);
    const createdAt = fields[3] === '?' ? undefined : fileTimeToMilliseconds(BigInt(fields[3]!));
    if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(parentPid) || (createdAt !== undefined && !Number.isSafeInteger(createdAt))) {
      throw new Error('Could not read the Windows process listing');
    }
    return { pid, parentPid, createdAt };
  });
  return {
    observer,
    processes: withoutListingObserver(processes, observer)
      .map(({ pid, parentPid, createdAt }) => ({ pid, parentPid, start: String(createdAt ?? Number.NaN) })),
  };
}

export function assertProcessContainerSelection(settings: Pick<Settings, 'sandbox' | 'managedMcpConfig'>,
  platform = process.platform, arch = process.arch, nativeX64 = true): void {
  if (platform !== 'win32' || arch !== 'x64' || !nativeX64) {
    throw new BridgeError('WINDOWS_PROCESSCONTAINER_UNSUPPORTED', 'Select windows-processcontainer only on native x64 Windows with x64 Node.js; x64 emulation on ARM64 is unsupported');
  }
  if (!settings.sandbox.childProcesses) {
    throw new BridgeError('SANDBOX_PERMISSIONS_UNSUPPORTED', 'ProcessContainer cannot enforce childProcesses: false; use LPAC for this test');
  }
  if (settings.managedMcpConfig) {
    throw new BridgeError('WINDOWS_PROCESSCONTAINER_MCP_CONFIG_UNSUPPORTED', 'This copy has managed MCP configuration; select LPAC to keep it in custody during the test');
  }
}

function canonicalProtectedPath(value: string): string {
  try { return realpathSync.native(value); } catch { return path.win32.resolve(value); }
}

async function prepare(command: TestCommand, settings: Settings): Promise<Prepared> {
  assertProcessContainerSelection(settings, process.platform, process.arch, nativeWindowsX64 !== false);
  assertRunning(settings.signal);
  const root = await windowsInstallationRoot();
  if (!root) throw new BridgeError('WINDOWS_PROCESSCONTAINER_UNSUPPORTED', 'Could not resolve the Windows installation; verify the Windows system directory');
  const cwd = physicalPath(settings.copyDirectory);
  const unexpectedMcpConfig = await lstat(path.join(cwd, '.agents', 'mcp_config.json')).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  if (unexpectedMcpConfig) assertProcessContainerSelection({ ...settings, managedMcpConfig: true });
  const state = physicalPath(settings.stateDirectory), temp = physicalPath(os.tmpdir());
  const home = physicalPath(os.homedir());
  const node = physicalPath(process.execPath), nodeDirectory = path.win32.dirname(node);
  requireWindowsPath(nodeDirectory);
  const protectedPaths = settings.protectedPaths.map(canonicalProtectedPath);
  if (path.win32.basename(node).toLowerCase() !== 'node.exe' || nodeDirectory.includes(';') ||
      [cwd, temp, ...protectedPaths].some(target => overlaps(nodeDirectory, target)) || contains(nodeDirectory, home) ||
      contains(cwd, temp) || contains(cwd, state) || path.win32.relative(temp, state) === '') {
    throw new BridgeError('WINDOWS_PROCESSCONTAINER_NODE_UNAVAILABLE', 'Run the bridge with a signed system Node.js installation outside the copy, temporary storage, and protected paths');
  }
  const { args, commandLine } = processContainerCommand(command, node);
  const installation = canonicalProtectedPath(path.win32.dirname(path.win32.dirname(bundledImage())));
  if (contains(cwd, installation)) throw new BridgeError('UNSAFE_RUNTIME_PATH', 'Install Black Gravity outside the isolated copy');
  const grants = await grantPaths({
    ...settings.sandbox,
    readPaths: settings.sandbox.readPaths.map(physicalPath),
    writePaths: settings.sandbox.writePaths.map(physicalPath),
  }, [...protectedPaths, state, temp, cwd, nodeDirectory, installation], settings.maxFiles);
  assertRunning(settings.signal);
  const version = await inspectWindows(root, { node, architecture: nativeWindowsX64 === undefined }, settings.signal);
  if (version === 'architecture-unverified') {
    throw new BridgeError('WINDOWS_PROCESSCONTAINER_UNSUPPORTED', 'Could not verify native Windows architecture; check Windows CIM availability');
  }
  if (version === 'unsupported') {
    nativeWindowsX64 = false;
    assertProcessContainerSelection(settings, process.platform, process.arch, nativeWindowsX64);
  }
  if (!/^v?\d+\.\d+\.\d+(?:[.+-][a-z0-9.+-]+)?$/i.test(version)) {
    throw new BridgeError('WINDOWS_PROCESSCONTAINER_NODE_UNAVAILABLE', 'Use a system node.exe with a valid Authenticode signature and a readable version');
  }
  nativeWindowsX64 = true;
  assertRunning(settings.signal);
  return { cwd, state, temp, root, node: { path: node, version }, args, commandLine, grants };
}

function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return left.isFile() && right.isFile() && left.nlink === 1n && right.nlink === 1n &&
    left.dev === right.dev && left.ino === right.ino && left.size === right.size &&
    left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

export async function verifyMxcImage(file: string, signal?: AbortSignal, pin: { bytes: number; sha256: string } = mxc.exe): Promise<string> {
  try {
    assertRunning(signal);
    if (process.platform === 'win32') file = physicalPath(file);
    else assertNoLinkAncestrySync(file);
    const before = await lstat(file, { bigint: true });
    if (!sameFile(before, before) || before.size !== BigInt(pin.bytes)) throw new Error('Invalid file');
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      if (!sameFile(before, await handle.stat({ bigint: true }))) throw new Error('File replaced');
      const hash = createHash('sha256'), buffer = Buffer.alloc(64 * 1024);
      let offset = 0;
      while (offset < pin.bytes) {
        assertRunning(signal);
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, pin.bytes - offset), offset);
        if (!bytesRead) throw new Error('File truncated');
        hash.update(buffer.subarray(0, bytesRead));
        offset += bytesRead;
      }
      if (hash.digest('hex') !== pin.sha256 || !sameFile(before, await handle.stat({ bigint: true })) ||
          !sameFile(before, await lstat(file, { bigint: true }))) throw new Error('File changed');
    } finally { await handle.close(); }
    return file;
  } catch (error) {
    if (error instanceof BridgeError && error.code === 'TASK_CANCELLED') throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new BridgeError('WINDOWS_PROCESSCONTAINER_BINARY_MISSING', 'Reinstall Black Gravity with the packaged Microsoft wxc-exec.exe');
    }
    throw new BridgeError('WINDOWS_PROCESSCONTAINER_BINARY_INVALID', 'Bundled wxc-exec.exe is not a regular pinned executable; reinstall Black Gravity');
  }
}

function bundledImage(): string {
  const module = fileURLToPath(import.meta.url);
  const here = path.dirname(module);
  const plugin = path.basename(module) === 'server.mjs' ? here : path.resolve(here, '../../plugin');
  return path.join(plugin, 'mxc', mxc.exe.name);
}

const restoreTempThenRun = String.raw`
  const fs = require('node:fs');
  const [scratch, marker] = process.argv.slice(1, 3);
  const readTemp = () => ({ TEMP: process.env.TEMP ?? null, TMP: process.env.TMP ?? null });
  const delivered = readTemp();
  const report = values => fs.writeSync(1, marker + ' ' + JSON.stringify({ delivered, ...values }) + '\n');
  let directory = false;
  try { directory = fs.statSync(scratch).isDirectory(); } catch {}
  if (!directory) {
    report({ error: 'scratch-unavailable' });
    process.exit(1);
  }
  let observed;
  try {
    if (delivered.TEMP !== scratch) process.env.TEMP = scratch;
    if (delivered.TMP !== scratch) process.env.TMP = scratch;
    observed = { ...readTemp(), tmpdir: require('node:os').tmpdir() };
  } catch {
    report({ error: 'environment-unavailable' });
    process.exit(1);
  }
  report({ observed });
  if (Object.values(observed).some(value => value !== scratch)) process.exit(1);
  const child = require('node:child_process').spawnSync(process.execPath, process.argv.slice(3), {
    stdio: 'inherit', windowsHide: true,
  });
  if (child.error || child.status === null) {
    fs.writeSync(1, '\n' + marker + ' ${workloadUnavailableToken}\n');
    fs.writeSync(2, 'ProcessContainer could not start the Node.js workload or obtain its exit status.\n');
    process.exit(1);
  }
  process.exit(child.status | 0);
`.trim().split(/\r?\n/).map(line => line.trim()).join(' ');

export function processContainerLaunchArgs(args: readonly string[], scratch: string, marker: string): string[] {
  return ['-e', restoreTempThenRun, scratch, marker, ...args];
}

export function makeProcessContainerPolicy(prepared: Prepared, scratch: string, network: boolean, timeout: number, containerId: string, tempMarker: string) {
  const system = minimalEnvironment(prepared.root), nodeDirectory = path.win32.dirname(prepared.node.path);
  const env = { ...system, PATH: nodeDirectory + ';' + system.PATH, PATHEXT: '.COM;.EXE;.BAT;.CMD',
    COMSPEC: path.win32.join(system.PATH, 'cmd.exe'), TEMP: scratch, TMP: scratch, HOME: scratch, USERPROFILE: scratch, APPDATA: scratch, LOCALAPPDATA: scratch };
  const commandLine = [prepared.node.path, ...processContainerLaunchArgs(prepared.args, scratch, tempMarker)].map(quoteWindowsArgument).join(' ');
  return {
    version: '1.0.0', containerId, containment: 'processcontainer',
    lifecycle: { destroyOnExit: true, preservePolicy: false },
    process: { commandLine, cwd: prepared.cwd, env: Object.entries(env).map(([key, value]) => key + '=' + value), timeout },
    filesystem: {
      readwritePaths: [prepared.cwd, scratch, ...prepared.grants.filter(grant => grant.rights === 'modify').map(grant => grant.path)],
      readonlyPaths: [nodeDirectory, ...prepared.grants.filter(grant => grant.rights === 'read').map(grant => grant.path)], deniedPaths: [],
    },
    network: { egress: { default: network ? 'allow' : 'deny' }, ingress: { default: 'deny', hostLoopback: 'deny' } },
    ui: { disable: false, clipboard: 'none', injection: false },
    processContainer: { leastPrivilege: false, capabilities: [] },
  } as const;
}

function verifiedTempReport(text: string | undefined, scratch: string, exitCode: number, output: string) {
  const unverified = () => {
    const detail = redactExecutionDiagnostic(output.slice(-4000)).trim();
    return new BridgeError('TEST_EXECUTION_UNVERIFIED',
      `ProcessContainer stdout did not confirm the workload temporary directory (exit code ${exitCode})${detail ? ': ' + detail : ''}`);
  };
  if (text === undefined) throw unverified();
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw unverified(); }
  const report = tempReportSchema.safeParse(value);
  if (!report.success) throw unverified();
  const data = report.data;
  if ('error' in data && data.error === 'scratch-unavailable') {
    throw new BridgeError('WINDOWS_PROCESSCONTAINER_TEMP_UNAVAILABLE', 'ProcessContainer scratch storage is missing or is not an accessible directory; the workload was not started');
  }
  if ('error' in data || Object.values(data.observed).some(value => value !== scratch)) {
    throw new BridgeError('WINDOWS_PROCESSCONTAINER_TEMP_UNAVAILABLE', 'ProcessContainer could not set TEMP, TMP and os.tmpdir() to its scratch directory; the workload was not started');
  }
  return { policy: { TEMP: scratch, TMP: scratch }, ...data };
}

function windowsExitCode(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= -0x80000000 && value <= 0xffffffff
    ? value >>> 0 : undefined;
}

function invalidProcessContainerLog(): BridgeError {
  return new BridgeError('TEST_EXECUTION_UNVERIFIED', 'ProcessContainer log did not confirm the base tier, network policy, process outcome, and teardown');
}

function parseProcessContainerTeardown(text: string) {
  const expected = new Set(['mxc.ProcessExited', 'mxc.ProcessTimedOut', 'mxc.NetworkPolicyApplied', 'mxc.SandboxTornDown']);
  const events = new Map<string, Record<string, unknown>>();
  if (!text.endsWith('\n')) throw invalidProcessContainerLog();
  for (const line of text.split(/\r?\n/)) {
    const match = /^\[\d+\] (\{.*\})$/.exec(line);
    if (!match) continue;
    let event: Record<string, unknown>;
    try { event = JSON.parse(match[1]!); } catch { continue; }
    if (typeof event.event !== 'string' || !expected.has(event.event)) continue;
    if (events.has(event.event) || event.backend !== 'processcontainer' || event.tier !== tier) throw invalidProcessContainerLog();
    events.set(event.event, event);
  }
  const applied = events.get('mxc.NetworkPolicyApplied'), tornDown = events.get('mxc.SandboxTornDown');
  const exited = events.get('mxc.ProcessExited'), timedOut = events.get('mxc.ProcessTimedOut');
  if (tornDown?.status !== 'success' ||
      typeof tornDown.pid !== 'number' || !Number.isInteger(tornDown.pid) || tornDown.pid <= 0 ||
      (exited && exited.pid !== tornDown.pid) || (timedOut && timedOut.pid !== tornDown.pid)) throw invalidProcessContainerLog();
  return { applied, exited, timedOut };
}

function processContainerOutcome({ applied, exited, timedOut }: ReturnType<typeof parseProcessContainerTeardown>,
  code: number | null, network: boolean): 'exited' | 'timeout' {
  const exitCode = windowsExitCode(code);
  if (applied?.status !== 'success' || (!network && applied.default_policy !== 'block') ||
      (exited && (exitCode === undefined || windowsExitCode(exited.exit_code) !== exitCode))) throw invalidProcessContainerLog();
  if (timedOut) return 'timeout';
  if (!exited || exitCode === undefined) throw invalidProcessContainerLog();
  return 'exited';
}

export function readProcessContainerLog(text: string, code: number | null, network: boolean): 'exited' | 'timeout' {
  return processContainerOutcome(parseProcessContainerTeardown(text), code, network);
}

async function readPrivateLog(file: string): Promise<string> {
  try {
    const before = await lstat(file, { bigint: true });
    if (!sameFile(before, before) || before.size > BigInt(logBytes)) throw new Error('Invalid log file');
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      if (!sameFile(before, await handle.stat({ bigint: true }))) throw new Error('Log replaced');
      const bytes = Buffer.alloc(Number(before.size));
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) throw new Error('Log truncated');
        offset += bytesRead;
      }
      if (!sameFile(before, await handle.stat({ bigint: true }))) throw new Error('Log changed');
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } finally { await handle.close(); }
  } catch { throw new BridgeError('TEST_EXECUTION_UNVERIFIED', 'ProcessContainer log is missing, unreadable, or exceeds its byte limit'); }
}

async function ownedDirectory(parent: string, prefix: string) {
  const directory = await mkdtemp(path.join(parent, prefix));
  const stat = await lstat(directory, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink() || path.relative(directory, realpathSync.native(directory))) {
    throw new BridgeError('UNSAFE_RUNTIME_PATH', 'ProcessContainer temporary directory was replaced or linked');
  }
  return { directory, dev: String(stat.dev), ino: String(stat.ino), birthtimeNs: String(stat.birthtimeNs) };
}

async function removeStorage(storage: Partial<ProcessContainerStorage>, parents: { scratch: string; log: string }): Promise<void> {
  const directories = [['scratch', scratchPrefix], ['log', logPrefix]] as const;
  const removals = await Promise.allSettled(directories.map(async ([kind, prefix]) => {
    const entry = storage[kind];
    if (!entry) return;
    if (path.relative(parents[kind], path.dirname(entry.directory)) || !path.basename(entry.directory).startsWith(prefix)) {
      throw new BridgeError('UNSAFE_RUNTIME_PATH', 'ProcessContainer cleanup directory is outside its trusted parent');
    }
    assertNoLinkAncestrySync(entry.directory);
    const stat = await lstat(entry.directory, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (!stat) return;
    if (String(stat.dev) !== entry.dev || String(stat.ino) !== entry.ino || String(stat.birthtimeNs) !== entry.birthtimeNs) {
      throw new BridgeError('UNSAFE_RUNTIME_PATH', 'ProcessContainer cleanup directory identity changed');
    }
    await removeOwned([[entry.directory, prefix, stat]], parents[kind]);
  }));
  const failed = removals.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
}

export const processContainerStartSkewMs = 1000;

export async function confirmProcessContainerExit(launch: RecordedLaunch, signal?: AbortSignal,
  reconcile = reconcileLaunchIdentity, list = processContainerExecutor.listIdentities): Promise<boolean> {
  const pid = launch.pid;
  if (pid === undefined || !Number.isInteger(pid) || pid <= 1 || !Number.isFinite(launch.spawnedAt)) return false;
  const listing = async () => {
    const identities = await list(signal);
    if (!identities.some(identity => identity.pid === process.pid)) throw new Error('Could not verify the Windows process listing');
    if (launch.start && identities.some(identity => identity.parentPid === pid && !Number.isFinite(startOrder(identity, 'win32')))) {
      throw new Error('Could not verify the start time of a ProcessContainer child');
    }
    return identities;
  };
  if (!launch.start) {
    const identities = await listing().catch(() => undefined);
    if (!identities || signal?.aborted) return false;
    const earliest = launch.spawnedAt - processContainerStartSkewMs;
    return !identities.some(identity => {
      if (identity.pid === pid) return true;
      if (identity.parentPid !== pid) return false;
      const start = startOrder(identity, 'win32');
      return !Number.isFinite(start) || start >= earliest;
    });
  }
  // The controller owns teardown; recovery only observes the recorded identity and descendants.
  const outcome = await reconcile(launch, {
    platform: 'win32', currentStart: () => undefined, graceMs: 0,
    list: listing,
  });
  return !signal?.aborted && outcome.verified;
}

async function controllerAbsentWithoutPid(log: string): Promise<boolean> {
  const root = await windowsInstallationRoot();
  if (!root) return false;
  return await inspectWindows(root, { orphanLogArgument: ' --log-file ' + quoteWindowsArgument(log) }) === 'absent';
}

export async function recoverProcessContainer(launch: RecordedLaunch, stateDirectory: string, storage: ProcessContainerStorage,
  reconcile = reconcileLaunchIdentity, controllerAbsent = controllerAbsentWithoutPid): Promise<boolean> {
  if (!storage.exitConfirmed) {
    const ended = launch.pid === undefined ? await controllerAbsent(path.join(storage.log.directory, 'execution.log')) :
      await confirmProcessContainerExit(launch, undefined, reconcile);
    if (!ended) return false;
  }
  await removeStorage(storage, { scratch: path.dirname(storage.scratch.directory), log: realpathSync.native(stateDirectory) });
  return true;
}

// Overrides are module-level test injection only; the bridge supplies none.
export function createProcessContainerExecutor(deps = { prepare, bundledImage, verifyMxcImage, spawn }) {
  async function invoke(prepared: Prepared, makeArgs: () => string[], settings: {
    limit: number; probe: boolean; signal?: AbortSignal; deadline?: number;
    beforeLaunch?: () => void; onProcess?: ExecutionSettings['onProcess'];
    tempMarker?: string;
    workload?: { started: boolean; closed: boolean };
  }) {
    const bundled = deps.bundledImage();
    settings.beforeLaunch?.();
    const exe = await deps.verifyMxcImage(bundled, settings.signal);
    // Nothing asynchronous may intervene between the final hash and CreateProcess.
    const args = makeArgs();
    if ([exe, ...args].map(quoteWindowsArgument).join(' ').length + 1 > 32767) {
      throw new BridgeError('INVALID_TEST_COMMAND', 'Encoded ProcessContainer policy exceeds the Windows command-line limit; shorten the command or paths');
    }
    assertRunning(settings.signal, settings.deadline);
    return new Promise<{ code: number | null; stdout: string; output: string; truncated: boolean; timedOut: boolean; tempLine?: string; workloadUnavailable: boolean }>((resolve, reject) => {
      const launchFailure = () => new BridgeError(settings.probe ? 'WINDOWS_PROCESSCONTAINER_PROBE_FAILED' : 'WINDOWS_PROCESSCONTAINER_LAUNCH_FAILED',
        'Could not launch the verified wxc-exec.exe; check that Windows permits this installed binary');
      let child: ChildProcessWithoutNullStreams;
      try {
        child = deps.spawn(exe, args, { cwd: path.win32.join(prepared.root, 'System32'),
          env: minimalEnvironment(prepared.root), windowsHide: true, shell: false, stdio: 'pipe' });
      } catch { reject(launchFailure()); return; }
      if (settings.workload) settings.workload.started = true;
      let stdout = '', output = '', length = 0, truncated = false, timedOut = false, launchError = false, streamError = false;
      const tempPrefix = settings.tempMarker && settings.tempMarker + ' ';
      const unavailableLine = tempPrefix && '\n' + tempPrefix + workloadUnavailableToken + '\n';
      let stdoutTail = '';
      let firstLine = tempPrefix === undefined ? undefined : '';
      let tempLine: string | undefined;
      let stopTimer: NodeJS.Timeout | undefined;
      let stopped = false;
      const controllerClosed = new AbortController();
      const stop = () => {
        if (stopTimer || stopped) return;
        try { child.kill(); } catch { /* the close event or the watchdog settles the launch */ }
        stopTimer = setTimeout(() => {
          stopped = true;
          controllerClosed.abort();
          settings.signal?.removeEventListener('abort', stop);
          clearTimeout(timer);
          child.unref();
          reject(timedOut && !settings.probe ? processContainerWatchdogTimeout() :
            new BridgeError(settings.probe ? 'WINDOWS_PROCESSCONTAINER_PROBE_FAILED' : 'PROCESS_CLEANUP_UNVERIFIED',
              'wxc-exec.exe did not close its process streams before the termination grace period expired'));
          child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
        }, processContainerTimeoutGraceMs);
        stopTimer.unref();
      };
      const timeout = settings.deadline !== undefined && !settings.probe
        ? Math.max(1, settings.deadline - Date.now()) + processContainerTimeoutGraceMs : probeMs;
      const timer = setTimeout(() => { timedOut = true; stop(); }, timeout);
      timer.unref();
      settings.signal?.addEventListener('abort', stop, { once: true });
      const appendOutput = (text: string) => {
        if (output.length + text.length > settings.limit) truncated = true;
        output = (output + text).slice(-settings.limit);
      };
      const append = (stream: 'stdout' | 'stderr') => (chunk: Buffer | string) => {
        if (settings.probe) {
          length += Buffer.byteLength(chunk);
          if (length > settings.limit) { truncated = true; stop(); return; }
        }
        let text = String(chunk);
        if (settings.probe && stream === 'stdout') stdout += text;
        if (stream === 'stdout' && unavailableLine) {
          stdoutTail = (stdoutTail + text.slice(-unavailableLine.length)).slice(-unavailableLine.length);
        }
        if (stream === 'stdout' && tempPrefix && firstLine !== undefined) {
          const newline = text.indexOf('\n');
          if (firstLine.length + (newline < 0 ? text.length : newline) <= tempLineLimit) {
            if (newline < 0) { firstLine += text; return; }
            const line = firstLine + text.slice(0, newline);
            if (line.startsWith(tempPrefix)) {
              tempLine = line.slice(tempPrefix.length);
              text = text.slice(newline + 1);
              firstLine = '';
            }
          }
          appendOutput(firstLine);
          firstLine = undefined;
        }
        appendOutput(text);
      };
      if (!settings.probe) { child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8'); }
      child.stdout.on('data', append('stdout'));
      child.stderr.on('data', append('stderr'));
      for (const stream of [child.stdout, child.stderr]) stream.on('error', () => { streamError = true; stop(); });
      child.stdin.on('error', () => {}); // Neither invocation provides input.
      child.stdin.end();
      child.once('error', () => { launchError = true; });
      const registered = Promise.resolve().then(() => {
        if (child.pid !== undefined) return settings.onProcess?.(child, controllerClosed.signal);
      }).catch(error => { stop(); return { error }; });
      child.once('close', async code => {
        if (stopped) return;
        stopped = true;
        controllerClosed.abort();
        if (settings.workload) {
          settings.workload.closed = true;
          if (launchError && child.pid === undefined) settings.workload.started = false;
        }
        clearTimeout(timer);
        if (stopTimer) clearTimeout(stopTimer);
        settings.signal?.removeEventListener('abort', stop);
        const registration = await registered;
        if (registration) { reject(registration.error); return; }
        if (launchError) {
          reject(launchFailure());
          return;
        }
        if (streamError) {
          reject(new BridgeError(settings.probe ? 'WINDOWS_PROCESSCONTAINER_PROBE_FAILED' : 'TEST_EXECUTION_UNVERIFIED',
            'Could not capture wxc-exec.exe output'));
          return;
        }
        if (firstLine !== undefined) appendOutput(firstLine);
        const redacted = redactDiagnostic(output, {});
        resolve({ code, stdout, output: redacted.slice(-settings.limit), truncated: truncated || redacted.length > settings.limit, timedOut, tempLine,
          workloadUnavailable: unavailableLine !== undefined && stdoutTail.endsWith(unavailableLine) });
      });
    });
  }

  async function probe(prepared: Prepared, signal?: AbortSignal, deadline?: number): Promise<void> {
    const result = await invoke(prepared, () => ['--probe'], { limit: probeBytes, probe: true, signal, deadline });
    assertRunning(signal, deadline);
    if (result.timedOut) failProbe('timed out');
    if (result.truncated) failProbe('output exceeded its byte limit');
    if (result.code !== 0) failProbe(`exit code ${result.code ?? 'unavailable'}${result.output ? ': ' + redactExecutionDiagnostic(result.output) : ''}`);
    const shape = z.object({ tier: z.string().optional(), warnings: z.array(z.string()),
      probes: z.object({ baseContainerApiPresent: z.boolean() }), error: z.unknown().optional() });
    let value: unknown;
    try { value = JSON.parse(result.stdout); } catch { failProbe('invalid JSON'); }
    const parsed = shape.safeParse(value);
    if (!parsed.success) failProbe('invalid response fields');
    const data = parsed.data;
    if (!data.probes.baseContainerApiPresent && data.tier === undefined) {
      const detail = typeof data.error === 'string' ? redactExecutionDiagnostic(data.error) : '';
      throw new BridgeError('WINDOWS_PROCESSCONTAINER_PSEC_UNAVAILABLE',
        'ProcessContainer requires Windows PSEC. For Linux workloads, Microsoft MXC WSLC requires WSL 3.0.5 or newer.' + (detail ? ' ' + detail : ''));
    }
    if (!data.probes.baseContainerApiPresent || data.tier !== tier || data.error !== undefined) {
      failProbe('the base-container tier was not confirmed');
    }
  }

  return {
    listIdentities: listProcessContainerIdentities,
    async preflight(command: TestCommand, settings: Settings): Promise<void> {
      await probe(await deps.prepare(command, settings), settings.signal);
    },
    async execute(command: TestCommand, settings: ExecutionSettings) {
      assertRunning(settings.signal, settings.deadline);
      const prepared = await deps.prepare(command, settings);
      await probe(prepared, settings.signal, settings.deadline);
      const storage: Partial<ProcessContainerStorage> = {};
      const workload = { started: false, closed: false };
      let recorded = false;
      let interrupted = false;
      let teardown: ReturnType<typeof parseProcessContainerTeardown> | undefined;
      try {
        const scratch = storage.scratch = await ownedDirectory(prepared.temp, scratchPrefix);
        const logDirectory = storage.log = await ownedDirectory(prepared.state, logPrefix);
        const log = path.join(logDirectory.directory, 'execution.log');
        assertRunning(settings.signal, settings.deadline);
        const containerId = randomUUID().replaceAll('-', '');
        const tempMarker = 'black-gravity-temp-' + randomUUID();
        const sent: { policy?: ReturnType<typeof makeProcessContainerPolicy>; sha256?: string } = {};
        let logError: unknown;
        const result = await invoke(prepared, () => {
          const timeout = Math.max(1, settings.deadline - Date.now());
          const policy = makeProcessContainerPolicy(prepared, scratch.directory, settings.sandbox.network, timeout, containerId, tempMarker);
          const json = JSON.stringify(policy);
          sent.policy = policy;
          sent.sha256 = createHash('sha256').update(json).digest('hex');
          return ['--config-base64', Buffer.from(json).toString('base64'), '--log-file', log];
        }, {
          limit: settings.sandbox.maxOutputChars, probe: false, signal: settings.signal, deadline: settings.deadline,
          tempMarker,
          beforeLaunch: () => { settings.onLaunch({ scratch, log: logDirectory }); recorded = true; },
          onProcess: settings.onProcess,
          workload,
        }).finally(async () => {
          if (workload.started && workload.closed) {
            try { teardown = parseProcessContainerTeardown(await readPrivateLog(log)); }
            catch (error) { logError = error; }
          }
        });
        if (result.timedOut) throw processContainerWatchdogTimeout();
        assertRunning(settings.signal);
        if (!teardown) throw logError ?? invalidProcessContainerLog();
        if (processContainerOutcome(teardown, result.code, settings.sandbox.network) === 'timeout') {
          throw new BridgeError('TASK_TIMEOUT', 'Windows ProcessContainer reported a workload timeout');
        }
        const { policy, sha256: policySha256 } = sent;
        if (!policy || !policySha256) throw new BridgeError('TEST_EXECUTION_UNVERIFIED', 'No ProcessContainer policy was recorded for this execution');
        if (result.workloadUnavailable) {
          throw new BridgeError('TEST_EXECUTION_UNVERIFIED', 'ProcessContainer could not start the Node.js workload or obtain its exit status');
        }
        const exitCode = windowsExitCode(result.code)!;
        const processContainer = processContainerReceiptSchema.parse({
          policy: { ...policy, process: { ...policy.process, env: policy.process.env.map(entry => entry.split('=', 1)[0]!) } },
          policySha256, mxcVersion: mxc.version, executableSha256: mxc.exe.sha256,
          node: prepared.node, tier,
          temp: verifiedTempReport(result.tempLine, scratch.directory, exitCode, result.output),
          workloadCommandLine: prepared.commandLine,
        });
        return { exitCode, output: result.output, truncated: result.truncated, processContainer };
      } catch (error) {
        interrupted = error instanceof BridgeError && (error.code === 'TASK_CANCELLED' || error.code === 'TASK_TIMEOUT');
        throw error;
      } finally {
        if (!workload.started || teardown || (workload.closed && await settings.confirmExit?.().catch(() => false))) {
          try {
            if (recorded) settings.onExitConfirmed?.();
            await removeStorage(storage, { scratch: prepared.temp, log: prepared.state });
            if (recorded) settings.onCleanup();
          } catch (error) {
            if (!recorded || !interrupted) throw error;
          }
        }
      }
    },
  };
}

export const processContainerExecutor = createProcessContainerExecutor();
