import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CliAdapter } from '../src/cli-adapter.js';
import { loadConfig } from '../src/config.js';
import { migrateLegacyState } from '../src/state-migration.js';
import { TaskManager } from '../src/task-manager.js';
import { canonicalWorkspacePaths, legacyWorkspaceCopyPath } from '../src/workspace-paths.js';

const windowsX64 = process.platform === 'win32' && process.arch === 'x64';
const runNode = promisify(execFile);
const serverArgs = [
  '--import', new URL('../../tests/windows-on-demand-probe.mjs', import.meta.url).href,
  fileURLToPath(new URL('../src/index.js', import.meta.url)),
];
const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(BRIDGE_|AGY_|NODE_OPTIONS$|COPY_RETENTION_HOURS$)/i.test(key))) as Record<string, string>;

async function createRepository(directory: string) {
  execFileSync('git', ['init', '--quiet', directory]);
  await writeFile(path.join(directory, 'source.txt'), 'original');
}

async function effects(file: string): Promise<Array<{ kind: string; file: string; args?: string[] }>> {
  return (await readFile(file, 'utf8')).trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
}

function environment(root: string, cache: string, log: string, mode?: 'portable') {
  return {
    ...inherited, AGY_PATH: process.execPath, BRIDGE_STATE_DIRECTORY: path.join(root, 'state'),
    BRIDGE_WINDOWS_NODE_CACHE_DIRECTORY: cache, BRIDGE_TOOL_PROFILE: 'full', MAX_RETAINED_TASKS: '2',
    BRIDGE_TEST_EFFECT_LOG: log, BRIDGE_TEST_FORBID_FETCH: '1',
    ...(mode ? { BRIDGE_WINDOWS_NODE_RUNTIME: mode } : {}),
  };
}

async function runtimeCommand(env: Record<string, string>, command: string) {
  const { stdout } = await runNode(process.execPath, [...serverArgs, command], { env, encoding: 'utf8', timeout: 180000 });
  return JSON.parse(stdout);
}

function recoverWindows(env: Record<string, string>) {
  return runNode(process.execPath, [...serverArgs, '--recover-windows-executions'], { env, timeout: 180000 });
}

async function withServer(env: Record<string, string>, run: (client: Client) => Promise<void>) {
  const client = new Client({ name: 'windows-on-demand', version: '1' });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: serverArgs, env, stderr: 'inherit' }));
    await run(client);
  } finally {
    await client.close();
  }
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}, expectedError?: string) {
  const result = await client.callTool({ name: 'black_gravity_' + name, arguments: args });
  const body = result.structuredContent as Record<string, any>;
  if (expectedError) {
    assert.equal(result.isError, true, JSON.stringify(body));
    assert.equal(body.error.code, expectedError, JSON.stringify(body));
  } else {
    assert.equal(result.isError, undefined, JSON.stringify(body));
  }
  return body;
}

async function finished(client: Client, taskId: string, expectedStatus = 'completed') {
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    const result = await call(client, 'result', { taskId });
    if (result.ready) {
      assert.equal(result.task.status, expectedStatus, JSON.stringify(result.task.error));
      return result.task;
    }
    await pause(50);
  }
  assert.fail('Timed out waiting for task ' + taskId);
}

async function startNodeTest(client: Client, taskId: string) {
  const preview = await call(client, 'preview', { taskId, includePatch: false });
  const { task } = await call(client, 'test', {
    taskId, expectedSha256: preview.sha256, timeoutSeconds: 120,
    command: { executable: process.execPath, args: ['-e', 'if (require("node:fs").readFileSync("source.txt", "utf8") !== "original") process.exit(7); console.log("lpac-on-demand")'] },
  });
  return task.taskId;
}

async function dispatch(client: Client, source: string) {
  const { task } = await call(client, 'run', { workingDirectory: source, prompt: 'write:test' });
  return finished(client, task.taskId);
}

async function pendingCustody(state: string, copy: string) {
  const nonce = '5d6066438b414a1d964636a3fc17bed8';
  const slot = path.join(state, 'windows-lpac-custody', nonce);
  const lease = path.join(state, 'windows-lpac-leases', nonce + '.json');
  const config = path.join(slot, 'mcp_config.json');
  await mkdir(slot, { recursive: true });
  await mkdir(path.dirname(lease), { recursive: true });
  await writeFile(config, '{}');
  await writeFile(lease, JSON.stringify({ version: 5, nonce, cwd: copy,
    mcpCustody: { sourcePath: path.join(copy, '.agents', 'mcp_config.json') } }));
  return { slot, lease, config };
}

test('state migration leaves an orphaned Windows MCP custody slot in its original root', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'black-gravity-custody-migration-'));
  const legacy = path.join(directory, 'legacy');
  const target = path.join(directory, 'target');
  const slot = path.join(legacy, 'windows-lpac-custody', '5d6066438b414a1d964636a3fc17bed8');
  const config = path.join(slot, 'mcp_config.json');
  try {
    await mkdir(slot, { recursive: true });
    await writeFile(config, '{}');
    const outcome = migrateLegacyState({ legacy, target });
    assert.equal(outcome.status === 'blocked' && outcome.reason, 'legacy-state-busy');
    await assert.rejects(lstat(target), { code: 'ENOENT' });
    assert.equal(await readFile(config, 'utf8'), '{}');

    await rm(slot, { recursive: true });
    assert.equal(migrateLegacyState({ legacy, target }).status, 'migrated');
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('Windows cleanup retires an expired restored snapshot beside active agy only when custody is clear', { skip: !windowsX64 }, async () => {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'black-gravity-retire-snapshot-')));
  const source = path.join(directory, 'source');
  const release = path.join(directory, 'release-agy');
  const config = loadConfig({
    AGY_PATH: process.execPath, BRIDGE_STATE_DIRECTORY: path.join(directory, 'state'),
    BRIDGE_TEST_EXECUTOR: 'agy', COPY_RETENTION_HOURS: '1', DEFAULT_TIMEOUT_SECONDS: '180',
  });
  const mock = fileURLToPath(new URL('../../tests/mock-agy.mjs', import.meta.url));
  const adapter = new CliAdapter(config, [mock]);
  const gate = `
    import { existsSync } from 'node:fs';
    import { setTimeout } from 'node:timers/promises';
    if (process.argv.includes('--sandbox')) {
      while (!existsSync(${JSON.stringify(release)})) await setTimeout(25);
    }
  `;
  const activeAdapter = new CliAdapter(config, ['--import', 'data:text/javascript,' + encodeURIComponent(gate), mock]);
  let manager: TaskManager | undefined;
  try {
    await createRepository(source);
    await adapter.discover();
    manager = new TaskManager(adapter, config);
    const first = await manager.run({ prompt: 'write:test', workingDirectory: source });
    const deadline = Date.now() + 180000;
    while (!manager.result(first.taskId).ready && Date.now() < deadline) await pause(50);
    const expired = manager.status(first.taskId);
    assert.equal(expired.status, 'completed', JSON.stringify(expired.error));
    await manager.shutdown();

    await activeAdapter.discover();
    manager = new TaskManager(activeAdapter, config);
    const active = await manager.run({ prompt: 'write:test', workingDirectory: source });
    const activeDeadline = Date.now() + 180000;
    while (!manager.status(active.taskId).pid && !manager.result(active.taskId).ready && Date.now() < activeDeadline) await pause(50);
    const running = manager.status(active.taskId);
    assert.ok(running.pid && running.copyDirectory && !manager.result(active.taskId).ready, JSON.stringify(running.error));
    assert.equal(running.copyDirectory, expired.copyDirectory);

    const clock = Date.parse(expired.completedAt!) + 3600000;
    const { lease, slot, config: guarded } = await pendingCustody(config.stateDirectory, running.copyDirectory);
    assert.deepEqual((await manager.cleanup(clock)).discardedTaskIds, []);
    assert.equal(manager.status(first.taskId).discardedAt, undefined);
    assert.equal(await readFile(guarded, 'utf8'), '{}');

    await rm(lease);
    await rm(slot, { recursive: true });
    assert.deepEqual((await manager.cleanup(clock)).discardedTaskIds, [first.taskId]);
    assert.ok(manager.status(first.taskId).discardedAt);
    assert.equal(manager.status(active.taskId).discardedAt, undefined);
    assert.equal(manager.result(active.taskId).ready, false);
    assert.equal(await readFile(path.join(running.copyDirectory, 'source.txt'), 'utf8'), 'original');
  } finally {
    await writeFile(release, '');
    await manager?.shutdown();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('Windows stdio and runtime status are passive; explicit preparation and LPAC tests use native tools', { skip: !windowsX64 }, async t => {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'black-gravity-on-demand-')));
  try {
    const source = path.join(directory, 'source');
    const other = path.join(directory, 'other');
    await createRepository(source);
    await createRepository(other);
    const log = path.join(directory, 'effects.jsonl');
    const cold = path.join(directory, 'cold');
    const warm = process.env.BRIDGE_WINDOWS_NODE_CACHE_DIRECTORY || path.join(directory, 'warm');
    const nativeEnv = environment(path.join(directory, 'native'), warm, log, 'portable');

    await t.test('explicit preparation validates the warm cache', async () => {
      await writeFile(log, '');
      const prepared = await runtimeCommand({ ...nativeEnv, BRIDGE_TEST_FORBID_FETCH: '0' }, '--prepare-windows-runtime');
      assert.equal(prepared.ready, true);
      const observed = await effects(log);
      assert.ok(observed.some(event => path.basename(event.file).toLowerCase() === 'csc.exe'));
      assert.ok(observed.some(event => path.basename(event.file).toLowerCase() === 'inspector.exe'));
    });

    for (const mode of [undefined, 'portable'] as const) {
      for (const [temperature, cache] of [['cold', cold], ['warm', warm]] as const) {
        const label = `${mode ?? 'default'}-${temperature}`;
        const env = environment(path.join(directory, label), cache, log, mode);
        const expectedCode = temperature === 'cold' ? 'PORTABLE_NODE_NOT_PREPARED' : 'PORTABLE_NODE_NOT_VALIDATED';
        await t.test(label + ': standalone runtime status', async () => {
          await writeFile(log, '');
          const status = await runtimeCommand(env, '--windows-runtime-status');
          assert.deepEqual(await effects(log), []);
          assert.equal(status.requestedMode, mode ?? 'system');
          assert.equal(status.ready, false);
          assert.equal(status.error?.code, expectedCode);
        });
        await t.test(label + ': stdio startup, agy dispatch and MCP health', async () => {
          await writeFile(log, '');
          await withServer(env, async client => {
            const result = await dispatch(client, source);
            assert.match(await readFile(path.join(result.copyDirectory, 'BLACK_GRAVITY_TEST.md'), 'utf8'), /bridge test successful/);
            const afterRun = await effects(log);
            const health = await call(client, 'health');
            const duringHealth = (await effects(log)).slice(afterRun.length);
            assert.ok(afterRun.some(event => event.kind === 'agy' && event.args?.includes('--sandbox')));
            assert.ok(duringHealth.some(event => event.kind === 'agy' && event.args?.includes('--version')));
            assert.deepEqual({
              startupAndDispatch: afterRun.filter(event => event.kind !== 'agy'),
              health: duringHealth.filter(event => event.kind !== 'agy'),
            }, { startupAndDispatch: [], health: [] });
            assert.equal(health.testExecutor.selected, 'windows-lpac');
            assert.equal(health.testExecutor.explicit, false);
            assert.equal(health.windowsRuntime.ready, false);
            assert.equal(health.windowsRuntime.error?.code, expectedCode);
          });
          if (temperature === 'cold') await assert.rejects(lstat(cold), { code: 'ENOENT' });
        });
      }
    }

    await t.test('only explicit preparation attempts recovery for blocked default-state migration', async () => {
      await writeFile(log, '');
      const home = path.join(directory, 'home');
      const leases = path.join(home, '.antigravity-mcp-bridge', 'windows-lpac-leases');
      const lease = path.join(leases, 'unfinished.json');
      await mkdir(leases, { recursive: true });
      await writeFile(lease, 'unreadable lease');
      const env: Record<string, string> = { ...environment(home, cold, log), USERPROFILE: home };
      delete env.BRIDGE_STATE_DIRECTORY;
      await withServer(env, async client => {
        const health = await call(client, 'health');
        assert.ok(health.configurationIssues.some((issue: { reason: string }) => issue.reason === 'legacy-state-busy'));
        assert.deepEqual((await effects(log)).filter(event => event.kind !== 'agy'), []);
      });
      await assert.rejects(lstat(path.join(home, '.black-gravity')), { code: 'ENOENT' });
      assert.equal(await readFile(lease, 'utf8'), 'unreadable lease');

      await writeFile(log, '');
      const prepared = await runtimeCommand({ ...env, BRIDGE_WINDOWS_NODE_CACHE_DIRECTORY: warm }, '--prepare-windows-runtime');
      assert.equal(prepared.ready, true);
      assert.ok((await effects(log)).some(event => path.basename(event.file).toLowerCase() === 'runner.exe'));
      await assert.rejects(lstat(path.join(home, '.black-gravity')), { code: 'ENOENT' });
      assert.equal(await readFile(lease, 'utf8'), 'unreadable lease');
    });

    await t.test('a native test with a cold portable cache requires explicit preparation', async () => {
      await writeFile(log, '');
      await withServer(environment(path.join(directory, 'cold-native'), cold, log, 'portable'), async client => {
        const task = await dispatch(client, source);
        const failed = await finished(client, await startNodeTest(client, task.taskId), 'failed');
        assert.equal(failed.error?.code, 'PORTABLE_NODE_NOT_PREPARED');
        assert.equal(failed.tests?.length ?? 0, 0);
        assert.ok(!(await effects(log)).some(event => event.kind === 'fetch'));
      });
      await assert.rejects(lstat(cold), { code: 'ENOENT' });
    });

    await t.test('legacy copy with a pending execution lease cannot be moved by agy', async () => {
      await writeFile(log, '');
      const env = environment(path.join(directory, 'legacy-copy'), cold, log);
      await mkdir(env.BRIDGE_STATE_DIRECTORY, { recursive: true });
      const workspace = canonicalWorkspacePaths(env.BRIDGE_STATE_DIRECTORY, await realpath(source));
      const legacy = legacyWorkspaceCopyPath(workspace.copyDirectory);
      await mkdir(legacy, { recursive: true });
      await withServer(env, async client => {
        const leaseDir = path.join(env.BRIDGE_STATE_DIRECTORY, 'windows-lpac-leases');
        const lease = path.join(leaseDir, 'unfinished.json');
        await mkdir(leaseDir, { recursive: true });
        await writeFile(lease, 'unreadable lease');
        const before = (await effects(log)).length;
        await call(client, 'run', { workingDirectory: source, prompt: 'write:test' }, 'WINDOWS_EXECUTION_RECOVERY_FAILED');
        assert.deepEqual((await effects(log)).slice(before), []);
        assert.ok((await lstat(legacy)).isDirectory());
        await assert.rejects(lstat(workspace.copyDirectory), { code: 'ENOENT' });
        assert.equal(await readFile(lease, 'utf8'), 'unreadable lease');

        await assert.rejects(recoverWindows(env), { code: 1, message: /unfinished\.json/ });
        assert.ok((await effects(log)).slice(before).some(event => path.basename(event.file).toLowerCase() === 'runner.exe'));
        assert.equal(await readFile(lease, 'utf8'), 'unreadable lease');
        await rm(lease);
        const afterRecovery = await effects(log);
        await recoverWindows(env);
        await dispatch(client, source);
        assert.deepEqual((await effects(log)).slice(afterRecovery.length).filter(event => event.kind !== 'agy'), []);
        await assert.rejects(lstat(legacy), { code: 'ENOENT' });
      });
    });

    await t.test('pending or uncertain MCP custody blocks reuse and discard with space in retention', async () => {
      await writeFile(log, '');
      const env = environment(path.join(directory, 'reuse'), cold, log);
      await withServer(env, async client => {
        const task = await dispatch(client, source);
        const { lease, slot, config } = await pendingCustody(env.BRIDGE_STATE_DIRECTORY, task.copyDirectory);
        const before = (await effects(log)).length;
        await call(client, 'run', { workingDirectory: source, prompt: 'write:test' }, 'WINDOWS_EXECUTION_RECOVERY_FAILED');
        await call(client, 'discard', { taskId: task.taskId }, 'WINDOWS_EXECUTION_RECOVERY_FAILED');
        await rm(lease);
        await call(client, 'run', { workingDirectory: source, prompt: 'write:test' }, 'WINDOWS_EXECUTION_RECOVERY_FAILED');
        await call(client, 'discard', { taskId: task.taskId }, 'WINDOWS_EXECUTION_RECOVERY_FAILED');
        assert.deepEqual((await effects(log)).slice(before), []);
        assert.equal(await readFile(config, 'utf8'), '{}');
        assert.match(await readFile(path.join(task.copyDirectory, 'BLACK_GRAVITY_TEST.md'), 'utf8'), /bridge test successful/);
        await rm(slot, { recursive: true });
        await call(client, 'discard', { taskId: task.taskId });
        await assert.rejects(lstat(task.copyDirectory), { code: 'ENOENT' });
      });
    });

    await t.test('explicit recovery refuses an orphaned MCP custody slot without starting native tools', async () => {
      await writeFile(log, '');
      const env = environment(path.join(directory, 'orphaned-custody'), cold, log);
      const { config, lease, slot } = await pendingCustody(env.BRIDGE_STATE_DIRECTORY, path.join(directory, 'copy'));
      await rm(lease);
      await assert.rejects(recoverWindows(env), { code: 1, message: /MCP custody remains pending or uncertain/ });
      assert.equal(await readFile(config, 'utf8'), '{}');
      assert.deepEqual(await effects(log), []);

      await rm(slot, { recursive: true });
      await recoverWindows(env);
      assert.deepEqual(await effects(log), []);
    });

    await t.test('LPAC is prepared at test use and retention cannot evict protected snapshots', async () => {
      await writeFile(log, '');
      await withServer(nativeEnv, async client => {
        const task = await dispatch(client, source);
        const beforeTest = (await effects(log)).length;
        const nativeTaskId = await startNodeTest(client, task.taskId);
        const result = await finished(client, nativeTaskId);
        const evidence = result.tests.at(-1);
        assert.equal(evidence.source, 'windows-executor');
        assert.equal(evidence.sandbox, 'windows-lpac');
        assert.equal(evidence.exitCode, 0);
        assert.match(evidence.output, /lpac-on-demand/);
        assert.match(evidence.portableNode.sha256, /^[a-f0-9]{64}$/);
        const helpers = (await effects(log)).slice(beforeTest).filter(event => event.kind !== 'agy');
        for (const executable of ['csc.exe', 'runner.exe', 'inspector.exe']) {
          assert.ok(helpers.some(event => path.basename(event.file).toLowerCase() === executable), executable);
        }
        assert.ok(!helpers.some(event => event.kind === 'fetch'));

        const { lease, slot, config } = await pendingCustody(nativeEnv.BRIDGE_STATE_DIRECTORY, result.copyDirectory);
        const beforeCustody = (await effects(log)).length;
        await call(client, 'run', { workingDirectory: other, prompt: 'write:test' }, 'QUEUE_FULL');
        assert.equal((await call(client, 'result', { taskId: task.taskId })).task.status, 'completed');
        assert.deepEqual((await call(client, 'result', { taskId: nativeTaskId })).task.tests.at(-1), evidence);
        await rm(lease);
        await call(client, 'run', { workingDirectory: other, prompt: 'write:test' }, 'QUEUE_FULL');
        assert.equal(await readFile(config, 'utf8'), '{}');
        assert.match(await readFile(path.join(result.copyDirectory, 'BLACK_GRAVITY_TEST.md'), 'utf8'), /bridge test successful/);
        assert.deepEqual((await effects(log)).slice(beforeCustody).filter(event => event.kind !== 'agy'), []);
        await rm(slot, { recursive: true });
        await dispatch(client, other);
      });
    });
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
