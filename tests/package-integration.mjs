import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { outputSchemas } from '../dist/src/output-schemas.js';
import { verifyCraftSnapshot } from '../dist/src/craft-snapshot.js';
import { checkAgedState, checkFailedCleanup } from './aged-state.mjs';
import { checkToolContracts } from './tool-contract.mjs';

const manifest = JSON.parse(await readFile('package.json', 'utf8'));
const craft = JSON.parse(await readFile('plugin/anti-ai-craft/manifest.json', 'utf8'));
const npmCli = process.env.npm_execpath;
if (!npmCli) throw Error('Run with npm run test:package');
const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'black-gravity-package-test-')));
const cacheEnv = { BRIDGE_WINDOWS_NODE_CACHE_DIRECTORY: path.join(directory, 'windows-node-cache') };
let packagedCraftSha256;
const expectedFiles = [
  'package.json', 'bin/black-gravity.mjs', 'plugin/server.mjs',
  'plugin/.codex-plugin/plugin.json', 'plugin/.mcp.json',
  'plugin/assets/icon.png', 'plugin/assets/icon-dark.png', 'plugin/assets/logo.png', 'plugin/assets/logo-dark.png',
  'plugin/skills/black-gravity/SKILL.md', 'plugin/skills/black-gravity/agents/openai.yaml',
  'plugin/skills/black-gravity/assets/icon-small.png', 'plugin/skills/black-gravity/assets/icon-large.png',
  ...['approval-modes', 'copy-and-execution', 'groups', 'models', 'private-memory', 'provided-skills', 'review-and-integration', 'roles', 'session-control', 'specialist-tools', 'token-usage', 'waiting', 'windows-sandbox', 'workflows'].map(name => `plugin/skills/black-gravity/references/${name}.md`),
  'LICENSE', 'README.md', 'README.pt-BR.md', 'CHANGELOG.md', 'PRIVACY.md', 'SECURITY.md', 'THIRD_PARTY_NOTICES.md',
  'plugin/anti-ai-craft/manifest.json', ...craft.files.map(file => 'plugin/anti-ai-craft/' + file.path),
  'plugin/mxc/wxc-exec.exe', 'plugin/mxc/LICENSE.md',
].sort();

async function waitForExit(pid, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error?.code === 'ESRCH') return true;
    }
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

async function check(command, args, label, extraEnv = {}) {
  const client = new Client({ name: 'package-test', version: '1' });
  const transport = new StdioClientTransport({ command, args, cwd: directory, stderr: 'pipe',
    env: { ...cacheEnv, ...extraEnv, AGY_PATH: path.join(directory, 'missing-agy'), BRIDGE_STATE_DIRECTORY: path.join(directory, 'state-' + label) } });
  let diagnostics = '';
  let pid;
  transport.stderr.on('data', chunk => { diagnostics = (diagnostics + String(chunk)).slice(-4000); });
  try {
    await client.connect(transport);
    pid = transport.pid;
    assert.equal(client.getServerVersion().version, manifest.version);
    const tools = await client.listTools();
    assert.deepEqual(tools.tools.map(tool => tool.name).sort(), Object.keys(outputSchemas).sort());
    assert.ok(tools.tools.every(tool => !tool.name.includes('panel')));
    assert.equal(client.getServerCapabilities()?.resources, undefined);
    assert.ok(tools.tools.every(tool => tool.outputSchema?.type === 'object'));
    const health = await client.callTool({ name: 'black_gravity_health', arguments: {} });
    assert.equal(health.isError, undefined, JSON.stringify(health.structuredContent));
    assert.equal(health.structuredContent.installed, false);
    assert.equal(typeof health.structuredContent.error, 'string');
    const craftHealth = health.structuredContent.antiAiCraft;
    assert.equal(craftHealth?.enabled, true);
    assert.equal(craftHealth?.source, 'bundled');
    assert.equal(craftHealth?.ready, true);
    assert.equal(craftHealth?.revision, craft.revision);
    assert.equal(craftHealth?.manifestSha256, packagedCraftSha256);
    assert.equal(craftHealth?.expectedManifestSha256, packagedCraftSha256);
    const argv = health.structuredContent.waitCommand.argv;
    assert.deepEqual(argv.slice(2), ['wait', '--state-directory', path.join(directory, 'state-' + label)]);
    if (label === 'tarball') assert.equal(argv[1], path.join(directory, 'package/bin/black-gravity.mjs'));
    const waitResult = spawnSync(argv[0], [...argv.slice(1), randomUUID()], {
      cwd: directory,
      encoding: 'utf8',
      env: { ...cacheEnv, ...extraEnv, AGY_PATH: path.join(directory, 'missing-agy') },
    });
    assert.equal(waitResult.status, 7, waitResult.stderr);
    assert.equal(JSON.parse(waitResult.stdout.trim()).outcome, 'unknown-task');
    const auto = await client.callTool({ name: 'black_gravity_set_model', arguments: { model: null } });
    assert.equal(auto.isError, undefined, JSON.stringify(auto.structuredContent));
    assert.equal(auto.structuredContent.model, null);
    console.log(`${label}: MCP startup, version, ${tools.tools.length} contracts, health, waitCommand and Auto passed`);
  } catch (error) {
    throw new Error(`${label}: ${String(error)}; stderr: ${diagnostics}`, { cause: error });
  } finally {
    await client.close();
    if (pid) await waitForExit(pid);
  }
}

function checkRuntimeStatus(command, args, label) {
  const output = execFileSync(command, [...args, '--windows-runtime-status'], {
    cwd: directory,
    env: { ...cacheEnv, AGY_PATH: path.join(directory, 'missing-agy'), BRIDGE_STATE_DIRECTORY: path.join(directory, 'status-' + label) },
    encoding: 'utf8',
  });
  const status = JSON.parse(output);
  assert.ok(status && typeof status === 'object');
  assert.ok(status.requestedMode === 'system' || status.requestedMode === 'portable');
  assert.equal(typeof status.supported, 'boolean');
  assert.equal(typeof status.ready, 'boolean');
  assert.equal(typeof status.buildId, 'string');
  assert.equal(typeof status.nodeVersion, 'string');
  assert.equal(typeof status.libuvVersion, 'string');
  assert.ok(status.sha256 === null || typeof status.sha256 === 'string');
  if (status.error !== undefined) {
    assert.equal(typeof status.error.code, 'string');
    assert.equal(typeof status.error.message, 'string');
  }
  if (process.platform !== 'win32') assert.equal(status.supported, false);
  console.log(`${label}: read-only runtime status passed`);
}

function checkPermissionsCommand(bin) {
  const output = execFileSync(process.execPath, [bin, 'permissions', '--host', 'claude-code', '--preset', 'delegation'], { cwd: directory, encoding: 'utf8' });
  const permissions = JSON.parse(output).permissions;
  assert.equal(permissions.allow.length, 46);
  assert.equal(permissions.ask.length, 7);
  assert.equal(permissions.deny.length, 0);
  assert.ok(permissions.ask.includes('mcp__black-gravity__black_gravity_integrate'));
}

try {
  const packed = JSON.parse(execFileSync(process.execPath, [npmCli, 'pack', '--ignore-scripts', '--json', '--pack-destination', directory], { encoding: 'utf8' }))[0];
  assert.equal(packed.name, 'black-gravity');
  assert.deepEqual(packed.files.map(file => file.path).sort(), expectedFiles);
  assert.equal(packed.version, manifest.version);
  assert.equal(packed.bundled.length, 0);
  const archive = path.join(directory, packed.filename);
  assert.equal(path.dirname(archive), directory);
  const archivedFiles = execFileSync('tar', ['-tf', archive], { encoding: 'utf8' }).trim().split(/\r?\n/).sort();
  assert.deepEqual(archivedFiles, expectedFiles.map(file => 'package/' + file).sort());
  execFileSync('tar', ['-xf', archive, '-C', directory]);
  const packagedManifest = JSON.parse(await readFile(path.join(directory, 'package/package.json'), 'utf8'));
  assert.equal(packagedManifest.name, 'black-gravity');
  assert.equal(packagedManifest.private, undefined);
  assert.deepEqual(packagedManifest.dependencies ?? {}, {});
  assert.deepEqual(packagedManifest.bin, { 'black-gravity': 'bin/black-gravity.mjs' });
  assert.equal(JSON.parse(await readFile(path.join(directory, 'package/plugin/.codex-plugin/plugin.json'), 'utf8')).version, manifest.version);
  assert.equal((await verifyCraftSnapshot(path.join(directory, 'package/plugin/anti-ai-craft'))).manifest.revision, craft.revision);
  packagedCraftSha256 = createHash('sha256').update(await readFile(path.join(directory, 'package/plugin/anti-ai-craft/manifest.json'))).digest('hex');
  const packagedSkill = await readFile(path.join(directory, 'package/plugin/skills/black-gravity/SKILL.md'));
  assert.ok(packagedSkill.length <= 12000, `Skill core has ${packagedSkill.length} bytes; the limit is 12000`);
  const linkedReferences = [...packagedSkill.toString('utf8').matchAll(/\]\((references\/[^)]+\.md)\)/g)].map(match => `plugin/skills/black-gravity/${match[1]}`).sort();
  assert.deepEqual(linkedReferences, expectedFiles.filter(file => file.startsWith('plugin/skills/black-gravity/references/')));
  const bin = path.join(directory, 'package/bin/black-gravity.mjs');
  assert.ok((await readFile(bin, 'utf8')).startsWith('#!/usr/bin/env node\n'));
  checkRuntimeStatus(process.execPath, [bin], 'tarball');
  checkPermissionsCommand(bin);
  await check(process.execPath, [bin], 'tarball');
  await check(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['--offline', '--yes', '--ignore-scripts', '--cache', path.join(directory, 'cache'), '--package', archive, 'black-gravity'], 'npx');
  const spacedCopy = path.join(directory, 'clean install, a b');
  const emptyHome = path.join(directory, 'empty-home');
  const emptyAppData = path.join(directory, 'empty-appdata');
  await cp(path.join(directory, 'package'), spacedCopy, { recursive: true });
  await mkdir(emptyHome, { recursive: true });
  await mkdir(path.join(emptyAppData, 'Roaming'), { recursive: true });
  await mkdir(path.join(emptyAppData, 'Local'), { recursive: true });
  await check(process.execPath, [path.join(spacedCopy, 'bin/black-gravity.mjs')], 'spaced', {
    HOME: emptyHome,
    USERPROFILE: emptyHome,
    APPDATA: path.join(emptyAppData, 'Roaming'),
    LOCALAPPDATA: path.join(emptyAppData, 'Local'),
  });
  // Windows creates its empty per-user shell folders under an overridden USERPROFILE on demand; files are never allowed.
  const homeEntries = await readdir(emptyHome, { recursive: true, withFileTypes: true });
  const homeFiles = homeEntries.filter(entry => !entry.isDirectory()).map(entry => path.relative(emptyHome, path.join(entry.parentPath, entry.name)));
  assert.deepEqual(homeFiles, [], 'the clean install wrote files into the personal folder');
  if (process.platform !== 'win32') assert.deepEqual(homeEntries.map(entry => entry.name), [], 'the clean install wrote into the personal folder');
  await checkAgedState(bin, directory);
  await checkFailedCleanup(bin, directory);
  await checkToolContracts(bin, directory);
  console.log(`Package ${manifest.version}: exact ${expectedFiles.length}-file allowlist passed; no runtime dependency installation`);
} finally {
  if (path.relative(await realpath(os.tmpdir()), path.dirname(directory)) !== '' || !path.basename(directory).startsWith('black-gravity-package-test-')) throw Error('Unsafe package-test cleanup path');
  // Windows can keep the directory busy while an MCP server process tree winds down, hence the exit wait and retries.
  try {
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  } catch (error) {
    console.error(`package-test cleanup failed: could not remove ${directory} (${error?.code ?? error}); a process started by the test may still hold it`);
    process.exitCode = 1;
  }
}
