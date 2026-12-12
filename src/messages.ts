import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { TaskRecord } from './types.js';

export const deliveryModeSchema = z.enum(['messages', 'events']);
export type DeliveryMode = z.infer<typeof deliveryModeSchema>;
export const MAX_MESSAGE_CHARS = 2000;
export const MAX_TASK_MESSAGES = 100;
export const agentMessageInputSchema = z.object({
  kind: z.enum(['message', 'question', 'blocker']), text: z.string().min(1).max(MAX_MESSAGE_CHARS),
}).strict();
const RESULT_READER = 'black_gravity_read_result';
const messageFields = {
  messageId: z.string().uuid(), taskId: z.string().uuid(), sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  timestamp: z.string().datetime(), source: z.enum(['agy-reported', 'bridge']),
  kind: z.enum(['message', 'question', 'blocker', 'final', 'error']),
  text: z.string().min(1).max(MAX_MESSAGE_CHARS), model: z.string().nullable(),
};
const referenceFields = { taskId: z.string().uuid(), contentSha256: z.string().regex(/^[a-f0-9]{64}$/) };
export const bridgeMessageSchema = z.object({
  ...messageFields, reference: z.object({ tool: z.literal(RESULT_READER), ...referenceFields }).strict().optional(),
}).strict();
// Tasks persisted before the tools were renamed name the earlier reader; they load under the current name.
export const persistedBridgeMessageSchema = z.object({
  ...messageFields,
  reference: z.object({ tool: z.enum([RESULT_READER, 'antigravity_read_result']).transform((): typeof RESULT_READER => RESULT_READER), ...referenceFields }).strict().optional(),
}).strict();
export type BridgeMessage = z.infer<typeof bridgeMessageSchema>;
export interface MessageLog { messages?: BridgeMessage[]; messageCursor?: number }

export function appendMessage(record: Pick<TaskRecord, 'taskId' | 'model'> & MessageLog,
  kind: BridgeMessage['kind'], source: BridgeMessage['source'], text: string, reference?: BridgeMessage['reference']): BridgeMessage {
  const sequence = (record.messageCursor ?? 0) + 1;
  const message = bridgeMessageSchema.parse({ messageId: randomUUID(), taskId: record.taskId, sequence, timestamp: new Date().toISOString(),
    kind, source, text: text.slice(0, MAX_MESSAGE_CHARS), model: record.model ?? null, ...(reference ? { reference } : {}) });
  record.messageCursor = sequence;
  record.messages = [...(record.messages ?? []), message].slice(-MAX_TASK_MESSAGES);
  return message;
}

export function readMessages(record: MessageLog, after = 0, limit = 25) {
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error('Invalid message cursor or page size');
  const retained = record.messages ?? [];
  const oldestAvailable = retained[0]?.sequence ?? (record.messageCursor ?? 0) + 1;
  const messages = retained.filter(message => message.sequence > after).slice(0, limit);
  return { messages, nextCursor: messages.at(-1)?.sequence ?? after, oldestAvailable, truncated: after < oldestAvailable - 1 };
}

// Only explicit public response envelopes qualify; arbitrary tool output is not a message.
export function extractAgentMessages(text: string): z.infer<typeof agentMessageInputSchema>[] {
  const messages: z.infer<typeof agentMessageInputSchema>[] = [];
  const bounded = text.slice(0, 1024 * 1024);
  for (const match of bounded.matchAll(/<black-gravity-message>([\s\S]*?)<\/black-gravity-message>/g)) {
    if (messages.length >= 1001) break;
    if (match[1]!.length > 4096) continue;
    try { const parsed = agentMessageInputSchema.safeParse(JSON.parse(match[1]!)); if (parsed.success) messages.push(parsed.data); }
    catch { /* malformed model output remains available as public history */ }
  }
  return messages;
}

export function clientTask(task: TaskRecord): TaskRecord | CompactTask {
  if (task.deliveryMode === 'messages') return compactTask(task);
  const { execution, agyProject, messages, messageCursor, inbox, dispatching, sourceMessage, peerRequests, peerRequestsTruncated, ...metadata } = task;
  void execution; void agyProject; void messages; void messageCursor; void inbox; void dispatching; void sourceMessage; void peerRequests; void peerRequestsTruncated;
  return metadata;
}

export function listedTask(task: TaskRecord, includedFileCount: number) {
  const delivered = clientTask(task);
  if (!('prompt' in delivered)) return delivered;
  const { prompt: _prompt, includedFiles: _includedFiles, tests, ...metadata } = delivered;
  const last = tests?.at(-1);
  return { ...metadata, includedFileCount, testCount: tests?.length ?? 0, lastTest: last ? {
    command: last.command, exitCode: last.exitCode, sha256: last.sha256, recordedAt: last.recordedAt,
    source: last.source, testTaskId: last.testTaskId, sandbox: last.sandbox,
  } : null };
}

export function resultReference(record: Pick<TaskRecord, 'taskId' | 'result'>): BridgeMessage['reference'] {
  return { tool: RESULT_READER, taskId: record.taskId,
    contentSha256: createHash('sha256').update(JSON.stringify(record.result ?? null)).digest('hex') };
}

export type CompactTask = Pick<TaskRecord, 'taskId' | 'workingDirectory' | 'status' | 'createdAt' | 'sessionId' | 'model' | 'effort' | 'mode' | 'role' | 'startedAt' | 'completedAt' | 'exitCode' | 'error' | 'tokenUsage' | 'integratedAt' | 'discardedAt' | 'deliveryMode' | 'continuationTaskId' | 'craftLoad'> & {
  providedSkillSummaries?: Array<{ name: string; sha256: string; fileCount: number }>;
  structuredResultSha256?: string;
  artifactCount?: number;
  group?: TaskRecord['group'];
  memory?: TaskRecord['memory'];
  agentPolicy?: TaskRecord['agentPolicy'];
  agentPolicyReceipt?: TaskRecord['agentPolicyReceipt'];
  deniedReads?: TaskRecord['deniedReads'];
  toolErrors?: TaskRecord['toolErrors'];
  openCodeCredentialCheck?: TaskRecord['openCodeCredentialCheck'];
};

export function compactTask(task: TaskRecord): CompactTask {
  const craftLoad = task.craftLoad && { ...task.craftLoad };
  if (craftLoad) delete craftLoad.listed;
  return { taskId: task.taskId, workingDirectory: task.workingDirectory, status: task.status, createdAt: task.createdAt,
    sessionId: task.sessionId, model: task.model, effort: task.effort, mode: task.mode, role: task.role, startedAt: task.startedAt, completedAt: task.completedAt,
    exitCode: task.exitCode, error: task.error, tokenUsage: task.tokenUsage,
    integratedAt: task.integratedAt, discardedAt: task.discardedAt, deliveryMode: task.deliveryMode,
    ...(task.group ? { group: structuredClone(task.group) } : {}),
    ...(task.memory !== undefined ? { memory: structuredClone(task.memory) } : {}),
    ...(task.agentPolicy ? { agentPolicy: task.agentPolicy, agentPolicyReceipt: task.agentPolicyReceipt } : {}),
    ...(task.deniedReads ? { deniedReads: task.deniedReads } : {}),
    ...(task.toolErrors ? { toolErrors: task.toolErrors } : {}),
    ...(task.openCodeCredentialCheck ? { openCodeCredentialCheck: task.openCodeCredentialCheck } : {}),
    ...(craftLoad ? { craftLoad } : {}),
    ...(task.providedSkills?.length ? { providedSkillSummaries: task.providedSkills.map(skill => ({ name: skill.name, sha256: skill.sha256, fileCount: skill.files.length })) } : {}),
    ...(task.continuationTaskId ? { continuationTaskId: task.continuationTaskId } : {}),
    ...(task.structuredResult ? { structuredResultSha256: task.structuredResult.sha256 } : {}),
    ...(task.artifacts !== undefined ? { artifactCount: task.artifacts.length } : {}) };
}
