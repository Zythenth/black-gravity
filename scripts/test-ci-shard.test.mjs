import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { listProcessIdentities, reconcileTrackedProcesses } from '../dist/src/process-tree.js';
import { ciQueues, runTestQueue, workerLimit } from './test-ci-shard.mjs';
import { required as bwrapCases } from './require-linux-bwrap-tmp.mjs';
import { testRunnerArgs, testTempEnv } from './require-windows-lpac-git.mjs';
import { cleanWindowsWorker, control, createWindowsController, windowsWorker } from './test-worker.mjs';

const script = new URL('./test-ci-shard.mjs', import.meta.url);
const budget = 60_000;
const environment = { ...process.env };
delete environment.NODE_TEST_CONTEXT;

test('worker ceiling has one strict input and cannot be raised with a CLI flag', () => {
  assert.equal(workerLimit(), 1);
  for (const value of ['1', '2', '3', '4']) assert.equal(workerLimit(value), Number(value));
  for (const value of ['', '0', '-1', '+2', '02', '2.0', '2e0', ' 2', '2\n', '2 3', '5', 'Infinity']) {
    assert.throws(() => workerLimit(value), /BRIDGE_TEST_WORKERS/);
  }
  const result = spawnSync(process.execPath, [fileURLToPath(script), '1', '1', '--workers=4'], {
    encoding: 'utf8', env: { ...environment, BRIDGE_TEST_WORKERS: '1' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 2, result.stderr);
  assert.throws(() => testRunnerArgs(['--test-isolation=none', 'suite.js'], false), /requires --test-isolation=process/);
  assert.deepEqual(testRunnerArgs(['dist/tests/*.test.js'], false),
    ['--test', '--test-isolation=process', '--test-concurrency=1', 'dist/tests/*.test.js']);
});

const timingRows = JSON.parse(readFileSync(new URL('./test-timings.json', import.meta.url), 'utf8')).slice(1, -1);

test('only admitted stems use the pool, in descending platform weight', () => {
  const requiredSerial = [
    'agy-execution-adapter', 'agy-projects', 'bridge', 'execution-identity', 'features', 'fixed-workspace',
    'opencode-effort', 'peer-input', 'windows-aliases', 'windows-dos', 'windows-executor', 'windows-lpac-canonical',
    'windows-mcp', 'windows-permissions', 'windows-recovery', 'workflow-runtime', 'agy-read-only-policy', 'agent-config',
  ];
  const file = stem => `dist/tests/${stem}.test.js`;
  const files = timingRows.map(([stem]) => file(stem));
  for (const platform of [1, 2]) {
    const weights = Object.fromEntries(timingRows.map(row => [row[0], row[platform]]));
    const { parallel, serial } = ciQueues({
      files, tasks: [], childEnv: {}, testWeights: weights, requireWindowsLpacGit: true,
    });
    assert.equal(parallel.length, 47);
    assert.deepEqual([...parallel, ...serial].map(item => item.label).sort(), files.toSorted());
    const serialFiles = new Set(serial.map(item => item.label));
    for (const stem of requiredSerial) assert.ok(serialFiles.has(file(stem)), stem);
    const measured = parallel.map(item => weights[path.basename(item.label, '.test.js')]);
    assert.deepEqual(measured, measured.toSorted((a, b) => b - a));
    assert.deepEqual([...parallel, ...serial].filter(item => item.args.some(arg => arg.includes('require-windows-lpac-git'))).map(item => item.label),
      [file('windows-executor')]);
  }
});

test('only the exact Linux executor test gets a /tmp worker root', () => {
  const executor = 'dist/tests/linux-executor.test.js';
  const { parallel, serial } = ciQueues({
    files: [executor, 'dist/tests/workflows.test.js', 'dist/tests/linux-executor-extra.test.js', 'dist/other/linux-executor.test.js'],
    tasks: [], childEnv: {}, testWeights: {},
  });
  assert.ok(serial.some(item => item.label === executor));
  const overrides = [...parallel, ...serial].filter(item => item.tempRoot !== undefined)
    .map(item => [item.label, item.tempRoot]);
  assert.deepEqual(overrides, process.platform === 'linux' ? [[executor, '/tmp']] : []);
});

test('the Windows package task drops runtime overrides regardless of environment key case', () => {
  const childEnv = {
    BRIDGE_WINDOWS_NODE_RUNTIME: 'portable',
    Bridge_Windows_Node_Runtime: 'portable',
    BRIDGE_WINDOWS_NODE_RUNTIME_EXTRA: 'preserved',
  };
  const { serial: [file, pkg] } = ciQueues({
    files: ['dist/tests/windows-executor.test.js'],
    tasks: [{ name: 'test:package', command: 'npm run test:package', dropEnv: ['BRIDGE_WINDOWS_NODE_RUNTIME'] }],
    childEnv,
    testWeights: {},
  });
  assert.deepEqual(file.env, childEnv);
  assert.deepEqual(pkg.env, process.platform === 'win32' ? { BRIDGE_WINDOWS_NODE_RUNTIME_EXTRA: 'preserved' } : childEnv);
});

const queueProgram = `
  import { readFileSync } from 'node:fs';
  import { runTestQueue } from ${JSON.stringify(script.href)};
  const { queues, limit } = JSON.parse(readFileSync('queue.json', 'utf8'));
  const abort = new AbortController();
  process.stdin.once('data', chunk => {
    if (String(chunk) === 'timeout') {
      const timer = AbortSignal.timeout(1);
      timer.addEventListener('abort', () => abort.abort(timer.reason), { once: true });
    } else {
      abort.abort(new Error('Fixture cancellation'));
    }
  });
  process.exitCode = await runTestQueue(queues, limit, abort.signal);
  process.stdin.destroy();
`;

function workspace(t) {
  const cwd = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'ci-queue-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return cwd;
}

test('process isolation guard rejects every CLI spelling except an explicit process value', () => {
  for (const option of [
    '--test-isolation', '--test_isolation',
    '--experimental-test-isolation', '--experimental-test_isolation',
    '--experimental_test-isolation', '--experimental_test_isolation',
  ]) {
    for (const args of [[`${option}=none`], [option, 'none'], [option], [`${option}=process\n`]]) {
      assert.throws(() => testRunnerArgs(args, false), /requires --test-isolation=process/);
    }
    for (const args of [[`${option}=process`], [option, 'process']]) {
      assert.deepEqual(testRunnerArgs(args, false).slice(3), args);
    }
  }
  const positional = ['--', '--test_isolation=none', '--experimental_test-isolation', 'none'];
  assert.deepEqual(testRunnerArgs(positional, false).slice(3), positional);
});

test('process isolation guard rejects an underscore flag before the local CLI can spawn', t => {
  const cwd = workspace(t);
  const runner = fileURLToPath(new URL('./run-tests.mjs', import.meta.url));
  // Even if validation regresses, temp setup must fail before the test process can start.
  const env = testTempEnv(environment, path.join(cwd, 'missing-tmp'));
  const result = spawnSync(process.execPath, [runner, '--test_isolation=none'], {
    cwd, env, encoding: 'utf8',
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /requires --test-isolation=process/);
});

test('queue cancellation accepts null and primitive abort reasons', async t => {
  const errors = t.mock.method(console, 'error', () => {});
  const reasons = [null, 'fixture cancellation', 0];
  for (const reason of reasons) {
    assert.equal(await runTestQueue({ parallel: [], serial: [] }, 1, AbortSignal.abort(reason)), 1);
  }
  assert.deepEqual(errors.mock.calls.map(call => call.arguments), reasons.map(reason => [reason]));
});

test('normal and CI --list agree and reject an unclassified file without measured timings', t => {
  const cwd = workspace(t);
  const dist = path.join(cwd, 'dist/tests');
  mkdirSync(dist, { recursive: true });
  for (const [stem] of timingRows) writeFileSync(path.join(dist, `${stem}.test.js`), '');
  const runners = [new URL('./test-shard.mjs', import.meta.url), script];
  function list(runner) {
    const result = spawnSync(process.execPath, [fileURLToPath(runner), '1', '1', '--list'], {
      cwd, env: environment, encoding: 'utf8',
    });
    assert.ifError(result.error);
    return result;
  }
  const baseline = runners.map(runner => {
    const result = list(runner);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  });
  assert.deepEqual(baseline[0], baseline[1]);
  writeFileSync(path.join(dist, 'unclassified.test.js'), '');
  for (const runner of runners) {
    const result = list(runner);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /Missing durations for: unclassified/);
    assert.equal(result.stdout, '');
  }
});

test('whole-run reruns cycle exploration ceilings and keep fixed ceilings stable', () => {
  const cwd = fileURLToPath(new URL('../', import.meta.url));
  const files = readdirSync(path.join(cwd, 'dist/tests')).filter(name => name.endsWith('.test.js'));
  // The last shard has no work, but still validates and reports the actual queue ceiling.
  const shard = String(files.length + 2);
  function run(mode, attempt, workers) {
    const result = spawnSync(process.execPath, [fileURLToPath(script), shard, shard], {
      cwd, encoding: 'utf8',
      env: {
        ...environment,
        GITHUB_ACTIONS: 'true',
        GITHUB_RUN_ATTEMPT: attempt,
        BRIDGE_TEST_WORKER_MODE: mode,
        BRIDGE_TEST_WORKERS: workers,
      },
    });
    assert.ifError(result.error);
    return result;
  }
  function assertReceipt(mode, attempt, workers, ceiling) {
    const result = run(mode, String(attempt), workers);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(`ceiling=${ceiling}, mode=${mode}, attempt=${attempt},`), result.stdout);
  }
  [2, 3, 4, 2, 3, 4, 2].forEach((ceiling, index) => assertReceipt('explore', index + 1, '1', ceiling));
  assertReceipt('fixed', 1, '1', 1);
  assertReceipt('fixed', 10, '1', 1);
  const measured = process.platform === 'win32' ? 4 : 2;
  for (const attempt of [1, 2, 3, 10]) assertReceipt('fixed', attempt, String(measured), measured);

  for (const [mode, attempt, workers, diagnostic] of [
    ['explore', undefined, '1', /GITHUB_RUN_ATTEMPT/],
    ['explore', '02', '1', /GITHUB_RUN_ATTEMPT/],
    ['explore', '2\n', '1', /GITHUB_RUN_ATTEMPT/],
    ['explore', '9007199254740992', '1', /GITHUB_RUN_ATTEMPT/],
    ['fixed', '0', '1', /GITHUB_RUN_ATTEMPT/],
    ['fixed', '2', '', /BRIDGE_TEST_WORKERS/],
    ['fixed', '2', undefined, /BRIDGE_TEST_WORKERS/],
    ['explore', '2', '3', /requires the default BRIDGE_TEST_WORKERS/],
    ['exp', '2', '1', /BRIDGE_TEST_WORKER_MODE/],
    [undefined, '2', '1', /BRIDGE_TEST_WORKER_MODE/],
  ]) {
    const result = run(mode, attempt, workers);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, diagnostic);
    assert.doesNotMatch(result.stdout, /CI test queue/);
  }
});

function startQueue(t, cwd, queues, limit, env = environment) {
  writeFileSync(path.join(cwd, 'queue.json'), JSON.stringify({ queues, limit }));
  const child = spawn(process.execPath, ['--input-type=module', '-e', queueProgram], {
    cwd, env, stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.on('error', () => {}); // The queue may exit just before a teardown write.
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', text => { stdout += text; });
  let diagnostic = '';
  child.stderr.on('data', chunk => { diagnostic += chunk; });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, diagnostic, stdout }));
  });
  // Cancel and join the supervisor if an assertion fails before the release gate.
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.stdin.write('cancel');
    await done;
  });
  return { child, done };
}

function workerReceipts(stdout) {
  const prefix = 'CI_WORKER_LIFECYCLE ';
  return stdout.split(/\r?\n/).filter(line => line.startsWith(prefix)).map(line => JSON.parse(line.slice(prefix.length)));
}

function item(label, code, env = environment) {
  return { label, command: process.execPath, args: ['-e', code, label], env };
}

async function waitForFile(file, queue) {
  const deadline = Date.now() + budget;
  while (!existsSync(file)) {
    assert.equal(queue?.child.exitCode ?? null, null, `Queue exited before creating ${path.basename(file)}`);
    assert.equal(queue?.child.signalCode ?? null, null);
    assert.ok(Date.now() < deadline, `Timed out waiting for ${path.basename(file)}`);
    await delay(25);
  }
  return readFileSync(file, 'utf8');
}

test('workers overlap only within the ceiling, then serial tests and npm own the slot', { timeout: budget }, async t => {
  const cwd = workspace(t);
  const ambientTemp = path.join(cwd, 'ambient-temp');
  const runnerTemp = path.join(cwd, 'runner-temp');
  const explicitTemp = path.join(cwd, 'explicit-temp');
  for (const root of [ambientTemp, runnerTemp, explicitTemp]) mkdirSync(root);
  const queueEnv = testTempEnv(environment, ambientTemp);
  for (const key of Object.keys(queueEnv)) {
    if ((process.platform === 'win32' ? key.toUpperCase() : key) === 'RUNNER_TEMP') delete queueEnv[key];
  }
  queueEnv.RUNNER_TEMP = runnerTemp;
  const job = process.platform === 'win32' ? 'test (windows-latest, 1/6)' : 'test (ubuntu-latest, 1/1)';
  queueEnv.BRIDGE_TEST_JOB_NAME = job;
  const defaultParent = realpathSync.native(process.platform === 'win32' ? ambientTemp : runnerTemp);
  const explicitParent = realpathSync.native(explicitTemp);
  const event = `
    const fs = require('node:fs');
    const os = require('node:os');
    const label = process.argv.at(-1);
    const log = (phase, extra = {}) => fs.appendFileSync('events', JSON.stringify({phase, label, ...extra}) + '\\n');
    const temp = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP, canonical: fs.realpathSync.native(os.tmpdir()) };
  `;
  const hold = `${event}
    log('start', temp);
    fs.writeFileSync(label + '-ready', '');
    const timer = setInterval(() => {
      if (fs.existsSync('release')) {
        clearInterval(timer);
        log('end');
      }
    }, 25);
  `;
  const quick = `${event} log('start', temp); log('end');`;
  writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ scripts: { 'test:package': 'node package.cjs test:package' } }));
  writeFileSync(path.join(cwd, 'package.cjs'), `${event}
    const npm = require('node:child_process').execFileSync(process.execPath,
      [process.env.npm_execpath, 'config', 'get', 'cache'], {encoding: 'utf8'}).trim();
    log('start', {...temp, npm, lifecycleCache: process.env.npm_config_cache});
    log('end');
  `);
  const packageEnv = { ...environment, npm_config_offline: 'true', NPM_CONFIG_CACHE: path.join(cwd, 'shared-cache') };
  const { serial: packageQueue } = ciQueues({
    files: [], tasks: [{ name: 'test:package', command: 'npm run test:package', dropEnv: [] }], childEnv: packageEnv,
  });
  const queue = startQueue(t, cwd, {
    parallel: [item('A', hold), item('B', hold), item('C', quick), { ...item('D', quick), tempRoot: explicitTemp }],
    serial: [item('serial', quick), ...packageQueue],
  }, 2, queueEnv);
  await Promise.all(['A', 'B'].map(label => waitForFile(path.join(cwd, `${label}-ready`), queue)));
  writeFileSync(path.join(cwd, 'release'), '');
  const { code, signal, diagnostic, stdout } = await queue.done;
  assert.equal(signal, null, diagnostic);
  assert.equal(code, 0, diagnostic);
  const events = readFileSync(path.join(cwd, 'events'), 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.deepEqual(events.slice(-4).map(({ phase, label }) => `${phase} ${label}`),
    ['start serial', 'end serial', 'start test:package', 'end test:package']);
  const receipts = workerReceipts(stdout);
  assert.equal(receipts.length, 12);
  assert.deepEqual(receipts.slice(-4).map(({ event, label }) => `${event} ${label}`),
    ['start serial', 'end serial', 'start test:package', 'end test:package']);
  assert.ok(receipts.every(({ job: name, timeMs }, index) =>
    name === job && Number.isFinite(timeMs) && timeMs >= (receipts[index - 1]?.timeMs ?? 0)));
  assert.equal(receipts.find(({ label }) => label === 'A')?.slot, 1);
  assert.equal(receipts.find(({ label }) => label === 'B')?.slot, 2);
  const live = new Set();
  const temps = new Set();
  let peak = 0;
  for (const { label, phase, TMPDIR, TEMP, TMP, canonical, npm, lifecycleCache } of events) {
    if (phase === 'end') {
      assert.ok(live.delete(label));
      continue;
    }
    const isSerial = label === 'serial' || label === 'test:package';
    if (isSerial) assert.equal(live.size, 0);
    const pair = receipts.filter(receipt => receipt.label === label);
    assert.deepEqual(pair.map(({ event }) => event), ['start', 'end'], label);
    const [start, end] = pair;
    for (const receipt of pair) {
      assert.equal(receipt.phase, isSerial ? 'serial' : 'parallel', label);
      assert.equal(receipt.kind, label === 'test:package' ? 'package' : 'file', label);
    }
    assert.ok((isSerial ? [1] : [1, 2]).includes(start.slot), label);
    assert.equal(end.slot, start.slot, label);
    assert.equal(end.teardownVerified, true, label);
    assert.equal(end.exitConfirmed, true, label);
    assert.ok(!live.has(label));
    live.add(label);
    peak = Math.max(peak, live.size);
    assert.equal(TMPDIR, canonical);
    assert.equal(TEMP, canonical);
    assert.equal(TMP, canonical);
    assert.equal(path.dirname(canonical), label === 'D' ? explicitParent : defaultParent, label);
    assert.ok(!temps.has(canonical));
    assert.ok(!existsSync(canonical), 'verified worker temp was removed');
    temps.add(canonical);
    if (label === 'test:package') {
      assert.equal(npm, path.join(canonical, 'npm-cache'));
      assert.equal(lifecycleCache, npm);
    }
  }
  assert.equal(peak, 2);
  assert.equal(live.size, 0);
  assert.equal(temps.size, 6);
  assert.ok(!existsSync(path.join(cwd, 'shared-cache')));
});

const leak = `
  const { spawn } = require('node:child_process');
  const fs = require('node:fs');
  fs.writeFileSync('blocker', String(process.pid));
  const leaf = "const fs = require('node:fs'); fs.writeFileSync('descendant.tmp', String(process.pid)); fs.renameSync('descendant.tmp', 'descendant'); setInterval(() => {}, 1000);";
  const middle = "require('node:child_process').spawn(process.execPath, ['-e', " + JSON.stringify(leaf) + "], {detached: true, stdio: 'ignore'}).unref();";
  const child = spawn(process.execPath, ['-e', middle], {stdio: 'ignore'});
  child.once('close', code => {
    if (code !== 0) process.exit(code ?? 1);
    fs.writeFileSync('middle-ended', '');
  });
  setInterval(() => {}, 1000);
`;

const scenarios = process.platform === 'linux'
  ? ['peer failure', 'SIGINT', 'SIGTERM', 'timeout']
  : ['peer failure', 'cancellation', 'timeout'];
for (const scenario of scenarios) {
  test(`a blocked worker has no live detached descendant after ${scenario}`, { timeout: budget }, async t => {
    const cwd = workspace(t);
    const unexpected = item('unexpected', "require('node:fs').writeFileSync('admitted-after-failure', '')");
    const failure = item('peer', `
      const fs = require('node:fs');
      const timer = setInterval(() => {
        if (fs.existsSync('fail')) { clearInterval(timer); process.exit(23); }
      }, 25);
    `);
    const peerFailure = scenario === 'peer failure';
    const queue = startQueue(t, cwd, {
      parallel: [item('blocked', leak), ...(peerFailure ? [failure] : []), unexpected],
      serial: [unexpected],
    }, peerFailure ? 2 : 1);
    const pid = Number(await waitForFile(path.join(cwd, 'descendant'), queue));
    const blocker = Number(await waitForFile(path.join(cwd, 'blocker'), queue));
    await waitForFile(path.join(cwd, 'middle-ended'), queue);
    const identities = (await listProcessIdentities()).filter(proc => proc.pid === pid || proc.pid === blocker);
    assert.equal(identities.length, 2, 'the blocked worker and its detached descendant both had OS identities');
    const same = proc => identities.some(identity => proc.pid === identity.pid && proc.start === identity.start);
    t.after(async () => {
      if ((await listProcessIdentities()).some(same)) {
        await reconcileTrackedProcesses(identities[0], identities.slice(1));
      }
    });
    if (peerFailure) {
      writeFileSync(path.join(cwd, 'fail'), '');
    } else if (scenario.startsWith('SIG')) {
      assert.ok(queue.child.kill(scenario));
    } else {
      queue.child.stdin.write(scenario);
    }
    const { signal, code, diagnostic, stdout } = await queue.done;
    assert.equal(signal, null, diagnostic);
    assert.equal(code, peerFailure ? 23 : 1, diagnostic);
    assert.ok(!existsSync(path.join(cwd, 'admitted-after-failure')));
    assert.ok(!(await listProcessIdentities()).some(same), 'a workload still matches its recorded OS identity');
    assert.doesNotMatch(diagnostic, /Could not confirm|listing is incomplete|control exited unsuccessfully/);
    const receipts = workerReceipts(stdout);
    const labels = peerFailure ? ['blocked', 'peer'] : ['blocked'];
    assert.equal(receipts.length, labels.length * 2);
    for (const label of labels) {
      const pair = receipts.filter(receipt => receipt.label === label);
      assert.deepEqual(pair.map(({ event }) => event), ['start', 'end'], label);
      assert.equal(pair[1].teardownVerified, true, label);
      assert.equal(pair[1].exitConfirmed, true, label);
    }
  });
}

test('worker cleanup: framed command errors allow siblings, but EOF and desync fence the channel', { timeout: budget }, async () => {
  const server = `
    const readline = require('node:readline');
    console.log('ready');
    readline.createInterface({ input: process.stdin }).on('line', line => {
      const [sequence, job, command] = line.split(' ');
      if (job === '1') console.log(sequence, job, command, 'error');
      else if (job === '2') console.log(sequence, job, command, 'empty');
      else if (command === 'stop') {
        console.log(Number(sequence) - 1, job, command, 'ok');
        console.log(sequence, job, command, 'ok');
      } else {
        process.exit(0);
      }
    });
  `;
  for (const command of ['stop', 'members']) {
    const child = spawn(process.execPath, ['-e', server], { env: environment, stdio: ['pipe', 'pipe', 'inherit'] });
    const channel = control(child, true);
    try {
      await channel.ready;
      const localError = assert.rejects(channel.request('1 finish', 'ok'), /Test job command rejected/);
      assert.equal(await channel.request('2 check', 'empty'), 'empty');
      await localError;
      const lost = assert.rejects(channel.request(`3 ${command}`, 'ok'), /control transport failed/);
      const fenced = assert.rejects(channel.request('2 check', 'empty'), /control transport failed/);
      await Promise.all([lost, fenced]);
      assert.ok(child.exitCode !== null || child.signalCode !== null, 'the broken controller was joined');
    } finally {
      await channel.close();
    }
  }
});

if (process.platform === 'linux') test('worker cleanup: Linux subreaper drains detached children after coordinator death', {
  timeout: budget,
}, async t => {
  const cwd = workspace(t);
  const leaf = `
    const fs = require('node:fs');
    fs.writeFileSync('leaf.tmp', String(process.pid));
    fs.renameSync('leaf.tmp', 'leaf-pid');
    setInterval(() => {}, 1000);
  `;
  // The leaf is still a child of the workload when the coordinator dies.
  // The subreaper must reap the workload (and attempt its status write) before killing the adopted leaf.
  const workload = `
    require('node:fs').writeFileSync('workload-pid', String(process.pid));
    require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(leaf)}], { detached: true, stdio: 'ignore' }).unref();
    setInterval(() => {}, 1000);
  `;
  const outside = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env: environment, stdio: 'ignore' });
  const outsideExit = new Promise(resolve => outside.once('close', resolve));
  t.after(async () => {
    outside.kill('SIGKILL');
    await outsideExit;
  });
  const queue = startQueue(t, cwd, { parallel: [], serial: [item('parent', workload)] }, 1);
  const pid = Number(await waitForFile(path.join(cwd, 'leaf-pid'), queue));
  const parentPid = Number(readFileSync(path.join(cwd, 'workload-pid'), 'utf8'));
  const before = await listProcessIdentities();
  const child = before.find(proc => proc.pid === pid);
  const parent = before.find(proc => proc.pid === parentPid);
  const unrelated = before.find(proc => proc.pid === outside.pid);
  assert.ok(child && parent && unrelated);
  assert.equal(child.parentPid, parent.pid);
  assert.equal(before.find(proc => proc.pid === parent.parentPid)?.parentPid, queue.child.pid);
  t.after(() => reconcileTrackedProcesses(parent, [child]));
  assert.ok(queue.child.kill('SIGKILL'));
  const { signal, diagnostic } = await queue.done;
  assert.equal(signal, 'SIGKILL', diagnostic);
  const after = await listProcessIdentities();
  assert.ok(!after.some(proc => [parent, child].some(owned => proc.pid === owned.pid && proc.start === owned.start)));
  assert.ok(after.some(proc => proc.pid === unrelated.pid && proc.start === unrelated.start));
  assert.doesNotMatch(diagnostic, /BrokenPipeError/);
});

if (process.platform === 'win32') test('worker cleanup: Windows captures detached job identities and joins a rejected startup gate', {
  timeout: budget,
}, async t => {
  const cwd = workspace(t);
  const preload = path.join(cwd, 'blocked-gate.cjs');
  writeFileSync(preload, `
    require('node:fs').writeFileSync(${JSON.stringify(path.join(cwd, 'gate-ready'))}, '');
    setInterval(() => {}, 1000);
  `);
  const controller = createWindowsController();
  let active;
  let rejected;
  try {
    await controller.ready;
    active = windowsWorker(process.execPath, ['-e', `process.chdir(${JSON.stringify(cwd)});\n${leak}`], false, environment, controller);
    rejected = windowsWorker(process.execPath, ['-e', 'process.exit(99)'], false, {
      ...environment, NODE_OPTIONS: `--require ${JSON.stringify(preload.replaceAll('\\', '/'))}`,
    }, controller);
    await waitForFile(path.join(cwd, 'gate-ready'));
    const roots = await listProcessIdentities();
    const root = roots.find(proc => proc.pid === active.pid);
    const gate = roots.find(proc => proc.pid === rejected.pid);
    assert.ok(root && gate);
    await active.attach(root.start);
    await active.go();
    const pid = Number(await waitForFile(path.join(cwd, 'descendant')));
    await waitForFile(path.join(cwd, 'middle-ended'));
    const leaf = (await listProcessIdentities()).find(proc => proc.pid === pid);
    assert.ok(leaf);

    await assert.rejects(rejected.attach(String(Number(gate.start) + 1)), /Test job command rejected/);
    await rejected.close();
    const same = (proc, identity) => proc.pid === identity.pid && proc.start === identity.start;
    assert.ok(!(await listProcessIdentities()).some(proc => same(proc, gate)));
    let capture;
    await assert.rejects(cleanWindowsWorker({
      ...active,
      async members() {
        capture = await active.members();
        // Keep the real identities, but exercise termination with incomplete evidence.
        return { ...capture, complete: false };
      },
    }, root), /Could not confirm zero living test worker descendants: Windows test job member identities are incomplete/);
    assert.equal(capture?.complete, true);
    assert.ok(capture.identities.some(proc => same(proc, leaf)), 'the detached member was captured before termination');
    assert.ok(!(await listProcessIdentities()).some(proc => same(proc, leaf)));
  } finally {
    try {
      await controller.close();
    } finally {
      await Promise.all([active?.close(), rejected?.close()]);
    }
  }
});

test('the Bubblewrap gate requires six real results and ignores a forged pass in test output', t => {
  const cwd = workspace(t);
  const file = 'dist/tests/linux-executor.test.js';
  mkdirSync(path.join(cwd, 'dist/tests'), { recursive: true });
  const reporter = new URL('./require-linux-bwrap-tmp.mjs', import.meta.url);
  function run(lastCase) {
    const tests = bwrapCases.slice(0, -1).map(name => `test(${JSON.stringify(name)}, () => {});`);
    writeFileSync(path.join(cwd, file), `const test = require('node:test');\n${tests.join('\n')}\n${lastCase}`);
    const result = spawnSync(process.execPath, [
      '--test', '--test-isolation=process', `--test-reporter=${reporter.href}`, '--test-reporter-destination=stderr', file,
    ], { cwd, env: environment, encoding: 'utf8' });
    assert.ifError(result.error);
    return result;
  }
  const lastName = JSON.stringify(bwrapCases.at(-1));
  const pass = `test(${lastName}, () => {});`;
  assert.equal(run(pass).status, 0);
  assert.equal(run(`${pass}\n${pass}`).status, 1);
  const forged = run(`test(${lastName}, t => {
    t.skip();
    console.log(JSON.stringify({type:'test:pass', data:{name:${lastName}, file:__filename, nesting:0, details:{type:'test'}}}));
  });`);
  assert.equal(forged.status, 1, forged.stderr);
  assert.match(forged.stderr, /5\/6 qualified/);
});
