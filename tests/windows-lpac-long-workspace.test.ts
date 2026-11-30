import assert from 'node:assert/strict';
import { link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.js';
import { executeWindowsTest, type WindowsExecutionOptions } from '../src/windows-executor.js';
import { canonicalWorkspacePaths, copyIdentity, readWorkspaceMetadata, writeWorkspaceMetadata } from '../src/workspace-paths.js';

test('Windows LPAC initializes and reuses a named fixed copy with long descendants', {
  skip: process.platform !== 'win32', timeout: 180_000,
}, async t => {
  const compiler = path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const compilerPresent = await lstat(compiler).then(info => info.isFile(), (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  if (!compilerPresent) {
    t.skip('Windows .NET Framework controller compiler unavailable');
    return;
  }
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lpac-fixed-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const source = path.join(root, 'synthetic-repository-' + 'r'.repeat(20));
  // With this basename the named copy is 54 characters longer than "copy".
  const workspaceOverhead = '\\workspaces\\'.length + 32 + 1 + path.basename(source).length + 1 + 16;
  const stateStem = path.join(root, 'state-');
  const state = stateStem + 's'.repeat(Math.max(1, 196 - workspaceOverhead - stateStem.length));
  await mkdir(state);
  await mkdir(source);
  const workspace = canonicalWorkspacePaths(state, source);
  const legacy = path.join(workspace.workspaceDirectory, 'copy');
  const relativeDirectory = path.join('fixture', 'sub-' + 'd'.repeat(Math.max(1, 252 - path.join(workspace.copyDirectory, 'fixture', 'sub-').length)));
  const relativeFile = path.join(relativeDirectory, 'evidence.txt');
  const directory = path.join(workspace.copyDirectory, relativeDirectory);
  const file = path.join(workspace.copyDirectory, relativeFile);
  const lengths = {
    namedRoot: workspace.copyDirectory.length, legacyRoot: legacy.length,
    namedDirectory: directory.length, legacyDirectory: path.join(legacy, relativeDirectory).length,
    namedFile: file.length, legacyFile: path.join(legacy, relativeFile).length,
  };
  t.diagnostic(JSON.stringify(lengths));
  assert.equal(lengths.namedRoot - lengths.legacyRoot, 54);
  assert.ok(lengths.namedRoot < 248 && lengths.namedDirectory >= 248 && lengths.namedFile >= 260);
  assert.ok(lengths.legacyDirectory < 248 && lengths.legacyFile < 260);
  await mkdir(directory, { recursive: true });
  await writeFile(file, 'workspace fixture\n');
  writeWorkspaceMetadata(workspace.metadataPath, {
    version: 1, sourceDirectory: source, rootKey: workspace.rootKey, updatedAt: new Date().toISOString(),
  });
  const outsideFile = path.join(source, 'outside.txt');
  await writeFile(outsideFile, 'outside fixture\n');
  const config = loadConfig({
    BRIDGE_WINDOWS_NODE_RUNTIME: process.env.BRIDGE_WINDOWS_NODE_RUNTIME,
    BRIDGE_WINDOWS_NODE_CACHE_DIRECTORY: process.env.BRIDGE_WINDOWS_NODE_CACHE_DIRECTORY,
  });
  const phases: string[] = [];
  const options: WindowsExecutionOptions = {
    stateDirectory: state, timeoutSeconds: 40, maxRuntimeBytes: 256 * 1024 * 1024, includeGit: true,
    windowsNodeRuntime: config.windowsNodeRuntime, portableNodeCacheDirectory: config.windowsNodeCacheDirectory,
    onInitPhase: phase => { phases.push(phase); },
  };
  const command = (script: string) => ({ executable: process.execPath, args: ['-e', script] });
  const input = JSON.stringify(relativeFile);
  const check = "const fs=require('node:fs');const file=" + input + ";";
  const deny = "const denied=fn=>{try{fn();return false;}catch(e){return ['EACCES','EPERM','ENOENT'].includes(e.code);}};";
  const first = await executeWindowsTest(command(check + deny +
    `if(fs.readFileSync(file,'utf8')!=='workspace fixture\\n')process.exit(10);
     if(!denied(()=>fs.readFileSync(${JSON.stringify(outsideFile)})))process.exit(11);
     fs.writeFileSync(file,'updated fixture\\n');
     console.log('long-workspace-ok');`), workspace.copyDirectory, options);
  assert.equal(first.exitCode, 0, first.output);
  assert.match(first.output, /long-workspace-ok/);
  assert.equal(first.workspaceLpacValidated, true);
  assert.equal(first.profileDeleted, true);
  assert.equal(first.aliasesDeleted, true);
  const mappedCopy = first.pathMappings.find(item => item.kind === 'copy')?.physicalRoot;
  assert.ok(mappedCopy && /^[A-Za-z]:\\/.test(mappedCopy));
  assert.equal(copyIdentity(mappedCopy), copyIdentity(workspace.copyDirectory));
  assert.deepEqual(phases, ['after-prepare', 'after-pin']);
  assert.equal(await readFile(file, 'utf8'), 'updated fixture\n');
  assert.equal(await readFile(outsideFile, 'utf8'), 'outside fixture\n');
  assert.deepEqual(await readdir(path.join(state, 'windows-lpac-leases')), []);
  const pin = readWorkspaceMetadata(workspace.metadataPath)?.windowsLpac;
  assert.ok(pin?.capabilityNonce);
  assert.match(pin.nativeDaclSha256 ?? '', /^[a-f0-9]{64}$/);

  const readOnly = await executeWindowsTest(command(check + deny +
    `if(fs.readFileSync(file,'utf8')!=='updated fixture\\n')process.exit(12);
     if(!denied(()=>fs.writeFileSync(file,'must not write')))process.exit(13);
     console.log('long-workspace-readonly-ok');`), workspace.copyDirectory, { ...options, mode: 'read-only' });
  assert.equal(readOnly.exitCode, 0, readOnly.output);
  assert.match(readOnly.output, /long-workspace-readonly-ok/);
  assert.equal(readOnly.workspaceLpacValidated, true);
  assert.equal(readOnly.profileDeleted, true);
  assert.equal(readOnly.aliasesDeleted, true);
  assert.deepEqual(phases, ['after-prepare', 'after-pin'], 'read-only reuse must not initialize a new pin');
  assert.deepEqual(readWorkspaceMetadata(workspace.metadataPath)?.windowsLpac, pin);
  assert.equal(await readFile(file, 'utf8'), 'updated fixture\n');

  // The long-path walker must still inspect each leaf's actual file identity/link count.
  await link(file, path.join(directory, 'duplicate.txt'));
  await assert.rejects(executeWindowsTest(command('process.exit(0)'), workspace.copyDirectory, options), {
    code: 'WINDOWS_EXECUTOR_FAILED', message: /multiple hard links/,
  });
  assert.equal(await readFile(file, 'utf8'), 'updated fixture\n');
  assert.deepEqual(await readdir(path.join(state, 'windows-lpac-leases')), []);
});
