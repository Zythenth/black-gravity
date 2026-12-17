import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generateTestWeights } from './generate-test-weights.mjs';

const header = ['medianMs', 10];
const alpha = ['alpha', 50, 3005];
const beta = ['beta', 600, 45];
const packageTask = ['test:package', 455];
const files = ['alpha.test.js', 'beta.test.js'];

// Detect a platform swap, rounding, or input-order-dependent output.
test('timings generate reproducible independent platform weights', () => {
  const expected = '{"linux":{"alpha":50,"beta":600},"win32":{"alpha":3005,"beta":45,"test:package":455}}';
  const ordered = generateTestWeights(JSON.stringify([header, alpha, beta, packageTask]), files);
  const reordered = generateTestWeights(JSON.stringify([header, packageTask, beta, alpha]), files.toReversed());
  assert.equal(JSON.stringify(ordered), expected);
  assert.equal(JSON.stringify(reordered), expected);
});

for (const [scenario, input, error] of [
  ['malformed JSON', '[', SyntaxError],
  ['malformed header', '[["medianMs",0]]', /Invalid timing header/],
  ['malformed row', JSON.stringify([header, { alpha: 50 }]), /Invalid timing row/],
  ['duplicate row', JSON.stringify([header, alpha, beta, packageTask, alpha]), /Duplicate timing key: alpha/],
  ['unknown key', JSON.stringify([header, alpha, beta, packageTask, ['other', 1, 1]]), /Unknown timing key: "other"/],
  ['missing file', JSON.stringify([header, alpha, packageTask]), /Missing durations for: beta/],
  ['missing task', JSON.stringify([header, alpha, beta]), /Missing durations for: test:package/],
  ['missing platform duration', JSON.stringify([header, ['alpha', 50], beta, packageTask]), /Invalid durations for alpha/],
  ['nonfinite duration', '[["medianMs",10],["alpha",1e309,3005]]', /Invalid durations for alpha/],
  ['invalid duration', JSON.stringify([header, ['alpha', 0, 3005], beta, packageTask]), /Invalid durations for alpha/],
  ['unsafe total', JSON.stringify([header, ['alpha', Number.MAX_SAFE_INTEGER, 1], beta, packageTask]), /Total linux weight/],
]) {
  test(`weights reject ${scenario}`, () => assert.throws(() => generateTestWeights(input, files), error));
}

const requiredName = 'Windows executor stages real Git inside LPAC, isolates host config, verifies aliases, repository operations and source ACL/nlink invariants';
const required = JSON.stringify(requiredName);
const flag = 'BRIDGE_REQUIRE_WINDOWS_LPAC_GIT';
const pass = `test(${required}, () => assert.equal(process.env.${flag}, undefined));`;
const expectedFile = 'dist/tests/windows-executor.test.js';
const runner = fileURLToPath(new URL('./run-tests.mjs', import.meta.url));
const success = /passed exactly once/;
const missing = /found 0 result\(s\)/;

function inWorkspace(run) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'validation-'));
  try {
    mkdirSync(path.join(cwd, 'tmp'));
    run(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function writeFixture(cwd, source, file = expectedFile) {
  const target = path.join(cwd, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, `const test = require('node:test');\nconst assert = require('node:assert/strict');\n${source}\n`);
}

function invoke(cwd, args, enforcement = flag) {
  const temp = path.join(cwd, 'tmp');
  const env = { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp };
  delete env.NODE_TEST_CONTEXT;
  delete env[flag];
  if (enforcement) env[enforcement] = '1';
  const result = spawnSync(process.execPath, args, { cwd, env, encoding: 'utf8' });
  assert.ifError(result.error);
  return result;
}

function assertRun(result, status, diagnostic) {
  assert.equal(result.status, status, result.stdout + result.stderr);
  if (diagnostic) assert.match(result.stderr, diagnostic);
}

// Use Node's real CLI events and exit statuses, including when the runner
// itself reports no failure (skip, todo, missing and duplicate).
for (const [scenario, source, status, diagnostic, selectedFile = expectedFile, omitExpected] of [
  ['passing', pass, 0, success],
  ['missing despite a forged log', `test('other case', () => console.log(JSON.stringify({type:'test:pass', data:{name:${required}, file:__filename, nesting:0, details:{type:'test'}}})));`, 1, missing],
  ['same name from a different file', pass, 1, missing, 'dist/tests/other.test.js'],
  ['expected path cannot be resolved', pass, 1, /cannot resolve dist\/tests\/windows-executor\.test\.js/, 'dist/tests/other.test.js', true],
  ['suite with the required name', `test.describe(${required}, () => {});`, 1, /found 1 result\(s\), 0 qualifying/],
  ['nested case with the required name', `test.describe('suite', () => { ${pass} });`, 1, /found 1 result\(s\), 0 qualifying/],
  ['duplicate', `${pass}\n${pass}`, 1, /found 2 result\(s\)/],
  ['skipped at runtime', `test(${required}, t => t.skip('Git absent'));`, 1, /found 1 result\(s\), 0 qualifying/],
  ['skipped at declaration', `test(${required}, { skip: true }, () => {});`, 1, /found 1 result\(s\), 0 qualifying/],
  ['todo', `test(${required}, { todo: true }, () => {});`, 1, /found 1 result\(s\), 0 qualifying/],
  ['failing', `test(${required}, () => { throw new Error('required failure'); });`, 1, /found 1 result\(s\), 0 qualifying/],
  ['unrelated failure', `${pass}\ntest('other case', () => { throw new Error('unrelated failure'); });`, 1, success],
]) {
  test(`required case reporter: ${scenario}`, () => inWorkspace(cwd => {
    if (selectedFile !== expectedFile && !omitExpected) writeFixture(cwd, pass);
    writeFixture(cwd, source, selectedFile);
    assertRun(invoke(cwd, [runner, selectedFile]), status, diagnostic);
  }));
}

test('required case reporter accepts a real alias of the expected path', () => inWorkspace(cwd => {
  const actualFile = 'actual-tests/windows-executor.test.js';
  writeFixture(cwd, pass, actualFile);
  mkdirSync(path.join(cwd, 'dist'));
  symlinkSync(path.join(cwd, 'actual-tests'), path.join(cwd, 'dist/tests'), process.platform === 'win32' ? 'junction' : 'dir');
  assertRun(invoke(cwd, [runner, actualFile]), 0, success);
}));

for (const [selection, args] of [
  ['unexpanded glob', ['dist/tests/*.test.js']],
  ['default discovery', []],
]) {
  test(`runner enforces the required pass with ${selection}`, () => inWorkspace(cwd => {
    writeFixture(cwd, pass);
    const enforcement = process.platform === 'win32' ? flag.toLowerCase() : flag;
    assertRun(invoke(cwd, [runner, ...args], enforcement), 0, success);
    writeFixture(cwd, "test('other case', () => {});");
    assertRun(invoke(cwd, [runner, ...args]), 1, missing);
    assertRun(invoke(cwd, [runner, ...args], null), 0);
  }));
}

test('runner fails closed for a directory selection without a required pass', () => inWorkspace(cwd => {
  writeFixture(cwd, "test('other case', () => {});");
  const args = [runner, 'dist/tests'];
  const plain = invoke(cwd, args, null);
  const enforced = invoke(cwd, args);
  // If Node accepts the directory, require the gate to be the reason it fails.
  assertRun(enforced, 1, plain.status === 0 ? missing : undefined);
}));

function shardFixture(cwd, timings) {
  const scripts = path.join(cwd, 'scripts');
  mkdirSync(scripts);
  for (const script of ['test-shard.mjs', 'generate-test-weights.mjs', 'require-windows-lpac-git.mjs', 'run-tests.mjs']) {
    copyFileSync(new URL(`./${script}`, import.meta.url), path.join(scripts, script));
  }

  const realDistSrc = fileURLToPath(new URL('../dist/src', import.meta.url));
  if (!statSync(realDistSrc, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`Expected built dist/src directory at ${realDistSrc}`);
  }
  const source = readFileSync(path.join(scripts, 'run-tests.mjs'), 'utf8');
  const imports = [...source.matchAll(/^[ \t]*import\b\s*(?:[^'";()]+?\bfrom\s*)?(['"])(\.\.\/dist\/src\/[^'"\r\n]*)\1/gm)];
  if (!imports.length) {
    throw new Error('Expected run-tests.mjs to statically import at least one module from ../dist/src/');
  }
  for (const [, , specifier] of imports) {
    const moduleFile = fileURLToPath(new URL(specifier, import.meta.url));
    if (!statSync(moduleFile, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Expected run-tests.mjs import ${specifier} to be a regular file at ${moduleFile}`);
    }
  }

  const dist = path.join(cwd, 'dist');
  const link = path.join(dist, 'src');
  mkdirSync(dist, { recursive: true });
  symlinkSync(realDistSrc, link, process.platform === 'win32' ? 'junction' : 'dir');
  if (realpathSync(link) !== realpathSync(realDistSrc)) {
    throw new Error(`Expected shard fixture link ${link} to resolve to ${realDistSrc}`);
  }

  writeFileSync(path.join(scripts, 'test-timings.json'), JSON.stringify(timings));
  return path.join(scripts, 'test-shard.mjs');
}

test('enforced sharding rejects a missing required file even with matching timings', () => inWorkspace(cwd => {
  writeFixture(cwd, "test('other case', () => {});", 'dist/tests/alpha.test.js');
  const args = [shardFixture(cwd, [header, alpha, packageTask]), '1', '1', '--list'];
  assertRun(invoke(cwd, args, null), 0);
  assertRun(invoke(cwd, args), 1, /test file missing from the discovered suite: dist\/tests\/windows-executor\.test\.js/);
}));

test('only the shard owning the required case gets the runner gate', () => inWorkspace(cwd => {
  writeFixture(cwd, pass);
  writeFixture(cwd, "test('other case', () => console.log('other shard ran'));", 'dist/tests/alpha.test.js');
  const shard = shardFixture(cwd, [header, ['windows-executor', 9000, 9000], alpha, packageTask]);
  assertRun(invoke(cwd, [shard, '1', '3']), 0, success);
  const otherShard = invoke(cwd, [shard, '2', '3']);
  assertRun(otherShard, 0);
  assert.match(otherShard.stdout, /other shard ran/);
  assert.doesNotMatch(otherShard.stderr, /Required Windows LPAC Git case/);
}));

test('other local platforms plan the full suite with Linux proxy weights', () => inWorkspace(cwd => {
  writeFixture(cwd, '', 'dist/tests/alpha.test.js');
  writeFixture(cwd, '', 'dist/tests/beta.test.js');
  const shard = shardFixture(cwd, [header, alpha, beta, packageTask]);
  const args = [shard, '1', '1', '--list'];
  const program = `
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    process.argv = [process.execPath, ...${JSON.stringify(args)}];
    await import(${JSON.stringify(pathToFileURL(shard).href)});
  `;
  const result = invoke(cwd, ['--input-type=module', '-e', program], null);
  assertRun(result, 0);
  assert.deepEqual(JSON.parse(result.stdout), { job: 1, total: 1, files: ['beta.test.js', 'alpha.test.js'], tasks: [], load: 0.65 });
}));
