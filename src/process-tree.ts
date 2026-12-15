import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  fileTimeToMilliseconds,
  processListingCauses,
  ProcessListingError,
  readWindowsProcessListing,
  windowsProcessListingScript,
  withoutListingObserver,
} from './windows-process-listing.js';

export { processListingCauses, ProcessListingError, type ProcessListingCause } from './windows-process-listing.js';

export interface ObservedProcess {
  pid: number;
  parentPid: number;
  createdAt: number;
}

export interface ProcessIdentity {
  pid: number;
  parentPid: number;
  start: string;
}

export interface ProcessCleanup {
  verified: boolean;
  method: 'process-group' | 'windows-snapshot' | 'process-tree' | 'process-identity';
  remaining: ObservedProcess[];
  reason?: ProcessCleanupReason;
}

export const processCleanupCauses = [...processListingCauses, 'not-ended', 'error'] as const;
export type ProcessCleanupCause = typeof processCleanupCauses[number];

export const processCleanupCodes = [
  'listing-failed', 'start-missing', 'pid-alive', 'windows-leftovers', 'processes-remaining',
  'process-group-alive', 'pid-unavailable', 'spawned-at-invalid', 'start-unparseable',
  'boot-id-unavailable', 'confirmation-window-insufficient', 'confirmation-aborted',
  'confirmation-skipped-terminated', 'untracked-entry', 'untracked-launch', 'foreign-owner',
  'snapshot-lock-unavailable', 'owner-changed', 'task-not-writable',
  'processcontainer-storage-missing', 'processcontainer-unconfirmed',
] as const;
export type ProcessCleanupCode = typeof processCleanupCodes[number];

export interface ProcessCleanupReason {
  code: ProcessCleanupCode;
  cause?: ProcessCleanupCause;
  elapsedMs?: number;
}

export interface RecordedLaunch {
  pid?: number;
  start?: string;
  spawnedAt: number;
  processGroup: boolean;
}

export const PROCESS_LISTING_TIMEOUT_MS = 15_000;
export const CLEANUP_CONFIRMATION_WINDOW_MS = PROCESS_LISTING_TIMEOUT_MS + 1000;

export function listingFailureReason(error: unknown): ProcessCleanupReason {
  const cause = error instanceof ProcessListingError && processListingCauses.includes(error.cause) ? error.cause : 'other';
  return { code: 'listing-failed', cause };
}

function abortListingError(signal: AbortSignal): ProcessListingError {
  return new ProcessListingError('aborted', signal.reason instanceof Error ? signal.reason.message : 'Process listing aborted');
}

function spawnListingError(error: unknown): ProcessListingError {
  return new ProcessListingError('spawn-error', error instanceof Error ? error.message : String(error));
}

function runBoundedCommand(
  executable: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortListingError(signal));
      return;
    }

    let child: ChildProcess;
    try {
      child = spawn(executable, [...args], {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      reject(spawnListingError(err));
      return;
    }

    let settled = false;
    const timer = setTimeout(() => {
      fail(new ProcessListingError('timeout', 'Process listing timed out after 15s'));
    }, PROCESS_LISTING_TIMEOUT_MS);
    timer.unref();

    const onAbort = () => {
      fail(abortListingError(signal!));
    };

    function fail(err: Error): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try { child.kill(); } catch { /* ignore */ }
      reject(err);
    }

    signal?.addEventListener('abort', onAbort, { once: true });

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const MAX_STDOUT_BYTES = 16 * 1024 * 1024;

    if (child.stdout) {
      child.stdout.on('data', (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_STDOUT_BYTES) {
          fail(new ProcessListingError('output-limit', 'Process listing stdout exceeded 16 MiB'));
          return;
        }
        chunks.push(chunk);
      });
    }

    if (child.stderr) {
      child.stderr.resume();
    }

    child.on('error', (err) => {
      fail(spawnListingError(err));
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (settled) return;
      settled = true;
      if (code !== 0) {
        reject(new ProcessListingError('exit-code', `Process listing exited with code ${code}`));
        return;
      }
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
  });
}

export async function listWindowsProcesses(options?: { signal?: AbortSignal }): Promise<ObservedProcess[]> {
  return (await listWindowsProcessSnapshot(options)).processes;
}

export async function listWindowsProcessSnapshot(options?: { signal?: AbortSignal }, run = runBoundedCommand) {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = windowsProcessListingScript(false);

  const output = await run(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], options?.signal);
  const { observer, lines } = readWindowsProcessListing(output);
  const processes: ObservedProcess[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 3) continue;
    const pid = Number(parts[0]);
    const parentPid = Number(parts[1]);
    const ftStr = parts[2];
    if (!Number.isInteger(pid) || pid < 0 || !Number.isInteger(parentPid) || parentPid < 0) {
      continue;
    }
    if (!ftStr || !/^\d+$/.test(ftStr)) {
      continue;
    }
    try {
      const createdAt = fileTimeToMilliseconds(BigInt(ftStr));
      if (!Number.isFinite(createdAt)) continue;
      processes.push({ pid, parentPid, createdAt });
    } catch {
      continue;
    }
  }
  return { observer, processes: withoutListingObserver(processes, observer) };
}

function parseLinuxProcStat(stat: string): { parentPid: number; start: string } | undefined {
  const closeParen = stat.lastIndexOf(')');
  if (closeParen === -1) return undefined;
  const fields = stat.slice(closeParen + 1).trim().split(/\s+/);
  if (fields.length <= 19) return undefined;
  const parentPid = Number(fields[1]);
  const start = fields[19];
  if (!Number.isInteger(parentPid) || parentPid < 0 || !start) return undefined;
  return { parentPid, start };
}

export function countPidNamespaceMembers(link: string): number {
  if (!link) {
    throw new Error('PID namespace link must be non-empty');
  }
  const entries = readdirSync('/proc');
  let count = 0;
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      if (readlinkSync(`/proc/${entry}/ns/pid`) === link) {
        count += 1;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT' || code === 'ESRCH' || code === 'EACCES' || code === 'EPERM') {
        continue;
      }
      throw err;
    }
  }
  return count;
}

const BOOT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LINUX_START_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(\d+)$/;
// Recorded on Linux when the boot id cannot be read, deliberately outside `<boot_id>:<ticks>` so reconciliation treats the launch as unconfirmed without signalling.
export const BOOT_UNAVAILABLE_START = 'boot-unavailable';

export function readBootId(): string | undefined {
  try {
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    return BOOT_ID_RE.test(boot) ? boot : undefined;
  } catch {
    return undefined;
  }
}

export function launchEndedByReboot(
  start: string | undefined,
  options?: { platform?: NodeJS.Platform; bootId?: () => string | undefined },
): boolean {
  if ((options?.platform ?? process.platform) !== 'linux' || start === undefined) return false;
  const recordedBootId = LINUX_START_RE.exec(start)?.[1];
  if (!recordedBootId) return false;
  const currentBootId = options?.bootId?.();
  return currentBootId !== undefined && BOOT_ID_RE.test(currentBootId) && currentBootId !== recordedBootId;
}

export function readProcessStart(pid: number, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== 'linux') return undefined;
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    return parseLinuxProcStat(readFileSync(`/proc/${pid}/stat`, 'utf8'))?.start;
  } catch {
    return undefined;
  }
}

export function recordedProcessStart(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  bootId: () => string | undefined = readBootId,
): string | undefined {
  if (platform !== 'linux') return undefined;
  const boot = bootId();
  if (!boot) return BOOT_UNAVAILABLE_START;
  const ticks = readProcessStart(pid, platform);
  return ticks !== undefined ? `${boot}:${ticks}` : undefined;
}

export interface TaskOwner {
  ownerPid: number;
  ownerStart?: string;
  ownerPidNamespace?: string;
  ownerId?: string;
}

export function sameTaskOwner(a: TaskOwner, b: TaskOwner): boolean {
  return a.ownerPid === b.ownerPid && a.ownerId === b.ownerId &&
    a.ownerStart === b.ownerStart && a.ownerPidNamespace === b.ownerPidNamespace;
}

export function taskOwnerDiagnostic(owner: TaskOwner | undefined) {
  if (!owner) return null;
  const { ownerPid, ownerId, ownerStart, ownerPidNamespace } = owner;
  return {
    ownerPid,
    ownerId,
    ownerStart: ownerStart && ownerStart.length <= 57 && (LINUX_START_RE.test(ownerStart) || ownerStart === BOOT_UNAVAILABLE_START) ? ownerStart : undefined,
    ownerPidNamespace: ownerPidNamespace && /^pid:\[\d{1,20}\]$/.test(ownerPidNamespace) ? ownerPidNamespace : undefined,
  };
}

function linuxPidNamespace(): string | undefined {
  try {
    // /proc can be mounted for an ancestor namespace; its numeric PIDs then
    // cannot be compared with PID values recorded by this bridge.
    if (readlinkSync('/proc/self') !== String(process.pid)) return undefined;
    const status = readFileSync('/proc/self/status', 'utf8');
    if (!new RegExp(`^NSpid:[\\t ]+${process.pid}[\\t ]*$`, 'm').test(status)) return undefined;
    const namespace = readlinkSync('/proc/self/ns/pid');
    return /^pid:\[\d+\]$/.test(namespace) ? namespace : undefined;
  } catch {
    return undefined;
  }
}

export function currentTaskOwner(ownerId: string): TaskOwner {
  return {
    ownerPid: process.pid,
    ownerStart: process.platform === 'linux' ? recordedProcessStart(process.pid) ?? BOOT_UNAVAILABLE_START : undefined,
    ownerPidNamespace: process.platform === 'linux' ? linuxPidNamespace() : undefined,
    ownerId,
  };
}

export function taskOwnerExitProven(owner: TaskOwner, platform: NodeJS.Platform = process.platform): boolean {
  const { ownerPid: pid, ownerStart: start, ownerPidNamespace } = owner;
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  if (platform === 'linux') {
    const identity = start === undefined ? undefined : LINUX_START_RE.exec(start);
    if (start !== undefined && !identity) return false;
    if (identity) {
      const currentBoot = readBootId();
      if (!currentBoot) return false;
      if (identity[1] !== currentBoot) return true;
    }
    const namespace = linuxPidNamespace();
    // Linux reserves this inode for the initial PID namespace. Legacy state
    // has no namespace witness and cannot be recovered from a nested view.
    if (!namespace || namespace !== (ownerPidNamespace ?? 'pid:[4026531836]')) return false;
    if (!ownerPidNamespace && (identity || owner.ownerId)) return false;
    try {
      const proc = parseLinuxProcStat(readFileSync(`/proc/${pid}/stat`, 'utf8'));
      return !!identity && !!proc && /^\d+$/.test(proc.start) && identity[2] !== proc.start;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ESRCH') return false;
      try {
        const mount = readFileSync('/proc/self/mountinfo', 'utf8').split('\n')
          .filter(line => line.split(' ')[4] === '/proc');
        return mount.length === 1 && mount[0]!.includes(' - proc ') &&
          !/(?:[, ])hidepid=(?!0(?:[, ]|$)|off(?:[, ]|$))/.test(mount[0]!);
      } catch {
        return false;
      }
    }
  }
  if (start !== undefined || ownerPidNamespace !== undefined || pid === process.pid) return false;
  if (platform === 'win32') {
    if (pid > 0x7fffffff) return false;
    // On Windows libuv's signal-zero path queries the process handle without
    // sending a signal. Access denied is distinct from an absent/exited PID.
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ESRCH';
    }
  }
  if (platform !== 'darwin') return false;
  const probe = spawnSync('/bin/ps', ['-A', '-o', 'pid='], { encoding: 'utf8', timeout: 3000, maxBuffer: 1048576 });
  if (probe.error || probe.status !== 0 || probe.stderr?.trim()) return false;
  const pids = probe.stdout.trim().split(/\s+/);
  return pids.every(value => /^\d+$/.test(value)) && pids.includes(String(process.pid)) && !pids.includes(String(pid));
}

export function launchHasIdentity(launch: RecordedLaunch, _platform: NodeJS.Platform = process.platform): boolean {
  return typeof launch.start === 'string' && launch.start.length > 0;
}

export function launchIdentityMatches(
  current: ProcessIdentity,
  launch: RecordedLaunch,
  _platform: NodeJS.Platform = process.platform,
): boolean {
  return typeof launch.start === 'string' && launch.start.length > 0 && current.start === launch.start;
}

export function verifyProcessIdentity(identity: ProcessIdentity): boolean {
  if (process.platform !== 'linux') return true;
  if (!Number.isInteger(identity.pid) || identity.pid <= 1) return false;
  try {
    const stat = readFileSync(`/proc/${identity.pid}/stat`, 'utf8');
    const parsed = parseLinuxProcStat(stat);
    return parsed !== undefined && parsed.start === identity.start;
  } catch {
    return false;
  }
}

export function startOrder(identity: ProcessIdentity, platform: NodeJS.Platform = process.platform): number {
  const trimmed = identity.start.trim();
  if (!trimmed) return Number.NaN;
  if (platform === 'linux' || platform === 'win32') {
    const value = Number(trimmed);
    return Number.isFinite(value) ? value : Number.NaN;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

export async function listProcessIdentities(options?: { signal?: AbortSignal }): Promise<ProcessIdentity[]> {
  if (process.platform === 'win32') {
    const processes = await listWindowsProcesses(options);
    return processes.map(p => ({ pid: p.pid, parentPid: p.parentPid, start: String(p.createdAt) }));
  }

  if (process.platform === 'linux') {
    if (options?.signal?.aborted) {
      throw abortListingError(options.signal);
    }
    const entries = await readdir('/proc');
    const identities: ProcessIdentity[] = [];
    for (const entry of entries) {
      if (options?.signal?.aborted) {
        throw abortListingError(options.signal);
      }
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      let stat: string;
      try {
        stat = await readFile(`/proc/${entry}/stat`, 'utf8');
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'ENOENT' || code === 'ESRCH') continue;
        throw err;
      }
      const parsed = parseLinuxProcStat(stat);
      if (!parsed) continue;
      identities.push({ pid, parentPid: parsed.parentPid, start: parsed.start });
    }
    return identities;
  }

  const output = await runBoundedCommand('ps', ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'lstart='], options?.signal);
  const identities: ProcessIdentity[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const parentPid = Number(match[2]);
    const start = match[3]!.trim();
    if (!Number.isInteger(pid) || pid < 0 || !Number.isInteger(parentPid) || parentPid < 0 || !start) {
      continue;
    }
    identities.push({ pid, parentPid, start });
  }
  return identities;
}

function collectDescendantEdges(
  list: readonly ProcessIdentity[],
  initialParents: readonly ProcessIdentity[],
  visitedPids: Set<number>,
  platform: NodeJS.Platform = process.platform,
): ProcessIdentity[] {
  const descendants: ProcessIdentity[] = [];
  const queue: ProcessIdentity[] = [...initialParents];
  let head = 0;
  while (head < queue.length) {
    const parent = queue[head++];
    if (!parent) break;
    const parentOrder = startOrder(parent, platform);
    if (!Number.isFinite(parentOrder)) continue;
    for (const proc of list) {
      if (proc.parentPid === parent.pid && !visitedPids.has(proc.pid)) {
        const childOrder = startOrder(proc, platform);
        if (!Number.isFinite(childOrder) || childOrder < parentOrder) continue;
        visitedPids.add(proc.pid);
        descendants.push(proc);
        queue.push(proc);
      }
    }
  }
  return descendants;
}

export function expandMatchedTargets(
  list: readonly ProcessIdentity[],
  seeds: ReadonlyArray<{ pid: number; start?: string }>,
  platform: NodeJS.Platform = process.platform,
): ProcessIdentity[] {
  const matchedRoots: ProcessIdentity[] = [];
  const visitedPids = new Set<number>();

  for (const seed of seeds) {
    if (seed.start === undefined) continue;
    const matched = list.find(proc => proc.pid === seed.pid && proc.start === seed.start);
    if (matched && !visitedPids.has(matched.pid)) {
      visitedPids.add(matched.pid);
      matchedRoots.push(matched);
    }
  }

  return [...matchedRoots, ...collectDescendantEdges(list, matchedRoots, visitedPids, platform)];
}

export function descendantIdentities(list: readonly ProcessIdentity[], rootPid: number): ProcessIdentity[] {
  const root = list.find(proc => proc.pid === rootPid);
  if (!root || !Number.isFinite(startOrder(root))) return [];
  const visited = new Set<number>([rootPid]);
  return collectDescendantEdges(list, [root], visited);
}

function toObservedProcess(identity: ProcessIdentity): ObservedProcess {
  const numeric = Number(identity.start);
  const parsed = Number.isFinite(numeric) ? numeric : Date.parse(identity.start);
  return {
    pid: identity.pid,
    parentPid: identity.parentPid,
    createdAt: Number.isFinite(parsed) ? parsed : 0,
  };
}

export function ownedProcesses(
  processes: readonly ObservedProcess[],
  rootPid: number,
  spawnedAt: number
): ObservedProcess[] {
  const root = processes.find(p => p.pid === rootPid && p.createdAt >= spawnedAt - 2000);
  const result: ObservedProcess[] = [];
  const visited = new Set<number>();
  const queue: Array<{ pid: number; createdAt: number }> = [];

  if (root) {
    result.push(root);
    visited.add(root.pid);
    queue.push({ pid: root.pid, createdAt: root.createdAt });
  } else {
    visited.add(rootPid);
    queue.push({ pid: rootPid, createdAt: spawnedAt - 2000 });
  }

  let head = 0;
  while (head < queue.length) {
    const current = queue[head++];
    if (!current) break;
    for (const p of processes) {
      if (p.parentPid === current.pid && p.createdAt >= current.createdAt && !visited.has(p.pid)) {
        visited.add(p.pid);
        result.push(p);
        queue.push({ pid: p.pid, createdAt: p.createdAt });
      }
    }
  }

  return result;
}

// Kept referenced: callers await verification during shutdown, when nothing else holds the event loop open.
function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));
}

type Taskkill = (pid: number, signal?: AbortSignal) => Promise<void>;

function taskkillWithinBudget(kill: Taskkill) {
  const deadline = Date.now() + PROCESS_LISTING_TIMEOUT_MS;
  // Only an in-flight timeout requires another listing after grace expires.
  return async (pid: number): Promise<boolean | undefined> => {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return undefined;
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<false>(resolve => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(false);
        }, remainingMs);
      });
      return await Promise.race([timeout, kill(pid, controller.signal).then(() => !controller.signal.aborted)]);
    } finally {
      clearTimeout(timer);
    }
  };
}

function killProcess(pid: number, signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    try {
      const systemRoot = process.env.SystemRoot || 'C:\\Windows';
      const taskkill = path.join(systemRoot, 'System32', 'taskkill.exe');
      const child = spawn(taskkill, ['/PID', String(pid), '/F'], {
        windowsHide: true,
        shell: false,
        stdio: 'ignore',
      });
      const finish = () => {
        signal?.removeEventListener('abort', abort);
        resolve();
      };
      const abort = () => {
        try { child.kill(); } catch { /* already exited or inaccessible */ }
        child.unref();
        finish();
      };
      child.once('error', finish);
      child.once('close', finish);
      signal?.addEventListener('abort', abort, { once: true });
    } catch {
      resolve();
    }
  });
}

function isProcessAlive(target: number): boolean {
  try {
    process.kill(target, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException | undefined)?.code === 'EPERM';
  }
}

export async function reconcileOwnedProcesses(
  root: { pid?: number; spawnedAt: number; processGroup: boolean },
  options?: { graceMs?: number; platform?: NodeJS.Platform; list?: () => Promise<ObservedProcess[]>; kill?: Taskkill }
): Promise<ProcessCleanup> {
  const graceMs = options?.graceMs ?? 3000;

  if ((options?.platform ?? process.platform) === 'win32') {
    if (typeof root.pid !== 'number' || root.pid <= 0) {
      return { verified: false, method: 'windows-snapshot', remaining: [], reason: { code: 'pid-unavailable' } };
    }

    const list = options?.list ?? listWindowsProcesses;
    let targets: ObservedProcess[];
    try {
      const snapshot = await list();
      targets = ownedProcesses(snapshot, root.pid, root.spawnedAt);
    } catch (error) {
      return { verified: false, method: 'windows-snapshot', remaining: [], reason: listingFailureReason(error) };
    }

    if (targets.length === 0) {
      return { verified: true, method: 'windows-snapshot', remaining: [] };
    }

    const taskkill = taskkillWithinBudget(options?.kill ?? killProcess);
    for (const target of targets) {
      if (!await taskkill(target.pid)) break;
    }

    const deadline = Date.now() + graceMs;
    let remaining = targets;

    do {
      if (graceMs > 0) {
        const waitMs = Math.min(250, Math.max(1, deadline - Date.now()));
        await sleep(waitMs);
      }
      let currentList: ObservedProcess[];
      try {
        currentList = await list();
      } catch (error) {
        return { verified: false, method: 'windows-snapshot', remaining, reason: listingFailureReason(error) };
      }
      remaining = targets.filter(target =>
        currentList.some(p => p.pid === target.pid && Math.abs(p.createdAt - target.createdAt) <= 1)
      );
      if (remaining.length === 0) {
        return { verified: true, method: 'windows-snapshot', remaining: [] };
      }
    } while (Date.now() < deadline);

    return { verified: false, method: 'windows-snapshot', remaining, reason: { code: 'processes-remaining' } };
  }

  // POSIX
  if (typeof root.pid !== 'number' || root.pid <= 0) {
    return { verified: false, method: 'process-group', remaining: [], reason: { code: 'pid-unavailable' } };
  }

  const target = root.processGroup ? -root.pid : root.pid;

  if (!isProcessAlive(target)) {
    return { verified: true, method: 'process-group', remaining: [] };
  }

  try {
    process.kill(target, 'SIGKILL');
  } catch {
    // Process already terminated
  }

  const deadline = Date.now() + graceMs;
  do {
    if (graceMs > 0) {
      const waitMs = Math.min(100, Math.max(1, deadline - Date.now()));
      await sleep(waitMs);
    }
    if (!isProcessAlive(target)) {
      return { verified: true, method: 'process-group', remaining: [] };
    }
  } while (Date.now() < deadline);

  if (!isProcessAlive(target)) return { verified: true, method: 'process-group', remaining: [] };
  return { verified: false, method: 'process-group', remaining: [], reason: { code: 'process-group-alive' } };
}

export async function reconcileTrackedProcesses(
  root: { pid: number; start?: string; processGroup?: boolean },
  tracked: readonly ProcessIdentity[],
  options?: {
    graceMs?: number;
    platform?: NodeJS.Platform;
    list?: () => Promise<ProcessIdentity[]>;
    kill?: (pid: number, signal: NodeJS.Signals) => void;
    killWindows?: Taskkill;
    verifyIdentity?: (identity: ProcessIdentity) => boolean;
  }
): Promise<ProcessCleanup> {
  const graceMs = options?.graceMs ?? 3000;
  const platform = options?.platform ?? process.platform;
  const list = options?.list ?? listProcessIdentities;
  const kill: (pid: number, signal: NodeJS.Signals) => void =
    options?.kill ?? ((pid, signal) => process.kill(pid, signal));
  const verifyIdentity = options?.verifyIdentity ?? verifyProcessIdentity;

  if (typeof root.pid !== 'number' || root.pid <= 0) {
    return { verified: false, method: 'process-tree', remaining: [] };
  }

  const knownTargets = new Map<string, { pid: number; start: string }>();
  if (root.start !== undefined) {
    knownTargets.set(`${root.pid}\0${root.start}`, { pid: root.pid, start: root.start });
  }
  for (const item of tracked) {
    knownTargets.set(`${item.pid}\0${item.start}`, { pid: item.pid, start: item.start });
  }

  let initial: ProcessIdentity[];
  try {
    initial = await list();
  } catch {
    return { verified: false, method: 'process-tree', remaining: [] };
  }

  let remaining = expandMatchedTargets(initial, [...knownTargets.values()], platform);
  for (const target of remaining) {
    knownTargets.set(`${target.pid}\0${target.start}`, { pid: target.pid, start: target.start });
  }
  if (remaining.length === 0) {
    return { verified: true, method: 'process-tree', remaining: [] };
  }

  const killedKeys = new Set<string>();
  const taskkill = platform === 'win32' && !options?.kill
    ? taskkillWithinBudget(options?.killWindows ?? killProcess)
    : undefined;
  const killTargets = async (currentTargets: readonly ProcessIdentity[]) => {
    for (const target of currentTargets) {
      const key = `${target.pid}\0${target.start}`;
      if (killedKeys.has(key) || !verifyIdentity(target)) continue;
      killedKeys.add(key);
      if (target.pid <= 1) continue;
      if (taskkill) {
        const killed = await taskkill(target.pid);
        if (!killed) return killed === false;
      } else {
        try {
          kill(target.pid, 'SIGKILL');
        } catch {
          // Ignore ESRCH or already terminated process.
        }
      }
    }
    return false;
  };
  await killTargets(remaining);

  const deadline = Date.now() + graceMs;
  let listAfterTimeout = false;
  do {
    if (graceMs > 0 && !listAfterTimeout) {
      const waitMs = Math.min(100, Math.max(1, deadline - Date.now()));
      await sleep(waitMs);
    }
    let currentList: ProcessIdentity[];
    try {
      currentList = await list();
    } catch {
      return { verified: false, method: 'process-tree', remaining: remaining.map(toObservedProcess) };
    }
    remaining = expandMatchedTargets(currentList, [...knownTargets.values()], platform);
    for (const target of remaining) {
      knownTargets.set(`${target.pid}\0${target.start}`, { pid: target.pid, start: target.start });
    }
    if (remaining.length === 0) {
      return { verified: true, method: 'process-tree', remaining: [] };
    }
    listAfterTimeout = await killTargets(remaining);
  } while (listAfterTimeout || Date.now() < deadline);

  return { verified: false, method: 'process-tree', remaining: remaining.map(toObservedProcess) };
}

function parseNumericStart(start: string): number | undefined {
  const trimmed = start.trim();
  if (!trimmed) return undefined;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : undefined;
}

function windowsLeftovers(
  list: readonly ProcessIdentity[],
  rootPid: number,
  minCreatedAt: number,
  maxCreatedAt?: number,
): ProcessIdentity[] {
  const seeds = list.filter(proc => {
    if (proc.parentPid !== rootPid) return false;
    const createdAt = parseNumericStart(proc.start);
    if (createdAt === undefined || createdAt < minCreatedAt) return false;
    return maxCreatedAt === undefined || createdAt < maxCreatedAt;
  });
  return expandMatchedTargets(list, seeds, 'win32');
}

/**
 * Reconciles a recorded launch using process identity (PID plus start time) so reused PIDs are never signalled.
 */
export async function reconcileLaunchIdentity(
  launch: RecordedLaunch,
  options?: {
    graceMs?: number;
    platform?: NodeJS.Platform;
    list?: () => Promise<ProcessIdentity[]>;
    signal?: (target: number, signal: NodeJS.Signals | 0) => void;
    killWindows?: Taskkill;
    currentStart?: (pid: number) => string | undefined;
    bootId?: () => string | undefined;
  },
): Promise<ProcessCleanup> {
  const pid = launch.pid;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 1) {
    return { verified: false, method: 'process-identity', remaining: [], reason: { code: 'pid-unavailable' } };
  }

  const graceMs = options?.graceMs ?? 3000;
  const platform = options?.platform ?? process.platform;
  const list = options?.list ?? listProcessIdentities;
  const signal = options?.signal ?? ((target: number, sig: NodeJS.Signals | 0) => {
    process.kill(target, sig);
  });
  const currentStart = options?.currentStart ?? ((targetPid: number) => readProcessStart(targetPid, platform));
  const bootId = options?.bootId ?? readBootId;

  if (platform !== 'linux' && !Number.isFinite(launch.spawnedAt)) {
    return { verified: false, method: 'process-identity', remaining: [], reason: { code: 'spawned-at-invalid' } };
  }

  let matchLaunch = launch;
  if (platform === 'linux' && launch.start !== undefined) {
    // Bare ticks repeat after reboot and BOOT_UNAVAILABLE_START marks an unreadable boot at recording time, so neither can be trusted across restarts;
    // conversely, a different boot ID proves every process from that launch already ended.
    const parsed = LINUX_START_RE.exec(launch.start);
    if (!parsed) {
      return { verified: false, method: 'process-identity', remaining: [], reason: { code: 'start-unparseable' } };
    }
    const currentBoot = bootId();
    if (!currentBoot) {
      return { verified: false, method: 'process-identity', remaining: [], reason: { code: 'boot-id-unavailable' } };
    }
    if (parsed[1] !== currentBoot) {
      return { verified: true, method: 'process-identity', remaining: [] };
    }
    matchLaunch = { ...launch, start: parsed[2] };
  }

  let initial: ProcessIdentity[];
  try {
    initial = await list();
  } catch (error) {
    return { verified: false, method: 'process-identity', remaining: [], reason: listingFailureReason(error) };
  }

  const isPosixGroupAlive = (): boolean => {
    try {
      signal(-pid, 0);
      return true;
    } catch (err: unknown) {
      return (err as NodeJS.ErrnoException | undefined)?.code === 'EPERM';
    }
  };

  const root = initial.find(proc => proc.pid === pid);

  if (root) {
    if (launchIdentityMatches(root, matchLaunch, platform)) {
      const identityKey = (identity: ProcessIdentity): string => `${identity.pid}\0${identity.start}`;
      const taskkill = platform === 'win32' ? taskkillWithinBudget(options?.killWindows ?? killProcess) : undefined;
      const signalTargets = async (listToSignal: readonly ProcessIdentity[]): Promise<boolean> => {
        for (const target of listToSignal) {
          if (target.pid <= 1 || currentStart(target.pid) !== target.start) continue;
          if (taskkill) {
            const killed = await taskkill(target.pid);
            if (!killed) return killed === false;
          } else {
            try {
              signal(target.pid, 'SIGKILL');
            } catch {
              // Ignore ESRCH or already terminated process.
            }
          }
        }
        return false;
      };

      const targets = expandMatchedTargets(initial, [{ pid, start: root.start }], platform);
      if (platform !== 'win32' && matchLaunch.processGroup && currentStart(pid) === matchLaunch.start) {
        try {
          signal(-pid, 'SIGKILL');
        } catch {
          // Ignore ESRCH or permission errors.
        }
      }
      await signalTargets(targets);

      const known = new Map<string, ProcessIdentity>();
      const confirmedKeys = new Set<string>();
      for (const target of targets) {
        const key = identityKey(target);
        known.set(key, target);
        confirmedKeys.add(key);
      }

      let remaining = targets;
      const deadline = Date.now() + graceMs;
      let listAfterTimeout = false;
      do {
        if (graceMs > 0 && !listAfterTimeout) {
          const waitMs = Math.min(100, Math.max(1, deadline - Date.now()));
          await sleep(waitMs);
        }
        let currentList: ProcessIdentity[];
        try {
          currentList = await list();
        } catch (error) {
          return { verified: false, method: 'process-identity', remaining: remaining.map(toObservedProcess), reason: listingFailureReason(error) };
        }

        const currentByKey = new Map<string, ProcessIdentity>();
        for (const proc of currentList) {
          currentByKey.set(identityKey(proc), proc);
        }

        const alive: ProcessIdentity[] = [];
        const aliveKeys = new Set<string>();
        for (const key of known.keys()) {
          const current = currentByKey.get(key);
          if (current) {
            alive.push(current);
            aliveKeys.add(key);
          }
        }

        const queue: Array<{ parent: ProcessIdentity; signalable: boolean }> = [];
        for (const proc of alive) {
          queue.push({ parent: proc, signalable: confirmedKeys.has(identityKey(proc)) });
        }
        if (platform === 'win32') {
          for (const [key, identity] of known) {
            if (!aliveKeys.has(key)) {
              queue.push({ parent: identity, signalable: false });
            }
          }
        }

        const newlyAttributed: ProcessIdentity[] = [];
        const toSignal: ProcessIdentity[] = [];
        let head = 0;
        while (head < queue.length) {
          const entry = queue[head++];
          if (!entry) break;
          const parentOrder = startOrder(entry.parent, platform);
          if (!Number.isFinite(parentOrder)) continue;
          for (const proc of currentList) {
            if (proc.parentPid !== entry.parent.pid) continue;
            const key = identityKey(proc);
            if (known.has(key)) continue;
            const childOrder = startOrder(proc, platform);
            if (!Number.isFinite(childOrder) || childOrder < parentOrder) continue;
            known.set(key, proc);
            if (entry.signalable) {
              confirmedKeys.add(key);
              toSignal.push(proc);
            }
            newlyAttributed.push(proc);
            queue.push({ parent: proc, signalable: entry.signalable });
          }
        }

        listAfterTimeout = await signalTargets(toSignal);
        remaining = [...alive, ...newlyAttributed];
        if (remaining.length === 0 && (platform === 'win32' || !launch.processGroup || !isPosixGroupAlive())) {
          return { verified: true, method: 'process-identity', remaining: [] };
        }
      } while (listAfterTimeout || Date.now() < deadline);

      return {
        verified: false,
        method: 'process-identity',
        remaining: remaining.map(toObservedProcess),
        reason: { code: remaining.length === 0 ? 'process-group-alive' : 'pid-alive' },
      };
    }

    if (!launchHasIdentity(matchLaunch, platform)) {
      return { verified: false, method: 'process-identity', remaining: [], reason: { code: 'start-missing' } };
    }

    // Identity mismatch means the PID was reused; never signal the new process.
    if (platform !== 'win32') {
      return {
        verified: launch.processGroup,
        method: 'process-identity',
        remaining: [],
        ...(!launch.processGroup ? { reason: { code: 'pid-alive' as const } } : {}),
      };
    }

    const rootCreatedAt = parseNumericStart(root.start);
    if (rootCreatedAt === undefined) {
      return { verified: false, method: 'process-identity', remaining: [], reason: { code: 'start-unparseable' } };
    }
    const leftovers = windowsLeftovers(initial, pid, launch.spawnedAt - 2000, rootCreatedAt);
    return {
      verified: leftovers.length === 0,
      method: 'process-identity',
      remaining: leftovers.map(toObservedProcess),
      ...(leftovers.length ? { reason: { code: 'windows-leftovers' as const } } : {}),
    };
  }

  // Root is absent from the process list.
  if (platform === 'win32') {
    const leftovers = windowsLeftovers(initial, pid, launch.spawnedAt - 2000);
    return {
      verified: leftovers.length === 0,
      method: 'process-identity',
      remaining: leftovers.map(toObservedProcess),
      ...(leftovers.length ? { reason: { code: 'windows-leftovers' as const } } : {}),
    };
  }

  // A later process may have reused the PID, created its own group, and exited; unattributed group members stay unconfirmed.
  if (!launch.processGroup || !isPosixGroupAlive()) {
    return { verified: true, method: 'process-identity', remaining: [] };
  }

  return { verified: false, method: 'process-identity', remaining: [], reason: { code: 'process-group-alive' } };
}
