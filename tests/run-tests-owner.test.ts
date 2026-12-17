import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { currentTaskOwner, taskOwnerExitProven, type TaskOwner } from '../src/process-tree.js';
import { removeAbandonedTempDirectories } from '../src/temporary-directories.js';

test('regression: the test runner records owner identity and removes only old abandoned runs', { skip: process.platform !== 'linux' }, t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'runner-owner-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const temp = path.join(root, 'temp');
  mkdirSync(temp);
  const ownerModule = new URL('../src/process-tree.js', import.meta.url);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { currentTaskOwner } from ${JSON.stringify(ownerModule.href)}; console.log(JSON.stringify(currentTaskOwner('fixture')))`,
  ], { encoding: 'utf8', timeout: 5000 });
  assert.equal(child.status, 0, child.stderr);
  const ended = JSON.parse(child.stdout) as TaskOwner;
  if (!taskOwnerExitProven(ended)) return t.skip('Requires boot and PID identity');
  const live = currentTaskOwner('fixture');
  assert.ok(live.ownerStart && live.ownerPidNamespace);
  const old = new Date(Date.now() - 2 * 3600_000);
  function create(name: string, owner?: TaskOwner, stale = true) {
    const directory = path.join(temp, name);
    mkdirSync(directory, { mode: 0o700 });
    if (owner) {
      const { dev, ino, birthtimeNs } = lstatSync(directory, { bigint: true });
      const marker = path.join(directory, '.owner-pid');
      writeFileSync(marker, JSON.stringify({ ...owner, version: 1, dev: String(dev), ino: String(ino), birthtimeNs: String(birthtimeNs) }), { mode: 0o600 });
      if (stale) utimesSync(marker, old, old);
    }
    if (stale) utimesSync(directory, old, old);
    return directory;
  }
  const dead = create('agt-dead00', ended);
  const recent = create('agt-fresh0', ended, false);
  const running = create('agt-alive0', live);
  const unknown = create('agt-unseen');
  const previousBoot = `${live.ownerStart?.[0] === '0' ? '1' : '0'}0000000-0000-4000-8000-000000000000:1`;
  const rebooted = create('agt-boot00', { ...live, ownerStart: previousBoot });
  const changedStart = live.ownerStart.replace(/:\d+$/, live.ownerStart.endsWith(':1') ? ':2' : ':1');
  const reused = create('agt-reused', { ...live, ownerStart: changedStart });
  const wrongDirectory = create('agt-wrong0', ended);
  const wrongMarker = path.join(wrongDirectory, '.owner-pid');
  writeFileSync(wrongMarker, readFileSync(path.join(dead, '.owner-pid')));
  utimesSync(wrongMarker, old, old);
  const fixture = path.join(root, 'fixture.mjs');
  const result = path.join(root, 'owner.json');
  writeFileSync(fixture, `
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
writeFileSync(${JSON.stringify(result)}, readFileSync(path.join(tmpdir(), '.owner-pid')));
`);
  const env: NodeJS.ProcessEnv = { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp };
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, [
    fileURLToPath(new URL('../../scripts/run-tests.mjs', import.meta.url)), fixture,
  ], { env, encoding: 'utf8', timeout: 10_000 });
  assert.equal(run.status, 0, run.stderr);
  const owner = JSON.parse(readFileSync(result, 'utf8'));
  assert.equal(owner.ownerPid, run.pid);
  assert.match(owner.ownerStart, /^[0-9a-f-]{36}:\d+$/);
  assert.equal(owner.ownerPidNamespace, live.ownerPidNamespace);
  for (const directory of [dead, rebooted, reused]) assert.ok(!existsSync(directory));
  for (const directory of [recent, running, unknown, wrongDirectory]) assert.ok(existsSync(directory));
});

test('regression: sandbox scratch keeps its owner marker beside the directory and can be swept', { skip: process.platform !== 'linux' }, t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'scratch-owner-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tempModule = new URL('../src/temporary-directories.js', import.meta.url);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { makeOwnedTempDirectory } from ${JSON.stringify(tempModule.href)};
     console.log(makeOwnedTempDirectory(process.argv[1]));`,
    path.join(root, 'black-gravity-scratch-'),
  ], { encoding: 'utf8', timeout: 5000 });
  assert.equal(child.status, 0, child.stderr);
  const scratch = child.stdout.trim();
  const marker = `${scratch}.black-gravity-owner.json`;
  assert.ok(!existsSync(path.join(scratch, '.black-gravity-owner.json')));
  assert.equal(lstatSync(marker).mode & 0o777, 0o600);
  const owner = JSON.parse(readFileSync(marker, 'utf8')) as TaskOwner;
  if (!taskOwnerExitProven(owner)) return t.skip('Requires boot and PID identity');

  assert.deepEqual(removeAbandonedTempDirectories(root, Date.now() + 2 * 3600_000, []), [path.basename(scratch)]);
  assert.ok(!existsSync(scratch));
  assert.ok(!existsSync(marker));
});
