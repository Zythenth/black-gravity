import { spawn } from 'node:child_process';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WINDOWS_LPAC_GIT_FLAG, WINDOWS_LPAC_GIT_REPORTERS, withoutWindowsLpacGitFlag } from './require-windows-lpac-git.mjs';
import { currentTaskOwner, taskOwnerExitProven } from '../dist/src/process-tree.js';
import { hasLinuxMountAlias } from '../dist/src/temporary-directories.js';

// Bridge copies that tests never discard stay in the temp directory, so each run works in one of its own and removes it whole.
// The prefix is short because it lengthens every path the tests create.
const PREFIX = 'agt-';
const OWNER_FILE = '.owner-pid';
const ABANDONED_AFTER_MS = 60 * 60 * 1000;
const REMOVE_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 200 };

function legacyOwnerEnded(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return false; }
  catch (error) { return error.code === 'ESRCH'; }
}

function remove(directory) {
  try {
    // The owner file goes last: later runs skip a directory without one, so a removal that stops halfway can still be retried.
    for (const name of readdirSync(directory)) {
      if (name !== OWNER_FILE) rmSync(path.join(directory, name), REMOVE_OPTIONS);
    }
    rmSync(directory, REMOVE_OPTIONS);
  } catch (error) {
    console.error(`Não foi possível remover ${directory}: ${error.message}`);
  }
}

// A run that was killed could not remove its directory. Its tests may outlive it, so besides a recorded owner that has ended,
// the directory must have stopped changing: a live run keeps creating entries in it.
function removeAbandonedRuns(root) {
  for (const name of readdirSync(root)) {
    if (!name.startsWith(PREFIX)) continue;
    const directory = path.join(root, name);
    const marker = path.join(directory, OWNER_FILE);
    try {
      const info = lstatSync(directory, { bigint: true });
      const file = lstatSync(marker, { bigint: true });
      if (!info.isDirectory() || !file.isFile() || file.nlink !== 1n || file.size > 1024n ||
          (process.getuid && (info.uid !== BigInt(process.getuid()) || file.uid !== info.uid))) continue;
      const owner = JSON.parse(readFileSync(marker, 'utf8'));
      const legacy = typeof owner === 'number';
      if (!legacy && (!owner || owner.version !== 1 || owner.dev !== String(info.dev) || owner.ino !== String(info.ino) ||
          owner.birthtimeNs !== String(info.birthtimeNs))) continue;
      if (!legacy && process.platform === 'linux' &&
          ((info.mode & 0o777n) !== 0o700n || (file.mode & 0o777n) !== 0o600n ||
           typeof owner.ownerStart !== 'string' ||
           (owner.ownerPidNamespace !== undefined && !/^pid:\[\d+\]$/.test(owner.ownerPidNamespace)))) continue;
      const modified = legacy ? Number(info.mtimeMs) : Math.max(Number(info.mtimeMs), Number(file.mtimeMs));
      if (Date.now() - modified <= ABANDONED_AFTER_MS || !(legacy ? legacyOwnerEnded(owner) : taskOwnerExitProven(owner)) ||
          (process.platform === 'linux' && hasLinuxMountAlias([directory], false))) continue;
      const current = lstatSync(directory, { bigint: true });
      if (current.dev !== info.dev || current.ino !== info.ino || current.ctimeNs !== info.ctimeNs) continue;
      const currentMarker = lstatSync(marker, { bigint: true });
      if (currentMarker.dev !== file.dev || currentMarker.ino !== file.ino || currentMarker.ctimeNs !== file.ctimeNs) continue;
      remove(directory);
    } catch {
      continue;
    }
  }
}

const root = os.tmpdir();
removeAbandonedRuns(root);
const directory = mkdtempSync(path.join(root, PREFIX));
const { dev, ino, birthtimeNs } = lstatSync(directory, { bigint: true });
const { ownerPid, ownerStart, ownerPidNamespace } = currentTaskOwner(directory);
writeFileSync(path.join(directory, OWNER_FILE), JSON.stringify({
  version: 1, dev: String(dev), ino: String(ino), birthtimeNs: String(birthtimeNs), ownerPid, ownerStart, ownerPidNamespace,
}), { mode: 0o600, flag: 'wx' });

const selection = process.argv.slice(2);
const options = ['--test', '--test-concurrency=1'];
const env = { ...withoutWindowsLpacGitFlag(process.env), TEMP: directory, TMP: directory, TMPDIR: directory };
if (process.env[WINDOWS_LPAC_GIT_FLAG] === '1') options.push(...WINDOWS_LPAC_GIT_REPORTERS);
const child = spawn(process.execPath, [...options, ...selection], {
  stdio: 'inherit',
  env,
});
// Staying alive until the tests stop is what lets the directory be removed after Ctrl+C.
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
const exitCode = await new Promise(resolve => {
  child.once('error', error => {
    console.error(error.message);
    resolve(1);
  });
  child.once('close', (code, signal) => resolve(signal || code === null ? 1 : code));
});
remove(directory);
process.exit(exitCode);
