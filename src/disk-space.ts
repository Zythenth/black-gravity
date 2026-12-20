import { lstatSync, statfsSync } from 'node:fs';
import path from 'node:path';
import { BridgeError } from './types.js';

export const defaultMinimumFreeBytes = 10_000_000_000;
export const openCodePreparationBytes = 64 * 1024 ** 2;

// This is an admission check, not a quota: unrelated writers can consume space
// after the measurement. For a not-yet-created target, measure its existing parent.
export function checkDiskSpace(destinations: readonly string[], estimate: number, minimum = defaultMinimumFreeBytes): void {
  for (const target of new Set(destinations)) {
    let directory = path.resolve(target);
    let available: bigint;
    for (;;) {
      try {
        const { bavail, bsize } = statfsSync(directory, { bigint: true });
        if (bavail < 0n || bsize <= 0n) throw Error();
        available = bavail * bsize;
        break;
      } catch (error) {
        const parent = path.dirname(directory);
        let missing = false;
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' && parent !== directory) {
          try { missing = !lstatSync(directory, { throwIfNoEntry: false }); } catch { /* no verified ancestor */ }
        }
        if (!missing) {
          throw new BridgeError('DISK_SPACE_UNVERIFIED', 'Could not measure available disk space for this operation.');
        }
        directory = parent;
      }
    }
    if (available < BigInt(minimum) + BigInt(estimate)) {
      throw new BridgeError('INSUFFICIENT_DISK_SPACE',
        `Free: ${available} bytes; minimum: ${minimum} bytes; operation estimate: ${estimate} bytes.`);
    }
  }
}
