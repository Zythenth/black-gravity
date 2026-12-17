import { lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { currentTaskOwner, taskOwnerExitProven } from './process-tree.js';

const ownerFile = '.black-gravity-owner.json';
const safetyWindowMs = 60 * 60 * 1000;
const disposablePrefix = /^(?:bg-opencode-config|black-gravity-(?:copy|baseline|worktree|scratch|runtime|controller|inspector))-[a-zA-Z0-9]{6}$/;
const beside = /^(?:bg-opencode-config|black-gravity-(?:copy|baseline|worktree|scratch))-/;

export function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return !relative || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

export function linuxMounts() {
  const decode = (value: string) => value.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
  return readFileSync('/proc/self/mountinfo', 'utf8').trimEnd().split('\n').map(line => {
    const [, , device, origin, mount] = line.split(' ');
    if (!device || !origin || !mount) throw new Error('Unverifiable mount layout');
    return { device, origin: decode(origin), point: decode(mount) };
  });
}

function canonicalMountRoot(root: string): string {
  try {
    return realpathSync.native(root);
  } catch (error) {
    const parent = path.dirname(root);
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === root || lstatSync(root, { throwIfNoEntry: false })) {
      throw error;
    }
    return path.join(canonicalMountRoot(parent), path.basename(root));
  }
}

export function hasLinuxMountAlias(roots: readonly string[], includeAncestors = true): boolean {
  const paths = [...roots];
  try {
    for (const root of roots) {
      const canonical = canonicalMountRoot(root);
      if (canonical !== root) paths.push(canonical);
    }
  } catch {
    return true;
  }
  return linuxMounts().some(({ origin, point }) =>
    paths.some(root => isInside(root, point) || (includeAncestors && origin !== '/' && isInside(point, root))));
}

function markerPath(directory: string): string {
  // Keep ownership metadata out of configuration, project files and sandbox scratch space.
  return beside.test(path.basename(directory)) ? `${directory}${ownerFile}` : path.join(directory, ownerFile);
}

export function makeOwnedTempDirectory(prefix: string): string {
  return process.platform === 'linux' ? makeOwnedTempDirectoryWithStat(prefix).directory : mkdtempSync(prefix);
}

export function makeOwnedTempDirectoryWithStat(prefix: string) {
  const directory = mkdtempSync(prefix);
  try {
    const stat = lstatSync(directory, { bigint: true });
    if (process.platform === 'linux') {
      const { dev, ino, birthtimeNs } = stat;
      const { ownerPid, ownerStart, ownerPidNamespace } = currentTaskOwner(directory);
      writeFileSync(markerPath(directory), JSON.stringify({
        version: 1, dev: String(dev), ino: String(ino), birthtimeNs: String(birthtimeNs), ownerPid, ownerStart, ownerPidNamespace,
      }), { flag: 'wx', mode: 0o600, flush: true });
    }
    return { directory, stat };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

export function removeTempDirectoryOwner(directory: string): void {
  if (process.platform === 'linux' && beside.test(path.basename(directory))) rmSync(markerPath(directory), { force: true });
}

export function removeAbandonedTempDirectories(root: string, now: number, protectedPaths: readonly string[]): string[] {
  if (process.platform !== 'linux') return [];
  let temp: string;
  try { temp = realpathSync(root); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const removed: string[] = [];
  for (const name of readdirSync(temp)) {
    if (!disposablePrefix.test(name)) continue;
    const directory = path.join(temp, name);
    if (protectedPaths.some(protectedPath => isInside(directory, protectedPath) || isInside(protectedPath, directory))) continue;
    const stat = lstatSync(directory, { bigint: true, throwIfNoEntry: false });
    if (!stat?.isDirectory() || stat.uid !== BigInt(process.getuid!()) || (stat.mode & 0o777n) !== 0o700n) continue;
    const marker = markerPath(directory);
    const info = lstatSync(marker, { throwIfNoEntry: false });
    if (!info?.isFile() || info.nlink !== 1 || info.uid !== Number(stat.uid) || (info.mode & 0o777) !== 0o600 ||
        info.size > 1024 || now - Math.max(Number(stat.birthtimeMs), Number(stat.mtimeMs), info.mtimeMs) < safetyWindowMs) continue;
    let owner;
    try { owner = JSON.parse(readFileSync(marker, 'utf8')); } catch { continue; }
    if (!owner || owner.version !== 1 || owner.dev !== String(stat.dev) || owner.ino !== String(stat.ino) ||
        owner.birthtimeNs !== String(stat.birthtimeNs) || typeof owner.ownerStart !== 'string' ||
        (owner.ownerPidNamespace !== undefined && !/^pid:\[\d+\]$/.test(owner.ownerPidNamespace)) ||
        !taskOwnerExitProven(owner) || hasLinuxMountAlias([directory], false)) continue;
    const current = lstatSync(directory, { bigint: true, throwIfNoEntry: false });
    if (!current || current.dev !== stat.dev || current.ino !== stat.ino || current.ctimeNs !== stat.ctimeNs) continue;
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    removeTempDirectoryOwner(directory);
    removed.push(name);
  }
  return removed;
}
