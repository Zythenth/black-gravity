export const processListingCauses = [
  'timeout', 'exit-code', 'invalid-output', 'spawn-error', 'output-limit', 'aborted', 'other',
] as const;
export type ProcessListingCause = typeof processListingCauses[number];

export class ProcessListingError extends Error {
  constructor(override readonly cause: ProcessListingCause, message: string) {
    super(message);
    this.name = 'ProcessListingError';
  }
}

export function windowsProcessListingScript(keepUnknown: boolean): string {
  const rows = keepUnknown ? '$processes' : "$processes | Where-Object { '?' -ne $_.Start }";
  return `
    $processes = @(Get-CimInstance Win32_Process | ForEach-Object {
      $start = '?'
      if ($_.CreationDate) { try { $start = $_.CreationDate.ToFileTimeUtc() } catch {} }
      [pscustomobject]@{ ProcessId = $_.ProcessId; ParentProcessId = $_.ParentProcessId; Start = $start }
    })
    $observer = @($processes | Where-Object { $_.ProcessId -eq $PID })
    $observerStart = '?'
    if ($observer.Count -eq 1) { $observerStart = $observer[0].Start }
    "observer $PID $observerStart"
    ${rows} | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.Start)" }
  `;
}

export function fileTimeToMilliseconds(fileTime: bigint): number {
  return Number(fileTime / 10000n - 11644473600000n);
}

const maxDateTimeFileTime = 2_650_467_743_999_999_999n;

export function readWindowsProcessListing(output: string) {
  const lines = output.split(/\r?\n/);
  const observerLine = /^\s*observer/i;
  if (lines.some((line, index) => index > 0 && observerLine.test(line))) {
    throw new ProcessListingError('invalid-output', 'Could not read the Windows process listing');
  }
  const header = lines[0] ?? '';
  if (!observerLine.test(header)) return { observer: undefined, lines };

  const fields = /^observer ([1-9]\d{0,9}) (\d{1,19}|\?)$/.exec(header);
  const pid = Number(fields?.[1]);
  const start = fields?.[2];
  const fileTime = start && start !== '?' ? BigInt(start) : undefined;
  if (!fields || pid > 0xffffffff || (fileTime !== undefined && fileTime > maxDateTimeFileTime)) {
    throw new ProcessListingError('invalid-output', 'Could not read the Windows process listing');
  }
  const createdAt = fileTime === undefined ? undefined : fileTimeToMilliseconds(fileTime);
  return { observer: { pid, createdAt }, lines: lines.slice(1) };
}

export function withoutListingObserver<T extends { pid: number; parentPid: number; createdAt?: number }>(
  processes: readonly T[], observer?: { pid: number; createdAt?: number },
): T[] {
  if (observer === undefined) return [...processes];
  const { pid, createdAt } = observer;
  return processes.filter(proc => {
    if (proc.pid === pid) return false;
    if (proc.parentPid !== pid || proc.createdAt === undefined || createdAt === undefined) return true;
    // An older process can still refer to a reused parent PID.
    return !Number.isSafeInteger(proc.createdAt) || !Number.isSafeInteger(createdAt) || proc.createdAt <= createdAt;
  });
}
