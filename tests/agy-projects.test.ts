import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs, { writeFileSync } from 'node:fs';
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import url, { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { assertNoProtectedPatchPaths, buildAgentGuardFiles, isProtectedPatchPath } from '../src/agent-config.js';
import { resolveAgentPolicy } from '../src/agent-policy.js';
import { AgyExecutionAdapter, type AgyExecutionHooks, type AgyExecutionResult } from '../src/agy-execution-adapter.js';
import { AgyProjectStore, assertNoCopyProjectConfig, inspectAgyProjectsRegistry, planAgyProjectLaunch, verifyAgyProjectCreation } from '../src/agy-projects.js';
import { CliAdapter } from '../src/cli-adapter.js';
import { DEFAULT_PROJECT_LIMITS, loadConfig } from '../src/config.js';
import type { ExecutionRequest } from '../src/execution-contract.js';
import { stageExecutionPolicy } from '../src/execution-policy.js';
import { createMcpServer } from '../src/mcp-server.js';
import { clientTask } from '../src/messages.js';
import { StateStore } from '../src/state-store.js';
import { TaskManager } from '../src/task-manager.js';
import { BridgeError } from '../src/types.js';
import { canonicalWorkspacePaths, copyIdentity } from '../src/workspace-paths.js';

const mockPath = fileURLToPath(new URL('../../tests/mock-agy.mjs', import.meta.url));
const projectName = 'Repository Project';
const appProject = {
  id: 'b38da906-b09a-4e6d-bb0f-c2f9d735bc15',
  name: 'dono/repo_algo',
  projectResources: {},
  permissionGrants: { permissionGrants: {}, v2Migrated: true },
  settings: { artifactReviewMode: 'always' },
  sidecar: { sidecarId: 'dono/repo_algo' },
};
const writePrompt = 'write: fixture';
const command = { executable: process.execPath, args: ['-e', 'console.log("test passed")'] };
interface Launch { cwd: string; selectedProject?: string; args: string[] }

async function repository(parent: string, name: string) {
  const root = path.join(parent, name);
  execFileSync('git', ['init', '--quiet', root]);
  await writeFile(path.join(root, 'source.txt'), 'source\n');
  return realpath(root);
}

async function until<T>(read: () => Promise<T | undefined> | T | undefined): Promise<T> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const found = await read();
    if (found !== undefined) return found;
    await delay(20);
  }
  throw new Error('Timed out waiting for fixture');
}

async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'agy-project-fixture-')));
  const state = path.join(dir, 'state');
  const registry = path.join(dir, '.gemini', 'config', 'projects');
  const spawnLog = path.join(dir, 'spawns.jsonl');
  const barrier = path.join(dir, 'barrier');
  const managers: TaskManager[] = [];
  t.after(async () => {
    await Promise.all(managers.map(manager => manager.shutdown()));
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await mkdir(state);
  await mkdir(registry, { recursive: true });
  const root = await repository(dir, 'repository');
  const copy = (source = root) => canonicalWorkspacePaths(state, source).copyDirectory;
  const metadata = (id = 'registered-id', name = projectName, folder = copy()) => ({
    id, name, projectResources: { resources: [{ folderUri: pathToFileURL(folder).href }] },
  });
  const projectFile = (id = 'registered-id') => path.join(registry, `${id}.json`);
  const register = async (record: ReturnType<typeof metadata> & Record<string, unknown> = metadata()) => {
    await writeFile(projectFile(record.id), JSON.stringify(record));
  };
  const manager = (projects: Record<string, string> = { [root]: projectName }, flags: string[] = [], env: NodeJS.ProcessEnv = {}) => {
    const config = loadConfig({
      AGY_PATH: process.execPath, BRIDGE_STATE_DIRECTORY: state, BRIDGE_TEST_EXECUTOR: 'agy', MAX_CONCURRENT_TASKS: '2',
      BRIDGE_AGY_PROJECTS: JSON.stringify(projects), DEFAULT_TIMEOUT_SECONDS: '40', ...env,
    });
    const cli = new CliAdapter(config, [mockPath, 'agy-1.5', `projects-dir=${registry}`, `spawn-log=${spawnLog}`, ...flags]);
    const tasks = new TaskManager(cli, config, undefined, {
      agyProjectsDirectory: registry, linuxBwrapDetection: { available: true, path: process.execPath },
    });
    managers.push(tasks);
    return { cli, tasks, config };
  };
  const spawns = async (): Promise<Launch[]> => {
    try { return (await readFile(spawnLog, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  };
  const run = (tasks: TaskManager, source = root) => tasks.run({ workingDirectory: source, prompt: writePrompt });
  const end = (tasks: TaskManager, id: string) => until(() => {
    const task = tasks.status(id);
    return ['completed', 'failed', 'cancelled', 'timeout'].includes(task.status) ? task : undefined;
  });
  const complete = async (tasks: TaskManager, id: string) => {
    const task = await end(tasks, id);
    assert.equal(task.status, 'completed', JSON.stringify(task.error));
    return task;
  };
  return { dir, state, registry, barrier, root, copy, metadata, projectFile, register, manager, run, end, complete, spawns };
}

function assertLaunch(launch: Launch, cwd: string, name = projectName, session?: string) {
  assert.equal(copyIdentity(launch.cwd), copyIdentity(cwd));
  assert.equal(launch.selectedProject, name);
  assert.equal(launch.args.filter(arg => arg === '--project').length, 1);
  assert.equal(launch.args[launch.args.indexOf('--project') + 1], name);
  assert.equal(launch.args.includes('--new-project'), false);
  assert.equal(launch.args.includes('--conversation'), session !== undefined);
  if (session) assert.equal(launch.args[launch.args.indexOf('--conversation') + 1], session);
}

test('same repository reuses one manually registered project across server restart', async t => {
  const f = await fixture(t);
  await f.register({ ...f.metadata(), settings: {}, permissions: [], grants: {}, permissionGrants: [] });
  const original = await readFile(f.projectFile());
  const { tasks } = f.manager();
  const one = await f.complete(tasks, (await f.run(tasks)).taskId);
  assert.deepEqual(one.agyProject, { id: 'registered-id', name: projectName, folderUri: pathToFileURL(f.copy()).href });
  assert.ok(!Object.hasOwn(clientTask(one), 'agyProject'));
  assert.ok(!Object.hasOwn(tasks.result(one.taskId).task, 'agyProject'));
  await tasks.shutdown();
  const restarted = f.manager({}, ['no-new-project-flag']).tasks;
  assert.deepEqual(restarted.status(one.taskId).agyProject, one.agyProject);
  const two = await f.complete(restarted, (await f.run(restarted)).taskId);
  assert.equal(two.copyDirectory, one.copyDirectory);
  assert.deepEqual(two.agyProject, one.agyProject);
  const launches = await f.spawns();
  assert.equal(launches.length, 2);
  launches.forEach(launch => assertLaunch(launch, f.copy()));
  assert.deepEqual(await readFile(f.projectFile()), original);
  const store = path.join(f.state, 'agy-projects');
  const files = await readdir(store);
  assert.equal(files.length, 1);
  const binding = path.join(store, files[0]!);
  assert.deepEqual(JSON.parse(await readFile(binding, 'utf8')), one.agyProject);
  if (process.platform !== 'win32') assert.equal((await stat(binding)).mode & 0o777, 0o600);
});

test('different repository roots have distinct projects and fixed folder names', async t => {
  const f = await fixture(t);
  const other = await repository(f.dir, 'other-repository');
  const otherName = 'Second Project';
  await f.register();
  await f.register(f.metadata('other-id', otherName, f.copy(other)));
  const { tasks } = f.manager({ [f.root]: projectName, [other]: otherName });
  const one = await f.run(tasks);
  const two = await f.run(tasks, other);
  const terminal = await Promise.all([f.complete(tasks, one.taskId), f.complete(tasks, two.taskId)]);
  assert.deepEqual(terminal.map(record => record.copyDirectory), [f.copy(), f.copy(other)]);
  assert.notEqual(f.copy(), f.copy(other));
  assert.match(path.basename(terminal[0]!.copyDirectory!), /^repository-[a-f0-9]{16}$/);
  assert.match(path.basename(terminal[1]!.copyDirectory!), /^other-repository-[a-f0-9]{16}$/);
  const logs = await f.spawns();
  assert.equal(logs.length, 2);
  assertLaunch(logs.find(log => log.selectedProject === projectName)!, f.copy());
  assertLaunch(logs.find(log => log.selectedProject === otherName)!, f.copy(other), otherName);
});

test('registration guidance refuses uncreated and deleted manual projects without fallback', async t => {
  const f = await fixture(t);
  await f.register(f.metadata('default-cli-project', 'default-cli-project', f.root));
  async function refuses(tasks: TaskManager, code: string) {
    await assert.rejects(f.run(tasks), (error: { code: string; message: string }) => {
      assert.equal(error.code, code);
      assert.ok(error.message.includes('In interactive agy, use /projects to register'));
      assert.ok(error.message.includes(f.copy()));
      assert.ok(error.message.includes(f.root));
      assert.ok(error.message.includes('no extra folders or custom settings'));
      assert.ok(error.message.includes('BRIDGE_AGY_PROJECTS'));
      assert.ok(error.message.includes(JSON.stringify(projectName)));
      return true;
    });
  }
  const { tasks } = f.manager();
  await refuses(tasks, 'AGY_PROJECT_MISSING');
  assert.deepEqual(await f.spawns(), []);
  await f.register();
  await f.complete(tasks, (await f.run(tasks)).taskId);
  await rm(f.projectFile());
  await refuses(tasks, 'AGY_PROJECT_MISSING');
  const launches = await f.spawns();
  assert.equal(launches.length, 1);
  assertLaunch(launches[0]!, f.copy());
});

test('automatic project creation serializes same-root launches and reuses the pin across restart', async t => {
  const f = await fixture(t);
  const siblingParent = path.join(f.dir, 'sibling');
  await mkdir(siblingParent);
  const siblingRoot = await repository(siblingParent, path.basename(f.root));
  await f.register(f.metadata('default-cli-project', 'default-cli-project', f.root));
  await f.register(f.metadata('unrelated-id-one', 'Unrelated Project', f.root));
  await f.register(f.metadata('unrelated-id-two', 'Unrelated Project', f.dir));
  const defaultBytes = await readFile(f.projectFile('default-cli-project'));
  const { tasks } = f.manager({}, ['write-project-registry=valid', `barrier-dir=${f.barrier}`]);
  const first = await f.run(tasks);
  await until(async () => (await f.spawns()).length === 1 ? true : undefined);
  const queued = await f.run(tasks);
  assert.equal(tasks.status(queued.taskId).status, 'queued');
  await until(() => tasks.status(first.taskId).agyProject);
  await writeFile(path.join(f.barrier, 'release'), '');
  const one = await f.complete(tasks, first.taskId);
  const two = await f.complete(tasks, queued.taskId);
  assert.ok(one.agyProject);
  assert.deepEqual(two.agyProject, one.agyProject);
  const other = await f.complete(tasks, (await f.run(tasks, siblingRoot)).taskId);
  assert.notEqual(path.basename(other.copyDirectory!), path.basename(one.copyDirectory!));
  assert.notEqual(other.agyProject?.id, one.agyProject.id);
  await tasks.shutdown();
  const restarted = f.manager({}, ['no-new-project-flag']).tasks;
  const three = await f.complete(restarted, (await f.run(restarted)).taskId);
  assert.deepEqual(three.agyProject, one.agyProject);
  const [create, reuse, createOther, reuseAfterRestart] = await f.spawns();
  for (const [launch, task] of [[create!, one], [createOther!, other]] as const) {
    assert.equal(launch.args.filter(arg => arg === '--new-project').length, 1);
    assert.ok(!launch.args.includes('--project'));
    assert.ok(!launch.args.includes('--conversation'));
    assert.equal(copyIdentity(launch.cwd), copyIdentity(task.copyDirectory!));
    assert.equal(task.agyProject?.name, path.basename(task.copyDirectory!));
    const registered = JSON.parse(await readFile(f.projectFile(task.agyProject!.id), 'utf8'));
    assert.deepEqual(registered, f.metadata(task.agyProject!.id, task.agyProject!.name, task.copyDirectory));
  }
  assertLaunch(reuse!, f.copy(), one.agyProject.name);
  assertLaunch(reuseAfterRestart!, f.copy(), one.agyProject.name);
  assert.deepEqual(await readFile(f.projectFile('default-cli-project')), defaultBytes);
});

test('Windows creates and reuses a project with a two-slash drive URI', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t);
  const { tasks } = f.manager({}, ['version=1.5.21', 'write-project-registry=windows-drive-uri']);
  const created = await f.complete(tasks, (await f.run(tasks)).taskId);
  const binding = created.agyProject;
  assert.ok(binding?.automatic);
  assert.match(binding.folderUri, /^file:\/\/[A-Za-z]:\//);
  assert.equal(copyIdentity(fileURLToPath(binding.folderUri)), copyIdentity(f.copy()));
  const file = f.projectFile(binding.id);
  const original = await readFile(file, 'utf8');
  assert.equal(JSON.parse(original).projectResources.resources[0].folderUri, binding.folderUri);
  await tasks.shutdown();

  const restarted = f.manager({}, ['version=1.5.21', 'no-new-project-flag']).tasks;
  const reused = await f.complete(restarted, (await f.run(restarted)).taskId);
  assert.deepEqual(reused.agyProject, binding);
  assert.equal(await readFile(file, 'utf8'), original);

  const canonicalUri = new URL(binding.folderUri).href;
  assert.match(canonicalUri, /^file:\/\/\//);
  await f.register({ ...f.metadata(binding.id, binding.name), projectResources: { resources: [{ folderUri: canonicalUri }] } });
  await assert.rejects(f.run(restarted), { code: 'AGY_PROJECT_REPLACED' });
  const [create, reuse, ...unexpected] = await f.spawns();
  assert.deepEqual(unexpected, []);
  assert.ok(create && reuse);
  assert.ok(create.args.includes('--new-project'));
  assert.ok(!create.args.includes('--project'));
  assert.equal(create.selectedProject, binding.name);
  assertLaunch(reuse, f.copy(), binding.name);
});

test('automatic project admission refuses known registry conflicts and unsupported creation before launch', async t => {
  const f = await fixture(t);
  const target = path.basename(f.copy());
  const code = (error: { code: string; message: string }) =>
    error.code === 'AGY_PROJECT_REQUIRED' && error.message.includes('/projects') && error.message.includes(f.copy());
  await assert.rejects(f.run(f.manager({}, ['no-new-project-flag']).tasks),
    (error: BridgeError) => code(error) && error.message.includes('--new-project'));
  await f.register(f.metadata('foreign-name', target.toUpperCase(), f.root));
  await assert.rejects(f.run(f.manager({}).tasks), (error: BridgeError) => code(error) && error.message.includes('conflicts'));
  await rm(f.projectFile('foreign-name'));
  await f.register(f.metadata('folder-one', 'First Folder Owner'));
  await f.register(f.metadata('folder-two', 'Second Folder Owner'));
  await assert.rejects(f.run(f.manager({}).tasks), (error: BridgeError) => code(error) && error.message.includes('conflicts'));
  await rm(f.projectFile('folder-one'));
  await rm(f.projectFile('folder-two'));
  await writeFile(f.projectFile('unknown'), JSON.stringify({ id: 'unknown', name: 'Other Project', resourcesV2: [] }));
  await assert.rejects(f.run(f.manager({}).tasks), (error: BridgeError) =>
    code(error) && error.message.includes('unrecognized-project-resources (unknown.json)'));
  assert.deepEqual(await f.spawns(), []);
});

function gitProjectResources(folderUri: string) {
  return { resources: [{ gitFolder: { defaultBranch: 'main', folderUri } }] };
}

test('registry discovery permits unrelated Git and empty resources during automatic creation and reuse', async t => {
  const f = await fixture(t);
  await writeFile(f.projectFile('unrelated-git'), JSON.stringify({
    id: 'unrelated-git', name: 'Unrelated Git', projectResources: gitProjectResources(pathToFileURL(f.root).href),
  }));
  await writeFile(f.projectFile('unrelated-empty'), JSON.stringify({
    id: 'unrelated-empty', name: 'Unrelated Empty', projectResources: {},
  }));
  const unrelated = await Promise.all(['unrelated-git', 'unrelated-empty'].map(id => readFile(f.projectFile(id))));
  const { tasks } = f.manager({}, ['write-project-registry=valid']);
  const first = await f.complete(tasks, (await f.run(tasks)).taskId);
  assert.ok(first.agyProject?.automatic);
  await tasks.shutdown();
  const restarted = f.manager({}, ['no-new-project-flag']).tasks;
  const second = await f.complete(restarted, (await f.run(restarted)).taskId);
  assert.deepEqual(second.agyProject, first.agyProject);
  const [create, reuse] = await f.spawns();
  assert.ok(create);
  assert.ok(create.args.includes('--new-project'));
  assert.ok(!create.args.includes('--project'));
  assertLaunch(reuse!, f.copy(), first.agyProject.name);
  assert.deepEqual(await Promise.all(['unrelated-git', 'unrelated-empty'].map(id => readFile(f.projectFile(id)))), unrelated);
});

test('automatic creation and reuse leave an unrelated Antigravity app record unchanged', async t => {
  const f = await fixture(t);
  const appFile = f.projectFile(appProject.id);
  await writeFile(appFile, JSON.stringify(appProject));
  const original = await readFile(appFile);
  const { tasks } = f.manager({}, ['write-project-registry=valid']);
  const created = await f.complete(tasks, (await f.run(tasks)).taskId);
  const name = path.basename(f.copy());
  assert.ok(created.agyProject?.automatic);
  assert.equal(created.agyProject.name, name);
  assert.notEqual(created.agyProject.id, appProject.id);
  assert.deepEqual(await readFile(appFile), original);
  await tasks.shutdown();

  const restarted = f.manager({}, ['no-new-project-flag']).tasks;
  const reused = await f.complete(restarted, (await f.run(restarted)).taskId);
  assert.deepEqual(reused.agyProject, created.agyProject);
  const launches = await f.spawns();
  assert.equal(launches.length, 2);
  assert.ok(launches[0]!.args.includes('--new-project'));
  assert.ok(!launches[0]!.args.includes('--project'));
  assert.equal(launches[0]!.selectedProject, name);
  assert.equal(copyIdentity(launches[0]!.cwd), copyIdentity(f.copy()));
  assertLaunch(launches[1]!, f.copy(), name);
  assert.deepEqual(await readFile(appFile), original);
});

test('invalid registry names cannot satisfy an explicit project selector', async t => {
  const f = await fixture(t);
  await f.register(f.metadata('default-cli-project', 'default-cli-project', f.root));
  await writeFile(f.projectFile(appProject.id), JSON.stringify(appProject));
  await assert.rejects(f.run(f.manager({ [f.root]: appProject.name }).tasks), { code: 'INVALID_CONFIGURATION' });
  const { tasks } = f.manager();
  for (const name of [appProject.name, 'dono\\repo_algo', `${projectName}\n`, 'Repository\u0085Project', 42]) {
    await writeFile(f.projectFile(appProject.id), JSON.stringify({ ...appProject, name }));
    await assert.rejects(f.run(tasks), { code: 'AGY_PROJECT_MISSING' });
  }
  assert.deepEqual(await f.spawns(), []);
  await f.register();
  await f.complete(tasks, (await f.run(tasks)).taskId);
  const launches = await f.spawns();
  assert.equal(launches.length, 1);
  assertLaunch(launches[0]!, f.copy());
});

test('automatic admission refuses conflicts from ineligible project IDs and folders', async t => {
  const f = await fixture(t);
  const workspace = path.dirname(f.copy());
  const alias = path.join(f.dir, 'workspace-alias');
  await mkdir(workspace, { recursive: true });
  await symlink(workspace, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const { tasks } = f.manager({}, ['write-project-registry=valid']);
  const id = path.basename(f.copy()).toUpperCase();
  for (const record of [
    { ...appProject, id },
    { ...appProject, projectResources: f.metadata().projectResources },
    { ...appProject, projectResources: gitProjectResources(pathToFileURL(path.join(alias, 'copy')).href) },
  ]) {
    await writeFile(f.projectFile(record.id), JSON.stringify(record));
    await assert.rejects(f.run(tasks), (error: BridgeError) =>
      error.code === 'AGY_PROJECT_REQUIRED' && /conflicts/.test(error.message) && /\/projects/.test(error.message));
    await rm(f.projectFile(record.id));
  }
  assert.deepEqual(await f.spawns(), []);
});

test('a pinned project refuses ineligible folder and ID conflicts and an invalid pinned name', async t => {
  const f = await fixture(t);
  await f.register();
  const { tasks } = f.manager();
  await f.complete(tasks, (await f.run(tasks)).taskId);
  await f.register(f.metadata(appProject.id, appProject.name));
  await assert.rejects(f.run(tasks), { code: 'AGY_PROJECT_AMBIGUOUS' });
  await rm(f.projectFile(appProject.id));
  const collidingId = projectName.toUpperCase();
  await f.register(f.metadata(collidingId, appProject.name, f.root));
  await assert.rejects(f.run(tasks), { code: 'AGY_PROJECT_AMBIGUOUS' });
  await rm(f.projectFile(collidingId));
  await f.register(f.metadata('registered-id', appProject.name));
  await assert.rejects(f.run(tasks), { code: 'AGY_PROJECT_REPLACED' });
  const launches = await f.spawns();
  assert.equal(launches.length, 1);
  assertLaunch(launches[0]!, f.copy());
});

test('registry discovery counts Git resources targeting the named, legacy, or aliased fixed folder', async t => {
  const f = await fixture(t);
  const workspace = path.dirname(f.copy());
  const alias = path.join(f.dir, 'workspace-alias');
  await mkdir(workspace, { recursive: true });
  await symlink(workspace, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const { tasks } = f.manager({}, ['write-project-registry=valid']);
  for (const target of [f.copy(), path.join(workspace, 'copy'), path.join(alias, path.basename(f.copy())), path.join(alias, 'copy')]) {
    await writeFile(f.projectFile('git-owner'), JSON.stringify({
      id: 'git-owner', name: 'Git Owner', projectResources: gitProjectResources(pathToFileURL(target).href),
    }));
    await assert.rejects(f.run(tasks), (error: BridgeError) =>
      error.code === 'AGY_PROJECT_REQUIRED' && /conflicts/.test(error.message) && /\/projects/.test(error.message));
  }
  assert.deepEqual(await f.spawns(), []);
});

test('registry discovery refuses missing, malformed, and unknown project resources', async t => {
  const f = await fixture(t);
  const { tasks } = f.manager({}, ['write-project-registry=valid']);
  const folderUri = pathToFileURL(f.root).href;
  for (const projectResources of [
    undefined, null, [], { unknown: [] }, { resources: null },
    { resources: [{ unknown: { folderUri } }] },
    { resources: [{ gitFolder: { folderUri } }] },
    { resources: [{ gitFolder: { defaultBranch: ' ', folderUri } }] },
    { resources: [{ gitFolder: { defaultBranch: 'main', folderUri: 'not a URI' } }] },
    { resources: [{ gitFolder: { defaultBranch: 'main', folderUri, extra: true } }] },
    { resources: [{ gitFolder: { defaultBranch: 'main', folderUri }, extra: true }] },
  ]) {
    await writeFile(f.projectFile('unverified'), JSON.stringify({ id: 'unverified', name: 'Unverified', projectResources }));
    await assert.rejects(f.run(tasks), (error: BridgeError) =>
      error.code === 'AGY_PROJECT_REQUIRED' && error.message.includes('unrecognized-project-resources (unverified.json)') &&
      /\/projects/.test(error.message));
  }
  assert.deepEqual(await f.spawns(), []);
});

test('a selected manual project still requires one direct folder resource', async t => {
  const f = await fixture(t);
  const { tasks } = f.manager();
  for (const projectResources of [gitProjectResources(pathToFileURL(f.copy()).href), {}]) {
    await writeFile(f.projectFile(), JSON.stringify({ id: 'registered-id', name: projectName, projectResources }));
    await assert.rejects(f.run(tasks), { code: 'AGY_PROJECT_SETTINGS_UNSUPPORTED' });
  }
  assert.deepEqual(await f.spawns(), []);
});

test('a newly registered managed project with a Git resource is not pinned', async t => {
  const f = await fixture(t);
  const { cli } = f.manager({});
  await cli.discover();
  const workspace = canonicalWorkspacePaths(f.state, f.root);
  const store = new AgyProjectStore(f.state, f.root);
  const check = { cli, store, workspace, registryDirectory: f.registry, sourceDirectory: f.root, continuation: false };
  await mkdir(workspace.copyDirectory, { recursive: true });
  const plan = planAgyProjectLaunch(check);
  assert.ok(plan?.mode === 'create');
  await writeFile(f.projectFile('newly-registered'), JSON.stringify({
    id: 'newly-registered', name: path.basename(f.copy()), projectResources: gitProjectResources(pathToFileURL(f.copy()).href),
  }));
  assert.throws(() => verifyAgyProjectCreation(check, plan, false), { code: 'AGY_PROJECT_REQUIRED' });
  assert.equal(store.read(), undefined);
  assert.deepEqual(await f.spawns(), []);
});

test('invalid automatic registration is refused before any conversation frames and is not reused', async t => {
  for (const issue of ['wrong-name', 'wrong-folder']) {
    const f = await fixture(t);
    const { tasks } = f.manager({}, [`write-project-registry=${issue}`, `barrier-dir=${f.barrier}`]);
    const first = await f.end(tasks, (await f.run(tasks)).taskId);
    assert.equal(first.error?.code, 'AGY_PROJECT_REQUIRED');
    assert.match(first.error.message, /\/projects/);
    assert.equal(first.sessionId, undefined);
    assert.equal(first.agyProject, undefined);
    assert.ok(!tasks.readEvents(first.taskId).events.some(event => event.type === 'agent.started'));
    const records = inspectAgyProjectsRegistry(f.registry);
    assert.equal(records.length, 1);
    // A wrong name still occupies the folder; a wrong folder still occupies the name.
    await assert.rejects(f.run(tasks), { code: 'AGY_PROJECT_REQUIRED' });
    assert.equal((await f.spawns()).length, 1);
  }
});

test('automatic creation checks the registry again immediately before spawn', async t => {
  const f = await fixture(t);
  const { tasks } = f.manager({}, ['write-project-registry=valid']);
  const append = tasks.events.append.bind(tasks.events);
  t.mock.method(tasks.events, 'append', (...args: Parameters<typeof append>) => {
    if (args[1] === 'task.started') {
      writeFileSync(f.projectFile('other-id'), JSON.stringify(f.metadata('other-id', path.basename(f.copy()), f.root)));
    }
    return append(...args);
  });
  const denied = await f.end(tasks, (await f.run(tasks)).taskId);
  assert.equal(denied.error?.code, 'AGY_PROJECT_REQUIRED');
  assert.deepEqual(await f.spawns(), []);
});

test('a managed creation without a registry entry cannot report success', async t => {
  const f = await fixture(t);
  const { tasks } = f.manager({}, ['write-project-registry=missing']);
  const denied = await f.end(tasks, (await f.run(tasks)).taskId);
  assert.equal(denied.error?.code, 'AGY_PROJECT_REQUIRED');
  assert.equal(denied.sessionId, undefined);
  assert.equal(denied.agyProject, undefined);
  assert.equal((await f.spawns()).length, 1);
  assert.deepEqual(inspectAgyProjectsRegistry(f.registry), []);
});

test('manual project folder migration keeps the pinned ID and never creates a replacement', async t => {
  const f = await fixture(t);
  const old = path.join(path.dirname(f.copy()), 'copy');
  const original = f.metadata(undefined, projectName, old);
  new AgyProjectStore(f.state, f.root).persist({
    id: original.id, name: projectName, folderUri: pathToFileURL(old).href,
  });
  await f.register(original);
  const { tasks } = f.manager(undefined, ['write-project-registry=valid']);
  await assert.rejects(f.run(tasks), { code: 'AGY_PROJECT_REPLACED' });
  assert.deepEqual(await f.spawns(), []);
  await f.register();
  const next = await f.complete(tasks, (await f.run(tasks)).taskId);
  assert.equal(next.agyProject?.id, original.id);
  assert.equal(next.agyProject?.folderUri, pathToFileURL(f.copy()).href);
  assertLaunch((await f.spawns())[0]!, f.copy());
});

test('deleted automatic project is recreated with a warning, without reusing its conversation', async t => {
  const f = await fixture(t);
  const { tasks } = f.manager({}, ['write-project-registry=valid']);
  const first = await f.complete(tasks, (await f.run(tasks)).taskId);
  assert.ok(first.agyProject);
  await rm(f.projectFile(first.agyProject.id));
  const resume = () => tasks.resume({ workingDirectory: f.root, prompt: 'continue: fixture' }, first.taskId);
  await assert.rejects(resume(), { code: 'AGY_PROJECT_MISSING' });
  const next = await f.complete(tasks, (await f.run(tasks)).taskId);
  assert.notEqual(next.agyProject?.id, first.agyProject.id);
  assert.ok(tasks.readEvents(next.taskId).events.some(event =>
    event.type === 'agy.project.warning' && (event.data as { code: string }).code === 'AGY_PROJECT_DELETED'));
  assert.ok((await f.spawns())[1]!.args.includes('--new-project'));
  await assert.rejects(resume(), { code: 'AGY_PROJECT_REPLACED' });
  const { tasks: manual } = f.manager(undefined, ['write-project-registry=valid']);
  await assert.rejects(f.run(manual), { code: 'AGY_PROJECT_AMBIGUOUS' });
  assert.equal((await f.spawns()).length, 2);
  await rm(f.projectFile(next.agyProject!.id));
  await f.register();
  const explicit = await f.complete(manual, (await f.run(manual)).taskId);
  assert.equal(explicit.agyProject?.id, 'registered-id');
  assertLaunch((await f.spawns())[2]!, f.copy());
});

function holdProjectRegistration(t: TestContext, registry: string, name: string) {
  let notify!: () => void;
  const observed = new Promise<void>(resolve => { notify = resolve; });
  let held = true;
  let seen = false;
  const execute: (request: ExecutionRequest, hooks?: AgyExecutionHooks) => Promise<AgyExecutionResult> =
    AgyExecutionAdapter.prototype.execute;
  t.mock.method(AgyExecutionAdapter.prototype, 'execute', function (this: AgyExecutionAdapter,
    request: ExecutionRequest, hooks?: AgyExecutionHooks) {
    if (!hooks?.onProjectRegistration) return execute.call(this, request, hooks);
    return execute.call(this, request, { ...hooks, onProjectRegistration: required => {
      if (!held) return hooks.onProjectRegistration!(required);
      // Once the barrier has signalled, fixture writes may be in progress.
      // Do not scan those writes from the mock; production verifies after release.
      if (!seen && inspectAgyProjectsRegistry(registry).some(record => record.name === name)) {
        seen = true;
        notify();
      }
      return false;
    } });
  });
  return { observed, release: () => { held = false; } };
}

for (const recreate of [false, true]) {
  test(`same-root admission waits behind ${recreate ? 'recreation' : 'creation'} while the registry entry is not yet pinned`, async t => {
    const f = await fixture(t);
    const flags = ['write-project-registry=valid', `barrier-dir=${f.barrier}`, `barrier-count=${recreate ? 2 : 1}`];
    const { tasks } = f.manager({}, flags);
    const other = await repository(f.dir, 'independent-root');
    const store = new AgyProjectStore(f.state, f.root);
    await mkdir(f.barrier);
    const releasePath = path.join(f.barrier, 'release');
    let previousId: string | undefined;
    if (recreate) {
      await writeFile(releasePath, '');
      const prior = await f.complete(tasks, (await f.run(tasks)).taskId);
      previousId = prior.agyProject!.id;
      await rm(f.projectFile(previousId));
      await rm(releasePath);
    }
    // The child stops before its first frame. Hold the verification hook too, so
    // the observed registry write cannot be pinned before the second admission.
    const gate = holdProjectRegistration(t, f.registry, path.basename(f.copy()));
    const first = await f.run(tasks);
    let queued: Awaited<ReturnType<typeof f.run>>;
    let unrelated: Awaited<ReturnType<typeof f.run>>;
    let registeredId: string;
    try {
      await gate.observed;
      assert.equal(store.read()?.id, previousId);
      registeredId = inspectAgyProjectsRegistry(f.registry).find(record => record.name === path.basename(f.copy()))!.id;
      assert.notEqual(registeredId, previousId);
      // An unrelated root must still validate now rather than wait or bypass checks.
      await f.register(f.metadata('unrelated-collision', path.basename(f.copy(other)), other));
      await assert.rejects(f.run(tasks, other), { code: 'AGY_PROJECT_REQUIRED' });
      await rm(f.projectFile('unrelated-collision'));
      unrelated = await f.run(tasks, other);
      queued = await f.run(tasks);
      assert.equal(tasks.status(queued.taskId).status, 'queued');
      assert.equal(store.read()?.id, previousId);
    } finally {
      gate.release();
      await writeFile(releasePath, '');
    }
    assert.equal((await f.complete(tasks, first.taskId)).agyProject?.id, registeredId);
    assert.equal((await f.complete(tasks, queued.taskId)).agyProject?.id, registeredId);
    assert.notEqual((await f.complete(tasks, unrelated.taskId)).agyProject?.id, registeredId);
    const launches = (await f.spawns()).filter(launch => copyIdentity(launch.cwd) === copyIdentity(f.copy()));
    assert.equal(launches.length, recreate ? 3 : 2);
    assertLaunch(launches.at(-1)!, f.copy(), path.basename(f.copy()));
  });
}

test('a failed creation clears deferral and a queued task checks its own launch', async t => {
  const f = await fixture(t);
  const { tasks } = f.manager({}, ['write-project-registry=valid', `barrier-dir=${f.barrier}`]);
  const gate = holdProjectRegistration(t, f.registry, path.basename(f.copy()));
  const first = await f.run(tasks);
  let queued: Awaited<ReturnType<typeof f.run>>;
  try {
    await gate.observed;
    queued = await f.run(tasks);
    await f.register(f.metadata('second-owner', path.basename(f.copy())));
  } finally {
    gate.release();
    await mkdir(f.barrier, { recursive: true });
    await writeFile(path.join(f.barrier, 'release'), '');
  }
  assert.equal((await f.end(tasks, first.taskId)).error?.code, 'AGY_PROJECT_REQUIRED');
  assert.equal((await f.end(tasks, queued.taskId)).error?.code, 'AGY_PROJECT_REQUIRED');
  await assert.rejects(f.run(tasks), { code: 'AGY_PROJECT_REQUIRED' });
  assert.equal((await f.spawns()).length, 1);
});

test('a same-name explicit mapping selects a manual replacement only for fresh tasks', async t => {
  const f = await fixture(t);
  const auto = f.manager({}, ['write-project-registry=valid']).tasks;
  const first = await f.complete(auto, (await f.run(auto)).taskId);
  const original = first.agyProject!;
  await auto.shutdown();
  await rm(f.projectFile(original.id));
  await f.register(f.metadata('manual-replacement', original.name));
  const manualBytes = await readFile(f.projectFile('manual-replacement'));
  const { tasks } = f.manager({ [f.root]: original.name }, ['no-new-project-flag']);
  const next = await f.complete(tasks, (await f.run(tasks)).taskId);
  assert.equal(next.agyProject?.id, 'manual-replacement');
  assert.equal(next.agyProject?.automatic, undefined);
  assert.deepEqual(await readFile(f.projectFile('manual-replacement')), manualBytes);
  assertLaunch((await f.spawns())[1]!, f.copy(), original.name);
  await assert.rejects(tasks.resume({ workingDirectory: f.root, prompt: 'continue: fixture' }, first.taskId), { code: 'AGY_PROJECT_REPLACED' });
  assert.equal((await f.spawns()).length, 2);
});

test('an explicit mapping can adopt the same automatic project without invalidating prior conversations', async t => {
  const f = await fixture(t);
  const auto = f.manager({}, ['write-project-registry=valid']).tasks;
  const first = await f.complete(auto, (await f.run(auto)).taskId);
  const original = first.agyProject!;
  assert.equal(original.automatic, true);
  await auto.shutdown();
  const { tasks } = f.manager({ [f.root]: original.name }, ['no-new-project-flag']);
  const adopted = await f.complete(tasks, (await f.run(tasks)).taskId);
  assert.equal(adopted.agyProject?.id, original.id);
  assert.equal(new AgyProjectStore(f.state, f.root).read()?.automatic, undefined);
  const resumed = await f.complete(tasks, (await tasks.resume({ workingDirectory: f.root, prompt: 'continue: fixture' }, first.taskId)).taskId);
  assert.equal(resumed.agyProject?.id, original.id);
  assert.equal(resumed.sessionId, first.sessionId);
  assertLaunch((await f.spawns())[2]!, f.copy(), original.name, first.sessionId);
});

test('same-root submissions serialize and both select the registered binding', async t => {
  const f = await fixture(t);
  await f.register();
  const { tasks } = f.manager(undefined, [`barrier-dir=${f.barrier}`, 'barrier-count=1']);
  const one = await f.run(tasks);
  await until(async () => (await f.spawns()).length === 1 ? true : undefined);
  const two = await f.run(tasks);
  assert.equal(tasks.status(two.taskId).status, 'queued');
  assert.equal((await f.spawns()).length, 1);
  await mkdir(f.barrier, { recursive: true });
  await writeFile(path.join(f.barrier, 'release'), '');
  await f.complete(tasks, one.taskId);
  await f.complete(tasks, two.taskId);
  const logs = await f.spawns();
  assert.equal(logs.length, 2);
  logs.forEach(launch => assertLaunch(launch, f.copy()));
});

test('validates the entire target JSON, including settings, folder list and local URI', async t => {
  const f = await fixture(t);
  const { tasks } = f.manager();
  const sample = f.metadata();
  const resource = sample.projectResources.resources[0]!;
  const bad = [
    { ...sample, settings: { shell: true } }, { ...sample, permissions: ['custom'] },
    { ...sample, grants: null }, { ...sample, permissionGrants: { custom: [] } }, { ...sample, extra: {} },
    { ...sample, projectResources: { ...sample.projectResources, extra: [] } },
    { ...sample, projectResources: { resources: [resource, { folderUri: pathToFileURL(f.root).href }] } },
    { ...sample, projectResources: { resources: [] } },
    { ...sample, projectResources: { resources: [{ ...resource, custom: {} }] } },
    ...['file://localhost/', 'file://remote/', 'file://user:pass@remote/', 'file:relative', resource.folderUri + '?', resource.folderUri + '#']
      .map(folderUri => ({ ...sample, projectResources: { resources: [{ folderUri }] } })),
  ];
  for (const invalid of bad) {
    await f.register(invalid);
    await assert.rejects(f.run(tasks), { code: 'AGY_PROJECT_SETTINGS_UNSUPPORTED' });
  }
  await f.register(f.metadata(undefined, undefined, f.root));
  await assert.rejects(f.run(tasks), { code: 'AGY_PROJECT_UNVERIFIED' });
  assert.deepEqual(await f.spawns(), []);
});

test('managed project selection rejects unsafe drive and host URI spellings', async t => {
  const f = await fixture(t);
  const { tasks } = f.manager();
  for (const folderUri of [
    'file://servidor/compartilhamento',
    'file://localhost/',
    'file://user:pass@C:/fixture',
    'file://C|/fixture',
    'file://%43:/fixture',
    'file://C:fixture',
    'file://C:/fixture?',
    'file://C:/fixture#',
    'file://C:/fixture\\folder',
    'file://C:/some folder',
    'file://C:/some\u0001folder',
    'file://C:/%folder',
    'file://C:/%00folder',
    'file://C:/%2f%2fservidor/compartilhamento',
    'file://C:/%5c%5cservidor/compartilhamento',
    'file:////servidor/compartilhamento',
    ...(process.platform === 'win32' ? [] : ['file://C:/fixture']),
  ]) {
    await f.register({ ...f.metadata(), projectResources: { resources: [{ folderUri }] } });
    await assert.rejects(f.run(tasks), { code: 'AGY_PROJECT_SETTINGS_UNSUPPORTED', message: /invalid-project-folder-uri/ });
  }
  assert.deepEqual(await f.spawns(), []);
});

test('managed project selection rejects a UNC-like path exposed by URL normalization', async t => {
  const f = await fixture(t);
  const { tasks } = f.manager();
  // On POSIX, the normalized leading double slash can otherwise resolve to the fixed copy.
  const folderUri = `file:///./${pathToFileURL(f.copy()).pathname}`;
  await f.register({ ...f.metadata(), projectResources: { resources: [{ folderUri }] } });
  await assert.rejects(f.run(tasks), { code: 'AGY_PROJECT_SETTINGS_UNSUPPORTED', message: /invalid-project-folder-uri/ });
  assert.deepEqual(await f.spawns(), []);
});

test('rejects duplicate registry keys anywhere in the JSON before spawning', async t => {
  const f = await fixture(t);
  const { tasks } = f.manager();
  const metadata = JSON.stringify(f.metadata());
  const resources = JSON.stringify(f.metadata().projectResources);
  const nested = `{"resources":[{"folderUri":"file:///wrong","folder\\u0055ri":${JSON.stringify(pathToFileURL(f.copy()).href)}}]}`;
  for (const json of [
    `{"settings":{"custom":true},"settings":{},${metadata.slice(1)}`,
    `{"projectResources":{"resources":[]},${metadata.slice(1)}`,
    metadata.replace(resources, nested),
  ]) {
    await writeFile(f.projectFile(), json);
    await assert.rejects(f.run(tasks), { code: 'AGY_PROJECT_UNVERIFIED' });
  }
  assert.deepEqual(await f.spawns(), []);
  await f.register();
  await f.register({ ...f.metadata('personal-id', 'Personal', f.root), notes: [
    { detail: 'Quoted text: "\\"settings\\": {}"' }, { detail: '{[literal]}' },
  ] });
  assert.equal(inspectAgyProjectsRegistry(f.registry).length, 2);
});

test('fresh admission tolerates stale .gemini but the prepared copy is checked again immediately before spawn', async t => {
  const f = await fixture(t);
  await f.register();
  const { tasks } = f.manager();
  const protectedFile = path.join(f.copy(), 'nested', '.GeMiNi', 'config.json');
  await mkdir(path.dirname(protectedFile), { recursive: true });
  await writeFile(protectedFile, '{}');
  const execute: (request: ExecutionRequest, hooks?: AgyExecutionHooks) => Promise<AgyExecutionResult> =
    AgyExecutionAdapter.prototype.execute;
  t.mock.method(AgyExecutionAdapter.prototype, 'execute', async function (this: AgyExecutionAdapter,
    request: ExecutionRequest, hooks?: AgyExecutionHooks) {
    await assert.rejects(readFile(protectedFile), { code: 'ENOENT' }); // Reset removed the stale file.
    await mkdir(path.dirname(protectedFile), { recursive: true });
    await writeFile(protectedFile, '{}'); // Plant after the normal copy checks, just before the spawn hook.
    return execute.call(this, request, hooks);
  });
  const denied = await f.end(tasks, (await f.run(tasks)).taskId);
  assert.equal(denied.error?.code, 'AGENT_CONFIG_IN_COPY');
  assert.deepEqual(await f.spawns(), []);
});

test('blocks .gemini in the patch guard and both hooks, including a new nested directory', async t => {
  const f = await fixture(t);
  const protectedFile = path.join('nested', '.GeMiNi', 'config.json');
  assert.throws(() => assertNoProtectedPatchPaths([protectedFile]), { code: 'AGENT_CONFIG_IN_PATCH' });
  assert.equal(isProtectedPatchPath('nested\\GEMINI~1\\config.json', 'win32'), true);
  assert.equal(isProtectedPatchPath('nested\\GE1A2B~1\\config.json', 'win32'), true);
  assert.equal(isProtectedPatchPath('nested\\GE1A2B~1\\config.json', 'linux'), false);
  const hook = (file: string, target: string) => JSON.parse(execFileSync(process.execPath, [file], {
    cwd: path.dirname(file), encoding: 'utf8', input: JSON.stringify({
      toolCall: { name: 'write_to_file', args: { TargetFile: path.join(f.copy(), target) } }, conversationId: 'fixture',
    }),
  })).decision;
  const guard = buildAgentGuardFiles(f.copy(), f.copy(), 'write').find(file => file.path.endsWith('.mjs'))!;
  const guardPath = path.join(f.copy(), guard.path);
  await mkdir(path.dirname(guardPath), { recursive: true });
  await writeFile(guardPath, guard.content);
  assert.equal(hook(guardPath, 'allowed.txt'), 'allow');
  assert.equal(hook(guardPath, protectedFile), 'deny');
  await rm(path.dirname(guardPath), { recursive: true });
  const executionId = randomUUID();
  const policy = resolveAgentPolicy({ allowedTools: ['write_to_file'] }, ['write_to_file'], [], 'write', executionId);
  await stageExecutionPolicy(f.copy(), { policy, catalog: [], stateDirectory: f.state, executionId }, DEFAULT_PROJECT_LIMITS);
  const policyHook = path.join(f.copy(), '.agents', 'bridge-execution-hook.mjs');
  assert.equal(hook(policyHook, 'allowed.txt'), 'allow');
  assert.equal(hook(policyHook, protectedFile), 'deny');
});

test('bounds copy configuration scan depth', async t => {
  const f = await fixture(t);
  const deepest = path.join(f.copy(), ...Array<string>(128).fill('d'));
  await mkdir(deepest, { recursive: true });
  assert.doesNotThrow(() => assertNoCopyProjectConfig(f.copy()));
  await mkdir(path.join(deepest, 'd'));
  assert.throws(() => assertNoCopyProjectConfig(f.copy()), { code: 'AGY_PROJECT_UNVERIFIED' });
});

test('only target-name ambiguity and competing copy references block, not other names or source projects', async t => {
  const f = await fixture(t);
  const { tasks } = f.manager();
  await f.register();
  await f.register(f.metadata('colliding', projectName.toUpperCase(), f.root));
  await assert.rejects(f.run(tasks), { code: 'AGY_PROJECT_AMBIGUOUS' });
  await rm(f.projectFile());
  await assert.rejects(f.run(tasks), { code: 'AGY_PROJECT_AMBIGUOUS' });
  await f.register();
  await f.register(f.metadata('colliding', projectName, f.root));
  await assert.rejects(f.run(tasks), { code: 'AGY_PROJECT_AMBIGUOUS' });
  assert.deepEqual(await f.spawns(), []);
  await f.register(f.metadata('colliding', 'Personal', f.root));
  await f.register(f.metadata('unrelated', 'personal', f.dir));
  await f.complete(tasks, (await f.run(tasks)).taskId);
  assertLaunch((await f.spawns())[0]!, f.copy());
});

test('rejects another project ID that matches the selected name case-insensitively', async t => {
  const f = await fixture(t);
  const { tasks } = f.manager();
  await f.register();
  await f.register(f.metadata(projectName.toUpperCase(), 'Unrelated Name', f.root));
  await assert.rejects(f.run(tasks), { code: 'AGY_PROJECT_AMBIGUOUS' });
  assert.deepEqual(await f.spawns(), []);
});

test('unrelated remote folder URIs do not enter local folder resolution', async t => {
  const f = await fixture(t);
  const { tasks } = f.manager();
  await f.register();
  await f.register({ ...f.metadata('remote-id', 'Remote Project'), projectResources: {
    resources: [{ folderUri: 'file://remote-host/share/copy' }],
  } });
  const convert = url.fileURLToPath;
  let remoteConversions = 0;
  const conversion = t.mock.method(url, 'fileURLToPath', (...args: Parameters<typeof convert>) => {
    if (new URL(args[0]).hostname === 'remote-host') {
      remoteConversions++;
      return f.copy(); // If reached, model a remote path resolving to a competing copy.
    }
    return convert(...args);
  });
  syncBuiltinESMExports();
  try {
    await f.complete(tasks, (await f.run(tasks)).taskId);
    assert.equal(remoteConversions, 0);
    assertLaunch((await f.spawns())[0]!, f.copy());
  } finally {
    conversion.mock.restore();
    syncBuiltinESMExports();
  }
});

test('rejects id, name, URI and configured-name replacement after pinning', async t => {
  const f = await fixture(t);
  await f.register();
  const { tasks } = f.manager();
  await f.complete(tasks, (await f.run(tasks)).taskId);
  await rm(f.projectFile());
  await f.register(f.metadata('replacement-id'));
  await assert.rejects(f.run(tasks), { code: 'AGY_PROJECT_REPLACED' });
  await rm(f.projectFile('replacement-id'));
  await f.register(f.metadata(undefined, 'Renamed Project'));
  await assert.rejects(f.run(tasks), { code: 'AGY_PROJECT_REPLACED' });
  await f.register(f.metadata(undefined, undefined, f.root));
  await assert.rejects(f.run(tasks), { code: 'AGY_PROJECT_REPLACED' });
  await f.register();
  await f.register(f.metadata('other-id', 'Competing Project'));
  await assert.rejects(f.run(tasks), { code: 'AGY_PROJECT_AMBIGUOUS' });
  await f.register({ ...f.metadata('other-id', 'Competing Project'), projectResources: {
    resources: [{ folderUri: pathToFileURL(f.root).href }, { folderUri: pathToFileURL(f.copy()).href + '#' }],
  } });
  await assert.rejects(f.run(tasks), { code: 'AGY_PROJECT_AMBIGUOUS' });
  await rm(f.projectFile('other-id'));
  await assert.rejects(f.run(f.manager({ [f.root]: 'New Name' }).tasks), { code: 'AGY_PROJECT_REPLACED' });
  assert.equal((await f.spawns()).length, 1);
});

test('rejects registry changes between admission and spawn, and after the process has started', async t => {
  const f = await fixture(t);
  await f.register();
  const { tasks } = f.manager(undefined, [`barrier-dir=${f.barrier}`]);
  const append = tasks.events.append.bind(tasks.events);
  const gate = t.mock.method(tasks.events, 'append', (...args: Parameters<typeof append>) => {
    if (args[1] === 'task.started') writeFileSync(f.projectFile(), JSON.stringify(f.metadata(undefined, 'Changed Name')));
    return append(...args);
  });
  // Discovery and admission see the original record; the queued launch must check again.
  const denied = await f.end(tasks, (await f.run(tasks)).taskId);
  assert.equal(denied.error?.code, 'AGY_PROJECT_REPLACED');
  assert.deepEqual(await f.spawns(), []);
  gate.mock.restore();
  await f.register();
  const running = await f.run(tasks);
  await until(async () => (await f.spawns()).length === 1 ? true : undefined);
  const bindingDir = path.join(f.state, 'agy-projects');
  const [file] = await readdir(bindingDir);
  const binding = path.join(bindingDir, file!);
  const original = JSON.parse(await readFile(binding, 'utf8'));
  await writeFile(binding, JSON.stringify({ ...original, id: 'replaced-during-run' }));
  await mkdir(f.barrier, { recursive: true });
  await writeFile(path.join(f.barrier, 'release'), '');
  assert.equal((await f.end(tasks, running.taskId)).error?.code, 'AGY_PROJECT_REPLACED');
});

test('post-launch verification retries busy locks and only overrides thrown execution errors for project violations', async t => {
  const f = await fixture(t);
  await f.register();
  const { tasks } = f.manager();
  const acquire = StateStore.prototype.acquire;
  let busy = 0;
  t.mock.method(StateStore.prototype, 'acquire', function (this: StateStore, name: string) {
    if (name.startsWith('agy-project-') && busy > 0) {
      busy--;
      throw new BridgeError('STATE_BUSY', 'Fixture project lock is busy');
    }
    return acquire.call(this, name);
  });
  const execute: (request: ExecutionRequest, hooks?: AgyExecutionHooks) => Promise<AgyExecutionResult> =
    AgyExecutionAdapter.prototype.execute;
  let outcome: 'transient' | 'busy-success' | 'busy-error' | 'violation' = 'transient';
  t.mock.method(AgyExecutionAdapter.prototype, 'execute', async function (this: AgyExecutionAdapter,
    request: ExecutionRequest, hooks?: AgyExecutionHooks) {
    const result = await execute.call(this, request, hooks);
    if (outcome === 'transient') {
      busy = 1;
      return result;
    }
    if (outcome === 'violation') await f.register({ ...f.metadata(), settings: { custom: true } });
    else busy = 3;
    if (outcome === 'busy-success') return result;
    throw new BridgeError('AGY_IO_FAILED', 'Fixture execution failed');
  });
  await f.complete(tasks, (await f.run(tasks)).taskId);
  outcome = 'busy-success';
  assert.equal((await f.end(tasks, (await f.run(tasks)).taskId)).error?.code, 'STATE_BUSY');
  outcome = 'busy-error';
  assert.equal((await f.end(tasks, (await f.run(tasks)).taskId)).error?.code, 'AGY_IO_FAILED');
  assert.equal(busy, 0);
  outcome = 'violation';
  assert.equal((await f.end(tasks, (await f.run(tasks)).taskId)).error?.code, 'AGY_PROJECT_SETTINGS_UNSUPPORTED');
  assert.equal((await f.spawns()).length, 4);
});

test('resume, conversation fallback and native agy tests preserve the verified project', async t => {
  const f = await fixture(t);
  await f.register();
  const { tasks } = f.manager();
  const options = { workingDirectory: f.root, prompt: 'continue: fixture' };
  const first = await f.complete(tasks, (await f.run(tasks)).taskId);
  await f.complete(tasks, (await tasks.run({ ...options, prompt: 'write-many: displace first checkpoint' })).taskId);
  const resumed = await f.complete(tasks, (await tasks.resume(options, first.taskId)).taskId);
  await assert.rejects(readFile(path.join(f.copy(), 'one.txt')), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(f.copy(), 'BLACK_GRAVITY_TEST.md'), 'utf8'), 'Antigravity MCP bridge test successful.');
  const native = await tasks.startTests(resumed.taskId, (await tasks.preview(resumed.taskId)).sha256, command);
  const tested = await f.complete(tasks, native.taskId);
  assert.equal(tested.tests?.at(-1)?.source, 'agy-tool');
  assert.deepEqual(tested.agyProject, first.agyProject);
  const fallbackTasks = f.manager({}, ['missing-conversation']).tasks;
  const fallback = await f.complete(fallbackTasks, (await fallbackTasks.resume(options, tested.taskId)).taskId);
  assert.deepEqual(fallback.agyProject, first.agyProject);
  const logs = await f.spawns();
  assert.equal(logs.length, 6);
  [undefined, undefined, first.sessionId, first.sessionId, first.sessionId, undefined].forEach((session, i) =>
    assertLaunch(logs[i]!, f.copy(), projectName, session));
  const preview = await fallbackTasks.preview(fallback.taskId);
  await rm(f.projectFile());
  await assert.rejects(fallbackTasks.startTests(fallback.taskId, preview.sha256, command), { code: 'AGY_PROJECT_MISSING' });
  await f.register(f.metadata('replacement-id'));
  await assert.rejects(fallbackTasks.resume(options, fallback.taskId), { code: 'AGY_PROJECT_REPLACED' });
  assert.equal((await f.spawns()).length, 6);
});

test('absent-conversation fallback checks the registry again before the second launch', async t => {
  const f = await fixture(t);
  await f.register();
  const { tasks } = f.manager(undefined, ['missing-conversation']);
  const first = await f.complete(tasks, (await f.run(tasks)).taskId);
  const append = tasks.events.append.bind(tasks.events);
  t.mock.method(tasks.events, 'append', (...args: Parameters<typeof append>) => {
    if (args[1] === 'session.fallback') writeFileSync(f.projectFile(), JSON.stringify({ ...f.metadata(), settings: { custom: true } }));
    return append(...args);
  });
  const resumed = await tasks.resume({ workingDirectory: f.root, prompt: 'continue: fixture' }, first.taskId);
  assert.equal((await f.end(tasks, resumed.taskId)).error?.code, 'AGY_PROJECT_SETTINGS_UNSUPPORTED');
  const launches = await f.spawns();
  assert.equal(launches.length, 2);
  assertLaunch(launches[1]!, f.copy(), projectName, first.sessionId);
});

test('an old conversation with no project binding cannot migrate into a managed project', async t => {
  const f = await fixture(t);
  const legacy = f.manager({}, ['version=1.2.11', 'no-project-flag']).tasks;
  const first = await f.complete(legacy, (await f.run(legacy)).taskId);
  assert.equal(first.agyProject, undefined);
  assert.ok((await f.spawns())[0]?.args.includes('--new-project'));
  await f.register();
  const managed = f.manager().tasks;
  await f.complete(managed, (await f.run(managed)).taskId);
  await assert.rejects(managed.resume({ workingDirectory: f.root, prompt: 'continue: fixture' }, first.taskId), { code: 'AGY_PROJECT_UNVERIFIED' });
  assert.equal((await f.spawns()).length, 2);
});

test('local test retries propagate the binding and re-verify it before repair', async t => {
  const f = await fixture(t);
  await f.register();
  const { tasks } = f.manager(undefined, [], { BRIDGE_TEST_EXECUTOR: 'linux-bwrap' });
  const first = await f.complete(tasks, (await f.run(tasks)).taskId);
  const preview = await tasks.preview(first.taskId);
  // Replace only the local sandbox command; the repair still runs through the real bridge spawn path.
  let attempts = 0;
  const local = t.mock.method(tasks as unknown as {
    executeLocalCommand(): Promise<{ exitCode: number; output: string; truncated: boolean; processesReaped: boolean }>;
  }, 'executeLocalCommand', async () => ({
    exitCode: ++attempts === 1 ? 7 : 0, output: '', truncated: false, processesReaped: true,
  }));
  const repaired = await f.complete(tasks, (await tasks.startTests(first.taskId, preview.sha256, command, 1)).taskId);
  assert.deepEqual(repaired.agyProject, first.agyProject);
  assert.equal(repaired.tests?.length, 2);
  const logs = await f.spawns();
  assert.equal(logs.length, 2);
  assertLaunch(logs[1]!, f.copy(), projectName, first.sessionId);
  const repairedPreview = await tasks.preview(repaired.taskId);
  local.mock.mockImplementation(async () => {
    await rm(f.projectFile()); // Valid at admission, deleted by the time repair would start.
    return { exitCode: 7, output: '', truncated: false, processesReaped: true };
  });
  const blocked = await f.end(tasks, (await tasks.startTests(repaired.taskId, repairedPreview.sha256, command, 1)).taskId);
  assert.equal(blocked.error?.code, 'AGY_PROJECT_MISSING');
  assert.deepEqual(blocked.agyProject, first.agyProject);
  assert.equal((await f.spawns()).length, 2);
});

test('registry rejects unsafe metadata, invalid identities and linked configuration ancestors', async t => {
  const f = await fixture(t);
  const verify = () => inspectAgyProjectsRegistry(f.registry);
  const file = f.projectFile();
  for (const value of ['', '{bad json', '[]', '{"id":"x","name":"A"}', ' '.repeat(1024 * 1024 + 1)]) {
    await writeFile(file, value);
    assert.throws(verify, { code: 'AGY_PROJECT_UNVERIFIED' });
  }
  await writeFile(file, '{"id":"registered-id","name":""}');
  const [ineligible] = verify();
  assert.equal(ineligible?.id, 'registered-id');
  assert.equal(ineligible?.name, undefined);
  await rm(file);
  await mkdir(file);
  assert.throws(verify, { code: 'AGY_PROJECT_UNVERIFIED' });
  await rm(file, { recursive: true });
  await f.register();
  await link(file, path.join(f.dir, 'hardlink.json'));
  assert.throws(verify, { code: 'AGY_PROJECT_UNVERIFIED' });
  await rm(path.join(f.dir, 'hardlink.json'));
  if (process.platform !== 'win32') {
    await symlink(file, f.projectFile('linked'));
    assert.throws(verify, { code: 'AGY_PROJECT_UNVERIFIED' });
    await rm(f.projectFile('linked'));
    await f.register(f.metadata('REGISTERED-ID', 'Another Project', f.root));
    assert.throws(verify, { code: 'AGY_PROJECT_UNVERIFIED' });
    await rm(f.projectFile('REGISTERED-ID'));
  }
  const config = path.dirname(f.registry);
  const moved = path.join(f.dir, 'moved-config');
  await rename(config, moved);
  await symlink(moved, config, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(verify, { code: 'AGY_PROJECT_UNVERIFIED' });
  await rm(config, { recursive: true });
  await rename(moved, config);
  const gemini = path.dirname(config);
  const movedGemini = path.join(f.dir, 'moved-gemini');
  await rename(gemini, movedGemini);
  await symlink(movedGemini, gemini, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(verify, { code: 'AGY_PROJECT_UNVERIFIED' });
});

test('automatic admission reports safe registry rules and basenames without launching', async t => {
  const f = await fixture(t);
  const { tasks } = f.manager({}, ['write-project-registry=valid']);
  const privateValue = 'fixture-private-payload';
  for (const [basename, contents, diagnostic] of [
    ['broken.json', `{"id":"broken","name":"${privateValue}"`, 'invalid-json (broken.json)'],
    [`${appProject.id}.json`, JSON.stringify(appProject).replace('"artifactReviewMode":"always"',
      `"artifactReviewMode":"always","artifactReviewMode":"${privateValue}"`), `duplicate-json-key (${appProject.id}.json)`],
    ['mismatch.json', JSON.stringify(appProject), 'filename-id-mismatch (mismatch.json)'],
    ['bad-id.json', JSON.stringify({ ...appProject, id: '/' + privateValue }), 'invalid-project-id (bad-id.json)'],
    [`${appProject.id}.json`, JSON.stringify({ ...appProject, projectResources: { unknown: privateValue } }),
      `unrecognized-project-resources (${appProject.id}.json)`],
    ['strange.pending', privateValue, 'unexpected-registry-entry (strange.pending)'],
    ['unsafe@basename.json', `{"name":"${privateValue}"`, 'invalid-json'],
  ] as const) {
    const file = path.join(f.registry, basename);
    await writeFile(file, contents);
    await assert.rejects(f.run(tasks), (error: BridgeError) => {
      assert.equal(error.code, 'AGY_PROJECT_REQUIRED');
      assert.ok(error.message.startsWith(`Antigravity project registry refused: ${diagnostic}.`), error.message);
      assert.match(error.message, /\/projects.*BRIDGE_AGY_PROJECTS/);
      assert.ok(!error.message.includes(f.registry));
      assert.ok(!error.message.includes(privateValue));
      return true;
    });
    await rm(file);
  }
  assert.deepEqual(await f.spawns(), []);
});

test('registry refuses case-insensitive duplicate IDs even for ineligible names', async t => {
  const f = await fixture(t);
  const first = 'record-id.json';
  const second = 'RECORD-ID.json';
  const backingFile = f.projectFile('second-record');
  const projectedFile = path.join(f.registry, second);
  await writeFile(path.join(f.registry, first), JSON.stringify({ ...appProject, id: 'record-id' }));
  await writeFile(backingFile, JSON.stringify({ ...appProject, id: 'RECORD-ID' }));

  // Present distinct directory entries even on volumes that cannot store both spellings.
  const { readdirSync, lstatSync, openSync } = fs;
  t.mock.method(fs, 'readdirSync', ((directory: string) =>
    directory === f.registry ? [first, second] : readdirSync(directory)) as typeof readdirSync);
  t.mock.method(fs, 'lstatSync', ((file: string) =>
    lstatSync(file === projectedFile ? backingFile : file)) as typeof lstatSync);
  t.mock.method(fs, 'openSync', (...args: Parameters<typeof openSync>) => {
    const [file, ...options] = args;
    return openSync(file === projectedFile ? backingFile : file, ...options);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => inspectAgyProjectsRegistry(f.registry, true), {
      code: 'AGY_PROJECT_UNVERIFIED',
      message: `Antigravity project registry refused: duplicate-project-id (${second}).`,
    });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('registry reports an unreadable file without exposing filesystem diagnostics', async t => {
  const f = await fixture(t);
  const file = f.projectFile();
  await f.register();
  const { openSync } = fs;
  const open = t.mock.method(fs, 'openSync', (...args: Parameters<typeof openSync>) => {
    if (args[0] === file) throw Object.assign(new Error(`Fixture access denied: ${file}`), { code: 'EACCES' });
    return openSync(...args);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => inspectAgyProjectsRegistry(f.registry), {
      code: 'AGY_PROJECT_UNVERIFIED',
      message: 'Antigravity project registry refused: unreadable-file (registered-id.json).',
    });
  } finally {
    open.mock.restore();
    syncBuiltinESMExports();
  }
});

test('automatic conflict diagnostics distinguish the predicted name, ID and both copy folders', async t => {
  const f = await fixture(t);
  const { tasks } = f.manager({}, ['write-project-registry=valid']);
  const target = path.basename(f.copy()).toUpperCase();
  const legacy = path.join(path.dirname(f.copy()), 'copy');
  for (const [record, diagnostic] of [
    [f.metadata('name-owner', target, f.root), 'project-name-conflict (name-owner.json)'],
    [f.metadata(target, appProject.name, f.root), `project-id-conflict (${target}.json)`],
    [f.metadata('copy-owner', appProject.name), 'fixed-copy-conflict (copy-owner.json)'],
    [f.metadata('legacy-owner', appProject.name, legacy), 'legacy-copy-conflict (legacy-owner.json)'],
    [f.metadata('unsafe@owner', appProject.name), 'fixed-copy-conflict'],
  ] as const) {
    await f.register(record);
    await assert.rejects(f.run(tasks), (error: BridgeError) => {
      assert.equal(error.code, 'AGY_PROJECT_REQUIRED');
      assert.ok(error.message.includes(`Antigravity project registry refused: ${diagnostic}.`));
      assert.ok(error.message.includes('/projects') && error.message.includes(f.copy()) && error.message.includes(f.root));
      assert.ok(!error.message.includes(f.registry) && !error.message.includes(appProject.name));
      assert.ok(!error.message.includes('unsafe@owner'));
      return true;
    });
    await rm(f.projectFile(record.id));
  }
  assert.deepEqual(await f.spawns(), []);
});

test('selected project diagnostics identify the competing or changed registry file', async t => {
  const f = await fixture(t);
  const { tasks } = f.manager();
  await f.register();
  await f.register(f.metadata('alternate-name', projectName.toUpperCase(), f.root));
  await assert.rejects(f.run(tasks), { code: 'AGY_PROJECT_AMBIGUOUS', message: /project-name-conflict \(alternate-name\.json\)/ });
  await rm(f.projectFile('alternate-name'));
  assert.deepEqual(await f.spawns(), []);
  await f.complete(tasks, (await f.run(tasks)).taskId);
  await f.register(f.metadata(projectName.toUpperCase(), appProject.name, f.root));
  await assert.rejects(f.run(tasks), { code: 'AGY_PROJECT_AMBIGUOUS', message: /project-id-conflict \(REPOSITORY PROJECT\.json\)/ });
  await rm(f.projectFile(projectName.toUpperCase()));
  await f.register(f.metadata('copy-owner', appProject.name));
  await assert.rejects(f.run(tasks), { code: 'AGY_PROJECT_AMBIGUOUS', message: /fixed-copy-conflict \(copy-owner\.json\)/ });
  await rm(f.projectFile('copy-owner'));
  await f.register(f.metadata('registered-id', appProject.name));
  await assert.rejects(f.run(tasks), { code: 'AGY_PROJECT_REPLACED', message: /pinned-project-name-changed \(registered-id\.json\)/ });
  await f.register(f.metadata('registered-id', projectName, f.root));
  await assert.rejects(f.run(tasks), { code: 'AGY_PROJECT_REPLACED', message: /pinned-project-folder-uri-changed \(registered-id\.json\)/ });
  await f.register(f.metadata('registered-id', projectName, path.join(path.dirname(f.copy()), 'copy')));
  await assert.rejects(f.run(tasks), { code: 'AGY_PROJECT_REPLACED', message: /legacy-project-folder \(registered-id\.json\)/ });
  await rm(f.projectFile());
  await f.register(f.metadata('replacement-id'));
  await assert.rejects(f.run(tasks), { code: 'AGY_PROJECT_REPLACED', message: /pinned-project-id-changed \(replacement-id\.json\)/ });
  const launches = await f.spawns();
  assert.equal(launches.length, 1);
  assertLaunch(launches[0]!, f.copy());
});

test('creation verification identifies a competing record and distinguishes missing registration', async t => {
  const f = await fixture(t);
  const { cli } = f.manager({});
  await cli.discover();
  const workspace = canonicalWorkspacePaths(f.state, f.root);
  const store = new AgyProjectStore(f.state, f.root);
  const check = { cli, store, workspace, registryDirectory: f.registry, sourceDirectory: f.root, continuation: false };
  await mkdir(f.copy(), { recursive: true });
  await f.register(f.metadata('reused-id', 'Unrelated', f.root));
  const plan = planAgyProjectLaunch(check);
  assert.ok(plan?.mode === 'create');
  assert.equal(verifyAgyProjectCreation(check, plan, true), undefined);
  assert.throws(() => verifyAgyProjectCreation(check, plan, false), {
    code: 'AGY_PROJECT_REQUIRED', message: /missing-new-project-record\./,
  });
  const unexpected = f.metadata('unrelated-new-record', appProject.name, f.root);
  await f.register(unexpected);
  assert.throws(() => verifyAgyProjectCreation(check, plan, true), {
    code: 'AGY_PROJECT_REQUIRED', message: /unexpected-new-project-record \(unrelated-new-record\.json\)/,
  });
  await rm(f.projectFile(unexpected.id));
  await f.register(f.metadata('reused-id', path.basename(f.copy())));
  assert.throws(() => verifyAgyProjectCreation(check, plan, false), {
    code: 'AGY_PROJECT_REQUIRED', message: /new-project-reused-id \(reused-id\.json\)/,
  });
  await rm(f.projectFile('reused-id'));
  const name = path.basename(f.copy());
  await f.register(f.metadata('registered-id', name));
  for (const [record, diagnostic] of [
    [f.metadata('another-name', name.toUpperCase(), f.root), 'project-name-conflict (another-name.json)'],
    [f.metadata(name.toUpperCase(), appProject.name, f.root), `project-id-conflict (${name.toUpperCase()}.json)`],
    [f.metadata('another-owner', appProject.name), 'fixed-copy-conflict (another-owner.json)'],
  ] as const) {
    await f.register(record);
    assert.throws(() => verifyAgyProjectCreation(check, plan, false), (error: BridgeError) =>
      error.code === 'AGY_PROJECT_REQUIRED' && error.message.includes(`${diagnostic}.`));
    await rm(f.projectFile(record.id));
  }
  assert.equal(store.read(), undefined);
  assert.deepEqual(await f.spawns(), []);
});

test('creation verification reports the failed validation rule for the newly registered file', async t => {
  const f = await fixture(t);
  const { cli } = f.manager({});
  await cli.discover();
  const workspace = canonicalWorkspacePaths(f.state, f.root);
  const store = new AgyProjectStore(f.state, f.root);
  const check = { cli, store, workspace, registryDirectory: f.registry, sourceDirectory: f.root, continuation: false };
  await mkdir(f.copy(), { recursive: true });
  const plan = planAgyProjectLaunch(check);
  assert.ok(plan?.mode === 'create');
  const name = path.basename(f.copy());
  const record = f.metadata('newly-registered', name);
  const folderUri = record.projectResources.resources[0]!.folderUri;
  const alias = path.join(f.dir, 'copy-alias');
  await symlink(f.copy(), alias, process.platform === 'win32' ? 'junction' : 'dir');
  const privateValue = 'fixture-private-setting';
  for (const [invalid, rule] of [
    [{ ...record, name: `${appProject.name}\u0001` }, 'new-project-name-mismatch'],
    [{ ...record, settings: { custom: privateValue } }, 'unsupported-project-settings'],
    [{ ...record, sidecar: { sidecarId: privateValue } }, 'unexpected-project-field'],
    [{ ...record, projectResources: {} }, 'expected-single-project-resource'],
    [{ ...record, projectResources: gitProjectResources(folderUri) }, 'expected-direct-folder-resource'],
    [{ ...record, projectResources: { resources: [{ folderUri: `${folderUri}#${privateValue}` }] } }, 'invalid-project-folder-uri'],
    [f.metadata(record.id, name, f.root), 'project-folder-in-source'],
    [f.metadata(record.id, name, f.dir), 'project-folder-mismatch'],
    [f.metadata(record.id, name, alias), 'noncanonical-project-folder'],
  ] as const) {
    await writeFile(f.projectFile(record.id), JSON.stringify(invalid));
    assert.throws(() => verifyAgyProjectCreation(check, plan, false), (error: BridgeError) => {
      assert.equal(error.code, 'AGY_PROJECT_REQUIRED');
      assert.ok(error.message.includes(`${rule} (newly-registered.json).`));
      assert.match(error.message, /\/projects.*BRIDGE_AGY_PROJECTS/);
      assert.ok(!error.message.includes(privateValue) && !error.message.includes(folderUri));
      assert.ok(!error.message.includes(f.registry) && !error.message.includes(appProject.name));
      assert.doesNotMatch(error.message, /\p{Cc}/u);
      return true;
    });
  }
  assert.equal(store.read(), undefined);
  assert.deepEqual(await f.spawns(), []);
});

test('registry limits identify an oversized file and an actual over-limit entry', async t => {
  const f = await fixture(t);
  const notDirectory = path.join(f.dir, 'not-a-registry');
  await writeFile(notDirectory, '{}');
  assert.throws(() => inspectAgyProjectsRegistry(notDirectory), {
    code: 'AGY_PROJECT_UNVERIFIED', message: 'Antigravity project registry refused: unsafe-registry-directory.',
  });
  await writeFile(f.projectFile('large'), ' '.repeat(1024 * 1024 + 1));
  assert.throws(() => inspectAgyProjectsRegistry(f.registry), {
    code: 'AGY_PROJECT_UNVERIFIED', message: 'Antigravity project registry refused: file-size-limit (large.json).',
  });
  await rm(f.projectFile('large'));
  for (let i = 0; i <= 1000; i++) {
    const id = `fixture-${i}`;
    writeFileSync(f.projectFile(id), JSON.stringify({ id, name: appProject.name, projectResources: {} }));
  }
  const overLimit = fs.readdirSync(f.registry)[1000];
  assert.ok(overLimit);
  assert.throws(() => inspectAgyProjectsRegistry(f.registry, true), {
    code: 'AGY_PROJECT_UNVERIFIED', message: `Antigravity project registry refused: registry-file-limit (${overLimit}).`,
  });
});

test('a legacy version banner can include a program name and version label', async t => {
  const f = await fixture(t);
  const { tasks } = f.manager({}, ['version=agy-scenario version v1.0.0', 'no-project-flag']);
  await f.complete(tasks, (await f.run(tasks)).taskId);
  const [launch] = await f.spawns();
  assert.ok(launch);
  assert.ok(launch.args.includes('--new-project'));
  assert.equal(launch.args.includes('--project'), false);
});

test('managed requires both a supported version and an exact --project help option', async t => {
  const f = await fixture(t);
  for (const flags of [['no-project-flag'], ['version=1.4.9', 'with-project-flag'], ['version=unrecognized', 'no-project-flag'], ['version=1', 'no-project-flag']]) {
    await assert.rejects(f.run(f.manager({}, flags).tasks), { code: 'AGY_CAPABILITY_UNAVAILABLE' });
  }
  await assert.rejects(f.run(f.manager(undefined, ['version=1.2.11', 'no-project-flag']).tasks), { code: 'AGY_CAPABILITY_UNAVAILABLE' });
  assert.deepEqual(await f.spawns(), []);
});

test('BRIDGE_AGY_PROJECTS reports rejected configuration to health and managed launch fails closed', async t => {
  const f = await fixture(t);
  const alias = path.join(f.dir, 'alias');
  await symlink(f.root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const valid = loadConfig({ BRIDGE_AGY_PROJECTS: JSON.stringify({ [alias]: projectName }) });
  assert.equal(valid.agyProjects[copyIdentity(f.root)], projectName);
  assert.deepEqual(valid.configurationIssues, []);
  const issues = (value: string) => {
    const result = loadConfig({ BRIDGE_AGY_PROJECTS: value });
    assert.equal(result.agyProjectsInvalid, true);
    return result.configurationIssues.map(issue => issue.reason);
  };
  assert.deepEqual(issues('{'), ['invalid-json']);
  assert.deepEqual(issues('[]'), ['not-an-object']);
  assert.deepEqual(issues(JSON.stringify(Object.fromEntries(Array.from({ length: 257 }, (_, i) => [`repo-${i}`, 'Name'])))), ['too-many-entries']);
  assert.deepEqual(issues(' '.repeat(65537)), ['too-large']);
  for (const name of [1, '', ' Space', 'Space ', 'Line\n', '\u0085', 'x'.repeat(257), 'a/b', 'a\\b', '.', '..', '--new-project', 'default-cli-project']) {
    assert.deepEqual(issues(JSON.stringify({ [f.root]: name })), ['invalid-name']);
  }
  assert.deepEqual(issues('{"relative":"Name"}'), ['not-absolute']);
  assert.deepEqual(issues(JSON.stringify({ [path.join(f.root, 'missing')]: 'Name' })), ['not-found']);
  assert.deepEqual(issues(JSON.stringify({ [path.join(f.root, 'source.txt')]: 'Name' })), ['not-a-directory']);
  assert.deepEqual(issues(JSON.stringify({ [f.root + '\0']: 'Name' })), ['unresolvable']);
  assert.deepEqual(issues(JSON.stringify({ [f.root]: 'Name', [alias]: 'Other' })), ['duplicate']);
  const key = JSON.stringify(f.root);
  assert.deepEqual(issues(`{${key}:"Name",${key}:"Other"}`), ['duplicate']);
  const { tasks, cli } = f.manager(undefined, [], { BRIDGE_AGY_PROJECTS: '{"relative":"Name"}' });
  const server = createMcpServer(cli, tasks);
  const client = new Client({ name: 'project-fixture', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const health = await client.callTool({ name: 'black_gravity_health', arguments: {} });
    assert.deepEqual((health.structuredContent as { configurationIssues: unknown[] }).configurationIssues,
      [{ variable: 'BRIDGE_AGY_PROJECTS', index: 0, reason: 'not-absolute' }]);
    await assert.rejects(f.run(tasks), { code: 'INVALID_CONFIGURATION', message: /configurationIssues in black_gravity_health/ });
    assert.deepEqual(await f.spawns(), []);
  } finally {
    await client.close();
    await server.close();
  }
});
