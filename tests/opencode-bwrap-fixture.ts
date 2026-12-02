import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { detectBubblewrap, type BubblewrapDetection } from '../src/linux-executor.js';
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
