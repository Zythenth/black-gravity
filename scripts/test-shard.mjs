import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { builtTestFiles, loadTestWeights, WINDOWS_PACKAGE_TASK } from './generate-test-weights.mjs';
import { WINDOWS_EXECUTOR_TEST_FILE, WINDOWS_LPAC_GIT_FLAG, withoutWindowsLpacGitFlag } from './require-windows-lpac-git.mjs';

// Work outside the test files. On Windows each task weighs like a file and runs in the shard that receives it, after that shard's tests; on other platforms there are none, and --list shows the plan of the current platform.
const FIXED_TASKS = [
  { name: WINDOWS_PACKAGE_TASK, command: 'npm run test:package', dropEnv: ['BRIDGE_WINDOWS_NODE_RUNTIME'] },
];

const [indexArg, totalArg, modeArg] = process.argv.slice(2);
const listOnly = modeArg === '--list';
const validArgCount = process.argv.length === 4 || (process.argv.length === 5 && listOnly);
const index = Number(indexArg);
const total = Number(totalArg);
if (!validArgCount || !/^[1-9]\d*$/.test(indexArg ?? '') || !/^[1-9]\d*$/.test(totalArg ?? '') || index > total) {
  console.error('Uso: node scripts/test-shard.mjs <indice> <total> [--list]');
  process.exit(2);
}

let files;
try {
  files = builtTestFiles();
} catch {
  files = [];
}
if (!files.length) {
  console.error('Nenhum arquivo de teste encontrado em dist/tests (build ausente).');
  process.exit(1);
}

const childEnv = withoutWindowsLpacGitFlag(process.env);
const requireWindowsLpacGit = process.env[WINDOWS_LPAC_GIT_FLAG] === '1';
if (requireWindowsLpacGit && !files.includes(path.basename(WINDOWS_EXECUTOR_TEST_FILE))) {
  console.error(`Required Windows LPAC Git test file missing from the discovered suite: ${WINDOWS_EXECUTOR_TEST_FILE}`);
  process.exit(1);
}

const isWindows = process.platform === 'win32';
// On other local platforms, validated Linux weights are a scheduling proxy, not local measurements.
let testWeights;
try {
  testWeights = loadTestWeights(files)[isWindows ? 'win32' : 'linux'];
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

const activeTasks = isWindows ? FIXED_TASKS : [];
const items = [
  ...files.map(name => ({ name, weight: testWeights[name.slice(0, -8)] })),
  ...activeTasks.map(task => ({ name: task.name, weight: testWeights[task.name], task })),
].sort((a, b) => b.weight - a.weight || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

const jobs = Array.from({ length: total }, () => ({ load: 0, files: [], tasks: [] }));
for (const item of items) {
  let target = jobs[0];
  for (let i = 1; i < jobs.length; i++) {
    if (jobs[i].load < target.load) target = jobs[i];
  }
  if (item.task) {
    target.tasks.push(item.task);
  } else {
    target.files.push(`dist/tests/${item.name}`);
  }
  target.load += item.weight;
}

const job = jobs[index - 1];
if (listOnly) {
  console.log(JSON.stringify({
    job: index,
    total,
    files: job.files.map(file => file.slice('dist/tests/'.length)),
    tasks: job.tasks.map(task => task.name),
    load: job.load / 1000,
  }));
  process.exit(0);
}

if (!job.files.length && !job.tasks.length) {
  console.log(`Job ${index}/${total}: nenhum arquivo de teste atribuído.`);
  process.exit(0);
}

const minutes = (job.load / 60_000).toFixed(1);
const taskSummary = job.tasks.length ? ` e ${job.tasks.length} tarefas fixas (${job.tasks.map(task => task.name).join(', ')})` : '';
console.log(`Job ${index}/${total}: ${job.files.length} arquivos${taskSummary}, carga estimada ${minutes} min`);

function exitStatus(result) {
  return result.signal || result.status === null ? 1 : result.status;
}

if (job.files.length) {
  const env = requireWindowsLpacGit && job.files.includes(WINDOWS_EXECUTOR_TEST_FILE)
    ? { ...childEnv, [WINDOWS_LPAC_GIT_FLAG]: '1' }
    : childEnv;
  const status = exitStatus(spawnSync(process.execPath, ['scripts/run-tests.mjs', ...job.files], { stdio: 'inherit', env }));
  if (status !== 0) process.exit(status);
}

for (const task of job.tasks) {
  console.log(`Tarefa fixa: ${task.name}`);
  const env = { ...childEnv };
  for (const key of task.dropEnv ?? []) {
    delete env[key];
  }
  const result = spawnSync(task.command, { stdio: 'inherit', env, shell: true });
  const status = exitStatus(result);
  if (status !== 0) process.exit(status);
}

process.exit(0);
