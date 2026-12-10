import { spawn, type ChildProcess } from 'node:child_process';
import { lstat, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import { win32 } from 'node:path';
import { PROCESS_LISTING_TIMEOUT_MS, taskOwnerExitProven } from './process-tree.js';
import { BridgeError } from './types.js';
import { windowsInstallationRoot } from './windows-test-availability.js';

export const substLetters = [...'ZYXWVUTSRQPONMLKJIHGFED'].map(letter => `${letter}:`);
const powerShell = 'WindowsPowerShell\\v1.0\\powershell.exe';
const outputLimit = 65536;
const headerLimit = 1024;
const stderrLimit = 2048;

type CommandFailure = {
  kind: 'image-check' | 'spawn' | 'stream' | 'timeout' | 'exit' | 'output-limit' | 'stderr' | 'invalid-output' | 'local-system';
  errorCode?: string;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  timeoutMs?: number;
  stderr?: string;
};

function systemErrorCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,39}$/.test(code) ? code : undefined;
}

function safeStderr(bytes: Buffer): string {
  // Keep only known diagnostics, never free text containing paths, account names, or values.
  const text = bytes.toString('utf8', 0, stderrLimit);
  const snippets = text.match(/\b(?:Access is denied|Permission denied|Acesso negado|UnauthorizedAccessException|SecurityException|PSSecurityException|NoMatchingEventsFound|CommandNotFoundException|MethodInvocationNotSupportedInConstrainedLanguage|MethodInvocationException|InvalidOperationException|ObjectNotFound|PermissionDenied|InvalidArgument|InvalidOperation|ResourceUnavailable)\b/gi);
  return snippets?.join(' ').slice(0, 240) ?? '[stderr redacted]';
}

class WindowsCommandError extends Error {
  constructor(readonly failure: CommandFailure) {
    super(`Windows alias command failed (${JSON.stringify(failure)})`);
  }
}

class WindowsAliasProbeError extends BridgeError {
  constructor(code: string, message: string, readonly reason: CommandFailure & { executable: string; probe: string }) {
    super(code, `${message} (${JSON.stringify(reason)})`);
  }
}

export function runWindowsAliasCommand(executable: string, args: readonly string[],
  kind: 'klist' | 'powershell' | 'subst', options?: { cwd?: string; env?: NodeJS.ProcessEnv },
): Promise<{ stdout: Buffer; stderr: Buffer }> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(executable, [...args], { ...options, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      reject(new WindowsCommandError({ kind: 'spawn', errorCode: systemErrorCode(error) }));
      return;
    }

    const timeoutMs = kind === 'subst' ? 10000 : PROCESS_LISTING_TIMEOUT_MS;
    const header = Buffer.alloc(kind === 'klist' ? headerLimit : 0);
    let headerLength = 0;
    let headerComplete = false;
    let headerTooLong = false;
    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    const stderr = Buffer.alloc(stderrLimit);
    let stderrBytes = 0;
    let settled = false;
    const timer = setTimeout(() => fail({ kind: 'timeout', timeoutMs }, true), timeoutMs);
    timer.unref();

    function fail(failure: CommandFailure, kill = false) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (stderrBytes) failure.stderr = safeStderr(stderr.subarray(0, stderrBytes));
      if (kill) {
        try { child.kill(); } catch { /* The process may already have exited. */ }
      }
      reject(new WindowsCommandError(failure));
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      if (kind !== 'klist') {
        stdoutBytes += chunk.length;
        if (stdoutBytes > outputLimit) fail({ kind: 'output-limit' }, true);
        else stdout.push(chunk);
        return;
      }
      // klist can print blank lines before its header. After the first nonblank
      // line, drain the pipe without keeping any ticket data.
      for (let offset = 0; !headerComplete && offset < chunk.length;) {
        const newline = chunk.indexOf(10, offset);
        const end = newline === -1 ? chunk.length : newline;
        if (headerLength + end - offset > header.length) {
          headerTooLong = true;
          headerComplete = true;
          break;
        }
        headerLength += chunk.copy(header, headerLength, offset, end);
        if (newline === -1) break;
        headerComplete = header.toString('latin1', 0, headerLength).trim().length > 0;
        if (!headerComplete) headerLength = 0;
        offset = newline + 1;
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (settled) return;
      if (stderrBytes < stderr.length) chunk.copy(stderr, stderrBytes);
      stderrBytes += chunk.length;
      if (kind !== 'klist' && stderrBytes > outputLimit) fail({ kind: 'output-limit' }, true);
    });
    const pipeError = (error: Error) => fail({ kind: 'stream', errorCode: systemErrorCode(error) }, true);
    child.stdout?.once('error', pipeError);
    child.stderr?.once('error', pipeError);
    child.once('error', error => fail({ kind: 'spawn', errorCode: systemErrorCode(error) }));
    child.once('close', (exitCode, signal) => {
      if (settled) return;
      if (exitCode !== 0 || signal) return fail({ kind: 'exit', exitCode, signal });
      if (headerTooLong) return fail({ kind: 'output-limit' });
      settled = true;
      clearTimeout(timer);
      resolve({
        stdout: kind === 'klist' ? header.subarray(0, headerLength) : Buffer.concat(stdout, stdoutBytes),
        stderr: stderr.subarray(0, stderrBytes),
      });
    });
  });
}

function parseAuthenticationId(header: Buffer): string | undefined {
  const values = [...header.toString('latin1').matchAll(/(?<![\w:+-])(0x[0-9a-f]+|-?\d+):0x([0-9a-f]+)(?![\w:])/gi)];
  if (values.length !== 1) return;
  const [, highText, lowText] = values[0]!;
  const high = BigInt(highText!);
  const low = BigInt(`0x${lowText}`);
  if (high < -0x80000000n || high > 0xffffffffn || low > 0xffffffffn) return;
  const luid = (BigInt.asUintN(32, high) << 32n) | low;
  return `${(luid >> 32n).toString(16)}:0x${(luid & 0xffffffffn).toString(16)}`;
}

export interface WindowsAliasOwner {
  pid: number;
  start: string;
  session: string;
}

export interface WindowsSubst {
  temporaryRoot(): Promise<string>;
  canonicalCopy(directory: string): Promise<string>;
  boot(): Promise<string | undefined>;
  previousBoot(recorded: string, current: string): Promise<boolean>;
  owner(): Promise<WindowsAliasOwner>;
  ownerExitProven(owner: WindowsAliasOwner): Promise<boolean>;
  list(): Promise<ReadonlyMap<string, string | null>>;
  driveExists(letter: string): Promise<boolean>;
  identity(directory: string): Promise<string>;
  create(letter: string, copy: string): Promise<boolean>;
  remove(letter: string): Promise<void>;
}

export function parseSubstList(bytes: Buffer): ReadonlyMap<string, string | null> {
  const definitions = new Map<string, string | null>();
  // Latin-1 preserves each raw byte for validation; only an ASCII target is comparable.
  for (const line of bytes.toString('latin1').split(/\r?\n/)) {
    if (!line) continue;
    const entry = /^([A-Z]:)\\: => ([\s\S]+)$/i.exec(line);
    if (!entry || definitions.has(entry[1]!.toUpperCase())) {
      throw new BridgeError('WINDOWS_COPY_ALIAS_LIST_UNVERIFIED', 'The subst listing contains an unexpected or duplicate entry');
    }
    const target = entry[2]!;
    definitions.set(entry[1]!.toUpperCase(), /[^\x20-\x7e]|\?/.test(target) ? null : target);
  }
  return definitions;
}

export function requireAsciiCopyPath(copy: string): void {
  if (/[^\x20-\x7e]/.test(copy)) {
    throw new BridgeError('WINDOWS_COPY_ALIAS_ENCODING', 'The copy path must contain only printable ASCII for subst');
  }
}

async function systemCommands() {
  const root = await windowsInstallationRoot();
  if (!root) throw new BridgeError('WINDOWS_COPY_ALIAS_UNAVAILABLE', 'The Windows installation directory could not be verified');
  const system32 = win32.join(root, 'System32');
  const info = await lstat(system32);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new BridgeError('WINDOWS_COPY_ALIAS_UNAVAILABLE', 'System32 could not be verified');
  const env = {
    SystemRoot: root, WINDIR: root, PATH: system32,
    PSModulePath: win32.join(system32, 'WindowsPowerShell', 'v1.0', 'Modules'),
  };
  const images = new Map<string, Promise<string>>();
  async function verifyImage(name: string) {
    const executable = win32.join(system32, name);
    const file = await lstat(executable);
    if (!file.isFile() || file.isSymbolicLink() || (await realpath(executable)).toLowerCase() !== executable.toLowerCase()) {
      throw new BridgeError('WINDOWS_COPY_ALIAS_UNAVAILABLE', 'A Windows system executable could not be verified');
    }
    return executable;
  }
  return async (name: string, args: string[]) => {
    if (!images.has(name)) images.set(name, verifyImage(name));
    let executable: string;
    try { executable = await images.get(name)!; }
    catch (error) { throw new WindowsCommandError({ kind: 'image-check', errorCode: systemErrorCode(error) }); }
    if (name === 'subst.exe') return runWindowsAliasCommand(executable, args, 'subst', { cwd: system32, env });
    return runWindowsAliasCommand(executable, args, name === 'klist.exe' ? 'klist' : 'powershell', { cwd: system32 });
  };
}

type SystemCommand = (name: string, args: string[]) => Promise<{ stdout: Buffer; stderr: Buffer }>;

export function windowsSubst(command?: SystemCommand,
  pidIsAbsent = (pid: number) => taskOwnerExitProven({ ownerPid: pid }, 'win32'),
): WindowsSubst {
  let commands: ReturnType<typeof systemCommands> | undefined;
  async function run(name: string, args: string[]) {
    if (command) return command(name, args);
    const execute = await (commands ??= systemCommands()).catch((error: unknown) => {
      throw new WindowsCommandError({ kind: 'image-check', errorCode: systemErrorCode(error) });
    });
    return execute(name, args);
  }
  function probeError(name: string, probe: string, code: string, error: unknown) {
    const failure: CommandFailure = error instanceof WindowsCommandError ? error.failure : { kind: 'spawn', errorCode: systemErrorCode(error) };
    return new WindowsAliasProbeError(code, 'A Windows copy alias probe could not be verified',
      { executable: win32.basename(name), probe, ...failure });
  }
  async function probeOutput<T>(name: string, args: string[], probe: string, code: string,
    parse: (stdout: Buffer) => T | undefined,
  ): Promise<T> {
    try {
      const { stdout, stderr } = await run(name, args);
      if (stderr.length) throw new WindowsCommandError({ kind: 'stderr', exitCode: 0, stderr: safeStderr(stderr) });
      const result = parse(stdout);
      if (result === undefined) throw new WindowsCommandError({ kind: 'invalid-output', exitCode: 0 });
      return result;
    } catch (error) {
      throw probeError(name, probe, code, error);
    }
  }
  function powershell(script: string, probe: string, code: string, expected: RegExp) {
    return probeOutput(powerShell, ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop'; ${script}`],
      probe, code, stdout => {
        const text = stdout.toString('utf8').trim();
        return expected.test(text) ? text : undefined;
      });
  }
  function processStart(pid: number) {
    return `(Get-Process -Id ${pid}).StartTime.ToFileTimeUtc()`;
  }
  function bootEvent(recordId?: string): Promise<string> {
    const id = recordId ? ` and EventRecordID=${recordId}` : '';
    // Match kernel-start events, not Event Log service restarts or a computed boot time.
    const xpath = `*[System[Provider[@Name="Microsoft-Windows-Kernel-General"] and EventID=12${id}]]`;
    return powershell(`$event=Get-WinEvent -LogName System -FilterXPath '${xpath}' -MaxEvents 1; "$($event.RecordId):$($event.TimeCreated.ToFileTimeUtc())"`,
      recordId ? 'previous-boot' : 'current-boot', 'WINDOWS_COPY_ALIAS_BOOT_UNVERIFIED', /^[1-9]\d{0,19}:[1-9]\d{0,19}$/);
  }

  return {
    async temporaryRoot() { return realpath(os.tmpdir()); },
    async canonicalCopy(directory) {
      const info = await lstat(directory);
      if (!info.isDirectory() || info.isSymbolicLink()) {
        throw new BridgeError('WINDOWS_COPY_ALIAS_UNSAFE_COPY', 'The copy alias target is not an ordinary directory');
      }
      return realpath(directory);
    },
    async boot() { return bootEvent(); },
    async previousBoot(recorded, current) {
      const earlier = /^([1-9]\d{0,19}):[1-9]\d{0,19}$/.exec(recorded)?.[1];
      const later = /^([1-9]\d{0,19}):[1-9]\d{0,19}$/.exec(current)?.[1];
      // Revalidate the older event in the same log. A missing or unreadable event fails the probe.
      return !!earlier && !!later && BigInt(earlier) < BigInt(later) && await bootEvent(earlier) === recorded;
    },
    async owner() {
      const pid = process.pid;
      const code = 'WINDOWS_COPY_ALIAS_OWNER_UNVERIFIED';
      const session = await probeOutput('klist.exe', ['tickets'], 'authentication-id', code, parseAuthenticationId);
      // LocalSystem creates DOS mappings in the global namespace.
      if (session === '0:0x3e7') {
        throw probeError('klist.exe', 'authentication-id', code, new WindowsCommandError({ kind: 'local-system' }));
      }
      // Keep the native creation FILETIME in units of 100 ns, as in ownerExitProven.
      const start = await powershell(processStart(pid), 'owner-start', code, /^[1-9]\d{0,19}$/);
      return { pid, start, session };
    },
    async ownerExitProven(owner) {
      if (owner.pid === process.pid || !Number.isInteger(owner.pid) || owner.pid < 1 || owner.pid > 0x7fffffff) return false;
      try {
        // ESRCH is proof of absence; access denied is not. If the PID exists, only a
        // later creation time proves reuse. Defer while a subst child might still be running.
        const absent = pidIsAbsent(owner.pid);
        const witness = absent ? '' : `${processStart(owner.pid)};`;
        const output = await powershell(`${witness} @(Get-Process | Where-Object { $_.ProcessName -eq 'subst' }).Count`,
          'owner-exit', 'WINDOWS_COPY_ALIAS_OWNER_UNVERIFIED', /^(?:[1-9]\d{0,19}\r?\n)?\d+$/);
        if (absent) return output === '0';
        const observed = /^([1-9]\d{0,19})\r?\n0$/.exec(output);
        return !!observed && BigInt(observed[1]!) > BigInt(owner.start);
      } catch (error) {
        const diagnostic = error instanceof WindowsAliasProbeError ? error
          : probeError(powerShell, 'owner-exit', 'WINDOWS_COPY_ALIAS_OWNER_UNVERIFIED', error);
        process.stderr.write(`${diagnostic.code}: ${diagnostic.message}\n`);
        return false;
      }
    },
    async list() {
      const stdout = await probeOutput('subst.exe', [], 'list', 'WINDOWS_COPY_ALIAS_LIST_UNVERIFIED', bytes => bytes);
      return parseSubstList(stdout);
    },
    async driveExists(letter) {
      try { await lstat(`${letter}\\`); return true; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
      }
    },
    async identity(directory) {
      const file = await stat(directory, { bigint: true });
      if (!file.isDirectory() || file.ino === 0n) {
        throw new BridgeError('WINDOWS_COPY_ALIAS_IDENTITY', 'A directory identity could not be verified');
      }
      return `${file.dev}:${file.ino}`;
    },
    async create(letter, copy) {
      try { await run('subst.exe', [letter, copy]); return true; }
      catch (error) {
        if (error instanceof WindowsCommandError && error.failure.exitCode === 1 && !error.failure.signal) return false;
        throw error;
      }
    },
    async remove(letter) { await run('subst.exe', [letter, '/D']); },
  };
}
