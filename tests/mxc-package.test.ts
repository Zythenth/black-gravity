import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mxc } from '../src/mxc-pin.js';
import { reportBudget } from './test-budget.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const pluginExe = path.join(root, 'plugin', 'mxc', 'wxc-exec.exe');
const windows = process.platform === 'win32' && process.arch === 'x64';
const ci = process.env.CI !== undefined;
const windowsCi = windows && ci;

test('the MXC extraction command rejects a same-size corrupt archive before decompression', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'black-gravity-mxc-tar-test-'));
  try {
    const corrupt = path.join(directory, 'corrupt.tgz');
    await writeFile(corrupt, Buffer.alloc(40567504));
    const result = spawnSync(process.execPath, [path.join(root, 'scripts', 'extract-mxc.mjs'), '--check', '--tarball', corrupt],
      { cwd: directory, encoding: 'utf8', timeout: 15000 });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /MXC tarball size or SHA-512 does not match the official pin/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('official npm release metadata matches the embedded MXC pin', {
  skip: !ci && 'Official npm network check runs only with CI defined', timeout: 155000,
}, async () => {
  const response = await fetch('https://registry.npmjs.org/@microsoft/mxc-sdk/1.1.0', { redirect: 'error', signal: AbortSignal.timeout(20000) });
  assert.equal(response.status, 200);
  const metadata = await response.json() as { name: string; version: string; dist: { tarball: string; integrity: string } };
  assert.equal(metadata.name, '@microsoft/mxc-sdk');
  assert.equal(metadata.version, mxc.version);
  assert.equal(metadata.dist.tarball, mxc.url);
  assert.equal(metadata.dist.integrity, mxc.integrity);
  if (process.platform === 'linux') {
    execFileSync(process.execPath, [path.join(root, 'scripts', 'extract-mxc.mjs'), '--check'], { cwd: root, timeout: 130000 });
  }
});

test('the versioned Windows executable has valid Microsoft Authenticode', { skip: !windowsCi && 'Requires Windows x64 CI' }, async () => {
  const { windowsPowerShellModulePath } = await import('../src/windows-processcontainer.js');
  const { windowsInstallationRoot } = await import('../src/windows-test-availability.js');
  const systemRoot = await windowsInstallationRoot();
  assert.ok(systemRoot);
  const executable = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = "$ErrorActionPreference='Stop'; $s=Get-AuthenticodeSignature -LiteralPath $env:BG_MXC_SIGNATURE_CHECK; " +
    `[PSCustomObject]@{status=$s.Status.ToString(); subject=$s.SignerCertificate.Subject} | ConvertTo-Json -Compress`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PSMODULEPATH'));
  env.PSModulePath = windowsPowerShellModulePath(systemRoot);
  env.BG_MXC_SIGNATURE_CHECK = pluginExe;
  const result = JSON.parse(execFileSync(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { encoding: 'utf8', env, windowsHide: true, timeout: 20000 }));
  assert.equal(result.status, 'Valid');
  assert.match(result.subject, /(?:^|,\s*)CN=Microsoft Corporation(?:,|$)/);
});

function npmPack(directory: string): string {
  const npmCli = process.env.npm_execpath ||
    path.join(path.dirname(process.execPath), ...(process.platform === 'win32' ? [] : ['..', 'lib']), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const args = ['pack', '--ignore-scripts', '--pack-destination', directory];
  const options = { cwd: root, timeout: 60000 };
  if (existsSync(npmCli)) execFileSync(process.execPath, [npmCli, ...args], options);
  else execFileSync('npm', args, options);
  const archives = readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.tgz'));
  assert.equal(archives.length, 1, 'npm pack must produce exactly one tarball');
  return path.join(directory, archives[0]!.name);
}

function observeServer(log: string): string {
  const mock = fileURLToPath(new URL('../../tests/mock-agy.mjs', import.meta.url));
  const source = `
    import cp from 'node:child_process';
    import { appendFileSync } from 'node:fs';
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import path from 'node:path';
    const spawn = cp.spawn;
    const open = fs.open;
    fs.open = function (file, ...args) {
      if (typeof file === 'string' && /^wxc-exec\\.exe$/i.test(path.basename(file))) {
        appendFileSync(${JSON.stringify(log)}, JSON.stringify(['hash', file]) + '\\n');
      }
      return open.call(this, file, ...args);
    };
    cp.spawn = function (file, args, options) {
      if (file.toLowerCase() === process.execPath.toLowerCase() && options?.env?.AGY_CLI_DISABLE_AUTO_UPDATE === 'true') {
        return spawn.call(this, file, [${JSON.stringify(mock)}, ...args], options);
      }
      if (/^(wxc-exec|runner|csc|inspector)\\.exe$/i.test(path.basename(file))) {
        appendFileSync(${JSON.stringify(log)}, JSON.stringify([path.basename(file).toLowerCase(), args[0]]) + '\\n');
      }
      return spawn.apply(this, arguments);
    };
    syncBuiltinESMExports();
  `;
  return 'data:text/javascript,' + encodeURIComponent(source);
}

test('npm pack delivers MXC beside the bundled server, and Windows CI exercises normal MCP selection', {
  skip: !ci && !existsSync(pluginExe) && 'Run node scripts/extract-mxc.mjs and npm run build:plugin first',
  timeout: 480000,
}, async t => {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'black-gravity-mxc-package-test-')));
  try {
    const archive = npmPack(directory);
    execFileSync('tar', ['-xf', archive, '-C', directory], { timeout: 60000, windowsHide: true });
    const installation = path.join(directory, 'package');
    const exe = path.join(installation, 'plugin', 'mxc', 'wxc-exec.exe');
    const bytes = await readFile(exe);
    assert.equal(bytes.length, mxc.exe.bytes);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), mxc.exe.sha256);
    assert.match(await readFile(path.join(path.dirname(exe), 'LICENSE.md'), 'utf8'), /Copyright \(c\) Microsoft Corporation/);
    await t.test('installed MCP refuses unavailable MXC before queueing and runs default and explicit LPAC on Windows CI', {
      skip: !windowsCi && process.platform !== 'linux' && 'Requires Linux or Windows x64 CI without PSEC',
    }, async () => {
      const backends = windowsCi ? ['windows-processcontainer', undefined, 'windows-lpac'] as const : ['windows-processcontainer'] as const;
      for (const backend of backends) {
        const label = backend ?? 'default';
        const source = await realpath(await mkdtemp(path.join(directory, 'project-')));
        const state = path.join(directory, 'state-' + label);
        const log = path.join(directory, label + '.jsonl');
        const inherited = Object.fromEntries(Object.entries(process.env)
          .filter(([key, value]) => value !== undefined && !/^(BRIDGE_|AGY_|NODE_OPTIONS$)/i.test(key))) as Record<string, string>;
        await writeFile(log, '');
        await writeFile(path.join(source, 'source.txt'), 'original');
        execFileSync('git', ['init', '--quiet', source], { windowsHide: true });
        const client = new Client({ name: 'mxc-package-test', version: '1' });
        const transport = new StdioClientTransport({
          command: process.execPath, args: ['--import', observeServer(log), path.join(installation, 'plugin', 'server.mjs')],
          cwd: directory, stderr: 'inherit', env: { ...inherited, AGY_PATH: process.execPath, BRIDGE_STATE_DIRECTORY: state,
            BRIDGE_TOOL_PROFILE: 'full', ...(backend ? { BRIDGE_TEST_EXECUTOR: backend } : {}) },
        });
        try {
          await client.connect(transport);
          const call = async (tool: string, args: Record<string, unknown> = {}, errorCode?: string) => {
            const response = await client.callTool({ name: 'black_gravity_' + tool, arguments: args });
            if (errorCode) {
              assert.equal(response.isError, true, JSON.stringify(response.structuredContent));
              assert.equal((response.structuredContent as { error?: { code?: string } }).error?.code, errorCode, JSON.stringify(response.structuredContent));
            } else assert.equal(response.isError, undefined, JSON.stringify(response.structuredContent));
            return response.structuredContent as Record<string, unknown>;
          };
          const wait = async (taskId: string) => {
            const deadline = Date.now() + 120000;
            while (Date.now() < deadline) {
              const result = await call('result', { taskId });
              if (result.ready) return result.task as { status: string; error?: unknown; tests?: { sandbox: string; exitCode: number; output: string }[] };
              await delay(50);
            }
            throw Error('Timed out waiting for ' + taskId);
          };
          const health = (await call('health')).testExecutor as { selected: string; explicit: boolean };
          assert.equal(health.selected, backend ?? 'windows-lpac');
          assert.equal(health.explicit, backend !== undefined);
          const started = (await call('run', { workingDirectory: source, prompt: 'write:test' })).task as { taskId: string };
          const dispatched = await wait(started.taskId);
          assert.equal(dispatched.status, 'completed', JSON.stringify(dispatched.error));
          assert.equal(await readFile(log, 'utf8'), '', 'startup, health and dispatch launched an executor helper');
          const preview = await call('preview', { taskId: started.taskId, includePatch: false });
          const args = { taskId: started.taskId, expectedSha256: preview.sha256, timeoutSeconds: 90,
            command: { executable: process.execPath, args: ['-e', 'process.stdout.write("test workload ran")'] } };
          if (backend === 'windows-processcontainer') {
            const startedAt = Date.now();
            try {
              await call('test', args, windowsCi ? 'WINDOWS_PROCESSCONTAINER_PSEC_UNAVAILABLE' : 'WINDOWS_PROCESSCONTAINER_UNSUPPORTED');
            } finally {
              reportBudget(t.name, 'ProcessContainer test', Date.now() - startedAt, args.timeoutSeconds * 1000);
            }
            const launches = (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
            assert.deepEqual(launches, windowsCi ? [['hash', exe], ['wxc-exec.exe', '--probe']] : []);
            assert.equal((await wait(started.taskId)).tests?.length ?? 0, 0);
          } else {
            const tested = (await call('test', args)).task as { taskId: string };
            const completed = await wait(tested.taskId);
            assert.equal(completed.status, 'completed', JSON.stringify(completed.error));
            const receipt = completed.tests?.at(-1);
            assert.equal(receipt?.sandbox, 'windows-lpac');
            assert.equal(receipt?.exitCode, 0);
            assert.match(receipt?.output ?? '', /test workload ran/);
            assert.doesNotMatch(await readFile(log, 'utf8'), /wxc-exec\.exe/);
          }
        } finally { await client.close(); }
      }
    });
  } finally { await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
});
