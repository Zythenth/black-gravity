import { jointWaitTaskSchema } from './joint-wait.js';
import { peerReceiptsPageSchema, groupSummarySchema, groupAssignmentSchema } from './group-contract.js';
import { memorySummarySchema } from './project-memory.js';
import { memorySelectionSchema } from './memory-context.js';
import { z } from 'zod';
import { craftLoadSchema } from './craft.js';
import { resolvedAgentPolicySchema, nativeToolsSchema, mcpSelectionSchema, mcpCatalogToolSchema } from './agent-policy.js';
import { QUARANTINE_REASONS } from './state-store.js';
import { bridgeMessageSchema, deliveryModeSchema } from './messages.js';
import { stagedSkillsSchema } from './skills.js';
import { criterionSchema, reviewEvidenceSchema } from './verification.js';
import { plannerReportSchema, reviewerReportSchema, roleSchema, builtinRoleSchema, roleDefinitionSchema, effortSchema } from './roles.js';
import { usageCountersSchema } from './usage.js';
import { toolProfileSchema } from './tool-profiles.js';
import { handoffSchema } from './handoff.js';
import { openCodeCredentialCheckSchema } from './opencode-write-credentials.js';
import { comparisonSchema, comparisonFindingSchema } from './comparison.js';
import { sandboxPolicySchema, sandboxSelectionSchema } from './sandbox-policy.js';
import { TEST_EXECUTORS } from './config.js';
import { processContainerReceiptSchema } from './windows-processcontainer.js';
import { WAIT_MODES, WAIT_MODE_REASONS } from './wait-profiles.js';
import {
  CAPABILITY_OBSERVATIONS,
  CAPABILITY_SOURCES,
  REGISTRY_CAPABILITIES,
  type RegistryCapability,
} from './capability-registry.js';
import {
  IDENTITY_STATUSES,
  MODEL_ALIASES,
  RESOLUTION_STATUSES,
} from './model-resolution.js';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.string().uuid();
const count = z.number().int().nonnegative();
const deniedReadsSchema = z.object({
  total: count,
  items: z.array(z.object({
    toolName: z.string().max(128),
    path: z.string().max(1000).optional(),
    reason: z.string().max(500),
  }).strict()).max(50),
}).strict();
const timestamp = z.string().datetime();
const status = z.enum(['queued', 'starting', 'running', 'streaming', 'completed', 'failed', 'cancelled', 'timeout']);
const verificationStatus = z.enum(['passed', 'failed', 'unverified']);
const portableNodeIdentity = z.object({ buildId: z.string(), nodeVersion: z.string(), libuvVersion: z.string(), sha256: hash }).strict();
const antiAiCraftStatusSchema = z.object({
  enabled: z.literal(true),
  source: z.enum(['bundled', 'override']),
  ready: z.boolean(),
  revision: z.string().regex(/^[a-f0-9]{40}$/).optional(),
  version: z.string().optional(),
  manifestSha256: hash.optional(),
  expectedManifestSha256: hash.optional(),
  files: count.optional(),
  totalBytes: count.optional(),
  skills: z.array(z.string()).optional(),
  permanent: z.array(z.string()).optional(),
  optOutRejected: z.literal(true).optional(),
  migration: z.string().optional(),
  error: z.object({ code: z.string(), message: z.string() }).strict().optional(),
}).strict();
const testEvidenceObject = z.object({
  command: z.string(), exitCode: z.number().int().min(0).max(0xffffffff), output: z.string(), sha256: hash, beforeSha256: hash.optional(), recordedAt: timestamp,
  outputSha256: hash.optional(), outputOmitted: z.literal(true).optional(), inheritedFrom: id.optional(),
  source: z.enum(['client-reported', 'agy-tool', 'windows-executor', 'linux-executor']), treeSha256: hash.optional(), beforeTreeSha256: hash.optional(),
  executionError: z.string().optional(), truncated: z.boolean().optional(), attempt: count.optional(),
  testTaskId: id.optional(), sandbox: z.enum(['agy-native-requested', 'windows-lpac', 'windows-processcontainer', 'linux-bwrap']).optional(),
  sandboxSelection: sandboxSelectionSchema.optional(), sandboxPolicySha256: hash.optional(),
  portableNode: portableNodeIdentity.optional(),
  processContainer: processContainerReceiptSchema.optional(),
}).strict();
const omittedOutputConstraint = { allOf: [{ if: { required: ['outputOmitted'] },
  then: { properties: { output: { const: '' } }, required: ['outputSha256'] } }] };
export const testEvidenceSchema = testEvidenceObject
  .refine(value => !value.outputOmitted || (value.output === '' && value.outputSha256 !== undefined),
    'Omitted test output requires an empty output and outputSha256')
  .meta(omittedOutputConstraint);
const verification = z.object({
  sha256: hash, checkedAt: timestamp, status: verificationStatus,
  checks: z.array(z.object({ criterionId: z.string(), status: verificationStatus, observation: z.string() }).strict()),
  review: z.object({ source: z.literal('client-reported'), evidence: z.array(reviewEvidenceSchema) }).strict(),
  fileHashes: z.record(z.string(), hash.nullable()),
}).strict();
const tokenUsage = z.object({
  scope: z.literal('task'), source: z.enum(['session-total', 'session-delta', 'local-executor', 'unavailable']),
  counters: usageCountersSchema, available: z.boolean(), partial: z.boolean(), warnings: z.array(z.string()),
}).strict();
const report = z.discriminatedUnion('role', [
  z.object({ role: z.literal('planner'), source: z.literal('agy-reported'), data: plannerReportSchema }).strict(),
  z.object({ role: z.literal('reviewer'), source: z.enum(['agy-reported', 'opencode-reported']), data: reviewerReportSchema, citationsChecked: z.literal(true) }).strict(),
]);
export const taskRecordSchema = z.object({
  group: z.lazy(() => groupAssignmentSchema).optional(),
  memory: z.array(z.lazy(() => memorySummarySchema)).max(8).optional(),
  deliveryMode: deliveryModeSchema.optional(),
  providedSkills: stagedSkillsSchema.optional(),
  taskId: id, workingDirectory: z.string(), status, createdAt: timestamp,
  prompt: z.string().optional(), sessionId: z.string().optional(), pid: z.number().int().positive().optional(),
  model: z.string().optional(), startedAt: timestamp.optional(), completedAt: timestamp.optional(),
  exitCode: z.number().int().nullable().optional(), error: z.object({ code: z.string(), message: z.string() }).strict().optional(),
  usage: z.unknown().optional(), result: z.unknown().optional(), copyDirectory: z.string().optional(),
  includedFiles: z.array(z.string()).optional(), integratedAt: timestamp.optional(), discardedAt: timestamp.optional(),
  mode: z.enum(['write', 'read-only']).optional(), tests: z.array(testEvidenceSchema).optional(),
  acceptanceCriteria: z.array(criterionSchema).optional(), verification: verification.optional(), role: roleSchema.optional(),
  report: report.optional(), usageIsResume: z.boolean().optional(), usageBaseline: usageCountersSchema.optional(), tokenUsage: tokenUsage.optional(),
  usageProvenance: z.literal('local-executor').optional(), lastObservedCliUsage: usageCountersSchema.optional(),
  handoff: handoffSchema.optional(),
  comparison: comparisonSchema.optional(),
  roleDefinition: roleDefinitionSchema.optional(),
  continuationTaskId: id.optional(),
  parentTaskId: id.optional(),
  providedSkillSummaries: z.array(z.object({name: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/), fileCount: count}).strict()).max(8).optional(),
  effort: effortSchema.optional(),
  outputSchema: z.record(z.string(), z.unknown()).optional(),
  artifactPaths: z.array(z.string()).optional(),
  structuredResult: z.object({ value: z.unknown(), sha256: hash }).strict().optional(),
  artifacts: z.array(z.object({ path: z.string(), sha256: hash, bytes: count }).strict()).optional(),
  structuredResultSha256: hash.optional(),
  artifactCount: count.optional(),
  agentPolicy: resolvedAgentPolicySchema.optional(),
  agentPolicyReceipt: z.object({ sha256: hash, decisionCount: count, deniedCount: count, deniedReadCount: count.optional() }).strict().optional(),
  deniedReads: deniedReadsSchema.optional(),
  toolErrors: deniedReadsSchema.optional(),
  openCodeCredentialCheck: openCodeCredentialCheckSchema.optional(),
  processCleanup: z.object({ verified: z.boolean(), spawnedAt: timestamp, checkedAt: timestamp, remaining: count, containment: z.enum(['contained', 'tracked', 'none']).optional(), start: z.string().min(1).max(64).optional() }).strict().optional(),
  craft: z.object({ revision: z.string(), manifestSha256: hash, permanent: z.array(z.string()), catalog: z.array(z.string()) }).strict().optional(),
  craftLoad: craftLoadSchema.optional(),
}).strict();
const compactListedTaskSchema = taskRecordSchema.pick({
  taskId: true, workingDirectory: true, status: true, createdAt: true, sessionId: true, model: true, effort: true, mode: true, role: true,
  startedAt: true, completedAt: true, exitCode: true, error: true, tokenUsage: true, integratedAt: true, discardedAt: true, continuationTaskId: true,
  craftLoad: true, providedSkillSummaries: true, structuredResultSha256: true, artifactCount: true, group: true, memory: true, agentPolicy: true,
  agentPolicyReceipt: true, deniedReads: true, toolErrors: true, openCodeCredentialCheck: true,
}).extend({ deliveryMode: z.literal('messages') });
const listedTaskSchema = taskRecordSchema.omit({ prompt: true, includedFiles: true, tests: true }).extend({
  deliveryMode: z.literal('events').optional(), includedFileCount: count, testCount: count,
  lastTest: testEvidenceObject.pick({ command: true, exitCode: true, sha256: true, recordedAt: true, source: true, testTaskId: true, sandbox: true }).nullable(),
});
const taskListingStubSchema = taskRecordSchema.pick({ taskId: true, status: true, createdAt: true }).extend({ listingTruncated: z.literal(true) });
const waitCommandSchema = z.object({ argv: z.array(z.string().min(1)).min(5).max(37), sh: z.string().min(1), recommendedMode: z.enum(WAIT_MODES), reason: z.enum(WAIT_MODE_REASONS) }).strict();
const task = z.object({ task: taskRecordSchema }).strict();
const startedTask = z.object({ task: taskRecordSchema, waitCommand: waitCommandSchema.optional() }).strict();
const file = z.object({ status: z.enum(['A', 'M', 'D']), path: z.string() }).strict();
const fileSummary = file.extend({ insertions: count.nullable(), deletions: count.nullable(), binary: z.boolean() });
const previewShape = {
  files: z.array(file), fileSummaries: z.array(fileSummary),
  summary: z.object({ filesChanged: count, added: count, modified: count, deleted: count, insertions: count, deletions: count, binaryFiles: count }).strict(),
  patch: z.string(), sha256: hash, sourceDirectory: z.string(), copyDirectory: z.string(), encodingWarnings: z.array(z.string()).optional(),
};
const chunkShape = {
  text: z.string(), offset: count, length: count, totalLength: count, nextOffset: count,
  hasMore: z.boolean(), contentSha256: hash, offsetUnit: z.literal('utf16-code-units'),
};
const usageRow = z.object({ taskId: id, sessionId: z.string().nullable(), model: z.string().nullable(), status, ...tokenUsage.shape }).strict();
const sandboxPolicySnapshot = z.object({ version: z.literal(1), policy: sandboxPolicySchema, sha256: hash }).strict();
const capabilityObservation = z.enum(CAPABILITY_OBSERVATIONS);
const capabilitySource = z.enum(CAPABILITY_SOURCES);
const capabilityEntry = z.object({ status: capabilityObservation, source: capabilitySource, detail: z.string() }).strict();
const editToolRestriction = z.object({
  tool: z.string(), restriction: z.string(), status: capabilityObservation,
  source: z.literal('recorded'), verifiedVersions: z.array(z.string()), bridgeMitigation: z.string(),
}).strict();
const registryCapabilitiesSchema = z.object(
  Object.fromEntries(REGISTRY_CAPABILITIES.map(key => [key, capabilityEntry])) as Record<RegistryCapability, typeof capabilityEntry>,
).strict();
const cliCapabilityRecord = z.object({
  cli: z.literal('agy'), adapterId: z.string(), adapterVersion: z.string(),
  installed: z.boolean(), version: z.string().nullable(), platform: z.string(), arch: z.string(),
  queriedWith: z.array(z.string()), capabilities: registryCapabilitiesSchema,
  effectiveModel: capabilityEntry, editToolRestrictions: z.array(editToolRestriction),
  error: z.string().optional(),
}).strict();
const modelResolutionSchema = z.object({
  alias: z.enum(MODEL_ALIASES),
  requestedEffort: effortSchema,
  status: z.enum(RESOLUTION_STATUSES),
  modelId: z.string().nullable(),
  candidates: z.array(z.string()),
  availableEfforts: z.array(effortSchema),
  effortEncoding: z.literal('model-id-suffix'),
  detail: z.string(),
  identity: z.object({
    model: z.enum(IDENTITY_STATUSES),
    effort: z.enum(IDENTITY_STATUSES),
    detail: z.string(),
  }).strict(),
  errorCode: z.string().optional(),
}).strict();

const quarantinedTaskSchema = z.object({
  taskId: id,
  reason: z.enum(QUARANTINE_REASONS),
}).strict();

const executorStatusSchema = z.object({
  provider: z.string(),
  adapterId: z.string().optional(),
  adapterVersion: z.string().optional(),
  primary: z.boolean(),
  available: z.boolean(),
  reason: z.string().optional(),
  version: z.string().optional(),
}).strict();

const executionCapabilitySupport = z.enum(['supported', 'unsupported', 'unknown']);
const executionCapabilitiesSchema = z.object({
  read: executionCapabilitySupport.optional(),
  write: executionCapabilitySupport.optional(),
  sandbox: executionCapabilitySupport.optional(),
  network: executionCapabilitySupport.optional(),
  skills: executionCapabilitySupport.optional(),
  resources: executionCapabilitySupport.optional(),
  structuredOutput: executionCapabilitySupport.optional(),
  cancel: executionCapabilitySupport.optional(),
  resume: executionCapabilitySupport.optional(),
  observableUsage: executionCapabilitySupport.optional(),
  modelList: executionCapabilitySupport.optional(),
}).strict();

export const successOutputSchemas = {
  black_gravity_wait_many: z.object({ ready: z.boolean(), timedOut: z.boolean(), hasMoreMessages: z.boolean(), tasks: z.array(jointWaitTaskSchema).max(32), waitCommand: waitCommandSchema.optional() }).strict(),
  black_gravity_workflow_result: z.object({ groupId: id, finalNode: z.string(), taskId: id, outputSha256: hash, summary: z.string().max(2000).optional(),
    reference: z.object({ tool: z.literal('black_gravity_read_result'), taskId: id, contentSha256: hash }).strict() }).strict(),
  black_gravity_peer_receipts: peerReceiptsPageSchema,
  black_gravity_group_create: z.object({ group: groupSummarySchema }).strict(),
  black_gravity_group_start: z.object({ group: groupSummarySchema, waitCommand: waitCommandSchema.optional() }).strict(),
  black_gravity_group_status: z.object({ group: groupSummarySchema }).strict(),
  black_gravity_groups: z.object({ groups: z.array(groupSummarySchema).max(100) }).strict(),
  black_gravity_group_wait: z.object({ group: groupSummarySchema, ready: z.boolean(), timedOut: z.boolean(), hasMoreMessages: z.boolean(), tasks: z.array(jointWaitTaskSchema).max(32) }).strict(),
  black_gravity_group_cancel: z.object({ group: groupSummarySchema }).strict(),
  black_gravity_memory_list: z.object({ memories: z.array(memorySummarySchema), limits: z.object({ maxEntries: count, maxBytes: count, maxEntryBytes: count }).strict() }).strict(),
  black_gravity_memory_read: z.object({ memory: memorySummarySchema, ...chunkShape }).strict(),
  black_gravity_memory_write: z.object({ memory: memorySummarySchema }).strict(),
  black_gravity_memory_remove: z.object({ removed: z.literal(true) }).strict(),
  black_gravity_health: z.object({
    toolProfile: toolProfileSchema.optional(),
    approvalMode: z.enum(['auto', 'ask']).optional(),
    configurationIssues: z.array(z.object({ variable: z.string(), index: count.optional(), reason: z.enum(['invalid-json', 'not-a-list', 'too-many-entries', 'not-a-string', 'not-absolute', 'not-found', 'access-denied', 'not-a-directory', 'volume-root', 'unresolvable', 'not-an-object', 'legacy-format', 'invalid-format', 'invalid-name', 'forbidden-name', 'invalid-pattern', 'invalid-entry', 'duplicate', 'too-large', 'unsafe-file', 'link', 'not-directory', 'unusable', 'opt-out-unsupported', 'legacy-state-busy', 'legacy-state-conflict', 'legacy-state-migration-failed']) }).strict()).optional(),
    maintenanceIssues: z.array(z.object({ operation: z.literal('copy-cleanup'), code: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/), since: z.string(), failures: count }).strict()).optional(),
    quarantinedTasks: z.array(quarantinedTaskSchema).optional(),
    installed: z.boolean(), path: z.string(), version: z.string().optional(), authenticated: z.boolean().nullable(),
    capabilities: z.object({
      structuredOutput: z.boolean(), streaming: z.boolean(), sandbox: z.boolean(), readOnlyMode: z.boolean(),
      models: z.boolean(), modelSelection: z.boolean(), resume: z.boolean(), sessionsList: z.boolean(), cancel: z.boolean(),
    }).strict(), error: z.string().optional(),
    integrationApproval: z.object({
      available: z.boolean(),
      mode: z.enum(['auto', 'ask']).optional(),
      method: z.enum(['automatic', 'mcp-form-elicitation', 'project-preauthorization-or-mcp-form']),
      preauthorizedProjectCount: count.optional(),
    }).strict(),
    bridgeLimitations: z.object({
      interactiveReplies: z.object({ available: z.literal(false), reason: z.string() }).strict(),
      preflightTokenCount: z.object({ available: z.literal(false), exactTokens: z.null(), reason: z.string() }).strict(),
    }).strict().optional(),
    windowsRuntime: z.object({ requestedMode: z.enum(['system', 'portable']), supported: z.boolean(), ready: z.boolean(), buildId: z.string(),
      nodeVersion: z.string(), libuvVersion: z.string(), sha256: hash.nullable(), error: z.object({ code: z.string(), message: z.string() }).strict().optional() }).strict().optional(),
    testExecutor: z.object({
      selected: z.enum(TEST_EXECUTORS),
      explicit: z.boolean(),
      linuxBwrap: z.object({
        available: z.boolean(),
        path: z.string().optional(),
        version: z.string().optional(),
        code: z.string().optional(),
        reason: z.string().optional(),
      }).strict().optional(),
    }).strict().optional(),
    antiAiCraft: antiAiCraftStatusSchema.optional(),
    executors: z.array(executorStatusSchema).optional(),
    waitCommand: waitCommandSchema.optional(),
  }).strict(),
  black_gravity_list_models: z.object({ models: z.array(z.object({ id: z.string(), name: z.string() }).strict()) }).strict(),
  black_gravity_capabilities: z.object({
    clis: z.array(cliCapabilityRecord),
    executors: z.array(executorStatusSchema.extend({ capabilities: executionCapabilitiesSchema }).strict()).optional(),
  }).strict(),
  black_gravity_resolve_model: z.object({ resolution: modelResolutionSchema }).strict(),
  black_gravity_get_agent_policy: z.object({ allowedTools: nativeToolsSchema, mcpServers: z.array(z.object({ id: z.string(), description: z.string().nullable(), nativeServerName: z.string(), tools: z.array(mcpCatalogToolSchema) }).strict()).max(20) }).strict(),
  black_gravity_get_model: z.object({ model: z.string().nullable(), provider: z.string().optional() }).strict(),
  black_gravity_get_sandbox_policy: sandboxPolicySnapshot,
  black_gravity_roles: z.object({ roles: z.array(z.object({ name: roleSchema, baseRole: builtinRoleSchema,
    description: z.string().nullable(), custom: z.boolean(), instructionChars: count,
    defaultModel: z.string().nullable().optional(), defaultEffort: effortSchema.optional(),
    defaultTimeoutSeconds: z.number().int().min(1).max(86400).optional(), defaultDeliveryMode: deliveryModeSchema.optional(),
    defaultIncludePaths: z.array(z.string()).optional(), defaultArtifactPaths: z.array(z.string()).optional(),
    defaultSkillSummaries: z.array(z.object({ name: z.string(), sha256: hash, resourceCount: count }).strict()).optional(),
    defaultMemory: z.lazy(() => memorySelectionSchema).optional(),
    defaultAllowedTools: nativeToolsSchema.optional(), defaultMcpServers: mcpSelectionSchema.optional(),
    outputSchemaSha256: hash.optional() }).strict()) }).strict(),
  black_gravity_set_model: z.object({ model: z.string().nullable(), provider: z.string().optional() }).strict(),
  black_gravity_set_sandbox_policy: sandboxPolicySnapshot,
  black_gravity_usage: z.object({
    scope: z.literal('retained-tasks'), taskCount: count, measuredTaskCount: count, counters: usageCountersSchema, byTask: z.array(usageRow),
    byModel: z.array(z.object({ model: z.string().nullable(), taskCount: count, counters: usageCountersSchema }).strict()),
    bySession: z.array(z.object({ sessionId: z.string(), taskCount: count, counters: usageCountersSchema, observedCumulative: usageCountersSchema.nullable() }).strict()),
  }).strict(),
  black_gravity_list_project_files: z.object({ files: z.array(z.string()) }).strict(),
  black_gravity_run: startedTask,
  black_gravity_dispatch: z.object({ task: taskRecordSchema, executor: z.object({ provider: z.string(), adapterId: z.string(), adapterVersion: z.string() }).strict(), waitCommand: waitCommandSchema.optional() }).strict(),
  black_gravity_resume: startedTask,
  black_gravity_handoff: startedTask,
  black_gravity_context: z.object({ taskId: id, treeSha256: hash, role: roleSchema, report: report.nullable(), handoff: handoffSchema.nullable(),
    acceptanceCriteria: z.array(criterionSchema), includedFiles: z.array(z.string()) }).strict(),
  black_gravity_compare: z.object({ comparisonId: id, taskIds: z.array(id), models: comparisonSchema.shape.models,
    startErrors: comparisonSchema.shape.startErrors, waitCommand: waitCommandSchema.optional() }).strict(),
  black_gravity_comparison: comparisonSchema.extend({
    ready: z.boolean(), complete: z.boolean(), missingModels: z.array(z.string()), contextStale: z.boolean(),
    opinions: z.array(z.object({ taskId: id, model: z.string(), status, contextMatches: z.boolean().nullable(), report: report.nullable(),
      error: z.object({ code: z.string(), message: z.string() }).strict().nullable(), tokenUsage: tokenUsage.optional() }).strict()),
    findings: z.array(comparisonFindingSchema), warnings: z.array(z.string()),
  }).strict(),
  black_gravity_preview: z.object({
    ...previewShape, patch: z.string().optional(), patchLength: count,
    tests: z.array(testEvidenceSchema.safeExtend({ stale: z.boolean() }).meta(omittedOutputConstraint)),
    verification: verification.extend({ stale: z.boolean() }).nullable(),
  }).strict(),
  black_gravity_read_patch: z.object({ taskId: id, sha256: hash, path: z.string().nullable(), ...chunkShape }).strict(),
  black_gravity_read_result: z.object({
    ready: z.boolean(), taskId: id, status,
    text: z.string().optional(), offset: count.optional(), length: count.optional(), totalLength: count.optional(),
    nextOffset: count.optional(), hasMore: z.boolean().optional(), contentSha256: hash.optional(), offsetUnit: z.literal('utf16-code-units').optional(),
  }).strict().refine(value => !value.ready || Object.keys(chunkShape).every(key => value[key as keyof typeof value] !== undefined), 'Ready results require all chunk fields')
    .meta({ allOf: [{ if: { properties: { ready: { const: true } }, required: ['ready'] }, then: { required: Object.keys(chunkShape) } }] }),
  black_gravity_verify: verification,
  black_gravity_test: task,
  black_gravity_record_test: testEvidenceSchema,
  black_gravity_integrate: z.object({ ...previewShape, restoredByteOrderMarks: z.array(z.string()).optional(), leftoverFiles: z.array(z.string()).optional() }).strict(),
  black_gravity_discard: task,
  black_gravity_cleanup: z.object({
    discardedTaskIds: z.array(id),
    sizeRetention: z.object({ limitBytes: z.number().int(), retainedBytes: z.number().int(), discardedTaskIds: z.array(id) }).strict().optional(),
    removedOrphans: z.object({
      archives: z.array(id), receipts: z.array(z.string()), openCodeData: z.array(z.string()),
      count: z.number().int(), bytes: z.number().int(),
    }).strict().optional(),
    legacyOpenCodeTaskIds: z.array(id).optional(),
    removedTemporaryDirectories: z.array(z.string()).optional(),
  }).strict(),
  black_gravity_status: task,
  black_gravity_tasks: z.object({
    tasks: z.array(z.union([listedTaskSchema, compactListedTaskSchema, taskListingStubSchema])).max(50),
    quarantinedTasks: z.array(quarantinedTaskSchema),
    page: z.object({ limit: z.number().int().min(1).max(50), nextCursor: z.string().nullable(), totalTasks: count, quarantinedTotal: count }).strict(),
  }).strict(),
  black_gravity_events: z.object({
    events: z.array(z.object({ taskId: id, sequence: z.number().int().positive(), timestamp, type: z.string(), data: z.unknown(), raw: z.unknown().optional() }).strict()),
    nextCursor: count, oldestAvailable: z.number().int().positive(), truncated: z.boolean(),
  }).strict(),
  black_gravity_result: z.object({
    task: taskRecordSchema, ready: z.boolean(), resultAvailable: z.boolean().optional(), reportAvailable: z.boolean().optional(), includedFileCount: count.optional(),
    handoffAvailable: z.boolean().optional(), roleDefinitionAvailable: z.boolean().optional(),
    structuredResultAvailable: z.boolean().optional(), artifactCount: count.optional(),
  }).strict(),
  black_gravity_wait: z.object({
    taskId: id, status, ready: z.boolean(), timedOut: z.boolean(), tokenUsage: tokenUsage.optional(),
    deliveryMode: deliveryModeSchema.optional(), cursorReset: z.boolean().optional(), messages: z.array(bridgeMessageSchema).max(50).optional(),
    events: z.array(z.object({ taskId: id, sequence: z.number().int().positive(), timestamp, type: z.string(), data: z.unknown(), raw: z.unknown().optional() }).strict()).optional(),
    continuationTaskId: id.optional(), continuationPending: z.boolean().optional(),
    nextCursor: count, oldestAvailable: z.number().int().positive(), truncated: z.boolean(),
  }).strict().refine(value => value.deliveryMode === 'messages' ? Array.isArray(value.messages) && value.events === undefined : Array.isArray(value.events) && value.messages === undefined, 'Delivery mode must match its payload')
    .meta({ anyOf: [{ properties: { deliveryMode: { const: 'messages' } }, required: ['deliveryMode', 'messages'], not: { required: ['events'] } },
      { properties: { deliveryMode: { const: 'events' } }, required: ['events'], not: { required: ['messages'] } }] }),
  black_gravity_set_delivery_mode: z.object({ taskId: id, deliveryMode: deliveryModeSchema }).strict(),
  black_gravity_cancel: task,
  black_gravity_sessions: z.object({ sessions: z.array(z.object({ sessionId: z.string(), taskIds: z.array(id) }).strict()), scope: z.literal('local bridge state') }).strict(),
  black_gravity_send_message: z.object({
    receipt: z.object({
      messageId: id,
      taskId: id,
      state: z.enum(['queued', 'sent', 'failed', 'cancelled']),
      continuationTaskId: id.optional(),
      error: z.object({ code: z.string(), message: z.string() }).strict().optional(),
    }).strict(),
  }).strict(),
  black_gravity_read_structured_result: z.object({
    taskId: id, ...chunkShape,
  }).strict(),
  black_gravity_artifacts: z.object({
    taskId: id,
    artifacts: z.array(z.object({
      path: z.string(),
      sha256: hash,
      bytes: count,
    }).strict()),
  }).strict(),
  black_gravity_read_artifact: z.object({
    taskId: id,
    path: z.string(),
    sha256: hash,
    bytes: count,
    offset: count,
    nextOffset: count,
    hasMore: z.boolean(),
    encoding: z.literal('base64'),
    content: z.string(),
    offsetUnit: z.literal('bytes'),
  }).strict(),
};

const errorResponse = z.object({ error: z.object({ code: z.string(), message: z.string() }).strict() }).strict();
function withError(schema: z.ZodObject) {
  const error = schema.shape.error ? z.union([schema.shape.error, errorResponse.shape.error]) : errorResponse.shape.error;
  return z.object(schema.shape).partial().extend({ error: error.optional() }).strict().superRefine((value, context) => {
    const checked = (typeof value.error === 'object' && value.error !== null ? errorResponse : schema).safeParse(value);
    if (!checked.success) context.addIssue({ code: 'custom', message: 'Response must match the success or error contract' });
  }).meta({ anyOf: [z.toJSONSchema(schema), z.toJSONSchema(errorResponse)] });
}
export const outputSchemas = Object.fromEntries(Object.entries(successOutputSchemas).map(([name, schema]) => [name, withError(schema)])) as
  Record<keyof typeof successOutputSchemas, ReturnType<typeof withError>>;
