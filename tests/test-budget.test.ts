import assert from 'node:assert/strict';
import test from 'node:test';
import { describeTaskWait, reportBudget, waitForBudget } from './test-budget.js';

function clock() {
  let at = 0;
  return {
    now: () => at,
    delay: async (ms: number) => { at += ms; },
    capMs: 15_000,
    pollMs: 1_000,
  };
}

test('An unfinished continuation fails at its own cap with the observed state', { timeout: 1000 }, async t => {
  const time = clock();
  const log = t.mock.method(console, 'log', () => {});
  await assert.rejects(waitForBudget(t.name, 'first continuation', () => undefined,
    () => ({ calls: 1, active: 1, continuations: [{ status: 'running', lastEvent: 'process.started' }, null] }), time),
  /first continuation did not finish within 15000ms: .*"consumedMs":15000.*"calls":1.*"active":1.*"status":"running".*"lastEvent":"process.started"/);
  assert.equal(time.now(), 15_000);
  const expected = '[budget] ' + JSON.stringify({ test: t.name, stage: 'first continuation', consumedMs: 15000, capMs: 15000, sha: process.env.GITHUB_SHA || 'local' });
  if (process.env.BLACK_GRAVITY_TEST_QUIET_BUDGET === '1') {
    assert.equal(log.mock.callCount(), 0);
  } else {
    assert.deepEqual(log.mock.calls.map(call => call.arguments), [[expected]]);
  }
});

test('A continuation that is ready at the deadline succeeds', { timeout: 1000 }, async t => {
  t.mock.method(console, 'log', () => {});
  const time = clock();
  const result = await waitForBudget(t.name, 'first continuation',
    () => time.now() === 15_000 ? 'ready' : undefined, () => ({}), time);
  assert.deepEqual(result, { value: 'ready', consumedMs: 15_000 });
});

test('Separate continuation caps admit a second completion beyond the old shared cap', { timeout: 1000 }, async t => {
  t.mock.method(console, 'log', () => {});
  const firstAt = 11_000;
  const secondAt = 20_000;
  const oldTime = clock();
  await assert.rejects(waitForBudget(t.name, 'shared cap', () => oldTime.now() >= secondAt ? true : undefined, () => ({}), oldTime),
    /shared cap did not finish within 15000ms/);
  assert.equal(oldTime.now(), 15_000);

  const time = clock();
  const wait = (stage: string, completedAt: number) => waitForBudget(t.name, stage,
    () => time.now() >= completedAt ? true : undefined, () => ({}), time);
  assert.equal((await wait('first continuation', firstAt)).consumedMs, 11_000);
  assert.equal((await wait('second continuation', secondAt)).consumedMs, 9_000);
});

test('Task settlement timeout includes only lifecycle event types, times and intervals', { timeout: 1000 }, async t => {
  const log = t.mock.method(console, 'log', () => {});
  const time = { ...clock(), capMs: 40, report: false };
  const events = [
    { type: 'task.started', timestamp: new Date(5).toISOString(), data: 'private payload' },
    { type: 'process.started', timestamp: new Date(10).toISOString() },
    { type: 'copy.ready', timestamp: new Date(15).toISOString() },
  ];
  const record = { status: 'running' as const };
  await assert.rejects(waitForBudget(t.name, 'task settlement', () => undefined,
    () => describeTaskWait(record, events, time.now()), time), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /task settlement did not finish within 40ms/);
    assert.match(error.message, /"status":"running".*"type":"task.started","timestamp":.*"type":"process.started","timestamp":.*"s>p":5,"p>fim":30/);
    assert.doesNotMatch(error.message, /private payload|copy.ready/);
    return true;
  });
  assert.equal(log.mock.callCount(), 0);
  assert.equal(describeTaskWait({ status: 'completed', completedAt: new Date(32).toISOString() }, events, 40)['p>fim'], 22);
});

test('The test environment can suppress budget lines', t => {
  const original = process.env.BLACK_GRAVITY_TEST_QUIET_BUDGET;
  const log = t.mock.method(console, 'log', () => {});
  try {
    process.env.BLACK_GRAVITY_TEST_QUIET_BUDGET = '1';
    reportBudget(t.name, 'task settlement', 1, 2);
    assert.equal(log.mock.callCount(), 0);
  } finally {
    if (original === undefined) delete process.env.BLACK_GRAVITY_TEST_QUIET_BUDGET;
    else process.env.BLACK_GRAVITY_TEST_QUIET_BUDGET = original;
  }
});
