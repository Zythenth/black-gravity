import childProcess from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const log = process.env.BRIDGE_TEST_EFFECT_LOG;
const mock = fileURLToPath(new URL('./mock-agy.mjs', import.meta.url));
const record = (kind, file, args) => appendFileSync(log, JSON.stringify({ kind, file, args }) + '\n');

// Observe launches even if Windows refuses them. Only agy is substituted.
const spawn = childProcess.spawn;
childProcess.spawn = function (file, ...parameters) {
  const [args, options] = parameters;
  if (file.toLowerCase() === process.execPath.toLowerCase() && options?.env?.AGY_CLI_DISABLE_AUTO_UPDATE === 'true') {
    record('agy', file, args);
    return spawn.call(this, file, [mock, ...args], options);
  }
  if (/^(csc|runner|inspector)\.exe$/i.test(path.basename(file))) record('native', file, args);
  return spawn.call(this, file, ...parameters);
};
syncBuiltinESMExports();

const fetch = globalThis.fetch;
globalThis.fetch = function (...args) {
  record('fetch', String(args[0]));
  if (process.env.BRIDGE_TEST_FORBID_FETCH === '1') throw new Error('Unexpected download outside explicit preparation');
  return fetch.apply(this, args);
};
