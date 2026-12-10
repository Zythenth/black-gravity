import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CliAdapter } from './cli-adapter.js';
import { AgyExecutionAdapter } from './agy-execution-adapter.js';
import { resolveOpenCodeRegistration } from './opencode-registration.js';
import { loadConfig, configurationWarning, assertStateDirectoryUsable } from './config.js';
import { createMcpServer } from './mcp-server.js';
import { TaskManager } from './task-manager.js';
import { portableNodeStatus, preparePortableNodeRuntime } from './portable-node.js';
import { runWaitCommand, waitCommandArgv } from './wait-command.js';
import { runPermissionsCommand } from './permissions-command.js';
import { migrateDefaultState, migrateDefaultStateSettling } from './state-migration.js';
import { assertNoPendingMcpCustodyForCopy, hasPendingWindowsExecutionLeases, recoverWindowsExecutions } from './windows-executor.js';
import { stateDirectoryProblem } from './state-store.js';
import { recoverWindowsCopyAliases } from './windows-copy-alias.js';
import { BridgeError } from './types.js';

const command = process.argv.slice(2);

async function runtimeCommand(): Promise<boolean> {
  if (command.length === 0) return false;
  if (command.length !== 1 || (command[0] !== '--prepare-windows-runtime' && command[0] !== '--windows-runtime-status' && command[0] !== '--recover-windows-executions')) {
    throw new Error('Expected exactly one startup command: --prepare-windows-runtime, --windows-runtime-status, --recover-windows-executions, wait <taskId>, or permissions --host <host>');
  }
  const config = loadConfig();
  if (command[0] === '--windows-runtime-status') {
    process.stdout.write(JSON.stringify(await portableNodeStatus(config.windowsNodeRuntime, config.windowsNodeCacheDirectory, undefined, { cacheDirectoryInvalid: config.windowsNodeCacheDirectoryInvalid, passive: true })) + '\n');
    return true;
  }
  try {
    if (command[0] === '--recover-windows-executions') {
      if (process.platform !== 'win32') throw new Error('Windows execution recovery is only available on Windows');
      assertStateDirectoryUsable(config);
      const problem = stateDirectoryProblem(config.stateDirectory);
      if (problem) throw new Error('Windows execution recovery requires a usable state directory: ' + problem);
      const aliases = await recoverWindowsCopyAliases(config.stateDirectory).then(
        records => ({ records }), (error: unknown) => ({ error }),
      );
      await recoverWindowsExecutions(config.stateDirectory, { requireIdle: true, ifPending: true });
      await assertNoPendingMcpCustodyForCopy(config.stateDirectory);
      if (await hasPendingWindowsExecutionLeases(config.stateDirectory)) throw new Error('Windows LPAC execution leases remain after recovery');
      if ('error' in aliases) {
        if (aliases.error instanceof BridgeError) throw new Error(`${aliases.error.code}: ${aliases.error.message}`);
        throw aliases.error;
      }
      if (aliases.records.some(alias => alias.recovery === 'unobservable')) {
        process.stderr.write('Some Windows copy alias records cannot be inspected in this boot and logon session; their definitions were left alone.\n');
      }
      if (aliases.records.some(alias => alias.recovery !== 'unobservable' && alias.phase !== 'closed' && alias.phase !== 'not-created')) {
        throw new Error('Windows copy alias records remain unresolved after recovery');
      }
      return true;
    }
    // Preparing the runtime creates the default root, so an earlier root is migrated first to keep its cache.
    await migrateDefaultStateSettling(config, process.env, async legacy => {
      if (process.platform !== 'win32' || config.testExecutor !== 'windows-lpac') throw new Error('the Windows executor is not available in this configuration');
      await recoverWindowsExecutions(legacy, { requireIdle: true });
    }, { report: line => process.stderr.write(line + '\n') });
    const { identity } = await preparePortableNodeRuntime({ cacheDirectory: config.windowsNodeCacheDirectory, cacheDirectoryInvalid: config.windowsNodeCacheDirectoryInvalid });
    process.stdout.write(JSON.stringify({ requestedMode: config.windowsNodeRuntime, supported: true, ready: true, ...identity }) + '\n');
    return true;
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
    process.exitCode = 1;
    return true;
  }
}

if (command[0] === 'wait') {
  process.exitCode = await runWaitCommand(command.slice(1), process.env, line => process.stdout.write(line + '\n'));
} else if (command[0] === 'permissions') {
  process.exitCode = runPermissionsCommand(command.slice(1), text => process.stdout.write(text), text => process.stderr.write(text));
} else if (!await runtimeCommand()) {
  const config = migrateDefaultState(loadConfig(), process.env, { report: line => process.stderr.write(line + '\n') });
  const adapter = new CliAdapter(config);
  await adapter.discover();
  const executionAdapter = new AgyExecutionAdapter(adapter, config);
  const openCodeRegistration = resolveOpenCodeRegistration(config, process.env);
  const tasks = new TaskManager(adapter, config, executionAdapter, {
    executors: [openCodeRegistration],
  });
  const warning = configurationWarning(tasks.configurationIssues);
  if (warning) process.stderr.write(warning + '\n');
  function reportMaintenance(problem: string | undefined) {
    if (problem !== undefined) process.stderr.write(problem + '\n');
  }
  reportMaintenance(await tasks.maintain(undefined, { recoverAliases: false }));
  const waitCommand = tasks.isStateDirectoryUsable() ? waitCommandArgv(config.stateDirectory) : undefined;
  const server = createMcpServer(adapter, tasks, { waitCommand });
  await server.connect(new StdioServerTransport());
  void tasks.maintainWindowsCopyAliases().then(reportMaintenance);
  const cleanupTimer = setInterval(() => {
    void tasks.maintain().then(reportMaintenance);
  }, 60000);
  cleanupTimer.unref();

  let closing = false;
  let serverClose: Promise<void> | undefined;
  function closeServer(): Promise<void> {
    clearInterval(cleanupTimer);
    return serverClose ??= server.close();
  }
  async function shutdown() {
    if (closing) return;
    closing = true;
    clearInterval(cleanupTimer);
    await tasks.shutdown();
    await closeServer();
  }
  process.on('SIGINT', () => { void shutdown(); });
  process.on('SIGTERM', () => { void shutdown(); });
  process.on('SIGHUP', () => { void closeServer(); });
}
