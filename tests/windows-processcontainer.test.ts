import assert from 'node:assert/strict';
import { execFileSync, spawnSync, type spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { lstat, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CliAdapter } from '../src/cli-adapter.js';
import { loadConfig } from '../src/config.js';
import { upsertProcessCleanupMarkerEntrySync, readProcessCleanupMarkerSync, removeProcessCleanupMarkerEntrySync, type ProcessContainerStorage } from '../src/isolation.js';
import { createMcpServer } from '../src/mcp-server.js';
import { successOutputSchemas, testEvidenceSchema } from '../src/output-schemas.js';
import { listProcessIdentities, reconcileLaunchIdentity, type ProcessIdentity } from '../src/process-tree.js';
import { StateStore } from '../src/state-store.js';
import { TaskManager } from '../src/task-manager.js';
import { processContainerCommand, processContainerLaunchArgs, quoteWindowsArgument } from '../src/windows-processcontainer.js';
import { waitForTask } from './wait-for-task.js';

const sandbox = { readPaths: [], writePaths: [], network: false, childProcesses: true, maxOutputChars: 256 };
const command = { executable: 'node', args: ['-e', 'console.log(7)'] };
const node = { path: 'C:\\Program Files\\nodejs\\node.exe', version: '24.21.0' };
const probe = { tier: 'base-container', warnings: [], probes: { baseContainerApiPresent: true } };
type ProcessContainer = ReturnType<typeof import('../src/windows-processcontainer.js').createProcessContainerExecutor>;
type Settings = Parameters<ProcessContainer['execute']>[1];
type Policy = ReturnType<typeof import('../src/windows-processcontainer.js').makeProcessContainerPolicy>;
const invalidReceipt = { code: 'TEST_EXECUTION_UNVERIFIED' };

function rewrittenTemp(scratch: string): string {
  return path.join(scratch, 'Packages', 'sandbox.é', 'AC', 'Temp');
}

function runHostPolicy(policy: Policy, scratch: string, marker: string, args: string[]) {
  const windows = process.platform === 'win32';
  const quotedNode = quoteWindowsArgument(process.execPath);
  const launchArgs = processContainerLaunchArgs(args, scratch, marker);
  assert.equal(policy.process.commandLine, [quotedNode, ...launchArgs.map(quoteWindowsArgument)].join(' '));
  const env = Object.fromEntries(policy.process.env.map(binding => {
    const separator = binding.indexOf('=');
    return [binding.slice(0, separator), binding.slice(separator + 1)];
  }));
  assert.equal(env.TEMP, scratch);
  assert.equal(env.TMP, scratch);
  env.TEMP = env.TMP = rewrittenTemp(scratch);
  const result = spawnSync(process.execPath, windows ? [policy.process.commandLine.slice(quotedNode.length + 1)] : launchArgs, {
    ...(windows ? { argv0: quotedNode, windowsVerbatimArguments: true } : {}),
    env, cwd: policy.process.cwd, encoding: 'utf8', windowsHide: true, timeout: 30_000,
  });
  assert.ifError(result.error);
  assert.ok(result.status !== null, result.stderr);
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function expireWatchdogAfterLaunch(t: TestContext): void {
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', ((callback: (...args: unknown[]) => void, _delay?: number, ...args: unknown[]) =>
    schedule(callback, 0, ...args)) as typeof schedule, { times: 1 });
}

async function assertStorageRemoved(storage: ProcessContainerStorage | undefined) {
  assert.ok(storage);
  for (const { directory } of [storage.scratch, storage.log]) await assert.rejects(lstat(directory), { code: 'ENOENT' });
}

async function assertStorageRetained(storage: ProcessContainerStorage | undefined) {
  assert.ok(storage);
  for (const { directory } of [storage.scratch, storage.log]) assert.ok((await lstat(directory)).isDirectory());
}

function logFor(code: number, options: { tier?: string; network?: string; timeout?: boolean; teardown?: false } = {}) {
  const event = (event: string, data: object) => `[1796866127] ${JSON.stringify({
    event, backend: 'processcontainer', tier: options.tier ?? 'base-container', ...data,
  })}\n`;
  return '[1796866127] launching [1796866127] {"event":"mxc.ProcessExited","exit_code":99}\n' +
    event('mxc.NetworkPolicyApplied', { default_policy: options.network ?? 'block', status: 'success' }) +
    event(options.timeout ? 'mxc.ProcessTimedOut' : 'mxc.ProcessExited', { pid: 123, exit_code: code }) +
    (options.teardown === false ? '' : event('mxc.SandboxTornDown', { pid: 123, status: 'success' }));
}

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  constructor(readonly pid: number | undefined) { super(); }
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  finish(code: number | null) {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    if (code === null) this.signalCode = 'SIGTERM';
    this.emit('close', code, this.signalCode);
  }
  kill() { queueMicrotask(() => this.finish(null)); return true; }
  unref() {}
}

async function fixture(run: (fixture: {
  directory: string;
  image: string;
  pin: { bytes: number; sha256: string };
  settings: Settings;
  calls: string[];
  policies: string[];
  make: (options?: {
    probe?: unknown; probeCode?: number; log?: string | null; exitCode?: number; reportPid?: boolean;
    imagePath?: string; pid?: number;
    afterProbe?: () => Promise<void>; onHash?: () => void; onChild?: (child: FakeChild, log: string, tempLine: string) => void;
    runWorkload?: (policy: Policy, scratch: string, marker: string) => ReturnType<typeof runHostPolicy>;
    stdoutChunks?: (output: string, marker: string) => readonly (string | Buffer)[];
  }) => ProcessContainer;
}) => Promise<void>) {
  const { assertProcessContainerSelection, createProcessContainerExecutor, verifyMxcImage } =
    await import('../src/windows-processcontainer.js');
  const temp = await realpath(os.tmpdir()), directory = await mkdtemp(path.join(temp, 'black-gravity-mxc-test-'));
  const image = path.join(directory, 'wxc-exec.exe'), imageBytes = Buffer.from('fixed launcher bytes');
  await writeFile(image, imageBytes);
  const pin = { bytes: imageBytes.length, sha256: createHash('sha256').update(imageBytes).digest('hex') };
  const calls: string[] = [];
  const policies: string[] = [];
  const root = (process.platform === 'win32' && process.env.SystemRoot) || 'C:\\Windows';
  const scratchDirectories = new Set<string>();
  const settings: Settings = {
    copyDirectory: 'D:\\copies\\owned project', stateDirectory: directory, protectedPaths: [],
    maxFiles: 10000, sandbox, managedMcpConfig: false, deadline: Date.now() + 60_000,
    onLaunch: () => { calls.push('record'); }, onProcess: () => { calls.push('pid'); }, onCleanup: () => { calls.push('cleanup'); },
  };
  const make: Parameters<typeof run>[0]['make'] = (options = {}) => createProcessContainerExecutor({
    prepare: async (requested, input) => {
      assertProcessContainerSelection(input, 'win32', 'x64');
      const runtime = options.runWorkload ? { path: process.execPath, version: process.version } : node;
      const { args, commandLine } = processContainerCommand(requested, runtime.path);
      return { cwd: input.copyDirectory, state: input.stateDirectory, temp, root, node: runtime, args, commandLine, grants: [] };
    },
    bundledImage: () => options.imagePath ?? image,
    verifyMxcImage: async (file, signal, expected = pin) => {
      calls.push('hash');
      options.onHash?.();
      return verifyMxcImage(file, signal, expected);
    },
    spawn: ((exe: string, args: string[], spawnOptions: { shell: boolean; windowsHide: boolean; env: NodeJS.ProcessEnv; cwd: string }) => {
      assert.equal(exe, image);
      assert.equal(spawnOptions.shell, false);
      assert.equal(spawnOptions.windowsHide, true);
      assert.equal(spawnOptions.cwd, path.win32.join(root, 'System32'));
      assert.deepEqual(Object.keys(spawnOptions.env).sort(), ['PATH', 'SystemRoot', 'WINDIR']);
      const child = new FakeChild(options.reportPid === false ? undefined : options.pid ?? 4321);
      if (args[0] === '--probe') {
        calls.push('probe');
        void (async () => {
          await options.afterProbe?.();
          const payload = options.probe ?? probe;
          child.stdout.write(typeof payload === 'string' ? payload : JSON.stringify(payload));
          child.finish(options.probeCode ?? 0);
        })();
      } else {
        calls.push('load');
        assert.deepEqual([args[0], args[2]], ['--config-base64', '--log-file']);
        const json = Buffer.from(args[1]!, 'base64').toString('utf8');
        policies.push(json);
        const policy = JSON.parse(json) as Policy;
        const scratch = policy.filesystem.readwritePaths[1]!;
        const marker = /\bblack-gravity-temp-[0-9a-f-]{36}\b/.exec(policy.process.commandLine)?.[0];
        assert.ok(marker);
        assert.equal(path.dirname(scratch), temp);
        assert.match(path.basename(scratch), /^black-gravity-scratch-/);
        assert.ok(!scratchDirectories.has(scratch), 'Workload reused a scratch directory');
        scratchDirectories.add(scratch);
        assert.deepEqual(readdirSync(scratch), []);
        writeFileSync(path.join(scratch, 'work.txt'), 'test output');
        const delivered = rewrittenTemp(scratch);
        const report = { delivered: { TEMP: delivered, TMP: delivered }, observed: { TEMP: scratch, TMP: scratch, tmpdir: scratch } };
        const tempLine = `${marker} ${JSON.stringify(report)}\n`;
        options.onChild?.(child, args[3]!, tempLine);
        if (!options.onChild) {
          const workload = options.runWorkload?.(policy, scratch, marker);
          const code = workload?.code ?? options.exitCode ?? 0;
          const log = options.log === undefined ? logFor(code) : options.log;
          const output = workload?.stdout ?? tempLine + logFor(0);
          const chunks = options.stdoutChunks?.(output, marker) ?? [output];
          void (async () => {
            await Promise.resolve();
            if (log !== null) await writeFile(args[3]!, log);
            for (const chunk of chunks) child.stdout.write(chunk);
            child.stderr.write(workload?.stderr ?? ('x'.repeat(256) + '\n' + logFor(0) + 'Bearer fake-secret-value\n'));
            child.finish(code);
          })();
        }
      }
      return child;
    }) as unknown as typeof spawn,
  });
  try { await run({ directory, image, pin, settings, make, calls, policies }); }
  finally {
    for (const target of [...scratchDirectories, directory]) {
      await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}

test('ProcessContainer selection is explicit; the default and invalid value diagnostic are stable', () => {
  assert.equal(loadConfig({ BRIDGE_TEST_EXECUTOR: 'windows-processcontainer' }).testExecutor, 'windows-processcontainer');
  assert.equal(loadConfig({}).testExecutor, process.platform === 'win32' ? 'windows-lpac' : 'agy');
  assert.throws(() => loadConfig({ BRIDGE_TEST_EXECUTOR: 'wrong' }),
    /BRIDGE_TEST_EXECUTOR must be agy, windows-lpac, windows-processcontainer, or linux-bwrap/);
});

test('Windows quoting handles empty arguments, quotes, trailing backslashes and npm/npx without a shell', async () => {
  const { quoteWindowsArgument, processContainerCommand } = await import('../src/windows-processcontainer.js');
  assert.equal(quoteWindowsArgument(''), '""');
  assert.equal(quoteWindowsArgument('word\\'), 'word\\');
  assert.equal(quoteWindowsArgument('a b\\'), '"a b\\\\"');
  assert.equal(quoteWindowsArgument('a\\"b'), '"a\\\\\\"b"');
  const npx = processContainerCommand({ executable: 'npx.cmd', args: ['x & y'] }, node.path, file => {
    assert.equal(file, 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js');
    return 'C:\\Program Files\\nodejs\\node_modules\\NPM\\bin\\npx-cli.js';
  });
  assert.equal(npx.commandLine,
    '"C:\\Program Files\\nodejs\\node.exe" "C:\\Program Files\\nodejs\\node_modules\\NPM\\bin\\npx-cli.js" "x & y"');
  for (const arg of ['x\n[1] {}', 'x\0y', '\t']) {
    assert.throws(() => processContainerCommand({ ...command, args: [arg] }, node.path), { code: 'INVALID_TEST_COMMAND' });
  }
  assert.throws(() => processContainerCommand({ ...command, args: ['ghp_' + 'A'.repeat(36)] }, node.path),
    { code: 'INVALID_TEST_COMMAND', message: /Remove credentials/ });
});

test('Windows 8.3 aliases select the same Node and launch MXC by its physical path', { skip: process.platform !== 'win32' }, async t => {
  const { processContainerCommand, quoteWindowsArgument } = await import('../src/windows-processcontainer.js');
  await fixture(async ({ directory, image, make, settings, calls }) => {
    assert.ok(!/[%"!\r\n]/.test(directory));
    const result = spawnSync('cmd.exe', ['/d', '/u', '/v:off', '/c', `for %I in ("${directory}") do @echo "%~sI"`],
      { encoding: 'utf16le', windowsHide: true, windowsVerbatimArguments: true });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const shortPath = result.stdout.trim();
    assert.match(shortPath, /^"[^"]+"$/);
    const alias = shortPath.slice(1, -1);
    if (path.win32.relative(directory, alias) === '') {
      t.skip('Filesystem does not expose an 8.3 alias for the fixture path');
      return;
    }
    const nodePath = path.join(directory, 'node.exe');
    await writeFile(nodePath, 'fixture Node image');
    const requested = { executable: path.join(alias, 'node.exe'), args: [] };
    assert.equal(processContainerCommand(requested, nodePath).commandLine, quoteWindowsArgument(nodePath));
    await make({ imagePath: path.join(alias, path.basename(image)) }).preflight(command, settings);
    assert.deepEqual(calls, ['hash', 'probe']);
  });
});

test('the fixed Windows PowerShell module path is passed to inspection only', async () => {
  const { inspectWindows } = await import('../src/windows-processcontainer.js');
  const listing = await inspectWindows('D:\\Windows', { listProcesses: true }, undefined, async (executable, _args, options) => {
    assert.equal(executable, 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    assert.equal(options.timeout, 15000);
    assert.deepEqual(options.env, {
      SystemRoot: 'D:\\Windows', WINDIR: 'D:\\Windows', PATH: 'D:\\Windows\\System32',
      PSModulePath: [
        'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules',
        'D:\\Program Files\\PowerShell\\Modules',
        'D:\\Program Files\\PowerShell\\7\\Modules',
        'D:\\Program Files\\WindowsPowerShell\\Modules',
      ].join(';'),
      BG_MXC_INSPECT: '{"listProcesses":true}',
    });
    return { stdout: '10 1 ?\r\n' };
  });
  assert.equal(listing, '10 1 ?');

  await fixture(async ({ make, settings, policies }) => {
    await make().execute(command, settings);
    const policy = JSON.parse(policies[0]!) as { process: { env: string[] } };
    assert.ok(policy.process.env.every(binding => !/^PSModulePath=/i.test(binding)));
  });
});

test('the policy grants physical roots, uses only the scratch for user directories, and changes only egress for authorized networking', async () => {
  const { makeProcessContainerPolicy } = await import('../src/windows-processcontainer.js');
  const cwd = 'D:\\physical copy', scratch = 'D:\\scratch', system = 'C:\\Windows\\System32';
  const prepared = { cwd, state: 'D:\\state', temp: 'D:\\temp', root: 'C:\\Windows', node, ...processContainerCommand(command, node.path),
    grants: [{ path: 'D:\\extra read', rights: 'read' as const }, { path: 'D:\\extra write', rights: 'modify' as const }] };
  const containerId = '0'.repeat(32);
  const marker = 'test-marker';
  const denied = makeProcessContainerPolicy(prepared, scratch, false, 5000, containerId, marker);
  const commandLine = [node.path, ...processContainerLaunchArgs(command.args, scratch, marker)].map(quoteWindowsArgument).join(' ');
  assert.deepEqual(denied, {
    version: '1.0.0', containerId, containment: 'processcontainer',
    lifecycle: { destroyOnExit: true, preservePolicy: false },
    process: { commandLine, cwd, timeout: 5000, env: [
      'SystemRoot=C:\\Windows', 'WINDIR=C:\\Windows', `PATH=C:\\Program Files\\nodejs;${system}`,
      'PATHEXT=.COM;.EXE;.BAT;.CMD', `COMSPEC=${system}\\cmd.exe`,
      ...['TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'].map(key => `${key}=${scratch}`),
    ] },
    filesystem: { readwritePaths: [cwd, scratch, 'D:\\extra write'], readonlyPaths: ['C:\\Program Files\\nodejs', 'D:\\extra read'], deniedPaths: [] },
    network: { egress: { default: 'deny' }, ingress: { default: 'deny', hostLoopback: 'deny' } },
    ui: { disable: false, clipboard: 'none', injection: false },
    processContainer: { leastPrivilege: false, capabilities: [] },
  });
  assert.deepEqual(makeProcessContainerPolicy(prepared, scratch, true, 5000, containerId, marker),
    { ...denied, network: { ...denied.network, egress: { default: 'allow' } } });
});

test('the policy restores TEMP before Node preloads and refuses to run without scratch', async () => {
  await fixture(async ({ directory, make, settings }) => {
    const preload = path.join(directory, 'temp preload.cjs');
    const entry = path.join(directory, 'temp workload.cjs');
    await writeFile(preload, `
      globalThis.preloadTemp = { TEMP: process.env.TEMP, TMP: process.env.TMP, tmpdir: require('node:os').tmpdir() };
    `);
    await writeFile(entry, `
      const fs = require('node:fs');
      const tmpdir = require('node:os').tmpdir();
      fs.writeFileSync(require('node:path').join(tmpdir, 'wrote.txt'), 'scratch write');
      fs.writeSync(1, JSON.stringify({
        TEMP: process.env.TEMP, TMP: process.env.TMP, tmpdir, preloadTemp: globalThis.preloadTemp,
        argv: process.argv.slice(2), execArgv: process.execArgv,
      }) + '\\n');
      process.exit(process.platform === 'win32' ? (3221225477 | 0) : 7);
    `);
    const execArgv = ['-r', preload];
    const argv = ['with space', 'say "yes"', 'trailing slash \\', ''];
    const requested = { executable: 'node', args: [...execArgv, entry, ...argv] };
    const execution = { ...settings, copyDirectory: directory, sandbox: { ...sandbox, maxOutputChars: 4096 } };
    let forged: string | undefined;
    const result = await make({
      runWorkload: (policy, scratch, marker) => {
        const result = runHostPolicy(policy, scratch, marker, requested.args);
        assert.equal(readFileSync(path.join(scratch, 'wrote.txt'), 'utf8'), 'scratch write');
        return result;
      },
      stdoutChunks: (output, marker) => {
        forged = `${marker} {"forged":true}`;
        const bytes = Buffer.from(output + forged + '\n');
        const split = bytes.indexOf(Buffer.from('é')) + 1;
        assert.ok(split > 7);
        return [bytes.subarray(0, 7), bytes.subarray(7, split), bytes.subarray(split)];
      },
    }).execute(requested, execution);
    const receipt = result.processContainer;
    const scratch = receipt.policy.filesystem.readwritePaths[1]!;
    const restored = { TEMP: scratch, TMP: scratch, tmpdir: scratch };
    assert.equal(result.exitCode, process.platform === 'win32' ? 3221225477 : 7);
    assert.equal(result.truncated, false);
    const [observed, ...later] = result.output.trimEnd().split('\n');
    assert.deepEqual(JSON.parse(observed!), { ...restored, preloadTemp: restored, argv, execArgv });
    assert.deepEqual(later, [forged]);
    assert.deepEqual(receipt.temp, {
      policy: { TEMP: scratch, TMP: scratch },
      delivered: { TEMP: rewrittenTemp(scratch), TMP: rewrittenTemp(scratch) },
      observed: restored,
    });
    assert.equal(receipt.workloadCommandLine, [process.execPath, ...requested.args].map(quoteWindowsArgument).join(' '));
    const { readwritePaths, readonlyPaths } = receipt.policy.filesystem;
    const hostTemp = await realpath(os.tmpdir());
    for (const allowed of [...readwritePaths, ...readonlyPaths]) {
      const relative = path.relative(allowed, hostTemp);
      assert.ok(path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`),
        `Policy path ${allowed} grants access to the host TEMP`);
    }
    assert.ok(testEvidenceSchema.safeParse({
      command: 'node', exitCode: result.exitCode, output: result.output, sha256: 'a'.repeat(64),
      recordedAt: new Date().toISOString(), source: 'windows-executor', sandbox: 'windows-processcontainer', processContainer: receipt,
    }).success);

    const refused = { executable: 'node', args: ['-e', "require('node:fs').writeFileSync('unexpected.txt', 'ran')"] };
    await assert.rejects(make({ runWorkload: (policy, scratch, marker) => {
      rmSync(scratch, { recursive: true });
      const result = runHostPolicy(policy, scratch, marker, refused.args);
      assert.notEqual(result.code, 0);
      return result;
    } }).execute(refused, execution), { code: 'WINDOWS_PROCESSCONTAINER_TEMP_UNAVAILABLE', message: /scratch storage.*missing/ });
    await assert.rejects(lstat(path.join(directory, 'unexpected.txt')), { code: 'ENOENT' });
  });
});

test('a Node workload terminated without an exit code does not produce a receipt', { skip: process.platform !== 'linux' }, async () => {
  await fixture(async ({ directory, make, settings }) => {
    const requested = { executable: 'node', args: ['-e', "process.kill(process.pid, 'SIGKILL')"] };
    await assert.rejects(make({ runWorkload: (policy, scratch, marker) => {
      const result = runHostPolicy(policy, scratch, marker, requested.args);
      assert.equal(result.code, 1);
      assert.ok(result.stdout.endsWith(`\n${marker} workload-unavailable\n`));
      return result;
    } }).execute(requested, { ...settings, copyDirectory: directory }),
    { ...invalidReceipt, message: /could not start the Node\.js workload or obtain its exit status/ });
  });
});

test('a split workload failure line is detected at the end of stdout beyond the output limit', async () => {
  await fixture(async ({ make, settings }) => {
    const stdoutChunks = (output: string, marker: string) => [
      output, 'x'.repeat(256), '\n' + marker.slice(0, 8), marker.slice(8) + ' workload-', 'unavailable\n',
    ];
    const execution = { ...settings, sandbox: { ...sandbox, maxOutputChars: 24 } };
    await assert.rejects(make({ exitCode: 1, stdoutChunks }).execute(command, execution),
      { ...invalidReceipt, message: /could not start the Node\.js workload or obtain its exit status/ });
    const result = await make({ exitCode: 1, stdoutChunks: (output, marker) => [
      ...stdoutChunks(output, marker), 'later output\n',
    ] }).execute(command, execution);
    assert.equal(result.exitCode, 1);
  });
});

test('Windows npm scripts inherit restored TEMP through cmd.exe', { skip: process.platform !== 'win32' }, async () => {
  await fixture(async ({ directory, make, settings }) => {
    await writeFile(path.join(directory, 'package.json'), JSON.stringify({ scripts: { 'check-temp': 'node check-temp.cjs' } }));
    await writeFile(path.join(directory, 'check-temp.cjs'), `
      const tmpdir = require('node:os').tmpdir();
      require('node:fs').writeFileSync(require('node:path').join(tmpdir, 'npm-wrote.txt'), 'npm write');
      console.log(JSON.stringify({ TEMP: process.env.TEMP, TMP: process.env.TMP, tmpdir }));
    `);
    const requested = { executable: 'npm', args: ['--silent', '--no-update-notifier', '--offline', 'run', 'check-temp'] };
    const workload = processContainerCommand(requested, process.execPath);
    const result = await make({ runWorkload: (policy, scratch, marker) => {
      const result = runHostPolicy(policy, scratch, marker, workload.args);
      assert.equal(readFileSync(path.join(scratch, 'npm-wrote.txt'), 'utf8'), 'npm write');
      return result;
    } }).execute(requested, { ...settings, copyDirectory: directory, sandbox: { ...sandbox, maxOutputChars: 4096 } });
    assert.equal(result.exitCode, 0, result.output);
    const scratch = result.processContainer.policy.filesystem.readwritePaths[1];
    assert.deepEqual(JSON.parse(result.output), { TEMP: scratch, TMP: scratch, tmpdir: scratch });
  });
});

test('unsupported commands, child restrictions, managed MCP config and probe failures refuse the workload', async () => {
  const { assertProcessContainerSelection } = await import('../src/windows-processcontainer.js');
  for (const [platform, arch, nativeX64] of [['linux', 'x64', true], ['win32', 'arm64', false], ['win32', 'x64', false]] as const) {
    assert.throws(() => assertProcessContainerSelection({ sandbox, managedMcpConfig: false }, platform, arch, nativeX64),
      { code: 'WINDOWS_PROCESSCONTAINER_UNSUPPORTED' });
  }
  await fixture(async ({ make, settings, calls }) => {
    await assert.rejects(make().preflight({ executable: 'C:\\copy\\node.exe', args: [] }, settings),
      { code: 'WINDOWS_PROCESSCONTAINER_COMMAND_UNSUPPORTED' });
    await assert.rejects(make().preflight(command, { ...settings, sandbox: { ...sandbox, childProcesses: false } }),
      { code: 'SANDBOX_PERMISSIONS_UNSUPPORTED' });
    await assert.rejects(make().preflight(command, { ...settings, managedMcpConfig: true }),
      { code: 'WINDOWS_PROCESSCONTAINER_MCP_CONFIG_UNSUPPORTED' });
    assert.equal(calls.length, 0);
    const missing = { warnings: [], probes: { baseContainerApiPresent: false }, error: 'missing API' };
    await assert.rejects(make({ probe: missing }).preflight(command, settings),
      { code: 'WINDOWS_PROCESSCONTAINER_PSEC_UNAVAILABLE', message: /PSEC.*WSLC.*WSL 3\.0\.5/ });
    for (const options of [{ probe: '{' }, { probe: { ...probe, tier: 'other' } }, { probeCode: 7 }, { probe: 'x'.repeat(65537) }]) {
      await assert.rejects(make(options).preflight(command, settings), { code: 'WINDOWS_PROCESSCONTAINER_PROBE_FAILED' });
    }
    assert.ok(calls.includes('probe'));
    assert.ok(!calls.includes('load'));
  });
});

test('missing, linked, and changed executables are refused; a fresh hash precedes probe and workload', async () => {
  const { verifyMxcImage } = await import('../src/windows-processcontainer.js');
  await fixture(async ({ image, pin, directory, make, settings, calls }) => {
    const gone = path.join(directory, 'missing.exe');
    await assert.rejects(verifyMxcImage(gone), { code: 'WINDOWS_PROCESSCONTAINER_BINARY_MISSING' });
    await assert.rejects(verifyMxcImage(directory), { code: 'WINDOWS_PROCESSCONTAINER_BINARY_INVALID' });
    const link = path.join(directory, process.platform === 'win32' ? 'junction.exe' : 'link.exe');
    await symlink(process.platform === 'win32' ? directory : image, link, process.platform === 'win32' ? 'junction' : 'file');
    await assert.rejects(verifyMxcImage(link), { code: 'WINDOWS_PROCESSCONTAINER_BINARY_INVALID' });
    const alias = path.join(directory, 'linked-parent');
    await symlink(directory, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(verifyMxcImage(path.join(alias, path.basename(image)), undefined, pin),
      { code: 'WINDOWS_PROCESSCONTAINER_BINARY_INVALID' });
    const executor = make({ afterProbe: () => writeFile(image, 'other launcher bytes') });
    await assert.rejects(executor.execute(command, settings), { code: 'WINDOWS_PROCESSCONTAINER_BINARY_INVALID' });
    assert.deepEqual(calls, ['hash', 'probe', 'record', 'hash', 'cleanup']);
  });
});

test('private log is the only exit and teardown evidence; nonzero workload status retains a strict redacted receipt', async () => {
  const { readProcessContainerLog } = await import('../src/windows-processcontainer.js');
  const { mxc } = await import('../src/mxc-pin.js');
  await fixture(async ({ make, settings, calls, policies }) => {
    const result = await make({ exitCode: 7 }).execute(command, settings);
    assert.deepEqual(calls, ['hash', 'probe', 'record', 'hash', 'load', 'pid', 'cleanup']);
    assert.equal(result.exitCode, 7);
    assert.equal(result.truncated, true);
    assert.ok(result.output.length <= sandbox.maxOutputChars);
    assert.doesNotMatch(result.output, /fake-secret-value/);
    assert.equal(result.processContainer.executableSha256, mxc.exe.sha256);
    assert.equal(result.processContainer.policySha256, createHash('sha256').update(policies[0]!).digest('hex'));
    assert.equal(result.processContainer.tier, 'base-container');
    assert.ok(result.processContainer.policy.process.env.includes('TEMP'));
    assert.ok(result.processContainer.policy.process.env.every(env => !env.includes('=')));
    const evidence = { command: 'node', exitCode: 7, output: result.output, sha256: 'a'.repeat(64), recordedAt: new Date().toISOString(),
      source: 'windows-executor', sandbox: 'windows-processcontainer', processContainer: result.processContainer };
    const { temp, workloadCommandLine, ...incomplete } = result.processContainer;
    for (const processContainer of [incomplete, { ...incomplete, temp }, { ...incomplete, workloadCommandLine }]) {
      assert.equal(testEvidenceSchema.safeParse({ ...evidence, processContainer }).success, false);
    }
    assert.ok(!testEvidenceSchema.safeParse({ ...evidence, processContainer: {
      ...result.processContainer, policy: { ...result.processContainer.policy,
        process: { ...result.processContainer.policy.process, env: ['TEMP=value'] } },
    } }).success);
    const scratch = result.processContainer.policy.filesystem.readwritePaths[1]!;
    assert.deepEqual(result.processContainer.policy.filesystem, {
      readwritePaths: [settings.copyDirectory, scratch], readonlyPaths: [path.win32.dirname(node.path)], deniedPaths: [],
    });
    await assert.rejects(lstat(scratch), { code: 'ENOENT' });
    const success = await make().execute(command, settings);
    const nextScratch = success.processContainer.policy.filesystem.readwritePaths[1]!;
    assert.notEqual(nextScratch, scratch);
    await assert.rejects(lstat(nextScratch), { code: 'ENOENT' });
    for (const log of [null, logFor(0).slice(0, -2), 'x'.repeat(1024 * 1024 + 1), logFor(7),
      logFor(0, { tier: 'other' }), logFor(0, { network: 'allow' })]) {
      await assert.rejects(make({ log }).execute(command, settings), invalidReceipt);
    }
    const noStdout = () => [];
    const invalidStdout: Array<(output: string, marker: string) => string[]> = [
      noStdout,
      output => ['load output\n', output],
      (_output, marker) => [`${marker} {invalid}\n`],
      (_output, marker) => [`${marker} {"delivered":{"TEMP":"bad\\u0000","TMP":null},"error":"scratch-unavailable"}\n`],
      (_output, marker) => [`${marker} {"delivered":{"TEMP":null,"TMP":null,"extra":true},"error":"scratch-unavailable"}\n`],
      output => [output.split('\n', 1)[0]!],
      output => [output.split('\n', 1)[0]!, ' '.repeat(64 * 1024), '\n'],
    ];
    for (const stdoutChunks of invalidStdout) {
      await assert.rejects(make({ exitCode: 7, stdoutChunks }).execute(command, settings), error => {
        assert.ok(error instanceof Error && 'code' in error);
        assert.equal(error.code, invalidReceipt.code);
        assert.match(error.message, /stdout did not confirm.*exit code 7\b/);
        assert.doesNotMatch(error.message, /fake-secret-value/);
        if (stdoutChunks === noStdout) assert.match(error.message, /Bearer \[redacted\]/);
        return true;
      });
    }
    await assert.rejects(make({ stdoutChunks: (_output, marker) => [
      `${marker} {"delivered":{"TEMP":null,"TMP":null},"observed":{"TEMP":null,"TMP":null,"tmpdir":"other"}}\n`,
    ] }).execute(command, settings), { code: 'WINDOWS_PROCESSCONTAINER_TEMP_UNAVAILABLE', message: /could not set TEMP/ });
    await assert.rejects(make({ log: null, stdoutChunks: () => [] }).execute(command, settings),
      { ...invalidReceipt, message: /ProcessContainer log/ });
    assert.equal(readProcessContainerLog(logFor(0, { network: 'allow' }), 0, true), 'exited');
  });
});

test('an oversized encoded policy is rejected after probing and before launching a workload', async () => {
  await fixture(async ({ make, settings, calls }) => {
    const large = { executable: 'node', args: Array.from({ length: 10 }, () => 'x'.repeat(4000)) };
    await assert.rejects(make().execute(large, settings), { code: 'INVALID_TEST_COMMAND', message: /Windows command-line limit/ });
    assert.deepEqual(calls, ['hash', 'probe', 'record', 'hash', 'cleanup']);
  });
});

test('an invalid cleanup record prevents launch and leaves no marker or directories', async () => {
  await fixture(async ({ directory, make, settings, calls }) => {
    const project = { gitDirectory: directory };
    let created: ProcessContainerStorage | undefined;
    await assert.rejects(make().execute(command, {
      ...settings,
      onLaunch: storage => {
        created = storage;
        upsertProcessCleanupMarkerEntrySync(project, {
          launchId: 'launch', taskId: 'task', provider: 'windows-processcontainer', spawnedAt: new Date().toISOString(),
          processContainerStorage: { ...storage, scratch: { ...storage.scratch, ino: 'invalid' } },
        });
      },
    }), { code: 'PROCESS_CLEANUP_UNVERIFIED' });
    assert.deepEqual(calls, ['hash', 'probe']);
    assert.equal(readProcessCleanupMarkerSync(project), undefined);
    await assertStorageRemoved(created);
  });
});

test('cancellation during hashing or execution and a verified policy timeout cannot launch a later workload', async () => {
  await fixture(async ({ make, settings, calls }) => {
    const before = new AbortController();
    await assert.rejects(make({ onHash: () => before.abort() }).execute(command, { ...settings, signal: before.signal }),
      { code: 'TASK_CANCELLED' });
    assert.deepEqual(calls, ['hash']);
    calls.length = 0;
    const probing = new AbortController();
    await assert.rejects(make({ afterProbe: async () => { probing.abort(); } }).execute(command, { ...settings, signal: probing.signal }),
      { code: 'TASK_CANCELLED' });
    assert.deepEqual(calls, ['hash', 'probe']);
    calls.length = 0;
    const during = new AbortController();
    const retired: ProcessContainerStorage[] = [];
    const onLaunch = (storage: ProcessContainerStorage) => { retired.push(storage); settings.onLaunch(storage); };
    await assert.rejects(make({ onChild: (_child, log) => {
      writeFileSync(log, logFor(0));
      queueMicrotask(() => during.abort());
    } }).execute(command, { ...settings, signal: during.signal, onLaunch }), { code: 'TASK_CANCELLED' });
    assert.equal(calls.filter(call => call === 'load').length, 1);
    assert.equal(calls.at(-1), 'cleanup');
    await assert.rejects(make({ log: logFor(0, { timeout: true }), stdoutChunks: () => [] }).execute(command, { ...settings, onLaunch }), { code: 'TASK_TIMEOUT' });
    assert.equal(retired.length, 2);
    for (const storage of retired) await assertStorageRemoved(storage);
    calls.length = 0;
    await assert.rejects(make().execute(command, { ...settings, deadline: Date.now() - 1 }), { code: 'TASK_TIMEOUT' });
    assert.deepEqual(calls, []);
  });
});

test('the watchdog preserves scratch and log storage when stopping the controller does not prove teardown', async t => {
  await fixture(async ({ make, settings, calls }) => {
    let keepAlive: NodeJS.Timeout | undefined;
    const confirmExit = t.mock.fn(async () => true);
    let storage: ProcessContainerStorage | undefined;
    try {
      await assert.rejects(make({ onChild: child => {
        child.kill = () => true;
        keepAlive = setTimeout(() => {}, 10000);
        expireWatchdogAfterLaunch(t);
      } }).execute(command, {
        ...settings, confirmExit, onLaunch: value => { storage = value; settings.onLaunch(value); },
      }),
        { code: 'TASK_TIMEOUT', message: /exceeded the Windows policy timeout/ });
      assert.equal(calls.filter(call => call === 'load').length, 1);
      assert.equal(confirmExit.mock.callCount(), 0);
      assert.ok(!calls.includes('cleanup'));
      await assertStorageRetained(storage);
    } finally { clearTimeout(keepAlive); }
  });
});

test('forcing inherited streams closed after the controller exit does not confirm cleanup', async t => {
  await fixture(async ({ make, settings, calls }) => {
    const abort = new AbortController();
    const launched: { child?: FakeChild; storage?: ProcessContainerStorage } = {};
    let keepAlive: NodeJS.Timeout | undefined;
    const confirmExit = t.mock.fn(async () => true);
    try {
      const executor = make({ onChild: (child, log) => {
        launched.child = child;
        writeFileSync(log, logFor(0));
        child.exitCode = 0;
        child.stdout.once('close', () => child.emit('close', 0));
        keepAlive = setTimeout(() => {}, 10000);
        queueMicrotask(() => abort.abort());
      } });
      await assert.rejects(executor.execute(command, {
        ...settings, signal: abort.signal, confirmExit,
        onLaunch: storage => { launched.storage = storage; settings.onLaunch(storage); },
      }), { code: 'PROCESS_CLEANUP_UNVERIFIED' });
      assert.equal(launched.child?.stdout.destroyed, true);
      assert.equal(confirmExit.mock.callCount(), 0);
      assert.ok(!calls.includes('cleanup'));
      await assertStorageRetained(launched.storage);
    } finally {
      clearTimeout(keepAlive);
    }
  });
});

test('a controller that exits without SandboxTornDown needs independent exit confirmation before cleanup', async () => {
  await fixture(async ({ make, settings }) => {
    for (const confirmed of [false, true]) {
      let storage: ProcessContainerStorage | undefined;
      await assert.rejects(make({ onChild: (child, log) => {
        writeFileSync(log, logFor(0, { teardown: false }));
        queueMicrotask(() => child.finish(null));
      } }).execute(command, {
        ...settings,
        onLaunch: value => { storage = value; settings.onLaunch(value); },
        confirmExit: async () => confirmed,
      }), invalidReceipt);
      if (confirmed) await assertStorageRemoved(storage);
      else await assertStorageRetained(storage);
    }
  });
});

test('closing the controller releases a pending start lookup without waiting for its listing', { timeout: 20_000 }, async () => {
  await fixture(async ({ make, settings }) => {
    let listingStarted!: () => void;
    const started = new Promise<void>(resolve => { listingStarted = resolve; });
    let aborted = false;
    const result = await make({ onChild: (child, log, tempLine) => {
      writeFileSync(log, logFor(0));
      void started.then(() => {
        child.stdout.write(tempLine);
        child.finish(0);
      });
    } }).execute(command, {
      ...settings,
      onProcess: async (_child, controllerClosed) => {
        const stopped = once(controllerClosed, 'abort');
        listingStarted();
        await stopped;
        aborted = controllerClosed.aborted;
      },
    });
    assert.equal(result.exitCode, 0);
    assert.equal(aborted, true);
  });
});

test('recovery reads the MXC snapshot and keeps uncertain child starts pending with or without a recorded start', async () => {
  const { confirmProcessContainerExit, processContainerExecutor } = await import('../src/windows-processcontainer.js');
  const spawnedAt = Date.now();
  const launch = { pid: process.pid + 1, spawnedAt, processGroup: false };
  const fileTime = (ms: number) => (BigInt(ms) + 11644473600000n) * 10000n;
  const self = `${process.pid} 1 ${fileTime(spawnedAt - 5000)}`;
  const child = `${launch.pid + 1} ${launch.pid}`;
  const recordedStart = String(spawnedAt);
  const cases: Array<[string[], boolean, string?]> = [
    [[`${child} ${fileTime(spawnedAt - 1000)}`], false],
    [[`${child} ?`], false],
    [[`${child} ?`], false, recordedStart],
    [[`${launch.pid} 1 ${fileTime(spawnedAt + 1)}`], false],
    [[`${child} ${fileTime(spawnedAt - 1001)}`], true],
    [[`${child} unreadable output`], false, recordedStart],
    [[], true],
    [[], true, recordedStart],
  ];
  for (const [rows, expected, start] of cases) {
    const list = (signal?: AbortSignal) => processContainerExecutor.listIdentities(signal, async () => [self, ...rows].join('\r\n'));
    assert.equal(await confirmProcessContainerExit({ ...launch, start }, undefined, undefined, list), expected);
  }
  const failedListing = (signal?: AbortSignal) => processContainerExecutor.listIdentities(signal, async () => { throw new Error('CIM failed'); });
  assert.equal(await confirmProcessContainerExit(launch, undefined, undefined, failedListing), false);
});

test('recovery observes known identities without signalling and checks the private log argument when no PID was recorded', async t => {
  const { confirmProcessContainerExit, processContainerExecutor, recoverProcessContainer } = await import('../src/windows-processcontainer.js');
  const temp = await realpath(os.tmpdir());
  const directory = await mkdtemp(path.join(temp, 'black-gravity-mxc-recovery-test-'));
  const scratch = await mkdtemp(path.join(temp, 'black-gravity-scratch-'));
  try {
    const log = await mkdtemp(path.join(directory, 'black-gravity-mxc-'));
    const pinDirectory = async (directory: string) => {
      const stat = await lstat(directory, { bigint: true });
      return { directory, ino: String(stat.ino), dev: String(stat.dev), birthtimeNs: String(stat.birthtimeNs) };
    };
    const storage: ProcessContainerStorage = { scratch: await pinDirectory(scratch), log: await pinDirectory(log) };
    const started = Date.now();
    const launch = { pid: process.pid + 1, start: String(started), spawnedAt: started, processGroup: false };
    const project = { gitDirectory: directory };
    upsertProcessCleanupMarkerEntrySync(project, { launchId: 'launch', taskId: 'task', provider: 'windows-processcontainer', containment: 'tracked',
      pid: launch.pid, start: launch.start, spawnedAt: new Date(started).toISOString(), processContainerStorage: storage });
    assert.deepEqual(readProcessCleanupMarkerSync(project)?.entries[0]?.processContainerStorage, storage);
    const self = { pid: process.pid, parentPid: 1, start: String(started - 5000) };
    let identities: ProcessIdentity[] = [{ pid: launch.pid, start: launch.start, parentPid: process.pid }];
    t.mock.method(processContainerExecutor, 'listIdentities', async () => [self, ...identities]);
    const reconcile: typeof reconcileLaunchIdentity = (target, options) => reconcileLaunchIdentity(target, {
      ...options, killWindows: async () => assert.fail('Recovery signalled a PID'),
    });
    assert.equal(await recoverProcessContainer(launch, directory, storage, reconcile), false);
    assert.ok((await lstat(scratch)).isDirectory());
    const unknown = { spawnedAt: started, processGroup: false };
    let controllerPresent = true;
    const controllerAbsent = async (file: string) => {
      assert.equal(file, path.join(log, 'execution.log'));
      return !controllerPresent;
    };
    assert.equal(await recoverProcessContainer(unknown, directory, storage, reconcile, controllerAbsent), false);
    identities = [{ pid: launch.pid + 1, start: String(started + 10), parentPid: launch.pid }];
    assert.equal(await recoverProcessContainer(launch, directory, storage, reconcile), false);
    identities = [{ pid: launch.pid, start: String(started + 1000), parentPid: 1 }];
    assert.equal(await confirmProcessContainerExit(launch, undefined, reconcile), true);
    controllerPresent = false;
    assert.equal(await recoverProcessContainer(unknown, directory, storage, reconcile, controllerAbsent), true);
    await assertStorageRemoved(storage);

    const owned = await pinDirectory(await mkdtemp(path.join(directory, 'black-gravity-scratch-')));
    const wrongPrefix = await pinDirectory(await mkdtemp(path.join(directory, 'other-')));
    const linked = path.join(directory, 'black-gravity-scratch-link');
    await symlink(owned.directory, linked, process.platform === 'win32' ? 'junction' : 'dir');
    for (const [invalid, code] of [
      [wrongPrefix, 'UNSAFE_RUNTIME_PATH'],
      [{ ...owned, ino: String(BigInt(owned.ino) + 1n) }, 'UNSAFE_RUNTIME_PATH'],
      [{ ...owned, directory: linked }, 'UNSAFE_PROJECT_PATH'],
    ] as const) {
      await assert.rejects(recoverProcessContainer(launch, directory, { ...storage, scratch: invalid, exitConfirmed: true }), { code });
      await lstat(invalid.directory);
    }
    assert.ok((await lstat(owned.directory)).isDirectory());
  } finally {
    await rm(scratch, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  }
});

test('MCP persists ProcessContainer receipts and distinguishes cancellation, timeout and unverified cleanup', async t => {
  const { processContainerExecutor } = await import('../src/windows-processcontainer.js');
  t.mock.method(processContainerExecutor, 'listIdentities', (signal?: AbortSignal) => listProcessIdentities({ signal }));
  await fixture(async ({ directory, make, calls, policies }) => {
    const config = loadConfig({
      AGY_PATH: process.execPath, BRIDGE_STATE_DIRECTORY: path.join(directory, 'state'),
      BRIDGE_TEST_EXECUTOR: 'windows-processcontainer', BRIDGE_TOOL_PROFILE: 'full',
    });
    const mockAgy = fileURLToPath(new URL('../../tests/mock-agy.mjs', import.meta.url));
    const adapter = new CliAdapter(config, [mockAgy]);
    await adapter.discover();
    const tasks = new TaskManager(adapter, config);
    const server = createMcpServer(adapter, tasks);
    const client = new Client({ name: 'mxc-task-test', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const call = async (name: keyof typeof successOutputSchemas, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, undefined, JSON.stringify(result.structuredContent));
      return result.structuredContent;
    };
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const state = new StateStore(config.stateDirectory);
      const exitedPid = () => {
        const exited = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
        assert.ifError(exited.error);
        assert.equal(exited.status, 0);
        assert.ok(exited.pid > 1);
        return exited.pid;
      };
      for (const [status, code, pending] of [
        ['completed', undefined, false], ['cancelled', 'TASK_CANCELLED', false],
        ['cancelled', 'TASK_CANCELLED', true], ['timeout', 'TASK_TIMEOUT', false], ['timeout', 'TASK_TIMEOUT', true],
      ] as const) {
        await t.test(`${status}: ${pending ? 'cleanup pending' : 'cleanup confirmed'}`, async subtest => {
          const held = status === 'cancelled' || pending;
          let notifyLoad!: () => void;
          const load = new Promise<void>(resolve => { notifyLoad = resolve; });
          let acknowledgeCancel!: () => void;
          const cancelAcknowledged = new Promise<void>(resolve => { acknowledgeCancel = resolve; });
          const pid = pending ? process.pid : status === 'cancelled' ? exitedPid() : undefined;
          const fake = make({
            reportPid: pid !== undefined, pid, onChild: held ? child => {
              if (pending && status === 'cancelled') child.kill = () => true;
              if (pending && status === 'timeout') expireWatchdogAfterLaunch(subtest);
              notifyLoad();
            } : undefined,
            log: status === 'timeout' ? logFor(0, { timeout: true }) : undefined,
          });
          const failedAttempt = make({ exitCode: 7, reportPid: false });
          const attempts: ProcessContainerStorage[] = [];
          subtest.mock.method(processContainerExecutor, 'preflight', fake.preflight);
          subtest.mock.method(processContainerExecutor, 'execute', async (requested: typeof command, settings: Settings) => {
            for (const previous of attempts) await assertStorageRemoved(previous);
            const executor = status === 'completed' && attempts.length === 0 ? failedAttempt : fake;
            return executor.execute(requested, {
              ...settings, onLaunch: value => { attempts.push(value); settings.onLaunch(value); },
              confirmExit: async () => {
                if (status === 'cancelled') await cancelAcknowledged;
                return await settings.confirmExit?.() ?? false;
              },
            });
          });

          const source = await mkdtemp(path.join(directory, 'source-'));
          execFileSync('git', ['init', '--quiet', source], { windowsHide: true });
          await writeFile(path.join(source, 'source.txt'), 'original\n');
          const before = calls.length;
          const health = successOutputSchemas.black_gravity_health.parse(await call('black_gravity_health'));
          assert.equal(health.testExecutor?.selected, 'windows-processcontainer');
          const dispatch = successOutputSchemas.black_gravity_dispatch.parse(await call('black_gravity_dispatch',
            { provider: 'agy', workingDirectory: source, prompt: 'write:test' }));
          const parent = await waitForTask(tasks, dispatch.task.taskId);
          assert.equal(parent.status, 'completed', JSON.stringify(parent.error));
          assert.equal(parent.agentPolicy, undefined);
          assert.equal(calls.length, before);
          const parentProject = state.load().find(entry => entry.record.taskId === parent.taskId)?.project;
          assert.ok(parentProject);
          assert.equal(parentProject.executionPolicy, undefined);
          const { sha256 } = await tasks.preview(parent.taskId, false);
          const retries = status === 'completed' ? 1 : 0;
          const { task: queued } = successOutputSchemas.black_gravity_test.parse(await call('black_gravity_test',
            { taskId: parent.taskId, expectedSha256: sha256, command, retries, timeoutSeconds: 60 }));
          const settled = waitForTask(tasks, queued.taskId);
          if (held) {
            await Promise.race([load, settled.then(done => assert.fail(`Workload never started: ${JSON.stringify(done.error)}`))]);
            const active = readProcessCleanupMarkerSync(parentProject)?.entries.find(entry => entry.taskId === queued.taskId);
            assert.equal(active?.provider, 'windows-processcontainer');
            assert.equal(active.pid, pid);
            assert.equal(active.start, undefined);
            if (status === 'cancelled') {
              try { await call('black_gravity_cancel', { taskId: queued.taskId }); }
              finally { acknowledgeCancel(); }
            }
          }
          const done = await settled;
          assert.equal(done.status, status, JSON.stringify(done.error));
          assert.equal(done.error?.code, code);
          const persisted = state.load().find(entry => entry.record.taskId === queued.taskId);
          assert.ok(persisted?.project);
          assert.equal(persisted.record.processCleanup?.verified, !pending);
          const marker = readProcessCleanupMarkerSync(persisted.project);
          assert.equal(marker?.entries.length ?? 0, pending ? 1 : 0);
          assert.equal(attempts.length, retries + 1);
          assert.deepEqual(calls.slice(before).filter(call => call === 'hash' || call === 'probe' || call === 'load'),
            ['hash', 'probe', ...Array.from({ length: retries + 1 }, () => ['hash', 'probe', 'hash', 'load']).flat()]);
          if (pending) await assertStorageRetained(attempts[0]);
          else for (const storage of attempts) await assertStorageRemoved(storage);
          if (status === 'completed') {
            const evidence = testEvidenceSchema.parse(persisted.record.tests?.at(-1));
            assert.deepEqual(persisted.record.tests?.map(test => test.exitCode), [7, 0]);
            assert.equal(evidence.testTaskId, queued.taskId);
            assert.equal(evidence.sandbox, 'windows-processcontainer');
            assert.equal(evidence.sha256, sha256);
            assert.ok(evidence.processContainer);
            assert.equal(evidence.processContainer.tier, 'base-container');
            assert.equal(evidence.processContainer.policySha256, createHash('sha256').update(policies.at(-1)!).digest('hex'));
            await subtest.test('a repair launch on the same task reconciles without a ProcessContainer marker', async () => {
              const project = persisted.project!;
              const manager = tasks as unknown as {
                assertProcessesReconciled(record: typeof done): Promise<void>;
                confirmRootCleanupForRelease(copy: typeof project): Promise<unknown>;
              };
              const repairSpawnedAt = new Date(Date.parse(persisted.record.processCleanup!.spawnedAt) + 1).toISOString();
              persisted.record.pid = exitedPid();
              for (const confirm of [
                (record: typeof done) => manager.assertProcessesReconciled(record),
                async () => assert.deepEqual(await manager.confirmRootCleanupForRelease(project), { confirmed: true }),
              ]) {
                persisted.record.processCleanup = {
                  verified: false, spawnedAt: repairSpawnedAt, checkedAt: repairSpawnedAt, remaining: 0, containment: 'tracked',
                };
                state.save(persisted);
                const repair = tasks.status(queued.taskId);
                assert.equal(repair.processCleanup?.verified, false);
                assert.equal(readProcessCleanupMarkerSync(project), undefined);
                await confirm(repair);
                assert.equal(tasks.status(queued.taskId).processCleanup?.verified, true);
              }
            });
            const now = Date.now() + 365 * 24 * 3600_000;
            const maintenance = tasks as unknown as { recoverPendingProcessContainers(): Promise<void> };
            subtest.mock.method(maintenance, 'recoverPendingProcessContainers', async () => { throw new Error('MXC recovery failed'); });
            assert.match(await tasks.maintain(now) ?? '', /Copy cleanup failed \(UNEXPECTED_ERROR\)/);
            assert.deepEqual(tasks.maintenanceIssues, [{
              operation: 'copy-cleanup', code: 'UNEXPECTED_ERROR', since: new Date(now).toISOString(), failures: 1,
            }]);
            assert.ok(tasks.status(parent.taskId).discardedAt);
            await assert.rejects(lstat(parentProject.copyDirectory), { code: 'ENOENT' });
          } else {
            assert.equal(persisted.record.tests?.length ?? 0, 0);
          }
          if (pending) {
            const project = persisted.project;
            const entry = marker?.entries[0];
            assert.ok(entry);
            assert.equal(entry.pid, process.pid);
            assert.equal(entry.start, undefined);
            assert.equal(entry.processContainerStorage?.exitConfirmed, undefined);
            await assert.rejects(tasks.preview(queued.taskId, false), { code: 'PROCESS_CLEANUP_UNVERIFIED' });
            if (status === 'cancelled') {
              await assert.rejects(tasks.startTests(queued.taskId, sha256, command), { code: 'PROCESS_CLEANUP_UNVERIFIED' });
              await assert.rejects(tasks.resume({ prompt: 'continue', workingDirectory: parent.workingDirectory }, parent.taskId),
                { code: 'PROCESS_CLEANUP_UNVERIFIED' });
            }
            const discard = await client.callTool({ name: 'black_gravity_discard', arguments: { taskId: queued.taskId } });
            assert.equal(discard.isError, true);
            assert.equal((discard.structuredContent as { error?: { code?: string } }).error?.code, 'PROCESS_CLEANUP_UNVERIFIED');
            const future = Date.now() + 365 * 24 * 3600_000;
            assert.ok(!(await tasks.cleanup(future)).discardedTaskIds.includes(queued.taskId));
            const retained = tasks as unknown as {
              tasks: Map<string, unknown>;
              evictRetainedTask(task: unknown): Promise<boolean>;
            };
            const retainedTask = retained.tasks.get(queued.taskId);
            assert.ok(retainedTask);
            assert.equal(await retained.evictRetainedTask(retainedTask), false);
            assert.ok((await lstat(project.copyDirectory)).isDirectory());
            assert.deepEqual(readProcessCleanupMarkerSync(project), marker);
            await assertStorageRetained(attempts[0]);

            // The next observation sees an exited PID, with no start time in the marker.
            const recordControllerExit = () => upsertProcessCleanupMarkerEntrySync(project, { ...entry, pid: exitedPid() });
            let recoveryManager = tasks;
            if (status === 'cancelled') {
              recordControllerExit();
              await call('black_gravity_discard', { taskId: queued.taskId });
            } else {
              await tasks.shutdown();
              const interrupted = { ...persisted.record, status: 'running' as const, completedAt: undefined, error: undefined };
              const repairSpawnedAt = new Date(Date.parse(entry.spawnedAt) + 1).toISOString();
              const repairCleanup = { verified: false, spawnedAt: repairSpawnedAt, checkedAt: repairSpawnedAt, remaining: 0, containment: 'tracked' } as const;
              removeProcessCleanupMarkerEntrySync(project, entry.launchId);
              for (const [label, processCleanup] of [
                ['no ProcessContainer cleanup is pending', undefined],
                ['OpenCode cleanup is pending', repairCleanup],
              ] as const) {
                await subtest.test(`restart preserves a live repair when ${label}`, async restart => {
                  state.save({ ...persisted, record: { ...interrupted, processCleanup } });
                  const repairManager = new TaskManager(adapter, config);
                  restart.after(() => repairManager.shutdown());
                  const repair = repairManager.status(queued.taskId);
                  assert.equal(repair.pid, process.pid);
                  assert.equal(repair.error?.code, 'ORPHAN_PROCESS_RUNNING');
                  assert.equal(repair.status, 'running');
                  await assert.rejects(repairManager.discard(queued.taskId), { code: 'TASK_NOT_READY' });
                });
              }

              upsertProcessCleanupMarkerEntrySync(project, entry);
              state.save({ ...persisted, record: interrupted });
              assert.notEqual(path.dirname(attempts[0]!.scratch.directory), directory);
              const changedTemp = subtest.mock.method(os, 'tmpdir', () => directory);
              const reopened = new TaskManager(adapter, config);
              subtest.after(() => reopened.shutdown());
              recoveryManager = reopened;
              try {
                const restarted = reopened.status(queued.taskId);
                assert.equal(restarted.pid, process.pid);
                assert.equal(restarted.error?.code, 'SERVER_RESTARTED');
                assert.equal(restarted.status, 'failed');
                assert.equal(restarted.processCleanup?.verified, false);
                const options = state.load().find(saved => saved.record.taskId === queued.taskId)?.options;
                assert.ok(options && 'processContainerSpawnedAt' in options);
                assert.equal(options.processContainerSpawnedAt, entry.spawnedAt);

                recordControllerExit();
                assert.equal(await reopened.maintain(), undefined);
              } finally { changedTemp.mock.restore(); }
              assert.equal(reopened.status(queued.taskId).discardedAt, undefined);
              assert.equal(reopened.status(queued.taskId).processCleanup?.verified, true);
              await assertStorageRemoved(attempts[0]);
              assert.ok((await lstat(project.copyDirectory)).isDirectory());
              assert.ok((await reopened.cleanup(future)).discardedTaskIds.includes(queued.taskId));
            }
            assert.ok(recoveryManager.status(queued.taskId).discardedAt);
            assert.equal(recoveryManager.status(queued.taskId).processCleanup?.verified, true);
            assert.equal(readProcessCleanupMarkerSync(project), undefined);
            await assertStorageRemoved(attempts[0]);
            await assert.rejects(lstat(project.copyDirectory), { code: 'ENOENT' });
          }
        });
      }
    } finally {
      await client.close();
      await server.close();
      await tasks.shutdown();
    }
  });
});
