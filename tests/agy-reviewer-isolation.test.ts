import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { resolveAgentPolicy } from '../src/agent-policy.js';
import { DEFAULT_PROJECT_LIMITS } from '../src/config.js';
import { isDisplayableProjectPath, readExecutionPolicyReceipt } from '../src/execution-policy.js';
import { createProjectCopy, discardProjectCopy, git, type ProjectCopy } from '../src/isolation.js';

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bg-hook-isolation-')));
  let project: ProjectCopy | undefined;
  t.after(async () => {
    try { if (project) await discardProjectCopy(project); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  const home = path.join(root, 'home');
  const source = path.join(root, 'source');
  const state = path.join(root, 'state');
  await mkdir(home);
  await mkdir(source);
  await mkdir(state);
  await git(source, ['init', '--quiet']);
  const files = ['alpha.txt', 'beta.txt', 'delta.txt', 'epsilon.txt', 'private-notes.txt'];
  for (const name of files) await writeFile(path.join(source, name), 'project content');
  const executionId = randomUUID();
  const allowedTools = ['finish', 'view_file'] as const;
  const policy = resolveAgentPolicy({ allowedTools: [...allowedTools] }, [...allowedTools], [], 'read-only', executionId);
  project = await createProjectCopy(source, files, undefined, DEFAULT_PROJECT_LIMITS, [],
    { policy, catalog: [], stateDirectory: state, executionId });
  const staged = project.executionPolicy!;
  const copy = await realpath(project.copyDirectory);
  const conversationId = 'fixture-conversation';
  function call(name: unknown, args: Record<string, unknown>) {
    const result = spawnSync(process.execPath, ['bridge-execution-hook.mjs'], {
      cwd: path.join(copy, '.agents'), env: { ...process.env, HOME: home, USERPROFILE: home },
      encoding: 'utf8', windowsHide: true, timeout: 10_000,
      input: JSON.stringify({ conversationId, workspacePaths: [copy], toolCall: { name, args } }),
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    const output = result.stdout;
    return { output, ...JSON.parse(output) as { decision: string; reason: string } };
  }
  return { home, source, copy, files, call, policy, receipt: () => readExecutionPolicyReceipt(staged, state, 0, conversationId) };
}

test('preservation: outside profile reads are denied with a bounded in-copy diagnostic and receipt', async t => {
  const f = await fixture(t);
  const sentinel = 'synthetic-profile-file';
  const content = 'synthetic-profile-content-only';
  const locations = [
    `.ssh/${sentinel}`, `.config/gh/${sentinel}`, '.local/share/opencode/opencode.db',
    `.black-gravity/${sentinel}.json`, `.claude/${sentinel}`, `.gemini/antigravity-cli/conversations/${sentinel}`,
  ];
  assert.equal(f.call('read_file', { Path: path.join(f.copy, 'alpha.txt') }).decision, 'allow');
  for (const relative of locations) {
    const target = path.join(f.home, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
    for (const [tool, args] of [['read_file', { Path: target }], ['view_file', { AbsolutePath: target }]] as const) {
      const result = f.call(tool, args);
      assert.equal(result.decision, 'deny');
      for (const value of [target, f.home, f.copy, f.source, path.basename(target), content, 'private-notes.txt']) {
        assert.ok(!result.reason.includes(value));
        assert.ok(!result.output.includes(value));
      }
      const marker = ' Authorized project paths (relative to the copy): ';
      const [reason, examples] = result.reason.split(marker);
      assert.equal(reason, 'Path is outside the project copy. Use includePaths to select project paths for a new copy.');
      const paths = examples ? JSON.parse(examples) as string[] : [];
      assert.ok(paths.length <= 3);
      if (process.platform === 'linux') assert.ok(paths.length > 0);
      for (const example of paths) {
        assert.ok(f.files.includes(example) && isDisplayableProjectPath(example) && !path.isAbsolute(example));
        const actual = await realpath(path.join(f.copy, example));
        assert.equal(path.relative(f.copy, actual), example);
        assert.ok((await lstat(actual)).isFile());
      }
    }
  }
  const receipt = await f.receipt();
  assert.equal(receipt.deniedReadCount, 12);
  assert.equal(receipt.deniedCount, 12);
  assert.equal(receipt.decisionCount, 13);
});

test('preservation: siblings sharing the copy prefix are denied directly, by traversal and by link', async t => {
  const f = await fixture(t);
  const fakeFile = 'sibling-sentinel.txt';
  const fakeContent = 'synthetic-sibling-content';
  for (const suffix of ['-x', 'x']) {
    const sibling = f.copy + suffix;
    await mkdir(sibling);
    t.after(() => rm(sibling, { recursive: true, force: true }));
    await writeFile(path.join(sibling, fakeFile), fakeContent);
    const link = path.join(f.copy, `link-${suffix}`);
    await symlink(sibling, link, process.platform === 'win32' ? 'junction' : 'dir');
    for (const target of [
      path.join(sibling, fakeFile),
      [f.copy, '..', path.basename(sibling), fakeFile].join(path.sep),
      path.join(link, fakeFile),
    ]) {
      for (const [tool, args] of [['read_file', { Path: target }], ['view_file', { AbsolutePath: target }]] as const) {
        const result = f.call(tool, args);
        assert.equal(result.decision, 'deny');
        for (const value of [f.copy, sibling, fakeFile, fakeContent]) assert.ok(!result.output.includes(value));
      }
    }
  }
  assert.equal((await f.receipt()).deniedReadCount, 12);
});

test('preservation: the read-only hook denies undeclared native tool names', async t => {
  const f = await fixture(t);
  const allowed = new Set<unknown>(f.policy.nativeTools);
  const target = path.join(f.copy, 'alpha.txt');
  const writes = ['write_to_file', 'replace_file_content', 'multi_replace_file_content'] as const;
  for (const name of writes) {
    assert.ok(!allowed.has(name));
    const result = f.call(name, { TargetFile: target });
    assert.equal(result.decision, 'deny');
    assert.equal(result.reason, `Tool ${name} not allowed by native tools policy`);
  }
  const unrecognized = ['run_command', 'list_dir', 'grep_search', 'find_by_name', 'read_url_content',
    'browser_open', 'browser_snapshot', '', 17] as const;
  for (const name of unrecognized) {
    assert.ok(!allowed.has(name));
    assert.equal(f.call(name, {}).decision, 'deny', `Unexpected decision for ${name}`);
  }
  assert.equal((await f.receipt()).deniedCount, writes.length + unrecognized.length);
});
