import { randomUUID } from 'node:crypto';
import { constants, lstatSync, mkdirSync, openSync, closeSync, fstatSync, readSync, readdirSync, renameSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import path, { win32 } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { replaceStateFile, StateStore } from './state-store.js';
import { BridgeError } from './types.js';
import { requireAsciiCopyPath, substLetters, windowsSubst, type WindowsAliasOwner, type WindowsSubst } from './windows-subst.js';

const directoryName = 'windows-copy-aliases';
const maxRecordBytes = 16384;
const time = z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
const nonce = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
const incident = z.object({
  kind: z.enum(['divergent', 'inconclusive']),
  reason: z.enum(['creation-unverified', 'confirmation-unverified', 'target-changed', 'query-failed',
    'removal-not-verified', 'previous-removal-not-verified']),
  at: time,
}).strict();
const recordSchema = z.object({
  version: z.union([z.literal(3), z.literal(4)]), id: nonce, letter: z.string().regex(/^[D-Z]:$/), copy: z.string().max(259),
  boot: z.string().regex(/^[1-9]\d{0,19}:[1-9]\d{0,19}$/),
  identity: z.string().regex(/^\d{1,20}:[1-9]\d{0,19}$/),
  owner: z.object({
    pid: z.number().int().min(1).max(0x7fffffff),
    start: z.string().regex(/^[1-9]\d{0,19}$/),
    session: z.string().regex(/^(?:0|[1-9a-f][0-9a-f]{0,7}):0x(?:0|[1-9a-f][0-9a-f]{0,7})$/),
  }).strict(),
  phase: z.enum(['intent', 'not-created', 'confirmed', 'removal-started', 'closed', 'divergent', 'inconclusive']),
  removalStarted: time.optional(),
  incidents: z.array(incident).max(2),
}).strict();
type AliasRecord = z.infer<typeof recordSchema>;
type Incident = z.infer<typeof incident>;
const pendingCleanups = new Map<string, AliasRecord>();

export interface WindowsCopyAliasReceipt {
  id: string;
  letter: string;
  phase: AliasRecord['phase'];
  // "absent" concerns the recorded namespace and does not attribute a removal.
  cleanup: 'not-requested' | 'pending' | 'absent' | 'divergent' | 'inconclusive';
  cleanupError?: string;
  recovery?: 'unobservable';
  incidents: Incident[];
}

export class WindowsCopyAliasError extends BridgeError {
  constructor(code: string, message: string, readonly receipt: WindowsCopyAliasReceipt, readonly originalError?: unknown) {
    super(code, message);
  }
}

function receipt(record: AliasRecord, recovery?: 'pending' | 'unobservable'): WindowsCopyAliasReceipt {
  const { id, letter, phase, incidents } = record;
  const cleanup = phase === 'closed' ? 'absent' : phase === 'divergent' || phase === 'inconclusive' ? phase
    : phase === 'removal-started' ? 'inconclusive' : recovery === 'pending' ? 'pending' : 'not-requested';
  return { id, letter, phase, cleanup, incidents, ...(recovery === 'unobservable' ? { recovery } : {}) };
}

function openRecord(record: AliasRecord): boolean {
  return record.phase !== 'closed' && record.phase !== 'not-created';
}

function validCopyPath(value: string, root: string): boolean {
  return value.length <= 259 && /^[A-Z]:\\/i.test(value) && win32.normalize(value) === value &&
    value.slice(3).split('\\').every(part => part && !/[<>:"/|?*\x00-\x1f]|[. ]$/.test(part)) &&
    win32.dirname(value) === root && /^black-gravity-copy-[a-zA-Z0-9-]+$/.test(win32.basename(value));
}

function safeDirectory(directory: string): boolean {
  try {
    const stat = lstatSync(directory);
    if (stat.isDirectory() && !stat.isSymbolicLink()) return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  throw new BridgeError('WINDOWS_COPY_ALIAS_STATE_INVALID', 'The copy alias state is not a directory');
}

function isBusy(error: unknown): boolean {
  return error instanceof BridgeError && error.code === 'STATE_BUSY';
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

function invalidRecord() {
  return new BridgeError('WINDOWS_COPY_ALIAS_STATE_INVALID', 'An invalid copy alias journal entry prevents recovery');
}

function readRecord(file: string, name: string): AliasRecord {
  const before = lstatSync(file, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > BigInt(maxRecordBytes)) throw invalidRecord();
  const handle = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = fstatSync(handle, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n || info.dev !== before.dev || info.ino !== before.ino || info.size !== before.size) throw invalidRecord();
    const buffer = Buffer.alloc(maxRecordBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(handle, buffer, length, buffer.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (BigInt(length) !== before.size) throw invalidRecord();
    const value = recordSchema.safeParse(JSON.parse(buffer.toString('utf8', 0, length)));
    if (!value.success || name !== `${value.data.id}.json`) throw invalidRecord();
    const { version, owner, phase, removalStarted, incidents, copy } = value.data;
    // Version 3 parsed a decimal high word as hex. Only zero is known to be unchanged.
    if ((version === 3 && !owner.session.startsWith('0:')) ||
        (phase === 'removal-started' && !removalStarted) ||
        (removalStarted && (phase === 'intent' || phase === 'not-created' || phase === 'confirmed')) ||
        ((phase === 'divergent' || phase === 'inconclusive') && incidents.at(-1)?.kind !== phase) ||
        !validCopyPath(copy, win32.dirname(copy)) || /[^\x20-\x7e]/.test(copy)) throw invalidRecord();
    return value.data;
  } catch (error) {
    if (error instanceof SyntaxError) throw invalidRecord();
    throw error;
  } finally {
    closeSync(handle);
  }
}

export class WindowsCopyAliases {
  constructor(private readonly state: string, private readonly subst: WindowsSubst) {}

  private async locked<T>(action: (directory: string) => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    // StateStore permits a redirected ancestor, but not a linked state root.
    new StateStore(this.state);
    const root = realpathSync(this.state);
    const store = new StateStore(root);
    const directory = path.join(root, directoryName);
    const deadline = performance.now() + 30000;
    for (;;) {
      signal?.throwIfAborted();
      let release: () => void;
      try { release = store.acquire(directoryName); }
      catch (error) {
        if (!isBusy(error) || performance.now() >= deadline) throw error;
        await delay(30, undefined, { signal });
        continue;
      }
      try {
        if (!safeDirectory(directory)) mkdirSync(directory, { mode: 0o700 });
        return await action(directory);
      } finally {
        release();
      }
    }
  }

  private records(directory: string): AliasRecord[] {
    const records = readdirSync(directory).filter(name => name.toLowerCase().endsWith('.json'))
      .map(name => readRecord(path.join(directory, name), name));
    const reserved = new Set<string>();
    for (const record of records) {
      if (!openRecord(record)) continue;
      const key = `${record.boot}:${record.owner.session}:${record.letter}`;
      if (reserved.has(key)) throw invalidRecord();
      reserved.add(key);
    }
    return records;
  }

  private save(directory: string, record: AliasRecord): void {
    const text = JSON.stringify(recordSchema.parse(record));
    if (Buffer.byteLength(text) > maxRecordBytes) throw invalidRecord();
    const temporary = path.join(directory, `${record.id}.${randomUUID()}.tmp`);
    try {
      writeFileSync(temporary, text, { flag: 'wx', mode: 0o600, flush: true });
      const file = path.join(directory, `${record.id}.json`);
      // A transient denial here requires a fresh namespace read, so skip the
      // usual rename backoff between the last check and the destructive command.
      if (record.phase === 'removal-started') renameSync(temporary, file);
      else replaceStateFile(temporary, file);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
  }

  private update(directory: string, record: AliasRecord, phase: AliasRecord['phase'], reason?: Incident['reason']): AliasRecord {
    const next = { ...record, phase };
    if (phase === 'removal-started') next.removalStarted = new Date().toISOString();
    if (reason && (phase === 'divergent' || phase === 'inconclusive')) {
      next.incidents = [...record.incidents, { kind: phase, reason, at: new Date().toISOString() }];
    }
    this.save(directory, next);
    return next;
  }

  private async observedTarget(letter: string): Promise<string | null | false | undefined> {
    // null is an unreadable mapping; false is an occupied root outside the listing.
    const target = (await this.subst.list()).get(letter);
    if (target !== undefined) return target;
    return await this.subst.driveExists(letter) ? false : undefined;
  }

  private async freeLetter(list: ReadonlyMap<string, string | null>, reserved: Set<string>): Promise<string | undefined> {
    for (const letter of substLetters) {
      if (reserved.has(letter) || list.has(letter)) continue;
      // An inaccessible root is not proof that a letter is free.
      if (!await this.subst.driveExists(letter).catch(() => true)) return letter;
    }
  }

  private async create(directory: string, copy: string, identity: string, owner: WindowsAliasOwner, boot: string, signal?: AbortSignal): Promise<AliasRecord> {
    const records = this.records(directory);
    if (records.some(record => record.copy.toLowerCase() === copy.toLowerCase())) {
      throw new BridgeError('WINDOWS_COPY_ALIAS_COPY_REUSED', 'A copy alias requires a fresh disposable copy for each execution');
    }
    const reserved = new Set(records.filter(record => record.boot === boot && record.owner.session === owner.session && openRecord(record)).map(record => record.letter));
    let last: AliasRecord | undefined;
    for (let attempt = 0; attempt < substLetters.length; attempt++) {
      signal?.throwIfAborted();
      const letter = await this.freeLetter(await this.subst.list(), reserved);
      if (!letter) break;
      const record: AliasRecord = { version: 4, id: randomUUID(), copy, letter, identity, owner, boot, phase: 'intent', incidents: [] };
      signal?.throwIfAborted();
      this.save(directory, record);
      let created: boolean;
      try { created = await this.subst.create(letter, copy); }
      catch {
        const uncertain = this.update(directory, record, 'inconclusive', 'creation-unverified');
        throw new WindowsCopyAliasError('WINDOWS_COPY_ALIAS_CREATION_UNVERIFIED', 'Creation by subst could not be verified', receipt(uncertain));
      }
      if (!created) {
        last = this.update(directory, record, 'not-created');
        reserved.add(letter);
        continue;
      }
      let matches: boolean;
      try { matches = await this.observedTarget(letter) === copy && await this.subst.identity(`${letter}\\`) === identity; }
      catch {
        const uncertain = this.update(directory, record, 'inconclusive', 'confirmation-unverified');
        throw new WindowsCopyAliasError('WINDOWS_COPY_ALIAS_CONFIRMATION_UNVERIFIED', 'The new alias could not be verified', receipt(uncertain));
      }
      if (!matches) {
        const divergent = this.update(directory, record, 'divergent', 'target-changed');
        throw new WindowsCopyAliasError('WINDOWS_COPY_ALIAS_DIVERGENT', 'The new alias does not resolve to the recorded copy', receipt(divergent));
      }
      return this.update(directory, record, 'confirmed');
    }
    if (last) throw new WindowsCopyAliasError('WINDOWS_COPY_ALIAS_NO_FREE_LETTER', 'No unused drive letter remains for the copy alias', receipt(last));
    throw new BridgeError('WINDOWS_COPY_ALIAS_NO_FREE_LETTER', 'No unused drive letter remains for the copy alias');
  }

  private async settle(directory: string, record: AliasRecord): Promise<AliasRecord> {
    const quarantined = record.phase === 'divergent' || record.phase === 'inconclusive';
    let target: string | null | false | undefined;
    try { target = await this.observedTarget(record.letter); }
    catch {
      return record.removalStarted && !quarantined
        ? this.update(directory, record, 'inconclusive', 'previous-removal-not-verified') : record;
    }
    if (target === undefined) return this.update(directory, record, 'closed');
    if (quarantined) return record;
    if (target !== record.copy) return this.update(directory, record, 'divergent', 'target-changed');
    if (record.removalStarted) return this.update(directory, record, 'inconclusive', 'previous-removal-not-verified');

    let removing: AliasRecord;
    for (let attempt = 0; ; attempt++) {
      // A dangling alias can be removed if both paths are absent. Otherwise the
      // directory identity must agree with the exact target from the listing.
      let matches = true;
      try { matches = await this.subst.identity(`${record.letter}\\`) === record.identity; }
      catch (error) {
        if (!isMissing(error) || !await this.copyMissing(record.copy)) return record;
      }
      if (!matches) return this.update(directory, record, 'divergent', 'target-changed');
      try { target = await this.observedTarget(record.letter); }
      catch { return record; }
      if (target === undefined) return this.update(directory, record, 'closed');
      if (target !== record.copy) return this.update(directory, record, 'divergent', 'target-changed');
      try {
        removing = this.update(directory, record, 'removal-started');
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (attempt === 2 || (code !== 'EPERM' && code !== 'EBUSY')) throw error;
        await delay(10 * (attempt + 1));
      }
    }
    // A failed command can still have removed the letter. The only positive
    // evidence is absence afterwards; no path retries /D once this is journaled.
    await this.subst.remove(record.letter).catch(() => {});
    try {
      target = await this.observedTarget(record.letter);
    } catch {
      return this.update(directory, removing, 'inconclusive', 'removal-not-verified');
    }
    if (target === undefined) return this.update(directory, removing, 'closed');
    return this.update(directory, removing, 'divergent', 'removal-not-verified');
  }

  private async copyMissing(copy: string): Promise<boolean> {
    try { await this.subst.canonicalCopy(copy); return false; }
    catch (error) { return isMissing(error); }
  }

  private async finish(directory: string, record: AliasRecord): Promise<AliasRecord> {
    const file = path.join(directory, `${record.id}.json`);
    const current = readRecord(file, path.basename(file));
    // A failed cleanup can have committed a transition before throwing. Match
    // the immutable reservation, then resume from the durable phase (never from
    // the older in-memory copy of the journal).
    const expected = recordSchema.parse({ ...record, phase: current.phase, removalStarted: current.removalStarted, incidents: current.incidents });
    if (current.phase === 'intent' || current.phase === 'not-created' ||
        JSON.stringify(current) !== JSON.stringify(expected)) throw invalidRecord();
    return current.phase === 'closed' ? current : this.settle(directory, current);
  }

  async withAlias<T>(copyDirectory: string, use: (aliasRoot: string) => T | Promise<T>, signal?: AbortSignal): Promise<{ value: T; receipt: WindowsCopyAliasReceipt }> {
    signal?.throwIfAborted();
    requireAsciiCopyPath(copyDirectory);
    const root = await this.subst.temporaryRoot();
    if (!validCopyPath(copyDirectory, root) || await this.subst.canonicalCopy(copyDirectory) !== copyDirectory) {
      throw new BridgeError('WINDOWS_COPY_ALIAS_UNSAFE_COPY', 'Only a canonical disposable bridge copy can receive a drive alias');
    }
    const identity = await this.subst.identity(copyDirectory);
    const owner = await this.subst.owner();
    const boot = await this.subst.boot();
    if (!boot) throw new BridgeError('WINDOWS_COPY_ALIAS_BOOT_UNVERIFIED', 'The Windows boot could not be identified');
    const { record, pendingKey } = await this.locked(async directory => {
      const record = await this.create(directory, copyDirectory, identity, owner, boot, signal);
      return { record, pendingKey: path.join(directory, `${record.id}.json`) };
    }, signal);
    let completion: WindowsCopyAliasReceipt;
    let value: T;
    let failure: { error: unknown } | undefined;
    try {
      signal?.throwIfAborted();
      value = await use(`${record.letter}\\`);
    } catch (error) {
      failure = { error };
      throw error;
    } finally {
      try {
        const final = await this.locked(directory => this.finish(directory, record));
        completion = receipt(final, final.phase === 'confirmed' ? 'pending' : undefined);
      } catch (error) {
        completion = { ...receipt(record, 'pending'),
          cleanupError: error instanceof BridgeError ? error.code : 'WINDOWS_COPY_ALIAS_CLEANUP_UNVERIFIED' };
      }
      if (completion.cleanup === 'pending') pendingCleanups.set(pendingKey, record);
      if (failure && completion.phase !== 'closed') {
        throw new WindowsCopyAliasError('WINDOWS_COPY_ALIAS_CLEANUP_UNVERIFIED', 'The execution failed and alias cleanup could not be verified',
          completion, failure.error);
      }
    }
    return { value, receipt: completion };
  }

  async recover(): Promise<WindowsCopyAliasReceipt[]> {
    if (!safeDirectory(path.join(this.state, directoryName))) return [];
    const records = await this.locked(async directory => this.records(directory));
    const active = records.some(openRecord);
    const boot = active ? await this.subst.boot() : undefined;
    if (active && !boot) throw new BridgeError('WINDOWS_COPY_ALIAS_BOOT_UNVERIFIED', 'The Windows boot could not be identified');
    const owner = boot && records.some(record => openRecord(record) && record.boot === boot)
      ? await this.subst.owner() : undefined;
    const previous = new Map<string, boolean | 'failed'>();
    let previousBootFailure: { error: unknown; recordId: string } | undefined;
    const exited = new Map<string, boolean>();
    const decisions = new Map<string, 'prune' | 'close' | 'unobservable' | 'owned' | 'settle'>();
    const directory = path.join(realpathSync(this.state), directoryName);
    for (const record of records) {
      if (!openRecord(record)) {
        pendingCleanups.delete(path.join(directory, `${record.id}.json`));
        if (!record.incidents.length && await this.copyMissing(record.copy)) decisions.set(record.id, 'prune');
      } else if (boot && record.boot !== boot) {
        if (!previous.has(record.boot)) {
          try { previous.set(record.boot, await this.subst.previousBoot(record.boot, boot)); }
          catch (error) {
            previous.set(record.boot, 'failed');
            previousBootFailure ??= { error, recordId: record.id };
          }
        }
        const proven = previous.get(record.boot);
        if (proven !== 'failed') decisions.set(record.id, proven ? 'close' : 'unobservable');
      } else if (owner?.session !== record.owner.session) {
        decisions.set(record.id, 'unobservable');
      } else if (owner.pid === record.owner.pid && owner.start === record.owner.start &&
          pendingCleanups.has(path.join(directory, `${record.id}.json`))) {
        decisions.set(record.id, 'owned');
      } else {
        const processKey = `${record.owner.pid}:${record.owner.start}`;
        if (!exited.has(processKey)) exited.set(processKey, await this.subst.ownerExitProven(record.owner));
        if (exited.get(processKey)) decisions.set(record.id, 'settle');
      }
    }
    const recovered = decisions.size ? await this.locked(async directory => {
      const observed = new Map(records.map(record => [record.id, JSON.stringify(record)]));
      const receipts: WindowsCopyAliasReceipt[] = [];
      for (const record of this.records(directory)) {
        const file = path.join(directory, `${record.id}.json`);
        const decision = observed.get(record.id) === JSON.stringify(record) ? decisions.get(record.id) : undefined;
        if (decision === 'prune') {
          rmSync(file);
          continue;
        }
        if (decision === 'unobservable') {
          receipts.push(receipt(record, 'unobservable'));
          continue;
        }
        let next = record;
        if (decision === 'close') next = this.update(directory, record, 'closed');
        if (decision === 'settle') next = await this.settle(directory, record);
        if (decision === 'owned') {
          const pending = pendingCleanups.get(file);
          if (pending) next = await this.finish(directory, pending);
          if (next.phase !== 'confirmed') pendingCleanups.delete(file);
        }
        const waiting = (decision === 'settle' && next === record) || pendingCleanups.has(file);
        receipts.push(receipt(next, waiting ? 'pending' : undefined));
      }
      return receipts;
    }) : records.map(record => receipt(record));
    if (previousBootFailure) {
      const { error, recordId } = previousBootFailure;
      if (!(error instanceof BridgeError)) throw error;
      const reason = 'reason' in error && error.reason && typeof error.reason === 'object' ? error.reason : {};
      throw Object.assign(new BridgeError(error.code, `${error.message} (alias record ${recordId})`),
        { cause: error, reason: { ...reason, recordId } });
    }
    return recovered;
  }
}

export async function withWindowsCopyAlias<T>(stateDirectory: string, copyDirectory: string,
  use: (aliasRoot: string) => T | Promise<T>, signal?: AbortSignal,
): Promise<{ value: T; receipt: WindowsCopyAliasReceipt }> {
  if (process.platform !== 'win32') throw new BridgeError('WINDOWS_COPY_ALIAS_UNAVAILABLE', 'Copy drive aliases require Windows');
  return new WindowsCopyAliases(stateDirectory, windowsSubst()).withAlias(copyDirectory, use, signal);
}

export function recoverWindowsCopyAliases(stateDirectory: string): Promise<WindowsCopyAliasReceipt[]> {
  if (process.platform !== 'win32') return Promise.resolve([]);
  return new WindowsCopyAliases(stateDirectory, windowsSubst()).recover();
}
