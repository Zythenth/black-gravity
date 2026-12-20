import { accessSync, chmodSync, constants, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync, type Stats } from 'node:fs';
import path from 'node:path';
import { LINUX_SYSTEM_ROOTS } from './linux-executor.js';
import { hasLinuxMountAlias, linuxMounts } from './temporary-directories.js';
import { BridgeError, OPENCODE_WRITE_DATA_DIRECTORY } from './types.js';
import { assertNoLinkAncestrySync } from './workspace-paths.js';

export const OPENCODE_WRITE_UNCONTAINED = 'OPENCODE_WRITE_UNCONTAINED';
export const OPENCODE_READ_ONLY_UNCONTAINED = 'OPENCODE_READ_ONLY_UNCONTAINED';
export const OPENCODE_WRITE_RUNTIME_CLEANUP_FAILED = 'OPENCODE_WRITE_RUNTIME_CLEANUP_FAILED';
export const OPENCODE_LEGACY_DATA = 'OPENCODE_LEGACY_DATA';
export const OPEN_CODE_RUNTIME = '/run/black-gravity-opencode';
export const OPEN_CODE_NATIVE_DATA = `${OPEN_CODE_RUNTIME}/data/opencode`;
export const OPEN_CODE_DATABASE = `${OPEN_CODE_NATIVE_DATA}/opencode.db`;
export const OPEN_CODE_ORIGINAL_DATA = `${OPEN_CODE_RUNTIME}/original`;
const runtime = OPEN_CODE_RUNTIME;
const databaseFiles = ['opencode.db', 'opencode.db-wal', 'opencode.db-shm', 'opencode.db-journal'];
const writeSafety = 'OpenCode 2.4.3 can remove worktrees with its file-edit permission, so write tasks require filesystem containment. agy remains available for write tasks.';
const systemRoots = LINUX_SYSTEM_ROOTS.filter(root => root !== '/opt' && root !== '/nix/store');
const readOnlySystemPaths = [
  '/lib', '/lib32', '/lib64', '/libx32', '/usr/lib', '/usr/lib32', '/usr/lib64', '/usr/libx32',
  '/bin/sh', '/bin/true', '/usr/bin/env', '/usr/bin/git', '/usr/bin/rg', '/etc/ld.so.cache',
  '/etc/ssl/certs', '/etc/pki/tls/certs', '/etc/pki/ca-trust/extracted', '/usr/share/ca-certificates',
  '/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf',
];
const fixedMounts = [...systemRoots, '/proc', '/dev', runtime];

export interface OpenCodeWriteRuntime {
  stateDirectory: string;
  key: string;
  protectedRoots: readonly string[];
  acquire: () => () => void;
}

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

export function requireOpenCodeWriteContainment(platform: NodeJS.Platform, bwrap?: string): string {
  if (platform === 'linux' && bwrap) return bwrap;
  throw openCodeWritePathError(
    platform === 'linux'
      ? 'Working Bubblewrap containment is unavailable on Linux.'
      : 'This platform has no supported OpenCode write containment.',
    platform === 'linux'
      ? 'Install or enable Bubblewrap with unprivileged user namespaces.'
      : 'Use a Linux host with working Bubblewrap for OpenCode writes.',
  );
}

export function requireOpenCodeReadContainment(bwrap?: string): string {
  if (process.platform === 'linux' && bwrap) return bwrap;
  throw new BridgeError(OPENCODE_READ_ONLY_UNCONTAINED, 'OpenCode read-only execution requires working Bubblewrap on Linux.');
}

export function openCodeWriteRuntimeError(
  reason = 'The private OpenCode data directory could not be mounted or prepared.',
  guidance = 'Check the native database and the permissions of private storage.',
): BridgeError {
  return new BridgeError('OPENCODE_WRITE_RUNTIME_UNAVAILABLE', `${reason} ${guidance} ${writeSafety}`);
}

function legacyDataError(): BridgeError {
  return new BridgeError(OPENCODE_LEGACY_DATA,
    'This OpenCode session predates the isolated lineage database format. Start a new task and discard the old copy when no longer needed.');
}

function contains(root: string, entry: string): boolean {
  const relative = path.relative(root, entry);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

const overlaps = (left: string, right: string) => contains(left, right) || contains(right, left);

function exposesNativeData(native: string, bindSources: readonly string[]): boolean {
  const sources = bindSources.flatMap(source => {
    try { return [realpathSync(source)]; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return [source];
    }
  });
  const mounts = linuxMounts();
  const backing = mounts.filter(mount => contains(mount.point, native))
    .sort((left, right) => right.point.length - left.point.length)[0];
  if (!backing) throw openCodeWriteRuntimeError();
  const target = path.join(backing.origin, path.relative(backing.point, native));
  return mounts.some(({ device, point, origin }) => device === backing.device && sources.some(source => {
    if (contains(source, point)) return overlaps(origin, target);
    return contains(point, source) && overlaps(path.join(origin, path.relative(point, source)), target);
  }));
}

export function openCodeNativeDataDirectory(env: NodeJS.ProcessEnv): string {
  const home = env.HOME || env.USERPROFILE;
  const dataHome = env.XDG_DATA_HOME || (home && path.join(home, '.local', 'share'));
  if (!dataHome || !path.isAbsolute(dataHome) || dataHome.includes('\0')) throw openCodeWriteRuntimeError();
  return path.join(dataHome, 'opencode');
}

export function canonicalOpenCodeDataPath(directory: string): string {
  try {
    return realpathSync(directory);
  } catch (error) {
    const parent = path.dirname(directory);
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === directory || optionalStat(directory)) {
      throw openCodeWriteRuntimeError();
    }
    return path.join(canonicalOpenCodeDataPath(parent), path.basename(directory));
  }
}

export function assertUnaliasedOpenCodePaths(roots: readonly string[], includeAncestors = true): void {
  if (hasLinuxMountAlias(roots, includeAncestors)) {
    throw openCodeWritePathError('OpenCode write paths contain or alias an existing filesystem mount.',
      'Use separate directories without bind mounts or aliases.');
  }
}

function optionalStat(file: string): Stats | undefined {
  return lstatSync(file, { throwIfNoEntry: false });
}

function cachedRipgrep(env: NodeJS.ProcessEnv, native: string | undefined, protectedRoots: readonly string[]): string | undefined {
  const home = env.HOME || env.USERPROFILE;
  const cacheHome = env.XDG_CACHE_HOME || (home && path.join(home, '.cache'));
  if (!process.getuid || !cacheHome || !path.isAbsolute(cacheHome) || cacheHome.includes('\0')) return;
  try {
    const bin = realpathSync(path.join(cacheHome, 'opencode', 'bin'));
    const rg = path.join(bin, 'rg');
    const file = lstatSync(rg);
    if (!file.isFile() || file.uid !== process.getuid() || file.nlink !== 1 || (file.mode & 0o022) !== 0 ||
        protectedRoots.some(root => contains(root, rg)) ||
        (native && (contains(native, rg) || exposesNativeData(native, [rg])))) return;
    accessSync(rg, constants.X_OK);
    return rg;
  } catch {
    // A missing or unusable optional cache entry does not block the sandbox.
    return;
  }
}

function privateDirectory(directory: string): Stats {
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700))) {
    throw openCodeWriteRuntimeError();
  }
  return stat;
}

function overlayDirectory(stateDirectory: string, key: string): string {
  if (!/^[a-z0-9-]{1,120}$/.test(key)) throw openCodeWriteRuntimeError();
  return path.join(stateDirectory, OPENCODE_WRITE_DATA_DIRECTORY, key);
}

export function openCodeRuntimeDataPath(stateDirectory: string, key?: string): string {
  return key === undefined ? path.join(stateDirectory, OPENCODE_WRITE_DATA_DIRECTORY) :
    path.join(overlayDirectory(stateDirectory, key), 'data', 'opencode');
}

export function assertOpenCodeDataLayout(stateDirectory: string, key: string, resume: boolean, readOnly = false): boolean {
  const directory = overlayDirectory(stateDirectory, key);
  try {
    assertNoLinkAncestrySync(directory, stateDirectory);
    if (!optionalStat(directory)) {
      if (resume) throw legacyDataError();
      return false;
    }
    privateDirectory(directory);
    if (legacyOpenCodeDataDirectory(directory)) throw legacyDataError();
    const marker = optionalStat(path.join(directory, 'minimal-v1'));
    if (!marker?.isFile() || marker.nlink !== 1 || marker.size !== 0 ||
        (process.getuid && (marker.uid !== process.getuid() || (marker.mode & 0o777) !== 0o600))) {
      throw openCodeWriteRuntimeError();
    }
    return true;
  } catch (error) {
    const failure = error instanceof BridgeError && error.code !== 'UNSAFE_PROJECT_PATH' ? error : openCodeWriteRuntimeError();
    throw readOnly ? openCodeReadDiagnostic(failure) : failure;
  }
}

export function legacyOpenCodeDataDirectory(directory: string): boolean {
  const info = optionalStat(directory);
  return !!info?.isDirectory() && readdirSync(directory).some(name =>
    name === 'lower-identity' || name === 'upper' || name === 'work' || name.startsWith('sqlite-mask'));
}

function assertUnmountedOverlay(directory: string): void {
  if (process.platform === 'linux' && hasLinuxMountAlias([directory], false)) throw openCodeWriteRuntimeError();
}

// The caller holds the runtime lock, including for legacy overlays.
export function removeOpenCodeWriteOverlay(stateDirectory: string, key: string): void {
  const directory = overlayDirectory(stateDirectory, key);
  try {
    assertNoLinkAncestrySync(directory, stateDirectory);
    const parent = path.dirname(directory);
    if (!optionalStat(parent)) return;
    privateDirectory(parent);
    if (!optionalStat(directory)) return;
    privateDirectory(directory);
    assertUnmountedOverlay(directory);
    for (const name of ['work', 'sqlite-mask-work']) {
      const work = path.join(directory, name);
      if (!optionalStat(work)) continue;
      const workStat = privateDirectory(work);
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

export function openCodeSandboxBase(readOnly = false): string[] {
  return [
    '--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session',
    ...(readOnly ? readOnlySystemPaths : systemRoots).flatMap(root => ['--ro-bind-try', root, root]),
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
  readOnly = false,
) {
  const { stateDirectory, key, protectedRoots } = runtimeState;
  const directory = overlayDirectory(stateDirectory, key);
  const local = openCodeRuntimeDataPath(stateDirectory, key);
  const dataHome = path.dirname(local);
  let created: Stats | undefined;
  const rollback = (failure: BridgeError) => {
    if (!created) return;
    try {
      const current = privateDirectory(directory);
      if (current.dev !== created.dev || current.ino !== created.ino) throw openCodeWriteRuntimeError();
      assertNoLinkAncestrySync(local, directory);
      if (optionalStat(local)) {
        assertUnmountedOverlay(directory);
        const files = readdirSync(local).map(name => {
          const target = path.join(local, name);
          const entry = lstatSync(target);
          return { target, safe: databaseFiles.includes(name) && entry.isFile() && entry.nlink === 1 &&
            (!process.getuid || (entry.uid === process.getuid() && (entry.mode & 0o022) === 0)) };
        });
        if (files.some(file => !file.safe)) {
          for (const file of files) if (file.safe) rmSync(file.target);
          throw openCodeWriteRuntimeError();
        }
      }
      removeOpenCodeWriteOverlay(stateDirectory, key);
    } catch {
      throw new BridgeError(OPENCODE_WRITE_RUNTIME_CLEANUP_FAILED,
        `Could not roll back the private OpenCode SQLite preparation. ${failure.message}`);
    }
  };
  try {
    const fresh = !assertOpenCodeDataLayout(stateDirectory, key, false);
    const ready = path.join(directory, 'minimal-v1');
    if (!fresh) {
      privateDirectory(dataHome);
      privateDirectory(local);
    }

    const native = env.XDG_DATA_HOME || env.HOME || env.USERPROFILE ? openCodeNativeDataDirectory(env) : undefined;
    const origin = native && lstatSync(native, { bigint: true, throwIfNoEntry: false }) || undefined;
    const source = native && canonicalOpenCodeDataPath(native);
    if (!protectedRoots.every(root => path.isAbsolute(root))) throw openCodeWriteRuntimeError();
    const roots = [copy, stateDirectory, ...protectedRoots].map(root => realpathSync(root));
    const state = lstatSync(stateDirectory);
    if (!state.isDirectory() || (process.getuid && (state.uid !== process.getuid() || (state.mode & 0o022) !== 0)) ||
        roots[1] !== stateDirectory) {
      throw openCodeWriteRuntimeError(
        'The bridge state directory must be a canonical directory owned by the current user without group or other write permission.',
        'Use a private state directory (mode 0700).');
    }
    const copyStat = lstatSync(copy);
    if (!copyStat.isDirectory() || roots.slice(1).some(root => {
      const stat = lstatSync(root);
      return stat.dev === copyStat.dev && stat.ino === copyStat.ino;
    })) {
      throw openCodeWritePathError('The OpenCode working directory is not a directory or aliases a protected directory.',
        'Use a separate, real working directory.');
    }
    if (origin?.isSymbolicLink() ||
        (source && [copy, config, executable, ...roots].some(root => overlaps(source, root))) ||
        [copy, config, executable].some(root => overlaps(directory, root)) ||
        realpathSync(copy) !== copy ||
        [...roots, ...(source ? [source] : [])].some(root => fixedMounts.some(mount => overlaps(root, mount))) ||
        roots.some(root => overlaps(root, config) || overlaps(root, executable))) {
      throw openCodeWritePathError('OpenCode write paths overlap trusted sandbox mounts or resolve through an alias.',
        'Use separate canonical directories for the project, native data and bridge storage.');
    }
    if (process.platform === 'linux') assertUnaliasedOpenCodePaths([copy, directory, ...(source ? [source] : [])]);
    if (source && exposesNativeData(source, [...(readOnly ? readOnlySystemPaths : systemRoots), copy, executable, config, directory])) {
      throw openCodeWritePathError('A sandbox mount aliases the native OpenCode data directory.',
        'Use separate directories without bind mounts or aliases.');
    }
    if (source && origin) {
      if (!origin.isDirectory() || (process.getuid && origin.uid !== BigInt(process.getuid()))) {
        throw openCodeWriteRuntimeError('The native OpenCode data path is not a directory owned by the current user.',
          'Use the native data directory for the current OpenCode user.');
      }
      if (process.getuid && (origin.mode & 0o022n) !== 0n) throw nativeModeError();
      accessSync(source, constants.R_OK | constants.X_OK);
      for (const name of databaseFiles) {
        const file = path.join(source, name);
        const stat = optionalStat(file);
        if (!stat) continue;
        if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) {
          throw openCodeWriteRuntimeError(`Native OpenCode file ${name} is not a regular, singly linked file owned by the current user.`,
            'Check the location, file type and owner of the native OpenCode database and sidecars.');
        }
        if (process.getuid && (stat.mode & 0o022) !== 0) throw nativeModeError(name);
      }
    }

    mkdirSync(path.dirname(directory), { mode: 0o700, recursive: true });
    privateDirectory(path.dirname(directory));
    if (fresh) {
      mkdirSync(directory, { mode: 0o700 });
      created = privateDirectory(directory);
      mkdirSync(local, { mode: 0o700, recursive: true });
    }

    // The trusted helper needs the host Node runtime even when the CLI uses fewer mounts.
    const base = openCodeSandboxBase();
    const executionBase = readOnly ? openCodeSandboxBase(true) : base;
    const privateMount = ['--bind', local, OPEN_CODE_NATIVE_DATA];
    const sourceArgs = source && origin ? ['--ro-bind', source, OPEN_CODE_ORIGINAL_DATA,
      '--setenv', 'BG_OPENCODE_SOURCE_IDENTITY', `${origin.dev}:${origin.ino}`] : [];
    const dataArgs = [...base, ...(fresh ? privateMount : ['--ro-bind', local, OPEN_CODE_NATIVE_DATA]),
      ...(fresh ? sourceArgs : [])];
    const comparisonArgs = [...base, '--ro-bind', local, OPEN_CODE_NATIVE_DATA, ...sourceArgs];
    const configArgs = [...executionBase, '--share-net', '--ro-bind', executable, executable, '--ro-bind', config, config];
    const cache = `${runtime}/cache`;
    const rg = cachedRipgrep(env, source, roots);
    if (rg) configArgs.push('--ro-bind', rg, `${cache}/opencode/bin/rg`);
    if (!readOnly) {
      // The resolver may live under /run; mount only that file.
      try {
        const resolver = realpathSync('/etc/resolv.conf');
        if (contains('/run', resolver) && lstatSync(resolver).isFile() && !overlaps(runtime, resolver) &&
            (!source || !exposesNativeData(source, [resolver])) && !roots.some(root => contains(root, resolver))) {
          configArgs.push('--ro-bind', resolver, resolver);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    for (const key of Object.keys(env)) {
      if (/^(?:HOME|USERPROFILE|APPDATA|LOCALAPPDATA|HOMEDRIVE|HOMEPATH|XDG_(?:DATA_HOME|CACHE_HOME|STATE_HOME|RUNTIME_DIR|DATA_DIRS)|TMPDIR|TMP|TEMP|DBUS_SESSION_BUS_ADDRESS|GNOME_KEYRING_CONTROL|GNOME_KEYRING_PID)$/i.test(key)) {
        delete env[key];
      }
    }
    Object.assign(env, {
      HOME: `${runtime}/home`,
      USERPROFILE: `${runtime}/home`,
      APPDATA: `${runtime}/data`,
      LOCALAPPDATA: `${runtime}/cache`,
      XDG_CACHE_HOME: cache,
      XDG_DATA_HOME: `${runtime}/data`,
      XDG_STATE_HOME: `${runtime}/state`,
      XDG_RUNTIME_DIR: `${runtime}/xdg`,
      XDG_DATA_DIRS: `${runtime}/empty`,
      TMPDIR: runtime, TMP: runtime, TEMP: runtime,
      SHELL: '/bin/sh',
      ...(!readOnly ? { PATH: '/usr/bin:/bin' } : {}),
    });

    return {
      args: [...configArgs, '--dir', env.HOME!, ...privateMount],
      configArgs: [...configArgs, '--dir', env.HOME!, '--dir', `${runtime}/data`],
      comparisonArgs, dataArgs, fresh, rollback,
      markReady: () => {
        const current = privateDirectory(directory);
        if (!created || current.dev !== created.dev || current.ino !== created.ino) throw openCodeWriteRuntimeError();
        writeFileSync(ready, '', { mode: 0o600, flag: 'wx', flush: true });
      },
    };
  } catch (error) {
    const cause = error instanceof BridgeError ? error : openCodeWriteRuntimeError();
    const failure = readOnly ? openCodeReadDiagnostic(cause) : cause;
    rollback(failure);
    throw failure;
  }
}

export function openCodeReadDiagnostic(error: BridgeError): BridgeError {
  const message = error.message.replace(/^OpenCode write refused: /, 'OpenCode read-only execution refused: ')
    .replace('OpenCode write paths', 'OpenCode sandbox paths').replace(` ${writeSafety}`, '');
  return message === error.message ? error : new BridgeError(error.code, message);
}
