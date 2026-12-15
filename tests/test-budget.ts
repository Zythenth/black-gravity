import { setTimeout as delay } from 'node:timers/promises';
import type { BridgeEvent, TaskRecord } from '../src/types.js';

export function reportBudget(testName: string, stage: string, consumedMs: number, capMs: number): void {
  if (process.env.BLACK_GRAVITY_TEST_QUIET_BUDGET === '1') return;
  console.log('[budget] ' + JSON.stringify({ test: testName, stage, consumedMs, capMs, sha: process.env.GITHUB_SHA || 'local' }));
}

export async function waitForBudget<T>(
  testName: string,
  stage: string,
  read: () => T | undefined,
  diagnostics: (consumedMs: number) => unknown,
  options: { capMs: number; pollMs: number; now?: () => number; delay?: (ms: number) => Promise<void>; report?: boolean },
): Promise<{ value: T; consumedMs: number }> {
  const now = options.now ?? Date.now;
  const pause = options.delay ?? delay;
  const startedAt = now();
  const { capMs, pollMs } = options;
  const deadline = startedAt + capMs;
  let consumedMs: number | undefined;
  try {
    while (true) {
      const value = read();
      if (value !== undefined) {
        consumedMs = now() - startedAt;
        return { value, consumedMs };
      }
      const remainingMs = deadline - now();
      if (remainingMs > 0) await pause(Math.min(pollMs, remainingMs));
      else break;
    }
    consumedMs = now() - startedAt;
    throw new Error(`${stage} did not finish within ${capMs}ms: ${JSON.stringify({ consumedMs, observed: diagnostics(consumedMs) })}`);
  } finally {
    if (options.report !== false) reportBudget(testName, stage, consumedMs ?? now() - startedAt, capMs);
  }
}

export function describeTaskWait(
  record: Pick<TaskRecord, 'status' | 'completedAt'>,
  events: readonly Pick<BridgeEvent, 'type' | 'timestamp'>[],
  now = Date.now(),
) {
  const taskStart = Date.parse(events.find(event => event.type === 'task.started')?.timestamp ?? '');
  const processStart = Date.parse(events.find(event => event.type === 'process.started')?.timestamp ?? '');
  const end = record.completedAt === undefined ? now : Date.parse(record.completedAt);
  return {
    status: record.status,
    events: events.filter(event => /^(?:task|process)\./.test(event.type)).map(({ type, timestamp }) => ({ type, timestamp })),
    's>p': Number.isFinite(taskStart) && Number.isFinite(processStart) ? processStart - taskStart : null,
    'p>fim': Number.isFinite(processStart) && Number.isFinite(end) ? end - processStart : null,
  };
}
