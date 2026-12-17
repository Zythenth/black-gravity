import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { detectBubblewrap, type BubblewrapDetection } from '../src/linux-executor.js';
import type { ExecutionRequest } from '../src/execution-contract.js';
import type { OpenCodeExecutionAdapter } from '../src/opencode-execution-adapter.js';
import { openCodeSandboxBase, removeOpenCodeWriteOverlay } from '../src/opencode-write-sandbox.js';
import { StateStore } from '../src/state-store.js';

const fixtures = fileURLToPath(new URL('../../tests', import.meta.url));
const overlaySupport = new Map<string, boolean>();

function canMountOpenCodeOverlay(detection: BubblewrapDetection): boolean {
  if (process.platform !== 'linux' || !detection.available || !detection.path) return false;
  const cached = overlaySupport.get(detection.path);
  if (cached !== undefined) return cached;
  const root = mkdtempSync(path.join(os.tmpdir(), 'bg-overlay-probe-'));
  const [lower, upper, work] = ['lower', 'upper', 'work'].map(name => path.join(root, name)) as [string, string, string];
  try {
    for (const directory of [lower, upper, work]) mkdirSync(directory, { mode: 0o700 });
    writeFileSync(path.join(lower, 'probe'), 'lower');
    const result = spawnSync(detection.path, [...openCodeSandboxBase(), '--overlay-src', lower,
      '--overlay', upper, work, '/merge', '--remount-ro', '/', '--', '/bin/sh', '-ec',
      '[ "$(cat /merge/probe)" = lower ]; printf upper > /merge/probe'], {
      cwd: '/', env: { PATH: '/usr/bin:/bin' }, stdio: 'ignore', timeout: 5000,
    });
    const copied = path.join(upper, 'probe');
    const supported = result.status === 0 && existsSync(copied) &&
      readFileSync(copied, 'utf8') === 'upper' && readFileSync(path.join(lower, 'probe'), 'utf8') === 'lower';
    overlaySupport.set(detection.path, supported);
    return supported;
  } finally {
    const scratch = path.join(work, 'work');
    if (existsSync(scratch)) rmdirSync(scratch);
    rmSync(root, { recursive: true, force: true });
  }
}

export function supportsOpenCodeOverlay(detection: BubblewrapDetection): boolean {
  const supported = canMountOpenCodeOverlay(detection);
  if (!supported && process.env.BLACK_GRAVITY_REQUIRE_BWRAP === '1') {
    const reason = detection.available
      ? 'Bubblewrap could not mount and write a private OpenCode overlay'
      : `Bubblewrap is unavailable (${detection.code}: ${detection.reason})`;
    assert.fail(`BLACK_GRAVITY_REQUIRE_BWRAP=1: ${reason}`);
  }
  return supported;
}

export function requireOpenCodeOverlay(t: TestContext, detection = detectBubblewrap()): boolean {
  if (supportsOpenCodeOverlay(detection)) return true;
  t.skip('Requires Linux Bubblewrap with a working private overlay');
  return false;
}

export function discardFixtureOverlays(stateDirectory: string): void {
  const data = path.join(stateDirectory, 'opencode-data');
  if (!existsSync(data)) return;
  for (const key of readdirSync(data)) {
    const release = fixtureWriteRuntime(stateDirectory, key).acquire();
    try {
      removeOpenCodeWriteOverlay(stateDirectory, key);
    } finally {
      release();
    }
  }
}

export function fixtureWriteRuntime(root: string, key = 'direct') {
  const stateDirectory = realpathSync(root);
  const state = new StateStore(stateDirectory);
  return { stateDirectory, key, protectedRoots: [], acquire: () => state.acquire('opencode-data-' + key) };
}

// Retain the older mocks' host-side observations in a dedicated fixture.
// Production containment tests use the real binary without these mounts.
export function openCodeBwrapFixture(root: string, detection: BubblewrapDetection, telemetry = path.join(root, 'opencode-observations')) {
  mkdirSync(telemetry, { recursive: true });
  const data = path.join(root, 'opencode-native-fixture');
  mkdirSync(path.join(data, 'opencode'), { mode: 0o700, recursive: true });
  const bwrapPath = path.join(root, 'opencode-bwrap-fixture');
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  writeFileSync(bwrapPath, `#!/bin/sh
case " $* " in
  *" /run/black-gravity-opencode "*)
    exec ${quote(detection.path!)} --ro-bind ${quote(fixtures)} ${quote(fixtures)} --bind ${quote(telemetry)} ${quote(telemetry)} "$@"
    ;;
esac
exec ${quote(detection.path!)} "$@"
`, { mode: 0o700 });
  return { bwrapPath, telemetry, env: { ...process.env, XDG_DATA_HOME: data } };
}

export function requireOpenCodeBwrap(t: TestContext, detection = detectBubblewrap()): detection is BubblewrapDetection & { path: string } {
  if (detection.available && detection.path) return true;
  if (process.env.BLACK_GRAVITY_REQUIRE_BWRAP === '1') assert.fail(detection.reason);
  t.skip('Requires Linux Bubblewrap');
  return false;
}

export function readOnlyOpenCodeFixture(
  root: string,
  detection: BubblewrapDetection & { path: string },
  options: { script?: string; readonlyFiles?: readonly string[]; telemetry?: string; namespaceStatus?: 'missing' | 'invalid' } = {},
) {
  const rootPath = realpathSync(root);
  const bwrapPath = path.join(rootPath, `read-only-bwrap${options.namespaceStatus ? `-${options.namespaceStatus}-status` : ''}`);
  const data = path.join(rootPath, 'read-only-fixture-data');
  mkdirSync(path.join(data, 'opencode'), { mode: 0o700, recursive: true });
  const readonlyFiles = [
    options.script ?? path.join(fixtures, 'mock-opencode.mjs'),
    path.join(fixtures, 'opencode-config-fixture.mjs'),
    ...(options.readonlyFiles ?? []),
  ];
  const flags = readonlyFiles.flatMap(file => ['--ro-bind', file, file]);
  if (options.telemetry) {
    mkdirSync(options.telemetry, { recursive: true, mode: 0o700 });
    flags.push('--bind', options.telemetry, options.telemetry);
  }
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const statusOverride = options.namespaceStatus === 'invalid' ? 'printf "invalid status\\n" >&3; ' : '';
  writeFileSync(bwrapPath, `#!/bin/sh
${options.namespaceStatus ? `if [ "$1" = --json-status-fd ]; then ${statusOverride}shift 2; fi\n` : ''}case " $* " in
  *" --share-net "*) exec ${[detection.path, ...flags].map(quote).join(' ')} "$@" ;;
esac
exec ${quote(detection.path)} "$@"
`, { mode: 0o700 });
  return { bwrapPath, env: { ...process.env, XDG_DATA_HOME: data } };
}

export async function assertReadOnlyOpenCodeRefused(adapter: OpenCodeExecutionAdapter, request: ExecutionRequest) {
  const started: unknown[] = [];
  await assert.rejects(adapter.execute(request, {
    onProcessStarted: pid => started.push(pid),
    onProcessLaunch: launch => started.push(launch),
  }), { code: 'OPENCODE_READ_ONLY_UNCONTAINED' });
  assert.deepEqual(started, []);
}

// Exercise the host process-tree/IPC accounting with real Bubblewrap still
// enclosing the selected CLI command. Ordinary sandbox launches are unchanged.
export function trackContainedFixtureAsProcessTree(
  t: TestContext, adapter: OpenCodeExecutionAdapter, select: (command: string, gateUtility?: boolean) => boolean,
) {
  const subject = adapter as unknown as {
    runContainedCommand(options: { commandArgs: readonly string[]; bwrapPath?: string; gateUtility?: boolean }): Promise<unknown>;
    wrapWithContainment(
      bwrapPath: string | undefined, cwd: string, executable: string, args: readonly string[],
      sandbox?: readonly string[], writableCopy?: boolean, statusFd?: number,
    ): { command: string; args: string[]; containment: string };
  };
  const run = subject.runContainedCommand.bind(subject);
  const wrap = subject.wrapWithContainment.bind(subject);
  t.mock.method(subject, 'runContainedCommand', (options: Parameters<typeof run>[0]) => {
    if (!select(options.commandArgs[0]!, options.gateUtility)) return run(options);
    const bwrap = options.bwrapPath;
    assert.ok(bwrap, 'Process tracking fixture must launch under real Bubblewrap');
    const wrapping = t.mock.method(subject, 'wrapWithContainment', (...[candidate, ...args]: Parameters<typeof wrap>) => {
      assert.equal(candidate, undefined);
      return { ...wrap(bwrap, ...args), containment: 'process-tree' };
    });
    try {
      // The command is constructed synchronously before the first await.
      return run({ ...options, bwrapPath: undefined });
    } finally {
      wrapping.mock.restore();
    }
  });
}
