import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { testRunnerArgs } from './require-windows-lpac-git.mjs';

const file = 'dist/tests/linux-executor.test.js';
export const required = [
  'Linux bwrap executor mounts toolchain aliases under /tmp after /tmp tmpfs for absolute executables and PATH entries',
  'Linux bwrap executor blocks host Unix sockets inside mounted PATH toolchain directories',
  'Linux bwrap executor refuses to run when a mounted PATH toolchain directory contains a FIFO',
  'Linux bwrap executor refuses to run when a mounted PATH toolchain directory contains a traversable unlistable subdirectory',
  'Linux bwrap executor refuses to run when a mounted PATH toolchain directory contains a non-traversable subdirectory with a FIFO',
  'Linux bwrap executor blocks datagram socketpair reachability to host Unix dgram sockets inside mounted PATH directories',
];

export default async function* requireLinuxBwrapTmp(events) {
  const expectedFile = realpathSync.native(file);
  const results = new Map(required.map(name => [name, []]));
  for await (const { type, data } of events) {
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    const matches = results.get(data.name);
    if (!matches || !data.file || realpathSync.native(data.file) !== expectedFile) continue;
    matches.push(type === 'test:pass' && data.nesting === 0 && data.details?.type === 'test' &&
      (data.skip === undefined || data.skip === false) && (data.todo === undefined || data.todo === false));
  }
  const missing = required.filter(name => results.get(name).length !== 1 || results.get(name)[0] !== true);
  if (missing.length) {
    process.exitCode ||= 1;
    yield `Required Bubblewrap /tmp cases: ${required.length - missing.length}/${required.length} qualified. Missing, skipped, duplicate or failed:\n${missing.join('\n')}\n`;
  } else {
    yield `Required Bubblewrap /tmp cases: ${required.length}/${required.length} passed once without skip or todo.\n`;
  }
}

if (import.meta.main || (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)) {
  if (process.platform !== 'linux' || process.env.BLACK_GRAVITY_REQUIRE_BWRAP !== '1') {
    throw new Error('The required Bubblewrap /tmp cases need Linux and BLACK_GRAVITY_REQUIRE_BWRAP=1');
  }
  const { runTestQueue } = await import('./test-ci-shard.mjs');
  const pattern = `^(?:${required.map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})$`;
  process.exitCode = await runTestQueue({
    parallel: [],
    serial: [{
      label: 'Required Bubblewrap /tmp cases',
      command: process.execPath,
      args: testRunnerArgs([
        '--test-reporter=spec', '--test-reporter-destination=stdout',
        `--test-reporter=${import.meta.url}`, '--test-reporter-destination=stderr',
        `--test-name-pattern=${pattern}`, file,
      ], false),
      env: process.env,
      tempRoot: '/tmp',
    }],
  }, 1);
}
