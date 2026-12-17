import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { chmodSync, chownSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { detectBubblewrap } from '../src/linux-executor.js';
import { OpenCodeExecutionAdapter } from '../src/opencode-execution-adapter.js';
import { openCodeWriteSandbox } from '../src/opencode-write-sandbox.js';
import { requireOpenCodeBwrap } from './opencode-bwrap-fixture.js';

const cli = `
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const [fixture, command] = process.argv.slice(1);
const { outside, sentinels, launch } = JSON.parse(fixture);
if (launch) writeFileSync(launch, command);
if (command === '--version') {
  console.log('opencode v2.4.3');
} else if (command === 'debug') {
  const directory = path.join(process.env.XDG_CONFIG_HOME, 'opencode');
  const file = path.join(directory, 'opencode.json');
  console.log(JSON.stringify([
    { type: 'directory', path: directory },
    { type: 'document', path: file, info: JSON.parse(readFileSync(file, 'utf8')) },
    { type: 'document', info: JSON.parse(process.env.OPENCODE_CONFIG_CONTENT) },
  ]));
} else if (command === 'models') {
  if (sentinels.some(file => existsSync(file)) || existsSync(outside) ||
      !existsSync(path.join(process.env.XDG_DATA_HOME, 'opencode', 'opencode.db'))) {
    throw new Error('Model catalog had the wrong filesystem view');
  }
  console.log('fixture/model');
} else {
  for await (const _ of process.stdin) {}
  const rejects = (operation) => {
    try { operation(); return false; } catch (error) { return ['ENOENT', 'EROFS', 'EACCES'].includes(error.code); }
  };
  const paths = [
    path.join(process.env.HOME, 'home-fixture'),
    path.join(process.env.XDG_DATA_HOME, 'opencode', 'log', 'fixture'),
    path.join(process.env.XDG_CACHE_HOME, 'cache-fixture'),
    path.join(process.env.XDG_STATE_HOME, 'state-fixture'),
    path.join(process.env.TMPDIR, 'temp-fixture'),
  ];
  const report = {
    deniedReads: sentinels.map(file => rejects(() => readFileSync(file))),
    hostWriteDenied: rejects(() => writeFileSync(outside, 'changed')),
    copyReadable: readFileSync('source.txt', 'utf8') === 'unchanged',
    copyWriteDenied: rejects(() => writeFileSync('source.txt', 'changed')),
    databasePresent: existsSync(path.join(process.env.XDG_DATA_HOME, 'opencode', 'opencode.db')),
    privateWrites: paths.map(file => !rejects(() => {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, 'private');
      if (readFileSync(file, 'utf8') !== 'private') throw new Error('Unexpected private contents');
    })),
  };
  console.log(JSON.stringify({ type: 'text', part: { text: JSON.stringify(report) } }));
  console.log(JSON.stringify({ type: 'step_finish', sessionID: 'ses_isolation', part: { type: 'step-finish' } }));
}
`;

function setup(t: TestContext, bwrapPath?: string) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'bg-read-only-mounts-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const workingDirectory = path.join(root, 'copy');
  mkdirSync(workingDirectory);
  const source = path.join(workingDirectory, 'source.txt');
  writeFileSync(source, 'unchanged');
  const sentinels = [
    '.claude/fixture', '.gemini/antigravity-cli/conversations/fixture', '.local/share/opencode/fixture',
    '.black-gravity/fixture', '.ssh/fixture',
  ].map(relative => path.join(home, relative));
  for (const file of sentinels) {
    mkdirSync(path.dirname(file), { mode: 0o700, recursive: true });
    writeFileSync(file, 'synthetic sentinel');
  }
  const outside = path.join(root, 'outside');
  const launch = path.join(root, 'launch');
  writeFileSync(outside, 'unchanged');
  const adapter = new OpenCodeExecutionAdapter({
    executable: process.execPath, env: { HOME: home, USERPROFILE: home },
    containment: bwrapPath ? 'auto' : 'none', bwrapPath,
    prefixArgs: ['--input-type=module', '-e', cli, '--', JSON.stringify({ outside, sentinels, launch: bwrapPath ? undefined : launch })],
  });
  return {
    adapter, launch, outside, source, sentinels,
    run: () => adapter.execute({ taskId: 'fixture', workingDirectory, prompt: 'inspect', mode: 'read-only', role: 'implementer' }),
  };
}

test('regression: read-only OpenCode can write only inside its private profile', async t => {
  const detection = detectBubblewrap();
  if (!requireOpenCodeBwrap(t, detection)) return;
  const fixture = setup(t, detection.path);
  assert.deepEqual(await fixture.adapter.listModels(), [{ id: 'fixture/model' }]);
  const result = await fixture.run();
  assert.ok(result.status === 'completed', JSON.stringify(result));
  assert.deepEqual(JSON.parse(result.response), {
    deniedReads: fixture.sentinels.map(() => true),
    hostWriteDenied: true,
    copyReadable: true,
    copyWriteDenied: true,
    databasePresent: true,
    privateWrites: [true, true, true, true, true],
  });
  for (const file of [fixture.outside, fixture.source]) assert.equal(readFileSync(file, 'utf8'), 'unchanged');
  for (const file of fixture.sentinels) assert.equal(readFileSync(file, 'utf8'), 'synthetic sentinel');
});

test('regression: read-only runs and model discovery refuse to spawn without Bubblewrap', async t => {
  const fixture = setup(t);
  const refusal = { code: 'OPENCODE_READ_ONLY_UNCONTAINED', message: 'OpenCode read-only execution requires working Bubblewrap on Linux.' };
  await assert.rejects(fixture.run(), refusal);
  await assert.rejects(fixture.adapter.listModels(), refusal);
  assert.ok(!existsSync(fixture.launch));
  assert.equal(await fixture.adapter.version(), '2.4.3');
  assert.equal(readFileSync(fixture.launch, 'utf8'), '--version');
});

const sandboxRipgrep = '/run/black-gravity-opencode/cache/opencode/bin/rg';
const linuxOnly = { skip: process.platform !== 'linux' };

function ripgrepFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'bg-opencode-rg-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const cache = path.join(home, '.cache');
  const native = path.join(home, '.local', 'share', 'opencode');
  const copy = path.join(root, 'copy');
  const config = path.join(root, 'config');
  const stateDirectory = path.join(root, 'state');
  const executable = realpathSync(process.execPath);
  for (const dir of [home, copy, config, stateDirectory]) mkdirSync(dir, { mode: 0o700 });
  mkdirSync(native, { recursive: true, mode: 0o700 });
  let key = 0;
  return {
    root, cache, native,
    sandbox: (readOnly: boolean, cacheHome?: string) => openCodeWriteSandbox(copy, executable, config,
      { HOME: home, XDG_CACHE_HOME: cacheHome }, { stateDirectory, key: `ripgrep-${++key}`, protectedRoots: [] }, readOnly),
  };
}

function writeCachedRipgrep(cache: string): string {
  const file = path.join(cache, 'opencode', 'bin', 'rg');
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, '#!/bin/sh\nprintf "%s\\n" "cached ripgrep fixture"\n', { mode: 0o700 });
  return file;
}

function bindMounts(args: readonly string[]): string[][] {
  return args.flatMap((arg, i) => /^--(?:ro-)?bind(?:-try)?$/.test(arg) ? [args.slice(i, i + 3)] : []);
}

test('regression: contained OpenCode binds cached ripgrep read-only', linuxOnly, t => {
  const fixture = ripgrepFixture(t);
  const defaultRipgrep = writeCachedRipgrep(fixture.cache);
  const configuredCache = path.join(fixture.root, 'configured-cache');
  const configuredRipgrep = writeCachedRipgrep(configuredCache);
  for (const readOnly of [true, false]) {
    for (const [cache, rg] of [[undefined, defaultRipgrep], [configuredCache, configuredRipgrep]] as const) {
      const mounts = bindMounts(fixture.sandbox(readOnly, cache).args);
      assert.deepEqual(mounts.filter(([, , target]) => target === sandboxRipgrep), [['--ro-bind', rg, sandboxRipgrep]]);
    }
  }
});

test('preservation: contained OpenCode skips unsafe cached ripgrep', linuxOnly, t => {
  const fixture = ripgrepFixture(t);
  const rg = writeCachedRipgrep(fixture.cache);
  for (const mode of [0o720, 0o702, 0o600]) {
    chmodSync(rg, mode);
    assert.ok(!fixture.sandbox(true).args.includes(sandboxRipgrep), `unexpected bind for mode ${mode.toString(8)}`);
  }
  chmodSync(rg, 0o700);
  if (process.getuid?.() === 0) {
    const gid = process.getgid!();
    chownSync(rg, 1, gid);
    assert.ok(!fixture.sandbox(true).args.includes(sandboxRipgrep), 'unexpected bind for foreign-owned ripgrep');
    chownSync(rg, 0, gid);
  }
  const target = path.join(fixture.root, 'rg-target');
  writeFileSync(target, readFileSync(rg), { mode: 0o700 });
  rmSync(rg);
  symlinkSync(target, rg);
  assert.ok(!fixture.sandbox(true).args.includes(sandboxRipgrep), 'unexpected bind for symlinked ripgrep');
});

test('preservation: contained OpenCode skips an absent cached ripgrep', linuxOnly, t => {
  const fixture = ripgrepFixture(t);
  mkdirSync(path.join(fixture.cache, 'opencode', 'bin'), { recursive: true, mode: 0o700 });
  for (const readOnly of [true, false]) assert.ok(!fixture.sandbox(readOnly).args.includes(sandboxRipgrep));
});

test('regression: contained OpenCode mounts only ripgrep from the cache and none from native data', linuxOnly, t => {
  const fixture = ripgrepFixture(t);
  const rg = writeCachedRipgrep(fixture.cache);
  writeFileSync(path.join(path.dirname(rg), 'opencode-pty'), 'unrelated cache entry');
  const cacheMounts = bindMounts(fixture.sandbox(true).args).filter(([, source]) => source &&
    (source === '/' || source === fixture.cache || source.startsWith(`${fixture.cache}/`) || fixture.cache.startsWith(`${source}/`)));
  assert.deepEqual(cacheMounts, [['--ro-bind', rg, sandboxRipgrep]]);

  const nativeCache = path.join(fixture.native, 'cache');
  const nativeRipgrep = writeCachedRipgrep(nativeCache);
  const mounts = bindMounts(fixture.sandbox(true, nativeCache).args);
  assert.ok(!mounts.some(([, source, target]) => source === nativeRipgrep || target === sandboxRipgrep));
});

test('regression: Bubblewrap executes cached ripgrep in both OpenCode modes', t => {
  const detection = detectBubblewrap();
  if (!requireOpenCodeBwrap(t, detection)) return;
  const fixture = ripgrepFixture(t);
  writeCachedRipgrep(fixture.cache);
  for (const readOnly of [true, false]) {
    const result: SpawnSyncReturns<string> = spawnSync(detection.path, [
      ...fixture.sandbox(readOnly).args, '--remount-ro', '/', '--', sandboxRipgrep,
    ], { cwd: '/', env: {}, encoding: 'utf8', timeout: 5000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'cached ripgrep fixture\n');
  }
});
