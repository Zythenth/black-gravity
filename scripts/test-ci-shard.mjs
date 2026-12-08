import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { testRunnerArgs, WINDOWS_EXECUTOR_TEST_FILE } from './require-windows-lpac-git.mjs';
import { runShard } from './test-shard.mjs';
import { createWindowsController, runWorker } from './test-worker.mjs';

const parallelStems = new Set([
  'agent-policy-api', 'agent-policy', 'agy-auto-update', 'capability-registry', 'chunks', 'cli-environment',
  'craft-snapshot', 'craft-update-script', 'execution-contract', 'group-runtime', 'inbox', 'mcp-redaction',
  'mcp', 'message-delivery', 'messages', 'model-resolution', 'model-state', 'neutral-dispatch',
  'output-schemas', 'payload-safety', 'peer-contract', 'peer-messages', 'process-tree', 'project-memory-runtime',
  'project-memory', 'result-state', 'sandbox-policy', 'security-integration', 'server-icons', 'skill-layout',
  'specialist-profiles', 'specialist-runtime', 'state-lock', 'state-quarantine', 'state-store-lock', 'stream-parser',
  'structured-results', 'task-groups', 'task-results', 'tool-annotations', 'usage-state', 'usage',
  'windows-environment', 'windows-reparse', 'windows-result', 'windows-runtime', 'workflows',
]);

export function workerLimit(value = '1') {
  if (!['1', '2', '3', '4'].includes(value)) {
    throw new Error('BRIDGE_TEST_WORKERS must be exactly 1, 2, 3, or 4');
  }
  return Number(value);
}

export function ciQueues({ files, tasks, childEnv, testWeights, requireWindowsLpacGit }) {
  const parallel = [];
  const serial = [];
  const windows = process.platform === 'win32';
  const testEnv = { ...childEnv };
  if (!windows) delete testEnv.BRIDGE_WINDOWS_NODE_CACHE_DIRECTORY;
  for (const file of files) {
    const stem = path.basename(file, '.test.js');
    const item = {
      label: file,
      command: process.execPath,
      args: testRunnerArgs([file], requireWindowsLpacGit && file === WINDOWS_EXECUTOR_TEST_FILE),
      env: testEnv,
      tempRoot: process.platform === 'linux' && file === 'dist/tests/linux-executor.test.js' ? '/tmp' : undefined,
      weight: testWeights[stem],
    };
    (parallelStems.has(stem) ? parallel : serial).push(item);
  }
  parallel.sort((a, b) => b.weight - a.weight);
  for (const task of tasks) {
    const env = { ...childEnv };
    if (windows) {
      const dropEnv = task.dropEnv.map(key => key.toUpperCase());
      for (const key of Object.keys(env)) {
        if (dropEnv.includes(key.toUpperCase())) delete env[key];
      }
    }
    serial.push({
      label: task.name, command: windows ? task.command : 'npm',
      args: windows ? [] : ['run', task.name], shell: windows, env, package: true,
    });
  }
  return { parallel, serial };
}

export async function runTestQueue({ parallel, serial }, limit, cancellation) {
  const abort = new AbortController();
  const jobName = process.env.BRIDGE_TEST_JOB_NAME ?? '';
  const job = /^(?:linux-bwrap|test \((?:ubuntu-latest, 1\/1|windows-latest, [1-6]\/6)\))$/.test(jobName)
    ? jobName : `local (${process.platform})`;
  let status = 0;
  function stop(error, code = 1) {
    console.error(error?.message ?? error);
    if (!abort.signal.aborted) {
      status = code;
      abort.abort(error);
    }
  }

  const onCancel = () => stop(cancellation.reason);
  const handlers = new Map((process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK'] : ['SIGINT', 'SIGTERM'])
    .map(signal => [signal, () => stop(new Error(`Test queue cancelled by ${signal}`))]));
  for (const [signal, handler] of handlers) process.on(signal, handler);
  cancellation?.addEventListener('abort', onCancel, { once: true });

  let controller;
  async function drain(items, slots, phase) {
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(items.length, slots) }, async (_, index) => {
      try {
        while (!abort.signal.aborted && next < items.length) {
          const item = items[next++];
          await runWorker(item, controller, abort.signal, stop, (event, result) => {
            console.log(`CI_WORKER_LIFECYCLE ${JSON.stringify({
              event, job, slot: index + 1, label: item.label, kind: item.package ? 'package' : 'file',
              phase, timeMs: performance.now(), ...result,
            })}`);
          });
        }
      } catch (error) {
        stop(error);
      }
    }));
  }

  try {
    // The scheduler has one ceiling; there is no command-line worker override.
    if (!Number.isInteger(limit) || limit < 1 || limit > 4) throw new Error('Invalid test queue worker limit');
    if (cancellation?.aborted) onCancel();
    if (abort.signal.aborted || (!parallel.length && !serial.length)) return status;
    if (process.platform === 'win32') {
      controller = createWindowsController();
      await controller.ready;
    } else if (process.platform !== 'linux') {
      throw new Error(`CI test worker containment is unavailable on ${process.platform}`);
    }
    await drain(parallel, limit, 'parallel');
    await drain(serial, 1, 'serial');
  } catch (error) {
    stop(error);
  } finally {
    try {
      if (controller) await controller.close();
    } catch (error) {
      stop(error);
    }
    for (const [signal, handler] of handlers) process.off(signal, handler);
    cancellation?.removeEventListener('abort', onCancel);
  }
  return status;
}

function ciWorkerCeiling(env) {
  const github = env.GITHUB_ACTIONS === 'true';
  const mode = env.BRIDGE_TEST_WORKER_MODE ?? (github ? '' : 'fixed');
  if (mode !== 'fixed' && mode !== 'explore') {
    throw new Error('BRIDGE_TEST_WORKER_MODE must be fixed or explore');
  }
  const limit = workerLimit(env.BRIDGE_TEST_WORKERS ?? (github ? '' : undefined));
  const input = env.GITHUB_RUN_ATTEMPT;
  if (input === undefined && !github && mode === 'fixed') return { limit, mode, attempt: 'local' };
  const attempt = Number(input);
  if (!Number.isSafeInteger(attempt) || attempt < 1 || String(attempt) !== input) {
    throw new Error('GITHUB_RUN_ATTEMPT must be a positive safe integer in decimal notation');
  }
  if (mode === 'fixed') return { limit, mode, attempt };
  if (limit !== 1) {
    throw new Error('Exploration requires the default BRIDGE_TEST_WORKERS=1');
  }
  const sweep = [2, 3, 4];
  return { limit: sweep[(attempt - 1) % sweep.length], mode, attempt };
}

async function runCi(plan) {
  const { limit, mode, attempt } = ciWorkerCeiling(process.env);
  const queues = ciQueues(plan);
  console.log(`CI test queue (${process.platform}): ceiling=${limit}, mode=${mode}, attempt=${attempt}, parallel files=${queues.parallel.length}, serial slots=${queues.serial.length}`);
  return runTestQueue(queues, limit);
}

if (import.meta.main || (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)) {
  process.exitCode = await runShard(process.argv.slice(2), runCi);
}
