import { processCleanupCauses, processCleanupCodes, type ProcessCleanupReason } from './process-tree.js';
import { KEY_REGEX } from './task-groups.js';

const uuidPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const peerEventFields = {
  groupId: uuidPattern,
  messageId: uuidPattern,
  fromNode: KEY_REGEX,
  toNode: KEY_REGEX,
  code: /^[A-Z][A-Z0-9_]{0,63}$/,
  category: /^(?:transient-exhausted|definitive|route-denied|unverified)$/,
  missingEntry: /^(?:copy|baseline|baseline-head)$/,
};

function cleanupReason(value: unknown): ProcessCleanupReason | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { code, cause, elapsedMs } = value as Record<string, unknown>;
  const allowedCode = processCleanupCodes.find(candidate => candidate === code);
  if (allowedCode === undefined) return undefined;
  const allowedCause = processCleanupCauses.find(candidate => candidate === cause);
  return {
    code: allowedCode,
    ...(allowedCause === undefined ? {} : { cause: allowedCause }),
    ...(typeof elapsedMs === 'number' && Number.isInteger(elapsedMs) ? { elapsedMs } : {}),
  };
}

export function logTaskEvent(taskId: string, type: string, data: unknown): void {
  const peerDelivery = type === 'peer.delivery-failed' || type === 'peer.delivery-unverified';
  if (!peerDelivery && !type.startsWith('task.') && type !== 'process.started' && type !== 'process.cleanup') return;
  const details = data && typeof data === 'object' ? data as Record<string, unknown> : {};
  const entry: Record<string, unknown> = { timestamp: new Date().toISOString(), taskId, type };
  if (peerDelivery) {
    if (!uuidPattern.test(taskId)) return;
    for (const [key, pattern] of Object.entries(peerEventFields)) {
      const value = details[key];
      if (typeof value === 'string' && pattern.test(value)) entry[key] = value;
    }
  }
  if (type === 'process.started' && typeof details.pid === 'number') entry.pid = details.pid;
  if (type === 'task.failed' && typeof details.code === 'string') entry.code = details.code;
  if (type === 'process.cleanup') {
    if (typeof details.verified === 'boolean') entry.verified = details.verified;
    if (Number.isInteger(details.remaining)) entry.remaining = details.remaining;
    if (typeof details.confirmedLater === 'boolean') entry.confirmedLater = details.confirmedLater;
    if (Number.isInteger(details.cleanupMs)) entry.cleanupMs = details.cleanupMs;
    if (typeof details.afterDeadlineMs === 'number' && Number.isInteger(details.afterDeadlineMs) && details.afterDeadlineMs > 0) {
      entry.afterDeadlineMs = details.afterDeadlineMs;
    }
    const unconfirmedReason = cleanupReason(details.unconfirmedReason);
    const initialReason = cleanupReason(details.initialReason);
    if (unconfirmedReason) entry.unconfirmedReason = unconfirmedReason;
    if (initialReason) entry.initialReason = initialReason;
    if (details.reason === 'boot-id-changed') entry.reason = details.reason;
  }
  process.stderr.write(JSON.stringify(entry) + '\n');
}
