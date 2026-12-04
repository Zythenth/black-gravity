import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { win32 } from 'node:path';
import timers from 'node:timers/promises';

const systemRootAnchor = String.raw`\\?\GLOBALROOT\SystemRoot`;
const channel = 'Microsoft-Windows-CodeIntegrity/Operational';
const query = "*[System[Provider[@Name='Microsoft-Windows-CodeIntegrity'] and EventID=3077 and TimeCreated[timediff(@SystemTime) <= 5000]]]";
const recordLimit = 16;
const outputLimit = 256 * 1024;
const controllerImageLimit = 4 * 1024 * 1024;
const eventCreationGraceMs = 250;
const observationMs = 3000;
const retryIntervalMs = 250;
const queryTimeoutMs = 1000;
const sacPolicy = '{0283ac0f-fff1-49ae-ada1-8a933130cad6}'; // VerifiedAndReputableDesktop

export interface WindowsAuxiliaryLaunch {
  cwd: string;
  env: NodeJS.ProcessEnv;
}

function decodePath(value: string): string {
  const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  if (/&(?!amp;|lt;|gt;|quot;|apos;)/.test(value)) return '';
  return value.replace(/&(amp|lt|gt|quot|apos);/g, (_, name: keyof typeof entities) => entities[name]);
}

function validPathTail(value: string): boolean {
  return value.length <= 32764 && value.split('\\').every(part => part.length > 0 && !/[:/<>|"?*\x00-\x1f]|[. ]$/.test(part));
}

function localPath(value: string): string | undefined {
  const dos = value.replace(/^\\\\\?\\(?=[a-z]:\\)/i, '');
  if (!/^[a-z]:\\/i.test(dos) || !validPathTail(dos.slice(3))) return;
  // A directory can be case-sensitive even on Windows. Normalize only the drive letter.
  return dos[0]!.toUpperCase() + dos.slice(1);
}

function eventPath(encoded: string): string | undefined {
  const value = decodePath(encoded);
  const ntTail = /^\\Device\\HarddiskVolume[1-9]\d{0,8}\\(.+)$/i.exec(value)?.[1];
  return ntTail && validPathTail(ntTail) ? '\\' + ntTail : localPath(value);
}

async function controllerFlatHash(executable: string, signal: AbortSignal): Promise<string | undefined> {
  signal.throwIfAborted();
  const before = await lstat(executable, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size <= 0n || before.size > controllerImageLimit) return;
  const sameImage = (stat: BigIntStats) =>
    stat.isFile() && stat.nlink === 1n && stat.dev === before.dev && stat.ino === before.ino &&
    stat.size === before.size && stat.mtimeNs === before.mtimeNs && stat.ctimeNs === before.ctimeNs;
  signal.throwIfAborted();
  const handle = await open(executable, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!sameImage(await handle.stat({ bigint: true }))) return;
    signal.throwIfAborted();
    const bytes = Buffer.alloc(Number(before.size));
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== bytes.length || !sameImage(await handle.stat({ bigint: true }))) return;
    signal.throwIfAborted();
    return createHash('sha256').update(bytes).digest('hex');
  } finally {
    await handle.close();
  }
}

export async function windowsInstallationRoot(): Promise<string | undefined> {
  const resolved = await realpath(systemRootAnchor).catch(() => undefined);
  const root = resolved && localPath(resolved);
  return root && !root.includes(';') ? root : undefined;
}

// null means valid output with no match yet; undefined means attribution cannot be verified.
async function correlateBlock(xml: string, executable: string, start: number, end: number, signal: AbortSignal): Promise<string | null | undefined> {
  const controller = win32.basename(win32.dirname(executable));
  if (!/^black-gravity-controller-[a-z0-9]+$/i.test(controller) || win32.basename(executable) !== 'runner.exe') return;
  // Each compile has a fresh directory, even when two runner images have identical bytes.
  const imageSuffix = '\\' + controller + '\\runner.exe';
  const text = xml.trim();
  if (!text) return null;
  const document = text.replace(/^<\?xml version=(['"])1\.0\1(?: encoding=(['"])[Uu][Tt][Ff]-(?:8|16(?:[Ll][Ee])?)\2)?\?>\s*/, '');
  if (/^<Events\s*\/>$/.test(document)) return null;
  const envelope = /^<Events>([\s\S]*)<\/Events>$/.exec(document);
  if (!envelope) return;
  const body = envelope[1]!.trim();
  if (!body) return null;
  const records = body.split(/(?<=<\/Event>)\s*(?=<Event )/);
  if (records.length >= recordLimit) return; // The query may have omitted other matching events.
  const callerImage = await realpath(process.execPath).catch(() => undefined);
  const caller = callerImage && localPath(callerImage);
  if (!caller || signal.aborted) return;

  let policy: string | undefined;
  for (const record of records) {
    const event = /^<Event xmlns=(['"])http:\/\/schemas\.microsoft\.com\/win\/2004\/08\/events\/event\1>\s*<System>([\s\S]*?)<\/System>\s*<EventData>([\s\S]*?)<\/EventData>\s*<\/Event>$/.exec(record);
    if (!event) return;
    const system = event[2]!;
    const element = /<([A-Za-z][A-Za-z0-9]*)(?: [A-Za-z][A-Za-z0-9]*=(?:'[^'<]*'|"[^"<]*"))*\s*(?:\/>|>[^<]*<\/\1>)/g;
    const tags = new Map<string, string>();
    if (system.replace(element, '').trim()) return;
    for (const [tag, name] of system.matchAll(element)) {
      if (tags.has(name!)) return;
      tags.set(name!, tag);
    }
    if (!/^<Provider Name=(['"])Microsoft-Windows-CodeIntegrity\1(?: Guid=(['"])\{4ee76bd8-3cf4-44a0-a0ac-3937643e37a3\}\2)?\s*\/>$/i.test(tags.get('Provider') ?? '') ||
        tags.get('Channel') !== `<Channel>${channel}</Channel>` ||
        tags.get('EventID') !== '<EventID>3077</EventID>') continue;
    const time = /^<TimeCreated SystemTime=(['"])([^'"]+)\1\s*\/>$/.exec(tags.get('TimeCreated') ?? '')?.[2];
    if (!time || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(time)) return;
    const timestamp = Date.parse(time);
    if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 19) !== time.slice(0, 19)) return;
    const data = event[3]!;
    const field = /<Data Name=(['"])([^<>'"]{1,80})\1(?:>([^<]*)<\/Data>|\s*\/>)/g;
    const fields = new Map<string, string>();
    if (data.replace(field, '').trim()) return;
    for (const [, , name, value] of data.matchAll(field)) {
      if (fields.has(name!)) return;
      fields.set(name!, value ?? '');
    }
    const reportedImage = eventPath(fields.get('File Name') ?? '');
    const reportedCaller = eventPath(fields.get('Process Name') ?? '');
    if (!reportedImage || !reportedCaller) return;
    if (timestamp < start || timestamp > end || !reportedImage.endsWith(imageSuffix)) continue;
    // Execution/@ProcessID identifies the event writer, not necessarily the CreateProcess caller.
    if (reportedCaller !== caller && reportedCaller !== caller.slice(2)) continue;
    const guid = fields.get('PolicyGUID')?.toLowerCase();
    if (policy || !guid || !/^\{[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\}$/.test(guid)) return;
    const flatHash = fields.get('SHA256 Flat Hash');
    // SHA256 Hash is the Authenticode digest. Only the flat hash covers the bytes we read.
    if (flatHash !== undefined && (!/^[0-9a-f]{64}$/i.test(flatHash) ||
        flatHash.toLowerCase() !== await controllerFlatHash(executable, signal))) return;
    policy = guid;
  }
  if (policy === sacPolicy) return 'Smart App Control enforced a block';
  if (policy) return 'Windows App Control enforced a block';
  return null;
}

function queryControllerBlock(
  executable: string, start: number, end: number, launch: WindowsAuxiliaryLaunch, signal: AbortSignal,
): Promise<string | null | undefined> {
  // Only this OS tool and fixed local query are used; attempted paths are matched in memory.
  const output = new Promise<{ bytes: Buffer; observedAt: number }>((resolve, reject) => {
    execFile(win32.join(launch.cwd, 'wevtutil.exe'), [
      'qe', channel, '/q:' + query, '/rd:true', '/c:' + recordLimit, '/f:xml', '/e:Events', '/uni:true',
    ], {
      ...launch, windowsHide: true, shell: false, encoding: 'buffer', maxBuffer: outputLimit, signal,
    }, (error, bytes) => error ? reject(error) : resolve({ bytes, observedAt: Date.now() }));
  });
  return new Promise(resolve => {
    const finish = (result: string | null | undefined) => {
      abort[Symbol.dispose]();
      resolve(signal.aborted ? undefined : result);
    };
    const abort = addAbortListener(signal, () => finish(undefined));
    void output.then(({ bytes, observedAt }) => {
      if (signal.aborted || !Buffer.isBuffer(bytes) || bytes.length > outputLimit) return;
      // TimeCreated is not the log flush time. Allow a small creation lag after the refusal,
      // capped by the actual observation time; later delivery alone never widens this fence.
      const latestCreation = Math.min(end + eventCreationGraceMs, observedAt);
      return correlateBlock(new TextDecoder('utf-16le', { fatal: true }).decode(bytes), executable, start, latestCreation, signal);
    })
      .then(finish, () => finish(undefined));
  });
}

export async function windowsControllerBlock(
  executable: string, start: number, end: number, launch: WindowsAuxiliaryLaunch, cancellation?: AbortSignal,
): Promise<string | undefined> {
  const deadline = end + observationMs;
  const budget = deadline - Date.now();
  if (end < start || end - start > 2000 || budget <= 0 || cancellation?.aborted) return;
  const overall = new AbortController();
  const deadlineTimer = setTimeout(() => overall.abort(), Math.min(budget, observationMs));
  const signal = cancellation ? AbortSignal.any([cancellation, overall.signal]) : overall.signal;
  try {
    while (!signal.aborted) {
      const queriedAt = Date.now();
      const remaining = deadline - queriedAt;
      if (remaining <= 0) return;
      const query = new AbortController();
      const queryTimer = setTimeout(() => query.abort(), Math.min(queryTimeoutMs, remaining));
      let result: string | null | undefined;
      try {
        result = await queryControllerBlock(executable, start, end, launch, AbortSignal.any([signal, query.signal]));
      } finally {
        clearTimeout(queryTimer);
      }
      const now = Date.now();
      if (signal.aborted || now >= deadline) return;
      if (result !== null) return result;
      const delay = Math.min(queriedAt + retryIntervalMs, deadline) - now;
      if (delay > 0) await timers.setTimeout(delay, undefined, { signal });
    }
  } catch {
    // An aborted wait or a failed diagnostic cannot change the refusal.
  } finally {
    clearTimeout(deadlineTimer);
  }
}
