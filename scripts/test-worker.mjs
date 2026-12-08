import { spawn } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  descendantIdentities, listProcessIdentities, PROCESS_LISTING_TIMEOUT_MS, readProcessStart,
  reconcileTrackedProcesses,
} from '../dist/src/process-tree.js';
import { testTempEnv } from './require-windows-lpac-git.mjs';

const windows = process.platform === 'win32';
const cleanupGraceMs = 3000; // Same reconciliation window as process-tree.
const linuxSupervisor = fileURLToPath(new URL('./test-worker-linux.py', import.meta.url));
const windowsController = fileURLToPath(new URL('./test-worker-windows.ps1', import.meta.url));
let nextWindowsJob = 0;
const windowsGate = `
  const { spawn } = require('node:child_process');
  const { command, args, shell } = JSON.parse(process.argv[1]);
  process.stdin.once('data', chunk => {
    process.stdin.destroy();
    if (String(chunk) !== 'go\\n') { process.exitCode = 1; return; }
    const child = spawn(command, args, { shell, stdio: ['ignore', 'inherit', 'inherit'] });
    child.once('error', error => { console.error(error.message); process.exitCode = 1; });
    child.once('close', code => { process.exitCode = code ?? 1; });
  });
`;

function waitForClose(child) {
  return new Promise(resolve => {
    child.once('error', error => console.error(error.message));
    child.once('close', code => resolve(code ?? 1));
  });
}

function hasExited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

function bounded(pending, description) {
  const timeout = AbortSignal.timeout(PROCESS_LISTING_TIMEOUT_MS);
  return new Promise((resolve, reject) => {
    const expiration = () => reject(new Error(`Timed out ${description}`));
    timeout.addEventListener('abort', expiration, { once: true });
    pending.then(resolve, reject).finally(() => timeout.removeEventListener('abort', expiration));
  });
}

function send(stream, message) {
  return new Promise((resolve, reject) => {
    stream.write(`${message}\n`, error => error ? reject(error) : resolve());
  });
}

export function control(child, framed = false) {
  // These pipes carry only supervisor protocol, never test stdout/stderr.
  child.stdin.on('error', () => {}); // Individual writes report the error through their callbacks.
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  const closed = waitForClose(child);
  let requests = Promise.resolve();
  let sequence = 0;
  let transportError;

  async function loseTransport(cause) {
    transportError = new Error(`Test worker control transport failed: ${cause.message}`, { cause });
    child.stdin.destroy();
    try {
      // The Windows controller is the last owner of the kill-on-close handles.
      // On Linux, EOF lets the subreaper drain its own children.
      if (framed) child.kill('SIGKILL');
      await bounded(closed, 'confirming test worker control exit');
    } catch (error) {
      transportError = new AggregateError([transportError, error],
        `${transportError.message}; teardown unverified: ${error.message}`);
    }
    throw transportError;
  }

  const ready = bounded(lines.next(), 'waiting for test worker control').then(({ value }) => {
    if (value !== 'ready') throw new Error('Invalid test worker control startup response');
  }).catch(loseTransport);
  return {
    ready,
    request(command, response) {
      const pending = requests.then(async () => {
        if (transportError) throw transportError;
        await ready;
        const prefix = framed ? `${++sequence} ` : '';
        const replyPrefix = framed ? `${prefix}${command.split(' ', 2).join(' ')} ` : '';
        let reply;
        try {
          const { value } = await bounded(
            send(child.stdin, prefix + command).then(() => lines.next()),
            'waiting for test worker control',
          );
          if (!value || !value.startsWith(replyPrefix)) throw new Error('Missing or mismatched test worker control frame');
          reply = value.slice(replyPrefix.length);
          if (!(framed && reply === 'error') &&
              !(typeof response === 'string' ? reply === response : response.test(reply))) {
            throw new Error('Invalid test worker control response');
          }
        } catch (error) {
          return loseTransport(error);
        }
        if (framed && reply === 'error') throw new Error(`Test job command rejected: ${command}`);
        return reply;
      });
      // A matching error frame completes its request; a transport failure fences the channel.
      requests = pending.catch(() => {});
      return pending;
    },
    async close() {
      if (transportError) return; // The failing request already waited for teardown.
      child.stdin.end();
      try {
        if (await bounded(closed, 'closing test worker control')) throw new Error('Test worker control exited unsuccessfully');
      } catch (error) {
        // In Windows the controller's job handles also close on abnormal exit.
        child.kill('SIGKILL');
        throw error;
      }
    },
  };
}

export function createWindowsController() {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return control(spawn(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', windowsController], {
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  }), true);
}

function linuxWorker(command, args, env) {
  const child = spawn('python3', ['-I', linuxSupervisor, command, ...args], {
    detached: true, env, stdio: ['pipe', 'pipe', 'inherit', 1, 'pipe'],
  });
  const channel = control(child);
  const exitLines = createInterface({ input: child.stdio[4] })[Symbol.asyncIterator]();
  const exit = exitLines.next().then(({ value }) => /^[0-9]+$/.test(value ?? '') ? Number(value) : 1);
  return {
    pid: child.pid, ready: channel.ready, exit,
    hasExited: () => hasExited(child),
    go: () => send(child.stdin, 'go'),
    check: () => channel.request('check', /^(empty|busy)$/),
    close: () => channel.close(),
  };
}

export function windowsWorker(command, args, shell, env, controller) {
  const job = ++nextWindowsJob;
  const child = spawn(process.execPath, ['-e', windowsGate, '--', JSON.stringify({ command, args, shell })], {
    env, stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true,
  });
  child.stdin.on('error', () => {});
  const exit = waitForClose(child);
  const request = (command, response = 'ok') => controller.request(`${job} ${command}`, response);
  let attached = false;
  return {
    pid: child.pid, exit,
    hasExited: () => hasExited(child),
    async attach(start) {
      await request(`create ${child.pid} ${start}`);
      attached = true;
    },
    go() {
      if (!attached) throw new Error('Cannot start an unattached Windows worker gate');
      return send(child.stdin, 'go');
    },
    check: () => request('check', /^(empty|busy)$/),
    async members() {
      const [state, ...members] = (await request('members', /^(complete|partial)( [1-9]\d{0,9}:[1-9]\d{0,15})*$/)).split(' ');
      const identities = members.map(member => {
        const [pid, start] = member.split(':');
        return { pid: Number(pid), start };
      });
      return { complete: state === 'complete', identities };
    },
    stop: () => request('stop'),
    release: empty => request(empty ? 'finish' : 'discard'),
    async close() {
      child.stdin.end();
      try {
        // An unacknowledged gate never got "go". Kill by the spawned handle, not its PID.
        if (!attached && child.pid !== undefined) child.kill('SIGKILL');
      } finally {
        await bounded(exit, 'confirming Windows worker gate exit');
      }
    },
  };
}

async function snapshot() {
  const list = await listProcessIdentities({ signal: AbortSignal.timeout(PROCESS_LISTING_TIMEOUT_MS) });
  if (!list.some(identity => identity.pid === process.pid)) {
    throw new Error('Test worker process listing is incomplete');
  }
  return list;
}

export async function cleanWindowsWorker(worker, root) {
  const errors = [];
  let empty = false;
  let tracked = [];
  try {
    empty = await worker.check() === 'empty';
  } catch (error) {
    errors.push(error);
  }
  if (!empty) {
    // Capture job members before termination, including reparented descendants.
    try {
      const { identities, complete } = await worker.members();
      tracked = identities;
      if (!complete) errors.push(new Error('Windows test job member identities are incomplete'));
    } catch (error) {
      errors.push(error);
    }
    try {
      await worker.stop();
      const deadline = Date.now() + cleanupGraceMs;
      while (await worker.check() !== 'empty') {
        if (Date.now() >= deadline) throw new Error('Windows test job still has active processes');
        await delay(100);
      }
      empty = true;
    } catch (error) {
      errors.push(error);
    }
  }
  try {
    // Discard uses kill-on-close as a scoped fallback when no empty census exists.
    await worker.release(empty);
  } catch (error) {
    errors.push(error);
    if (empty) {
      try {
        await worker.release(false);
      } catch (fallbackError) {
        errors.push(fallbackError);
      }
    }
  }
  const result = await reconcileTrackedProcesses(root, tracked, { list: snapshot, kill: () => {} });
  if (!result.verified) errors.push(new Error('Windows test job identity verification failed'));
  if (errors.length) {
    throw new AggregateError(errors, `Could not confirm zero living test worker descendants: ${errors.map(error => error.message).join('; ')}`);
  }
}

async function cleanLinuxWorker(worker, root) {
  const members = async () => {
    const list = await snapshot();
    if (!list.some(proc => proc.pid === root.pid && proc.start === root.start)) {
      throw new Error('Linux test worker subreaper identity is unavailable');
    }
    return descendantIdentities(list, root.pid);
  };
  const deadline = Date.now() + cleanupGraceMs;
  do {
    const tracked = await members();
    const result = await reconcileTrackedProcesses({ pid: root.pid }, tracked, { list: members, graceMs: 0 });
    if (result.verified && await worker.check() === 'empty') return;
    await delay(100);
  } while (Date.now() < deadline);
  throw new Error('Could not confirm zero living test worker descendants');
}

export async function runWorker(item, controller, signal, stop, record) {
  // Keep Windows filesystem-dependent fixtures on the serial runner's temp volume.
  const tempRoot = await realpath(item.tempRoot ?? (windows ? os.tmpdir() : process.env.RUNNER_TEMP || os.tmpdir()));
  const directory = await mkdtemp(path.join(tempRoot, 'agt-'));
  const env = testTempEnv(item.env, directory);
  if (item.package) {
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === 'npm_config_cache') delete env[key];
    }
    env.npm_config_cache = path.join(directory, 'npm-cache');
  }

  let worker;
  let root;
  let started = false;
  let cleaned = false;
  const cancelled = Promise.withResolvers();
  const onAbort = () => cancelled.resolve(1);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    signal.throwIfAborted();
    worker = windows
      ? windowsWorker(item.command, item.args, item.shell, env, controller)
      : linuxWorker(item.command, item.args, env);
    await worker.ready;
    const start = windows ? undefined : readProcessStart(worker.pid);
    const identity = (await snapshot()).find(proc => proc.pid === worker.pid && proc.parentPid === process.pid &&
      (windows || proc.start === start));
    if (!identity) throw new Error('Could not record the test worker identity before launch');
    if (windows) await worker.attach(identity.start);
    root = identity;
    signal.throwIfAborted();
    await worker.go();
    started = true;
    record?.('start');
    const status = await Promise.race([worker.exit, cancelled.promise]);
    if (status !== 0 && !signal.aborted) stop(new Error(`${item.label} exited with status ${status}`), status);
    return status;
  } catch (error) {
    if (error !== signal.reason) stop(error);
    return 1;
  } finally {
    signal.removeEventListener('abort', onAbort);
    try {
      if (root) await (windows ? cleanWindowsWorker(worker, root) : cleanLinuxWorker(worker, root));
      cleaned = true;
    } catch (error) {
      stop(new Error(`${item.label}: ${error.message}`, { cause: error }));
    }
    try {
      if (worker) await worker.close();
      if (cleaned) await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (error) {
      cleaned = false;
      stop(error);
    } finally {
      if (started) record?.('end', { teardownVerified: cleaned, exitConfirmed: worker.hasExited() });
    }
  }
}
