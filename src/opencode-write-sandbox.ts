import { accessSync, chmodSync, constants, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync, type Stats } from 'node:fs';
import path from 'node:path';
import { LINUX_SYSTEM_ROOTS } from './linux-executor.js';
import { BridgeError, OPENCODE_WRITE_DATA_DIRECTORY } from './types.js';

export const OPENCODE_WRITE_UNCONTAINED = 'OPENCODE_WRITE_UNCONTAINED';
export const OPEN_CODE_RUNTIME = '/run/black-gravity-opencode';
export const OPEN_CODE_NATIVE_DATA = `${OPEN_CODE_RUNTIME}/data/opencode`;
export const OPEN_CODE_DATABASE = `${OPEN_CODE_NATIVE_DATA}/opencode.db`;
export const OPEN_CODE_ORIGINAL_DATA = `${OPEN_CODE_RUNTIME}/original`;
const runtime = OPEN_CODE_RUNTIME;
const databaseFiles = ['opencode.db', 'opencode.db-wal', 'opencode.db-shm', 'opencode.db-journal'];
const writeSafety = 'OpenCode 2.4.3 can remove worktrees with its file-edit permission, so write tasks require filesystem containment. agy remains available for write tasks.';

export function openCodeWritePathError(reason: string, guidance: string): BridgeError {
  return new BridgeError(OPENCODE_WRITE_UNCONTAINED, `${reason} ${guidance} ${writeSafety}`);
}

function nativeModeError(name?: string): BridgeError {
  const entry = name ? `native OpenCode file ${name}` : 'native OpenCode data directory';
  const placeholder = name ? `<path to ${name}>` : '<path to the OpenCode data directory>';
  return new BridgeError(
    'OPENCODE_NATIVE_DATA_UNSAFE_MODE',
    `OpenCode write refused: the ${entry} is writable by its group or others. ` +
    `Verify its owner and group first; if correct, run chmod g-w,o-rwx -- "${placeholder}" with the verified path. ${writeSafety}`,
  );
}
// OpenCode needs neither /opt nor the Nix store as a volume. Mount the actual
// executable separately when it is installed outside the system roots.
const systemRoots = LINUX_SYSTEM_ROOTS.filter(root => root !== '/opt' && root !== '/nix/store');
const systemPath = '/usr/bin:/bin';

export interface OpenCodeWriteRuntime {
  stateDirectory: string;
  key: string;
  protectedRoots: readonly string[];
  acquire: () => () => void;
}

export function requireOpenCodeWriteContainment(platform: NodeJS.Platform, bwrap?: string): string {
  if (platform === 'linux' && bwrap) return bwrap;
  throw openCodeWritePathError(
    platform === 'linux'
      ? 'Working Bubblewrap containment is unavailable on Linux.'
      : 'This platform has no supported OpenCode write containment.',
    platform === 'linux'
      ? 'Install or enable Bubblewrap with unprivileged user namespaces and overlay support.'
      : 'Use a Linux host with working Bubblewrap and overlay support for OpenCode writes.',
  );
}

export function openCodeWriteRuntimeError(
  reason = 'The private overlay of OpenCode native data could not be mounted or prepared.',
  guidance = 'Check that Bubblewrap, the Linux kernel, and the filesystems used for native data and private storage support the overlay.',
): BridgeError {
  return new BridgeError('OPENCODE_WRITE_RUNTIME_UNAVAILABLE', `${reason} ${guidance} ${writeSafety}`);
}

function contains(root: string, entry: string): boolean {
  const relative = path.relative(root, entry);
  return relative === '' || (relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative));
}

const overlaps = (left: string, right: string) => contains(left, right) || contains(right, left);
const fixedMounts = [...systemRoots, '/proc', '/dev', runtime];

export function openCodeNativeDataDirectory(env: NodeJS.ProcessEnv): string {
  const dataHome = env.XDG_DATA_HOME || (env.HOME && path.join(env.HOME, '.local', 'share'));
  if (!dataHome || !path.isAbsolute(dataHome) || dataHome.includes('\0')) throw openCodeWriteRuntimeError();
  return path.join(dataHome, 'opencode');
}

export function assertUnaliasedOpenCodePaths(roots: readonly string[]): void {
  const mounts = readFileSync('/proc/self/mountinfo', 'utf8').trimEnd().split('\n').map(line => {
    const fields = line.split(' ');
    const mount = fields[4];
    if (!mount || !fields[3]) throw openCodeWriteRuntimeError();
    return {
      point: mount.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8))),
      partial: fields[3] !== '/',
    };
  });
  if (roots.some(root => mounts.some(mount => contains(root, mount.point) || (mount.partial && contains(mount.point, root))))) {
    throw openCodeWritePathError('OpenCode write paths contain or alias an existing filesystem mount.',
      'Use separate directories without bind mounts or aliases.');
  }
}

function optionalStat(file: string): Stats | undefined {
  try {
    return lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function privateDirectory(directory: string) {
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o777) !== 0o700 ||
      realpathSync(directory) !== directory) throw openCodeWriteRuntimeError();
  return stat;
}

function overlayDirectory(stateDirectory: string, key: string): string {
  if (!/^[a-z0-9-]{1,120}$/.test(key)) throw openCodeWriteRuntimeError();
  return path.join(stateDirectory, OPENCODE_WRITE_DATA_DIRECTORY, key);
}

// The caller holds the same owner-aware state lock as execute().
export function removeOpenCodeWriteOverlay(stateDirectory: string, key: string): void {
  const directory = overlayDirectory(stateDirectory, key);
  try {
    const parent = path.dirname(directory);
    if (!optionalStat(parent)) return;
    privateDirectory(parent);
    if (!optionalStat(directory)) return;
    privateDirectory(directory);
    assertUnaliasedOpenCodePaths([directory]);
    const work = path.join(directory, 'work');
    if (optionalStat(work)) {
      const workStat = privateDirectory(work);
      // OverlayFS leaves its scratch directory mode 000 after unmount.
      const scratch = path.join(work, 'work');
      const stat = optionalStat(scratch);
      if (stat) {
        if (!stat.isDirectory() || stat.uid !== workStat.uid || stat.dev !== workStat.dev) throw openCodeWriteRuntimeError();
        chmodSync(scratch, 0o700);
      }
    }
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    throw new BridgeError('OPENCODE_WRITE_RUNTIME_CLEANUP_FAILED', 'Could not remove the private OpenCode data layer.');
  }
}

export function openCodeSandboxBase(): string[] {
  return [
    '--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session',
    ...systemRoots.flatMap(root => ['--ro-bind-try', root, root]),
    '--dev', '/dev', '--proc', '/proc',
    '--tmpfs', runtime,
  ];
}

export function openCodeWriteSandbox(
  copy: string,
  executable: string,
  config: string,
  env: NodeJS.ProcessEnv,
  runtimeState: Omit<OpenCodeWriteRuntime, 'acquire'>,
) {
  const nativeDirectory = openCodeNativeDataDirectory(env);
  if (!runtimeState.protectedRoots.every(root => path.isAbsolute(root))) throw openCodeWriteRuntimeError();
  const protectedRoots = [copy, runtimeState.stateDirectory, ...runtimeState.protectedRoots].map(root => realpathSync(root));
  const directory = overlayDirectory(runtimeState.stateDirectory, runtimeState.key);
  const lower = path.join(realpathSync(path.dirname(nativeDirectory)), 'opencode');
  if (realpathSync(copy) !== copy || realpathSync(lower) !== lower ||
      [...protectedRoots, lower].some(root => fixedMounts.some(mount => overlaps(root, mount))) ||
      protectedRoots.some(root => overlaps(root, lower) || overlaps(root, executable) || overlaps(root, config)) ||
      overlaps(lower, config) || overlaps(lower, executable) ||
      [executable, config, ...protectedRoots.filter(root => root !== runtimeState.stateDirectory)].some(entry => overlaps(directory, entry))) {
    throw openCodeWritePathError('OpenCode write paths overlap trusted sandbox mounts or resolve through an alias.',
      'Use separate canonical directories for the project, native data and bridge storage.');
  }
  const origin = lstatSync(lower, { bigint: true });
  const copyStat = lstatSync(copy, { bigint: true });
  if (!origin.isDirectory() || origin.uid !== BigInt(process.getuid!())) {
    throw openCodeWriteRuntimeError('The native OpenCode data path is not a directory owned by the current user.',
      'Use the native data directory for the current OpenCode user.');
  }
  if (!copyStat.isDirectory() || [origin, ...protectedRoots.slice(1).map(root => lstatSync(root, { bigint: true }))].some(
    stat => stat.dev === copyStat.dev && stat.ino === copyStat.ino,
  )) throw openCodeWritePathError('The OpenCode working directory is not a directory or aliases a protected directory.',
    'Use a separate, real working directory.');
  // Detect mount aliases, and check type and ownership before giving chmod guidance.
  assertUnaliasedOpenCodePaths([copy, lower, directory]);
  const nativeFiles: Array<{ name: string; file: string; stat: Stats }> = [];
  for (const name of databaseFiles) {
    const file = path.join(lower, name);
    const stat = optionalStat(file);
    if (!stat) continue;
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid!()) {
      throw openCodeWriteRuntimeError(`Native OpenCode file ${name} is not a regular, singly linked file owned by the current user.`,
        'Check the location, file type and owner of the native OpenCode database and sidecars.');
    }
    nativeFiles.push({ name, file, stat });
  }
  accessSync(lower, constants.R_OK | constants.X_OK);
  if ((origin.mode & 0o022n) !== 0n) throw nativeModeError();
  for (const { name, file, stat } of nativeFiles) {
    accessSync(file, constants.R_OK);
    if ((stat.mode & 0o022) !== 0) throw nativeModeError(name);
  }

  const stateRoot = lstatSync(runtimeState.stateDirectory);
  if (!stateRoot.isDirectory() || stateRoot.uid !== process.getuid!() || (stateRoot.mode & 0o022) !== 0 ||
      realpathSync(runtimeState.stateDirectory) !== runtimeState.stateDirectory) throw openCodeWriteRuntimeError();
  const parent = path.dirname(directory);
  mkdirSync(parent, { mode: 0o700, recursive: true });
  const storage = privateDirectory(parent);
  const created = !optionalStat(directory);
  if (created) mkdirSync(directory, { mode: 0o700 });
  privateDirectory(directory);
  const upper = path.join(directory, 'upper');
  const work = path.join(directory, 'work');
  if (created) {
    mkdirSync(upper, { mode: 0o700 });
    mkdirSync(work, { mode: 0o700 });
  }
  if (privateDirectory(upper).dev !== storage.dev || privateDirectory(work).dev !== storage.dev) {
    throw openCodeWriteRuntimeError();
  }
  const ready = path.join(directory, 'lower-identity');
  const marker = optionalStat(ready);
  const fresh = !marker;
  // Pin the lower directory across turns, without retaining credential data in metadata.
  const identity = JSON.stringify([lower, origin.dev.toString(), origin.ino.toString()]);
  if (marker) {
    const main = lstatSync(path.join(upper, databaseFiles[0]!));
    if (!marker.isFile() || marker.nlink !== 1 || marker.uid !== process.getuid!() || (marker.mode & 0o777) !== 0o600 ||
        marker.size !== Buffer.byteLength(identity) || readFileSync(ready, 'utf8') !== identity ||
        !main.isFile() || main.nlink !== 1 || main.uid !== process.getuid!() || (main.mode & 0o022) !== 0) {
      throw openCodeWriteRuntimeError();
    }
    // A sidecar removed by SQLite may have no whiteout if the lower never had it.
    // Reserve absent names in the private upper before the next mount so newer
    // original WAL, SHM or rollback journal files cannot pair with this task DB.
    for (const name of databaseFiles.slice(1)) {
      const file = path.join(upper, name);
      const stat = optionalStat(file);
      if (!stat) writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
      else if (stat.uid !== process.getuid!() || stat.nlink !== 1 || (stat.mode & 0o022) !== 0 ||
          (!stat.isFile() && !(stat.isCharacterDevice() && stat.rdev === 0))) throw openCodeWriteRuntimeError();
    }
  } else if (readdirSync(upper).length !== 0) {
    // A partially prepared SQLite snapshot is not safe to mount for a retry.
    throw openCodeWriteRuntimeError();
  }

  const base = openCodeSandboxBase();
  const overlay = ['--overlay-src', lower, '--overlay', upper, work, OPEN_CODE_NATIVE_DATA];
  const args = [...base, '--share-net', '--ro-bind', executable, executable, '--ro-bind', config, config];
  // /etc/resolv.conf may target a file under the host's /run. Expose only that
  // regular file; the rest of the host runtime (including service sockets) is absent.
  try {
    const resolver = realpathSync('/etc/resolv.conf');
    if (contains('/run', resolver) && lstatSync(resolver).isFile() &&
        !overlaps(runtime, resolver) && !contains(lower, resolver) &&
        !protectedRoots.some(root => contains(root, resolver))) args.push('--ro-bind', resolver, resolver);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  delete env.DBUS_SESSION_BUS_ADDRESS;
  delete env.GNOME_KEYRING_CONTROL;
  delete env.GNOME_KEYRING_PID;
  env.PATH = systemPath;
  env.HOME = `${runtime}/home`;
  env.XDG_CACHE_HOME = `${runtime}/cache`;
  env.XDG_DATA_HOME = `${runtime}/data`;
  env.XDG_STATE_HOME = `${runtime}/state`;
  env.XDG_RUNTIME_DIR = `${runtime}/xdg`;
  env.XDG_DATA_DIRS = `${runtime}/empty`;
  env.TMPDIR = runtime;
  env.TMP = runtime;
  env.TEMP = runtime;
  env.SHELL = '/bin/sh';
  // Use the same native path calculation as `opencode debug paths db` in 2.4.3.
  return {
    args: [...args, ...overlay],
    configArgs: args,
    dataArgs: [...base, ...overlay, '--ro-bind', lower, OPEN_CODE_ORIGINAL_DATA],
    fresh,
    markReady: () => writeFileSync(ready, identity, { flag: 'wx', mode: 0o600, flush: true }),
  };
}
