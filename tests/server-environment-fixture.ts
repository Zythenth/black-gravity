import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';

const fictitiousVariable = 'BLACK_GRAVITY_TEST_FICTITIOUS';
const execFileAsync = promisify(execFile);

// Runs inside the tested command, so it must stay self-contained. The value to
// look for is an argument: it cannot come from the environment being tested.
export const environmentCheck = `value => {
  const fs = require('node:fs');
  const own = Object.hasOwn(process.env, '${fictitiousVariable}');
  let others = false;
  let read = 0;
  let init = false;
  for (const pid of fs.readdirSync('/proc')) {
    if (!/^[0-9]+$/.test(pid) || Number(pid) === process.pid) continue;
    try {
      const environ = fs.readFileSync('/proc/' + pid + '/environ');
      read += 1;
      if (pid === '1') init = true;
      if (environ.includes(value)) others = true;
    } catch {}
  }
  return { own, others, read, init };
}`;

export function environmentCheckArgs(value: string): string[] {
  return ['--input-type=commonjs', '-e', `console.log(JSON.stringify((${environmentCheck})(process.argv[1])))`, '--', value];
}

// Runs the check outside isolation, with and without the variable. Call it while
// a process that started with the variable is alive: that is the server.
export function runEnvironmentControl(value: string): string[] {
  const environments: Record<string, string>[] = [{ [fictitiousVariable]: value }, {}];
  return environments.map(env => execFileSync(process.execPath, environmentCheckArgs(value), {
    env, encoding: 'utf8', timeout: 5000,
  }));
}

export function assertEnvironmentControl(outputs: string[]) {
  const [present, empty] = outputs.map(output => JSON.parse(output));
  assert.equal(present?.own, true, 'The environment check did not see its own variable');
  assert.equal(empty?.own, false, 'The empty control received the variable');
  assert.equal(empty?.others, true, 'The environment check did not find the value in the live server process');
}

export function assertSandboxEnvironment(output: string) {
  const report = JSON.parse(output);
  assert.equal(report.init, true, 'The test command could not read the environment of the sandbox process 1');
  assert.equal(report.own, false, 'The test command received the server variable');
  assert.equal(report.others, false, 'The test command found the server value in the environment of another process');
}

export function serverEnvironmentFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'bg-server-environment-')));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const value = randomUUID();
  const env = {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: path.join(root, 'home'),
    USER: 'fixture',
    LOGNAME: 'fixture',
    SHELL: '/bin/sh',
    TERM: 'dumb',
    LANG: 'C.UTF-8',
    LC_ALL: 'C',
    TMPDIR: path.join(root, 'tmp'),
    BRIDGE_STATE_DIRECTORY: path.join(root, 'state'),
    [fictitiousVariable]: value,
  };
  for (const directory of [env.HOME, env.TMPDIR, env.BRIDGE_STATE_DIRECTORY]) mkdirSync(directory, { mode: 0o700 });
  return { root, env, value };
}

export async function runFixtureModule<T>(source: string, env: Record<string, string>, args: string[] = []): Promise<T> {
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', source, '--', ...args], {
    env, encoding: 'utf8', timeout: 120_000,
  });
  return JSON.parse(stdout);
}

export function observeBubblewrap(root: string, realBwrap: string, env: Record<string, string>) {
  const bin = path.join(root, 'bin');
  mkdirSync(bin, { mode: 0o700 });
  const executable = path.join(bin, 'bwrap');
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  // The shell does not create any of these on its own, so each one was inherited.
  const names = [fictitiousVariable, 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'BRIDGE_STATE_DIRECTORY'];
  writeFileSync(executable, `#!/bin/sh
set -e
case "$1" in
  --version) call=version ;;
  *) call=probe ;;
esac
seen=no
${names.map(name => `if [ "\${${name}+present}" = present ]; then seen=yes; fi`).join('\n')}
printf '%s\\n' "$seen" >> ${quote(root)}/"$call"
exec ${quote(realBwrap)} "$@"
`, { mode: 0o700 });
  const records = (kind: 'version' | 'probe') => readFileSync(path.join(root, kind), 'utf8').trim().split('\n');
  // Each variable alone must be recorded, and an empty environment must not.
  for (const name of names) execFileSync(executable, ['--version'], { env: { [name]: env[name] }, timeout: 5000 });
  execFileSync(executable, ['--version'], { env: {}, timeout: 5000 });
  assert.deepEqual(records('version'), [...names.map(() => 'yes'), 'no'], 'The Bubblewrap environment record failed its controls');
  rmSync(path.join(root, 'version'));
  return { executable, bin, records };
}
