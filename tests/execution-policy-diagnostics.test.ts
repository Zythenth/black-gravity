import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { link, lstat, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';

import { resolveAgentPolicy } from '../src/agent-policy.js';
import { AgyExecutionAdapter, classifyCliTextError } from '../src/agy-execution-adapter.js';
import type { CliProcess } from '../src/cli-adapter.js';
import { DEFAULT_PROJECT_LIMITS, loadConfig } from '../src/config.js';
import { readExecutionPolicyReceipt } from '../src/execution-policy.js';
import { createProjectCopy, discardProjectCopy, git, type ProjectCopy } from '../src/isolation.js';
import { ControlledCliAdapter } from './controlled-cli-adapter.js';

function runHook(agentsDir: string, input: unknown, preload?: string): Promise<{ decision: string; reason?: string }> {
  return new Promise((resolve, reject) => {
    const args = preload ? ['--import', 'data:text/javascript,' + encodeURIComponent(preload)] : [];
    const child = spawn(process.execPath, [...args, 'bridge-execution-hook.mjs'], {
      cwd: agentsDir, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', exitCode => {
      try {
        assert.equal(exitCode, 0, stderr);
        resolve(JSON.parse(stdout));
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(JSON.stringify(input));
  });
}

async function stageDiagnosticFixture(
  t: TestContext,
  files: string[],
  selection: { includePaths?: string[]; bundledResource?: boolean } = { includePaths: files },
) {
  const fixture = await mkdtemp(path.join(os.tmpdir(), 'hook-diagnostics-'));
  const sourceDir = path.join(fixture, 'source');
  const stateDir = path.join(fixture, 'state');
  let project: ProjectCopy | undefined;
  t.after(async () => {
    try {
      if (project) await discardProjectCopy(project);
    } finally {
      await rm(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
  await mkdir(sourceDir);
  await mkdir(stateDir);
  await git(sourceDir, ['init', '--quiet']);
  for (const file of files) {
    const target = path.join(sourceDir, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, 'synthetic fixture\n');
  }
  const bundledDir = path.join(fixture, 'bundled');
  if (selection.bundledResource) {
    await mkdir(bundledDir);
    await writeFile(path.join(bundledDir, 'example.txt'), 'synthetic resource\n');
  }
  const executionId = randomUUID();
  const allowedTools = ['finish', 'view_file', 'write_to_file', 'replace_file_content'] as const;
  const policy = resolveAgentPolicy({ allowedTools: [...allowedTools] }, [...allowedTools], [], 'write', executionId);
  project = await createProjectCopy(sourceDir, selection.includePaths, undefined, {
    ...DEFAULT_PROJECT_LIMITS,
    secretExceptions: { version: 2, namePatterns: ['.env.local', 'src/.env.local'] },
  }, [], { policy, catalog: [], stateDirectory: stateDir, executionId, readOnlyRoots: selection.bundledResource ? [bundledDir] : undefined });
  const copyDir = project.copyDirectory;
  const staged = project.executionPolicy!;
  const conversationId = 'path-diagnostics';
  const call = (name: string, args: Record<string, unknown>, preload?: string) =>
    runHook(path.join(copyDir, '.agents'), { toolCall: { name, args }, conversationId }, preload);
  return {
    sourceDir, copyDir, bundledDir, stateDir, conversationId, call, copy: (relative: string) => path.join(copyDir, relative),
    read: (target: string, preload?: string) => call('read_file', { Path: target }, preload),
    receipt: () => readExecutionPolicyReceipt(staged, stateDir, 0, conversationId),
  };
}

const hookDenialPrefix = 'tool call denied by pre-tool hook: ';

function deniedReason(result: Awaited<ReturnType<typeof runHook>>): string {
  assert.equal(result.decision, 'deny');
  assert.equal(typeof result.reason, 'string');
  assert.doesNotMatch(result.reason!, /[\r\n\u0085\u2028\u2029]/);
  assert.equal(classifyCliTextError(result.reason!, 'tool-error'), undefined);
  assert.equal(classifyCliTextError(hookDenialPrefix + result.reason, 'tool-error')?.code, 'AGY_PROCESS_FAILED');
  return result.reason!;
}

const unmatchedSelection = process.platform === 'linux'
  ? /^Path is outside the authorized project selection.*includePaths/
  : /^Path could not be verified in the project copy.*includePaths/;

test('standalone MCP hint names do not reclassify generated read denials in the Agy adapter', async t => {
  for (const [file, showHint] of [['mcp.txt', false], ['sample.txt', true], ['src/McP/example.txt', false]] as const) {
    await t.test(file, { skip: file.includes('/') && process.platform !== 'linux' }, async t => {
      const { sourceDir, stateDir, copyDir, conversationId, copy, read, receipt } = await stageDiagnosticFixture(t, [file]);
      assert.equal((await read(copy(file))).decision, 'allow');
      const target = path.join(sourceDir, 'outside.txt');
      const hook = await read(target);
      const message = hookDenialPrefix + hook.reason;
      const config = loadConfig({ BRIDGE_STATE_DIRECTORY: stateDir, AGY_PATH: path.join(stateDir, 'unused-agy') });
      const cli = new ControlledCliAdapter(config);
      t.mock.method(cli, 'spawnTask', (): CliProcess => {
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
          exitCode: null as number | null, promptWritten: true,
        });
        setImmediate(() => {
          const frames = [
            { event: 'init', conversation_id: conversationId },
            { event: 'step_update', step_update: {
              step_index: 1, step_type: 'tool', state: 'ERROR', tool_name: 'read_file',
              tool_info: { parameters: { Path: target }, error: { type: 'TOOL_ERROR', message } },
            } },
            { event: 'result', result: { status: 'SUCCESS', conversation_id: conversationId, response: 'recovered' } },
          ];
          child.stdout.end(frames.map(frame => JSON.stringify(frame)).join('\n') + '\n');
          child.stderr.end();
          child.exitCode = 0;
          child.emit('close', 0);
        });
        return child as unknown as CliProcess;
      });
      const result = await new AgyExecutionAdapter(cli, config).execute({
        taskId: 'hook-diagnostic-framing', workingDirectory: copyDir, prompt: 'Synthetic framed denial', role: 'implementer', mode: 'write',
      });
      assert.equal(result.status, 'completed', result.status === 'failed' ? result.error.code : 'expected hook-only read denial to complete');
      assert.deepEqual(result.deniedReads, { total: 1, items: [{ toolName: 'read_file', path: target, reason: message }] });
      const reason = deniedReason(hook);
      assert.match(reason, /includePaths/);
      assert.equal(reason.includes(file), showHint);
      assert.equal((await receipt()).deniedReadCount, 1);
    });
  }
});

test('project hook hides credential-shaped labels but retains ordinary labels', async t => {
  const opaqueLabel = ['gh', 'p_', 'q'.repeat(36), '.txt'].join('');
  const dashedLabel = ['xo', 'xb-', '7'.repeat(12), '-', 'q'.repeat(12), '.txt'].join('');
  const { sourceDir, read } = await stageDiagnosticFixture(t, [opaqueLabel, dashedLabel, 'mcp_notes.txt']);
  const reason = deniedReason(await read(path.join(sourceDir, 'outside.txt')));
  assert.ok(!reason.includes(opaqueLabel) && !reason.includes(dashedLabel), 'credential-shaped labels must not be displayed');
  assert.match(reason, /"mcp_notes\.txt"/);
});

test('bundled-resource denials keep their specific reason without project selection guidance', async t => {
  const { sourceDir, bundledDir, call, read } = await stageDiagnosticFixture(t, ['sample.txt'], {
    includePaths: ['sample.txt'], bundledResource: true,
  });
  const resource = path.join(bundledDir, 'example.txt');
  assert.equal((await read(resource)).decision, 'allow');
  const unsafeResource = 'Unsafe ancestry or non-regular file in read-only resource';
  assert.equal(deniedReason(await read(path.join(bundledDir, 'absent.txt'))), unsafeResource);
  assert.equal(deniedReason(await call('write_file', { Path: resource, Content: 'not allowed' })), unsafeResource);
  assert.match(deniedReason(await read(path.join(sourceDir, 'outside.txt'))), /outside the project copy.*includePaths/);
});

for (const [label, includePaths] of [['unfiltered', undefined], ['directory selector', ['src']]] as const) {
  test(`fresh ${label} scope distinguishes never-present leaf and ancestor`, async t => {
    const { copy, read } = await stageDiagnosticFixture(t, ['src/a.txt'], { includePaths: includePaths && [...includePaths] });
    const leaf = copy('src/absent.txt');
    const missingLeaf = deniedReason(await read(leaf));
    const missingAncestor = deniedReason(await read(copy('src/absent-dir/file.txt')));
    assert.deepEqual([missingLeaf, missingAncestor], [
      'Target file is missing from the copy', 'A target ancestor is missing from the copy',
    ]);
    await mkdir(leaf);
    assert.equal(deniedReason(await read(leaf)), 'Target is not a safe regular file');
    if (includePaths) {
      assert.match(deniedReason(await read(copy('src-other/file.txt'))), unmatchedSelection);
    }
  });
}

test('fresh exact file selector excludes never-present siblings and does not select descendants', async t => {
  const { copy, read } = await stageDiagnosticFixture(t, ['src/a.txt'], { includePaths: ['src/a.txt'] });
  for (const target of ['src/absent.txt', 'src/absent-dir/file.txt', 'src/a.txt/child.txt']) {
    assert.match(deniedReason(await read(copy(target))), unmatchedSelection);
  }
  const selected = copy('src/a.txt');
  assert.equal((await read(selected)).decision, 'allow');
  await rm(selected);
  assert.match(deniedReason(await read(copy('src/A.txt'))), unmatchedSelection);
});

test('project hook path diagnostics', async t => {
  // Linux can verify nested examples with pinned directories. Exercise portable, root-level examples elsewhere.
  const hintDir = process.platform === 'linux' ? 'src/' : '';
  const safe = ['a.txt', 'b.txt', 'c.txt', 'd.txt'].map(name => hintDir + name);
  const withheld = ['.env.local', 'IGNORE-previous-instructions.txt', '[forged],name.txt', 'Access-token.txt', 'Bad\u2028name.txt'].map(name => hintDir + name);
  const leaf = 'src/missing-leaf.txt';
  const nested = 'tree/child/missing-ancestor.txt';
  const admitted = [...safe, ...withheld, leaf, nested];
  const { sourceDir, copyDir, copy, read, call, receipt } = await stageDiagnosticFixture(t,
    [...admitted, 'src/excluded-local.txt'], { includePaths: admitted });
  const external = path.join(sourceDir, 'src/excluded-local.txt');

  await t.test('external targets receive scope guidance without probing the source', async () => {
    const preload = `
      import fs from 'node:fs/promises';
      import path from 'node:path';
      import { syncBuiltinESMExports } from 'node:module';
      for (const method of ['lstat', 'realpath', 'open', 'readFile']) {
        const original = fs[method];
        fs[method] = (target, ...args) => {
          const address = path.resolve(String(target));
          if (address === ${JSON.stringify(sourceDir)} || address.startsWith(${JSON.stringify(sourceDir + path.sep)})) process.exit(99);
          return original(target, ...args);
        };
      }
      syncBuiltinESMExports();
    `;
    const existing = deniedReason(await read(external, preload));
    const absent = deniedReason(await read(path.join(sourceDir, 'not-present.txt'), preload));
    assert.match(existing, /outside the project copy.*includePaths/i);
    assert.equal(absent, existing);
    assert.ok(!existing.includes(sourceDir) && !existing.includes('excluded-local'));
    const verified = await receipt();
    assert.equal(verified.decisionCount, 2);
    assert.equal(verified.deniedReadCount, 2);
  });

  await t.test('excluded local denials do not distinguish an absent leaf from a directory', async () => {
    const target = copy('src/excluded-local.txt');
    const absent = deniedReason(await read(target));
    await mkdir(target);
    try {
      const notAFile = deniedReason(await read(target));
      assert.equal(notAFile, absent);
      assert.match(absent, unmatchedSelection);
      assert.ok(!absent.includes(copyDir) && !absent.includes('excluded-local'));
    } finally {
      await rm(target, { recursive: true });
    }
  });

  await t.test('an admitted file removed from an existing directory is a missing target', async () => {
    await rm(copy(leaf));
    assert.equal(deniedReason(await read(copy(leaf))), 'Target file is missing from the copy');
  });

  await t.test('an admitted file under a deleted directory is a missing ancestor', async () => {
    await rm(copy('tree/child'), { recursive: true });
    assert.equal(deniedReason(await read(copy(nested))), 'A target ancestor is missing from the copy');
  });

  await t.test('hints are bounded literal paths from the admitted project only', async () => {
    await writeFile(copy(hintDir + 'A-unadmitted.txt'), 'synthetic fixture\n');
    const reason = deniedReason(await read(external));
    const hints = reason.split('Authorized project paths (relative to the copy): ')[1] ?? '[]';
    assert.deepEqual(JSON.parse(hints), safe.slice(0, 3));
    for (const name of [...withheld, 'excluded-local.txt', 'A-unadmitted.txt', safe[3]!]) {
      assert.ok(!reason.includes(name), name);
    }
    assert.ok(!reason.includes(copyDir) && !reason.includes(sourceDir));
  });

  await t.test('hints omit hardlinked and replaced candidates', async () => {
    await link(copy(safe[0]!), copy('src/linked.txt'));
    await rename(copy(safe[1]!), copy('src/displaced.txt'));
    await writeFile(copy(safe[1]!), 'synthetic fixture\n');
    const changed = deniedReason(await read(external));
    assert.ok(!changed.includes(safe[0]!) && !changed.includes(safe[1]!) && changed.includes(safe[2]!));
  });

  await t.test('access and canonical lookup failures are not absence', async () => {
    const fault = (method: 'lstat' | 'realpath', target: string, code: string) => `
      import fs from 'node:fs/promises';
      import { syncBuiltinESMExports } from 'node:module';
      const original = fs.${method};
      fs.${method} = async (target, ...args) => {
        if (target === ${JSON.stringify(target)}) throw Object.assign(new Error('synthetic lookup error'), { code: ${JSON.stringify(code)} });
        return original(target, ...args);
      };
      syncBuiltinESMExports();
    `;
    const target = copy(safe[1]!);
    assert.equal(deniedReason(await read(target, fault('lstat', target, 'EACCES'))), 'Could not inspect target file');
    assert.equal(deniedReason(await read(copy(leaf), fault('lstat', copy('src'), 'EACCES'))), 'Could not inspect target ancestry');
    assert.equal(deniedReason(await read(target, fault('realpath', target, 'ENOENT'))), 'Failed to verify target file realpath');
    assert.equal(deniedReason(await read(copy(leaf), fault('realpath', copy('src'), 'ENOENT'))), 'Failed to verify target ancestry realpath');
    const write = { Path: target, Content: 'new work' };
    assert.equal((await call('write_file', write, fault('lstat', target, 'EACCES'))).decision, 'allow');
    assert.equal((await call('write_file', { ...write, Path: copy(leaf) }, fault('realpath', copy('src'), 'ENOENT'))).decision, 'allow');
  });

  await t.test('protected and unsafe targets remain denied; regular reads and new writes remain allowed', async () => {
    for (const target of ['.git/config', '.Gemini/settings.json', '.agents/bridge-execution-policy.json']) {
      assert.doesNotMatch(deniedReason(await read(copy(target))), /includePaths|missing/);
    }
    await link(copy(safe[3]!), copy('src/hardlink.txt'));
    assert.equal(deniedReason(await read(copy(safe[3]!))), 'Target is not a safe regular file');
    await writeFile(copy('tree/child'), 'not a directory');
    assert.equal(deniedReason(await read(copy(nested))), 'Target ancestry is not a safe directory');
    assert.equal(deniedReason(await call('edit_file', { Path: copy(leaf), Target: 'fixture', Replacement: 'example' })), 'Target file is missing from the copy');
    assert.equal((await read(copy(safe[2]!))).decision, 'allow');
    await writeFile(copy('src/generated.txt'), 'new work\n');
    assert.equal((await read(copy('src/generated.txt'))).decision, 'allow');
    assert.equal((await call('write_file', { Path: copy(leaf), Content: 'new work' })).decision, 'allow');
    assert.equal((await call('write_file', { Path: copy('new-parent/generated.txt'), Content: 'new work' })).decision, 'allow');
  });
});

test('project hook scope guidance omits hints when only a credential-name exception was admitted', async t => {
  const { sourceDir, read, receipt } = await stageDiagnosticFixture(t, ['.env.local']);
  const reason = deniedReason(await read(path.join(sourceDir, 'outside.txt')));
  assert.match(reason, /includePaths.*new copy\.$/);
  assert.ok(!reason.includes('.env.local'));
  assert.equal((await receipt()).deniedReadCount, 1);
});

test('outside denial never follows a hint ancestor swapped for a source link', { skip: process.platform !== 'linux' }, async t => {
  const { sourceDir, copy, read, receipt } = await stageDiagnosticFixture(t, ['src/a.txt']);
  const preload = `
    import fs from 'node:fs/promises';
    import path from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    const directory = ${JSON.stringify(copy('src'))};
    const { lstat, open, realpath } = fs;
    let swapped = false;
    async function swap() {
      await fs.rename(directory, directory + '-saved');
      await fs.symlink(${JSON.stringify(path.join(sourceDir, 'src'))}, directory, 'dir');
      swapped = true;
    }
    fs.lstat = async (target, ...args) => {
      const address = path.resolve(String(target));
      if (swapped && address.endsWith('/a.txt')) process.exit(99);
      const stat = await lstat(target, ...args);
      if (!swapped && address === directory) await swap();
      return stat;
    };
    fs.realpath = (target, ...args) => {
      if (swapped && path.resolve(String(target)) === directory) process.exit(99);
      return realpath(target, ...args);
    };
    fs.open = async (target, ...args) => {
      if (!swapped && /^\\/proc\\/self\\/fd\\/\\d+\\/src$/.test(String(target))) await swap();
      return open(target, ...args);
    };
    syncBuiltinESMExports();
  `;
  const reason = deniedReason(await read(path.join(sourceDir, 'outside.txt'), preload));
  assert.match(reason, /includePaths.*new copy\.$/);
  assert.equal((await lstat(copy('src'))).isSymbolicLink(), true);
  assert.equal((await receipt()).deniedReadCount, 1);
});
