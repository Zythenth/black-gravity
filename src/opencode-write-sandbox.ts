import { accessSync, chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, rmdirSync, unlinkSync, writeFileSync, type Stats } from 'node:fs';
import path from 'node:path';
import { LINUX_SYSTEM_ROOTS } from './linux-executor.js';
import { BridgeError, OPENCODE_WRITE_DATA_DIRECTORY } from './types.js';

export const OPENCODE_WRITE_UNCONTAINED = 'OPENCODE_WRITE_UNCONTAINED';
export const OPENCODE_WRITE_RUNTIME_CLEANUP_FAILED = 'OPENCODE_WRITE_RUNTIME_CLEANUP_FAILED';
export const OPEN_CODE_RUNTIME = '/run/black-gravity-opencode';
export const OPEN_CODE_NATIVE_DATA = `${OPEN_CODE_RUNTIME}/data/opencode`;
export const OPEN_CODE_DATABASE = `${OPEN_CODE_NATIVE_DATA}/opencode.db`;
export const OPEN_CODE_ORIGINAL_DATA = `${OPEN_CODE_RUNTIME}/original`;
export const OPEN_CODE_SQLITE_MASK = `${OPEN_CODE_RUNTIME}/sqlite-mask`;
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

function sameIdentity(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function ownedFile(stat: Stats, device: number): boolean {
  return stat.dev === device && stat.uid === process.getuid!() && stat.nlink === 1 && (stat.mode & 0o022) === 0;
}

function whiteout(stat: Stats): boolean {
  return stat.isCharacterDevice() && stat.rdev === 0 && stat.uid === process.getuid!() && (stat.mode & 0o022) === 0;
}

// The caller holds the runtime lock. Each cleanup is limited to the paths
// claimed by this attempt; an unexpected entry prevents rmdir, never a sweep.
function undoWritePreparation(steps: Array<() => void>, failure: BridgeError): void {
  let incomplete = false;
  for (const remove of steps.reverse()) {
    try { remove(); } catch { incomplete = true; }
  }
  if (incomplete) throw new BridgeError(OPENCODE_WRITE_RUNTIME_CLEANUP_FAILED,
    `Could not roll back the private OpenCode SQLite preparation. ${failure.message}`);
}

function removeOverlayScratch(work: string, device: number): void {
  const scratch = path.join(work, 'work');
  const stat = optionalStat(scratch);
  if (!stat) return;
  if (!stat.isDirectory() || stat.uid !== process.getuid!() || stat.dev !== device) throw openCodeWriteRuntimeError();
  chmodSync(scratch, 0o700);
  // OverlayFS can retain its internal temporary whiteout here after unmount.
  for (const name of readdirSync(scratch)) {
    const file = path.join(scratch, name);
    const entry = optionalStat(file);
    if (!entry) continue;
    if (!/^#[0-9a-f]+$/.test(name) || !whiteout(entry) || entry.dev !== device) throw openCodeWriteRuntimeError();
    unlinkSync(file);
  }
  rmdirSync(scratch);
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
    for (const name of ['work', 'sqlite-mask-work']) {
      const work = path.join(directory, name);
      if (!optionalStat(work)) continue;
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
    throw new BridgeError(OPENCODE_WRITE_RUNTIME_CLEANUP_FAILED, 'Could not remove the private OpenCode data layer.');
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
  const undo: Array<() => void> = [];
  try {
    return configureWriteSandbox(copy, executable, config, env, runtimeState, undo);
  } catch (error) {
    const failure = error instanceof BridgeError ? error : openCodeWriteRuntimeError();
    undoWritePreparation(undo, failure);
    throw failure;
  }
}

function configureWriteSandbox(
  copy: string,
  executable: string,
  config: string,
  env: NodeJS.ProcessEnv,
  runtimeState: Omit<OpenCodeWriteRuntime, 'acquire'>,
  undo: Array<() => void>,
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
    try { accessSync(file, constants.R_OK); }
    catch (error) {
      // The last native SQLite connection can remove its sidecars here.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if ((stat.mode & 0o022) !== 0) throw nativeModeError(name);
  }

  const stateRoot = lstatSync(runtimeState.stateDirectory);
  if (!stateRoot.isDirectory() || stateRoot.uid !== process.getuid!() || (stateRoot.mode & 0o022) !== 0 ||
      realpathSync(runtimeState.stateDirectory) !== runtimeState.stateDirectory) throw openCodeWriteRuntimeError();
  const parent = path.dirname(directory);
  mkdirSync(parent, { mode: 0o700, recursive: true });
  const storage = privateDirectory(parent);
  let layerStat: Stats | undefined;
  const guard = (entry: string, expected: Stats | undefined) => {
    if (!sameIdentity(privateDirectory(parent), storage) ||
        (entry !== directory && (!layerStat || !sameIdentity(privateDirectory(directory), layerStat))) || !expected ||
        !sameIdentity(privateDirectory(entry), expected)) throw openCodeWriteRuntimeError();
    assertUnaliasedOpenCodePaths([entry]);
  };
  const makeDirectory = (entry: string) => {
    mkdirSync(entry, { mode: 0o700 });
    let stat: Stats | undefined;
    undo.push(() => { guard(entry, stat); rmdirSync(entry); });
    stat = privateDirectory(entry);
    return stat;
  };
  const writeNewFile = (file: string, content: string, container: Stats) => {
    const fd = openSync(file, 'wx', 0o600);
    let created: Stats | undefined;
    undo.push(() => {
      guard(path.dirname(file), container);
      const stat = optionalStat(file);
      if (!stat) return;
      if (!created || !sameIdentity(stat, created) || !stat.isFile() ||
          !ownedFile(stat, container.dev)) throw openCodeWriteRuntimeError();
      unlinkSync(file);
    });
    try {
      created = fstatSync(fd);
      if (content) writeFileSync(fd, content, { flush: true });
    } finally {
      closeSync(fd);
    }
  };

  const created = !optionalStat(directory);
  const claimedLayer = created ? makeDirectory(directory) : privateDirectory(directory);
  layerStat = claimedLayer;
  const upper = path.join(directory, 'upper');
  const work = path.join(directory, 'work');
  if (created) {
    makeDirectory(upper);
    makeDirectory(work);
  }
  const upperStat = privateDirectory(upper);
  const workStat = privateDirectory(work);
  if (upperStat.dev !== storage.dev || workStat.dev !== storage.dev) {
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
    // Retained SQLite data is opened through OverlayFS, so legacy whiteouts
    // remain untouched even if the first preparation of the new mask fails.
    for (const name of databaseFiles.slice(1)) {
      const file = path.join(upper, name);
      const stat = optionalStat(file);
      if (!stat) continue;
      if (!whiteout(stat) && (!stat.isFile() || !ownedFile(stat, upperStat.dev))) throw openCodeWriteRuntimeError();
    }
  } else if (readdirSync(upper).length !== 0) {
    // A partially prepared SQLite snapshot is not safe to mount for a retry.
    throw openCodeWriteRuntimeError();
  }
  if (fresh) {
    if (!optionalStat(path.join(work, 'work'))) {
      undo.push(() => { guard(work, workStat); removeOverlayScratch(work, workStat.dev); });
    }
    for (const name of databaseFiles) {
      undo.push(() => {
        guard(upper, upperStat);
        const file = path.join(upper, name);
        const stat = optionalStat(file);
        if (!stat) return;
        if (!stat.isFile() || !ownedFile(stat, upperStat.dev)) throw openCodeWriteRuntimeError();
        unlinkSync(file);
      });
    }
  }

  // A higher-priority lower layer with permanent whiteouts hides SQLite names
  // even if the service creates them after mount and the task removes its own.
  const mask = path.join(directory, 'sqlite-mask');
  const maskSeed = path.join(directory, 'sqlite-mask-seed');
  const maskWork = path.join(directory, 'sqlite-mask-work');
  const verifyMask = () => {
    if (privateDirectory(mask).dev !== storage.dev || readdirSync(mask).length !== databaseFiles.length ||
        !databaseFiles.every(name => {
          const stat = lstatSync(path.join(mask, name));
          return whiteout(stat);
        })) throw openCodeWriteRuntimeError();
  };
  const maskArgs = [];
  const needsMask = !optionalStat(mask);
  if (needsMask) {
    const seedStat = makeDirectory(maskSeed);
    const maskWorkStat = makeDirectory(maskWork);
    const maskStat = makeDirectory(mask);
    undo.push(() => { guard(maskWork, maskWorkStat); removeOverlayScratch(maskWork, maskWorkStat.dev); });
    for (const name of databaseFiles) {
      writeNewFile(path.join(maskSeed, name), '', seedStat);
      undo.push(() => {
        guard(mask, maskStat);
        const file = path.join(mask, name);
        const stat = optionalStat(file);
        if (!stat) return;
        if (!whiteout(stat) || stat.dev !== maskStat.dev) throw openCodeWriteRuntimeError();
        unlinkSync(file);
      });
    }
    maskArgs.push('--overlay-src', maskSeed, '--overlay', mask, maskWork, OPEN_CODE_SQLITE_MASK);
  } else {
    verifyMask();
  }

  const base = openCodeSandboxBase();
  const overlay = ['--overlay-src', lower, '--overlay-src', mask, '--overlay', upper, work, OPEN_CODE_NATIVE_DATA];
  const sourceArgs = ['--ro-bind', lower, OPEN_CODE_ORIGINAL_DATA,
    '--setenv', 'BG_OPENCODE_SOURCE_IDENTITY', `${origin.dev}:${origin.ino}`];
  const comparisonArgs = [...base, ...overlay, '--remount-ro', OPEN_CODE_NATIVE_DATA, ...sourceArgs];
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
    overlayArgs: [...base, ...overlay],
    comparisonArgs,
    dataArgs: fresh || needsMask
      ? [...base, ...maskArgs, ...sourceArgs, ...(fresh ? ['--bind', upper, OPEN_CODE_NATIVE_DATA] : [])]
      : comparisonArgs,
    fresh,
    needsMask,
    verifyPrepared: () => {
      verifyMask();
      const current = lstatSync(lower, { bigint: true });
      const preparedUpper = privateDirectory(upper);
      if (current.dev !== origin.dev || current.ino !== origin.ino ||
          preparedUpper.dev !== upperStat.dev || preparedUpper.ino !== upperStat.ino) throw openCodeWriteRuntimeError();
    },
    markReady: () => {
      guard(directory, claimedLayer);
      writeNewFile(ready, identity, claimedLayer);
    },
    rollback: (failure: BridgeError) => undoWritePreparation(undo, failure),
  };
}
