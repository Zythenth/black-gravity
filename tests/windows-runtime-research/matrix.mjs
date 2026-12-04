import path from 'node:path';
import { writeFile, copyFile, mkdir } from 'node:fs/promises';

const test = body => `const test = require('node:test');\nconst assert = require('node:assert/strict');\n${body}\n`;
const plain = test("test('arithmetic', () => assert.equal(6 * 7, 42));");
const capture = test("test('captured subprocess', require('./capture.cjs'));");
const first = test("globalThis.__bgResearchState = true;\ntest('first file initialized', () => assert.equal(globalThis.__bgResearchState, true));");
const separate = test("test('other file must not leak state', () => assert.equal(globalThis.__bgResearchState, undefined));");
const dependent = test("test('undeclared dependency on other file', () => assert.equal(globalThis.__bgResearchState, true));");
const start = "console.log('PROJECT_STARTED', JSON.stringify({ pid: process.pid, parent: process.ppid, node: process.version, uv: process.versions.uv, executable: process.execPath, cwd: process.cwd() }));\n";

export const cases = [
  { id: 'node-test-plain', files: ['plain.test.cjs'] },
  { id: 'node-test-capture', files: ['capture.test.cjs'], capture: true },
  { id: 'node-test-isolation', files: ['01-first.test.cjs', '02-separate.test.cjs'], isolationControl: true },
  { id: 'node-test-hidden-dependency', files: ['01-first.test.cjs', '02-dependent.test.cjs'], isolationControl: true },
  { id: 'spawn-sync', args: ['--require', './start.cjs', './capture.cjs'], capture: true },
  { id: 'npm-lifecycle', npm: true, args: ['test'] },
  { id: 'npm-node-test', npm: true, args: ['run', 'check'], nestedTest: true },
  { id: 'jest', package: 'jest@30.2.0', args: ['--require', './start.cjs', './node_modules/jest/bin/jest.js', '--config', './jest.config.cjs', '--maxWorkers=2'], success: '2 passed' },
  { id: 'vitest', package: 'vitest@4.1.0', args: ['--require', './start.cjs', './node_modules/vitest/vitest.mjs', 'run', '--dir', 'framework', '--pool=forks', '--maxWorkers=2'], success: '2 passed' },
  { id: 'node-git-capture', includeGit: true, args: ['--require', './start.cjs', './git-capture.cjs'], capture: true },
  { id: 'non-node', system: true, args: ['--version'], success: 'git version' },
];

export function argumentsFor(project, singleProcess) {
  if (project.files) {
    return ['--require', './start.cjs', ...(singleProcess ? ['--test-isolation=none'] : []), '--test-reporter=tap', '--test', ...project.files];
  }
  return project.args;
}

export async function writeProject(directory, singleProcess, fixtures) {
  const files = {
    'package.json': JSON.stringify({
      name: 'disposable-runtime-check', private: true,
      scripts: {
        pretest: 'node lifecycle.cjs LIFECYCLE_PRE',
        test: 'node start.cjs',
        posttest: 'node lifecycle.cjs LIFECYCLE_POST',
        check: `node --require ./start.cjs ${singleProcess ? '--test-isolation=none ' : ''}--test-reporter=tap --test plain.test.cjs`,
      },
    }),
    'start.cjs': start,
    'lifecycle.cjs': 'console.log(process.argv[2]);\n',
    'git-capture.cjs': "const assert = require('node:assert/strict');\nconst { spawnSync } = require('node:child_process');\nconsole.log('CAPTURE_BEGIN');\nconst git = spawnSync(process.platform === 'win32' ? 'git.exe' : 'git', ['--version'], { encoding: 'utf8' });\nif (git.error) throw git.error;\nassert.equal(git.status, 0, JSON.stringify(git));\nassert.match(git.stdout, /^git version /);\nconsole.log(git.stdout.trim());\nconsole.log('CAPTURE_OK');\n",
    'plain.test.cjs': plain,
    'capture.test.cjs': capture,
    '01-first.test.cjs': first,
    '02-separate.test.cjs': separate,
    '02-dependent.test.cjs': dependent,
    'jest.config.cjs': "module.exports = { testMatch: ['**/framework/*.test.cjs'], testEnvironment: 'node' };\n",
  };
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(directory, name), content);
  await copyFile(path.join(fixtures, 'capture.cjs'), path.join(directory, 'capture.cjs'));
  await copyFile(path.join(fixtures, 'capture-child.cjs'), path.join(directory, 'capture-child.cjs'));
  await copyFile(path.join(fixtures, 'protections.cjs'), path.join(directory, 'protections.cjs'));
}

export function classifyProject(project, result) {
  if (result.timedOut || result.error === 'Command timed out') return 'timed-out';
  if (project.id === 'node-test-hidden-dependency' && result.exitCode === 1 &&
      result.output.includes('undeclared dependency on other file') && result.output.includes('ERR_ASSERTION')) {
    return 'expected-failure';
  }
  if (result.exitCode !== 0 || result.error) return 'failed';
  if (project.id === 'node-test-hidden-dependency') return 'isolation-control-failed';
  if (project.capture && !result.output.includes('CAPTURE_OK')) return 'missing-capture-evidence';
  if (project.success && !result.output.includes(project.success)) return 'missing-project-evidence';
  if (project.id === 'npm-lifecycle' && !/LIFECYCLE_PRE[\s\S]*PROJECT_STARTED[\s\S]*LIFECYCLE_POST/.test(result.output)) return 'missing-lifecycle-evidence';
  if ((project.files || project.nestedTest) && !/# pass [1-9]/.test(result.output)) return 'missing-test-evidence';
  return 'passed';
}

export async function writeFrameworkTests(project, directory) {
  await mkdir(path.join(directory, 'framework'));
  const isJest = project.id === 'jest';
  for (const [name, value] of [['first', 6], ['second', 7]]) {
    const source = isJest
      ? `test('${name}', () => expect(${value} * 2).toBe(${value * 2}));`
      : `import {expect, test} from 'vitest'; test('${name}', () => expect(${value} * 2).toBe(${value * 2}));`;
    await writeFile(path.join(directory, 'framework', `${name}.test.${isJest ? 'cjs' : 'mjs'}`), source);
  }
}
