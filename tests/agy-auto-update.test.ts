import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { CliAdapter } from '../src/cli-adapter.js';
import { loadConfig } from '../src/config.js';
import { openCodeEnvironment } from '../src/opencode-execution-adapter.js';

const updateFlag = 'AGY_CLI_DISABLE_AUTO_UPDATE';
const allowedKey = 'BRIDGE_TEST_AGY_ALLOWED';
const blockedKey = 'BRIDGE_TEST_AGY_BLOCKED';
const expectedFlag = [[updateFlag, 'true']];

// Report only fixture values from the actual child environment.
const fakeAgyArgs = (managedProject = false) => ['--eval', `
  const flag = Object.entries(process.env).filter(([key]) => key.toUpperCase() === '${updateFlag}');
  const command = process.argv[1];
  if (command === '--version') {
    console.log(${managedProject ? "'1.5.0'" : 'JSON.stringify(flag)'});
  } else if (command === '--help') {
    console.log('--sandbox --output-format stream-json${managedProject ? ' --new-project --project <name>' : ''}' +
      (process.env.${updateFlag} === 'true' ? ' --conversation' : ''));
  } else if (command === 'models') {
    console.log('test-model ' + JSON.stringify(flag));
  } else {
    process.stdin.resume();
    process.stdin.on('end', () => console.log(JSON.stringify({
      flag, allowed: process.env.${allowedKey}, blocked: process.env.${blockedKey},
    })));
  }
`, '--'];

function setParentEnv(t: TestContext, name: string, value?: string): void {
  const originalKey = process.platform === 'win32'
    ? Object.keys(process.env).find(key => key.toUpperCase() === name.toUpperCase()) ?? name
    : name;
  const originalValue = process.env[originalKey];
  delete process.env[originalKey];
  if (value !== undefined) process.env[name] = value;
  t.after(() => {
    delete process.env[name];
    if (originalValue !== undefined) process.env[originalKey] = originalValue;
  });
}

test('agy version, help, and models probes disable auto-update in the child', async t => {
  setParentEnv(t, updateFlag);
  const adapter = new CliAdapter(loadConfig({ AGY_PATH: process.execPath }), fakeAgyArgs());

  const discovery = await adapter.discover();
  assert.equal(discovery.installed, true, discovery.error ?? 'agy discovery failed');
  const models = await adapter.listModels();
  assert.deepEqual({
    version: discovery.version,
    resume: discovery.capabilities.resume,
    models,
  }, {
    version: JSON.stringify(expectedFlag),
    resume: true,
    models: [{ id: 'test-model', name: JSON.stringify(expectedFlag) }],
  });
  assert.equal(process.env[updateFlag], undefined);
});

test('agy tasks override the update flag only in their filtered child environment', async t => {
  const parentKey = process.platform === 'win32' ? updateFlag.toLowerCase() : updateFlag;
  setParentEnv(t, parentKey, 'false');
  setParentEnv(t, allowedKey, 'allowed');
  setParentEnv(t, blockedKey, 'blocked');
  const config = loadConfig({
    AGY_PATH: process.execPath,
    BRIDGE_ALLOWED_ENV_VARS: JSON.stringify([updateFlag, allowedKey]),
  });
  const adapter = new CliAdapter(config, fakeAgyArgs(true));
  const discovery = await adapter.discover();
  assert.equal(discovery.installed, true, discovery.error ?? 'agy discovery failed');

  const cwd = process.cwd();
  const child = adapter.spawnTask(
    { prompt: 'Test child environment', workingDirectory: cwd },
    undefined,
    cwd,
    { mode: 'create' },
  );
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += String(chunk); });
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  const timer = setTimeout(() => child.kill(), 15_000);
  try {
    const [code, signal] = await once(child, 'close');
    assert.equal(signal, null, stderr);
    assert.equal(code, 0, stderr);
  } finally {
    clearTimeout(timer);
  }

  assert.deepEqual(JSON.parse(stdout), { flag: expectedFlag, allowed: 'allowed' });
  assert.equal(discovery.capabilities.resume, true);
  assert.equal(process.env[parentKey], 'false');
  assert.deepEqual(config.allowedEnvVars, [updateFlag, allowedKey]);
  const openCodeUpdateEntries = (allowedEnvVars: readonly string[]) =>
    Object.entries(openCodeEnvironment(allowedEnvVars)).filter(([key]) => key.toUpperCase() === updateFlag);
  assert.deepEqual(openCodeUpdateEntries([]), []);
  assert.deepEqual(openCodeUpdateEntries(config.allowedEnvVars), [[parentKey, 'false']]);
});
