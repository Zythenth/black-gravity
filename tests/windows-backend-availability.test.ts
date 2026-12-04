import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CliAdapter } from '../src/cli-adapter.js';
import { loadConfig } from '../src/config.js';
import { mcpConfigWitnessPath } from '../src/execution-policy.js';
import { createMcpServer } from '../src/mcp-server.js';
import { TaskManager } from '../src/task-manager.js';
import { assertNoPendingMcpCustodyForCopy, executeWindowsTest, recoverWindowsExecutions } from '../src/windows-executor.js';
import { windowsControllerBlock } from '../src/windows-test-availability.js';
import { canonicalWorkspacePaths, readWorkspaceMetadata, writeWorkspaceMetadata } from '../src/workspace-paths.js';

const windows = process.platform === 'win32';
const timestamp = Date.parse('2026-07-01T12:00:00Z');
const unavailable = 'WINDOWS_EXECUTOR_UNAVAILABLE';
const recoveryError = 'WINDOWS_EXECUTION_RECOVERY_FAILED';
const runnerRefused = 'windows-lpac: recovery could not launch the native controller (runner.exe)';
const recoveryOk = JSON.stringify({ recovered: 0, active: 0, output: '', truncated: false });
const recoveryDetail = 'Windows LPAC recovery failed: unfinished.json: Granted target identity changed';
const recoveryFailed = JSON.stringify({ recovered: 0, active: 0, output: '', truncated: false, error: recoveryDetail + '; Bearer private-fixture-value' });
const mockAgy = fileURLToPath(new URL('../../tests/mock-agy.mjs', import.meta.url));
const systemRootAnchor = String.raw`\\?\GLOBALROOT\SystemRoot`;
const fixtureSystemRoot = 'C:\\VerifiedWindows';
const compilerParts = ['Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'];
const queryArgs = [
  'qe', 'Microsoft-Windows-CodeIntegrity/Operational',
  "/q:*[System[Provider[@Name='Microsoft-Windows-CodeIntegrity'] and EventID=3077 and TimeCreated[timediff(@SystemTime) <= 5000]]]",
  '/rd:true', '/c:16', '/f:xml', '/e:Events', '/uni:true',
];
const diagnosticLaunch = { cwd: path.win32.join(fixtureSystemRoot, 'System32'), env: {} };
const diagnosticImage = 'C:\\Temp\\black-gravity-controller-fixture\\runner.exe';
const diagnosticCaller = 'C:\\Fixture Tools\\node.exe';
const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));

function createProcess({ code = 0, stdout = '', error, started = !error }: {
  code?: number | null; stdout?: string; error?: Error; started?: boolean;
} = {}) {
  const child = Object.assign(new EventEmitter(), {
    pid: started ? 54321 : undefined, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill: () => true,
  });
  queueMicrotask(() => {
    if (started) child.emit('spawn');
    if (error) child.emit('error', error);
    if (stdout) child.stdout.emit('data', Buffer.from(stdout));
    child.emit('close', code);
  });
  return child;
}

function refused(executable: string, synchronous = false) {
  return Object.assign(new Error(`spawn ${executable} UNKNOWN: untrusted Smart App Control text`), {
    code: 'UNKNOWN', syscall: synchronous ? 'spawn' : 'spawn ' + executable,
  });
}

function mockEventQuery(t: TestContext, query: (
  file: string, args: string[], options: childProcess.ExecFileOptions,
  callback: (error: Error | null, stdout: Buffer, stderr: Buffer) => void,
) => void) {
  return t.mock.method(childProcess, 'execFile', query as unknown as typeof childProcess.execFile);
}

function mockWindowsRealpath(t: TestContext, systemRoot: string | null, callerImage?: string | null) {
  const realpath = fs.realpath;
  t.mock.method(fs, 'realpath', (async (...args: Parameters<typeof realpath>) => {
    if (callerImage !== undefined && args[0] === process.execPath) {
      if (callerImage === null) throw new Error('Caller image unavailable');
      return callerImage;
    }
    if (args[0] !== systemRootAnchor) return realpath(...args);
    if (systemRoot === null) throw new Error('Windows namespace unavailable');
    return systemRoot;
  }) as typeof realpath);
}

async function withNativeFixture(
  t: TestContext, run: (root: string, compilerFile: string, isCompiler: (file: string) => boolean) => Promise<void>,
  { anchoredRoot = fixtureSystemRoot, callerImage, now = () => timestamp }: {
    anchoredRoot?: string | null; callerImage?: string | null; now?: () => number;
  } = {},
) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'black-gravity-availability-')));
  const priorPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const priorSystemRoot = process.env.SystemRoot;
  const systemRoot = path.join(root, 'untrusted-system');
  try {
    // Only OS-facing calls are mocked. Native requests and owned-directory cleanup use real files.
    if (!windows) Object.defineProperty(process, 'platform', { ...priorPlatform, value: 'win32' });
    t.mock.method(os, 'tmpdir', () => root);
    t.mock.method(Date, 'now', now);
    process.env.SystemRoot = systemRoot;
    const compilerFile = path.join(systemRoot, ...compilerParts);
    const compiler = path.win32.join(fixtureSystemRoot, ...compilerParts);
    const lstat = fs.lstat;
    mockWindowsRealpath(t, anchoredRoot, callerImage);
    t.mock.method(fs, 'lstat', ((...args: Parameters<typeof lstat>) =>
      lstat(args[0] === compiler ? compilerFile : args[0], args[1])) as typeof lstat);
    await fs.mkdir(path.dirname(compilerFile), { recursive: true });
    await run(root, compilerFile, file => file === compiler || file === compilerFile);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    Object.defineProperty(process, 'platform', priorPlatform);
    if (priorSystemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = priorSystemRoot;
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function codeIntegrityEvent(image: string, overrides: {
  caller?: string; id?: number; time?: number | string; guid?: string;
} = {}) {
  const encoded = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const { caller = process.execPath, id = 3077, time = timestamp, guid = '{0283AC0F-FFF1-49AE-ADA1-8A933130CAD6}' } = overrides;
  const created = typeof time === 'string' ? time : new Date(time).toISOString();
  return `<Event xmlns='http://schemas.microsoft.com/win/2004/08/events/event'><System>` +
    `<Provider Name='Microsoft-Windows-CodeIntegrity' Guid='{4ee76bd8-3cf4-44a0-a0ac-3937643e37a3}'/>` +
    `<EventID>${id}</EventID><TimeCreated SystemTime='${created}'/>` +
    `<Execution ProcessID='4' ThreadID='8'/><Channel>Microsoft-Windows-CodeIntegrity/Operational</Channel></System>` +
    `<EventData><Data Name='File Name'>${encoded(image)}</Data><Data Name='Process Name'>${encoded(caller)}</Data>` +
    `<Data Name='PolicyName'>VerifiedAndReputableDesktop</Data><Data Name='PolicyGUID'>${guid}</Data></EventData></Event>`;
}

test('Windows Code Integrity attributes a block first visible on the third query', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: timestamp });
  mockWindowsRealpath(t, fixtureSystemRoot, diagnosticCaller);
  const queries: number[] = [];
  mockEventQuery(t, (file, args, _options, callback) => {
    assert.equal(file, path.win32.join(diagnosticLaunch.cwd, 'wevtutil.exe'));
    assert.deepEqual(args, queryArgs);
    queries.push(Date.now() - timestamp);
    if (queries.length === 1) {
      setTimeout(() => callback(null, Buffer.alloc(0), Buffer.alloc(0)), 100);
      return;
    }
    const image = queries.length === 2 ? 'C:\\Temp\\black-gravity-controller-other\\runner.exe' : diagnosticImage;
    const output = `<Events>${codeIntegrityEvent(image, { caller: diagnosticCaller })}</Events>`;
    callback(null, Buffer.from(output, 'utf16le'), Buffer.alloc(0));
  });
  syncBuiltinESMExports();
  try {
    let settled = false;
    const result = windowsControllerBlock(diagnosticImage, timestamp, timestamp, diagnosticLaunch).then(value => {
      settled = true;
      return value;
    });
    await nextTurn();
    for (const step of [100, 150, 250]) {
      t.mock.timers.tick(step);
      await nextTurn();
    }
    assert.equal(settled, true);
    assert.equal(await result, 'Smart App Control enforced a block');
    assert.deepEqual(queries, [0, 250, 500]);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('Windows Code Integrity stops at the absolute refusal deadline even with a hung final query', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: timestamp + 100 });
  const queries: number[] = [];
  let finalSignal: AbortSignal | undefined;
  mockEventQuery(t, (_file, _args, options, callback) => {
    queries.push(Date.now() - timestamp);
    if (Date.now() - timestamp === 2850) {
      finalSignal = options.signal;
      return;
    }
    const output = queries.length % 2 ? '<Events/>' : '<Events> </Events>';
    callback(null, Buffer.from(output, 'utf16le'), Buffer.alloc(0));
  });
  syncBuiltinESMExports();
  try {
    let settled = false;
    const result = windowsControllerBlock(diagnosticImage, timestamp, timestamp, diagnosticLaunch).then(value => {
      settled = true;
      return value;
    });
    await nextTurn();
    for (let count = 0; count < 11; count++) {
      t.mock.timers.tick(250);
      await nextTurn();
    }
    assert.deepEqual(queries, Array.from({ length: 12 }, (_, index) => 100 + index * 250));
    assert.ok(finalSignal && !finalSignal.aborted);
    t.mock.timers.tick(149);
    await nextTurn();
    assert.equal(settled, false);
    t.mock.timers.tick(1);
    await nextTurn();
    assert.equal(settled, true);
    assert.ok(finalSignal.aborted);
    assert.equal(await result, undefined);
    assert.equal(await windowsControllerBlock(diagnosticImage, timestamp, timestamp, diagnosticLaunch), undefined);
    assert.equal(queries.length, 12);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('Windows Code Integrity cancellation interrupts the delay before the next query', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: timestamp });
  const query = mockEventQuery(t, (_file, _args, _options, callback) => {
    callback(null, Buffer.alloc(0), Buffer.alloc(0));
  });
  syncBuiltinESMExports();
  try {
    const cancellation = new AbortController();
    let settled = false;
    const result = windowsControllerBlock(diagnosticImage, timestamp, timestamp, diagnosticLaunch, cancellation.signal).then(value => {
      settled = true;
      return value;
    });
    await nextTurn();
    assert.equal(query.mock.callCount(), 1);
    assert.equal(settled, false);
    cancellation.abort();
    await nextTurn();
    assert.equal(settled, true);
    assert.equal(await result, undefined);
    t.mock.timers.tick(3000);
    await nextTurn();
    assert.equal(query.mock.callCount(), 1);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('Windows Code Integrity bounds a hung correlation to one second', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: timestamp });
  let correlationStarted = false;
  const realpath = fs.realpath;
  t.mock.method(fs, 'realpath', (async (...args: Parameters<typeof realpath>) => {
    if (args[0] !== process.execPath) return realpath(...args);
    correlationStarted = true;
    return new Promise<string>(() => {});
  }) as typeof realpath);
  const query = mockEventQuery(t, (_file, _args, _options, callback) => {
    const output = `<Events>${codeIntegrityEvent(diagnosticImage, { caller: diagnosticCaller })}</Events>`;
    callback(null, Buffer.from(output, 'utf16le'), Buffer.alloc(0));
  });
  syncBuiltinESMExports();
  try {
    let settled = false;
    const result = windowsControllerBlock(diagnosticImage, timestamp, timestamp, diagnosticLaunch).then(value => {
      settled = true;
      return value;
    });
    await nextTurn();
    assert.equal(correlationStarted, true);
    t.mock.timers.tick(999);
    await nextTurn();
    assert.equal(settled, false);
    t.mock.timers.tick(1);
    await nextTurn();
    assert.equal(settled, true);
    assert.equal(await result, undefined);
    assert.equal(query.mock.callCount(), 1);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('Windows Code Integrity malformed output ends observation without another query', async t => {
  const event = codeIntegrityEvent(diagnosticImage, { caller: diagnosticCaller });
  const stale = codeIntegrityEvent(diagnosticImage, { caller: diagnosticCaller, time: timestamp - 1 });
  for (const [name, output] of [
    ['invalid XML', '<Events>'],
    ['invalid image path', `<Events>${event.replace(diagnosticImage, String.raw`\Device\HarddiskVolumeX\runner.exe`)}</Events>`],
    ['missing image field', `<Events>${event.replace(/<Data Name='File Name'>[^<]*<\/Data>/, '')}</Events>`],
    ['invalid caller on an unrelated image', `<Events>${event.replace(diagnosticImage, 'C:\\Other\\runner.exe').replace(diagnosticCaller, 'node.exe')}</Events>`],
    ['missing caller field', `<Events>${event.replace(/<Data Name='Process Name'>[^<]*<\/Data>/, '')}</Events>`],
    ['malformed EventData outside the window', `<Events>${stale.replace('<EventData>', '<EventData><Invalid/>')}</Events>`],
  ] as const) {
    await t.test(name, async subtest => {
      subtest.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: timestamp });
      mockWindowsRealpath(subtest, fixtureSystemRoot, diagnosticCaller);
      const query = mockEventQuery(subtest, (_file, _args, _options, callback) => {
        callback(null, Buffer.from(output, 'utf16le'), Buffer.alloc(0));
      });
      syncBuiltinESMExports();
      try {
        let settled = false;
        const result = windowsControllerBlock(diagnosticImage, timestamp, timestamp, diagnosticLaunch).then(value => {
          settled = true;
          return value;
        });
        await nextTurn();
        assert.equal(settled, true);
        assert.equal(await result, undefined);
        subtest.mock.timers.tick(3000);
        await nextTurn();
        assert.equal(query.mock.callCount(), 1);
      } finally {
        subtest.mock.restoreAll();
        syncBuiltinESMExports();
      }
    });
  }
});

test('windows-lpac distinguishes the compiler, build, launch, and controller protocol phases', async t => {
  for (const scenario of [
    { name: 'OS anchor unavailable', anchor: null, code: unavailable, message: /windows-lpac: controller build could not resolve/ },
    { name: 'OS anchor resolves to a remote path', anchor: '\\\\remote\\windows', code: unavailable, message: /windows-lpac: controller build could not resolve/ },
    { name: 'missing compiler', code: unavailable, message: /windows-lpac: controller build could not find/ },
    { name: 'compiler spawn fails', code: unavailable, message: /windows-lpac: controller build could not launch/ },
    { name: 'compiler exits unsuccessfully', code: 'WINDOWS_EXECUTOR_BUILD_FAILED', message: /windows-lpac: .* failed to build/ },
    { name: 'compiler is terminated', code: 'WINDOWS_EXECUTION_UNVERIFIED', message: /windows-lpac: .* did not report completion/ },
    { name: 'runner UNKNOWN before spawn', code: unavailable, message: runnerRefused },
    { name: 'runner throws UNKNOWN before spawn', code: unavailable, message: runnerRefused },
    { name: 'started runner returns invalid protocol', code: 'WINDOWS_EXECUTION_UNVERIFIED', message: /windows-lpac: recovery returned an invalid response/ },
    { name: 'valid recovery failure retains redacted controller details', code: 'WINDOWS_EXECUTION_RECOVERY_FAILED',
      message: `windows-lpac: recovery did not complete successfully; native controller reported: ${recoveryDetail}; Bearer [redacted]` },
  ]) {
    await t.test(scenario.name, async subtest => {
      await withNativeFixture(subtest, async (root, compilerFile, isCompiler) => {
        if (scenario.name !== 'missing compiler') await fs.writeFile(compilerFile, '');
        const launches: string[] = [];
        subtest.mock.method(childProcess, 'spawn', (executable: string) => {
          launches.push(executable);
          if (isCompiler(executable)) {
            if (scenario.name === 'compiler spawn fails') return createProcess({ error: refused(executable) });
            if (scenario.name === 'compiler exits unsuccessfully') return createProcess({ code: 1, stdout: root });
            if (scenario.name === 'compiler is terminated') return createProcess({ code: null });
            return createProcess();
          }
          assert.equal(path.basename(executable), 'runner.exe');
          if (scenario.name === 'runner throws UNKNOWN before spawn') throw refused(executable, true);
          if (scenario.name === 'started runner returns invalid protocol') return createProcess({ stdout: root });
          if (scenario.code === 'WINDOWS_EXECUTION_RECOVERY_FAILED') return createProcess({ code: 1, stdout: recoveryFailed });
          return createProcess({ error: refused(executable) });
        });
        const query = mockEventQuery(subtest, (_file, _args, _options, callback) => {
          callback(new Error('Event log unavailable: ' + root), Buffer.alloc(0), Buffer.alloc(0));
        });
        syncBuiltinESMExports();
        await assert.rejects(recoverWindowsExecutions(path.join(root, 'state')), error => {
          assert.ok(error instanceof Error);
          assert.equal((error as NodeJS.ErrnoException).code, scenario.code);
          if (typeof scenario.message === 'string') assert.equal(error.message, scenario.message);
          else assert.match(error.message, scenario.message);
          assert.ok(!error.message.includes(root));
          return true;
        });
        assert.equal(query.mock.callCount(), scenario.message === runnerRefused ? 1 : 0);
        assert.equal(launches.length, scenario.anchor !== undefined || scenario.name === 'missing compiler' ? 0 : scenario.name.startsWith('compiler') ? 1 : 2);
      }, { anchoredRoot: scenario.anchor });
    });
  }
});

test('compiler and recovery controller use the OS root and a minimal launch context', async t => {
  await withNativeFixture(t, async (root, compilerFile, isCompiler) => {
    await fs.writeFile(compilerFile, '');
    const launches: Array<{ file: string; args: string[]; options: childProcess.SpawnOptions }> = [];
    t.mock.method(childProcess, 'spawn', (file: string, args: string[], options: childProcess.SpawnOptions) => {
      launches.push({ file, args, options });
      return createProcess({ stdout: isCompiler(file) ? '' : recoveryOk });
    });
    syncBuiltinESMExports();
    await recoverWindowsExecutions(path.join(root, 'state'));
    assert.equal(launches.length, 2);
    assert.equal(launches[0]!.file, path.win32.join(fixtureSystemRoot, ...compilerParts));
    assert.ok(launches[0]!.args.includes('/r:System.Web.Extensions.dll'));
    assert.ok(!launches[0]!.args.includes('/noconfig'));
    assert.equal(path.basename(launches[1]!.file), 'runner.exe');
    const system32 = path.win32.join(fixtureSystemRoot, 'System32');
    for (const { options } of launches) {
      assert.equal(options.cwd, system32);
      assert.equal(options.shell, false);
      assert.deepEqual(options.env, { SystemRoot: fixtureSystemRoot, WINDIR: fixtureSystemRoot, PATH: system32, TEMP: root, TMP: root });
    }
  });
});

test('pending leases retain recovery classification and bytes through controller failures and retry', async t => {
  for (const scenario of [
    { name: 'missing compiler', reason: 'recovery: controller build could not find the .NET Framework compiler' },
    { name: 'failed compilation', reason: 'recovery: the .NET Framework compiler failed to build the native controller' },
    { name: 'refused recovery launch', reason: 'recovery could not launch the native controller (runner.exe)' },
    { name: 'invalid recovery protocol', reason: 'recovery returned an invalid response' },
  ]) {
    await t.test(scenario.name, async subtest => {
      await withNativeFixture(subtest, async (root, compilerFile, isCompiler) => {
        const state = path.join(root, 'state');
        const directory = path.join(state, 'windows-lpac-leases');
        const file = path.join(directory, 'unfinished.json');
        const original = Buffer.from('original pending lease');
        await fs.mkdir(directory, { recursive: true });
        await fs.writeFile(file, original);
        if (scenario.name !== 'missing compiler') await fs.writeFile(compilerFile, '');
        let retry = false;
        const launches = subtest.mock.method(childProcess, 'spawn', (executable: string, args: string[]) => {
          if (isCompiler(executable)) {
            return createProcess({ code: !retry && scenario.name === 'failed compilation' ? 1 : 0 });
          }
          assert.equal(path.basename(executable), 'runner.exe');
          assert.equal(JSON.parse(readFileSync(args[0]!, 'utf8')).action, 'recover');
          if (retry) {
            assert.deepEqual(readFileSync(file), original);
            unlinkSync(file); // A successful native recovery consumes the lease.
            return createProcess({ stdout: recoveryOk });
          }
          if (scenario.name === 'invalid recovery protocol') return createProcess({ stdout: 'invalid' });
          return createProcess({ error: refused(executable) });
        });
        mockEventQuery(subtest, (_file, _args, _options, callback) => {
          callback(new Error('Code Integrity log unavailable'), Buffer.alloc(0), Buffer.alloc(0));
        });
        syncBuiltinESMExports();
        await assert.rejects(recoverWindowsExecutions(state, { ifPending: true }), error => {
          assert.ok(error instanceof Error);
          assert.equal((error as NodeJS.ErrnoException).code, recoveryError);
          assert.ok(error.message.startsWith('windows-lpac: ') && error.message.includes(scenario.reason), error.message);
          return true;
        });
        assert.deepEqual(await fs.readFile(file), original);
        retry = true;
        await fs.writeFile(compilerFile, '');
        await recoverWindowsExecutions(state, { ifPending: true, requireIdle: true });
        await assert.rejects(fs.lstat(file), { code: 'ENOENT' });
        const count = launches.mock.callCount();
        await recoverWindowsExecutions(state, { ifPending: true });
        assert.equal(launches.mock.callCount(), count);
      });
    });
  }
});

test('windows-lpac attributes enforcement only with a correlated Windows event', { skip: !windows }, async t => {
  const otherPolicy = '{A244370E-44C9-4C06-B551-F6016E563076}';
  const canonicalCaller = 'C:\\CanonicalNode\\node.exe';
  for (const scenario of [
    { name: 'SAC enforcement', event: codeIntegrityEvent, reason: 'Smart App Control enforced a block' },
    { name: 'another enforced policy', event: (file: string) => codeIntegrityEvent(file, { guid: otherPolicy }), reason: 'Windows App Control enforced a block' },
    { name: 'audit', retry: true, event: (file: string) => codeIntegrityEvent(file, { id: 3076 }) },
    { name: 'signing level', retry: true, event: (file: string) => codeIntegrityEvent(file, { id: 3033 }) },
    { name: 'stale', retry: true, event: (file: string) => codeIntegrityEvent(file, { time: timestamp - 2000 }) },
    { name: 'future', retry: true, event: (file: string) => codeIntegrityEvent(file, { time: timestamp + 1 }) },
    { name: 'nine timestamp fraction digits', observed: 1, event: (file: string) => codeIntegrityEvent(file, { time: '2026-07-01T12:00:00.000000001Z' }),
      reason: 'Smart App Control enforced a block' },
    { name: 'too many timestamp fraction digits', event: (file: string) => codeIntegrityEvent(file, { time: '2026-07-01T12:00:00.0000000000Z' }) },
    { name: 'delivered shortly after refusal', observed: 150, event: (file: string) => codeIntegrityEvent(file, { time: timestamp + 50 }),
      reason: 'Smart App Control enforced a block' },
    { name: 'late delivery of an event created during launch', observed: 800, event: codeIntegrityEvent, reason: 'Smart App Control enforced a block' },
    { name: 'delivery delay does not admit later events', retry: true, observed: 800, event: (file: string) => codeIntegrityEvent(file, { time: timestamp + 300 }) },
    { name: 'same basename elsewhere', retry: true, event: (file: string) => codeIntegrityEvent(path.join(path.dirname(file), 'different', 'runner.exe')) },
    { name: 'wrong caller', retry: true, event: (file: string) => codeIntegrityEvent(file, { caller: path.join(path.dirname(file), 'node.exe') }) },
    { name: 'canonical caller instead of the lexical launch path', callerImage: canonicalCaller,
      event: (file: string) => codeIntegrityEvent(file, { caller: canonicalCaller }), reason: 'Smart App Control enforced a block' },
    { name: 'lexical caller is not the canonical caller', retry: true, callerImage: canonicalCaller, event: codeIntegrityEvent },
    { name: 'caller realpath unavailable', callerImage: null, event: codeIntegrityEvent },
    { name: 'friendly name without policy identity', event: (file: string) => codeIntegrityEvent(file, { guid: '' }) },
    { name: 'malformed record', event: (file: string) => codeIntegrityEvent(file).replace('</EventData>', '</Data>') },
    { name: 'ambiguous enforcement', event: (file: string) => codeIntegrityEvent(file) + codeIntegrityEvent(file, { guid: otherPolicy }) },
    { name: 'NT image and caller use relative components', callerImage: canonicalCaller,
      event: (file: string) => codeIntegrityEvent(String.raw`\Device\HarddiskVolume42` + file.slice(2), {
        caller: String.raw`\Device\HarddiskVolume33` + canonicalCaller.slice(2),
      }), reason: 'Smart App Control enforced a block' },
    { name: 'DOS caller on a different drive', retry: true, callerImage: canonicalCaller,
      event: (file: string) => codeIntegrityEvent(file, { caller: 'D:' + canonicalCaller.slice(2) }) },
    { name: 'invalid NT device path', event: (file: string) => codeIntegrityEvent(String.raw`\Device\HarddiskVolumeX` + file.slice(2)) },
  ]) {
    await t.test(scenario.name, async subtest => {
      let attempted = '';
      let now = timestamp;
      await withNativeFixture(subtest, async (root, compilerFile, isCompiler) => {
        await fs.writeFile(compilerFile, '');
        subtest.mock.method(childProcess, 'spawn', (executable: string) => {
          if (isCompiler(executable)) return createProcess();
          attempted = executable;
          return createProcess({ error: refused(executable) });
        });
        let queries = 0;
        const diagnostic = mockEventQuery(subtest, (file, args, options, callback) => {
          const system32 = path.win32.join(fixtureSystemRoot, 'System32');
          assert.equal(file, path.win32.join(system32, 'wevtutil.exe'));
          assert.deepEqual(args, queryArgs);
          assert.equal(options.cwd, system32);
          assert.equal(options.shell, false);
          assert.deepEqual(options.env, { SystemRoot: fixtureSystemRoot, WINDIR: fixtureSystemRoot, PATH: system32, TEMP: root, TMP: root });
          assert.ok(options.signal && options.maxBuffer === 256 * 1024);
          if (++queries > 1) {
            callback(new Error('Channel unavailable on retry'), Buffer.alloc(0), Buffer.alloc(0));
            return;
          }
          const event = scenario.event(attempted);
          now += scenario.observed ?? 0;
          callback(null, Buffer.from(`<Events>${event}</Events>`, 'utf16le'), Buffer.alloc(0));
        });
        syncBuiltinESMExports();
        const reason = scenario.reason ? ': ' + scenario.reason : '';
        await assert.rejects(recoverWindowsExecutions(path.join(root, 'state')), { code: unavailable, message: runnerRefused + reason });
        assert.equal(diagnostic.mock.callCount(), scenario.retry ? 2 : 1);
      }, { callerImage: scenario.callerImage === undefined ? process.execPath : scenario.callerImage, now: () => now });
    });
  }
});

test('Code Integrity 3077 ties the flat hash and NT path to the refused controller attempt', async t => {
  const fixture = await fs.readFile(new URL('../../tests/fixtures/code-integrity-3077.xml', import.meta.url), 'utf8');
  const callerImage = 'C:\\Fixture Tools\\node.exe';
  const runnerBytes = 'abc';
  const flatHash = 'BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD';
  const cases: Array<{
    name: string; block?: boolean; readImage?: boolean; fileSuffix?: string; callerSuffix?: string;
    eventTime?: string; flatHash?: string | null; nonFlatHash?: string; missingImage?: boolean; dtd?: boolean; retry?: boolean;
  }> = [
    { name: 'NT event with matching flat hash', block: true, readImage: true },
    { name: 'same hash from another controller attempt', retry: true, fileSuffix: 'black-gravity-controller-other\\runner.exe' },
    { name: 'same caller basename elsewhere', retry: true, callerSuffix: '\\Other Tools\\node.exe' },
    { name: 'stale event', retry: true, eventTime: '2026-07-01T11:59:59Z' },
    { name: 'event after the launch window', retry: true, eventTime: '2026-07-01T12:00:01Z' },
    { name: 'missing flat field uses the exact controller suffix', flatHash: null, block: true },
    { name: 'missing flat field and wrong controller suffix', retry: true, flatHash: null, fileSuffix: 'black-gravity-controller-other\\runner.exe' },
    { name: 'matching Authenticode field does not override a flat mismatch', flatHash: 'f'.repeat(64), nonFlatHash: flatHash, readImage: true },
    { name: 'malformed flat field', flatHash: 'not-a-digest' },
    { name: 'empty flat field', flatHash: '' },
    { name: 'present flat field but compiled image is missing', missingImage: true },
    { name: 'DTD is rejected', dtd: true },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async subtest => {
      await withNativeFixture(subtest, async (root, compilerFile, isCompiler) => {
        await fs.writeFile(compilerFile, '');
        let attempted = '';
        const open = fs.open;
        const imageReads = subtest.mock.method(fs, 'open', (...args: Parameters<typeof open>) => open(...args));
        subtest.mock.method(childProcess, 'spawn', (file: string, args: string[]) => {
          if (isCompiler(file)) {
            const output = args.find(arg => arg.startsWith('/out:'));
            assert.ok(output);
            if (!scenario.missingImage) writeFileSync(output.slice('/out:'.length), runnerBytes);
            return createProcess();
          }
          assert.equal(path.basename(file), 'runner.exe');
          attempted = file;
          return createProcess({ error: refused(file) });
        });
        let queries = 0;
        const query = mockEventQuery(subtest, (_file, _args, _options, callback) => {
          if (++queries > 1) {
            callback(new Error('Channel unavailable on retry'), Buffer.alloc(0), Buffer.alloc(0));
            return;
          }
          const controller = path.basename(path.dirname(attempted));
          const runner = String.raw`\Device\HarddiskVolume3\Temp` + '\\' + (scenario.fileSuffix ?? `${controller}\\runner.exe`);
          const caller = String.raw`\Device\HarddiskVolume3` + (scenario.callerSuffix ?? callerImage.slice(2));
          let queryOutput = fixture.replace(/(<Data Name='File Name'>)[^<]*(<\/Data>)/, (_match, start, end) => start + runner + end)
            .replace(/(<Data Name='Process Name'>)[^<]*(<\/Data>)/, (_match, start, end) => start + caller + end)
            .replace(/SystemTime='[^']+'/,
              () => `SystemTime='${scenario.eventTime ?? '2026-07-01T12:00:00.0000000Z'}'`);
          if (scenario.flatHash === null) {
            queryOutput = queryOutput.replace(/<Data Name='SHA256 Flat Hash(?: Size)?'>[^<]*<\/Data>/g, '');
          } else {
            queryOutput = queryOutput.replace(/(<Data Name='SHA256 Flat Hash'>)[^<]*(<\/Data>)/,
              (_match, start, end) => start + (scenario.flatHash ?? flatHash) + end);
          }
          if (scenario.nonFlatHash) {
            queryOutput = queryOutput.replace(/(<Data Name='SHA256 Hash'>)[^<]*(<\/Data>)/,
              (_match, start, end) => start + scenario.nonFlatHash + end);
          }
          if (scenario.dtd) queryOutput = queryOutput.replace('<Events>', '<!DOCTYPE Events><Events>');
          callback(null, Buffer.from(queryOutput, 'utf16le'), Buffer.alloc(0));
        });
        syncBuiltinESMExports();
        await assert.rejects(recoverWindowsExecutions(path.join(root, 'state')), {
          code: unavailable, message: runnerRefused + (scenario.block ? ': Smart App Control enforced a block' : ''),
        });
        assert.equal(query.mock.callCount(), scenario.retry ? 2 : 1);
        assert.deepEqual(imageReads.mock.calls.map(call => call.arguments[0]), scenario.readImage ? [attempted] : []);
        await assert.rejects(fs.lstat(attempted), { code: 'ENOENT' });
      }, { callerImage });
    });
  }
});

test('Windows OS namespace launches the bounded Code Integrity query on the local channel', { skip: !windows, timeout: 10_000 }, async t => {
  const resolved = await fs.realpath(systemRootAnchor);
  const systemRoot = resolved.replace(/^\\\\\?\\(?=[a-z]:\\)/i, '').replace(/^[a-z]/i, drive => drive.toUpperCase());
  assert.match(systemRoot, /^[A-Z]:\\[^\\]/, 'The OS anchor must resolve to a local DOS installation path');
  const system32 = path.win32.join(systemRoot, 'System32');
  const utility = path.win32.join(system32, 'wevtutil.exe');
  const compiler = path.win32.join(systemRoot, ...compilerParts);
  const legacyCompiler = path.join(process.env.SystemRoot || 'C:\\Windows', ...compilerParts);
  const temp = await fs.realpath(os.tmpdir());
  const state = await fs.mkdtemp(path.join(temp, 'black-gravity-ci-query-'));
  const execFile = childProcess.execFile;
  const localQuery = (args: string[], options: childProcess.ExecFileOptions) =>
    new Promise<{ error: Error | null; bytes: Buffer }>(resolve => {
      execFile(utility, args, { ...options, encoding: 'buffer' }, (error, bytes) => resolve({ error, bytes }));
    });
  let transport: ReturnType<typeof localQuery> | undefined;
  try {
    t.mock.method(childProcess, 'spawn', (file: string) => {
      if (file === compiler || file === legacyCompiler) return createProcess();
      assert.equal(path.basename(file), 'runner.exe');
      return createProcess({ error: refused(file) });
    });
    mockEventQuery(t, (file, args, options, callback) => {
      assert.equal(file, utility);
      assert.deepEqual(args, queryArgs);
      assert.equal(options.cwd, system32);
      assert.equal(options.shell, false);
      assert.equal(options.encoding, 'buffer');
      assert.equal(options.maxBuffer, 256 * 1024);
      assert.ok(options.signal && !options.signal.aborted);
      const current = localQuery(args, options);
      transport ??= current;
      void current.then(({ error, bytes }) => callback(error, bytes, Buffer.alloc(0)));
    });
    syncBuiltinESMExports();
    await assert.rejects(recoverWindowsExecutions(state), { code: unavailable, message: runnerRefused });
    assert.ok(transport, 'The launch-refusal path must read the actual local Code Integrity channel');
    const readXml = ({ error, bytes }: Awaited<ReturnType<typeof localQuery>>) => {
      assert.ok(!error, `Code Integrity query failed (${(error as NodeJS.ErrnoException | null)?.code ?? 'unknown error'})`);
      assert.ok(Buffer.isBuffer(bytes) && bytes.length <= 256 * 1024);
      const xml = new TextDecoder('utf-16le', { fatal: true }).decode(bytes).trim()
        .replace(/^<\?xml [^<>]*\?>\s*/, '');
      assert.ok(!xml || /^<Events(?:\s*\/>|>[\s\S]*<\/Events>)$/.test(xml), 'Expected UTF-16LE XML with the wevtutil Events root');
      return xml;
    };
    if (!readXml(await transport).includes('<Event ')) {
      // On a host with no recent 3077, use at most one existing record to check the payload format.
      const latest = [...queryArgs];
      latest[2] = '/q:*';
      latest[4] = '/c:1';
      readXml(await localQuery(latest, {
        cwd: system32, env: { SystemRoot: systemRoot, WINDIR: systemRoot, PATH: system32, TEMP: temp, TMP: temp },
        shell: false, windowsHide: true, maxBuffer: 256 * 1024, signal: AbortSignal.timeout(1000),
      }));
    }
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await fs.rm(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('dispatch refusal survives without another recovery, but a started dispatch still requires recovery', async t => {
  for (const scenario of ['pre-spawn dispatch refusal', 'post-dispatch recovery refusal', 'post-dispatch recovery failure response'] as const) {
    await t.test(scenario, async subtest => {
      const started = scenario !== 'pre-spawn dispatch refusal';
      const recoveryResponse = scenario === 'post-dispatch recovery failure response';
      await withNativeFixture(subtest, async (root, compilerFile, isCompiler) => {
        await fs.writeFile(compilerFile, '');
        const copy = await fs.mkdtemp(path.join(root, 'black-gravity-copy-'));
        const program = path.join(root, 'project.exe');
        // The stage operation checks the PE signature; no test starts this file.
        const pe = Buffer.alloc(68);
        pe.write('MZ');
        pe.writeUInt32LE(64, 0x3c);
        pe.write('PE\0\0', 64);
        await fs.writeFile(program, pe);
        const actions: string[] = [];
        subtest.mock.method(childProcess, 'spawn', (file: string, args: string[]) => {
          if (isCompiler(file)) return createProcess();
          assert.equal(path.basename(file), 'runner.exe');
          const request = JSON.parse(readFileSync(args[0]!, 'utf8')) as { action: string; environment: Record<string, string> };
          actions.push(request.action);
          if (actions.length === 1) return createProcess({ stdout: recoveryOk });
          if (request.action === 'write') {
            assert.equal(request.environment.SystemRoot, fixtureSystemRoot);
            assert.equal(request.environment.WINDIR, fixtureSystemRoot);
            assert.equal(request.environment.COMSPEC, path.win32.join(fixtureSystemRoot, 'System32', 'cmd.exe'));
            assert.ok(request.environment.PATH?.endsWith(path.win32.join(fixtureSystemRoot, 'System32')));
          }
          if (started && request.action === 'write') return createProcess({ error: refused(file), started: true });
          if (recoveryResponse) return createProcess({ code: 1, stdout: recoveryFailed });
          return createProcess({ error: refused(file) });
        });
        const query = mockEventQuery(subtest, (_file, _args, _options, callback) => {
          callback(new Error('Access denied'), Buffer.alloc(0), Buffer.alloc(0));
        });
        syncBuiltinESMExports();
        await assert.rejects(executeWindowsTest({ executable: program, args: [] }, copy, {
          timeoutSeconds: 10, maxRuntimeBytes: 1024, stateDirectory: path.join(root, 'state'), windowsNodeRuntime: 'system',
        }), started ? {
          code: 'WINDOWS_EXECUTION_RECOVERY_FAILED',
          message: recoveryResponse
            ? `windows-lpac: post-execution recovery did not complete successfully; native controller reported: ${recoveryDetail}; Bearer [redacted]`
            : 'windows-lpac: post-execution recovery could not launch the native controller',
        } : {
          code: unavailable, message: 'windows-lpac: test dispatch could not launch the native controller (runner.exe)',
        });
        assert.deepEqual(actions, started ? ['recover', 'write', 'recover'] : ['recover', 'write']);
        assert.equal(query.mock.callCount(), started ? 0 : 1);
      });
    });
  }
});

test('workspace initialization launch failures retain custody and release only the holder', { skip: !windows }, async t => {
  const liveSystemRoot = await fs.realpath(systemRootAnchor);
  for (const commit of [true, false]) {
    await t.test(commit ? 'refused lease commit after pin' : 'refused recovery after init reported a failure', async subtest => {
      await withNativeFixture(subtest, async (root, compilerFile, isCompiler) => {
        await fs.writeFile(compilerFile, '');
        // Workspace pinning still uses the existing icacls read against the real fixture directory.
        process.env.SystemRoot = liveSystemRoot;
        const stateDirectory = path.join(root, 'state');
        const source = path.join(root, 'source');
        await fs.mkdir(stateDirectory);
        await fs.mkdir(source);
        const workspace = canonicalWorkspacePaths(stateDirectory, source);
        const agents = path.join(workspace.copyDirectory, '.agents');
        await fs.mkdir(agents, { recursive: true });
        writeWorkspaceMetadata(workspace.metadataPath, {
          version: 1, sourceDirectory: source, rootKey: workspace.rootKey, updatedAt: new Date().toISOString(),
        });
        const configFile = path.join(agents, 'mcp_config.json');
        const original = Buffer.from('{"mcpServers":{}}');
        await fs.writeFile(configFile, original);
        const executionId = randomUUID();
        const witness = mcpConfigWitnessPath(stateDirectory, executionId);
        const file = { path: '.agents/mcp_config.json', bytes: original.length, sha256: createHash('sha256').update(original).digest('hex') };
        await fs.mkdir(path.dirname(witness));
        await fs.writeFile(witness, JSON.stringify({
          version: 1, executionId, copyDirectory: workspace.copyDirectory, agentsDirectory: agents, mcpConfigPath: configFile,
          copyVolume: 1, copyFileIndexHigh: 0, copyFileIndexLow: 1, agentsVolume: 1, agentsFileIndexHigh: 0, agentsFileIndexLow: 2,
          volume: 1, fileIndexHigh: 0, fileIndexLow: 3, bytes: file.bytes, sha256: file.sha256,
        }));
        let evidence: { lease: string; bytes: string; holder: string; custody: string; capability: string } | undefined;
        const actions: string[] = [];
        const legacyCompiler = path.join(liveSystemRoot, ...compilerParts);
        subtest.mock.method(childProcess, 'spawn', (exe: string, args: string[]) => {
          if (isCompiler(exe) || exe === legacyCompiler) return createProcess();
          assert.equal(path.basename(exe), 'runner.exe');
          const request = JSON.parse(readFileSync(args[0]!, 'utf8'));
          actions.push(request.action);
          if (actions.length === 1) return createProcess({ stdout: recoveryOk });
          if (request.action === 'init-workspace') {
            assert.deepEqual(request.mcpCustody, { executionId, sha256: file.sha256, bytes: file.bytes });
            const nonce = (request.nonce as string).replaceAll('-', '');
            const leaseRoot = path.join(stateDirectory, 'windows-lpac-leases');
            const slot = path.join(stateDirectory, 'windows-lpac-custody', nonce);
            mkdirSync(leaseRoot, { recursive: true });
            mkdirSync(slot, { recursive: true });
            evidence = {
              lease: path.join(leaseRoot, nonce + '.json'), holder: path.join(leaseRoot, nonce + '.hold'),
              custody: path.join(slot, 'mcp_config.json'), capability: request.capabilityNonce,
              bytes: JSON.stringify({ version: 6, nonce: request.nonce, cwd: request.cwd, mcpCustody: { sourcePath: configFile } }),
            };
            writeFileSync(evidence.lease, evidence.bytes);
            writeFileSync(evidence.holder, 'holder');
            renameSync(configFile, evidence.custody);
            return createProcess({ code: commit ? 0 : 1, stdout: JSON.stringify({
              nonce: request.nonce, output: '', truncated: false,
              ...(commit ? {
                volume: 1, fileIndexHigh: 0, fileIndexLow: 1, nativeDaclSha256: 'a'.repeat(64),
                readCapabilitySid: 'S-1-15-3-1024-1-2-3-4-5-6-7-8', modifyCapabilitySid: 'S-1-15-3-1024-8-7-6-5-4-3-2-1',
              } : { error: 'init reported a partial failure' }),
            }) });
          }
          assert.ok(evidence);
          assert.equal(existsSync(evidence.holder), commit, 'commit keeps the holder; failed init releases it before recovery');
          return createProcess({ error: refused(exe) });
        });
        mockEventQuery(subtest, (_file, _args, _options, callback) => {
          callback(new Error('Event log unavailable'), Buffer.alloc(0), Buffer.alloc(0));
        });
        syncBuiltinESMExports();
        const phase = commit ? 'workspace lease commit' : 'workspace initialization recovery';
        await assert.rejects(executeWindowsTest({ executable: 'project.exe', args: [] }, workspace.copyDirectory, {
          timeoutSeconds: 10, maxRuntimeBytes: 1024, stateDirectory, windowsNodeRuntime: 'system',
          managedMcpConfig: { executionId, executionStateDirectory: stateDirectory, file },
        }), { code: recoveryError, message: `windows-lpac: ${phase} could not launch the native controller` });
        assert.deepEqual(actions, ['recover', 'init-workspace', commit ? 'commit-workspace-lease' : 'recover']);
        assert.ok(evidence);
        assert.equal(await fs.readFile(evidence.lease, 'utf8'), evidence.bytes);
        assert.deepEqual(await fs.readFile(evidence.custody), original);
        await assert.rejects(fs.lstat(evidence.holder), { code: 'ENOENT' });
        await assert.rejects(fs.lstat(configFile), { code: 'ENOENT' });
        await assert.rejects(assertNoPendingMcpCustodyForCopy(stateDirectory, workspace.copyDirectory), { code: recoveryError });
        assert.equal(readWorkspaceMetadata(workspace.metadataPath)?.windowsLpac?.capabilityNonce, commit ? evidence.capability : undefined);
      });
    });
  }
});

test('cancellation interrupts the diagnostic for a refused controller launch', async t => {
  await withNativeFixture(t, async (root, compilerFile, isCompiler) => {
    await fs.writeFile(compilerFile, '');
    const cancellation = new AbortController();
    let diagnosticSignal: AbortSignal | undefined;
    t.mock.method(childProcess, 'spawn', (file: string) =>
      isCompiler(file) ? createProcess() : createProcess({ error: refused(file) }));
    mockEventQuery(t, (_file, _args, options) => {
      diagnosticSignal = options.signal;
      cancellation.abort();
      // The diagnostic result never arrives. Task cancellation still releases the wait.
    });
    syncBuiltinESMExports();
    await assert.rejects(executeWindowsTest({ executable: 'project.exe', args: [] }, root, {
      timeoutSeconds: 10, maxRuntimeBytes: 1024, stateDirectory: path.join(root, 'state'),
      windowsNodeRuntime: 'system', signal: cancellation.signal,
    }), { code: unavailable, message: runnerRefused });
    assert.equal(diagnosticSignal?.aborted, true);
  });
});

async function waitFor(tasks: TaskManager, taskId: string) {
  const end = Date.now() + 60_000;
  while (!tasks.result(taskId).ready && Date.now() < end) await pause(25);
  assert.ok(tasks.result(taskId).ready, `Task ${taskId} did not finish`);
  return tasks.status(taskId);
}

test('black_gravity_test refuses the selected windows-lpac backend without a project start or fallback', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'black-gravity-availability-mcp-')));
  const source = path.join(root, 'source'), marker = path.join(root, 'project-started');
  const config = loadConfig({
    AGY_PATH: process.execPath, BRIDGE_STATE_DIRECTORY: path.join(root, 'state'), BRIDGE_TOOL_PROFILE: 'full',
    BRIDGE_TEST_EXECUTOR: 'windows-lpac', BRIDGE_WINDOWS_NODE_RUNTIME: 'system',
  });
  const adapter = new CliAdapter(config, [mockAgy]);
  const tasks = new TaskManager(adapter, config);
  const server = createMcpServer(adapter, tasks);
  const client = new Client({ name: 'windows-availability-test', version: '1' });
  const command = { executable: process.execPath, args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started')`] };
  try {
    childProcess.execFileSync('git', ['init', '--quiet', source]);
    await fs.writeFile(path.join(source, 'source.txt'), 'original');
    await adapter.discover();
    const parent = await waitFor(tasks, (await tasks.run({ workingDirectory: source, prompt: 'write:test' })).taskId);
    assert.equal(parent.status, 'completed', JSON.stringify(parent.error));
    const preview = await tasks.preview(parent.taskId, false);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const compiler = path.win32.join(fixtureSystemRoot, ...compilerParts);
    const legacyCompiler = path.join(process.env.SystemRoot || 'C:\\Windows', ...compilerParts);
    const originalLstat = fs.lstat;
    mockWindowsRealpath(t, fixtureSystemRoot);
    t.mock.method(fs, 'lstat', ((...args: Parameters<typeof originalLstat>) =>
      originalLstat(args[0] === compiler || args[0] === legacyCompiler ? process.execPath : args[0], args[1])) as typeof originalLstat);
    const actions: string[] = [], projectLaunches: string[] = [];
    const spawn = childProcess.spawn;
    t.mock.method(childProcess, 'spawn', (file: string, args: string[], options: childProcess.SpawnOptions) => {
      if (file === compiler || file === legacyCompiler) return createProcess();
      if (path.basename(file) === 'runner.exe') {
        actions.push(JSON.parse(readFileSync(args[0]!, 'utf8')).action);
        return createProcess({ error: refused(file) });
      }
      if (args.includes(command.args[1]!) || path.basename(file) === 'bwrap') projectLaunches.push(file);
      return spawn(file, args, options);
    });
    mockEventQuery(t, (_file, _args, _options, callback) => {
      callback(new Error('Code Integrity log unavailable'), Buffer.alloc(0), Buffer.alloc(0));
    });
    const agy = t.mock.method(adapter, 'spawnTask');
    syncBuiltinESMExports();
    const started = await client.callTool({ name: 'black_gravity_test', arguments: {
      taskId: parent.taskId, expectedSha256: preview.sha256, command, timeoutSeconds: 30,
    } });
    assert.equal(started.isError, undefined, JSON.stringify(started.structuredContent));
    const taskId = (started.structuredContent as { task: { taskId: string } }).task.taskId;
    const result = await waitFor(tasks, taskId);
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, unavailable);
    assert.equal(result.error?.message, windows ? runnerRefused : 'windows-lpac: native execution requires Windows');
    assert.equal(result.tests?.length ?? 0, 0);
    assert.equal(tasks.readEvents(taskId).events.some(event => event.type === 'test.results'), false);
    assert.deepEqual(actions, windows ? ['recover'] : []);
    assert.deepEqual(projectLaunches, []);
    assert.equal(agy.mock.callCount(), 0);
    assert.equal(tasks.testExecutorStatus().selected, 'windows-lpac');
    await assert.rejects(fs.lstat(marker), { code: 'ENOENT' });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await client.close();
    await server.close();
    await tasks.shutdown();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
