import { realpathSync } from 'node:fs';

export const WINDOWS_EXECUTOR_TEST_FILE = 'dist/tests/windows-executor.test.js';
export const WINDOWS_LPAC_GIT_FLAG = 'BRIDGE_REQUIRE_WINDOWS_LPAC_GIT';
export const WINDOWS_LPAC_GIT_REPORTERS = [
  '--test-reporter=spec', '--test-reporter-destination=stdout',
  `--test-reporter=${import.meta.url}`, '--test-reporter-destination=stderr',
];
const name = 'Windows executor stages real Git inside LPAC, isolates host config, verifies aliases, repository operations and source ACL/nlink invariants';

export function withoutWindowsLpacGitFlag(env) {
  const childEnv = { ...env };
  for (const key of Object.keys(childEnv)) {
    if ((process.platform === 'win32' ? key.toUpperCase() : key) === WINDOWS_LPAC_GIT_FLAG) delete childEnv[key];
  }
  return childEnv;
}

export function testRunnerArgs(selection, requireWindowsLpacGit) {
  for (const [index, arg] of selection.entries()) {
    if (arg === '--') break;
    const option = /^--(?:experimental[-_])?test[-_]isolation(?:=(.*))?$/s.exec(arg);
    if (option && (option[1] ?? selection[index + 1]) !== 'process') {
      throw new Error('The test runner requires --test-isolation=process');
    }
  }
  return [
    '--test', '--test-isolation=process', '--test-concurrency=1',
    ...(requireWindowsLpacGit ? WINDOWS_LPAC_GIT_REPORTERS : []),
    ...selection,
  ];
}

export function testTempEnv(env, directory) {
  const childEnv = { ...env };
  if (process.platform === 'win32') {
    for (const key of Object.keys(childEnv)) {
      if (['TEMP', 'TMP', 'TMPDIR'].includes(key.toUpperCase())) delete childEnv[key];
    }
  }
  return { ...childEnv, TEMP: directory, TMP: directory, TMPDIR: directory };
}

function canonicalFile(file) {
  try {
    return realpathSync.native(file);
  } catch {
    return undefined;
  }
}

// The CLI invokes this reporter in the test runner. Test output arrives as
// stdout/stderr events and cannot count as a test result.
export default async function* requireWindowsLpacGit(events) {
  const expectedFile = canonicalFile(WINDOWS_EXECUTOR_TEST_FILE);
  let matches = 0;
  let passes = 0;
  for await (const { type, data } of events) {
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    if (!expectedFile || data.name !== name || !data.file || canonicalFile(data.file) !== expectedFile) continue;
    matches++;
    if (type === 'test:pass' && data.nesting === 0 && data.details?.type === 'test' &&
        (data.skip === undefined || data.skip === false) &&
        (data.todo === undefined || data.todo === false)) passes++;
  }
  if (!expectedFile || matches !== 1 || passes !== 1) {
    if (!process.exitCode) process.exitCode = 1;
    yield expectedFile
      ? `Required Windows LPAC Git case: expected one passing result without skip or todo; found ${matches} result(s), ${passes} qualifying pass(es).\n`
      : `Required Windows LPAC Git case: cannot resolve ${WINDOWS_EXECUTOR_TEST_FILE}.\n`;
  } else {
    yield 'Required Windows LPAC Git case passed exactly once without skip or todo.\n';
  }
}
