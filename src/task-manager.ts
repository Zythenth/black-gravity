import { checkDiskSpace, openCodePreparationBytes } from './disk-space.js';
import { type WorkflowHook, type WorkflowCheckpoint, type WorkflowInput } from './workflows.js';
import { observeGroupBudget, requireGroupBudget } from './group-budget.js';
import { extractPeerMessages, peerOriginSchema, peerContextSchema, isPeerRouteAllowed, type PeerOrigin } from './peer-messages.js';
import { GroupStore } from './group-store.js';
import { jointWaitPage, waitTargetsSchema } from './joint-wait.js';
import { groupAdmissionSchema, type GroupAdmission, type PeerDeliveryEvent } from './group-contract.js';
import { GroupManager } from './group-manager.js';
import { ProjectMemoryStore, type MemorySnapshot } from './project-memory.js';
import { memorySelectionSchema, memorySnapshotsSchema, summarizeMemory } from './memory-context.js';
import { validateProjectRoot, listProjectFiles, ManagedCopyMissingError } from './isolation.js';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { lstat, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { z } from 'zod';
import { AgyProjectStore, planAgyProjectLaunch, verifyAgyProjectCreation, verifyAgyProjectPostLaunch, type AgyProjectBinding } from './agy-projects.js';
import { discardExecutionPolicy, EXECUTION_POLICY_PATHS, readExecutionPolicyReceipt, readReceiptEditsSync, removeMcpConfigWitness, removeStagedExecutionPolicyHelpers, type ReceiptEdit } from './execution-policy.js';
import { agentPolicySelectionSchema, resolveAgentPolicy, type ResolvedAgentPolicy } from './agent-policy.js';
import { integrationPreauthorized, type IntegrationApproval } from './integration-policy.js';
import { type ChildProcessWithoutNullStreams } from 'node:child_process';
import { appendMessage, deliveryModeSchema, extractAgentMessages, listedTask, readMessages, resultReference, type DeliveryMode } from './messages.js';
import { CliAdapter, handoffContext, taskPrompt, type Model } from './cli-adapter.js';
import { AgyExecutionAdapter, MAX_DENIED_READS, type AgyExecutionHooks, type AgyExecutionResult } from './agy-execution-adapter.js';
import { OpenCodeExecutionAdapter, type OpenCodeExecutionContext, type OpenCodeExecutionResult } from './opencode-execution-adapter.js';
import { assertOpenCodeDataLayout, legacyOpenCodeDataDirectory, openCodeRuntimeDataPath, OPENCODE_WRITE_RUNTIME_CLEANUP_FAILED, removeOpenCodeWriteOverlay, type OpenCodeWriteRuntime } from './opencode-write-sandbox.js';
import { declaredProcessContainment, isCapabilitySupported, type ExecutionAdapter, type ExecutionAdapterIdentity, type ExecutionCapabilities, type ExecutionIdentity, type ExecutionRequest, type ExecutionResult, type ProcessContainment, type ProcessLaunch } from './execution-contract.js';
import { terminateSubprocess, redactDiagnostic, redactionContextDigest, containsCredential } from './subprocess.js';
import { currentTaskOwner, launchEndedByReboot, readBootId, reconcileLaunchIdentity, recordedProcessStart, sameTaskOwner, taskOwnerDiagnostic, taskOwnerExitProven, type ProcessCleanupReason, type TaskOwner } from './process-tree.js';
import { sanitizePayload } from './payload-safety.js';
import { providedSkillBytes, providedSkillsSchema, MAX_TOTAL_BUNDLES_BYTES, verifyProvidedSkills, type StagedSkill } from './skills.js';
import { prepareCraft, mergePermanentSkills, verifyCraftSelection, craftStatus, CRAFT_REQUIRED_MESSAGE, PERMANENT_SKILLS, type CraftStatus } from './craft.js';
import { convertCrlfToLf, listCopyFiles, normalizeEditedLineEndings, planLineEndings, restoreByteOrderMarks, restoreCrlfLineEndings, type LineEndingStyle } from './line-endings.js';
import { assertForbiddenDirectoriesUsable, assertSecretExclusionsUsable, assertAgyPathUsable, assertWindowsNodeCacheDirectoryUsable, assertAntiAiCraftDirectoryUsable, type Config, type ApprovalMode, type ConfigurationIssue, type ConfigurationIssueReason, type TestExecutor } from './config.js';
import { EventStore } from './event-store.js';
import { ancestorDirectories, assertManagedCopyPresent, assertTextIsUtf8, checkFenceMarker, createProjectCopy, handoffProjectExecutionPolicyWithProvenMcpConfig, stageProjectExecutionPolicy, verifyManagedCopy, discardProjectCopy, fingerprintProjectCopy, snapshotCopyFiles, snapshotReadOnlyCopy, integrateProjectCopy, previewProjectCopy, readProjectPatch, verifyReadOnlyCopy, editableCopyFiles, validRelative, writeLineEndingConversions, readLineEndingConversions, readLineEndingConversionsMarker, clearLineEndingConversions, readProcessCleanupMarkerSync, upsertProcessCleanupMarkerEntrySync, removeProcessCleanupMarkerEntrySync, removeProcessCleanupMarkerEntriesSync, inspectOpenCodeWriteIdentity, type ChangePreview, type ProcessCleanupMarker, type ProcessCleanupMarkerEntry, type ProjectCopy } from './isolation.js';
import { assertNoLinkAncestrySync, canonicalWorkspacePaths, invalidateWorkspaceOccupant, isOwnedWorkspacePath, legacyWorkspaceCopyPath, readWorkspaceMetadata, verifyFixedWorkspaceLpacPermissions, workspaceCopyLockPath, workspaceDirectoryPresent, workspaceKey, writeWorkspaceMetadata, TASK_ARCHIVES_DIR_NAME, WORKSPACE_META_FILE_NAME, type WorkspaceMetadata } from './workspace-paths.js';
import { archiveDirectoryFor, archiveTaskCheckpoint, checkpointStoragePaths, hasTaskArchive, loadTaskArchiveManifest, loadVerifiedTaskArchive, previewFromArchive, readArtifactFromArchive, readPatchFromArchive, removeTaskArchive, restoreTaskCheckpointIntoWorkspace, verifyCriteriaFromArchive, type TaskArchiveManifest, type VerifiedTaskArchive } from './workspace-archive.js';
import { AGENT_GUARD_PATHS, assertNoAgentConfigInCopy, ensureAgentGuard } from './agent-config.js';
import { BridgeError, OPENCODE_WRITE_DATA_DIRECTORY, type DeniedReads, type ResumeContext, type RunOptions, type TaskRecord, type CallerInboxItem, type CallerMessageReceipt, type TestEvidence } from './types.js';
import { validatePrompt, validateRuntimeCacheSeparation, validateWorkingDirectory, validateStateSeparation } from './validation.js';
import { copyIdentity, copyLockName, processAlive, StateLockContention, StateLockUnverified, StateStore, StateStoreLinkError, stateDirectoryProblem, taskOwnerSchema, type BwrapInventoryMemory, type QuarantineReason, type QuarantinedSnapshot } from './state-store.js';
import { criteriaSchema, verifyCriteria, type AcceptanceCriterion, type ReviewEvidence } from './verification.js';
import { prepareNativeTest, readNativeReceipt, readNativeSandboxError, testCommandSchema, type LocalNativeTestRequest, type LocalTestBackend, type NativeTestReceipt, type TestCommand } from './native-tests.js';
import { textChunk } from './chunks.js';
import { roleSchema, validateRoleReport, resolveRole, listRoles, applyRoleDefaults, effortSchema, type Effort } from './roles.js';
import { aggregateUsage, normalizeUsage, taskTokenUsage } from './usage.js';
import { profileReadOnly } from './tool-profiles.js';
import { setTimeout as delay } from 'node:timers/promises';
import { validateOutputSchema, validateStructuredResult } from './structured-results.js';
import { artifactPathsSchema, collectArtifacts, readArtifact } from './artifacts.js';
import type { BridgeEvent } from './types.js';
import { decisionsSchema, handoffSchema } from './handoff.js';
import { comparisonModelsSchema, compareFindings, type Comparison } from './comparison.js';
import { normalizeSandboxPolicy, resolveSandboxSelection, sandboxPolicyDigest, type SandboxPolicySnapshot } from './sandbox-policy.js';
import { assertNoPendingMcpCustodyForCopy, executeWindowsTest, hasPendingWindowsExecutionLeases, recoverWindowsExecutions, type WindowsExecution } from './windows-executor.js';
import { assertProcessContainerSelection, confirmProcessContainerExit, processContainerExecutor, processContainerStartSkewMs, processContainerTimeoutGraceMs, recoverProcessContainer } from './windows-processcontainer.js';
import { BwrapMountHistory, verifyBwrapMounts } from './bwrap-mount-trust.js';
import { BWRAP_EXCLUSIONS_REASON, LINUX_BWRAP_EXCLUSIONS_UNVERIFIED, canonicalBwrapExclusions, detectBubblewrap, executeLinuxTest, type BubblewrapDetection, type LinuxExecution } from './linux-executor.js';
import { portableNodeStatus, type PortableNodeStatus } from './portable-node.js';
import { classifyInitModel, evaluateModelProof } from './model-resolution.js';
import { hasLinuxMountAlias, isInside, removeAbandonedTempDirectories } from './temporary-directories.js';

const RESTORE_LIMITS = { maxDepth: 256, maxNodes: 5_000_000 };
const RESUME_GUIDANCE = 'Pass the taskId of the task to continue, or a sessionId obtained from black_gravity_status';
const RESUME_REFUSED = `Resume requires a completed, non-integrated task in this project. ${RESUME_GUIDANCE}`;
const executionReceiptsDirectory = 'execution-receipts';
const openCodeDataKey = /^(copy-[a-f0-9]{64})(?:-[a-f0-9-]{36})?$/;
type DiscardReason = 'cap' | 'time' | 'size';
type OrphanRemoval = { archives: string[]; receipts: string[]; openCodeData: string[]; count: number; bytes: number };
interface CleanupResult {
  discardedTaskIds: string[];
  sizeRetention?: { limitBytes: number; retainedBytes: number; discardedTaskIds: string[] };
  removedOrphans?: OrphanRemoval;
  legacyOpenCodeTaskIds?: string[];
  removedTemporaryDirectories?: string[];
}

async function retainedBytes(target: string): Promise<number> {
  const stat = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!stat || stat.isSymbolicLink()) return 0;
  if (!stat.isDirectory()) return stat.isFile() ? stat.size : 0;
  let bytes = 0;
  const entries = await readdir(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || (error.code === 'EACCES' && (stat.mode & 0o777) === 0)) return [];
    throw error;
  });
  for (const name of entries) bytes += await retainedBytes(path.join(target, name));
  return bytes;
}
const localTestBackendInfo = {
  'windows-lpac': { label: 'Windows', source: 'windows-executor', failure: 'WINDOWS_EXECUTION_UNVERIFIED' },
  'windows-processcontainer': { label: 'Windows ProcessContainer', source: 'windows-executor', failure: 'TEST_EXECUTION_UNVERIFIED' },
  'linux-bwrap': { label: 'Linux', source: 'linux-executor', failure: 'LINUX_EXECUTION_UNVERIFIED' },
} as const satisfies Record<LocalTestBackend, { label: string; source: TestEvidence['source']; failure: string }>;

function isLocalTestBackend(value: unknown): value is LocalTestBackend {
  return typeof value === 'string' && Object.hasOwn(localTestBackendInfo, value);
}

function inheritedTestSummaries(tests: TestEvidence[] | undefined, taskId: string): TestEvidence[] | undefined {
  return tests?.slice(-20).map<TestEvidence>(({
    command, exitCode, sha256, beforeSha256, treeSha256, beforeTreeSha256, executionError, truncated, attempt,
    source, recordedAt, testTaskId, sandbox, sandboxSelection, sandboxPolicySha256, portableNode,
    output, outputOmitted, outputSha256, inheritedFrom,
  }) => ({
    command, exitCode, sha256, beforeSha256, treeSha256, beforeTreeSha256, executionError, truncated, attempt,
    source, recordedAt, testTaskId, sandbox, sandboxSelection, sandboxPolicySha256, portableNode,
    output: '', outputOmitted: true,
    outputSha256: outputOmitted ? outputSha256 : createHash('sha256').update(output).digest('hex'),
    inheritedFrom: outputOmitted ? inheritedFrom ?? taskId : taskId,
  }));
}

export const MAX_TASK_LIST_CURSOR_LENGTH = 512;
const taskListCursorSchema = z.strictObject({ v: z.literal(1), createdAt: z.string().datetime({ precision: 3 }), taskId: z.string().uuid() });
type TaskListKey = Omit<z.infer<typeof taskListCursorSchema>, 'v'>;
type TaskListStub = Pick<TaskRecord, 'taskId' | 'status' | 'createdAt'> & { listingTruncated: true };
interface TaskListPage {
  tasks: Array<ReturnType<typeof listedTask> | TaskListStub>;
  quarantinedTasks: Array<{ taskId: string; reason: QuarantineReason }>;
  page: { limit: number; nextCursor: string | null; totalTasks: number; quarantinedTotal: number };
}

function compareTaskListKeys(a: TaskListKey, b: TaskListKey): number {
  if (a.createdAt !== b.createdAt) return a.createdAt > b.createdAt ? -1 : 1;
  return a.taskId === b.taskId ? 0 : a.taskId > b.taskId ? -1 : 1;
}

function encodeTaskListCursor({ createdAt, taskId }: TaskListKey): string {
  return Buffer.from(JSON.stringify({ v: 1, createdAt, taskId })).toString('base64url');
}

function decodeTaskListCursor(cursor: string): TaskListKey {
  if (cursor.length <= MAX_TASK_LIST_CURSOR_LENGTH && /^[A-Za-z0-9_-]+$/.test(cursor)) {
    const decoded = Buffer.from(cursor, 'base64url');
    let value: unknown;
    try { value = JSON.parse(decoded.toString('utf8')); }
    catch { /* Invalid cursor JSON is reported with the same public error as invalid keys. */ }
    const key = taskListCursorSchema.safeParse(value);
    if (key.success && encodeTaskListCursor(key.data) === cursor) return key.data;
  }
  throw new BridgeError('INVALID_CURSOR', 'Use page.nextCursor from black_gravity_tasks or omit cursor to start a new listing.');
}

export interface MaintenanceIssue { operation: 'copy-cleanup'; code: string; since: string; failures: number }

export interface ExecutorRegistration {
  provider: string;
  adapter?: ExecutionAdapter;
  unavailableReason?: string;
}

export interface ExecutorStatusEntry {
  provider: string;
  adapterId?: string;
  adapterVersion?: string;
  primary: boolean;
  available: boolean;
  reason?: string;
  version?: string;
}

export interface ExecutorCapabilitiesEntry extends ExecutorStatusEntry {
  capabilities: ExecutionCapabilities;
}

interface RegisteredExecutor {
  provider: string;
  primary: boolean;
  adapter?: ExecutionAdapter;
  unavailableReason?: string;
}

function formatExecutorFailure(error: unknown): string {
  if (error instanceof BridgeError) {
    return `${error.code}: ${redactDiagnostic(error.message)}`;
  }
  const rawCode = typeof (error as { code?: unknown })?.code === 'string'
    ? (error as { code: string }).code
    : 'EXECUTOR_UNAVAILABLE';
  const rawMessage = error instanceof Error ? error.message : String(error);
  return `${rawCode}: ${redactDiagnostic(rawMessage)}`;
}

function maintenanceErrorCode(error: unknown): string {
  const candidate = error instanceof BridgeError
    ? error.code
    : (typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : undefined);
  return typeof candidate === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(candidate) ? candidate : 'UNEXPECTED_ERROR';
}

interface InternalTask extends TaskOwner { publicResponses?: Map<number, string>; messageKeys?: Set<string>; responseChars?: number; messageBufferLimited?: boolean; messageLimitReported?: boolean; record: TaskRecord; owned?: boolean; archiveAttempted?: boolean; workspacePrepared?: boolean; project?: ProjectCopy; releaseProject?: () => void; completion?: Promise<void>; child?: ChildProcessWithoutNullStreams; nativeAbort?: AbortController; executionAbort?: AbortController; timer?: NodeJS.Timeout; termination?: 'cancelled' | 'timeout'; editReceipts?: { offset: number; pending: Map<string, ReceiptEdit[]>; ambiguous: Set<string> }; nativeTest?: { nonce: string; commandLine: string; attempts: Array<{ receipt: NativeTestReceipt; output: string }>; steps: Set<number>; failure?: BridgeError };
  options: RunOptions & { processContainerSpawnedAt?: string };
  pendingOpenCodeEffort?: Effort;
  bwrapExcludedDirectories?: readonly string[];
  bwrapMountHistory?: BwrapMountHistory;
  linuxAutoFallback?: { exclusions: readonly string[]; history: BwrapMountHistory };
  unpublished?: true;
}
// Only an orderly shutdown in this process can attest to a closed manager without a process exit.
const closedTaskOwners = new Set<string>();
// An executor can report success before the bridge finishes its own verification.
function hasCompletionEvidence(record: TaskRecord): boolean {
  return record.result != null && record.exitCode === 0 && !record.error &&
    record.processCleanup?.verified === true && record.processCleanup.remaining === 0;
}
const terminal = new Set(['completed', 'failed', 'cancelled', 'timeout']);
const OPENCODE_COPY_DAMAGED = 'OPENCODE_COPY_DAMAGED';
const TAMPER_ERROR_CODES = new Set([
  OPENCODE_COPY_DAMAGED,
  'AGENT_CONFIG_IN_COPY',
  'EXECUTION_POLICY_VERIFICATION_FAILED',
  'EXECUTION_POLICY_CLEANUP_FAILED',
  'PROVIDED_SKILL_CHANGED',
  'SKILL_VERIFICATION_FAILED',
  'READ_ONLY_COPY_UNVERIFIED',
]);
const NON_RESUMABLE_ERROR_CODES = new Set([
  ...TAMPER_ERROR_CODES,
  'AGENT_CONFIG_IN_PATCH',
  'AGY_PROJECT_REPLACED',
  'AGY_PROJECT_AMBIGUOUS',
  'AGY_PROJECT_SETTINGS_UNSUPPORTED',
  'AGY_PROJECT_UNVERIFIED',
  'AGY_PROJECT_MISSING',
  'AGY_PROJECT_REQUIRED',
  'READ_ONLY_VIOLATION',
  'CHANGE_LIMIT_EXCEEDED',
  'BLOCKED_FILE_DETECTED',
  'OPENCODE_SESSION_NOT_FOUND',
  'OPENCODE_SESSION_MISMATCH',
  'STATE_PERSISTENCE_FAILED',
  'STATE_RESTORE_TRUNCATED',
  'ORPHAN_PROCESS_RUNNING',
]);
const DISCARDABLE_QUARANTINE_REASONS = new Set<QuarantineReason>([
  'copy-outside-temporary-directory',
  'source-mismatch',
  'execution-policy-mismatch',
]);

function restoredEvents(stored: readonly BridgeEvent[]): BridgeEvent[] {
  // Earlier versions kept raw deltas, so a credential split across chunks is only visible in the joined original text of its step.
  const steps = new Map<number, number[]>();
  const cleared = new Set<number>();
  stored.forEach((event, position) => {
    const data = event.data as { step_index?: unknown; text_delta?: unknown } | undefined;
    if (event.type !== 'response.chunk' || typeof data?.text_delta !== 'string') return;
    // Chunks without a usable step index cannot be joined for inspection, so their text is not restored.
    if (!Number.isSafeInteger(data.step_index)) cleared.add(position);
    else steps.set(data.step_index as number, [...steps.get(data.step_index as number) ?? [], position]);
  });
  for (const positions of steps.values()) {
    const joined = positions.map(position => (stored[position]!.data as { text_delta: string }).text_delta).join('');
    if (redactDiagnostic(joined) !== joined) for (const position of positions) cleared.add(position);
  }
  return stored.map((event, position) => {
    let { data, raw } = event;
    if (cleared.has(position)) {
      data = { ...data as object, text_delta: '' };
      const update = (raw as { step_update?: object } | undefined)?.step_update;
      if (update) raw = { ...raw as object, step_update: { ...update, text_delta: '' } };
    }
    return { ...event, data: sanitizePayload(data).value, ...(raw === undefined ? {} : { raw: sanitizePayload(raw).value }) };
  });
}

export class TaskManager {
  events: EventStore;
  private readonly tasks = new Map<string, InternalTask>();
  private readonly queue: string[] = [];
  private active = 0;
  private readonly activeTasks = new Map<string, { projectKey: string; kind: string; copyLock?: string }>();
  private readonly preparingCopies = new WeakMap<ProjectCopy, InternalTask>();
  private waiting = 0;
  private batching = 0;
  private stopped = false;
  private readonly inboxOwnerId = randomUUID();
  private readonly taskOwner = currentTaskOwner(this.inboxOwnerId);
  private readonly flushingInboxes = new Set<string>();
  private readonly claimingMessages = new Set<string>();
  private readonly busyProjects = new Set<string>();
  private readonly lockedTaskSnapshots = new Set<string>();
  private readonly preservingTaskEvents = new Set<string>();
  private stateStore?: StateStore;
  private quarantined = new Map<string, QuarantinedSnapshot>();
  private degraded = false;
  private degradedIssue?: ConfigurationIssue;
  private maintenanceIssue?: MaintenanceIssue;
  private get state(): StateStore {
    this.assertStateDirectoryUsable();
    return this.stateStore!;
  }
  isStateDirectoryUsable(): boolean {
    return !this.degraded;
  }
  assertStateDirectoryUsable(): void {
    if (this.degraded) {
      throw new BridgeError('INVALID_STATE_DIRECTORY', 'BRIDGE_STATE_DIRECTORY is invalid. See configurationIssues in black_gravity_health.');
    }
  }
  private memoryStore?: ProjectMemoryStore;
  private groupManager?: GroupManager;
  get groups(): GroupManager {
    this.assertStateDirectoryUsable();
    return this.groupManager ??= new GroupManager(this, this.config);
  }
  runInGroup(options: RunOptions, admission: GroupAdmission) {
    this.assertStateDirectoryUsable();
    return this.run({ ...options, role: admission.owner, groupAdmission: groupAdmissionSchema.parse(admission) });
  }
  private forbiddenDirectories(): string[] {
    assertForbiddenDirectoriesUsable(this.config);
    return this.config.forbiddenDirectories;
  }

  private enterDegradedMode(reason: ConfigurationIssueReason, fromConfig = false): void {
    this.degraded = true;
    this.degradedIssue = fromConfig ? undefined : { variable: 'BRIDGE_STATE_DIRECTORY', reason };
    this.stateStore = undefined;
    this.tasks.clear();
    this.quarantined.clear();
    this.events = new EventStore(this.config.eventBufferSize, taskId => this.persist(taskId));
  }

  private readonly executor: ExecutionAdapter;
  private readonly executors = new Map<string, RegisteredExecutor>();
  get executorIdentity(): ExecutionAdapterIdentity {
    const { id, provider, version } = this.executor.identity;
    return Object.freeze({ id, provider, version });
  }
  get executorProviders(): readonly [string, ...string[]] {
    return Object.freeze([...this.executors.keys()] as [string, ...string[]]);
  }
  private readonly linuxBwrapOverride?: BubblewrapDetection;
  private readonly linuxBwrapKnownRoots = new Set<string>();
  private readonly linuxBwrapMountHistory = new BwrapMountHistory();
  private readonly agyProjectsDirectory: string;
  private readonly creatingAgyProjects = new Set<string>();
  private readonly cleanupPlatform: NodeJS.Platform;
  private readonly cleanupBootId: () => string | undefined;

  constructor(
    private readonly adapter: CliAdapter,
    private readonly config: Config,
    executor?: ExecutionAdapter,
    runtimeOptions?: {
      linuxBwrapDetection?: BubblewrapDetection;
      executors?: ReadonlyArray<ExecutorRegistration>;
      agyProjectsDirectory?: string;
      platform?: NodeJS.Platform;
      bootId?: () => string | undefined;
    },
  ) {
    this.cleanupPlatform = runtimeOptions?.platform ?? process.platform;
    this.cleanupBootId = runtimeOptions?.bootId ?? readBootId;
    this.agyProjectsDirectory = path.resolve(runtimeOptions?.agyProjectsDirectory ?? path.join(os.homedir(), '.gemini', 'config', 'projects'));
    this.executor = executor ?? new AgyExecutionAdapter(adapter, config);
    this.executors.set(this.executor.identity.provider, {
      provider: this.executor.identity.provider,
      primary: true,
      adapter: this.executor,
    });
    for (const entry of runtimeOptions?.executors ?? []) {
      if (entry.provider === this.executor.identity.provider) {
        throw new Error(`Additional executor provider must differ from primary: ${entry.provider}`);
      }
      if (this.executors.has(entry.provider)) {
        throw new Error(`Duplicate executor provider: ${entry.provider}`);
      }
      if (entry.adapter && entry.adapter.identity.provider !== entry.provider) {
        throw new Error(`Executor adapter provider mismatch: expected ${entry.provider}, got ${entry.adapter.identity.provider}`);
      }
      this.executors.set(entry.provider, {
        provider: entry.provider,
        primary: false,
        adapter: entry.adapter,
        unavailableReason: entry.unavailableReason,
      });
    }
    this.linuxBwrapOverride = runtimeOptions?.linuxBwrapDetection;
    this.events = new EventStore(config.eventBufferSize, taskId => this.persist(taskId));

    if (config.stateDirectoryInvalid) {
      const reason = config.configurationIssues.find(i => i.variable === 'BRIDGE_STATE_DIRECTORY')?.reason ?? 'not-absolute';
      this.enterDegradedMode(reason, true);
      return;
    }

    const problem = stateDirectoryProblem(config.stateDirectory);
    if (problem) {
      this.enterDegradedMode(problem, false);
      return;
    }

    try {
      this.stateStore = new StateStore(config.stateDirectory);
      this.stateStore.probeWritable();
      this.refresh();
      this.recoverInboxClaims();
    } catch (error) {
      const isLink = error instanceof StateStoreLinkError || stateDirectoryProblem(config.stateDirectory) === 'link';
      this.enterDegradedMode(isLink ? 'link' : 'unusable', false);
      return;
    }

    this.degraded = false;
    if (process.platform === 'linux' && !this.linuxBwrapOverride) this.currentLinuxBwrapStatus();
  }

  private linuxBwrapExclusions(active?: ProjectCopy, frozen: readonly string[] = []): string[] | undefined {
    const deadline = process.hrtime.bigint() + 500_000_000n;
    // Read the raw inventory independently of health/quarantine presentation.
    // In particular, an owned task does not hide an incomplete disk snapshot.
    if (!this.stateStore || this.degraded) return undefined;
    const memory: BwrapInventoryMemory = { observed: new Map(), read: new Map() };
    const roots = new Set([this.config.stateDirectory, ...frozen, ...this.linuxBwrapKnownRoots]);
    const addProject = (project: ProjectCopy) => {
      roots.add(project.copyDirectory);
      roots.add(project.gitDirectory);
      if (project.workspaceStateDirectory !== undefined) roots.add(project.workspaceStateDirectory);
      if (project.executionStateDirectory !== undefined) roots.add(project.executionStateDirectory);
    };
    if (active) addProject(active);
    // Includes retained and recovered snapshots, queued tasks, and projects
    // assigned during preparation. A status alone does not prove removal.
    for (const { record, project, bwrapExcludedDirectories } of this.tasks.values()) {
      if (project) addProject(project);
      if (record.copyDirectory !== undefined) roots.add(record.copyDirectory);
      if (!terminal.has(record.status)) {
        for (const previous of bwrapExcludedDirectories ?? []) roots.add(previous);
      }
    }
    for (let pass = 0; pass < 3; pass++) {
      if (pass > 0) {
        for (const root of this.linuxBwrapKnownRoots) roots.add(root);
        if (process.hrtime.bigint() >= deadline) break;
      }
      const inventory = this.stateStore.readBwrapInventory(memory);
      for (const root of inventory.roots) roots.add(root);
      // Keep the destinations seen before a link can retarget on the next pass.
      let resolved = true;
      for (const root of roots) {
        if (typeof root !== 'string' || !path.isAbsolute(root) || root.includes('\0')) {
          resolved = false;
          continue;
        }
        this.linuxBwrapKnownRoots.add(root);
        const canonical = canonicalBwrapExclusions([root]);
        if (!canonical) { resolved = false; continue; }
        for (const location of canonical) this.linuxBwrapKnownRoots.add(location);
      }
      if (!resolved || inventory.status === 'refused') break;
      if (inventory.status === 'stable') return [...this.linuxBwrapKnownRoots];
    }
    return undefined;
  }

  private verifyLinuxBwrapExclusions(active: ProjectCopy | undefined, frozen: readonly string[] | undefined, history: BwrapMountHistory): string[] {
    const exclusions = this.linuxBwrapExclusions(active, frozen);
    if (!exclusions || verifyBwrapMounts([], exclusions, { history }).kind !== 'verified') {
      throw new BridgeError(LINUX_BWRAP_EXCLUSIONS_UNVERIFIED, BWRAP_EXCLUSIONS_REASON);
    }
    return exclusions;
  }

  private initialExecutionIdentity(model: string | undefined, effort: Effort | undefined, executor: ExecutionAdapter = this.executor): ExecutionIdentity {
    return {
      provider: executor.identity.provider,
      adapterId: executor.identity.id,
      adapterVersion: executor.identity.version,
      requested: {
        model: model ?? null,
        effort: effort ?? null,
      },
      observed: {
        model: null,
        status: 'not-observable',
      },
    };
  }

  private executorFor(provider: string): ExecutionAdapter {
    const entry = this.executors.get(provider);
    if (!entry) {
      throw new BridgeError('EXECUTOR_UNAVAILABLE', `${provider} executor is unavailable: Unknown provider: ${provider}`);
    }
    if (!entry.adapter) {
      throw new BridgeError('EXECUTOR_UNAVAILABLE', `${provider} executor is unavailable: ${entry.unavailableReason ?? 'not configured'}`);
    }
    return entry.adapter;
  }

  private taskExecutor(record: TaskRecord): ExecutionAdapter {
    return this.executorFor(record.execution?.provider ?? this.executor.identity.provider);
  }

  private withAgyProjectLock<T>(sourceDirectory: string, check: () => T): T {
    const release = this.state.acquire(`agy-project-${workspaceKey(sourceDirectory)}`);
    try { return check(); } finally { release(); }
  }

  private agyProjectCheck(sourceDirectory: string) {
    const workspace = canonicalWorkspacePaths(this.config.stateDirectory, sourceDirectory);
    return {
      registryDirectory: this.agyProjectsDirectory,
      sourceDirectory,
      workspace,
      store: new AgyProjectStore(workspace.stateDirectory, sourceDirectory),
      configuredName: this.config.agyProjects[copyIdentity(sourceDirectory)],
      invalidConfiguration: this.config.agyProjectsInvalid,
    };
  }

  private async admitAgyProject(executor: ExecutionAdapter, sourceDirectory: string, continuation: boolean, binding?: AgyProjectBinding) {
    if (!(executor instanceof AgyExecutionAdapter)) return undefined;
    const cli = executor.cliAdapter;
    if (!cli.getDiscovery()) await cli.discover();
    const plan = this.withAgyProjectLock(sourceDirectory, () => {
      // This root is already serialized by the execution queue. Its own agy process
      // may have registered the project but not yet passed verification and pinned it.
      if (!continuation && this.creatingAgyProjects.has(copyIdentity(sourceDirectory))) return undefined;
      return planAgyProjectLaunch({
        ...this.agyProjectCheck(sourceDirectory), cli, continuation, binding,
        copyConfigCheck: continuation ? 'if-present' : 'skip',
      });
    });
    // Keep the original pin until launch, including during a manual folder migration.
    return plan?.mode === 'reuse' ? binding ?? plan.binding : undefined;
  }

  private async verifyLaunchedAgyProject(sourceDirectory: string, binding: AgyProjectBinding): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      let acquired = false;
      try {
        this.withAgyProjectLock(sourceDirectory, () => {
          acquired = true;
          verifyAgyProjectPostLaunch({ ...this.agyProjectCheck(sourceDirectory), binding });
        });
        return;
      } catch (error) {
        if (acquired || attempt >= 2 || !(error instanceof BridgeError && error.code === 'STATE_BUSY')) throw error;
        await delay(20);
      }
    }
  }

  private resumeExecutorFor(record: TaskRecord): ExecutionAdapter {
    const provider = record.execution?.provider ?? 'agy';
    return this.executors.get(provider)?.adapter ?? this.executor;
  }

  private async requireAvailableExecutor(provider: string): Promise<ExecutionAdapter> {
    const entry = this.executors.get(provider);
    if (!entry) {
      throw new BridgeError('INVALID_PROVIDER', `Unknown provider: ${provider}`);
    }
    if (!entry.adapter) {
      throw new BridgeError('EXECUTOR_UNAVAILABLE', `${provider} executor is unavailable: ${entry.unavailableReason ?? 'not configured'}`);
    }
    if (!entry.primary) {
      let status: { available: true } | { available: false; reason: string } | undefined;
      try {
        status = entry.adapter.availability?.();
      } catch (error) {
        throw new BridgeError('EXECUTOR_UNAVAILABLE', `${provider} executor is unavailable: ${formatExecutorFailure(error)}`);
      }
      if (status && !status.available) {
        throw new BridgeError('EXECUTOR_UNAVAILABLE', `${provider} executor is unavailable: ${redactDiagnostic(status.reason)}`);
      }
    }
    return entry.adapter;
  }

  private probeAdapterStatus(entry: RegisteredExecutor): ExecutorStatusEntry {
    const adapter = entry.adapter!;
    let status: { available: true } | { available: false; reason: string } | undefined;
    try {
      status = adapter.availability?.();
    } catch (error) {
      return {
        provider: entry.provider,
        adapterId: adapter.identity.id,
        adapterVersion: adapter.identity.version,
        primary: entry.primary,
        available: false,
        reason: formatExecutorFailure(error),
      };
    }
    if (status && !status.available) {
      return {
        provider: entry.provider,
        adapterId: adapter.identity.id,
        adapterVersion: adapter.identity.version,
        primary: entry.primary,
        available: false,
        reason: redactDiagnostic(status.reason),
      };
    }
    return {
      provider: entry.provider,
      adapterId: adapter.identity.id,
      adapterVersion: adapter.identity.version,
      primary: entry.primary,
      available: true,
    };
  }

  async executorStatus(primary?: { installed: boolean; version?: string | null; error?: string }): Promise<ExecutorStatusEntry[]> {
    const results: ExecutorStatusEntry[] = [];
    for (const entry of this.executors.values()) {
      if (entry.primary) {
        if (entry.adapter instanceof AgyExecutionAdapter || entry.provider === 'agy') {
          const status = primary ?? await this.adapter.health();
          results.push({
            provider: entry.provider,
            adapterId: entry.adapter!.identity.id,
            adapterVersion: entry.adapter!.identity.version,
            primary: true,
            available: status.installed,
            ...(status.version !== undefined && status.version !== null ? { version: status.version } : {}),
            ...(!status.installed ? { reason: status.error ?? 'AGY_NOT_FOUND: agy executable not found' } : {}),
          });
        } else {
          results.push(this.probeAdapterStatus(entry));
        }
        continue;
      }
      if (!entry.adapter) {
        results.push({
          provider: entry.provider,
          primary: false,
          available: false,
          reason: entry.unavailableReason ?? 'EXECUTOR_UNAVAILABLE: Executor is unavailable',
        });
        continue;
      }
      results.push(this.probeAdapterStatus(entry));
    }
    return results;
  }

  async executorCapabilities(primary?: { installed: boolean; version?: string | null; error?: string }): Promise<ExecutorCapabilitiesEntry[]> {
    const statuses = await this.executorStatus(primary);
    return statuses.map(status => {
      const entry = this.executors.get(status.provider);
      const capabilities: ExecutionCapabilities = entry?.adapter ? { ...entry.adapter.capabilities } : {};
      return { ...status, capabilities };
    });
  }

  private assertResumeProvider(record: TaskRecord, executor: ExecutionAdapter = this.executor): void {
    const expectedProvider = record.execution?.provider ?? 'agy';
    if (expectedProvider !== executor.identity.provider) {
      throw new BridgeError('INVALID_SESSION', `Cannot resume ${expectedProvider} session with ${executor.identity.provider} executor`);
    }
    if (expectedProvider === 'opencode' && record.execution?.adapterVersion !== executor.identity.version) {
      throw new BridgeError(
        'INVALID_SESSION',
        `This OpenCode session was recorded by adapter version ${record.execution?.adapterVersion ?? 'unknown'}, which cannot resume sessions; start a new task`,
      );
    }
  }

  private pendingSnapshots?: { entries: Map<string, string>; conflicted: boolean };

  private canWriteOwner(owner: TaskOwner): boolean {
    return (owner.ownerPid === process.pid && owner.ownerId !== undefined &&
      (owner.ownerId === this.inboxOwnerId || closedTaskOwners.has(owner.ownerId))) || taskOwnerExitProven(owner);
  }

  private releaseTaskReference(task: InternalTask): void {
    const taskId = task.record.taskId;
    if (this.tasks.get(taskId) !== task) return;
    this.tasks.delete(taskId);
    this.events.drop(taskId);
  }

  private ownershipRefusal(code: 'STATE_BUSY' | 'TASK_OWNED_BY_OTHER_SERVER', message: string, expected: TaskOwner, observed?: TaskOwner): BridgeError {
    process.stderr.write(JSON.stringify({ type: 'task.ownership-refused', code, expected: taskOwnerDiagnostic(expected), observed: taskOwnerDiagnostic(observed) }) + '\n');
    return new BridgeError(code, message);
  }

  private checkTaskWritable(task: InternalTask, explicit = false): boolean {
    const current = this.state.readTaskOwner(task.record.taskId);
    const changed = current ? !sameTaskOwner(current, task) : !task.unpublished;
    if (changed) this.releaseTaskReference(task);
    if (!this.canWriteOwner(current ?? task) || (!current && task.ownerId !== this.inboxOwnerId)) {
      if (explicit) throw this.ownershipRefusal('TASK_OWNED_BY_OTHER_SERVER', 'The task owner is still active or its exit could not be confirmed', this.taskOwner, current);
      return false;
    }
    if (changed && explicit) {
      throw this.ownershipRefusal('STATE_BUSY', 'Task ownership changed; read the current task and retry', task, current);
    }
    return !changed;
  }

  private assertTaskWritable(task: InternalTask): void {
    this.checkTaskWritable(task, true);
  }

  private canRecoverTask(task: InternalTask): boolean {
    try {
      return this.checkTaskWritable(task);
    } catch (error) {
      if (error instanceof BridgeError && error.code === 'STATE_BUSY') return false;
      throw error;
    }
  }

  private lockTaskSnapshot(taskId: string, automatic: boolean): (() => void) | undefined {
    let release: () => void;
    try {
      release = this.state.acquire(`task-${taskId}`);
    } catch (error) {
      if (automatic && error instanceof StateLockContention) return undefined;
      throw error;
    }
    this.lockedTaskSnapshots.add(taskId);
    return () => {
      this.lockedTaskSnapshots.delete(taskId);
      release();
    };
  }

  private writeTaskRecord<T>(task: InternalTask, write: (current: InternalTask) => T): T {
    const taskId = task.record.taskId;
    const release = this.lockTaskSnapshot(taskId, false)!;
    try {
      this.assertTaskWritable(task);
      return write(this.requireTask(taskId));
    } finally { release(); }
  }

  private publishTaskSnapshot(task: InternalTask, write: () => void, recovering = false): boolean {
    const taskId = task.record.taskId;
    // Only an ownership change can race a different server's write. Reserve the CAS
    // through publication, including recovery batches that run without the registry lock.
    let release: (() => void) | undefined;
    const reserved = this.lockedTaskSnapshots.has(taskId);
    if (recovering && reserved) return false;
    const required = reserved || task.unpublished === true;
    if (task.ownerId !== this.inboxOwnerId && !required) {
      if (!recovering && !this.checkTaskWritable(task)) return false;
      try {
        release = this.lockTaskSnapshot(taskId, recovering);
      } catch (error) {
        if (recovering && error instanceof StateLockUnverified) return false;
        throw error;
      }
      if (!release) return false;
    }
    try {
      if (!(recovering ? this.canRecoverTask(task) : this.checkTaskWritable(task, required))) return false;
      write();
      Object.assign(task, this.taskOwner);
      delete task.unpublished;
      return true;
    } finally { release?.(); }
  }

  private persist(taskId: string, completionReady = false): void {
    if (this.degraded) return;
    const task = this.tasks.get(taskId);
    const pending = this.pendingSnapshots;
    if (!task) {
      if (pending) pending.conflicted = true;
      else if (this.lockedTaskSnapshots.has(taskId)) throw new BridgeError('STATE_BUSY', 'Task ownership changed; read the current task and retry');
      return;
    }
    const snapshot = { ...(completionReady ? { completionReady: true as const } : {}), record: task.record, options: task.options, project: task.project, ...this.taskOwner, ...this.events.snapshot(taskId) };
    if (!pending) this.publishTaskSnapshot(task, () => {
      if (task.record.discardedAt || this.preservingTaskEvents.has(taskId)) {
        const persisted = this.persistedTaskEvents(taskId);
        if (persisted) {
          snapshot.events = [...persisted.events, ...snapshot.events.filter(event => event.sequence > persisted.cursor)];
          snapshot.cursor = Math.max(persisted.cursor, snapshot.cursor);
        }
      }
      this.state.save(snapshot);
    });
    else if (this.canRecoverTask(task)) pending.entries.set(taskId, this.state.serializeSnapshot(snapshot));
    else pending.conflicted = true;
  }

  private persistedTaskEvents(taskId: string) {
    const snapshot = this.state.readTaskEvents(taskId);
    return snapshot && { cursor: snapshot.cursor, events: snapshot.redacted ? snapshot.events : restoredEvents(snapshot.events) };
  }

  private projectLock(project: Pick<ProjectCopy, 'copyDirectory'>): string {
    return copyLockName(project.copyDirectory);
  }

  private projectKey(project: Pick<ProjectCopy, 'copyDirectory'>): string {
    // Project snapshots have already been checked against their owning state and source.
    return workspaceCopyLockPath(project.copyDirectory);
  }

  private isProjectBusy(project: Pick<ProjectCopy, 'copyDirectory'>): boolean {
    return this.busyProjects.has(this.projectKey(project));
  }

  private sameCanonicalCopy(a: Pick<ProjectCopy, 'copyDirectory'>, b: Pick<ProjectCopy, 'copyDirectory'>): boolean {
    return this.projectKey(a) === this.projectKey(b);
  }

  private archiveCopyMatches(directory: string, project: ProjectCopy): boolean {
    if (copyIdentity(directory) === copyIdentity(project.copyDirectory)) return true;
    return Boolean(project.workspaceStateDirectory) &&
      copyIdentity(directory) === copyIdentity(legacyWorkspaceCopyPath(project.copyDirectory)) &&
      isOwnedWorkspacePath(project.copyDirectory, 'copy', [project.workspaceStateDirectory!], project.sourceDirectory);
  }

  private rebaseFixedCopy(task: Pick<InternalTask, 'record' | 'project'>, from: string, to: string): void {
    if (!task.project?.workspaceStateDirectory || copyIdentity(task.project.copyDirectory) !== copyIdentity(from)) return;
    task.project.copyDirectory = to;
    if (task.record.copyDirectory && copyIdentity(task.record.copyDirectory) === copyIdentity(from)) {
      task.record.copyDirectory = to;
    }
  }

  // Run under the existing per-copy lock. The directory rename is the only layout change;
  // snapshots, archive manifests and receipts can still contain their original paths.
  private async moveLegacyWorkspace(source: string, task?: InternalTask, recoverNative = false): Promise<void> {
    const workspace = canonicalWorkspacePaths(this.config.stateDirectory, source);
    const from = legacyWorkspaceCopyPath(workspace.copyDirectory);
    const to = workspace.copyDirectory;
    const legacyExists = workspaceDirectoryPresent(from, workspace.stateDirectory);
    const namedExists = workspaceDirectoryPresent(to, workspace.stateDirectory);
    if (!legacyExists) {
      if (namedExists && task) this.rebaseFixedCopy(task, from, to);
      return;
    }
    if (namedExists) throw new BridgeError('TASK_NOT_READY', 'Both fixed copy layouts exist; refusing to move or overwrite either directory');
    const legacy = { ...workspace, copyDirectory: from };
    this.refresh();
    if (this.hasQuarantinedCopySibling(legacy) || this.hasQuarantinedCopySibling(workspace) ||
        [...this.tasks.values()].some(other => other !== task && copyIdentity(other.record.workingDirectory) === copyIdentity(source) &&
          !terminal.has(other.record.status) && other.record.status !== 'queued')) {
      throw new BridgeError('TASK_NOT_READY', 'Another snapshot or operation blocks moving the fixed copy');
    }
    const hasBaseline = workspaceDirectoryPresent(workspace.gitDirectory, workspace.stateDirectory);
    assertNoLinkAncestrySync(workspace.metadataPath, workspace.stateDirectory);
    const meta = readWorkspaceMetadata(workspace.metadataPath);
    if (meta ? meta.rootKey !== workspace.rootKey || copyIdentity(meta.sourceDirectory) !== copyIdentity(source)
      : hasBaseline || (await readdir(from)).length > 0) {
      throw new BridgeError('INVALID_STATE', 'Legacy fixed copy does not have matching workspace metadata');
    }
    if (process.platform === 'win32') {
      if (recoverNative) await recoverWindowsExecutions(workspace.stateDirectory, { requireIdle: true, ifPending: true });
      for (const state of this.copyExecutionStates(from)) {
        if (await hasPendingWindowsExecutionLeases(state)) {
          throw new BridgeError('WINDOWS_EXECUTION_RECOVERY_FAILED', 'Windows LPAC leases prevent moving the legacy copy; run --recover-windows-executions with BRIDGE_STATE_DIRECTORY set to the root holding the leases');
        }
      }
    }
    await this.assertNoPendingMcpCustody(from);
    if (hasBaseline) {
      await checkFenceMarker(legacy);
      if (await readLineEndingConversionsMarker(legacy)) {
        // The existing interrupted-checkpoint recovery restores conversions at the original path.
        const owner = meta?.currentTaskId && this.tasks.get(meta.currentTaskId);
        if (!owner || owner.record.error?.code !== 'SERVER_RESTARTED' || !owner.project ||
            copyIdentity(owner.project.copyDirectory) !== copyIdentity(from)) {
          throw new BridgeError('LINE_ENDINGS_UNRESTORED', 'Confirm cleanup and restore line endings before moving the fixed copy');
        }
        await this.recoverInterruptedCheckpointUnderLock(owner);
      }
    }
    const cleanup = await this.confirmRootCleanupForRelease(legacy);
    if (!cleanup.confirmed) throw this.unverifiedCleanupError(cleanup.blockingTaskIds);
    if (meta?.windowsLpac) await verifyFixedWorkspaceLpacPermissions(from, workspace.stateDirectory);
    else if (process.platform === 'win32' && meta) {
      throw new BridgeError('WINDOWS_LPAC_PERMISSIONS_INVALID', 'Legacy fixed copy has no verified Windows LPAC baseline');
    }
    // No await between checking both names and renaming inside the protected parent.
    if (!workspaceDirectoryPresent(from, workspace.stateDirectory) || workspaceDirectoryPresent(to, workspace.stateDirectory)) {
      throw new BridgeError('TASK_NOT_READY', 'Fixed copy layout changed during migration');
    }
    renameSync(from, to);
    for (const related of this.tasks.values()) this.rebaseFixedCopy(related, from, to);
    if (meta?.windowsLpac) await verifyFixedWorkspaceLpacPermissions(to, workspace.stateDirectory);
  }

  private lineageKey(task: InternalTask): string {
    if (task.project?.lineageId) return task.project.lineageId;
    if (task.project) return this.projectKey(task.project);
    return task.record.taskId;
  }

  private openCodeWriteRuntime(project: ProjectCopy): OpenCodeWriteRuntime {
    const stateDirectory = this.config.stateDirectory;
    const copyKey = copyLockName(project.copyDirectory);
    const key = project.lineageId ? `${copyKey}-${project.lineageId}` : copyKey;
    return {
      stateDirectory,
      key,
      protectedRoots: [project.sourceDirectory, project.gitDirectory, project.workspaceStateDirectory ?? stateDirectory],
      acquire: () => this.state.acquire(`opencode-data-${key}`),
    };
  }

  private sameLineage(a: InternalTask, b: InternalTask): boolean {
    if (a === b) return true;
    if (!a.project || !b.project) return false;
    if (a.project.lineageId || b.project.lineageId) {
      return a.project.lineageId !== undefined && a.project.lineageId === b.project.lineageId && this.sameCanonicalCopy(a.project, b.project);
    }
    return this.sameCanonicalCopy(a.project, b.project);
  }

  private cloneProject(project: ProjectCopy, overrides?: Partial<ProjectCopy>): ProjectCopy {
    return {
      ...project,
      baseline: new Map(project.baseline),
      includedFiles: [...project.includedFiles],
      ...(project.providedSkills ? { providedSkills: structuredClone(project.providedSkills) } : {}),
      ...(project.blockedFiles ? { blockedFiles: project.blockedFiles.map(entry => ({ ...entry })) } : {}),
      ...(project.executionPolicy ? { executionPolicy: structuredClone(project.executionPolicy) } : {}),
      ...overrides,
    };
  }

  private isCurrentOccupant(task: InternalTask): boolean {
    const project = task.project;
    if (!project || task.record.discardedAt) return false;
    if (!project.workspaceStateDirectory) return true;
    const metaFile = path.join(path.dirname(project.copyDirectory), WORKSPACE_META_FILE_NAME);
    const meta = readWorkspaceMetadata(metaFile);
    if (!meta) return false;
    return meta.currentTaskId === task.record.taskId;
  }

  private openCodeDamagePath(project: { gitDirectory: string }): string {
    // Adjacent to the baseline, so the mark survives loss of either directory.
    return `${project.gitDirectory}.opencode-write-damaged`;
  }

  private hasOpenCodeDamage(project: { gitDirectory: string }): boolean {
    try {
      lstatSync(this.openCodeDamagePath(project));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    }
    return true;
  }

  private assertNoOpenCodeDamage(project: { gitDirectory: string }): void {
    if (!this.hasOpenCodeDamage(project)) return;
    throw new BridgeError(OPENCODE_COPY_DAMAGED, 'The OpenCode write copy is quarantined and retained for diagnosis.');
  }

  private async verifyOpenCodeWriteCopy(task: InternalTask): Promise<void> {
    const project = task.project!;
    this.assertNoOpenCodeDamage(project);
    const expected = project.openCodeWriteIdentity;
    if (!expected) return;
    try {
      if (project.workspaceStateDirectory) {
        const canonical = canonicalWorkspacePaths(project.workspaceStateDirectory, project.sourceDirectory);
        assertNoLinkAncestrySync(canonical.metadataPath, canonical.stateDirectory);
        const meta = readWorkspaceMetadata(canonical.metadataPath);
        if (project.copyDirectory !== canonical.copyDirectory || project.gitDirectory !== canonical.gitDirectory ||
            meta?.rootKey !== canonical.rootKey || meta.sourceDirectory !== project.sourceDirectory ||
            meta.currentTaskId !== task.record.taskId || meta.currentLineageId !== project.lineageId || meta.fencedAt) {
          throw new BridgeError('INVALID_STATE', 'Workspace identity changed');
        }
      }
      const observed = await inspectOpenCodeWriteIdentity(project);
      await assertNoAgentConfigInCopy(project, 'write');
      if (observed.copy !== expected.copy || observed.baseline !== expected.baseline || observed.commit !== expected.commit ||
          project.executionPolicy?.policy.sha256 !== task.record.agentPolicy?.sha256) {
        throw new BridgeError('INVALID_STATE', 'Copy, baseline, or managed policy changed');
      }
    } catch (error) {
      if (this.checkTaskWritable(task)) {
        const marker = this.openCodeDamagePath(project);
        assertNoLinkAncestrySync(marker, project.workspaceStateDirectory);
        try {
          writeFileSync(marker, `${task.record.taskId}\n`, { flag: 'wx', mode: 0o600, flush: true });
        } catch (writeError) {
          if ((writeError as NodeJS.ErrnoException).code !== 'EEXIST') throw writeError;
        }
      }
      const reason = error instanceof BridgeError ? error.code : 'UNREADABLE_METADATA';
      throw new BridgeError(OPENCODE_COPY_DAMAGED, `The OpenCode write copy failed integrity verification (${reason}) and is retained for diagnosis.`);
    }
  }

  // The workspace lock is held. A historical checkpoint must not be mistaken
  // for the live directory, even though it uses the same fixed path.
  private async verifyRetainedOpenCodeWrite(project: Pick<ProjectCopy, 'copyDirectory' | 'gitDirectory'>): Promise<void> {
    this.assertNoOpenCodeDamage(project);
    const retained = [...this.tasks.values()].filter(task =>
      task.project?.openCodeWriteIdentity && !task.record.discardedAt && this.sameCanonicalCopy(task.project, project),
    );
    const latest = retained.at(-1);
    if (!latest) return;
    if (!latest.project!.workspaceStateDirectory) return this.verifyOpenCodeWriteCopy(latest);
    let meta: WorkspaceMetadata | undefined;
    try {
      meta = readWorkspaceMetadata(path.join(path.dirname(project.gitDirectory), WORKSPACE_META_FILE_NAME));
    } catch {
      // Verification below records unreadable metadata against the retained copy.
    }
    if (meta && !meta.currentTaskId) return; // An intentional discard or fenced transition.
    const current = meta?.currentTaskId && this.tasks.get(meta.currentTaskId);
    if (current && current.project && !current.record.discardedAt && this.sameCanonicalCopy(current.project, project)) {
      return this.verifyOpenCodeWriteCopy(current);
    }
    await this.verifyOpenCodeWriteCopy(latest);
  }

  private isPositiveLiveOccupant(
    task: InternalTask | undefined,
    meta: WorkspaceMetadata | undefined,
    workingDirectory: string,
  ): boolean {
    if (!task?.project?.workspaceStateDirectory || !meta) return false;
    if (task.record.discardedAt || task.record.status === 'cancelled') return false;
    if (meta.currentTaskId !== task.record.taskId) return false;
    if (copyIdentity(meta.sourceDirectory) !== copyIdentity(workingDirectory)) return false;
    if (meta.currentLineageId && task.project.lineageId && meta.currentLineageId !== task.project.lineageId) return false;
    return existsSync(task.project.copyDirectory);
  }

  private async detectTamperedSameLineageLiveOccupant(
    target: InternalTask | undefined,
    meta: WorkspaceMetadata | undefined,
    workingDirectory: string,
  ): Promise<{ occupant: InternalTask; error: BridgeError } | undefined> {
    if (!target || !meta?.currentTaskId) return undefined;
    const occupant = this.tasks.get(meta.currentTaskId);
    if (!occupant?.project || occupant === target) return undefined;
    if (!this.isPositiveLiveOccupant(occupant, meta, workingDirectory) || !this.sameLineage(occupant, target)) {
      return undefined;
    }
    try {
      await assertNoAgentConfigInCopy(occupant.project, occupant.record.mode ?? 'write');
      return undefined;
    } catch (error) {
      if (error instanceof BridgeError && TAMPER_ERROR_CODES.has(error.code)) {
        return { occupant, error };
      }
      return undefined;
    }
  }

  private async hasVerifiedFencedFailedPrepArchive(task: InternalTask | undefined, lockHeld = false): Promise<boolean> {
    const project = task?.project;
    if (!task || !project?.workspaceStateDirectory || !project.archiveSha256 || task.record.discardedAt) {
      return false;
    }
    if (
      !isOwnedWorkspacePath(project.copyDirectory, 'copy', [this.config.stateDirectory], project.sourceDirectory) ||
      !isOwnedWorkspacePath(project.gitDirectory, 'baseline', [this.config.stateDirectory], project.sourceDirectory)
    ) {
      return false;
    }
    const metaFile = path.join(path.dirname(project.copyDirectory), WORKSPACE_META_FILE_NAME);
    const meta = readWorkspaceMetadata(metaFile);
    if (
      !meta ||
      meta.currentTaskId !== undefined ||
      meta.currentLineageId !== undefined ||
      !meta.fencedAt ||
      (meta.fencedReason !== 'prepare' && meta.fencedReason !== 'restore') ||
      copyIdentity(meta.sourceDirectory) !== copyIdentity(project.sourceDirectory) ||
      meta.rootKey !== workspaceKey(project.sourceDirectory)
    ) {
      return false;
    }
    if (existsSync(project.gitDirectory)) {
      await checkFenceMarker(project);
      if (await readLineEndingConversionsMarker(project)) {
        throw new BridgeError('LINE_ENDINGS_UNRESTORED', 'Files converted to LF for the CLI have not regained their original line endings; this happens once its processes are confirmed to have ended');
      }
    }
    this.releaseCleanupAfterReboot(project, { lockHeld });
    this.assertArchivedTaskReadSafe(task);
    await this.loadArchiveForTask(task, true);
    return true;
  }

  private knownResumeCause(record: TaskRecord): string | undefined {
    if (record.status === 'timeout') return 'a timeout';
    if (record.error?.code === 'TEST_FAILED') return 'a failed test run';
    if (record.error?.code === 'SERVER_RESTARTED') return 'a bridge restart';
    if (record.error?.code) return record.error.code;
    if (record.status === 'failed') return 'a previous failure';
    return undefined;
  }

  private summarizeRemainingWork(
    previous: InternalTask | undefined,
    acceptanceCriteria: readonly AcceptanceCriterion[] | undefined,
    mode: 'write' | 'read-only',
  ): string {
    const lastTest = previous?.record.tests?.at(-1);
    if (lastTest && lastTest.exitCode !== 0) {
      return 'fix the failing test and finish the requested changes';
    }
    const criteriaCount = acceptanceCriteria?.length ?? 0;
    if (criteriaCount > 0) {
      return `complete the ${criteriaCount} configured acceptance ${criteriaCount === 1 ? 'criterion' : 'criteria'}`;
    }
    if (mode === 'read-only') {
      return 'inspect the restored files and answer the follow-up request';
    }
    return 'check the restored files and finish the follow-up work';
  }

  private isSecurityOrViolationFailure(record: TaskRecord): boolean {
    return Boolean(record.error?.code && NON_RESUMABLE_ERROR_CODES.has(record.error.code));
  }

  private statusRequiresCheckpointArchive(
    project: ProjectCopy | undefined,
    record: TaskRecord,
    status: TaskRecord['status'],
    errorCode?: string,
  ): boolean {
    if (!project?.workspaceStateDirectory || record.discardedAt || record.integratedAt) return false;
    if (status === 'completed') return true;
    if (status === 'failed' || status === 'timeout') {
      return !(errorCode && NON_RESUMABLE_ERROR_CODES.has(errorCode));
    }
    return false;
  }

  private requiresCheckpointArchive(task: InternalTask): boolean {
    return this.statusRequiresCheckpointArchive(task.project, task.record, task.record.status, task.record.error?.code);
  }

  private isTaskResumableStatus(record: TaskRecord): boolean {
    if (record.integratedAt || record.discardedAt) return false;
    if (record.status === 'completed') return true;
    if (record.status === 'failed' || record.status === 'timeout') {
      return !this.isSecurityOrViolationFailure(record);
    }
    return false;
  }

  private hasUnrelatedActiveTaskOnRoot(task: InternalTask): boolean {
    if (!task.project?.workspaceStateDirectory) return false;
    const rootKey = copyIdentity(task.project.sourceDirectory);
    return [...this.tasks.values()].some(other =>
      other !== task &&
      !terminal.has(other.record.status) &&
      !this.sameLineage(other, task) &&
      copyIdentity(other.record.workingDirectory) === rootKey,
    );
  }

  private assertArchivedTaskReadSafe(task: InternalTask, excludeTaskId?: string): void {
    const project = task.project!;
    if (this.hasQuarantinedCopySibling(project)) {
      throw new BridgeError('TASK_NOT_READY', 'Another snapshot of this copy is quarantined');
    }
    for (const other of this.tasks.values()) {
      if (excludeTaskId && other.record.taskId === excludeTaskId) continue;
      if (this.sameLineage(other, task)) {
        if (!terminal.has(other.record.status)) {
          throw new BridgeError('TASK_NOT_READY', 'Wait for all operations on this copy to finish');
        }
        if (other.record.processCleanup?.verified === false) {
          throw this.unverifiedCleanupError([other.record.taskId]);
        }
      } else if (
        !other.record.discardedAt &&
        other.project &&
        this.sameCanonicalCopy(other.project, project) &&
        terminal.has(other.record.status) &&
        this.recordBlocksCleanup(other.record)
      ) {
        throw this.unverifiedCleanupError([other.record.taskId]);
      }
    }
    const marker = readProcessCleanupMarkerSync(project);
    if (marker && marker.entries.length > 0) {
      const blocking = marker.entries.filter(entry => {
        const owner = this.tasks.get(entry.taskId);
        if (!owner) return true;
        if (this.sameLineage(owner, task)) return true;
        return terminal.has(owner.record.status);
      });
      if (blocking.length > 0) {
        throw this.unverifiedCleanupError(blocking.map(entry => entry.taskId));
      }
    }
  }

  private async withTaskRead<T>(task: InternalTask, operation: (archive?: VerifiedTaskArchive) => Promise<T>): Promise<T> {
    const project = task.project!;
    this.assertNoOpenCodeDamage(project);
    if (
      project.workspaceStateDirectory &&
      project.archiveSha256 &&
      (!project.openCodeWriteIdentity || this.hasUnrelatedActiveTaskOnRoot(task)) &&
      (!this.isCurrentOccupant(task) || this.hasUnrelatedActiveTaskOnRoot(task))
    ) {
      this.releaseCleanupAfterReboot(project);
      this.assertArchivedTaskReadSafe(task);
      const archive = await this.loadArchiveForTask(task);
      return operation(archive);
    }
    if (this.hasLocalCopyLock(this.projectLock(project))) throw new BridgeError('TASK_NOT_READY', 'Wait for all operations on this copy to finish');
    return this.withProject(project, async () => {
      if (!this.isCurrentOccupant(task)) {
        const archive = await this.loadArchiveForTask(task);
        return operation(archive);
      }
      return operation(undefined);
    });
  }

  private async loadArchiveForTask(task: InternalTask, verifyAllBlobs = false): Promise<VerifiedTaskArchive> {
    if (!task.project?.workspaceStateDirectory || !task.project.archiveSha256) {
      throw new BridgeError('CHECKPOINT_UNAVAILABLE', `No verified checkpoint archive is recorded for task ${task.record.taskId}`);
    }
    const archive = await loadVerifiedTaskArchive(this.config.stateDirectory, task.record.taskId, {
      expectedManifestSha256: task.project.archiveSha256,
      verifyAllBlobs,
    });
    if (
      archive.manifest.sourceDirectory !== task.project.sourceDirectory ||
      !this.archiveCopyMatches(archive.manifest.copyDirectory, task.project)
    ) {
      throw new BridgeError('CHECKPOINT_INVALID', `Archived checkpoint workspace identity mismatch for task ${task.record.taskId}`);
    }
    return archive;
  }

  private async previewTaskUnderLock(task: InternalTask): Promise<{ preview: ChangePreview; archive?: VerifiedTaskArchive }> {
    await this.verifyRetainedOpenCodeWrite(task.project!);
    if (this.isCurrentOccupant(task)) {
      return { preview: await previewProjectCopy(task.project!, this.config) };
    }
    const archive = await this.loadArchiveForTask(task);
    return { preview: previewFromArchive(archive), archive };
  }

  private assertNotQuarantined(taskId: string): void {
    const entry = this.quarantined.get(taskId);
    if (entry) {
      throw new BridgeError(
        'TASK_QUARANTINED',
        `Task ${taskId} is quarantined: ${entry.reason}. Discard it with black_gravity_discard; its recorded paths are not used.`,
      );
    }
  }

  private requireTask(taskId: string, notFoundMessage = `Unknown task: ${taskId}`): InternalTask {
    const task = this.tasks.get(taskId);
    if (task) return task;
    this.assertNotQuarantined(taskId);
    throw new BridgeError('TASK_NOT_FOUND', notFoundMessage);
  }

  private hasQuarantinedCopySibling(project: Pick<ProjectCopy, 'copyDirectory' | 'gitDirectory'>): boolean {
    const copyId = this.projectKey(project);
    const gitId = copyIdentity(project.gitDirectory);
    for (const entry of this.quarantined.values()) {
      for (const hint of entry.copyHints) {
        const hintId = copyIdentity(hint);
        if (workspaceCopyLockPath(hint) === copyId || hintId === gitId) {
          return true;
        }
      }
    }
    return false;
  }

  private refresh(recover = true): void {
    this.assertStateDirectoryUsable();
    const { tasks: stored, quarantined } = this.state.loadWithQuarantine();
    const ownedIds = new Set([...this.tasks.values()].filter(task => task.owned).map(task => task.record.taskId));
    this.quarantined = new Map(
      quarantined
        .filter(entry => !ownedIds.has(entry.taskId))
        .map(entry => [entry.taskId, entry]),
    );
    const lineageProofFailures = new Map<string, string>();
    for (const task of this.tasks.values()) {
      if (task.project && (task.owned || this.isProjectBusy(task.project))) {
        const failure = task.project.modelProofFailure ?? this.modelProofFailure(task.record);
        if (failure) lineageProofFailures.set(this.lineageKey(task), failure);
      }
    }
    const ids = new Set(stored.map(task => task.record.taskId));
    for (const [id, task] of this.tasks) if (!ids.has(id) && !task.owned && (!task.project || !this.isProjectBusy(task.project))) {
      this.tasks.delete(id); this.events.drop(id);
    }
    const interrupted = new Set<string>();
    const landed = new Set<string>();
    const missingCopyProofTasks: InternalTask[] = [];
    const pending = { entries: new Map<string, string>(), conflicted: false };
    this.pendingSnapshots = pending;
    this.events.holdLogs();
    try {
      for (const item of stored) {
        if (pending.conflicted) break;
        item.record.usageIsResume ??= Boolean(item.options.sessionId);
        const existing = this.tasks.get(item.record.taskId);
        if (existing && (existing.owned || this.lockedTaskSnapshots.has(item.record.taskId) ||
            (existing.project && this.isProjectBusy(existing.project)))) {
          if (sameTaskOwner(existing, item)) continue;
          this.releaseTaskReference(existing);
        }
        // A legacy snapshot is sanitized once per file version and redaction context; the key covers the source bytes and the environment secrets.
        // The cached copy is a complete snapshot validated by StateStore.load() like any other, so it replaces the source as a whole. Anyone able to
        // write the state directory could already mark a snapshot as redacted, so the cache only has to stay consistent and current.
        const legacy = item.redacted || !item.fingerprint ? undefined : createHash('sha256').update(item.fingerprint + ':' + redactionContextDigest()).digest('hex');
        const cacheKey = legacy && this.canWriteOwner(item) ? legacy : undefined;
        const cached = cacheKey ? this.state.loadSanitized(item.record.taskId, cacheKey) : undefined;
        if (cached) Object.assign(item, cached);
        if (item.project?.workspaceStateDirectory && path.basename(item.project.copyDirectory) === 'copy') {
          const from = item.project.copyDirectory;
          try {
            const workspace = canonicalWorkspacePaths(item.project.workspaceStateDirectory, item.project.sourceDirectory);
            if (copyIdentity(from) === copyIdentity(legacyWorkspaceCopyPath(workspace.copyDirectory)) &&
                !workspaceDirectoryPresent(from, workspace.stateDirectory) &&
                workspaceDirectoryPresent(workspace.copyDirectory, workspace.stateDirectory)) {
              this.rebaseFixedCopy(item, from, workspace.copyDirectory);
            }
          } catch { /* Unsafe workspace paths are refused under the copy lock. */ }
        }
        const ownProject = item.project;
        let hadProjectProofMarker = false;
        if (item.project) {
          hadProjectProofMarker = Boolean(item.project.modelProofFailure);
          const lKey = item.project.lineageId ?? this.projectKey(item.project);
          const proof = lineageProofFailures.get(lKey) ?? item.project.modelProofFailure ?? this.modelProofFailure(item.record);
          if (proof) {
            lineageProofFailures.set(lKey, proof);
            item.project.modelProofFailure ??= proof;
          }
        }
        // State written by earlier versions may hold unredacted results, reports, messages or tests; every returned field derives from the record.
        const restored = item.redacted ? undefined : sanitizePayload(item.record, RESTORE_LIMITS);
        if (restored && (restored.redacted || restored.truncated)) {
          const { taskId, workingDirectory, copyDirectory, structuredResult } = item.record;
          item.record = { ...restored.value as TaskRecord, taskId, workingDirectory, copyDirectory };
          // The prompt is mirrored in the options and must stay identical for the state to load again.
          item.options = { ...item.options, prompt: item.record.prompt };
          const structured = structuredResult && sanitizePayload(structuredResult.value, RESTORE_LIMITS);
          if (structured && (structured.redacted || structured.truncated)) {
            item.record.structuredResult = { value: structured.value, sha256: createHash('sha256').update(JSON.stringify(structured.value)).digest('hex') };
          } else if (structuredResult) item.record.structuredResult = structuredResult;
          if (restored.truncated) item.record.error ??= { code: 'STATE_RESTORE_TRUNCATED', message: 'Retained state exceeded restore limits and was truncated; discard this task' };
        }
        const task: InternalTask = { record: item.record, options: item.options, ...taskOwnerSchema.parse(item), project: item.project };
        this.tasks.set(item.record.taskId, task);
        if (item.project && !hadProjectProofMarker) missingCopyProofTasks.push(task);
        const events = item.redacted ? item.events : restoredEvents(item.events);
        this.events.restore(item.record.taskId, events, item.cursor);
        // The cache keeps the full sanitized event list, before the in-memory buffer limit.
        // Restoration keeps some record fields, event metadata, the options and the project verbatim, so a copy is cached only when all of them are a fixed point of the sanitizer.
        const verbatim = cacheKey && !cached ? sanitizePayload({ record: item.record, events: events.map(({ taskId, sequence, type, timestamp }) => ({ taskId, sequence, type, timestamp })), options: { ...item.options, prompt: '' }, project: ownProject && { ...ownProject, baseline: [...ownProject.baseline] } }, RESTORE_LIMITS) : undefined;
        if (recover && cacheKey && verbatim && !verbatim.redacted && !verbatim.truncated) {
          if (!this.canRecoverTask(task)) {
            pending.conflicted = true;
            break;
          }
          try { this.state.saveSanitized({ ...item, project: ownProject, events, redacted: true }, cacheKey); }
          catch { /* rebuilt on the next load */ }
        }
        if (this.tasks.get(item.record.taskId) !== task) continue;
        if (recover && !terminal.has(item.record.status) && this.canWriteOwner(item) && item.ownerId !== this.inboxOwnerId) {
          if (!this.isPendingProcessContainerCleanup(task) && item.record.pid && processAlive(item.record.pid)) {
            item.record.error = { code: 'ORPHAN_PROCESS_RUNNING', message: 'The previous bridge stopped but its recorded process is still alive; no automatic replay or PID-based termination' };
          } else {
            interrupted.add(item.record.taskId);
            if (item.completionReady && hasCompletionEvidence(item.record)) this.finish(task, 'completed');
            else this.finish(task, 'failed', 'SERVER_RESTARTED', 'Previous execution was interrupted; inspect its copy before starting new work');
          }
        }
      }
      for (const task of missingCopyProofTasks) {
        if (pending.conflicted) break;
        if (task.project) {
          const failure = lineageProofFailures.get(this.lineageKey(task));
          if (failure) task.project.modelProofFailure ??= failure;
        }
        if (recover && task.project?.modelProofFailure && this.canWriteOwner(task) && !pending.entries.has(task.record.taskId)) {
          this.persist(task.record.taskId);
        }
      }
      // A transitioned task is never transitioned again, so its snapshot must land after the sibling updates its transition produced, or a failed rename would lose them.
      const entries = [...pending.entries]
        .map(([taskId, content]) => ({ taskId, content }))
        .sort((a, b) => (interrupted.has(a.taskId) ? 1 : 0) - (interrupted.has(b.taskId) ? 1 : 0));
      if (!pending.conflicted) pending.conflicted = entries.some(({ taskId }) => {
        const task = this.tasks.get(taskId);
        return !task || !this.canRecoverTask(task);
      });
      if (!pending.conflicted && entries.length > 0) this.state.saveBatch(entries, (taskId, replace) => {
        if (pending.conflicted) return;
        const task = this.tasks.get(taskId);
        if (task && this.publishTaskSnapshot(task, replace, true)) landed.add(taskId);
        else pending.conflicted = true;
      });
    } finally {
      this.pendingSnapshots = undefined;
      // A snapshot that landed is terminal on the next startup, so its log would never be emitted again.
      this.events.releaseLogs(taskId => landed.has(taskId));
    }
    if (pending.conflicted) this.refresh(false);
  }

  getModel(provider?: string): string | undefined {
    this.assertStateDirectoryUsable();
    const resolved = provider ?? this.executor.identity.provider;
    if (!this.executors.has(resolved)) {
      throw new BridgeError('INVALID_PROVIDER', `Unknown provider: ${resolved}`);
    }
    if (resolved === this.executor.identity.provider) {
      const selection = this.state.loadModel();
      return selection === undefined ? this.config.defaultModel : selection.model ?? undefined;
    }
    return this.state.loadModel(resolved)?.model ?? undefined;
  }

  async listModels(provider?: string): Promise<Model[]> {
    const resolved = provider ?? this.executor.identity.provider;
    if (!this.executors.has(resolved)) {
      throw new BridgeError('INVALID_PROVIDER', `Unknown provider: ${resolved}`);
    }
    if (resolved === this.executor.identity.provider) {
      return this.adapter.listModels();
    }
    const executor = this.executorFor(resolved);
    if (typeof executor.listModels !== 'function') {
      throw new BridgeError('EXECUTOR_UNAVAILABLE', `${resolved} executor is unavailable: model listing is not supported`);
    }
    const models = await executor.listModels();
    return models.map(model => ({ id: model.id, name: model.id }));
  }

  get toolProfile() { return this.config.toolProfile; }
  get approvalMode(): ApprovalMode { return this.config.approvalMode; }
  get configurationIssues(): ConfigurationIssue[] {
    if (this.degraded) {
      return this.degradedIssue
        ? [...this.config.configurationIssues, this.degradedIssue]
        : [...this.config.configurationIssues];
    }
    return [...this.config.configurationIssues, ...this.state.readIntegrationRoots().issues];
  }
  get maintenanceIssues(): MaintenanceIssue[] {
    return this.maintenanceIssue ? [{ ...this.maintenanceIssue }] : [];
  }
  private integrationRoots(): string[] {
    if (this.degraded) return [...new Set(this.config.preauthorizedIntegrationRoots)];
    return [...new Set([...this.config.preauthorizedIntegrationRoots, ...this.state.readIntegrationRoots().roots])];
  }
  get preauthorizedProjectCount() { return this.integrationRoots().length; }
  integrationPreauthorized(taskId: string) {
    this.assertStateDirectoryUsable();
    return integrationPreauthorized(this.status(taskId).workingDirectory, this.integrationRoots());
  }
  roles() { return listRoles(this.config.customRoles); }

  getSandboxPolicy(): SandboxPolicySnapshot {
    this.assertStateDirectoryUsable();
    return this.state.loadSandboxPolicy();
  }
  windowsRuntimeStatus(): Promise<PortableNodeStatus> { return portableNodeStatus(this.config.windowsNodeRuntime, this.config.windowsNodeCacheDirectory, undefined, { cacheDirectoryInvalid: this.config.windowsNodeCacheDirectoryInvalid, passive: true }); }
  antiAiCraftStatus(): Promise<CraftStatus> { return craftStatus(this.config); }
  private currentLinuxBwrapStatus(): BubblewrapDetection | undefined {
    const history = this.linuxBwrapMountHistory;
    if (process.platform !== 'linux') {
      return this.linuxBwrapOverride ?? (this.config.testExecutor === 'linux-bwrap' ? detectBubblewrap() : undefined);
    }
    if (this.degraded) return { available: false, code: LINUX_BWRAP_EXCLUSIONS_UNVERIFIED, reason: BWRAP_EXCLUSIONS_REASON };
    // With an explicitly selected executor, a known negative result cannot
    // authorize a probe, a launch, or a switch to another backend.
    if (this.config.testExecutorExplicit && this.linuxBwrapOverride?.available === false) return this.linuxBwrapOverride;
    const exclusions = this.linuxBwrapExclusions();
    if (!exclusions || verifyBwrapMounts([], exclusions, { history }).kind !== 'verified') {
      return { available: false, code: LINUX_BWRAP_EXCLUSIONS_UNVERIFIED, reason: BWRAP_EXCLUSIONS_REASON };
    }
    return this.linuxBwrapOverride ?? detectBubblewrap({
      untrustedDirectories: exclusions, mountHistory: history, collectExclusions: () => this.linuxBwrapExclusions(),
    });
  }
  private canFallbackFromLinuxBwrap(detection: BubblewrapDetection | undefined): boolean {
    return !!detection && !detection.available &&
      (detection.code === 'LINUX_BWRAP_MISSING' || detection.code === 'LINUX_USER_NAMESPACES_BLOCKED');
  }

  private verifyLinuxAutoFallback(frozen: NonNullable<InternalTask['linuxAutoFallback']>, active?: ProjectCopy): NonNullable<InternalTask['linuxAutoFallback']> {
    const { history } = frozen;
    const exclusions = this.verifyLinuxBwrapExclusions(active, frozen.exclusions, history);
    const detection = this.linuxBwrapOverride ?? detectBubblewrap({
      untrustedDirectories: exclusions, mountHistory: history, collectExclusions: () => this.linuxBwrapExclusions(active, exclusions),
    });
    if (!this.canFallbackFromLinuxBwrap(detection)) {
      throw new BridgeError(detection.available ? 'TEST_EXECUTOR_CHANGED' : detection.code ?? 'TEST_EXECUTOR_CHANGED',
        detection.reason ?? 'Linux test executor selection changed; start the test again');
    }
    return { exclusions, history };
  }

  private effectiveTestExecutor(linuxBwrap: BubblewrapDetection | undefined, pendingLinuxProbe = false): TestExecutor {
    if (!this.config.testExecutorExplicit && this.config.testExecutor === 'agy' &&
        (linuxBwrap ? !this.canFallbackFromLinuxBwrap(linuxBwrap) : pendingLinuxProbe)) {
      return 'linux-bwrap';
    }
    return this.config.testExecutor;
  }
  testExecutorStatus(): { selected: TestExecutor; explicit: boolean; linuxBwrap?: BubblewrapDetection } {
    const linuxBwrap = this.currentLinuxBwrapStatus();
    return {
      selected: this.effectiveTestExecutor(linuxBwrap),
      explicit: this.config.testExecutorExplicit,
      ...(linuxBwrap ? { linuxBwrap: { ...linuxBwrap } } : {}),
    };
  }

  async setSandboxPolicy(value: unknown, expectedSha256: string,
    confirm?: (previous: SandboxPolicySnapshot, proposed: SandboxPolicySnapshot) => Promise<boolean>): Promise<SandboxPolicySnapshot> {
    this.assertStateDirectoryUsable();
    const previous = this.state.loadSandboxPolicy();
    if (previous.sha256 !== expectedSha256) throw new BridgeError('SANDBOX_POLICY_CHANGED', 'Reload the current sandbox policy before proposing an update');
    const policy = await normalizeSandboxPolicy(value, this.config.stateDirectory, this.forbiddenDirectories(), this.config, this.config.windowsNodeCacheDirectory);
    const proposed: SandboxPolicySnapshot = { version: 1, policy, sha256: sandboxPolicyDigest(policy) };
    if (this.config.approvalMode === 'ask') {
      if (!confirm) throw new BridgeError('APPROVAL_REQUIRED', 'Sandbox policy updates require confirmation through the MCP client');
      if (!await confirm(previous, proposed)) throw new BridgeError('APPROVAL_DENIED', 'Sandbox policy update was not confirmed');
    }
    const release = this.state.acquire('sandbox-policy');
    try {
      const current = this.state.loadSandboxPolicy();
      if (current.sha256 !== previous.sha256) throw new BridgeError('SANDBOX_POLICY_CHANGED', 'Sandbox policy changed while confirmation was pending');
      const rechecked = await normalizeSandboxPolicy(value, this.config.stateDirectory, this.forbiddenDirectories(), this.config, this.config.windowsNodeCacheDirectory);
      if (sandboxPolicyDigest(rechecked) !== proposed.sha256) {
        throw new BridgeError('SANDBOX_POLICY_CHANGED', 'Sandbox policy proposal changed while confirmation was pending');
      }
      this.state.saveSandboxPolicy(proposed);
      return proposed;
    } finally { release(); }
  }

  async setModel(model: string | null, provider?: string): Promise<string | null> {
    this.assertStateDirectoryUsable();
    const resolved = provider ?? this.executor.identity.provider;
    if (!this.executors.has(resolved)) {
      throw new BridgeError('INVALID_PROVIDER', `Unknown provider: ${resolved}`);
    }
    if (model !== null) {
      const models = await this.listModels(resolved);
      if (!models.some(item => item.id === model)) throw new BridgeError('MODEL_NOT_AVAILABLE', `Model is not listed by ${resolved}: ${model}`);
    }
    this.state.saveModel(model, resolved === this.executor.identity.provider ? undefined : resolved);
    return model;
  }

  private checkAgentPolicySnapshot(saved: ResolvedAgentPolicy): ResolvedAgentPolicy {
    const current = resolveAgentPolicy({ allowedTools: saved.nativeTools, mcpServers: saved.mcpServers.map(server => ({ serverId: server.serverId, tools: server.tools })) }, this.config.allowedAgyTools, this.config.mcpCatalog, saved.mode, '28c48913-763e-4ced-aee4-3fe6f0dd25eb', saved.readOnlyDefault);
    if (current.sha256 !== saved.sha256) throw new BridgeError('AGENT_POLICY_CHANGED', 'The human-configured tool catalog or ceiling changed; start a new task');
    return structuredClone(saved);
  }

  agentPolicyCatalog() {
    const namespace = '28c48913-763e-4ced-aee4-3fe6f0dd25eb';
    return { allowedTools: [...this.config.allowedAgyTools], mcpServers: this.config.mcpCatalog.map(entry => ({
      id: entry.id, description: entry.description ?? null,
      nativeServerName: entry.nativeServerName ?? 'bridge_' + namespace.replaceAll('-', '') + '_' + entry.id.replaceAll('-', '_'),
      tools: structuredClone(entry.tools),
    })) };
  }

  private projectMemory(): ProjectMemoryStore {
    this.assertStateDirectoryUsable();
    return this.memoryStore ??= new ProjectMemoryStore(this.config.stateDirectory, {
      maxEntries: this.config.memoryMaxEntries, maxBytes: this.config.memoryMaxBytes, maxEntryBytes: this.config.memoryMaxEntryBytes,
    });
  }

  private async memoryProject(workingDirectory: string): Promise<string> {
    const directory = await validateWorkingDirectory(workingDirectory, this.forbiddenDirectories());
    await validateRuntimeCacheSeparation(directory, this.config.windowsNodeCacheDirectory);
    await validateProjectRoot(directory);
    return directory;
  }

  async listProjectFiles(workingDirectory: string): Promise<string[]> {
    this.assertStateDirectoryUsable();
    const directory = await validateWorkingDirectory(workingDirectory, this.forbiddenDirectories());
    await validateStateSeparation(directory, this.config.stateDirectory);
    await validateRuntimeCacheSeparation(directory, this.config.windowsNodeCacheDirectory);
    await validateProjectRoot(directory);
    return listProjectFiles(directory, this.config);
  }

  async listMemory(workingDirectory: string) {
    this.assertStateDirectoryUsable();
    const directory = await this.memoryProject(workingDirectory), store = this.projectMemory();
    return { memories: await store.list(directory), limits: store.limits };
  }

  async readMemory(workingDirectory: string, specialist: string, expectedSha256: string, offset = 0, limit = 10000) {
    this.assertStateDirectoryUsable();
    const entry = await this.projectMemory().read(await this.memoryProject(workingDirectory), specialist);
    if (!entry) throw new BridgeError('MEMORY_NOT_FOUND', 'Selected memory does not exist');
    if (entry.sha256 !== expectedSha256) throw new BridgeError('MEMORY_CHANGED', 'Reload memory metadata before reading the current version');
    // Entries written before credential checks keep their identity hash but are never returned in plaintext.
    return { memory: summarizeMemory([entry])![0]!, ...textChunk(redactDiagnostic(entry.text), offset, limit) };
  }

  async writeMemory(workingDirectory: string, specialist: string, text: string, expectedSha256: string | null) {
    this.assertStateDirectoryUsable();
    if (profileReadOnly(this.config.toolProfile)) throw new BridgeError('PROFILE_READ_ONLY', 'This profile cannot change private memory');
    if (containsCredential(text)) throw new BridgeError('INPUT_SECRET_DETECTED', 'Private memory cannot store credential-like values; remove them and retry');
    const entry = await this.projectMemory().write(await this.memoryProject(workingDirectory), specialist, { text, expectedSha256 });
    return { memory: summarizeMemory([entry])![0]! };
  }

  async removeMemory(workingDirectory: string, specialist: string, expectedSha256: string) {
    this.assertStateDirectoryUsable();
    if (profileReadOnly(this.config.toolProfile)) throw new BridgeError('PROFILE_READ_ONLY', 'This profile cannot remove private memory');
    return this.projectMemory().remove(await this.memoryProject(workingDirectory), specialist, expectedSha256);
  }

  private checkTaskSpace(input: {
    workingDirectory?: string;
    provider?: string;
    project?: ProjectCopy;
    contextProject?: ProjectCopy;
    skillBytes?: number;
    archiveTaskIds?: readonly string[];
  } = {}): void {
    const { workingDirectory, provider, project, contextProject, skillBytes = 0, archiveTaskIds = [] } = input;
    const state = this.config.stateDirectory;
    const destinations = [state, os.tmpdir(), ...checkpointStoragePaths(state)];
    if (workingDirectory && (!project || project.workspaceStateDirectory)) {
      const workspace = canonicalWorkspacePaths(state, workingDirectory);
      destinations.push(workspace.copyDirectory, workspace.gitDirectory, legacyWorkspaceCopyPath(workspace.copyDirectory));
    }
    for (const candidate of [project, contextProject]) {
      if (candidate) destinations.push(candidate.copyDirectory, candidate.gitDirectory);
    }
    for (const taskId of archiveTaskIds) destinations.push(...checkpointStoragePaths(state, taskId));
    if (provider === 'opencode') {
      const canonicalState = realpathSync.native(state);
      destinations.push(openCodeRuntimeDataPath(canonicalState));
      if (project) destinations.push(openCodeRuntimeDataPath(canonicalState, this.openCodeWriteRuntime(project).key));
    }
    const estimate = this.config.maxCopyBytes * 3 + skillBytes + (provider === 'opencode' ? openCodePreparationBytes : 0);
    checkDiskSpace(destinations, estimate, this.config.minimumFreeBytes);
  }

  private previousRun<T extends Pick<InternalTask, 'record' | 'project'>>(
    tasks: readonly T[], workingDirectory: string, taskId?: string, sessionId?: string,
  ): T | undefined {
    if (taskId) return tasks.find(task => task.record.taskId === taskId);
    if (sessionId) return [...tasks].reverse().find(task => task.record.sessionId === sessionId &&
      task.record.workingDirectory === workingDirectory && task.project &&
      !(task.record.error?.code === 'STATE_PERSISTENCE_FAILED' && !task.record.startedAt));
  }

  private runProvider(requested: string | undefined, previous: Pick<InternalTask, 'record'> | undefined): string {
    const inherited = previous?.record.execution?.provider ?? 'agy';
    return requested ?? (previous && this.executors.has(inherited) ? inherited : this.executor.identity.provider);
  }

  async resume(options: RunOptions, resumeTaskId?: string): Promise<TaskRecord> {
    this.assertStateDirectoryUsable();
    if (Boolean(options.sessionId) === Boolean(resumeTaskId)) throw new BridgeError('INVALID_SESSION', `Resume requires exactly one of taskId or sessionId. ${RESUME_GUIDANCE}`);
    return this.run(options, resumeTaskId);
  }

  async run(options: RunOptions, resumeTaskId?: string, linuxAutoFallback?: InternalTask['linuxAutoFallback']): Promise<TaskRecord> {
    this.assertStateDirectoryUsable();
    this.checkTaskSpace({ provider: options.provider });
    options = { ...options };
    delete options.resumeFromTaskId;
    const requestedProvider = options.provider;
    if (requestedProvider !== undefined && !this.executors.has(requestedProvider)) {
      throw new BridgeError('INVALID_PROVIDER', `Unknown provider: ${requestedProvider}`);
    }
    delete options.group;
    if (!options.groupAdmission) delete options.peerContext;
    else if (options.peerContext) {
      options.peerContext = peerContextSchema.parse(options.peerContext);
      if (options.peerContext.groupId.toLowerCase() !== options.groupAdmission.groupId.toLowerCase() || options.peerContext.nodeKey !== options.groupAdmission.nodeKey) throw new BridgeError('INVALID_GROUP', 'Peer context differs from group admission');
    }
    if (!options.sourceMessage) delete options.peerOrigin;
    if (options.groupAdmission && (options.sessionId || resumeTaskId)) throw new BridgeError('INVALID_GROUP', 'Group admission starts a new session');
    delete options.memorySnapshots; // Internal snapshots are resolved only by the bridge.
    const initialRoleDefinition = options.sessionId || resumeTaskId ? undefined : resolveRole(options.role ?? 'implementer', this.config.customRoles);
    if (initialRoleDefinition) {
      const { skills, includePaths, memory } = options;
      options = applyRoleDefaults(options, initialRoleDefinition);
      if (options.contextTaskId) options = { ...options, skills, includePaths, memory };
    }
    const policyInputsSupplied = options.allowedTools !== undefined || options.mcpServers !== undefined;
    if (options.groupAdmission && options.mcpServers === undefined) options.mcpServers = [];
    if (options.memory !== undefined) options.memory = memorySelectionSchema.parse(options.memory);
    if (options.effort !== undefined) effortSchema.parse(options.effort);
    if (profileReadOnly(this.config.toolProfile)) {
      if (options.mode === 'write') throw new BridgeError('PROFILE_READ_ONLY', 'This tool profile only permits read-only tasks');
      options = { ...options, mode: 'read-only' };
    }
    if (this.stopped) throw new BridgeError('AGY_PROCESS_FAILED', 'Server is shutting down');
    validatePrompt(options.prompt, this.config.maxPromptChars);
    if (options.deliveryMode !== undefined) deliveryModeSchema.parse(options.deliveryMode);
    if (options.skills !== undefined) {
      const parsed = providedSkillsSchema.safeParse(options.skills);
      if (!parsed.success) throw new BridgeError('INVALID_SKILL_INPUT', 'Invalid supplied skill bundles');
      const bytes = providedSkillBytes(parsed.data);
      if (bytes > MAX_TOTAL_BUNDLES_BYTES) throw new BridgeError('COPY_LIMIT_EXCEEDED', 'Supplied skills exceed the 1 MiB text budget');
      options = { ...options, skills: parsed.data };
    }
    if (options.acceptanceCriteria !== undefined) criteriaSchema.parse(options.acceptanceCriteria);
    if (options.outputSchema !== undefined) options.outputSchema = validateOutputSchema(options.outputSchema);
    if (options.artifactPaths !== undefined) options.artifactPaths = [...artifactPathsSchema.parse(options.artifactPaths)];
    assertSecretExclusionsUsable(this.config);
    const workingDirectory = await validateWorkingDirectory(options.workingDirectory, this.forbiddenDirectories());
    await validateRuntimeCacheSeparation(workingDirectory, this.config.windowsNodeCacheDirectory);
    if (options.groupAdmission) {
      await validateStateSeparation(workingDirectory, this.config.stateDirectory);
      if (options.workingDirectory !== workingDirectory) throw new BridgeError('GROUP_CHANGED', 'Group project no longer resolves to its saved canonical directory');
    }
    if (options.isolateWorktree === false) throw new BridgeError('ISOLATION_REQUIRED', 'Direct execution in the source project is disabled');
    // The first admission check is read-only: no availability/catalog probes
    // (or registry writes) until we know the selected provider and storage roots.
    const retained = resumeTaskId || options.sessionId || options.contextTaskId
      ? this.state.loadWithQuarantine().tasks : [];
    const admissionPrevious = this.previousRun(retained, workingDirectory, resumeTaskId, options.sessionId);
    const admissionContext = retained.find(item => item.record.taskId === options.contextTaskId &&
      item.record.workingDirectory === workingDirectory);
    const admissionProvider = this.runProvider(requestedProvider, admissionPrevious);
    const taskId = randomUUID();
    // A new session has not installed its permanent bundles yet. Budget the
    // validated total cap once, inclusive of supplied skills, not in addition to them.
    const skillBytes = !resumeTaskId && !options.sessionId && !options.contextTaskId ? MAX_TOTAL_BUNDLES_BYTES :
      providedSkillBytes(options.skills) || (admissionPrevious?.project?.providedSkills?.length ||
        admissionContext?.project?.providedSkills?.length ? MAX_TOTAL_BUNDLES_BYTES : 0);
    const archiveTaskIds = [taskId, ...(admissionPrevious ? [admissionPrevious.record.taskId] : []),
      ...(admissionContext ? [admissionContext.record.taskId] : [])];
    this.checkTaskSpace({ workingDirectory, provider: admissionProvider, skillBytes, archiveTaskIds,
      project: admissionPrevious?.record.workingDirectory === workingDirectory ? admissionPrevious.project : undefined,
      contextProject: admissionContext?.project });
    let resolvedPreLockExecutor: ExecutionAdapter | undefined;
    if (requestedProvider !== undefined) {
      resolvedPreLockExecutor = await this.requireAvailableExecutor(requestedProvider);
      if (resolvedPreLockExecutor instanceof AgyExecutionAdapter) assertAgyPathUsable(this.config);
      else if (policyInputsSupplied) {
        throw new BridgeError('INVALID_AGENT_POLICY', `${requestedProvider} tasks use the bridge's fixed file tools; allowedTools and mcpServers apply only to agy`);
      }
    } else if (!options.sessionId && !resumeTaskId && this.executor instanceof AgyExecutionAdapter) {
      assertAgyPathUsable(this.config);
    }
    const preLockSessionPattern = (resolvedPreLockExecutor
      ? resolvedPreLockExecutor instanceof AgyExecutionAdapter
      : this.executors.size === 1 && this.executor instanceof AgyExecutionAdapter)
      ? /^[a-zA-Z0-9-]{1,128}$/
      : /^[a-zA-Z0-9_-]{1,128}$/;
    if (options.sessionId && !preLockSessionPattern.test(options.sessionId)) throw new BridgeError('INVALID_SESSION', `Invalid conversation ID. ${RESUME_GUIDANCE}`);
    const releaseRegistry = this.state.acquire('registry');
    let transientProjectRelease: (() => void) | undefined;
    let transientProjectLock: string | undefined;
    try {
      this.refresh();
      if (options.groupAdmission) {
        const admission = groupAdmissionSchema.parse(options.groupAdmission);
        const existing = [...this.tasks.values()].find(task => task.record.group?.groupId.toLowerCase() === admission.groupId.toLowerCase() &&
          task.record.group.nodeKey === admission.nodeKey && task.record.group.rootTaskId.toLowerCase() === task.record.taskId.toLowerCase());
        if (existing) {
          if (existing.record.workingDirectory !== workingDirectory || existing.record.group!.definitionSha256 !== admission.definitionSha256 ||
              existing.record.group!.owner !== admission.owner) throw new BridgeError('INVALID_GROUP', 'Group admission identity changed');
          return this.status(existing.record.taskId);
        }
      }
      const validateResumeLineage = (target: InternalTask): void => {
        const lineageTasks = [...this.tasks.values()].filter(candidate =>
          this.sameLineage(candidate, target) && !(candidate.record.error?.code === 'STATE_PERSISTENCE_FAILED' && !candidate.record.startedAt));
        if (lineageTasks.some(candidate => !terminal.has(candidate.record.status) || candidate.record.integratedAt || candidate.record.discardedAt)) {
          throw new BridgeError('INVALID_SESSION', RESUME_REFUSED);
        }
        if (target.record.mode === 'write' && (target.record.execution?.provider ?? this.executor.identity.provider) === 'opencode') {
          for (const candidate of lineageTasks) this.assertTaskWritable(candidate);
        }
        const targetIndex = lineageTasks.indexOf(target);
        if (targetIndex >= 0) {
          for (let i = targetIndex + 1; i < lineageTasks.length; i++) {
            const later = lineageTasks[i]!;
            if (this.isSecurityOrViolationFailure(later.record)) {
              throw new BridgeError('INVALID_SESSION', RESUME_REFUSED);
            }
          }
        }
      };
      const resumeSource = resumeTaskId ? this.tasks.get(resumeTaskId) : undefined;
      if (resumeTaskId) {
        if (!resumeSource) this.assertNotQuarantined(resumeTaskId);
        if (!resumeSource?.project || resumeSource.record.workingDirectory !== workingDirectory ||
          !this.isTaskResumableStatus(resumeSource.record)) {
          throw new BridgeError('INVALID_SESSION', RESUME_REFUSED);
        }
        validateResumeLineage(resumeSource);
        options.resumeFromTaskId = resumeSource.record.taskId;
        if (resumeSource.record.sessionId) {
          options.sessionId = resumeSource.record.sessionId;
        } else {
          delete options.sessionId;
        }
      }
      const contextSource = options.contextTaskId ? this.tasks.get(options.contextTaskId) : undefined;
      if (options.contextTaskId && !contextSource) this.assertNotQuarantined(options.contextTaskId);
      if (options.contextTaskId && (options.sessionId || resumeTaskId || !contextSource?.project || contextSource.record.status !== 'completed' ||
        contextSource.record.integratedAt || contextSource.record.discardedAt || contextSource.record.workingDirectory !== workingDirectory)) {
        throw new BridgeError('INVALID_CONTEXT', 'Context requires a completed, retained, non-integrated task in the same project; use a new session');
      }
      let previous: InternalTask | undefined = resumeSource;
      if (!previous && options.sessionId) {
        previous = this.previousRun([...this.tasks.values()], workingDirectory, undefined, options.sessionId);
        if (!previous || !this.isTaskResumableStatus(previous.record)) {
          throw new BridgeError('INVALID_SESSION', RESUME_REFUSED);
        }
        validateResumeLineage(previous);
        options.resumeFromTaskId = previous.record.taskId;
      }
      const targetProvider = this.runProvider(requestedProvider, previous);
      this.checkTaskSpace({ workingDirectory, provider: targetProvider, skillBytes, archiveTaskIds,
        project: previous?.project, contextProject: contextSource?.project });
      const executor = resolvedPreLockExecutor ?? await this.requireAvailableExecutor(targetProvider);
      if (!resolvedPreLockExecutor && executor instanceof AgyExecutionAdapter) assertAgyPathUsable(this.config);
      if (options.sessionId) {
        const sessionIdPattern = executor instanceof AgyExecutionAdapter ? /^[a-zA-Z0-9-]{1,128}$/ : /^[a-zA-Z0-9_-]{1,128}$/;
        if (!sessionIdPattern.test(options.sessionId)) throw new BridgeError('INVALID_SESSION', `Invalid conversation ID. ${RESUME_GUIDANCE}`);
      }
      if (previous) {
        this.assertResumeProvider(previous.record, executor);
      }
      if (!(executor instanceof AgyExecutionAdapter) && policyInputsSupplied) {
        throw new BridgeError('INVALID_AGENT_POLICY', `${executor.identity.provider} tasks use the bridge's fixed file tools; allowedTools and mcpServers apply only to agy`);
      }
      if (previous?.record.group) options.parentTaskId = previous.record.taskId;
      if (previous?.record.group && new GroupStore(this.config.stateDirectory).read(previous.record.group.groupId).state !== 'running') throw new BridgeError('GROUP_CLOSED', 'Start or resume the group coordinator before another conversation turn');
      if (previous?.record.group) {
        const group = new GroupStore(this.config.stateDirectory).read(previous.record.group.groupId);
        if (group.definition.workflow && group.nodes[previous.record.group.nodeKey]?.checkpoint) throw new BridgeError('WORKFLOW_NODE_CLOSED', 'Checkpointed workflow outputs cannot be changed by another conversation turn');
      }
      const budgetGroup = options.groupAdmission ?? previous?.record.group;
      if (budgetGroup) this.checkGroupBudget(budgetGroup.groupId);
      if (previous?.project && this.isProjectBusy(previous.project)) throw new BridgeError('TASK_NOT_READY', 'The copy is being reviewed or removed');
      if (previous?.project && this.hasQuarantinedCopySibling(previous.project)) throw new BridgeError('TASK_NOT_READY', 'Another snapshot of this copy is quarantined');
      if (previous && executor instanceof AgyExecutionAdapter && !previous.record.agentPolicy && this.config.enforceAgentPolicy) throw new BridgeError('AGENT_POLICY_CHANGED', 'This legacy session has no enforced policy; start a new task under the configured human ceiling');
      if (previous && (options.allowedTools !== undefined || options.mcpServers !== undefined)) throw new BridgeError('INVALID_AGENT_POLICY', 'Resume retains its original tool policy; use a new task to select different tools');
      if (previous && options.includePaths !== undefined) throw new BridgeError('INVALID_INCLUDE_PATH', 'A resumed task reuses its original file selection');
      if (previous && options.acceptanceCriteria !== undefined) throw new BridgeError('INVALID_CRITERIA', 'A resumed task retains its original acceptance criteria');
      if ((previous || contextSource) && options.skills !== undefined) throw new BridgeError('INVALID_SKILLS', 'Resume and handoff retain supplied skills; new bundles require a new task');
      assertAntiAiCraftDirectoryUsable(this.config);
      const selectedModel = options.model !== undefined ? options.model : previous ? previous.record.model : this.getModel(executor.identity.provider);
      const model = selectedModel === null ? undefined : selectedModel;
      const role = roleSchema.parse(options.role ?? previous?.record.role ?? 'implementer');
      const roleDefinition = previous?.record.roleDefinition ?? initialRoleDefinition ?? resolveRole(role, this.config.customRoles);
      const mode = options.mode ?? previous?.record.mode ?? (roleDefinition.baseRole === 'implementer' ? 'write' : 'read-only');
      if (previous?.record.mode === 'read-only' && executor instanceof AgyExecutionAdapter && !previous.record.agentPolicy) {
        throw new BridgeError('AGENT_POLICY_CHANGED', 'This legacy read-only session has no enforced policy; start a new read-only task');
      }
      if (model && mode === 'write' && executor instanceof OpenCodeExecutionAdapter) {
        await validateStateSeparation(workingDirectory, this.config.stateDirectory);
        if (roleDefinition.baseRole !== 'implementer') throw new BridgeError('INVALID_ROLE', 'Roles based on planner and reviewer require read-only mode');
        if (previous && mode !== previous.record.mode) throw new BridgeError('INVALID_MODE', 'A resumed task must retain its original mode');
        await executor.validateWriteModel(model, workingDirectory, this.config.stateDirectory);
      }
      // Resumes and handoffs keep the snapshot they started with; only new sessions resolve the installed one.
      if (previous || contextSource) {
        options.craft = (previous ?? contextSource)!.options.craft;
        if (!options.craft) throw new BridgeError('CRAFT_REQUIRED', CRAFT_REQUIRED_MESSAGE);
      } else if (!options.sessionId) {
        const craft = await prepareCraft(this.config);
        const skills = mergePermanentSkills(craft.permanent, options.skills ?? []);
        if (!providedSkillsSchema.safeParse(skills).success) throw new BridgeError('INVALID_SKILL_INPUT', 'The two permanent Anti-AI Craft skills plus supplied skills exceed the bundle limits');
        const bytes = providedSkillBytes(skills);
        if (bytes > MAX_TOTAL_BUNDLES_BYTES) throw new BridgeError('COPY_LIMIT_EXCEEDED', 'Permanent and supplied skills exceed the 1 MiB text budget');
        options = { ...options, skills, craft: craft.selection };
      }
      if (previous && options.outputSchema !== undefined) throw new BridgeError('INVALID_SCHEMA', 'A resumed task retains its original structured output schema');
      if (previous && options.artifactPaths !== undefined) throw new BridgeError('INVALID_ARTIFACT_PATHS', 'A resumed task retains its original artifact paths');
      if (previous && options.memory !== undefined) throw new BridgeError('INVALID_MEMORY_SELECTION', 'Resume retains its original private memory snapshots; start a new task to select different memory');
      if (previous || (contextSource && options.memory === undefined)) {
        options.memorySnapshots = structuredClone((previous ?? contextSource)!.options.memorySnapshots);
      } else if (options.memory !== undefined) {
        await validateProjectRoot(workingDirectory);
        const snapshots: MemorySnapshot[] = [];
        for (const selection of options.memory) {
          const entry = await this.projectMemory().read(workingDirectory, selection.specialist);
          if (!entry) throw new BridgeError('MEMORY_NOT_FOUND', 'Selected memory does not exist: ' + selection.specialist);
          if (entry.sha256 !== selection.sha256) throw new BridgeError('MEMORY_CHANGED', 'Selected private memory changed; review its current content before dispatch');
          if (containsCredential(entry.text)) throw new BridgeError('INPUT_SECRET_DETECTED', 'Selected private memory contains a credential-like value; rewrite it before dispatch: ' + selection.specialist);
          snapshots.push(entry);
        }
        options.memorySnapshots = memorySnapshotsSchema.parse(snapshots);
      }
      options.memory = options.memorySnapshots?.map(({ specialist, sha256 }) => ({ specialist, sha256 }));
      options.outputSchema = previous?.record.outputSchema ?? options.outputSchema;
      options.artifactPaths = previous?.record.artifactPaths ?? options.artifactPaths;
      if (options.outputSchema !== undefined) options.outputSchema = validateOutputSchema(options.outputSchema);
      if (options.artifactPaths !== undefined) options.artifactPaths = [...artifactPathsSchema.parse(options.artifactPaths)];
      let verifiedResumeArchive: VerifiedTaskArchive | undefined;
      if (previous?.project) {
        await this.assertProcessesReconciled(previous.record);
        if (executor instanceof OpenCodeExecutionAdapter) {
          const { stateDirectory, key } = this.openCodeWriteRuntime(previous.project);
          assertOpenCodeDataLayout(stateDirectory, key, Boolean(options.sessionId), previous.record.mode === 'read-only');
        }
        if (previous.project.workspaceStateDirectory) {
          const occupant = this.isCurrentOccupant(previous);
          if (occupant) {
            if (previous.record.status === 'completed') {
              await assertManagedCopyPresent(previous.project);
              await verifyProvidedSkills(previous.project.copyDirectory, previous.project.providedSkills ?? []);
            } else {
              try {
                await assertManagedCopyPresent(previous.project);
                await verifyManagedCopy(previous.project);
                await assertNoAgentConfigInCopy(previous.project, previous.record.mode ?? 'write');
              } catch {
                throw new BridgeError('INVALID_SESSION', RESUME_REFUSED);
              }
            }
            if (previous.project.archiveSha256) {
              try {
                verifiedResumeArchive = await this.loadArchiveForTask(previous);
              } catch {
                throw new BridgeError('INVALID_SESSION', RESUME_REFUSED);
              }
            } else if (
              previous.record.status === 'failed' &&
              previous.record.error?.code === 'SERVER_RESTARTED' &&
              !previous.project.archivedAt
            ) {
              try {
                verifiedResumeArchive = await this.withProject(previous.project, async () =>
                  this.recoverInterruptedCheckpointUnderLock(previous!),
                );
              } catch {
                throw new BridgeError('INVALID_SESSION', RESUME_REFUSED);
              }
            }
          } else if (previous.project.archiveSha256) {
            try {
              verifiedResumeArchive = await this.loadArchiveForTask(previous);
            } catch {
              throw new BridgeError('INVALID_SESSION', RESUME_REFUSED);
            }
          } else {
            throw new BridgeError('INVALID_SESSION', RESUME_REFUSED);
          }
        } else {
          await assertManagedCopyPresent(previous.project);
          await verifyProvidedSkills(previous.project.copyDirectory, previous.project.providedSkills ?? []);
        }
      }
      options.handoff ??= previous?.record.handoff;
      if (previous) options.peerContext = structuredClone(previous.options.peerContext);
      if (options.peerOrigin) {
        options.peerOrigin = peerOriginSchema.parse(options.peerOrigin);
        const item = this.tasks.get(options.sourceMessage!.taskId)?.record.inbox?.find(item => item.messageId === options.sourceMessage!.messageId);
        if (!previous?.record.group || JSON.stringify(item?.peerOrigin) !== JSON.stringify(options.peerOrigin) ||
            options.peerOrigin.groupId.toLowerCase() !== previous.record.group.groupId.toLowerCase() || item?.text !== options.prompt) {
          throw new BridgeError('INVALID_PEER_MESSAGE', 'Peer continuation does not match its persisted input');
        }
      }
      const acceptanceCriteria = previous?.record.acceptanceCriteria ?? options.acceptanceCriteria ?? contextSource?.record.acceptanceCriteria;
      if (previous && options.effort !== undefined && options.effort !== previous.record.effort) {
        throw new BridgeError('INVALID_EFFORT', 'A resumed task retains its original effort');
      }
      options.effort ??= previous?.record.effort;
      const timeoutSeconds = options.timeoutSeconds ?? previous?.options.timeoutSeconds ?? this.config.defaultTimeoutSeconds;
      if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 86400) {
        throw new BridgeError('INVALID_TIMEOUT', 'timeoutSeconds must be between 1 and 86400');
      }
      if (executor instanceof OpenCodeExecutionAdapter && (!model || mode === 'read-only')) {
        await validateStateSeparation(workingDirectory, this.config.stateDirectory);
        executor.assertWriteSource(workingDirectory);
      }
      if (model && !(mode === 'write' && executor instanceof OpenCodeExecutionAdapter)) {
        const models = await this.listModels(executor.identity.provider);
        if (!models.some(item => item.id === model)) throw new BridgeError('MODEL_NOT_AVAILABLE', `Model is not listed by ${executor.identity.provider}: ${model}`);
      }
      if (previous && role !== (previous.record.role ?? 'implementer')) throw new BridgeError('INVALID_ROLE', 'A resumed task retains its original role');
      if (roleDefinition.baseRole !== 'implementer' && mode !== 'read-only') throw new BridgeError('INVALID_ROLE', 'Roles based on planner and reviewer require read-only mode');
      if (roleDefinition.baseRole !== 'implementer' && options.outputSchema !== undefined) throw new BridgeError('INVALID_ROLE', 'Structured output schema requires an implementer base role');
      if (!['write', 'read-only'].includes(mode)) throw new BridgeError('INVALID_MODE', 'mode must be write or read-only');
      if (mode === 'read-only' && options.nativeTest) throw new BridgeError('TASK_NOT_READY', 'Tests require a completed write task with a CLI conversation');
      if (!(executor instanceof AgyExecutionAdapter)) {
        delete options.allowedTools;
        delete options.mcpServers;
        delete options.agentPolicy;
      } else if (previous?.record.agentPolicy) {
        options.agentPolicy = this.checkAgentPolicySnapshot(previous.record.agentPolicy);
      } else if (options.allowedTools !== undefined || options.mcpServers !== undefined) {
        const selection = agentPolicySelectionSchema.parse({ allowedTools: options.allowedTools, mcpServers: options.mcpServers });
        options.agentPolicy = resolveAgentPolicy(selection, this.config.allowedAgyTools, this.config.mcpCatalog, mode, '28c48913-763e-4ced-aee4-3fe6f0dd25eb');
      } else if (contextSource?.record.agentPolicy && !contextSource.record.agentPolicy.readOnlyDefault) {
        const source = contextSource.record.agentPolicy;
        options.agentPolicy = resolveAgentPolicy({ allowedTools: source.nativeTools.filter(tool => mode !== 'read-only' || ['finish', 'view_file'].includes(tool)),
          mcpServers: source.mcpServers.flatMap(server => { const tools = server.tools.filter(name => mode !== 'read-only' || this.config.mcpCatalog.find(entry => entry.id === server.serverId)?.tools.some(tool => tool.name === name && tool.readOnly)); return tools.length ? [{ serverId: server.serverId, tools }] : []; }) },
          this.config.allowedAgyTools, this.config.mcpCatalog, mode, '28c48913-763e-4ced-aee4-3fe6f0dd25eb');
      } else if (mode === 'read-only' || this.config.enforceAgentPolicy) {
        options.agentPolicy = resolveAgentPolicy({}, this.config.allowedAgyTools, this.config.mcpCatalog, mode, '28c48913-763e-4ced-aee4-3fe6f0dd25eb', !this.config.enforceAgentPolicy);
      } else delete options.agentPolicy;
      if (previous && mode !== previous.record.mode) throw new BridgeError('INVALID_MODE', 'A resumed task must retain its original mode');
      if (this.queue.length >= this.config.maxQueuedTasks) {
        throw new BridgeError('QUEUE_FULL', 'Task queue is full');
      }
      options.deliveryMode ??= previous?.record.deliveryMode ?? contextSource?.record.deliveryMode ?? 'events';
      options.roleDefinition = roleDefinition;
      if (previous && !options.nativeTest) {
        const knownCause = this.knownResumeCause(previous.record);
        if (options.sessionId) {
          if (previous.record.status !== 'completed' || !this.isCurrentOccupant(previous)) {
            options.resumeContext = {
              hasConversation: true,
              previousTaskId: previous.record.taskId,
              previousStatus: previous.record.status,
              ...(knownCause ? { knownCause } : {}),
            };
          }
        } else {
          let doneFiles: string[] = [];
          if (verifiedResumeArchive) {
            doneFiles = previewFromArchive(verifiedResumeArchive).files.map(file => file.path);
          } else if (previous.project && this.isCurrentOccupant(previous)) {
            doneFiles = (await previewProjectCopy(previous.project, this.config)).files.map(file => file.path);
          }
          options.resumeContext = {
            hasConversation: false,
            previousTaskId: previous.record.taskId,
            previousStatus: previous.record.status,
            ...(knownCause ? { knownCause } : {}),
            doneFiles,
            remainingSummary: this.summarizeRemainingWork(previous, acceptanceCriteria, mode),
          };
        }
      }
      if (contextSource?.project) {
        if (options.includePaths) throw new BridgeError('INVALID_CONTEXT', 'A context task uses the existing copy selection');
        options.handoff = await this.withTaskRead(contextSource, async archive => {
          const preview = archive ? previewFromArchive(archive) : await previewProjectCopy(contextSource.project!, this.config);
          const treeSha256 = archive ? archive.manifest.treeSha256 : await fingerprintProjectCopy(contextSource.project!, this.config);
          if (treeSha256 !== options.expectedContextSha256) throw new BridgeError('CONTEXT_CHANGED', 'Context files changed; inspect the context again');
          if (contextSource.project!.workspaceStateDirectory && !contextSource.project!.archiveSha256) {
            const releaseSnapshot = this.lockTaskSnapshot(contextSource.record.taskId, false)!;
            try {
              this.assertTaskWritable(contextSource);
              const manifest = await archiveTaskCheckpoint({
                stateDirectory: this.config.stateDirectory,
                taskId: contextSource.record.taskId,
                lineageId: contextSource.project!.lineageId ?? randomUUID(),
                mode: contextSource.record.mode ?? 'write',
                project: contextSource.project!,
                limits: this.config,
                artifacts: contextSource.record.artifacts,
              });
              contextSource.project!.archivedAt = manifest.archivedAt;
              contextSource.project!.archiveSha256 = manifest.manifestSha256;
              this.persist(contextSource.record.taskId);
            } finally { releaseSnapshot(); }
          }
          options.handoffArchiveSha256 = contextSource.project!.archiveSha256;
          return handoffSchema.parse({
            sourceTaskId: contextSource.record.taskId, sourceRole: contextSource.record.role ?? 'implementer',
            sourceModel: contextSource.record.model ?? null, treeSha256, patchSha256: preview.sha256,
            decisions: { source: 'client-reported', items: decisionsSchema.parse(options.decisions ?? contextSource.record.handoff?.decisions.items ?? []) },
            files: preview.files.map(file => file.path), acceptanceCriteria: contextSource.record.acceptanceCriteria ?? [],
            reports: [...(contextSource.record.handoff?.reports ?? []), ...(contextSource.record.report ?
              [{ taskId: contextSource.record.taskId, role: contextSource.record.report.role, data: contextSource.record.report.data }] : [])],
            tests: (contextSource.record.tests ?? []).map(test => ({ command: test.command, exitCode: test.exitCode, source: test.source, sha256: test.sha256,
              stale: test.sha256 !== preview.sha256 || (test.treeSha256 !== undefined && test.treeSha256 !== treeSha256) })),
          });
        });
      }
      options.providedSkills = (previous?.project ?? contextSource?.project)?.providedSkills;
      taskPrompt({ ...options, role, acceptanceCriteria }, this.config.maxPromptChars,
        executor instanceof OpenCodeExecutionAdapter && roleDefinition.baseRole !== 'planner' ? 'opencode' : 'agy');
      if (previous && !previous.project) throw new BridgeError('INVALID_SESSION', RESUME_REFUSED);
      const canonical = canonicalWorkspacePaths(this.config.stateDirectory, workingDirectory);
      const hasActiveOnRoot = [...this.tasks.values()].some(t =>
        !terminal.has(t.record.status) && copyIdentity(t.record.workingDirectory) === copyIdentity(workingDirectory));
      if (previous) {
        if (!hasActiveOnRoot) {
          transientProjectLock = this.projectLock(previous.project!);
          transientProjectRelease = this.state.acquire(transientProjectLock);
        }
        // Integration and discard may have ended during the awaits above.
        this.refresh();
        if (resumeTaskId && !this.tasks.has(resumeTaskId)) this.assertNotQuarantined(resumeTaskId);
        previous = this.tasks.get(previous.record.taskId);
        if (!previous?.project || !this.isTaskResumableStatus(previous.record)) throw new BridgeError('INVALID_SESSION', RESUME_REFUSED);
        validateResumeLineage(previous);
        if (this.hasQuarantinedCopySibling(previous.project)) throw new BridgeError('TASK_NOT_READY', 'Another snapshot of this copy is quarantined');
        if (!hasActiveOnRoot && previous.project.workspaceStateDirectory) {
          const meta = readWorkspaceMetadata(canonical.metadataPath);
          const isExactLive = this.isPositiveLiveOccupant(previous, meta, workingDirectory);
          const tamperedOccupant = isExactLive
            ? undefined
            : await this.detectTamperedSameLineageLiveOccupant(previous, meta, workingDirectory);
          const exemptTaskId = isExactLive ? previous.record.taskId : tamperedOccupant?.occupant.record.taskId;
          await this.ensureRootReadyForReuse(workingDirectory, {
            ...(exemptTaskId ? { allowUnarchivedOccupantTaskId: exemptTaskId } : {}),
            lockHeld: true,
          });
        }
        if (previous.project.archiveSha256) {
          options.parentArchiveSha256 = previous.project.archiveSha256;
        }
      }
      // Make the named directory available for manual /projects registration
      // even if project admission will refuse the old registry entry.
      if (!hasActiveOnRoot && (!previous || previous.project?.workspaceStateDirectory) &&
          workspaceDirectoryPresent(legacyWorkspaceCopyPath(canonical.copyDirectory), canonical.stateDirectory)) {
        const releaseMigration = transientProjectRelease ? undefined : this.state.acquire(copyLockName(canonical.copyDirectory));
        try {
          if (!previous) await this.ensureRootReadyForReuse(workingDirectory, { lockHeld: true });
          await this.moveLegacyWorkspace(workingDirectory);
          if (previous) previous = this.requireTask(previous.record.taskId);
        } finally { releaseMigration?.(); }
      }
      const agyProject = await this.admitAgyProject(executor, workingDirectory, !!previous, previous?.record.agyProject);
      if (this.tasks.size >= this.config.maxRetainedTasks) {
        const previousId = previous?.record.taskId;
        const candidates = [...this.tasks.values()].filter(task => terminal.has(task.record.status) &&
          task.record.taskId !== contextSource?.record.taskId && !this.hasPendingInbox(task.record) &&
          !(options.sourceMessage && task.record.taskId === previousId));
        const evictedId = await this.makeRetentionSlot(candidates, previousId, transientProjectLock);
        if (previousId && previousId !== evictedId) {
          previous = this.tasks.get(previousId);
          if (!previous?.project || !this.isTaskResumableStatus(previous.record)) throw new BridgeError('INVALID_SESSION', RESUME_REFUSED);
          validateResumeLineage(previous);
        }
      }
      if (options.sourceMessage && previous) {
        const source = this.requireTask(options.sourceMessage.taskId);
        this.assertTaskWritable(source);
        if (source.record.dispatching?.ownerId !== this.inboxOwnerId || source.record.dispatching.messageId !== options.sourceMessage.messageId) {
          throw new BridgeError('STATE_BUSY', 'Caller message is no longer claimed by this bridge');
        }
        this.assertTaskWritable(previous);
      }
      if (!previous && !hasActiveOnRoot) {
        transientProjectRelease ??= this.state.acquire(copyLockName(canonical.copyDirectory));
        await this.ensureRootReadyForReuse(workingDirectory, { lockHeld: true });
      }
      const recordOutputSchema = options.outputSchema;
      const recordArtifactPaths = options.artifactPaths;
      if (options.nativeTest) {
        options.outputSchema = undefined;
        options.artifactPaths = undefined;
      }
      options.group = options.groupAdmission ? { ...options.groupAdmission, rootTaskId: taskId } : previous?.record.group && structuredClone(previous.record.group);
      delete options.groupAdmission;
      const isAgyExecutor = executor instanceof AgyExecutionAdapter;
      const record: TaskRecord = { group: options.group, memory: summarizeMemory(options.memorySnapshots), ...(options.craft ? { craft: { revision: options.craft.revision, manifestSha256: options.craft.manifestSha256, permanent: options.craft.permanent, catalog: options.craft.catalog.map(entry => entry.name) } } : {}), parentTaskId: options.parentTaskId, sourceMessage: options.sourceMessage, deliveryMode: options.deliveryMode, providedSkills: options.providedSkills, taskId, sessionId: options.sessionId, model, effort: options.effort, execution: this.initialExecutionIdentity(model, options.effort, executor), mode, role, roleDefinition, prompt: options.prompt,
        acceptanceCriteria, handoff: options.handoff ?? previous?.record.handoff, comparison: options.comparison,
        tests: previous?.record.tests ?? contextSource?.record.tests, usageIsResume: isAgyExecutor ? Boolean(previous && options.sessionId) : false,
        usageBaseline: isAgyExecutor && previous && options.sessionId ? this.latestObservedUsage(previous.record.sessionId, workingDirectory) : undefined,
        workingDirectory, agyProject, status: 'queued', createdAt: new Date().toISOString(),
        outputSchema: recordOutputSchema, artifactPaths: recordArtifactPaths, agentPolicy: options.agentPolicy };
      if (options.nativeTest && previous) record.tests = inheritedTestSummaries(previous.record.tests, previous.record.taskId);
      const initialProject = previous?.project
        ? this.cloneProject(previous.project, { archivedAt: undefined, archiveSha256: undefined })
        : undefined;
      transientProjectRelease?.();
      transientProjectRelease = undefined;
      if (linuxAutoFallback) linuxAutoFallback = this.verifyLinuxAutoFallback(linuxAutoFallback, initialProject);
      return this.enqueueTask({ record, ...this.taskOwner, owned: true, unpublished: true, linuxAutoFallback, options: { ...options, provider: executor.identity.provider, model: model ?? null, role, acceptanceCriteria, workingDirectory, timeoutSeconds, mode }, project: initialProject });
    } finally { transientProjectRelease?.(); releaseRegistry(); }
  }

  private enqueueTask(task: InternalTask, backend?: LocalTestBackend): TaskRecord {
    const { record } = task;
    this.tasks.set(record.taskId, task);
    try {
      this.events.append(record.taskId, 'task.queued', { workingDirectory: record.workingDirectory, model: record.model, ...(backend ? { backend } : {}) });
    } catch (error) {
      if (this.tasks.get(record.taskId) === task) {
        record.status = 'failed'; record.completedAt = new Date().toISOString();
        record.error = { code: 'STATE_PERSISTENCE_FAILED', message: 'The task could not be durably accepted; no provider was started' };
        try { this.persist(record.taskId); } catch { /* retain in memory and never pump this failed entry */ }
      }
      throw error;
    }
    this.queue.push(record.taskId);
    if (!this.batching) this.pump();
    return { ...record };
  }

  status(taskId: string): TaskRecord {
    this.assertStateDirectoryUsable();
    this.refresh();
    const task = this.requireTask(taskId);
    return { ...task.record, tokenUsage: taskTokenUsage(task.record) };
  }

  list(): TaskRecord[] {
    this.assertStateDirectoryUsable();
    this.refresh();
    return [...this.tasks.values()].map(task => ({ ...task.record, tokenUsage: taskTokenUsage(task.record) }));
  }

  listPage(limit: number, cursor: string | undefined, responseBytes: (page: TaskListPage) => number, maxBytes: number): TaskListPage {
    const after = cursor === undefined ? undefined : decodeTaskListCursor(cursor);
    this.refresh();
    const candidates = [...this.tasks.values()].map(({ record }) => ({
      record,
      key: { taskId: record.taskId, createdAt: new Date(record.createdAt).toISOString() },
    })).filter(({ key }) => !after || compareTaskListKeys(key, after) > 0)
      .sort((a, b) => compareTaskListKeys(a.key, b.key));
    const quarantined = this.lastQuarantinedTasks().sort((a, b) => a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0);
    const page: TaskListPage = {
      tasks: [], quarantinedTasks: [],
      page: { limit, nextCursor: null, totalTasks: this.tasks.size, quarantinedTotal: quarantined.length },
    };
    // Leave at least three quarters of the wire budget for tasks, including a fixed-size stub if needed.
    for (const entry of quarantined) {
      page.quarantinedTasks.push(entry);
      if (responseBytes(page) <= maxBytes / 4) continue;
      page.quarantinedTasks.pop();
      break;
    }
    for (const { record, key } of candidates.slice(0, limit)) {
      const previousCursor = page.page.nextCursor;
      page.tasks.push(listedTask({ ...record, tokenUsage: taskTokenUsage(record) }, this.includedFileCount(record.taskId)));
      page.page.nextCursor = page.tasks.length < candidates.length ? encodeTaskListCursor(key) : null;
      if (responseBytes(page) <= maxBytes) continue;
      if (page.tasks.length === 1) {
        page.tasks[0] = { ...key, status: record.status, listingTruncated: true };
        continue;
      }
      page.tasks.pop();
      page.page.nextCursor = previousCursor;
      break;
    }
    if (responseBytes(page) > maxBytes) throw new Error('The task listing could not fit the response budget.');
    return page;
  }

  includedFileCount(taskId: string): number {
    const task = this.requireTask(taskId);
    return task.record.includedFiles?.length ?? task.project?.includedFiles.length ?? 0;
  }

  quarantinedTasks(): Array<{ taskId: string; reason: QuarantineReason }> {
    this.assertStateDirectoryUsable();
    this.refresh();
    return this.lastQuarantinedTasks();
  }

  lastQuarantinedTasks(): Array<{ taskId: string; reason: QuarantineReason }> {
    if (this.degraded) return [];
    return [...this.quarantined.values()].map(({ taskId, reason }) => ({ taskId, reason }));
  }

  currentQuarantinedTasks(): Array<{ taskId: string; reason: QuarantineReason }> {
    if (!this.isStateDirectoryUsable()) return this.lastQuarantinedTasks();
    try {
      this.refresh();
    } catch {
      return this.lastQuarantinedTasks();
    }
    return this.lastQuarantinedTasks();
  }

  usage(filters: { taskId?: string; sessionId?: string; model?: string } = {}) {
    this.assertStateDirectoryUsable();
    if (filters.taskId) this.status(filters.taskId);
    return aggregateUsage(this.list().filter(task => (!filters.taskId || task.taskId === filters.taskId) &&
      (!filters.sessionId || task.sessionId === filters.sessionId) && (!filters.model || task.model === filters.model)));
  }

  private latestObservedUsage(sessionId: string | undefined, workingDirectory: string) {
    if (!sessionId) return undefined;
    const observed = [...this.tasks.values()].reverse().find(candidate => candidate.record.sessionId === sessionId && candidate.record.workingDirectory === workingDirectory &&
      (candidate.record.lastObservedCliUsage !== undefined || (candidate.record.result as { usage?: unknown } | undefined)?.usage !== undefined));
    return observed?.record.lastObservedCliUsage ?? (observed ? normalizeUsage((observed.record.result as { usage: unknown }).usage) : undefined);
  }

  result(taskId: string) {
    this.assertStateDirectoryUsable();
    const { execution, agyProject, ...task } = this.status(taskId);
    void execution;
    void agyProject;
    return { task, ready: terminal.has(task.status) };
  }

  readResult(taskId: string, offset = 0, limit = 10000, expectedContentSha256?: string) {
    this.assertStateDirectoryUsable();
    const result = this.result(taskId);
    if (!result.ready) return { ready: false as const, taskId, status: result.task.status };
    return { ready: true as const, taskId, status: result.task.status,
      ...textChunk(JSON.stringify(result.task.result ?? null), offset, limit, expectedContentSha256) };
  }

  readStructuredResult(taskId: string, offset = 0, limit = 10000, expectedContentSha256?: string) {
    this.assertStateDirectoryUsable();
    this.refresh();
    const task = this.requireTask(taskId);
    if (task.record.status !== 'completed') {
      throw new BridgeError('TASK_NOT_READY', 'Structured result requires a completed task');
    }
    if (!task.record.structuredResult) {
      throw new BridgeError('STRUCTURED_RESULT_NOT_AVAILABLE', 'No structured result recorded for this task');
    }
    return {
      taskId,
      ...textChunk(JSON.stringify(task.record.structuredResult.value), offset, limit, expectedContentSha256),
    };
  }

  listArtifacts(taskId: string) {
    this.assertStateDirectoryUsable();
    this.refresh();
    const task = this.requireTask(taskId);
    if (task.record.status !== 'completed') {
      throw new BridgeError('TASK_NOT_READY', 'Artifacts require a completed task');
    }
    return {
      taskId,
      artifacts: task.record.artifacts ?? [],
    };
  }

  async readArtifact(taskId: string, artifactPath: string, expectedSha256: string, offset = 0, limit = 65536) {
    this.assertStateDirectoryUsable();
    this.refresh();
    const task = this.requireTask(taskId);
    if (task.record.status !== 'completed' || !task.project || task.record.discardedAt) {
      throw new BridgeError('TASK_NOT_READY', 'Reading artifacts requires a completed task with a retained copy');
    }
    const normalized = artifactPath.replaceAll('\\', '/');
    const ref = task.record.artifacts?.find(entry => entry.path === normalized);
    if (!ref) {
      throw new BridgeError('ARTIFACT_NOT_FOUND', `Artifact not recorded: ${artifactPath}`);
    }
    return this.withTaskRead(task, async archive => {
      if (archive) {
        const chunk = await readArtifactFromArchive(archive, ref, expectedSha256, offset, limit, this.config.maxCopyBytes);
        return { taskId, ...chunk };
      }
      const chunk = await readArtifact(task.project!, ref, expectedSha256, offset, limit, this.config.maxCopyBytes, this.config);
      return { taskId, ...chunk };
    });
  }

  async readPatch(taskId: string, expectedSha256: string, relative?: string, offset = 0, limit = 10000) {
    this.assertStateDirectoryUsable();
    this.refresh();
    const task = this.tasks.get(taskId);
    if (!task) this.assertNotQuarantined(taskId);
    if (!task?.project || !terminal.has(task.record.status)) throw new BridgeError('TASK_NOT_READY', 'Wait for the task before reading its patch');
    return this.withTaskRead(task, async archive => {
      const selected = relative?.replaceAll('\\', '/');
      let patch: string;
      if (archive) {
        patch = readPatchFromArchive(archive, expectedSha256, selected);
      } else if (selected !== undefined) {
        patch = await readProjectPatch(task.project!, selected, this.config, expectedSha256);
      } else {
        const preview = await previewProjectCopy(task.project!, this.config);
        if (preview.sha256 !== expectedSha256) throw new BridgeError('REVIEW_CHANGED', 'The patch changed; preview again before reading');
        patch = preview.patch;
      }
      return { taskId, sha256: expectedSha256, path: selected ?? null, ...textChunk(patch, offset, limit) };
    });
  }

  private isObservedTestSource(source: TestEvidence['source']): boolean {
    return source === 'agy-tool' || source === 'windows-executor' || source === 'linux-executor';
  }

  async preview(taskId: string, includePatch = true) {
    this.assertStateDirectoryUsable();
    this.refresh();
    const task = this.tasks.get(taskId);
    if (!task) this.assertNotQuarantined(taskId);
    if (!task || !task.project || !terminal.has(task.record.status)) throw new BridgeError('TASK_NOT_READY', 'Wait for an isolated task to finish');
    return this.withTaskRead(task, async archive => {
      const preview = archive ? previewFromArchive(archive) : await previewProjectCopy(task.project!, this.config);
      const current = task.record.verification
        ? (archive
          ? await verifyCriteriaFromArchive(archive, preview.sha256, task.record.acceptanceCriteria, task.record.verification.review.evidence)
          : await verifyCriteria(task.project!, preview.sha256, task.record.acceptanceCriteria, task.record.verification.review.evidence))
        : undefined;
      const tree = task.record.tests?.some(test => this.isObservedTestSource(test.source))
        ? (archive ? archive.manifest.treeSha256 : await fingerprintProjectCopy(task.project!, this.config))
        : undefined;
      return { ...preview, patch: includePatch ? preview.patch : undefined, patchLength: preview.patch.length,
        tests: (task.record.tests || []).map(test => ({ ...test, stale: test.sha256 !== preview.sha256 || (test.treeSha256 !== undefined && test.treeSha256 !== tree) })),
        verification: task.record.verification ? { ...task.record.verification, stale: task.record.verification.sha256 !== preview.sha256 ||
          JSON.stringify(current!.fileHashes) !== JSON.stringify(task.record.verification.fileHashes) } : null };
    });
  }

  async context(taskId: string) {
    this.assertStateDirectoryUsable();
    this.refresh();
    const task = this.tasks.get(taskId);
    if (!task) this.assertNotQuarantined(taskId);
    if (!task?.project || task.record.status !== 'completed' || task.record.integratedAt) throw new BridgeError('INVALID_CONTEXT', 'Context requires a completed, non-integrated task with a retained copy');
    return this.withTaskRead(task, async archive => ({
      taskId, treeSha256: archive ? archive.manifest.treeSha256 : await fingerprintProjectCopy(task.project!, this.config),
      role: task.record.role ?? 'implementer', report: task.record.report ?? null, handoff: task.record.handoff ?? null,
      acceptanceCriteria: task.record.acceptanceCriteria ?? [], includedFiles: task.project!.includedFiles,
    }));
  }

  async compare(sourceTaskId: string, expectedContextSha256: string, models: string[], prompt: string, timeoutSeconds?: number) {
    this.assertStateDirectoryUsable();
    models = comparisonModelsSchema.parse(models);
    const context = await this.context(sourceTaskId);
    if (context.treeSha256 !== expectedContextSha256) throw new BridgeError('CONTEXT_CHANGED', 'Inspect the current context before comparison');
    const available = await this.adapter.listModels();
    for (const model of models) if (!available.some(item => item.id === model)) throw new BridgeError('MODEL_NOT_AVAILABLE', 'Model is not listed by agy: ' + model);
    if (this.config.maxRetainedTasks < models.length + 1 || this.config.maxQueuedTasks < models.length) throw new BridgeError('COMPARISON_LIMIT_EXCEEDED', 'Retention and queue limits must accommodate all comparison members and the source');
    const source = this.status(sourceTaskId);
    const comparison: Comparison = { comparisonId: randomUUID(), sourceTaskId, treeSha256: expectedContextSha256, models, startErrors: [] };
    const taskIds: string[] = [];
    this.batching++;
    try {
      for (const model of models) {
        try {
          const task = await this.run({ contextTaskId: sourceTaskId, expectedContextSha256, role: 'reviewer', mode: 'read-only',
            prompt, model, timeoutSeconds, workingDirectory: source.workingDirectory, comparison });
          taskIds.push(task.taskId);
        } catch (error) {
          if (!taskIds.length) throw error;
          comparison.startErrors.push({ model, code: error instanceof BridgeError ? error.code : 'AGY_PROCESS_FAILED',
            message: error instanceof Error ? error.message : String(error) });
        }
      }
      for (const taskId of taskIds) this.events.append(taskId, 'comparison.queued', { comparisonId: comparison.comparisonId });
      return { comparisonId: comparison.comparisonId, taskIds, models, startErrors: comparison.startErrors };
    } finally { this.batching--; if (!this.batching) this.pump(); }
  }

  async comparison(comparisonId: string) {
    this.assertStateDirectoryUsable();
    const tasks = this.list().filter(task => task.comparison?.comparisonId === comparisonId);
    const comparison = tasks[0]?.comparison;
    if (!comparison) throw new BridgeError('COMPARISON_NOT_FOUND', 'No retained tasks for this comparison');
    const missingModels = comparison.models.filter(model => !tasks.some(task => task.model === model));
    const ready = tasks.every(task => terminal.has(task.status));
    const complete = ready && !missingModels.length && tasks.every(task => task.status === 'completed' && task.report?.role === 'reviewer');
    const current = await this.context(comparison.sourceTaskId).catch(error => {
      if (error instanceof BridgeError && ['INVALID_CONTEXT', 'TASK_NOT_FOUND', 'TASK_NOT_READY'].includes(error.code)) return null;
      throw error;
    });
    const opinions = await Promise.all(tasks.map(async task => {
      const internal = this.tasks.get(task.taskId);
      const project = internal?.project;
      const contextMatches = internal && project && terminal.has(task.status) ? await this.withTaskRead(internal,
        async archive => (archive ? archive.manifest.treeSha256 : await fingerprintProjectCopy(project, this.config)) === comparison.treeSha256).catch(error => {
          if (error instanceof BridgeError && ['TASK_NOT_READY', 'CHECKPOINT_UNAVAILABLE'].includes(error.code)) return null;
          throw error;
        }) : null;
      return { taskId: task.taskId, model: task.model!, status: task.status, contextMatches,
        report: task.report?.role === 'reviewer' ? task.report : null, error: task.error ?? null, tokenUsage: task.tokenUsage };
    }));
    const mismatchedTasks = tasks.filter(task => this.modelProofFailure(task) !== undefined);
    const mismatchedTaskIds = new Set(mismatchedTasks.map(task => task.taskId));
    const mismatchWarnings = mismatchedTasks.map(task =>
      `Model proof failed for ${task.execution!.requested.model}: observed ${task.execution!.observed.model}; its opinion is excluded from the findings.`,
    );
    return {
      ...comparison, ready, complete: complete && mismatchedTaskIds.size === 0 && opinions.every(opinion => opinion.contextMatches === true),
      missingModels, contextStale: current === null || current.treeSha256 !== comparison.treeSha256 ||
        opinions.some(opinion => terminal.has(opinion.status) && opinion.contextMatches !== true),
      opinions,
      findings: compareFindings(tasks.filter(task => !mismatchedTaskIds.has(task.taskId) && opinions.some(opinion => opinion.taskId === task.taskId && opinion.contextMatches === true)), comparison.models),
      warnings: ['Findings are model-reported with checked citations, not verified conclusions. Identical means exact matching findings only.',
        'Missing findings, failed opinions and unverified fields do not demonstrate agreement. Codex must inspect and synthesize the reports before making recommendations.',
        ...mismatchWarnings],
    };
  }

  private modelProofFailure(record: TaskRecord): string | undefined {
    if (!record.execution) return undefined;
    const proof = evaluateModelProof(record.execution);
    return proof.verdict === 'mismatch' ? proof.detail : undefined;
  }

  private copyModelProofFailure(task: InternalTask): string | undefined {
    if (task.project?.modelProofFailure) return task.project.modelProofFailure;
    const ownFailure = this.modelProofFailure(task.record);
    if (ownFailure) return ownFailure;
    if (!task.project) return undefined;
    for (const candidate of this.tasks.values()) {
      if (this.sameLineage(candidate, task)) {
        const failure = candidate.project?.modelProofFailure ?? this.modelProofFailure(candidate.record);
        if (failure) return failure;
      }
    }
    return undefined;
  }

  private modelProofFailureMessage(detail: string): string {
    return detail.startsWith('Model proof failed') ? detail : `Model proof failed: ${detail}`;
  }

  async verify(taskId: string, expectedSha256: string, reviews: ReviewEvidence[] = []) {
    this.assertStateDirectoryUsable();
    this.refresh();
    const task = this.tasks.get(taskId);
    if (!task) this.assertNotQuarantined(taskId);
    if (!task?.project || !terminal.has(task.record.status)) throw new BridgeError('TASK_NOT_READY', 'Wait for the task before verification');
    return this.withTaskRead(task, async archive => {
      const preview = archive ? previewFromArchive(archive) : await previewProjectCopy(task.project!, this.config);
      if (preview.sha256 !== expectedSha256) throw new BridgeError('REVIEW_CHANGED', 'Preview the current patch before verification');
      this.assertTaskWritable(task);
      const verification = archive
        ? await verifyCriteriaFromArchive(archive, preview.sha256, task.record.acceptanceCriteria, reviews)
        : await verifyCriteria(task.project!, preview.sha256, task.record.acceptanceCriteria, reviews);
      const proofFailure = this.copyModelProofFailure(task);
      if (proofFailure) {
        verification.checks.push({
          criterionId: 'model-identity',
          status: 'failed',
          observation: proofFailure,
        });
        verification.status = 'failed';
      }
      return this.writeTaskRecord(task, current => {
        if (!current.project || current.record.discardedAt) throw new BridgeError('TASK_NOT_READY', 'Wait for the task before verification');
        current.record.verification = verification;
        this.events.append(taskId, 'review.verified', { sha256: preview.sha256, status: verification.status });
        return verification;
      });
    });
  }

  async workflowSnapshot(taskId: string, outputTaskId: string, nodeKey: string, hooks: WorkflowHook = {}, createdAt = new Date().toISOString()) {
    this.assertStateDirectoryUsable();
    this.refresh();
    const task = this.tasks.get(taskId), output = this.tasks.get(outputTaskId);
    if (!task?.project || !output?.project || task.record.status !== 'completed' || output.record.status !== 'completed' ||
        !this.sameLineage(task, output) || !task.record.group || !output.record.group ||
        task.record.group.rootTaskId !== output.record.group.rootTaskId || task.record.integratedAt || task.record.discardedAt) {
      throw new BridgeError('WORKFLOW_TASK_UNAVAILABLE', 'Workflow requires completed retained outputs in the same conversation copy');
    }
    const proofFailure = this.copyModelProofFailure(task) ?? this.copyModelProofFailure(output);
    if (proofFailure) {
      throw new BridgeError('WORKFLOW_VALIDATION_FAILED', this.modelProofFailureMessage(proofFailure));
    }
    return this.withTaskRead(task, async archive => {
      const project = task.project!;
      const preview = archive ? previewFromArchive(archive) : await previewProjectCopy(project, this.config);
      const treeSha256 = archive ? archive.manifest.treeSha256 : await fingerprintProjectCopy(project, this.config);
      const value = output.record.structuredResult ? output.record.structuredResult.value : output.record.report?.data;
      const structured = validateStructuredResult({}, value);
      if (output.record.structuredResult && output.record.structuredResult.sha256 !== structured.sha256) throw new BridgeError('WORKFLOW_OUTPUT_CHANGED', 'Structured workflow output identity changed');
      const artifacts = output.record.artifactPaths?.length
        ? (archive ? archive.manifest.artifacts : await collectArtifacts(project, output.record.artifactPaths, this.config))
        : [];
      if (JSON.stringify(artifacts) !== JSON.stringify(output.record.artifacts ?? [])) throw new BridgeError('WORKFLOW_OUTPUT_CHANGED', 'Workflow artifacts changed since completion');
      const criteria = output.record.acceptanceCriteria ?? [];
      if (!criteria.length) throw new BridgeError('WORKFLOW_CRITERIA_REQUIRED', 'Every step requires independently checked acceptance criteria');
      const automatic = archive
        ? await verifyCriteriaFromArchive(archive, preview.sha256, criteria, [])
        : await verifyCriteria(project, preview.sha256, criteria, []);
      if (automatic.checks.some(check => check.status === 'failed')) throw new BridgeError('WORKFLOW_VALIDATION_FAILED', 'An actual file acceptance check failed');
      const previous = task.record.verification ?? output.record.verification;
      const reviewed = previous
        ? (archive
          ? await verifyCriteriaFromArchive(archive, preview.sha256, criteria, previous.review.evidence)
          : await verifyCriteria(project, preview.sha256, criteria, previous.review.evidence))
        : undefined;
      const reviewPassed = previous?.status === 'passed' && previous.sha256 === preview.sha256 && reviewed?.status === 'passed' &&
        JSON.stringify(reviewed.fileHashes) === JSON.stringify(previous.fileHashes);
      const lastObservedTest = (task.record.tests ?? []).filter(test => test.source !== 'client-reported').at(-1);
      const observedTests = lastObservedTest && lastObservedTest.sha256 === preview.sha256 && lastObservedTest.treeSha256 === treeSha256 &&
        lastObservedTest.beforeTreeSha256 === treeSha256 && lastObservedTest.exitCode === 0 && !lastObservedTest.executionError && !lastObservedTest.truncated ? [lastObservedTest] : [];
      const needsReview = hooks.requireReview || criteria.some(criterion => !criterion.check) || reviewed?.status === 'failed';
      const phase = needsReview && !reviewPassed ? 'pending-review' as const : hooks.requireTests && !observedTests.length ? 'pending-tests' as const : 'validated' as const;
      const validationSha256 = createHash('sha256').update(JSON.stringify({
        criteria, fileHashes: automatic.fileHashes, reviews: reviewed ? { checks: reviewed.checks, fileHashes: reviewed.fileHashes, evidence: previous!.review.evidence } : null,
        tests: observedTests.map(test => ({ command: test.command, exitCode: test.exitCode, source: test.source, sha256: test.sha256,
          treeSha256: test.treeSha256, recordedAt: test.recordedAt, sandboxPolicySha256: test.sandboxPolicySha256, portableNode: test.portableNode, testTaskId: test.testTaskId,
          outputSha256: test.outputOmitted ? test.outputSha256 : createHash('sha256').update(test.output).digest('hex') })), phase,
      })).digest('hex');
      const checkpoint: WorkflowCheckpoint = { taskId, outputTaskId, treeSha256, patchSha256: preview.sha256, outputSha256: structured.sha256,
        validationSha256, artifacts, createdAt };
      const input: WorkflowInput = { nodeKey, taskId: outputTaskId, outputSha256: structured.sha256, value: structured.value, artifacts };
      return { checkpoint, input, phase };
    });
  }

  private async requireVerification(task: InternalTask, sha256: string, archive?: VerifiedTaskArchive): Promise<void> {
    const proofFailure = this.copyModelProofFailure(task);
    if (proofFailure) {
      throw new BridgeError('VERIFICATION_REQUIRED', this.modelProofFailureMessage(proofFailure));
    }
    const previous = task.record.verification;
    if (!previous || previous.status !== 'passed') throw new BridgeError('VERIFICATION_REQUIRED', 'All acceptance criteria require artifact checks and grounded Codex review before integration');
    if (previous.sha256 !== sha256) throw new BridgeError('VERIFICATION_STALE', 'Verify the current patch before integration');
    const current = archive
      ? await verifyCriteriaFromArchive(archive, sha256, task.record.acceptanceCriteria, previous.review.evidence)
      : await verifyCriteria(task.project!, sha256, task.record.acceptanceCriteria, previous.review.evidence);
    if (current.status !== 'passed' || JSON.stringify(current.fileHashes) !== JSON.stringify(previous.fileHashes)) {
      throw new BridgeError('VERIFICATION_STALE', 'Verification files or evidence changed; verify again');
    }
    const tree = task.record.tests?.some(test => this.isObservedTestSource(test.source))
      ? (archive ? archive.manifest.treeSha256 : await fingerprintProjectCopy(task.project!, this.config))
      : undefined;
    const latestTests = new Map((task.record.tests || []).filter(test => this.isObservedTestSource(test.source)).map(test => [test.command, test]));
    if ([...latestTests.values()].some(test => test.sha256 !== sha256 || test.treeSha256 !== tree)) {
      throw new BridgeError('TESTS_STALE', 'Run the observed test commands again against the current files');
    }
    if ([...latestTests.values()].some(test => test.exitCode !== 0 || test.executionError || test.beforeTreeSha256 !== test.treeSha256)) {
      throw new BridgeError('TESTS_FAILED', 'The latest observed command failed or changed project files');
    }
  }

  private isPrePrepWindowsLocalFailure(task: InternalTask | undefined): task is InternalTask {
    if (!task || task.project) return false;
    const { record, options } = task;
    if (record.status !== 'failed' || record.usageProvenance !== 'local-executor') return false;
    if (record.error?.code !== 'WINDOWS_EXECUTION_RECOVERY_FAILED') return false;
    if (record.startedAt !== undefined) return false;
    if (record.integratedAt || record.discardedAt || !record.sessionId || record.mode === 'read-only') return false;
    const nativeTest = options.nativeTest;
    if (!nativeTest || !('backend' in nativeTest) || nativeTest.backend !== 'windows-lpac') return false;
    if (!options.parentTaskId || record.parentTaskId !== options.parentTaskId) return false;
    if (
      options.parentCheckpointTaskId !== undefined &&
      (typeof options.parentCheckpointTaskId !== 'string' || !options.parentCheckpointTaskId || options.parentCheckpointTaskId === record.taskId)
    ) {
      return false;
    }
    if (typeof options.parentArchiveSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(options.parentArchiveSha256)) return false;
    return !hasTaskArchive(this.config.stateDirectory, record.taskId);
  }

  private resolveWindowsPrePrepRetryChain(source: InternalTask, lookup?: (id: string) => InternalTask | undefined): { checkpointTask: InternalTask; chain: InternalTask[] } | undefined {
    if (!this.isPrePrepWindowsLocalFailure(source)) return undefined;
    const requiredPin = source.options.parentArchiveSha256!;
    const pinnedCheckpointId = source.options.parentCheckpointTaskId;
    const expectedProvider = source.record.execution?.provider ?? 'agy';
    const stateRoots = [this.config.stateDirectory];
    const workspaceSource = source.record.workingDirectory;
    // Record-only failures did not pass the fixed-project path checks in StateStore.
    const validCopy = (directory: unknown) =>
      directory === undefined || (typeof directory === 'string' && isOwnedWorkspacePath(directory, 'copy', stateRoots, workspaceSource));
    const sameCopy = (a: string, b: string) => this.sameCanonicalCopy({ copyDirectory: a }, { copyDirectory: b });
    const visited = new Set<string>([source.record.taskId]);
    const chain: InternalTask[] = [source];
    let cursor = source;
    let expectDirectCheckpoint = pinnedCheckpointId === undefined;
    while (visited.size <= 32) {
      const parentId = cursor.options.parentTaskId;
      if (!parentId || cursor.record.parentTaskId !== parentId || visited.has(parentId)) return undefined;
      if (cursor.options.parentArchiveSha256 !== requiredPin) return undefined;
      const parent = lookup ? lookup(parentId) : this.tasks.get(parentId);
      if (!parent) {
        if (!lookup) this.assertNotQuarantined(parentId);
        return undefined;
      }
      if (
        parent.record.workingDirectory !== cursor.record.workingDirectory ||
        parent.record.sessionId !== cursor.record.sessionId ||
        (parent.record.execution?.provider ?? 'agy') !== expectedProvider ||
        parent.record.mode === 'read-only' ||
        parent.record.integratedAt ||
        parent.record.discardedAt ||
        parent.record.agentPolicy?.sha256 !== cursor.record.agentPolicy?.sha256 ||
        JSON.stringify(parent.record.group) !== JSON.stringify(cursor.record.group)
      ) {
        return undefined;
      }
      if (!validCopy(cursor.record.copyDirectory) || !validCopy(parent.record.copyDirectory) ||
        (cursor.record.copyDirectory && parent.record.copyDirectory &&
          !sameCopy(parent.record.copyDirectory, cursor.record.copyDirectory))) {
        return undefined;
      }
      if (parent.project) {
        if (pinnedCheckpointId && parent.record.taskId !== pinnedCheckpointId) return undefined;
        if (!parent.project.workspaceStateDirectory || !parent.project.lineageId) return undefined;
        if (parent.project.archiveSha256 !== requiredPin) return undefined;
        if (cursor.record.copyDirectory && !sameCopy(parent.project.copyDirectory, cursor.record.copyDirectory)) {
          return undefined;
        }
        if (source.record.copyDirectory && !sameCopy(parent.project.copyDirectory, source.record.copyDirectory)) {
          return undefined;
        }
        const parentCompleted = parent.record.status === 'completed';
        const parentTestFailed = parent.record.status === 'failed' && parent.record.error?.code === 'TEST_FAILED';
        const parentLocalFailure = parent.record.status === 'failed' && parent.record.error?.code !== 'TEST_FAILED' &&
          parent.record.usageProvenance === 'local-executor' && !this.isSecurityOrViolationFailure(parent.record);
        if (!terminal.has(parent.record.status) || (!parentCompleted && !parentTestFailed && !parentLocalFailure)) {
          return undefined;
        }
        chain.push(parent);
        return { checkpointTask: parent, chain };
      }
      if (expectDirectCheckpoint || !pinnedCheckpointId) return undefined;
      if (
        !this.isPrePrepWindowsLocalFailure(parent) ||
        parent.options.parentArchiveSha256 !== requiredPin
      ) {
        return undefined;
      }
      if (parent.options.parentCheckpointTaskId !== undefined) {
        if (parent.options.parentCheckpointTaskId !== pinnedCheckpointId) return undefined;
      } else {
        if (parent.options.parentTaskId !== pinnedCheckpointId || parent.record.parentTaskId !== pinnedCheckpointId) {
          return undefined;
        }
        expectDirectCheckpoint = true;
      }
      visited.add(parent.record.taskId);
      chain.push(parent);
      cursor = parent;
    }
    return undefined;
  }

  private async verifyPrePrepParentArchive(
    source: InternalTask,
    checkpointTask: InternalTask,
    expectedSha256: string,
    excludeTaskId?: string,
  ): Promise<VerifiedTaskArchive> {
    const pinnedDigest = source.options.parentArchiveSha256;
    const project = checkpointTask.project;
    if (
      !pinnedDigest ||
      !/^[a-f0-9]{64}$/.test(pinnedDigest) ||
      !project?.workspaceStateDirectory ||
      !project.lineageId ||
      project.archiveSha256 !== pinnedDigest
    ) {
      throw new BridgeError('CHECKPOINT_UNAVAILABLE', `Parent task ${checkpointTask.record.taskId} has no committed immutable archive matching the recorded checkpoint pin`);
    }
    this.assertArchivedTaskReadSafe(checkpointTask, excludeTaskId);
    const archive = await loadVerifiedTaskArchive(this.config.stateDirectory, checkpointTask.record.taskId, {
      expectedManifestSha256: pinnedDigest,
      verifyAllBlobs: true,
    });
    if (
      archive.manifest.taskId.toLowerCase() !== checkpointTask.record.taskId.toLowerCase() ||
      archive.manifest.manifestSha256 !== pinnedDigest ||
      archive.manifest.sourceDirectory !== project.sourceDirectory ||
      copyIdentity(archive.manifest.sourceDirectory) !== copyIdentity(source.record.workingDirectory) ||
      !this.archiveCopyMatches(archive.manifest.copyDirectory, project) ||
      archive.manifest.lineageId !== project.lineageId ||
      archive.manifest.mode !== 'write'
    ) {
      throw new BridgeError('CHECKPOINT_INVALID', `Archived checkpoint identity mismatch for task ${checkpointTask.record.taskId}`);
    }
    const preview = previewFromArchive(archive);
    if (archive.manifest.patchSha256 !== expectedSha256 || preview.sha256 !== expectedSha256) {
      throw new BridgeError('REVIEW_CHANGED', 'Preview the current patch before starting tests');
    }
    return archive;
  }

  private assertLatestForPrePrepRetry(current: InternalTask, checkpointTask: InternalTask, chain: readonly InternalTask[]): void {
    const allTasks = [...this.tasks.values()];
    const lineageWithProject = allTasks.filter(candidate => this.sameLineage(candidate, checkpointTask));
    if (lineageWithProject.at(-1) !== checkpointTask) {
      throw new BridgeError('TASK_NOT_READY', 'Run tests from the latest retained task for this isolated copy');
    }
    for (let i = 0; i + 1 < chain.length; i++) {
      const childIndex = allTasks.indexOf(chain[i]!);
      const parentIndex = allTasks.indexOf(chain[i + 1]!);
      if (childIndex < 0 || parentIndex < 0 || parentIndex >= childIndex) {
        throw new BridgeError('TASK_NOT_READY', 'Run tests from the latest retained task for this isolated copy');
      }
    }
    const chainIds = new Set(chain.map(item => item.record.taskId));
    const isRejectedPreStart = (candidate: InternalTask) =>
      candidate.record.error?.code === 'STATE_PERSISTENCE_FAILED' && !candidate.record.startedAt;
    const currentIndex = allTasks.indexOf(current);
    for (let index = 0; index < allTasks.length; index++) {
      const candidate = allTasks[index]!;
      if (chainIds.has(candidate.record.taskId) || isRejectedPreStart(candidate)) continue;
      const linkedToCurrent =
        candidate.record.parentTaskId === current.record.taskId ||
        candidate.options.parentTaskId === current.record.taskId;
      const linkedToChain =
        (candidate.record.parentTaskId !== undefined && chainIds.has(candidate.record.parentTaskId)) ||
        (candidate.options.parentTaskId !== undefined && chainIds.has(candidate.options.parentTaskId)) ||
        candidate.options.parentCheckpointTaskId === checkpointTask.record.taskId;
      if (!terminal.has(candidate.record.status) && (this.sameLineage(candidate, checkpointTask) || linkedToCurrent || linkedToChain)) {
        throw new BridgeError('TASK_NOT_READY', 'Wait for all operations on this copy to finish');
      }
      if (linkedToCurrent || (index > currentIndex && linkedToChain)) {
        throw new BridgeError('TASK_NOT_READY', 'Run tests from the latest retained task for this isolated copy');
      }
    }
  }

  private localRepairProvider(record: TaskRecord | undefined, maxAttempts: number): string | undefined {
    return record && maxAttempts > 1 ? this.resumeExecutorFor(record).identity.provider : undefined;
  }

  private checkStartTestSpace(target: InternalTask | undefined, backend: TestExecutor, maxAttempts: number,
    lookup: (id: string) => InternalTask | undefined): void {
    const provider = isLocalTestBackend(backend) ? this.localRepairProvider(target?.record, maxAttempts) : this.executor.identity.provider;
    // A pre-preparation LPAC failure retains its copy and runtime key on the pinned checkpoint.
    const checkpoint = provider === 'opencode' && backend === 'windows-lpac' && target && !target.project
      ? this.resolveWindowsPrePrepRetryChain(target, lookup)?.checkpointTask : undefined;
    const project = target?.project ?? checkpoint?.project;
    this.checkTaskSpace({ workingDirectory: target?.record.workingDirectory, project, provider,
      archiveTaskIds: [...(target ? [target.record.taskId] : []), ...(checkpoint ? [checkpoint.record.taskId] : [])],
      skillBytes: project?.providedSkills?.length ? MAX_TOTAL_BUNDLES_BYTES : 0 });
  }

  async startTests(taskId: string, expectedSha256: string, command: TestCommand, retries = 0, timeoutSeconds = 600, sandbox?: unknown) {
    this.assertStateDirectoryUsable();
    testCommandSchema.parse(command);
    if (!Number.isInteger(retries) || retries < 0 || retries > 3) throw new BridgeError('INVALID_TEST_COMMAND', 'retries must be between 0 and 3');
    // status() may publish restart recovery for this or unrelated records.
    // Inspect the persisted target before any recovery or availability probe.
    const retained = this.state.loadWithQuarantine().tasks;
    const lookup = (id: string) => retained.find(item => item.record.taskId === id);
    // Until automatic discovery finishes, a Linux local test can still request a repair.
    const admissionBackend = this.effectiveTestExecutor(this.linuxBwrapOverride, process.platform === 'linux');
    const maxAttempts = retries + 1;
    this.checkStartTestSpace(lookup(taskId), admissionBackend, maxAttempts, lookup);
    const task = this.status(taskId);
    if (!task.sessionId || task.mode === 'read-only') throw new BridgeError('TASK_NOT_READY', 'Tests require a completed write task with a CLI conversation');
    this.checkStartTestSpace(this.tasks.get(taskId), admissionBackend, maxAttempts, id => this.tasks.get(id));
    const mountHistory = this.linuxBwrapMountHistory;
    const linuxBwrap = this.currentLinuxBwrapStatus();
    const executor = this.effectiveTestExecutor(linuxBwrap);
    const automaticLinuxFallback = process.platform === 'linux' && !this.config.testExecutorExplicit &&
      executor === 'agy' && this.canFallbackFromLinuxBwrap(linuxBwrap);
    const frozenFallback = automaticLinuxFallback ? this.verifyLinuxAutoFallback({ exclusions: [], history: mountHistory }) : undefined;
    if (executor === 'linux-bwrap' && (linuxBwrap?.code === LINUX_BWRAP_EXCLUSIONS_UNVERIFIED ||
        (this.config.testExecutorExplicit && this.linuxBwrapOverride?.available === false))) {
      throw new BridgeError(linuxBwrap?.code ?? 'LINUX_BWRAP_MISSING', linuxBwrap?.reason ?? 'Bubblewrap is unavailable');
    }
    const internal = this.tasks.get(taskId);
    if (executor === 'windows-processcontainer' && internal?.project) await this.recoverLpacBeforeProcessContainer(internal.project);
    if (executor === 'windows-lpac' && this.isPrePrepWindowsLocalFailure(internal)) {
      const resolved = this.resolveWindowsPrePrepRetryChain(internal);
      if (!resolved) {
        throw new BridgeError('TASK_NOT_READY', 'Tests require a completed write task with an isolated copy and CLI conversation');
      }
      for (const link of resolved.chain) {
        await this.assertProcessesReconciled(link.record);
      }
      await this.verifyPrePrepParentArchive(internal, resolved.checkpointTask, expectedSha256);
    } else {
      await this.assertProcessesReconciled(this.tasks.get(taskId)!.record);
      const preview = await this.preview(taskId);
      if (preview.sha256 !== expectedSha256) throw new BridgeError('REVIEW_CHANGED', 'Preview the current patch before starting tests');
    }
    if (isLocalTestBackend(executor)) {
      return this.queueLocalTest(executor, taskId, task, expectedSha256, command, maxAttempts, timeoutSeconds, sandbox, mountHistory);
    }
    if (task.agentPolicy) throw new BridgeError('POLICY_TEST_EXECUTOR_UNAVAILABLE', 'Tasks with an enforced tool policy require the bridge Windows LPAC executor for direct tests; native terminal access is not granted by this policy');
    if (sandbox !== undefined) throw new BridgeError('SANDBOX_PERMISSIONS_UNSUPPORTED', 'Per-test sandbox permissions require the Windows LPAC executor');
    const checkedFallback = frozenFallback ? this.verifyLinuxAutoFallback(frozenFallback, this.tasks.get(taskId)?.project) : undefined;
    return this.run(
      {
        prompt: 'Run the requested tests in the native sandbox.',
        workingDirectory: task.workingDirectory,
        model: task.model,
        timeoutSeconds,
        provider: this.executor.identity.provider,
        nativeTest: { ...command, expectedSha256, maxAttempts },
      },
      taskId,
      checkedFallback,
    );
  }

  private async validateWindowsPrePrepRetryUnderLock(
    sourceTaskId: string,
    expectedSha256: string,
  ): Promise<{ current: InternalTask; checkpointTask: InternalTask; chain: InternalTask[]; sourceExecutor: ExecutionAdapter }> {
    this.refresh();
    const current = this.tasks.get(sourceTaskId);
    if (!current) this.assertNotQuarantined(sourceTaskId);
    if (!this.isPrePrepWindowsLocalFailure(current)) {
      throw new BridgeError('TASK_NOT_READY', 'Tests require a completed write task with an isolated copy and CLI conversation');
    }
    const resolved = this.resolveWindowsPrePrepRetryChain(current);
    const checkpointProject = resolved?.checkpointTask.project;
    if (!resolved || !checkpointProject) {
      throw new BridgeError('TASK_NOT_READY', 'Tests require a completed write task with an isolated copy and CLI conversation');
    }
    const { checkpointTask, chain } = resolved;
    const sourceExecutor = this.resumeExecutorFor(current.record);
    for (const link of chain) {
      this.assertResumeProvider(link.record, sourceExecutor);
    }
    this.assertLatestForPrePrepRetry(current, checkpointTask, chain);
    if (this.isProjectBusy(checkpointProject) || this.hasLocalCopyLock(this.projectLock(checkpointProject))) {
      throw new BridgeError('TASK_NOT_READY', 'Wait for all operations on this copy to finish');
    }
    if (this.hasQuarantinedCopySibling(checkpointProject)) throw new BridgeError('TASK_NOT_READY', 'Another snapshot of this copy is quarantined');
    await this.withProject(
      checkpointProject,
      async () => {
        await this.verifyPrePrepParentArchive(current, checkpointTask, expectedSha256);
      },
      { cleanupGuard: false },
    );
    if (this.queue.length >= this.config.maxQueuedTasks) throw new BridgeError('QUEUE_FULL', 'Task queue is full');
    return { current, checkpointTask, chain, sourceExecutor };
  }

  private async queueWindowsPrePrepRetryUnderLock(
    sourceTaskId: string,
    backend: LocalTestBackend,
    nativeTest: LocalNativeTestRequest,
    timeoutSeconds: number,
  ): Promise<TaskRecord> {
    await this.validateWindowsPrePrepRetryUnderLock(sourceTaskId, nativeTest.expectedSha256);
    await recoverWindowsExecutions(this.config.stateDirectory, { requireIdle: true });
    let target = await this.validateWindowsPrePrepRetryUnderLock(sourceTaskId, nativeTest.expectedSha256);
    const agyProject = nativeTest.maxAttempts > 1
      ? await this.admitAgyProject(target.sourceExecutor, target.current.record.workingDirectory, true, target.current.record.agyProject)
      : target.current.record.agyProject;
    const chainIds = new Set(target.chain.map(item => item.record.taskId));
    if (this.tasks.size >= this.config.maxRetainedTasks) {
      const otherCandidates = [...this.tasks.values()].filter(candidate =>
        terminal.has(candidate.record.status) && !chainIds.has(candidate.record.taskId) && !this.hasPendingInbox(candidate.record));
      await this.makeRetentionSlot(otherCandidates);
      target = await this.validateWindowsPrePrepRetryUnderLock(sourceTaskId, nativeTest.expectedSha256);
    }
    const { current, checkpointTask, sourceExecutor } = target;
    const checkpointProject = checkpointTask.project!;
    const testSource = checkpointTask.record.tests != null ? checkpointTask.record : current.record;
    const isAgyExecutor = sourceExecutor instanceof AgyExecutionAdapter;
    const record: TaskRecord = { parentTaskId: current.record.taskId, group: structuredClone(current.record.group), memory: structuredClone(current.record.memory), craft: current.record.craft, deliveryMode: current.record.deliveryMode, providedSkills: checkpointProject.providedSkills, taskId: randomUUID(), sessionId: current.record.sessionId, model: current.record.model, effort: current.record.effort,
      execution: this.initialExecutionIdentity(current.record.model, current.record.effort, sourceExecutor),
      agyProject,
      mode: 'write', role: current.record.role, roleDefinition: current.record.roleDefinition, prompt: 'Run the requested tests in the Windows sandbox.',
      acceptanceCriteria: current.record.acceptanceCriteria, handoff: current.record.handoff, tests: inheritedTestSummaries(testSource.tests, testSource.taskId),
      usageIsResume: isAgyExecutor,
      usageBaseline: isAgyExecutor ? this.latestObservedUsage(current.record.sessionId, current.record.workingDirectory) : undefined,
      workingDirectory: current.record.workingDirectory, copyDirectory: checkpointProject.copyDirectory,
      status: 'queued', createdAt: new Date().toISOString(),
      outputSchema: current.record.outputSchema, artifactPaths: current.record.artifactPaths, agentPolicy: current.record.agentPolicy };
    const options: RunOptions = { parentTaskId: current.record.taskId, parentCheckpointTaskId: checkpointTask.record.taskId, parentArchiveSha256: checkpointProject.archiveSha256!, group: structuredClone(current.record.group), memory: structuredClone(current.options.memory), memorySnapshots: structuredClone(current.options.memorySnapshots), craft: current.options.craft, deliveryMode: record.deliveryMode, providedSkills: record.providedSkills, prompt: record.prompt, workingDirectory: record.workingDirectory, sessionId: record.sessionId,
      agentPolicy: record.agentPolicy, model: record.model, effort: record.effort, timeoutSeconds, mode: 'write', role: record.role, roleDefinition: record.roleDefinition,
      acceptanceCriteria: record.acceptanceCriteria, nativeTest };
    return this.enqueueTask({ record, options, ...this.taskOwner, owned: true, unpublished: true, project: this.cloneProject(checkpointProject, { archivedAt: undefined, archiveSha256: undefined }) }, backend);
  }

  private localTestSource(sourceTaskId: string) {
    this.refresh();
    const current = this.tasks.get(sourceTaskId);
    if (!current) this.assertNotQuarantined(sourceTaskId);
    const isCompleted = current?.record.status === 'completed';
    const isTestFailed = current?.record.status === 'failed' && current.record.error?.code === 'TEST_FAILED';
    const isLocalExecutorFailure = current?.record.status === 'failed' && current.record.error?.code !== 'TEST_FAILED' && current.record.usageProvenance === 'local-executor';
    if (!current?.project || !current.record.sessionId || current.record.mode === 'read-only' ||
        (!isCompleted && !isTestFailed && !isLocalExecutorFailure) || current.record.integratedAt || current.record.discardedAt) {
      throw new BridgeError('TASK_NOT_READY', 'Tests require a completed write task with an isolated copy and CLI conversation');
    }
    if ([...this.tasks.values()].filter(other => this.sameLineage(other, current)).at(-1) !== current) {
      throw new BridgeError('TASK_NOT_READY', 'Run tests from the latest retained task for this isolated copy');
    }
    if (this.isProjectBusy(current.project)) throw new BridgeError('TASK_NOT_READY', 'Wait for all operations on this copy to finish');
    if (this.hasQuarantinedCopySibling(current.project)) throw new BridgeError('TASK_NOT_READY', 'Another snapshot of this copy is quarantined');
    const sourceExecutor = this.resumeExecutorFor(current.record);
    this.assertResumeProvider(current.record, sourceExecutor);
    return { current, project: current.project, sourceExecutor, isLocalExecutorFailure };
  }

  private async revalidateLocalTestSource(sourceTaskId: string, expectedSha256: string) {
    const before = this.localTestSource(sourceTaskId);
    const preview = await this.preview(sourceTaskId, false);
    const current = this.localTestSource(sourceTaskId);
    if (preview.sha256 !== expectedSha256 || !this.sameLineage(before.current, current.current) ||
        before.project.archiveSha256 !== current.project.archiveSha256) {
      throw new BridgeError('REVIEW_CHANGED', 'Copy changed while tests were queued');
    }
    if (this.queue.length >= this.config.maxQueuedTasks) throw new BridgeError('QUEUE_FULL', 'Task queue is full');
    return current;
  }

  private async queueLocalTest(backend: LocalTestBackend, sourceTaskId: string, source: TaskRecord, expectedSha256: string, command: TestCommand, maxAttempts: number, timeoutSeconds: number, sandbox: unknown, mountHistory: BwrapMountHistory): Promise<TaskRecord> {
    assertAntiAiCraftDirectoryUsable(this.config);
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 86400) {
      throw new BridgeError('INVALID_TIMEOUT', 'timeoutSeconds must be between 1 and 86400');
    }
    const policy = this.state.loadSandboxPolicy();
    const selection = await resolveSandboxSelection(policy.policy, sandbox, source.workingDirectory, this.config.stateDirectory, this.forbiddenDirectories(), this.config, this.config.windowsNodeCacheDirectory);
    if (backend === 'linux-bwrap' && selection.childProcesses === false) {
      throw new BridgeError('SANDBOX_PERMISSIONS_UNSUPPORTED', 'Linux bwrap executor cannot enforce childProcesses: false');
    }
    const nativeTest: LocalNativeTestRequest = { ...command, expectedSha256,
      maxAttempts, backend, sandbox: selection, policySha256: policy.sha256 };
    if (backend === 'windows-processcontainer') {
      const { current, project } = this.localTestSource(sourceTaskId);
      await processContainerExecutor.preflight(command, this.processContainerSettings(project, selection, current.record.agentPolicy !== undefined));
    }
    const releaseRegistry = this.state.acquire('registry');
    try {
      this.refresh();
      const sourceBeforeValidation = this.tasks.get(sourceTaskId);
      if (!sourceBeforeValidation) this.assertNotQuarantined(sourceTaskId);
      if (backend === 'windows-lpac' && this.isPrePrepWindowsLocalFailure(sourceBeforeValidation)) {
        return await this.queueWindowsPrePrepRetryUnderLock(sourceTaskId, backend, nativeTest, timeoutSeconds);
      }
      let target = this.localTestSource(sourceTaskId);
      let bwrapExcludedDirectories: readonly string[] | undefined;
      const admitLinuxBwrap = (project: ProjectCopy) => {
        if (backend !== 'linux-bwrap') return;
        // Only a Linux host has mount origins to freeze. Elsewhere discovery
        // refuses the backend; an injected result cannot authorize a launch.
        if (process.platform === 'linux') {
          bwrapExcludedDirectories = this.verifyLinuxBwrapExclusions(project, bwrapExcludedDirectories, mountHistory);
        }
        const detection = this.linuxBwrapOverride ?? detectBubblewrap({
          untrustedDirectories: bwrapExcludedDirectories, mountHistory,
          requireNetworkIsolation: !selection.network,
          collectExclusions: () => {
            const latest = this.linuxBwrapExclusions(project, bwrapExcludedDirectories);
            if (latest) bwrapExcludedDirectories = latest;
            return latest;
          },
        });
        if (!detection.available) {
          throw new BridgeError(detection.code ?? 'LINUX_BWRAP_MISSING', detection.reason ?? 'Bubblewrap is unavailable');
        }
      };
      const agyProject = nativeTest.maxAttempts > 1
        ? await this.admitAgyProject(target.sourceExecutor, target.current.record.workingDirectory, true, target.current.record.agyProject)
        : target.current.record.agyProject;
      target = await this.revalidateLocalTestSource(sourceTaskId, expectedSha256);
      admitLinuxBwrap(target.project);
      if (target.isLocalExecutorFailure && backend === 'windows-lpac') {
        await recoverWindowsExecutions(this.config.stateDirectory, { requireIdle: true });
        target = await this.revalidateLocalTestSource(sourceTaskId, expectedSha256);
      }
      if (this.tasks.size >= this.config.maxRetainedTasks) {
        const otherCandidates = [...this.tasks.values()].filter(candidate =>
          terminal.has(candidate.record.status) && candidate.record.taskId !== sourceTaskId && !this.hasPendingInbox(candidate.record));
        const allCandidates = [...otherCandidates, ...(!this.hasPendingInbox(target.current.record) ? [target.current] : [])];
        const evicted = await this.makeRetentionSlot(allCandidates, sourceTaskId, undefined, expectedSha256);
        if (evicted !== sourceTaskId) {
          target = await this.revalidateLocalTestSource(sourceTaskId, expectedSha256);
          admitLinuxBwrap(target.project);
        }
      }
      const { current, project, sourceExecutor } = target;
      const isAgyExecutor = sourceExecutor instanceof AgyExecutionAdapter;
      const record: TaskRecord = { parentTaskId: current.record.taskId, group: structuredClone(current.record.group), memory: structuredClone(current.record.memory), craft: current.record.craft, deliveryMode: current.record.deliveryMode, providedSkills: project.providedSkills, taskId: randomUUID(), sessionId: current.record.sessionId, model: current.record.model, effort: current.record.effort,
        execution: this.initialExecutionIdentity(current.record.model, current.record.effort, sourceExecutor),
        agyProject,
        mode: 'write', role: current.record.role, roleDefinition: current.record.roleDefinition, prompt: `Run the requested tests in the ${localTestBackendInfo[backend].label} sandbox.`,
        acceptanceCriteria: current.record.acceptanceCriteria, handoff: current.record.handoff, tests: inheritedTestSummaries(current.record.tests, current.record.taskId),
        usageIsResume: isAgyExecutor,
        usageBaseline: isAgyExecutor ? this.latestObservedUsage(current.record.sessionId, current.record.workingDirectory) : undefined,
        workingDirectory: current.record.workingDirectory, copyDirectory: project.copyDirectory,
        status: 'queued', createdAt: new Date().toISOString(),
        outputSchema: current.record.outputSchema, artifactPaths: current.record.artifactPaths, agentPolicy: current.record.agentPolicy };
      const options: RunOptions = { parentTaskId: current.record.taskId, ...(project.archiveSha256 ? { parentArchiveSha256: project.archiveSha256 } : {}), group: structuredClone(current.record.group), memory: structuredClone(current.options.memory), memorySnapshots: structuredClone(current.options.memorySnapshots), craft: current.options.craft, deliveryMode: record.deliveryMode, providedSkills: record.providedSkills, prompt: record.prompt, workingDirectory: record.workingDirectory, sessionId: record.sessionId,
        agentPolicy: record.agentPolicy, model: record.model, effort: record.effort, timeoutSeconds, mode: 'write', role: record.role, roleDefinition: record.roleDefinition,
        acceptanceCriteria: record.acceptanceCriteria, nativeTest };
      return this.enqueueTask({ record, options, ...this.taskOwner, owned: true, unpublished: true, bwrapExcludedDirectories, bwrapMountHistory: bwrapExcludedDirectories ? mountHistory : undefined, project: this.cloneProject(project, { archivedAt: undefined, archiveSha256: undefined }) }, backend);
    } finally { releaseRegistry(); }
  }

  async recordTest(taskId: string, expectedSha256: string, command: string, exitCode: number, output = '') {
    this.assertStateDirectoryUsable();
    this.refresh();
    const task = this.tasks.get(taskId);
    if (!task) this.assertNotQuarantined(taskId);
    if (!task?.project || !terminal.has(task.record.status)) throw new BridgeError('TASK_NOT_READY', 'Wait for the task before recording tests');
    if (!command.trim() || command.length > 1000 || !Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255 || output.length > 4000) {
      throw new BridgeError('INVALID_TEST_EVIDENCE', 'Invalid command, exit code or output size');
    }
    return this.withTaskRead(task, async archive => {
      const preview = archive ? previewFromArchive(archive) : await previewProjectCopy(task.project!, this.config);
      if (preview.sha256 !== expectedSha256) throw new BridgeError('REVIEW_CHANGED', 'Preview again before recording test evidence');
      return this.writeTaskRecord(task, current => {
        if (!current.project || current.record.discardedAt) throw new BridgeError('TASK_NOT_READY', 'Wait for the task before recording tests');
        const evidence = { command: redactDiagnostic(command), exitCode, output: redactDiagnostic(output), sha256: expectedSha256, recordedAt: new Date().toISOString(), source: 'client-reported' as const };
        current.record.tests = [...(current.record.tests || []).slice(-19), evidence];
        this.events.append(taskId, 'review.test-recorded', { command: evidence.command, exitCode, sha256: expectedSha256 });
        return evidence;
      });
    });
  }

  private async withProject<T>(
    project: ProjectCopy,
    operation: () => Promise<T>,
    options?: { cleanupGuard?: boolean; allowMissingCopyIf?: () => Promise<boolean>; lockHeld?: boolean },
  ): Promise<T> {
    if (this.hasQuarantinedCopySibling(project)) {
      throw new BridgeError('TASK_NOT_READY', 'Another snapshot of this copy is quarantined');
    }
    const key = this.projectKey(project);
    if (this.busyProjects.has(key) || [...this.tasks.values()].some(task => task.project && this.sameCanonicalCopy(task.project, project) && !terminal.has(task.record.status))) {
      throw new BridgeError('TASK_NOT_READY', 'Wait for all operations on this copy to finish');
    }
    this.busyProjects.add(key);
    let release: (() => void) | undefined;
    try {
      if (!options?.lockHeld) release = this.state.acquire(this.projectLock(project));
      // The marker is read from disk under the copy lock, so a marker written by another bridge instance is always seen, whatever this instance's task map says.
      if (options?.cleanupGuard !== false) {
        this.assertNoOpenCodeDamage(project);
        const allowMissingCopy = options?.allowMissingCopyIf ? await options.allowMissingCopyIf() : false;
        await this.assertCopyCleanupConfirmed(project, {
          lockHeld: true,
          allowMissingCopy: true,
        });
        await this.verifyRetainedOpenCodeWrite(project);
        if (!allowMissingCopy) await assertManagedCopyPresent(project);
      }
      return await operation();
    }
    finally { release?.(); this.busyProjects.delete(key); this.scheduleInboxesForCopy(project.copyDirectory); }
  }

  async discard(taskId: string): Promise<TaskRecord> {
    await this.discardTask(taskId, false);
    return this.status(taskId);
  }

  private copyExecutionStates(copyDirectory: string, extraStateDirectory?: string): Iterable<string> {
    const states = new Map([[copyIdentity(this.config.stateDirectory), this.config.stateDirectory]]);
    if (extraStateDirectory) states.set(copyIdentity(extraStateDirectory), path.resolve(extraStateDirectory));
    const identity = copyIdentity(copyDirectory);
    for (const { project } of this.tasks.values()) {
      if (project?.executionStateDirectory && copyIdentity(project.copyDirectory) === identity) {
        states.set(copyIdentity(project.executionStateDirectory), path.resolve(project.executionStateDirectory));
      }
    }
    return states.values();
  }

  private async assertNoPendingMcpCustody(copyDirectory: string, extraStateDirectory?: string): Promise<void> {
    if (process.platform !== 'win32') return;
    for (const state of this.copyExecutionStates(copyDirectory, extraStateDirectory)) await assertNoPendingMcpCustodyForCopy(state, copyDirectory);
  }

  private async makeRetentionSlot(candidates: InternalTask[], keepCopyOf?: string, heldCopyLock?: string, expectedSha256?: string): Promise<string> {
    for (const candidate of candidates) {
      const taskId = candidate.record.taskId;
      const current = this.tasks.get(taskId);
      if (!current || !sameTaskOwner(candidate, current) || !terminal.has(current.record.status) ||
          this.hasPendingInbox(current.record) || !this.checkTaskWritable(current) ||
          (current.project && this.hasOpenCodeDamage(current.project))) continue;
      if (keepCopyOf === taskId && (!current.project || current.record.discardedAt || current.record.integratedAt ||
          current.project.archiveSha256 !== candidate.project?.archiveSha256)) continue;
      const copyLock = current.project && this.projectLock(current.project);
      if (copyLock && this.hasLocalCopyLock(copyLock)) continue;
      const copyLockHeld = copyLock !== undefined && copyLock === heldCopyLock;
      if (current.project) this.releaseCleanupAfterReboot(current.project, { lockHeld: copyLockHeld });
      if (this.hasUnverifiedCleanup(current)) continue;
      let evidenceSaved = false;
      if (taskId !== keepCopyOf && current.project && ![...this.tasks.values()].some(other => other !== current && this.sameLineage(other, current))) {
        if (await this.discardTask(taskId, true, copyLockHeld, 'cap') !== true) continue;
        evidenceSaved = true;
      }
      // Discard reloads the task, and may have published this manager as its owner.
      const retained = this.tasks.get(taskId);
      if (retained && await this.evictRetainedTask(retained, heldCopyLock, taskId === keepCopyOf, evidenceSaved,
        taskId === keepCopyOf ? expectedSha256 : undefined)) return taskId;
    }
    throw this.retentionLimitError(candidates[0]);
  }

  private async evictRetainedTask(
    task: InternalTask, heldCopyLock: string | undefined, keepCheckpoint: boolean, evidenceSaved: boolean, expectedSha256?: string,
  ): Promise<boolean> {
    const taskId = task.record.taskId;
    let release: (() => void) | undefined;
    try {
      if (task.project) {
        const copyLock = this.projectLock(task.project);
        if (this.hasLocalCopyLock(copyLock) || this.isProjectBusy(task.project)) return false;
        try {
          if (copyLock !== heldCopyLock) release = this.state.acquire(copyLock);
        } catch (error) {
          if (error instanceof StateLockContention || error instanceof StateLockUnverified) return false;
          throw error;
        }
        try {
          if (process.platform === 'win32') await this.assertNoPendingMcpCustody(task.project.copyDirectory, task.project.executionStateDirectory);
        } catch (error) {
          if (error instanceof BridgeError && error.code === 'WINDOWS_EXECUTION_RECOVERY_FAILED') return false;
          throw error;
        }
        this.releaseCleanupAfterReboot(task.project, { lockHeld: true });
        if (this.hasUnverifiedCleanup(task, true) || this.hasOpenCodeDamage(task.project)) return false;
        if (expectedSha256) {
          const { preview } = await this.previewTaskUnderLock(task);
          if (preview.sha256 !== expectedSha256) throw new BridgeError('REVIEW_CHANGED', 'Copy changed while tests were queued');
        }
      }
      let releaseTask: (() => void) | undefined;
      try {
        releaseTask = this.lockTaskSnapshot(taskId, true);
      } catch (error) {
        if (error instanceof StateLockUnverified) return false;
        throw error;
      }
      if (!releaseTask) return false;
      try {
        if (!this.checkTaskWritable(task)) return false;
        const current = this.tasks.get(taskId);
        if (!current || !sameTaskOwner(task, current) || !terminal.has(current.record.status) || this.hasPendingInbox(current.record)) return false;
        if (!evidenceSaved) await this.saveDiscardEvidence(current, 'cap');
        this.state.drop(taskId);
        this.releaseTaskReference(current);
        if (!keepCheckpoint) {
          const { tasks, quarantined } = this.state.loadWithQuarantine();
          if (!quarantined.length) await this.removeDiscardedCheckpoint(current, this.retentionReferences([...tasks, ...this.tasks.values()]));
        }
      } finally { releaseTask(); }
    } finally {
      release?.();
    }
    return true;
  }

  private lockTaskSnapshots(taskIds: Iterable<string>, automatic: boolean): (() => void) | undefined {
    const releases: Array<() => void> = [];
    const releaseAll = () => { while (releases.length) releases.pop()!(); };
    let locked = false;
    try {
      for (const taskId of new Set(taskIds)) {
        const release = this.lockTaskSnapshot(taskId, automatic);
        if (!release) return undefined;
        releases.push(release);
      }
      locked = true;
      return releaseAll;
    } finally {
      if (!locked) releaseAll();
    }
  }

  private async withTaskSnapshots(tasks: InternalTask[], automatic: boolean, operation: () => Promise<boolean>): Promise<boolean | StateLockUnverified> {
    let release: (() => void) | undefined;
    try {
      release = this.lockTaskSnapshots(tasks.map(task => task.record.taskId), automatic);
    } catch (error) {
      if (automatic && error instanceof StateLockUnverified) return error;
      throw error;
    }
    if (!release) return false;
    try { return await operation(); } finally { release(); }
  }

  private retentionReferences(tasks: Iterable<Pick<InternalTask, 'record' | 'options' | 'project'>>, excluded = new Set<string>()) {
    const archives = new Set<string>();
    const receipts = new Set<string>();
    const openCode = new Set<string>();
    for (const { record, options, project } of tasks) {
      if (excluded.has(record.taskId) || record.discardedAt) continue;
      archives.add(record.taskId);
      receipts.add(copyIdentity(path.join(this.config.stateDirectory, executionReceiptsDirectory, `${record.taskId}.jsonl`)));
      const checkpoint = options.parentCheckpointTaskId ?? (options.nativeTest && options.parentArchiveSha256 ? options.parentTaskId : undefined);
      if (checkpoint && z.string().uuid().safeParse(checkpoint).success) archives.add(checkpoint);
      if (!terminal.has(record.status)) {
        for (const id of [options.resumeFromTaskId, options.contextTaskId, options.parentTaskId]) {
          if (z.string().uuid().safeParse(id).success && id) archives.add(id);
        }
      }
      if (project?.executionPolicy) receipts.add(copyIdentity(project.executionPolicy.receiptPath));
      if (project) openCode.add(this.openCodeWriteRuntime(project).key);
    }
    return { archives, receipts, openCode };
  }

  private async removeDiscardedCheckpoint(task: InternalTask, references: ReturnType<TaskManager['retentionReferences']>): Promise<void> {
    if (!references.archives.has(task.record.taskId)) {
      const archive = archiveDirectoryFor(this.config.stateDirectory, task.record.taskId);
      if (process.platform !== 'linux' || !hasLinuxMountAlias([archive], false)) {
        await removeTaskArchive(this.config.stateDirectory, task.record.taskId);
      }
    }
    const staged = task.project?.executionPolicy;
    if (staged && !references.receipts.has(copyIdentity(staged.receiptPath))) {
      const state = task.project?.executionStateDirectory ?? this.config.stateDirectory;
      if (process.platform === 'linux' && hasLinuxMountAlias([staged.receiptPath], false)) return;
      if (lstatSync(staged.receiptPath, { throwIfNoEntry: false })) await discardExecutionPolicy(staged, state);
      else await removeMcpConfigWitness(state, staged.executionId);
    }
    const receipt = path.join(this.config.stateDirectory, executionReceiptsDirectory, `${task.record.taskId}.jsonl`);
    if (copyIdentity(receipt) !== (staged && copyIdentity(staged.receiptPath)) && !references.receipts.has(copyIdentity(receipt))) {
      assertNoLinkAncestrySync(path.dirname(receipt), this.config.stateDirectory);
      const stat = lstatSync(receipt, { throwIfNoEntry: false });
      if (stat?.isFile() && stat.nlink === 1 && (process.platform !== 'linux' || !hasLinuxMountAlias([receipt], false))) rmSync(receipt);
    }
  }

  private async saveDiscardEvidence(task: InternalTask, reason: DiscardReason): Promise<void> {
    const pin = task.project?.archiveSha256;
    const archive = pin ? await loadTaskArchiveManifest(this.config.stateDirectory, task.record.taskId, pin).catch((error: unknown) => {
      if (!(error instanceof BridgeError) || !error.code.startsWith('CHECKPOINT_')) throw error;
    }) : undefined;
    let receipt = task.record.agentPolicyReceipt;
    if (!receipt && task.project?.executionPolicy) {
      const summary = await readExecutionPolicyReceipt(task.project.executionPolicy,
        task.project.executionStateDirectory ?? this.config.stateDirectory, 0, task.record.sessionId)
        .catch((error: unknown) => {
          if (!(error instanceof BridgeError) || !['INVALID_RECEIPT', 'RECEIPT_LIMIT_EXCEEDED', 'UNSAFE_PROJECT_PATH'].includes(error.code)) throw error;
        });
      if (summary) {
        const { sha256, decisionCount, deniedCount, deniedReadCount } = summary;
        receipt = { sha256, decisionCount, deniedCount, deniedReadCount };
      }
    }
    const archivedReceipt = archive?.manifest.receipt;
    this.state.saveDiscardEvidence(task.record, reason, this.persistedTaskEvents(task.record.taskId),
      archive?.manifest.preview.sha256 ?? task.record.verification?.sha256,
      receipt ?? (archivedReceipt && { sha256: archivedReceipt.sha256, bytes: archivedReceipt.bytes }));
  }

  private async retireLineage(tasks: InternalTask[], target: InternalTask, reason: DiscardReason | undefined, removeCopy?: () => Promise<void>) {
    const ids = new Set(tasks.map(task => task.record.taskId));
    const { tasks: stored, quarantined } = this.state.loadWithQuarantine();
    const references = this.retentionReferences([...stored, ...this.tasks.values()], ids);
    let runtime = target.project && this.openCodeWriteRuntime(target.project);
    if (runtime && (quarantined.length || references.openCode.has(runtime.key) ||
        !lstatSync(path.join(runtime.stateDirectory, OPENCODE_WRITE_DATA_DIRECTORY, runtime.key), { throwIfNoEntry: false }))) {
      runtime = undefined;
    }
    const releaseRuntime = runtime?.acquire();
    try {
      for (const task of tasks) {
        if (reason) await this.saveDiscardEvidence(task, reason);
        else this.persistedTaskEvents(task.record.taskId);
      }
      if (runtime) removeOpenCodeWriteOverlay(runtime.stateDirectory, runtime.key);
      await removeCopy?.();
      if (!quarantined.length) {
        for (const task of tasks) await this.removeDiscardedCheckpoint(task, references);
      }
      const lineage = this.lineageKey(target);
      const discardedAt = new Date().toISOString();
      for (const id of ids) this.preservingTaskEvents.add(id);
      try {
        this.failPendingInbox(lineage, target, 'cancelled', 'COPY_DISCARDED');
        for (const task of tasks) {
          task.project = undefined;
          task.record.discardedAt = discardedAt;
          this.events.append(task.record.taskId, 'copy.discarded', {});
        }
      } finally {
        for (const id of ids) this.preservingTaskEvents.delete(id);
      }
    } finally {
      releaseRuntime?.();
    }
  }

  private async discardTask(
    taskId: string, automatic: boolean, copyLockHeld = false, reason?: DiscardReason,
  ): Promise<boolean | StateLockUnverified> {
    this.assertStateDirectoryUsable();
    const expected = automatic ? this.tasks.get(taskId) : undefined;
    if (automatic && (!expected || !this.checkTaskWritable(expected))) return false;
    this.refresh();
    const task = this.tasks.get(taskId);
    if (automatic && (!task || !expected || !sameTaskOwner(task, expected) || !terminal.has(task.record.status))) return false;
    if (!task) {
      const quarantined = this.quarantined.get(taskId);
      if (!quarantined) throw new BridgeError('TASK_NOT_FOUND', `Unknown task: ${taskId}`);
      if (!DISCARDABLE_QUARANTINE_REASONS.has(quarantined.reason)) {
        throw new BridgeError(
          'TASK_QUARANTINED',
          `Task ${taskId} is quarantined: ${quarantined.reason}. This snapshot cannot be repaired by the bridge and must be removed from the state directory by its owner.`,
        );
      }
      if (!quarantined.fingerprint) {
        throw new BridgeError('STATE_BUSY', 'Quarantined task snapshot has no recorded digest; retry');
      }
      const release = this.state.acquire('registry');
      try {
        this.state.discardQuarantinedProject(taskId, quarantined.fingerprint, owner => {
          if (this.canWriteOwner(owner)) return true;
          throw this.ownershipRefusal('TASK_OWNED_BY_OTHER_SERVER', 'Discard the task in the bridge that owns it', this.taskOwner, owner);
        });
        this.refresh();
        const reloaded = this.tasks.get(taskId);
        if (!reloaded) throw new BridgeError('TASK_NOT_FOUND', `Unknown task: ${taskId}`);
        if (reloaded.record.inbox?.length || reloaded.record.dispatching) this.writeTaskRecord(reloaded, current => {
          this.failPendingInbox(undefined, current, 'cancelled', 'COPY_DISCARDED');
          this.persist(taskId);
        });
        this.recoverInboxClaims(true);
        return true;
      } finally { release(); }
    }
    if (!terminal.has(task.record.status)) throw new BridgeError('TASK_NOT_READY', 'Cancel and wait for the task before discarding');
    if (automatic && task.project && this.hasLocalCopyLock(this.projectLock(task.project))) return false;
    if (task.project) {
      const project = task.project;
      const lineageTasks = [...this.tasks.values()].filter(related => related.project && this.sameLineage(related, task));
      let entered = false;
      try {
        return await this.withProject(project, async () => {
          entered = true;
          if (automatic && lineageTasks.some(related => !this.checkTaskWritable(related))) return false;
          if (automatic) {
            try {
              await this.verifyRetainedOpenCodeWrite(project);
            } catch (error) {
              if (!(error instanceof BridgeError) || error.code !== OPENCODE_COPY_DAMAGED) throw error;
              if (reason !== 'time') return false;
            }
          }
          // Under the copy lock, prove previous processes ended (including tracked) before any deletion or release.
          const cleanup = await this.confirmRootCleanupForRelease(project);
          if (!cleanup.confirmed) {
            if (automatic) return false;
            throw this.unverifiedCleanupError(cleanup.blockingTaskIds);
          }
          try {
            await this.assertNoPendingMcpCustody(project.copyDirectory, project.executionStateDirectory);
          } catch (error) {
            if (automatic && error instanceof BridgeError && error.code === 'WINDOWS_EXECUTION_RECOVERY_FAILED') return false;
            throw error;
          }
          return this.withTaskSnapshots(lineageTasks, automatic, async () => {
            for (const related of lineageTasks) if (!this.checkTaskWritable(related, !automatic)) return false;
            const discardedIds = new Set(lineageTasks.map(related => related.record.taskId));
            const hasOtherInMemory = [...this.tasks.values()].some(other =>
              !discardedIds.has(other.record.taskId) && !other.record.discardedAt && other.project && this.sameCanonicalCopy(other.project, project));
            const hasOtherOnDisk = this.state.loadWithQuarantine().tasks.some(other =>
              !discardedIds.has(other.record.taskId) && !other.record.discardedAt && other.project && this.sameCanonicalCopy(other.project, project));
            const keepCanonicalWorkspace = Boolean(project.workspaceStateDirectory) && (hasOtherInMemory || hasOtherOnDisk);
            const copyPaths = project.workspaceStateDirectory ? [path.dirname(project.copyDirectory)] : [project.copyDirectory, project.gitDirectory];
            if (!keepCanonicalWorkspace && process.platform === 'linux' &&
                hasLinuxMountAlias(copyPaths, false)) {
              if (automatic) return false;
              throw new BridgeError('UNSAFE_PROJECT_PATH', 'Refusing to discard a copy containing a filesystem mount');
            }

            await this.retireLineage(lineageTasks, task, reason, async () => {
              if (!keepCanonicalWorkspace) {
                if (project.workspaceStateDirectory) {
                  assertNoLinkAncestrySync(path.dirname(this.openCodeDamagePath(project)), project.workspaceStateDirectory);
                }
                await discardProjectCopy({ ...project, executionPolicy: undefined });
                rmSync(this.openCodeDamagePath(project), { force: true });
                if (project.workspaceStateDirectory && isOwnedWorkspacePath(project.copyDirectory, 'copy', [this.config.stateDirectory])) {
                  rmSync(path.dirname(project.copyDirectory), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
                }
              } else {
                const metaFile = path.join(path.dirname(project.copyDirectory), WORKSPACE_META_FILE_NAME);
                const meta = readWorkspaceMetadata(metaFile);
                if (meta && meta.currentTaskId && discardedIds.has(meta.currentTaskId)) {
                  writeWorkspaceMetadata(metaFile, { ...meta, currentTaskId: undefined, currentLineageId: undefined, updatedAt: new Date().toISOString() });
                }
              }
            });
            return true;
          });
        }, { cleanupGuard: false, lockHeld: copyLockHeld });
      } catch (error) {
        if (automatic) {
          if (error instanceof StateLockUnverified) return error;
          if (error instanceof StateLockContention || (!entered && error instanceof BridgeError && error.code === 'TASK_NOT_READY')) return false;
        }
        throw error;
      }
    }
    return this.checkTaskWritable(task, !automatic);
  }

  private copyLineageForRetention(lineageId: string, now: number) {
    const tasks = [...this.tasks.values()];
    const related = tasks.filter(task => task.project && !task.record.discardedAt && this.lineageKey(task) === lineageId);
    if (!related.length || related.some(task => !this.canWriteOwner(task) || this.hasQuarantinedCopySibling(task.project!) || !terminal.has(task.record.status))) return;
    const latest = Math.max(...related.map(task => Date.parse(task.record.completedAt || task.record.createdAt)));
    const project = related[0]!.project!;
    const expired = now - latest >= this.config.copyRetentionHours * 3600000;
    if (!expired && this.hasOpenCodeDamage(project)) return;
    const hasOwnedActiveSibling = Boolean(project.workspaceStateDirectory) &&
      tasks.some(other => other.owned && !terminal.has(other.record.status) &&
        copyIdentity(other.record.workingDirectory) === copyIdentity(project.sourceDirectory));
    return { related, project, hasOwnedActiveSibling, expired, latest };
  }

  private async removeOrphanTaskFiles(): Promise<Pick<CleanupResult, 'removedOrphans' | 'legacyOpenCodeTaskIds'>> {
    const state = this.config.stateDirectory;
    const { tasks, quarantined } = this.state.loadWithQuarantine();
    const references = this.retentionReferences([...tasks, ...this.tasks.values()]);
    const legacyOpenCodeTaskIds: string[] = [];
    const dataRoot = path.join(state, OPENCODE_WRITE_DATA_DIRECTORY);
    assertNoLinkAncestrySync(dataRoot, state);
    for (const { record, project } of tasks) {
      if (project && !record.discardedAt && legacyOpenCodeDataDirectory(path.join(dataRoot, this.openCodeWriteRuntime(project).key))) {
        legacyOpenCodeTaskIds.push(record.taskId);
      }
    }
    const result: Pick<CleanupResult, 'removedOrphans' | 'legacyOpenCodeTaskIds'> =
      legacyOpenCodeTaskIds.length ? { legacyOpenCodeTaskIds } : {};
    // An unreadable snapshot may reference any of these files.
    if (quarantined.length) return result;

    const removed: OrphanRemoval = { archives: [], receipts: [], openCodeData: [], count: 0, bytes: 0 };
    sweep: for (const [directory, kind] of [
      [TASK_ARCHIVES_DIR_NAME, 'archives'], [executionReceiptsDirectory, 'receipts'], [OPENCODE_WRITE_DATA_DIRECTORY, 'openCodeData'],
    ] as const) {
      const parent = path.join(state, directory);
      assertNoLinkAncestrySync(parent, state);
      if (!lstatSync(parent, { throwIfNoEntry: false })?.isDirectory()) continue;
      const referenceKind = kind === 'openCodeData' ? 'openCode' : kind;
      for (const name of readdirSync(parent).sort()) {
        const target = path.join(parent, name);
        const receipt = kind === 'receipts';
        const id = receipt ? name.slice(0, -6) : name;
        const reference = receipt ? copyIdentity(target) : id;
        const stat = lstatSync(target, { throwIfNoEntry: false });
        if (receipt ? !stat?.isFile() || stat.nlink !== 1 : !stat?.isDirectory()) continue;
        let locks: string[];
        if (kind === 'openCodeData') {
          const match = openCodeDataKey.exec(name);
          if (!match) continue;
          locks = [match[1]!, `opencode-data-${name}`];
        } else {
          if ((receipt && !name.endsWith('.jsonl')) || id !== id.toLowerCase() || !z.string().uuid().safeParse(id).success) continue;
          locks = [`task-${id}`];
        }
        if (references[referenceKind].has(reference)) continue;
        const releases: Array<() => void> = [];
        try {
          for (const lock of locks) releases.push(this.state.acquire(lock));
          if (process.platform === 'linux' && hasLinuxMountAlias([target], false)) continue;
          const bytes = await retainedBytes(target);
          const fresh = this.state.loadWithQuarantine();
          if (fresh.quarantined.length) break sweep;
          if (this.retentionReferences([...fresh.tasks, ...this.tasks.values()])[referenceKind].has(reference)) continue;
          if (kind === 'openCodeData') removeOpenCodeWriteOverlay(state, name);
          else if (receipt) rmSync(target);
          else await removeTaskArchive(state, id);
          removed[kind].push(receipt ? name : id);
          removed.count++;
          removed.bytes += bytes;
        } catch (error) {
          if (!(error instanceof StateLockContention || error instanceof StateLockUnverified)) throw error;
        } finally {
          for (const release of releases.reverse()) release();
        }
      }
    }
    if (removed.count) result.removedOrphans = removed;
    return result;
  }

  private retainedDataPaths(): Set<string> {
    const state = this.config.stateDirectory;
    const references = this.retentionReferences(this.tasks.values());
    const targets = new Set([...references.archives].map(id => archiveDirectoryFor(state, id)));
    for (const { project } of this.tasks.values()) {
      if (!project) continue;
      targets.add(project.copyDirectory);
      targets.add(project.gitDirectory);
    }
    for (const key of references.openCode) targets.add(path.join(state, OPENCODE_WRITE_DATA_DIRECTORY, key));
    return targets;
  }

  async cleanup(now = Date.now(), sweepOrphans = true): Promise<CleanupResult> {
    if (this.degraded) return { discardedTaskIds: [] };
    const release = this.state.acquire('maintenance');
    try { return await this.cleanupHeld(now, sweepOrphans); } finally { release(); }
  }

  private async cleanupHeld(now: number, sweepOrphans: boolean): Promise<CleanupResult> {
    this.refresh();
    const protectedTempPaths = [this.config.stateDirectory,
      ...[...this.tasks.values()].flatMap(({ project }) => project ? [project.copyDirectory, project.gitDirectory] : [])];
    const removedTemporaryDirectories = this.quarantined.size ? [] : removeAbandonedTempDirectories(os.tmpdir(), now, protectedTempPaths);
    const discardedTaskIds: string[] = [];
    const sizeDiscarded: string[] = [];
    let unverifiedLock: StateLockUnverified | undefined;
    const lineageIds = new Set<string>();
    for (const task of this.tasks.values()) {
      if (task.project && !task.record.discardedAt) lineageIds.add(this.lineageKey(task));
    }
    const targets = new Map<string, number>();
    let bytes = 0;
    const state = this.config.stateDirectory;
    const stateRoots = [state, realpathSync.native(state)];
    for (const target of this.retainedDataPaths()) {
      const parent = path.dirname(target);
      if (!lstatSync(parent, { throwIfNoEntry: false })) continue;
      const stateRoot = stateRoots.find(root => isInside(root, target));
      if (stateRoot) assertNoLinkAncestrySync(parent, stateRoot);
      if (process.platform === 'linux' && hasLinuxMountAlias([target], false)) continue;
      const size = await retainedBytes(target);
      targets.set(target, size);
      bytes += size;
    }
    const limitBytes = this.config.maxRetainedTaskBytes;
    const candidates = [...lineageIds].flatMap(id => {
      const lineage = this.copyLineageForRetention(id, now);
      return lineage ? [{ id, latest: lineage.latest }] : [];
    }).sort((left, right) => left.latest - right.latest);
    for (const { id } of candidates) {
      const lineage = this.copyLineageForRetention(id, now);
      if (!lineage || (!lineage.expired && bytes <= limitBytes)) continue;
      const reason = lineage.expired ? 'time' : 'size';
      this.releaseCleanupAfterReboot(lineage.project);
      if (lineage.related.some(task => this.hasUnverifiedCleanup(task))) continue;
      let discarded: boolean | StateLockUnverified;
      if (lineage.hasOwnedActiveSibling) {
        let { related, project } = lineage;
        if (this.isProjectBusy(project) || this.hasOpenCodeDamage(project)) continue;
        let releaseRegistry: (() => void) | undefined;
        let busy = false;
        try {
          if (process.platform === 'win32') {
            try {
              releaseRegistry = this.state.acquire('registry');
              this.refresh();
              const current = this.copyLineageForRetention(id, now);
              if (!current?.hasOwnedActiveSibling || this.isProjectBusy(current.project) || this.hasOpenCodeDamage(current.project)) continue;
              ({ related, project } = current);
              if (related.some(task => !this.sameCanonicalCopy(task.project!, project) || this.hasUnverifiedCleanup(task)) ||
                  [...this.tasks.values()].some(task => !terminal.has(task.record.status) &&
                    task.options.nativeTest && 'backend' in task.options.nativeTest &&
                    task.options.nativeTest.backend === 'windows-lpac' &&
                    copyIdentity(task.record.workingDirectory) === copyIdentity(project.sourceDirectory))) continue;
              await this.assertNoPendingMcpCustody(project.copyDirectory, project.executionStateDirectory);
            } catch (error) {
              if (error instanceof StateLockContention ||
                  (error instanceof BridgeError && error.code === 'WINDOWS_EXECUTION_RECOVERY_FAILED')) continue;
              throw error;
            }
          }
          this.busyProjects.add(this.projectKey(project));
          busy = true;
          discarded = await this.withTaskSnapshots(related, true, async () => {
            if (related.some(task => !this.checkTaskWritable(task) || task.record.processCleanup?.verified === false)) return false;
            await this.retireLineage(related, related[0]!, reason);
            return true;
          });
        } catch (error) {
          if (error instanceof StateLockContention) continue;
          if (!(error instanceof StateLockUnverified)) throw error;
          discarded = error;
        } finally {
          releaseRegistry?.();
          if (busy) {
            this.busyProjects.delete(this.projectKey(project));
            this.scheduleInboxesForCopy(project.copyDirectory);
          }
        }
      } else {
        const { related } = lineage;
        if (related.some(task => this.isProjectBusy(task.project!) || this.hasLocalCopyLock(this.projectLock(task.project!)))) continue;
        try {
          discarded = await this.discardTask(related[0]!.record.taskId, true, false, reason);
        } catch (error) {
          if (error instanceof StateLockContention) continue;
          if (!(error instanceof StateLockUnverified)) throw error;
          discarded = error;
        }
      }
      if (discarded === true) {
        const ids = lineage.related.map(task => task.record.taskId);
        discardedTaskIds.push(...ids);
        if (reason === 'size') sizeDiscarded.push(...ids);
        for (const [target, size] of targets) {
          if (!lstatSync(target, { throwIfNoEntry: false })) {
            bytes -= size;
            targets.delete(target);
          }
        }
      } else if (discarded instanceof StateLockUnverified) {
        unverifiedLock ??= discarded;
      }
    }
    // Keep the cleanup diagnostic when an unverifiable lock prevented all progress.
    if (!discardedTaskIds.length && unverifiedLock) throw unverifiedLock;
    let fileCleanup: Pick<CleanupResult, 'removedOrphans' | 'legacyOpenCodeTaskIds'> = {};
    if (sweepOrphans) {
      let release: (() => void) | undefined;
      try {
        release = this.state.acquire('registry');
        fileCleanup = await this.removeOrphanTaskFiles();
      } catch (error) {
        if (release || !(error instanceof StateLockContention)) throw error;
      } finally { release?.(); }
    }
    return {
      discardedTaskIds, ...fileCleanup,
      ...(removedTemporaryDirectories.length ? { removedTemporaryDirectories } : {}),
      ...(sizeDiscarded.length || bytes > limitBytes
        ? { sizeRetention: { limitBytes, retainedBytes: bytes, discardedTaskIds: sizeDiscarded } } : {}),
    };
  }

  private async recoverPendingProcessContainers(): Promise<void> {
    if (this.degraded) return;
    this.refresh();
    const checked = new Set<string>();
    for (const task of this.tasks.values()) {
      const project = task.project;
      if (!project || task.record.discardedAt || !terminal.has(task.record.status) || !this.isProcessContainerTest(task)) continue;
      const key = this.projectKey(project);
      if (checked.has(key)) continue;
      checked.add(key);
      try {
        if (!readProcessCleanupMarkerSync(project)?.entries.some(entry => entry.provider === 'windows-processcontainer')) continue;
        await this.withProject(project, async () => {
          const marker = readProcessCleanupMarkerSync(project);
          if (!marker) return;
          const otherTaskIds = new Set(marker.entries.filter(entry => entry.provider !== 'windows-processcontainer').map(entry => entry.taskId));
          const entries = marker.entries.filter(entry => entry.provider === 'windows-processcontainer' && !otherTaskIds.has(entry.taskId));
          if (entries.length) await this.reconcileTrackedCleanupEntries(project, { ...marker, entries });
        }, { cleanupGuard: false });
      } catch (error) {
        if (error instanceof StateLockContention || error instanceof StateLockUnverified ||
            (error instanceof BridgeError && (error.code === 'TASK_NOT_READY' || error.code === 'PROCESS_CLEANUP_UNVERIFIED'))) continue;
        throw error;
      }
    }
  }

  // The warning carries only the code, since error messages may contain private paths.
  async maintain(now = Date.now()): Promise<string | undefined> {
    if (this.degraded) return undefined;
    try {
      let release: () => void;
      try { release = this.state.acquire('maintenance'); }
      catch (error) {
        if (error instanceof StateLockContention) return undefined;
        throw error;
      }
      let result: CleanupResult;
      try {
        try { await this.recoverPendingProcessContainers(); }
        finally { result = await this.cleanupHeld(now, false); }
      } finally { release(); }
      this.maintenanceIssue = undefined;
      if (result.sizeRetention) {
        const { discardedTaskIds, retainedBytes, limitBytes } = result.sizeRetention;
        if (discardedTaskIds.length) return `Size retention discarded ${discardedTaskIds.length} retained tasks; ${retainedBytes} of ${limitBytes} bytes in use.`;
      }
      return undefined;
    } catch (error) {
      const code = maintenanceErrorCode(error);
      if (this.maintenanceIssue && this.maintenanceIssue.code === code) {
        this.maintenanceIssue.failures++;
        return undefined;
      }
      this.maintenanceIssue = {
        operation: 'copy-cleanup',
        code,
        since: new Date(now).toISOString(),
        failures: 1,
      };
      return `Copy cleanup failed (${code}); the server keeps running and retries every minute. See maintenanceIssues in black_gravity_health.`;
    }
  }

  async integrate(taskId: string, expectedSha256: string, confirm?: (preview: ChangePreview) => Promise<boolean | IntegrationApproval>) {
    this.assertStateDirectoryUsable();
    this.refresh();
    const task = this.tasks.get(taskId);
    if (!task) this.assertNotQuarantined(taskId);
    if (task?.project) this.assertNoOpenCodeDamage(task.project);
    if (!task || !task.project || task.record.status !== 'completed') throw new BridgeError('TASK_NOT_READY', 'Only completed tasks can be integrated');
    if (task.record.integratedAt) throw new BridgeError('ALREADY_INTEGRATED', 'This task was already integrated');
    if (task.record.mode === 'read-only') throw new BridgeError('READ_ONLY_TASK', 'Read-only tasks cannot be integrated');
    await this.assertProcessesReconciled(task.record);
    if ([...this.tasks.values()].filter(other => this.sameLineage(other, task)).at(-1) !== task) {
      throw new BridgeError('TASK_NOT_READY', 'Preview and integrate the latest task for this copy');
    }
    if ([...this.tasks.values()].some(other => other !== task && this.sameLineage(other, task) && !terminal.has(other.record.status))) {
      throw new BridgeError('TASK_NOT_READY', 'Wait for the resumed task to finish');
    }
    return this.withProject(task.project, async () => {
      const { preview: reviewed, archive: initialArchive } = await this.previewTaskUnderLock(task);
      if (!reviewed.files.length) throw new BridgeError('NO_CHANGES', 'The isolated copy has no changes');
      if (reviewed.sha256 !== expectedSha256) throw new BridgeError('REVIEW_CHANGED', 'Preview the current patch before requesting confirmation');
      this.assertTaskWritable(task);
      const auto = this.config.approvalMode === 'auto';
      if (!auto && !confirm) throw new BridgeError('APPROVAL_REQUIRED', 'Integration requires confirmation');
      await this.requireVerification(task, expectedSha256, initialArchive);
      const approval = auto ? undefined : await confirm!(reviewed);
      if (!auto && approval !== true && (typeof approval !== 'object' || approval?.confirmed !== true)) {
        throw new BridgeError('APPROVAL_DENIED', 'Integration was not confirmed');
      }
      const releaseSource = this.state.acquire('source-' + createHash('sha256').update(task.record.workingDirectory).digest('hex'));
      let releaseSnapshots: (() => void) | undefined;
      try {
        this.assertTaskWritable(task);
        const { preview: current, archive: recheckedArchive } = await this.previewTaskUnderLock(task);
        if (current.sha256 !== expectedSha256) throw new BridgeError('REVIEW_CHANGED', 'The copy changed after confirmation');
        await this.requireVerification(task, expectedSha256, recheckedArchive);
        const restoreCheckpoint = !this.isCurrentOccupant(task);
        if (restoreCheckpoint) {
          if (!task.project!.archiveSha256) {
            throw new BridgeError('CHECKPOINT_UNAVAILABLE', `No verified checkpoint digest is pinned for task ${task.record.taskId}`);
          }
          await this.ensureRootReadyForReuse(task.record.workingDirectory, { excludeTaskId: task.record.taskId, lockHeld: true });
          await this.moveLegacyWorkspace(task.record.workingDirectory, task);
        }
        // Approval and cleanup can await work that needs these locks. Reserve
        // ownership only for the final recheck, source mutation and publication.
        const lineage = [...this.tasks.values()].filter(related => this.sameLineage(related, task));
        releaseSnapshots = this.lockTaskSnapshots([task, ...lineage].map(related => related.record.taskId), false);
        this.assertTaskWritable(task);
        for (const related of lineage) if (related !== task) this.assertTaskWritable(related);
        if (restoreCheckpoint) {
          const restored = await restoreTaskCheckpointIntoWorkspace({
            stateDirectory: this.config.stateDirectory,
            sourceTaskId: task.record.taskId,
            expectedManifestSha256: task.project!.archiveSha256!,
            targetTaskId: task.record.taskId,
            targetLineageId: task.project!.lineageId ?? randomUUID(),
            limits: this.config,
          });
          if (restored.archive.manifest.patchSha256 !== expectedSha256) {
            throw new BridgeError('REVIEW_CHANGED', 'Restored checkpoint patch no longer matches expected digest');
          }
          task.project = this.cloneProject(restored.project, {
            archivedAt: task.project!.archivedAt,
            archiveSha256: task.project!.archiveSha256,
            modelProofFailure: task.project!.modelProofFailure,
            executionPolicy: task.project!.executionPolicy,
            executionStateDirectory: task.project!.executionStateDirectory,
          });
        }
        await this.verifyRetainedOpenCodeWrite(task.project!);
        const preview = await integrateProjectCopy(task.project!, expectedSha256, this.config);
        for (const related of lineage) {
          related.record.integratedAt = new Date().toISOString();
          this.events.append(related.record.taskId, 'copy.integrated', { sha256: expectedSha256, approvalSource: auto ? 'auto' : 'mcp-elicitation',
            ...(preview.restoredByteOrderMarks ? { restoredByteOrderMarks: preview.restoredByteOrderMarks } : {}),
            ...(preview.leftoverFiles ? { leftoverFiles: preview.leftoverFiles } : {}) });
        }
        if (typeof approval === 'object' && approval.rememberProject === true) {
          try { this.state.rememberIntegrationRoot(task.record.workingDirectory); }
          catch { throw new BridgeError('INTEGRATION_PREFERENCE_FAILED', 'The patch was applied, but project authorization could not be saved; future integrations still require confirmation unless already preauthorized'); }
        }
        return preview;
      } finally {
        try { releaseSnapshots?.(); } finally { releaseSource(); }
      }
    }, { allowMissingCopyIf: () => this.hasVerifiedFencedFailedPrepArchive(task, true) });
  }

  private declaredContainment(provider: string | undefined): ProcessContainment {
    return declaredProcessContainment(provider ? this.executors.get(provider)?.adapter : undefined);
  }

  private entryContainment(entry: ProcessCleanupMarkerEntry): ProcessContainment {
    return entry.containment ?? this.declaredContainment(entry.provider);
  }

  private recordContainment(record: TaskRecord): ProcessContainment {
    return record.processCleanup?.containment ?? this.declaredContainment(record.execution?.provider ?? this.executor.identity.provider);
  }

  private recordBlocksCleanup(record: TaskRecord): boolean {
    return Boolean(record.processCleanup && !record.processCleanup.verified && this.recordContainment(record) !== 'tracked');
  }

  private isProcessContainerTest(task: InternalTask | undefined): boolean {
    const request = task?.options.nativeTest;
    return Boolean(request && 'backend' in request && request.backend === 'windows-processcontainer');
  }

  private isPendingProcessContainerCleanup(task: InternalTask | undefined, record = task?.record): boolean {
    const cleanup = record?.processCleanup;
    return cleanup?.verified === false && cleanup.spawnedAt === task?.options.processContainerSpawnedAt;
  }

  private hasUnverifiedCleanup(task: InternalTask, retainingSnapshots = false): boolean {
    if (!task.project || task.record.discardedAt) return false;
    let marker: ProcessCleanupMarker | undefined;
    try {
      marker = readProcessCleanupMarkerSync(task.project);
    } catch {
      return true;
    }
    if (marker?.entries.some(entry => this.entryContainment(entry) !== 'tracked')) return true;
    if (retainingSnapshots && marker?.entries.some(entry => entry.provider === 'windows-processcontainer')) return true;
    for (const candidate of this.tasks.values()) {
      if (!candidate.record.discardedAt && candidate.project && this.sameCanonicalCopy(candidate.project, task.project) &&
          (this.recordBlocksCleanup(candidate.record) ||
            (retainingSnapshots && this.isPendingProcessContainerCleanup(candidate)))) {
        return true;
      }
    }
    return false;
  }

  private retentionLimitError(candidate: InternalTask | undefined): BridgeError {
    if (candidate && this.hasUnverifiedCleanup(candidate)) {
      return new BridgeError(
        'QUEUE_FULL',
        `Task retention limit reached; task ${candidate.record.taskId} has unconfirmed process cleanup and is retained until it is discarded (black_gravity_discard frees its slot)`,
      );
    }
    if (candidate) {
      const taskId = candidate.record.taskId;
      const owner = this.state.readTaskOwner(taskId);
      const reason = owner && !this.canWriteOwner(owner)
        ? 'has another owner whose exit has not been confirmed'
        : 'is not available for automatic eviction';
      return new BridgeError('QUEUE_FULL', `Task retention limit reached; task ${taskId} ${reason}`);
    }
    return new BridgeError('QUEUE_FULL', 'Task retention limit reached with active tasks');
  }

  private hasPendingInbox(record: TaskRecord): boolean {
    return Boolean(record.dispatching || record.inbox?.some(item => item.receipt.state === 'queued'));
  }

  private inboxReceipt(item: CallerInboxItem): CallerMessageReceipt {
    return { ...item.receipt, ...(item.receipt.error ? { error: { ...item.receipt.error } } : {}) };
  }

  inbox(taskId: string) {
    this.assertStateDirectoryUsable();
    this.status(taskId);
    const task = this.tasks.get(taskId)!;
    if (task.project) this.scheduleInbox(this.lineageKey(task));
    return (task.record.inbox ?? []).map(item => ({
      messageId: item.messageId, taskId, text: item.text, receivedAt: item.receivedAt, receipt: this.inboxReceipt(item),
    }));
  }

  async sendMessage(taskId: string, messageId: string, text: string, peerOrigin?: PeerOrigin) {
    this.assertStateDirectoryUsable();
    if (this.stopped) throw new BridgeError('AGY_PROCESS_FAILED', 'Server is shutting down');
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(messageId) || !text.trim() || text.length > 2000) {
      throw new BridgeError('INVALID_MESSAGE', 'Provide a UUID and between 1 and 2000 characters of caller text');
    }
    if (containsCredential(text)) throw new BridgeError('INPUT_SECRET_DETECTED', 'Message contains a credential-like value; remove it before sending');
    messageId = messageId.toLowerCase();
    if (peerOrigin) {
      peerOrigin = peerOriginSchema.parse(peerOrigin);
      peerOrigin = { ...peerOrigin, groupId: peerOrigin.groupId.toLowerCase(), sourceTaskId: peerOrigin.sourceTaskId.toLowerCase(), messageId: peerOrigin.messageId.toLowerCase() };
    }
    const target = this.tasks.get(taskId);
    if (target) await this.assertProcessesReconciled(target.record);
    const release = this.state.acquire('registry');
    let lineage: string | undefined;
    try {
      this.refresh();
      this.recoverInboxClaims(true);
      const task = this.requireTask(taskId);
      const existing = task.record.inbox?.find(item => item.messageId === messageId);
      if (existing && (existing.text !== text || JSON.stringify(existing.peerOrigin) !== JSON.stringify(peerOrigin))) throw new BridgeError('MESSAGE_ID_CONFLICT', 'This message ID already identifies different text or origin');
      if (peerOrigin && (!existing || existing.receipt.state === 'queued')) this.assertPeerInput(task.record, text, peerOrigin);
      if (existing && existing.receipt.state !== 'queued') return { receipt: this.inboxReceipt(existing) };
      this.writeTaskRecord(task, current => {
        if (current.record.integratedAt || current.record.discardedAt || (!current.project && terminal.has(current.record.status))) {
          throw new BridgeError('INVALID_MESSAGE_TARGET', 'This task no longer retains a conversation copy');
        }
        if (!existing) {
          if (current.record.group) {
            const group = new GroupStore(this.config.stateDirectory).read(current.record.group.groupId);
            if (group.definition.workflow && group.nodes[current.record.group.nodeKey]?.checkpoint) throw new BridgeError('WORKFLOW_NODE_CLOSED', 'Checkpointed workflow outputs cannot accept another input');
          }
          if ((current.record.inbox?.length ?? 0) >= 20) throw new BridgeError('INBOX_FULL', 'At most 20 caller messages can be retained on one task');
          const item: CallerInboxItem = { messageId, taskId, text, ...(peerOrigin ? { peerOrigin } : {}), receivedAt: new Date().toISOString(), receipt: { messageId, taskId, state: 'queued' } };
          current.record.inbox = [...(current.record.inbox ?? []), item];
          this.events.append(taskId, 'caller.message-queued', { messageId });
        } else {
          // A failed save can leave a queued item in the live record.
          this.persist(taskId);
        }
        lineage = current.project ? this.lineageKey(current) : undefined;
        if (terminal.has(current.record.status) && current.record.status !== 'completed') {
          this.failPendingInbox(lineage, current, current.record.status === 'cancelled' ? 'cancelled' : 'failed', 'TASK_NOT_COMPLETED');
        }
      });
    } finally { release(); }
    if (lineage) await this.flushInbox(lineage);
    this.refresh();
    const item = this.tasks.get(taskId)?.record.inbox?.find(entry => entry.messageId === messageId);
    if (!item) throw new BridgeError('TASK_NOT_FOUND', 'Caller message target was removed');
    return { receipt: this.inboxReceipt(item) };
  }

  private checkGroupBudget(groupId: string, pending?: { taskId: string; zeroTokens: boolean }): void {
    const group = new GroupStore(this.config.stateDirectory).read(groupId);
    if (group.state !== 'running') throw new BridgeError('GROUP_CLOSED', 'Start or resume the group before another model turn');
    requireGroupBudget(observeGroupBudget(group, [...this.tasks.values()].map(task => task.record), pending));
  }

  private assertPeerInput(target: TaskRecord, text: string, origin: PeerOrigin): void {
    const sender = this.tasks.get(origin.sourceTaskId)?.record;
    const group = new GroupStore(this.config.stateDirectory).read(origin.groupId);
    const check = (task: TaskRecord | undefined, key: string): task is TaskRecord => {
      if (!task?.group) return false;
      const root = this.tasks.get(task.group.rootTaskId)?.record;
      return task.group.groupId.toLowerCase() === group.groupId.toLowerCase() && task.group.nodeKey === key &&
        task.group.definitionSha256 === group.definitionSha256 && task.workingDirectory === group.definition.workingDirectory &&
        task.group.owner === group.definition.jobs.find(job => job.key === key)?.owner && task.role === task.group.owner &&
        !!root?.group && root.group.rootTaskId.toLowerCase() === root.taskId.toLowerCase() &&
        root.group.groupId.toLowerCase() === group.groupId.toLowerCase() && root.group.nodeKey === key &&
        root.group.definitionSha256 === group.definitionSha256 && root.group.owner === task.group.owner && root.role === task.role && root.workingDirectory === task.workingDirectory;
    };
    const routes = (group.definition as typeof group.definition & { peerRoutes?: Array<{ from: string; to: string }> }).peerRoutes ?? [];
    if (group.state !== 'running' || !check(sender, origin.fromNode) || !target.group || !check(target, target.group.nodeKey) ||
        !isPeerRouteAllowed({ nodes: group.definition.jobs.map(({ key, owner, dependsOn }) => ({ key, owner, dependsOn })) }, routes, origin.fromNode, target.group.nodeKey) ||
        !sender!.peerRequests?.some(input => input.messageId.toLowerCase() === origin.messageId && input.toNode === target.group!.nodeKey && input.text === text)) {
      throw new BridgeError('INVALID_PEER_MESSAGE', 'Peer input is outside the selected route, project, membership or public request');
    }
  }

  private failPendingInbox(lineage: string | undefined, current: InternalTask, state: 'failed' | 'cancelled', code: string): void {
    const related = lineage ? [...this.tasks.values()].filter(task => task.project && this.lineageKey(task) === lineage) : [current];
    for (const task of related) {
      if (!this.canWriteOwner(task)) continue;
      const taskId = task.record.taskId;
      const queued = task.record.inbox?.filter(item => item.receipt.state === 'queued' && task.record.dispatching?.messageId !== item.messageId);
      if (!queued?.length) continue;
      let release: (() => void) | undefined;
      // Recovery must stage sibling updates and let the batch decide whether to publish the transition.
      if (!this.pendingSnapshots && task !== current && task.ownerId !== this.inboxOwnerId && !this.lockedTaskSnapshots.has(taskId)) {
        release = this.lockTaskSnapshot(taskId, true);
        if (!release) continue;
      }
      try {
        if (release && !this.checkTaskWritable(task)) continue;
        for (const item of queued) {
          item.receipt = { messageId: item.messageId, taskId, state, error: { code, message: 'The conversation ended before this input was dispatched' } };
        }
        this.events.append(taskId, 'caller.messages-stopped', { state, code });
      } finally { release?.(); }
    }
  }

  private recoverInboxClaims(locked = false): void {
    if (!locked) {
      let release: (() => void) | undefined;
      try { release = this.state.acquire('registry'); this.refresh(); this.recoverInboxClaims(true); }
      catch (error) { if (!(error instanceof BridgeError && error.code === 'STATE_BUSY')) throw error; }
      finally { release?.(); }
      return;
    }
    for (const task of this.tasks.values()) {
      const claim = task.record.dispatching;
      if (!claim || this.claimingMessages.has(task.record.taskId) || !this.canWriteOwner(task)) continue;
      const release = this.lockTaskSnapshot(task.record.taskId, true);
      if (!release) continue;
      try {
        if (!this.checkTaskWritable(task)) continue;
        const item = task.record.inbox?.find(entry => entry.messageId === claim.messageId);
        const continuation = [...this.tasks.values()].find(candidate => candidate.record.sourceMessage?.taskId === task.record.taskId && candidate.record.sourceMessage.messageId === claim.messageId);
        if (item) {
          const accepted = continuation && continuation.record.error?.code !== 'STATE_PERSISTENCE_FAILED' ? continuation.record : undefined;
          if (continuation && !this.linkInboxContinuation(task, continuation.record.parentTaskId, continuation.record.taskId)) continue;
          item.receipt = accepted ? { messageId: item.messageId, taskId: task.record.taskId, state: 'sent', continuationTaskId: accepted.taskId }
            : { messageId: item.messageId, taskId: task.record.taskId, state: 'failed', error: { code: 'DISPATCH_INTERRUPTED', message: 'Dispatch was interrupted without a retained continuation; it will not be replayed' } };
        }
        delete task.record.dispatching;
        this.events.append(task.record.taskId, 'caller.dispatch-recovered', { messageId: claim.messageId, state: item?.receipt.state ?? 'failed' });
      } finally { release(); }
    }
  }

  private linkInboxContinuation(target: InternalTask, parentTaskId: string | undefined, continuationTaskId: string): boolean {
    const parent = parentTaskId ? this.tasks.get(parentTaskId) : undefined;
    if (!parent || !this.canWriteOwner(parent)) return true;
    if (parent === target) {
      target.record.continuationTaskId = continuationTaskId;
      return true;
    }
    const release = this.lockTaskSnapshot(parent.record.taskId, true);
    if (!release) return false;
    try {
      if (this.checkTaskWritable(parent)) {
        parent.record.continuationTaskId = continuationTaskId;
        this.persist(parent.record.taskId);
      }
      return true;
    } finally { release(); }
  }

  private continuationState(taskId: string) {
    const task = this.tasks.get(taskId)!;
    const lineage = task.project ? this.lineageKey(task) : undefined;
    const related = lineage ? [...this.tasks.values()].filter(candidate => candidate.project && this.lineageKey(candidate) === lineage) : [task];
    const continuationPending = related.some(candidate => this.hasPendingInbox(candidate.record));
    if (lineage && continuationPending && terminal.has(task.record.status)) this.scheduleInbox(lineage);
    return { ...(task.record.continuationTaskId ? { continuationTaskId: task.record.continuationTaskId } : {}), continuationPending };
  }

  private scheduleInboxesForCopy(copyDirectory: string): void {
    const copyKey = workspaceCopyLockPath(copyDirectory);
    const lineages = new Set<string>();
    for (const task of this.tasks.values()) {
      if (task.project && this.projectKey(task.project) === copyKey && this.hasPendingInbox(task.record)) {
        lineages.add(this.lineageKey(task));
      }
    }
    for (const lineage of lineages) this.scheduleInbox(lineage);
  }

  private scheduleInbox(lineage: string): void {
    if (this.stopped || this.flushingInboxes.has(lineage)) return;
    void this.flushInbox(lineage).catch(error => process.stderr.write('Caller inbox dispatch failed: ' + (error instanceof BridgeError ? error.code : 'AGY_PROCESS_FAILED') + '\n'));
  }

  private async flushInbox(lineage: string): Promise<void> {
    if (this.stopped || this.flushingInboxes.has(lineage)) return;
    this.flushingInboxes.add(lineage);
    let target: InternalTask | undefined;
    let latest: InternalTask | undefined;
    let item: CallerInboxItem | undefined;
    let sent = false;
    try {
      const release = this.state.acquire('registry');
      try {
        this.refresh();
        this.recoverInboxClaims(true);
        const related = [...this.tasks.values()].filter(task => task.project && this.lineageKey(task) === lineage);
        latest = related.filter(task => !(task.record.error?.code === 'STATE_PERSISTENCE_FAILED' && !task.record.startedAt)).at(-1);
        if (!latest || !terminal.has(latest.record.status) || latest.owned || !this.canWriteOwner(latest) || this.isProjectBusy(latest.project!)) return;
        if (latest.record.status !== 'completed' || latest.record.integratedAt || latest.record.discardedAt || !latest.record.sessionId) {
          this.failPendingInbox(lineage, latest, 'failed', 'INVALID_MESSAGE_TARGET'); return;
        }
        if (related.some(task => task.record.dispatching)) return;
        const queued = related.flatMap(task => (task.record.inbox ?? []).filter(entry => entry.receipt.state === 'queued').map(entry => ({ task, entry })));
        queued.sort((a, b) => a.entry.receivedAt.localeCompare(b.entry.receivedAt));
        const first = queued[0]; if (!first) return;
        target = first.task; item = first.entry;
        if (!this.canWriteOwner(target)) return;
        this.writeTaskRecord(target, current => {
          this.assertTaskWritable(latest!);
          current.record.dispatching = { messageId: first.entry.messageId, ownerId: this.inboxOwnerId };
          this.events.append(current.record.taskId, 'caller.message-dispatching', { messageId: first.entry.messageId });
          this.claimingMessages.add(current.record.taskId);
        });
      } finally { release(); }
      try {
        const continuation = await this.run({ workingDirectory: latest!.record.workingDirectory,
          prompt: item!.text, peerOrigin: item!.peerOrigin, mode: latest!.record.mode, role: latest!.record.role, model: latest!.record.model ?? null,
          deliveryMode: latest!.record.deliveryMode, timeoutSeconds: latest!.options.timeoutSeconds,
          parentTaskId: latest!.record.taskId, sourceMessage: { taskId: target!.record.taskId, messageId: item!.messageId } }, latest!.record.taskId);
        const finish = this.state.acquire('registry');
        try {
          this.refresh();
          const currentTarget = this.tasks.get(target!.record.taskId);
          if (!currentTarget || currentTarget.record.dispatching?.ownerId !== this.inboxOwnerId) return;
          target = currentTarget;
          this.writeTaskRecord(target, current => {
            if (!this.linkInboxContinuation(current, latest!.record.taskId, continuation.taskId)) return;
            const queuedItem = current.record.inbox!.find(entry => entry.messageId === item!.messageId)!;
            queuedItem.receipt = { messageId: queuedItem.messageId, taskId: current.record.taskId, state: 'sent', continuationTaskId: continuation.taskId };
            delete current.record.dispatching;
            this.events.append(current.record.taskId, 'caller.message-sent', { messageId: queuedItem.messageId, continuationTaskId: continuation.taskId });
            sent = true;
          });
        } finally { finish(); }
      } catch (error) {
        const finish = this.state.acquire('registry');
        try {
          this.refresh();
          target = this.tasks.get(target!.record.taskId);
          item = target?.record.inbox?.find(entry => entry.messageId === item!.messageId);
          if (!target || !item || target.record.dispatching?.ownerId !== this.inboxOwnerId) return;
          const queuedItem = item;
          this.writeTaskRecord(target, current => {
            const accepted = [...this.tasks.values()].find(task => task.record.sourceMessage?.taskId === current.record.taskId && task.record.sourceMessage.messageId === queuedItem.messageId);
            if (accepted && accepted.record.error?.code !== 'STATE_PERSISTENCE_FAILED') {
              if (!this.linkInboxContinuation(current, accepted.record.parentTaskId, accepted.record.taskId)) return;
              queuedItem.receipt = { messageId: queuedItem.messageId, taskId: current.record.taskId, state: 'sent', continuationTaskId: accepted.record.taskId };
            } else if (!accepted && error instanceof BridgeError && (error.code === 'STATE_BUSY' || error.code === 'GROUP_BUDGET_PENDING')) {
              // run refused before accepting a continuation; this known-unsent input may be tried again by an explicit call or after a scoped lock releases.
            } else queuedItem.receipt = { messageId: queuedItem.messageId, taskId: current.record.taskId, state: 'failed', error: { code: error instanceof BridgeError ? error.code : 'AGY_PROCESS_FAILED', message: 'The continuation was not accepted' } };
            delete current.record.dispatching;
            this.events.append(current.record.taskId, 'caller.message-dispatch-ended', { messageId: queuedItem.messageId, state: queuedItem.receipt.state });
          });
        } finally { finish(); }
      }
    } catch (error) {
      if (!(error instanceof BridgeError && error.code === 'STATE_BUSY')) throw error;
    } finally {
      if (target) this.claimingMessages.delete(target.record.taskId);
      this.flushingInboxes.delete(lineage);
      if (sent && !this.stopped) queueMicrotask(() => this.scheduleInbox(lineage));
    }
  }

  setDeliveryMode(taskId: string, mode: DeliveryMode) {
    this.assertStateDirectoryUsable();
    const deliveryMode = deliveryModeSchema.parse(mode);
    const release = this.state.acquire('registry');
    try {
      this.refresh();
      const task = this.requireTask(taskId);
      return this.writeTaskRecord(task, current => {
        current.record.deliveryMode = deliveryMode;
        current.options.deliveryMode = deliveryMode;
        this.events.append(taskId, 'delivery.updated', { deliveryMode });
        return { taskId, deliveryMode };
      });
    } finally { release(); }
  }

  readEvents(taskId: string, after = 0, limit = 200) {
    this.assertStateDirectoryUsable();
    this.status(taskId);
    return this.events.read(taskId, after, limit);
  }

  appendPeerDeliveryEvent(targetTaskId: string | undefined, sourceTaskId: string, data: PeerDeliveryEvent): void {
    try {
      const release = this.state.acquire('registry');
      try {
        this.refresh();
        const target = targetTaskId ? this.tasks.get(targetTaskId) : undefined;
        const task = target ?? this.tasks.get(sourceTaskId);
        if (!task) return;
        const type = data.category === 'unverified' ? 'peer.delivery-unverified' : 'peer.delivery-failed';
        this.writeTaskRecord(task, current => this.events.append(current.record.taskId, type, data));
      } finally { release(); }
    } catch {
      // Event reporting is best effort; the persisted group receipt records the failure.
    }
  }

  async waitMany(input: unknown, timeoutSeconds = 30, signal?: AbortSignal) {
    this.assertStateDirectoryUsable();
    const targets = waitTargetsSchema.parse(input);
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 60) throw new BridgeError('INVALID_TIMEOUT', 'Wait timeout must be between 1 and 60 seconds');
    if (this.waiting >= this.config.maxConcurrentTasks + this.config.maxQueuedTasks) throw new BridgeError('WAIT_LIMIT_EXCEEDED', 'Too many concurrent waits');
    this.waiting++;
    try {
      const deadline = Date.now() + timeoutSeconds * 1000;
      for (;;) {
        if (signal?.aborted) throw new BridgeError('WAIT_CANCELLED', 'Waiting cancelled; tasks continue');
        const page = jointWaitPage(this.list(), targets);
        if (page.ready || page.hasMessages || Date.now() >= deadline) return { ready: page.ready, timedOut: !page.ready && !page.hasMessages, hasMoreMessages: page.hasMoreMessages, tasks: page.tasks };
        try { await delay(Math.min(100, Math.max(1, deadline - Date.now())), undefined, { signal }); }
        catch { throw new BridgeError('WAIT_CANCELLED', 'Waiting cancelled; tasks continue'); }
      }
    } finally { this.waiting--; }
  }

  async wait(taskId: string, after = 0, timeoutSeconds = 30, signal?: AbortSignal, onEvent?: (event: BridgeEvent) => Promise<void>, cursorMode?: DeliveryMode) {
    this.assertStateDirectoryUsable();
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 60) {
      throw new BridgeError('INVALID_TIMEOUT', 'Wait timeout must be between 1 and 60 seconds');
    }
    if (this.waiting >= this.config.maxConcurrentTasks + this.config.maxQueuedTasks) throw new BridgeError('WAIT_LIMIT_EXCEEDED', 'Too many concurrent waits');
    this.waiting++;
    const deadline = Date.now() + timeoutSeconds * 1000;
    const deliveryMode = this.status(taskId).deliveryMode ?? 'events';
    const cursorReset = cursorMode !== undefined && cursorMode !== deliveryMode;
    if (cursorReset) after = 0;
    let cursor = after;
    try {
      while (true) {
        if (signal?.aborted) throw new BridgeError('WAIT_CANCELLED', 'Waiting was cancelled; the task continues');
        const task = this.status(taskId);
        const continuation = this.continuationState(taskId);
        if (deliveryMode === 'messages') {
          const messages = readMessages(task, after);
          const ready = terminal.has(task.status);
          if (messages.messages.length || (ready && (!continuation.continuationPending || continuation.continuationTaskId)) || Date.now() >= deadline) return {
            taskId, status: task.status, ready, timedOut: !ready && !messages.messages.length,
            deliveryMode, cursorReset, ...continuation, ...messages, tokenUsage: task.tokenUsage,
          };
          await delay(Math.min(250, Math.max(1, deadline - Date.now())), undefined, { signal });
          continue;
        }
        const page = this.events.read(taskId, cursor, 1000);
        for (const event of page.events) { await onEvent?.(event); cursor = event.sequence; }
        const ready = terminal.has(task.status);
        if (ready || Date.now() >= deadline) return {
          taskId, status: task.status, ready, timedOut: !ready, deliveryMode, cursorReset, ...continuation,
          ...this.events.read(taskId, after, 1000), tokenUsage: task.tokenUsage,
        };
        await delay(Math.min(250, Math.max(1, deadline - Date.now())), undefined, { signal });
      }
    } catch (error) {
      if (signal?.aborted) throw new BridgeError('WAIT_CANCELLED', 'Waiting was cancelled; the task continues');
      throw error;
    } finally { this.waiting--; }
  }

  sessions(): Array<{ sessionId: string; taskIds: string[] }> {
    this.assertStateDirectoryUsable();
    this.refresh();
    const sessions = new Map<string, string[]>();
    for (const { record } of this.tasks.values()) {
      if (record.sessionId) sessions.set(record.sessionId, [...(sessions.get(record.sessionId) || []), record.taskId]);
    }
    return [...sessions].map(([sessionId, taskIds]) => ({ sessionId, taskIds }));
  }

  async cancel(taskId: string): Promise<TaskRecord> {
    this.assertStateDirectoryUsable();
    this.refresh();
    const task = this.requireTask(taskId);
    if (terminal.has(task.record.status)) return this.status(taskId);
    if (!task.owned) throw this.ownershipRefusal('TASK_OWNED_BY_OTHER_SERVER', 'Cancel the task in the bridge process that started it', this.taskOwner, this.state.readTaskOwner(taskId));
    this.assertTaskWritable(task);
    // A task already taken by pump() is still marked queued until it starts; it is cancelled through its termination flag instead.
    const index = this.queue.indexOf(taskId);
    if (task.record.status === 'queued' && index !== -1) {
      this.queue.splice(index, 1);
      task.record.status = 'cancelled';
      task.record.error = { code: 'TASK_CANCELLED', message: 'Task cancelled before execution' };
      task.record.completedAt = new Date().toISOString();
      this.failPendingInbox(task.project ? this.lineageKey(task) : undefined, task, 'cancelled', 'TASK_CANCELLED');
      appendMessage(task.record, 'error', 'bridge', 'Task cancelled before execution');
      this.events.append(taskId, 'task.cancelled', {});
      task.owned = false;
      task.releaseProject?.(); task.releaseProject = undefined;
    } else {
      if (!task.termination) {
        task.termination = 'cancelled';
      }
      if (task.nativeAbort) task.nativeAbort.abort();
      if (task.executionAbort) task.executionAbort.abort('cancelled');
      const nativeTest = task.options.nativeTest;
      if (task.child && !(nativeTest && 'backend' in nativeTest && nativeTest.backend === 'windows-processcontainer' && task.nativeAbort)) {
        this.terminate(task.child);
      }
    }
    return this.status(taskId);
  }

  async shutdown(): Promise<void> {
    if (this.degraded) {
      closedTaskOwners.add(this.inboxOwnerId);
      return;
    }
    await this.groupManager?.shutdown();
    this.stopped = true;
    const owned = [...this.tasks.values()].filter(task => task.owned);
    await Promise.all(owned.map(task => this.cancel(task.record.taskId)));
    await Promise.all(owned.map(task => task.completion));
    closedTaskOwners.add(this.inboxOwnerId);
  }

  private taskKind(task: InternalTask): string {
    return task.record.execution?.provider ?? this.executor.identity.provider;
  }

  private isTaskEligible(task: InternalTask): boolean {
    const projectKey = copyIdentity(task.record.workingDirectory);
    const kind = this.taskKind(task);
    for (const activeEntry of this.activeTasks.values()) {
      if (activeEntry.projectKey === projectKey) return false;
      if (kind === 'agy' && activeEntry.kind === 'agy') return false;
    }
    if (kind === 'opencode') {
      const limit = Math.min(this.config.maxConcurrentOpenCodeTasks, this.config.maxConcurrentTasks);
      let activeOpenCode = 0;
      for (const activeEntry of this.activeTasks.values()) {
        if (activeEntry.kind === 'opencode') activeOpenCode++;
      }
      if (activeOpenCode >= limit) return false;
    }
    return true;
  }

  private pump(): void {
    if (this.stopped || this.batching) return;
    let index = 0;
    while (!this.stopped && !this.batching && this.active < this.config.maxConcurrentTasks && index < this.queue.length) {
      const taskId = this.queue[index]!;
      const task = this.tasks.get(taskId);
      if (!task || task.record.status !== 'queued') {
        this.queue.splice(index, 1);
        continue;
      }
      if (!this.isTaskEligible(task)) {
        index++;
        continue;
      }
      this.queue.splice(index, 1);
      this.active++;
      this.activeTasks.set(taskId, {
        projectKey: copyIdentity(task.record.workingDirectory),
        kind: this.taskKind(task),
      });
      task.completion = this.execute(task).finally(() => {
        this.releaseTaskExecutionSlot(task);
        this.pump();
        if (task.project) this.scheduleInboxesForCopy(task.project.copyDirectory);
      });
    }
  }

  private clearTaskHandles(task: InternalTask): void {
    if (task.timer) { clearTimeout(task.timer); task.timer = undefined; }
    task.nativeAbort = undefined;
    if (task.executionAbort) { task.executionAbort.abort(task.termination ?? 'cancelled'); task.executionAbort = undefined; }
    if (task.child) { this.terminate(task.child); task.child = undefined; }
  }

  private hasLocalCopyLock(lock: string): boolean {
    return [...this.activeTasks.values()].some(active => active.copyLock === lock);
  }

  private acquireTaskCopy(task: InternalTask, lock: string): () => void {
    const release = this.state.acquire(lock);
    this.activeTasks.get(task.record.taskId)!.copyLock = lock;
    return release;
  }

  private releaseTaskExecutionSlot(task: InternalTask): void {
    task.releaseProject?.();
    task.releaseProject = undefined;
    task.owned = false;
    if (this.activeTasks.delete(task.record.taskId)) {
      this.active--;
    }
  }

  private computeTerminalOutcome(
    task: InternalTask,
    status: 'completed' | 'failed' | 'cancelled' | 'timeout',
    code?: string,
    message?: string,
  ): { status: 'completed' | 'failed' | 'cancelled' | 'timeout'; code?: string; message?: string } {
    if (this.mustFailCopyIntegrity(task, code)) return { status: 'failed', code, message };
    if (task.termination && status !== task.termination) {
      status = task.termination;
      code = status === 'timeout' ? 'TASK_TIMEOUT' : 'TASK_CANCELLED';
      message = status === 'timeout' ? 'Task execution timed out' : 'Task cancelled';
    }
    if (status === 'timeout') code = 'TASK_TIMEOUT';
    if (status === 'cancelled') code = 'TASK_CANCELLED';
    return { status, code, message };
  }

  private async finalizeTask(
    task: InternalTask,
    status: 'completed' | 'failed' | 'cancelled' | 'timeout',
    code?: string,
    message?: string,
  ): Promise<void> {
    if (terminal.has(task.record.status)) {
      this.releaseTaskExecutionSlot(task);
      return;
    }
    this.clearTaskHandles(task);
    const outcome = this.computeTerminalOutcome(task, status, code, message);
    try {
      await this.archiveTaskBeforeTerminal(task, outcome.status, outcome.code);
      if (terminal.has(task.record.status)) {
        return;
      }
      if (outcome.status !== 'completed' && !task.workspacePrepared &&
          outcome.code !== 'GIT_CLEANUP_UNVERIFIED' && outcome.code !== OPENCODE_COPY_DAMAGED) {
        task.project = undefined;
      }
      this.finish(task, outcome.status, outcome.code, outcome.message);
    } finally {
      this.releaseTaskExecutionSlot(task);
    }
  }

  private async execute(task: InternalTask): Promise<void> {
    const record = task.record;
    const request = task.options.nativeTest;
    const local = request && 'backend' in request && isLocalTestBackend(request.backend) ? request : undefined;
    try {
      const provider = local ? this.localRepairProvider(record, local.maxAttempts) : record.execution?.provider;
      this.checkTaskSpace({ workingDirectory: record.workingDirectory, provider,
        project: task.project, archiveTaskIds: [record.taskId],
        skillBytes: task.project?.providedSkills?.length ? MAX_TOTAL_BUNDLES_BYTES : providedSkillBytes(task.options.skills) });
    }
    catch (error) { await this.finalizeFromError(task, error, 'DISK_SPACE_UNVERIFIED'); return; }
    if (local) {
      const { backend } = local;
      record.usageProvenance = 'local-executor';
      try {
        if (backend === 'windows-lpac') await this.executeWindowsNativeTest(task);
        else await this.executeLocalNativeTest(task);
        if (
          !task.archiveAttempted &&
          terminal.has(task.record.status) &&
          task.project?.workspaceStateDirectory &&
          !task.project.archiveSha256 &&
          this.requiresCheckpointArchive(task)
        ) {
          task.releaseProject ??= this.acquireTaskCopy(task, this.projectLock(task.project));
          const metaFile = path.join(path.dirname(task.project.copyDirectory), WORKSPACE_META_FILE_NAME);
          const meta = readWorkspaceMetadata(metaFile);
          if (
            meta &&
            meta.fencedAt === undefined &&
            meta.fencedReason === undefined &&
            meta.currentLineageId !== undefined &&
            meta.currentLineageId === task.project.lineageId &&
            copyIdentity(meta.sourceDirectory) === copyIdentity(task.project.sourceDirectory) &&
            (meta.currentTaskId === task.record.taskId || meta.currentTaskId === task.options.parentTaskId)
          ) {
            if (meta.currentTaskId !== task.record.taskId) {
              writeWorkspaceMetadata(metaFile, {
                version: 1,
                sourceDirectory: meta.sourceDirectory,
                rootKey: meta.rootKey,
                currentTaskId: task.record.taskId,
                currentLineageId: task.project.lineageId,
                ...(meta.lastPreparedDurationMs !== undefined ? { lastPreparedDurationMs: meta.lastPreparedDurationMs } : {}),
                updatedAt: new Date().toISOString(),
                ...(meta.windowsLpac ? { windowsLpac: meta.windowsLpac } : {}),
              });
            }
            task.workspacePrepared = true;
            await this.archiveTaskBeforeTerminal(task, task.record.status as 'completed' | 'failed' | 'cancelled' | 'timeout', task.record.error?.code);
            if (task.project.archiveSha256) {
              this.persist(task.record.taskId);
            }
          }
        }
      } catch (error) {
        if (backend === 'windows-processcontainer' && error instanceof BridgeError && error.code === 'TASK_TIMEOUT') task.termination ??= 'timeout';
        await this.finalizeFromError(task, error, localTestBackendInfo[backend].failure);
      } finally {
        this.clearTaskHandles(task);
        this.releaseTaskExecutionSlot(task);
      }
      return;
    }
    record.status = 'starting';
    record.startedAt = new Date().toISOString();
    this.events.append(record.taskId, 'task.started', {});
    let native: Awaited<ReturnType<typeof prepareNativeTest>> | undefined;
    let policyReceiptOffset = 0;
    let preparationInfo: { preparationMs: number; scopeSha256?: string } | undefined;
    const policyPreparation: {
      project?: ProjectCopy;
      rollbackHelpers?: () => Promise<void>;
      receiptOffset?: number;
    } = {};
    const checkPolicyPreparationTermination = () => {
      if (task.termination === 'timeout') throw new BridgeError('TASK_TIMEOUT', 'Task execution timed out');
      if (task.termination === 'cancelled') throw new BridgeError('TASK_CANCELLED', 'Task cancelled');
    };
    try {
      const executor = this.taskExecutor(record);
      const isAgyReadOnly = record.mode === 'read-only' && executor instanceof AgyExecutionAdapter;
      if (isAgyReadOnly) {
        checkPolicyPreparationTermination();
        const role = record.roleDefinition ?? resolveRole(record.role ?? 'implementer');
        const request = this.delegatedRequest(record, task.options, record.workingDirectory, task.options.prompt);
        const error = await executor.checkLaunchCapabilities(request, role.baseRole);
        checkPolicyPreparationTermination();
        if (error) throw new BridgeError(error.code, error.message);
      }
      if (executor instanceof OpenCodeExecutionAdapter) {
        await validateStateSeparation(record.workingDirectory, this.config.stateDirectory);
        executor.assertWriteSource(record.workingDirectory);
      }
      const canonical = canonicalWorkspacePaths(this.config.stateDirectory, record.workingDirectory);
      const lockTarget = task.project ? this.projectLock(task.project) : copyLockName(canonical.copyDirectory);
      task.releaseProject ??= this.acquireTaskCopy(task, lockTarget);
      if (!task.project || task.project.workspaceStateDirectory) await this.moveLegacyWorkspace(record.workingDirectory, task);
      const policyStageOptions = task.options.agentPolicy
        ? {
            policy: task.options.agentPolicy,
            catalog: this.config.mcpCatalog,
            stateDirectory: this.config.stateDirectory,
            executionId: record.taskId,
            readOnlyRoots: task.options.craft ? [path.join(task.options.craft.root, 'skills')] : [],
          }
        : undefined;
      const verifyCopyPolicy = async (project: ProjectCopy) => {
        await verifyManagedCopy(project);
        if (project.executionPolicy?.policy.sha256 !== task.options.agentPolicy?.sha256) {
          throw new BridgeError('AGENT_POLICY_CHANGED', 'Copy policy does not match the task snapshot');
        }
      };
      const clearPolicyHelpers = async (project: ProjectCopy) => {
        await removeStagedExecutionPolicyHelpers(project.copyDirectory);
        project.executionPolicy = undefined;
        project.executionStateDirectory = undefined;
      };
      const stagePolicy = async (project: ProjectCopy, replace = false) => {
        if (!policyStageOptions) throw new BridgeError('AGENT_POLICY_CHANGED', 'Copy policy does not match the task snapshot');
        if (replace) await clearPolicyHelpers(project);
        await stageProjectExecutionPolicy(project, policyStageOptions, this.config);
      };
      const verifyPreparedReadOnlyPolicy = async (project: ProjectCopy) => {
        await verifyCopyPolicy(project);
        const policy = project.executionPolicy;
        if (policy?.executionId !== record.taskId) throw new BridgeError('AGENT_POLICY_CHANGED', 'Copy policy does not match the task snapshot');
        policyPreparation.receiptOffset = (await readExecutionPolicyReceipt(policy, project.executionStateDirectory ?? this.config.stateDirectory)).nextOffset;
      };
      const prepareReadOnlyPolicy = isAgyReadOnly
        ? async (project: ProjectCopy, replace = false) => {
            if (!replace) await this.assertNoPendingMcpCustody(project.copyDirectory, project.executionStateDirectory);
            checkPolicyPreparationTermination();
            if (replace) {
              const restoreLegacyHelpers = project.workspaceStateDirectory ? undefined : await this.preserveLegacyPolicyHelpers(project);
              checkPolicyPreparationTermination();
              policyPreparation.rollbackHelpers = restoreLegacyHelpers;
              await clearPolicyHelpers(project);
              policyPreparation.rollbackHelpers = async () => {
                await removeStagedExecutionPolicyHelpers(project.copyDirectory);
                await restoreLegacyHelpers?.();
              };
            }
            policyPreparation.project = project;
            checkPolicyPreparationTermination();
            await stagePolicy(project);
            await verifyPreparedReadOnlyPolicy(project);
            checkPolicyPreparationTermination();
          }
        : undefined;

      let restoredTreeSha256: string | undefined;
      let liveOccupantSource: InternalTask | undefined;
      if (task.options.resumeFromTaskId && task.project) {
        const resumeSource = this.tasks.get(task.options.resumeFromTaskId);
        if (record.mode === 'write' && executor instanceof OpenCodeExecutionAdapter) {
          if (!resumeSource || !this.sameLineage(resumeSource, task)) throw new BridgeError('INVALID_SESSION', RESUME_REFUSED);
          this.assertTaskWritable(resumeSource);
        }
        if (task.project.workspaceStateDirectory) {
          const metaFile = path.join(path.dirname(task.project.copyDirectory), WORKSPACE_META_FILE_NAME);
          const meta = readWorkspaceMetadata(metaFile);
          if (resumeSource && this.isPositiveLiveOccupant(resumeSource, meta, record.workingDirectory)) {
            liveOccupantSource = resumeSource;
            const livePrepStartMs = performance.now();
            await this.ensureRootReadyForReuse(record.workingDirectory, {
              excludeTaskId: record.taskId,
              allowUnarchivedOccupantTaskId: resumeSource.record.taskId,
              lockHeld: true,
            });
            // Run live security checks before any policy restaging so .agents tampering is caught before launch.
            await verifyManagedCopy(task.project);
            await ensureAgentGuard(task.project, record.mode ?? 'write');
            await assertNoAgentConfigInCopy(task.project, record.mode ?? 'write');
            if (prepareReadOnlyPolicy) {
              // Restaging replaces the prior occupant's helpers. Only fence it once its archive can take over custody.
              await this.loadArchiveForTask(resumeSource, true);
              await this.assertNoPendingMcpCustody(task.project.copyDirectory, task.project.executionStateDirectory);
              checkPolicyPreparationTermination();
              invalidateWorkspaceOccupant(canonical, record.workingDirectory, 'prepare');
              await prepareReadOnlyPolicy(task.project, true);
            }
            const preparationMs = Math.round((performance.now() - livePrepStartMs) * 1000) / 1000;
            if (meta) {
              writeWorkspaceMetadata(metaFile, {
                version: 1,
                sourceDirectory: meta.sourceDirectory,
                rootKey: meta.rootKey,
                currentTaskId: record.taskId,
                currentLineageId: task.project.lineageId,
                lastPreparedDurationMs: preparationMs,
                updatedAt: new Date().toISOString(),
                ...(meta.windowsLpac ? { windowsLpac: meta.windowsLpac } : {}),
              });
            }
            task.workspacePrepared = true;
            preparationInfo = { preparationMs };
          } else {
            const tamperedOccupant = await this.detectTamperedSameLineageLiveOccupant(resumeSource, meta, record.workingDirectory);
            if (tamperedOccupant) {
              throw tamperedOccupant.error;
            }
            await this.ensureRootReadyForReuse(record.workingDirectory, {
              excludeTaskId: record.taskId,
              lockHeld: true,
            });
            const expectedManifestSha256 = resumeSource?.project?.archiveSha256 ?? task.options.parentArchiveSha256;
            if (!expectedManifestSha256) {
              throw new BridgeError('CHECKPOINT_UNAVAILABLE', `No verified checkpoint digest is pinned for task ${task.options.resumeFromTaskId}`);
            }
            const restored = await restoreTaskCheckpointIntoWorkspace({
              stateDirectory: this.config.stateDirectory,
              sourceTaskId: task.options.resumeFromTaskId,
              expectedManifestSha256,
              targetTaskId: record.taskId,
              targetLineageId: task.project.lineageId ?? resumeSource?.project?.lineageId ?? randomUUID(),
              limits: this.config,
              checkBeforeInvalidate: isAgyReadOnly ? checkPolicyPreparationTermination : undefined,
              prepareBeforePublish: prepareReadOnlyPolicy,
            });
            restoredTreeSha256 = this.archiveManifestAllFilesEligible(restored.archive.manifest)
              ? restored.archive.manifest.treeSha256
              : undefined;
            task.workspacePrepared = true;
            preparationInfo = { preparationMs: restored.preparationMs, scopeSha256: restored.scopeSha256 };
            task.project = this.cloneProject(restored.project, {
              ...(task.project.modelProofFailure ? { modelProofFailure: task.project.modelProofFailure } : {}),
            });
          }
          // Every resumed turn gets its own immutable execution policy receipt keyed by record.taskId.
          if (!prepareReadOnlyPolicy && policyStageOptions && task.project.executionPolicy?.executionId !== record.taskId) {
            await this.assertNoPendingMcpCustody(task.project.copyDirectory, task.project.executionStateDirectory);
            await stagePolicy(task.project, true);
          }
        } else {
          // Legacy temp copy resume path
          await this.assertNoPendingMcpCustody(task.project.copyDirectory, task.project.executionStateDirectory);
          await verifyManagedCopy(task.project);
          if (prepareReadOnlyPolicy) await prepareReadOnlyPolicy(task.project, true);
          task.workspacePrepared = true;
          if (!prepareReadOnlyPolicy && policyStageOptions && task.project.executionPolicy?.executionId !== record.taskId) {
            await stagePolicy(task.project, true);
          }
        }
      } else if (task.options.contextTaskId && !task.project) {
        await this.ensureRootReadyForReuse(record.workingDirectory, {
          excludeTaskId: record.taskId,
          lockHeld: true,
        });
        const contextSource = this.tasks.get(task.options.contextTaskId);
        const expectedManifestSha256 = task.options.handoffArchiveSha256 ?? contextSource?.project?.archiveSha256;
        if (!expectedManifestSha256) {
          throw new BridgeError('CHECKPOINT_UNAVAILABLE', `No verified checkpoint digest is pinned for context task ${task.options.contextTaskId}`);
        }
        const lineageId = randomUUID();
        const restored = await restoreTaskCheckpointIntoWorkspace({
          stateDirectory: this.config.stateDirectory,
          sourceTaskId: task.options.contextTaskId,
          expectedManifestSha256,
          targetTaskId: record.taskId,
          targetLineageId: lineageId,
          limits: this.config,
          checkBeforeInvalidate: isAgyReadOnly ? checkPolicyPreparationTermination : undefined,
          prepareBeforePublish: prepareReadOnlyPolicy,
        });
        task.workspacePrepared = true;
        preparationInfo = { preparationMs: restored.preparationMs, scopeSha256: restored.scopeSha256 };
        const inheritedFailure = contextSource
          ? (contextSource.project?.modelProofFailure ?? this.copyModelProofFailure(contextSource))
          : undefined;
        task.project = this.cloneProject(restored.project, {
          ...(inheritedFailure ? { modelProofFailure: inheritedFailure } : {}),
        });
        this.events.append(record.taskId, 'copy.created', { copyDirectory: task.project.copyDirectory });
        if (!prepareReadOnlyPolicy && policyStageOptions) {
          await stagePolicy(task.project);
        }
      } else if (!task.project) {
        await this.ensureRootReadyForReuse(record.workingDirectory, {
          excludeTaskId: record.taskId,
          lockHeld: true,
        });
        const lineageId = randomUUID();
        let preparingProject: ProjectCopy | undefined;
        try {
          task.project = await createProjectCopy(
            record.workingDirectory,
            task.options.includePaths,
            project => {
              preparingProject = project;
              task.project = project;
              this.preparingCopies.set(project, task);
              this.events.append(record.taskId, 'copy.created', { copyDirectory: project.copyDirectory });
            },
            this.config,
            task.options.skills,
            policyStageOptions,
            {
              stateDirectory: this.config.stateDirectory,
              lineageId,
              taskId: record.taskId,
              ...(isAgyReadOnly ? {
                checkBeforeInvalidate: checkPolicyPreparationTermination,
                prepareBeforePublish: verifyPreparedReadOnlyPolicy,
                checkBeforePublish: checkPolicyPreparationTermination,
              } : {}),
              onPrepared: info => { preparationInfo = info; },
            },
          );
          task.workspacePrepared = true;
        } catch (error) {
          if (!(error instanceof BridgeError && error.code === 'GIT_CLEANUP_UNVERIFIED')) {
            task.project = undefined;
          }
          throw error;
        } finally {
          if (preparingProject) this.preparingCopies.delete(preparingProject);
        }
      }

      policyPreparation.rollbackHelpers = undefined;
      policyPreparation.project = undefined;
      if (policyPreparation.receiptOffset === undefined) {
        if (policyStageOptions && !task.project.executionPolicy) {
          await this.assertNoPendingMcpCustody(task.project.copyDirectory, task.project.executionStateDirectory);
          await stagePolicy(task.project);
        }
        await verifyCopyPolicy(task.project);
      }
      record.providedSkills = task.project.providedSkills;
      task.options.providedSkills = task.project.providedSkills;
      delete task.options.skills;
      record.copyDirectory = task.project.copyDirectory;
      if (!task.options.nativeTest) record.includedFiles = task.project.includedFiles;
      const blockedFiles = (task.project?.blockedFiles ?? []).map(b => ({ path: b.path, reason: b.reason }));
      this.events.append(record.taskId, 'copy.ready', {
        copyDirectory: record.copyDirectory,
        blockedFiles,
        ...(preparationInfo
          ? {
              preparationMs: preparationInfo.preparationMs,
              ...(preparationInfo.scopeSha256 ? { scopeSha256: preparationInfo.scopeSha256 } : {}),
            }
          : {}),
      });
      const newHandoff = !task.options.sessionId && !task.options.resumeFromTaskId;
      if (record.handoff && (newHandoff || record.mode === 'read-only')) {
        if (await fingerprintProjectCopy(task.project, this.config) !== record.handoff.treeSha256 ||
          (await previewProjectCopy(task.project, this.config)).sha256 !== record.handoff.patchSha256) throw new BridgeError('CONTEXT_CHANGED', 'Queued context copy changed before execution');
        if (newHandoff) this.events.append(record.taskId, 'context.copied', { sourceTaskId: record.handoff.sourceTaskId, treeSha256: record.handoff.treeSha256 });
      }
      if (task.termination) { await this.finalizeTask(task, task.termination); return; }
      if (task.options.nativeTest) {
        const preview = await previewProjectCopy(task.project, this.config);
        if (preview.sha256 !== task.options.nativeTest.expectedSha256) throw new BridgeError('REVIEW_CHANGED', 'Copy changed while tests were queued');
        native = await prepareNativeTest(task.project, task.options.nativeTest, { timeoutSeconds: task.options.timeoutSeconds!,
          maxCopyFiles: this.config.maxCopyFiles, maxCopyBytes: this.config.maxCopyBytes });
        task.nativeTest = { nonce: native.nonce, commandLine: native.commandLine, attempts: [], steps: new Set() };
      }
      if (task.project.executionPolicy) {
        policyReceiptOffset = policyPreparation.receiptOffset ??
          (await readExecutionPolicyReceipt(task.project.executionPolicy, task.project.executionStateDirectory ?? this.config.stateDirectory)).nextOffset;
        task.editReceipts = { offset: policyReceiptOffset, pending: new Map(), ambiguous: new Set() };
      } else task.editReceipts = undefined;
      const isAgyExecutor = this.taskExecutor(record) instanceof AgyExecutionAdapter;
      const isAgyWrite = isAgyExecutor && record.mode !== 'read-only';
      const canAttemptAbsentConversationFallback = Boolean(
        isAgyExecutor && !native && task.options.resumeFromTaskId && task.options.sessionId,
      );
      const preAttemptTreeSha256 = canAttemptAbsentConversationFallback
        ? await this.resolvePreAttemptTreeSha256(task.project, restoredTreeSha256, liveOccupantSource)
        : undefined;
      let { result: execResult, styles, boms } = await this.runDelegatedStep(
        task,
        native ? { ...task.options, prompt: native.prompt } : task.options,
        { prepareLf: isAgyWrite, convertLf: isAgyWrite && !native },
      );
      if (
        !task.termination &&
        canAttemptAbsentConversationFallback &&
        execResult.status === 'failed' &&
        execResult.error.code === 'AGY_CONVERSATION_NOT_FOUND'
      ) {
        const fallback = await this.tryFallbackAbsentConversation(
          task,
          execResult as Partial<AgyExecutionResult>,
          preAttemptTreeSha256!,
          policyReceiptOffset,
          isAgyWrite,
        );
        if (fallback) {
          execResult = fallback.result;
          styles = fallback.styles;
          boms = fallback.boms;
          policyReceiptOffset = fallback.policyReceiptOffset;
        }
      }
      if (task.termination) {
        await native?.cleanup(); native = undefined;
        if (!isAgyExecutor && (execResult.status === 'cancelled' || execResult.status === 'timeout') && execResult.status === task.termination) {
          await this.finalizeTask(task, task.termination, execResult.error.code, execResult.error.message);
        } else {
          await this.finalizeTask(task, task.termination);
        }
        return;
      }
      if (native) {
        await native.cleanup(); native = undefined;
        const preview = await previewProjectCopy(task.project, this.config);
        const tree = await fingerprintProjectCopy(task.project, this.config);
        const attempts = task.nativeTest!.attempts;
        for (const [index, attempt] of attempts.entries()) {
          const receipt = attempt.receipt;
          record.tests = [...(record.tests || []).slice(-19), {
            command: JSON.stringify({ executable: task.options.nativeTest!.executable, args: task.options.nativeTest!.args }),
            exitCode: receipt.exitCode ?? 255, output: attempt.output, sha256: receipt.afterSha256 === tree ? preview.sha256 : task.options.nativeTest!.expectedSha256,
            recordedAt: new Date().toISOString(), source: 'agy-tool', treeSha256: receipt.afterSha256, beforeTreeSha256: receipt.beforeSha256,
            executionError: receipt.error && redactDiagnostic(receipt.error), truncated: receipt.truncated, attempt: index + 1, testTaskId: record.taskId, sandbox: 'agy-native-requested',
          }];
        }
        this.events.append(record.taskId, 'test.results', { attempts: attempts.length, sha256: preview.sha256 });
        if (!task.termination) {
          if (task.nativeTest!.failure) throw task.nativeTest!.failure;
          const last = attempts.at(-1)?.receipt;
          if (!last || last.exitCode === null || last.error) {
            if (last && (last.exitCode === null || last.error)) {
              throw new BridgeError('TEST_EXECUTION_UNVERIFIED', 'No valid execution receipt from the exact run_command call; check native sandbox permissions');
            }
            if (execResult.status !== 'completed') {
              const nonCompleteError = this.resultFailure(task, execResult);
              await this.finalizeTask(task, this.terminalStateFromResult(task, execResult), nonCompleteError.code, nonCompleteError.message);
              return;
            }
            throw new BridgeError('TEST_EXECUTION_UNVERIFIED', 'No valid execution receipt from the exact run_command call; check native sandbox permissions');
          }
          if (last.beforeSha256 !== last.afterSha256 || last.afterSha256 !== tree) throw new BridgeError('TEST_CHANGED_PATCH', 'Project files changed during or after the test; run tests again');
          if (last.exitCode !== 0) { await this.finalizeTask(task, 'failed', 'TEST_FAILED', 'Observed test command failed'); return; }
        }
      }
      if (task.termination) {
        if (!isAgyExecutor && (execResult.status === 'cancelled' || execResult.status === 'timeout') && execResult.status === task.termination) {
          await this.finalizeTask(task, task.termination, execResult.error.code, execResult.error.message);
        } else {
          await this.finalizeTask(task, task.termination);
        }
        return;
      }
      if (execResult.status !== 'completed') {
        const nonCompleteError = this.resultFailure(task, execResult);
        await this.finalizeTask(task, this.terminalStateFromResult(task, execResult), nonCompleteError.code, nonCompleteError.message);
        return;
      }
      const deniedReads = await this.verifyPolicyAndReadDenials(task, execResult, policyReceiptOffset, 'No new guarded finish was observed for this conversation');
      if (record.mode !== 'read-only' && styles && boms) await this.normalizeEditedFiles(task, styles, boms);
      const structuredOutput = (record.result as { structured_output?: unknown } | undefined)?.structured_output ?? execResult.structuredOutput;
      const baseRole = (record.roleDefinition ?? resolveRole(record.role ?? 'implementer')).baseRole;
      const openCodeReview = baseRole === 'reviewer' && this.taskExecutor(record) instanceof OpenCodeExecutionAdapter;
      record.report = await validateRoleReport(baseRole, openCodeReview ? execResult.response : structuredOutput,
        task.project.copyDirectory, openCodeReview ? 'opencode-reported' : 'agy-reported');
      if (!task.options.nativeTest && record.outputSchema !== undefined) {
        record.structuredResult = validateStructuredResult(record.outputSchema, structuredOutput);
      }
      if (!task.options.nativeTest && record.artifactPaths !== undefined) {
        record.artifacts = await collectArtifacts(task.project, record.artifactPaths, this.config);
      }
      if (deniedReads) {
        record.deniedReads = deniedReads;
        this.events.append(record.taskId, 'task.denied-reads', deniedReads);
      }
      this.recordToolErrors(task, execResult.toolErrors);
      await this.finalizeTask(task, 'completed');
    } catch (error) {
      if (!task.workspacePrepared && (policyPreparation.project || policyPreparation.rollbackHelpers)) {
        const policy = policyPreparation.project?.executionPolicy;
        const executionStateDirectory = policyPreparation.project?.executionStateDirectory ?? this.config.stateDirectory;
        const gitCleanupUnverified = error instanceof BridgeError && error.code === 'GIT_CLEANUP_UNVERIFIED';
        const cleanup = await Promise.allSettled([
          gitCleanupUnverified ? undefined : policyPreparation.rollbackHelpers?.(),
          Promise.resolve().then(() => {
            if (policy?.executionId === record.taskId) return discardExecutionPolicy(policy, executionStateDirectory);
          }),
        ]);
        task.project = undefined;
        const failures = cleanup.flatMap(result => result.status === 'rejected' ? [formatExecutorFailure(result.reason)] : []);
        if (failures.length) {
          error = new BridgeError('EXECUTION_POLICY_CLEANUP_FAILED',
            `${formatExecutorFailure(error)}; failed to clean up unpublished execution policy: ${failures.join('; ')}`);
        }
      }
      this.clearTaskHandles(task);
      await native?.cleanup().catch(() => {});
      native = undefined;
      await this.finalizeFromError(task, error, 'AGY_PROCESS_FAILED');
    } finally {
      this.clearTaskHandles(task);
      await native?.cleanup().catch(() => {});
      this.releaseTaskExecutionSlot(task);
    }
  }

  private async preserveLegacyPolicyHelpers(project: ProjectCopy): Promise<() => Promise<void>> {
    // A legacy copy has no checkpoint fallback; retain its verified helpers without touching its receipt.
    const previous = { ...project };
    const helpers: Array<{ file: string; bytes: Buffer; mode: number }> = [];
    for (const relative of EXECUTION_POLICY_PATHS) {
      const file = path.join(project.copyDirectory, relative);
      assertNoLinkAncestrySync(file);
      const stat = await lstat(file).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      });
      if (!stat) continue;
      if (!stat.isFile() || stat.nlink !== 1) {
        throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', 'Legacy execution policy helper is not a regular file');
      }
      helpers.push({ file, bytes: await readFile(file), mode: stat.mode & 0o777 });
    }
    return async () => {
      for (const { file, bytes, mode } of helpers) {
        assertNoLinkAncestrySync(file);
        await writeFile(file, bytes, { flag: 'wx', mode }).catch(error => {
          // If removal stopped midway, leave any surviving prior helper in place and verify it below.
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        });
      }
      await verifyManagedCopy(previous);
    };
  }

  private sameProvidedSkills(
    a: readonly StagedSkill[] | undefined,
    b: readonly StagedSkill[] | undefined,
  ): boolean {
    const left = a ?? [];
    const right = b ?? [];
    if (left.length !== right.length) return false;
    for (let i = 0; i < left.length; i++) {
      const ls = left[i]!;
      const rs = right[i]!;
      if (ls.name !== rs.name || ls.sha256 !== rs.sha256 || ls.files.length !== rs.files.length) return false;
      for (let j = 0; j < ls.files.length; j++) {
        if (ls.files[j]!.path !== rs.files[j]!.path || ls.files[j]!.sha256 !== rs.files[j]!.sha256) return false;
      }
    }
    return true;
  }

  private archiveManifestAllFilesEligible(manifest: TaskArchiveManifest): boolean {
    const entries = new Map<string, string>();
    for (const entry of manifest.files) {
      if (entries.has(entry.path)) return false;
      entries.set(entry.path, entry.sha256);
    }
    for (const skill of manifest.providedSkills ?? []) {
      for (const file of skill.files) {
        if (entries.has(file.path)) return false;
        entries.set(file.path, file.sha256);
      }
    }
    const digest = createHash('sha256');
    for (const relative of [...entries.keys()].sort()) {
      digest.update(relative + '\0' + entries.get(relative)! + '\0');
    }
    return digest.digest('hex') === manifest.treeSha256;
  }

  private async verifyLiveCopyMatchesArchive(project: ProjectCopy, manifest: TaskArchiveManifest): Promise<boolean> {
    if (
      manifest.sourceDirectory !== project.sourceDirectory ||
      !this.archiveCopyMatches(manifest.copyDirectory, project) ||
      !this.sameProvidedSkills(project.providedSkills, manifest.providedSkills) ||
      !this.archiveManifestAllFilesEligible(manifest)
    ) {
      return false;
    }
    const auxPaths = new Set<string>(
      (project.providedSkills ?? []).flatMap(skill => skill.files.map(file => validRelative(file.path))),
    );
    for (const file of project.executionPolicy ? EXECUTION_POLICY_PATHS : AGENT_GUARD_PATHS) {
      auxPaths.add(file);
    }
    const expectedFiles = new Map(manifest.files.map(entry => [entry.path, entry] as const));
    if (expectedFiles.size !== manifest.files.length) return false;
    const expectedDirs = ancestorDirectories([...expectedFiles.keys(), ...auxPaths]);
    const seen = new Set<string>();
    const walk = async (dir: string, prefix: string): Promise<boolean> => {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) return false;
        if (entry.isDirectory()) {
          if (!expectedDirs.has(rel)) return false;
          if (!await walk(full, rel)) return false;
          continue;
        }
        if (!entry.isFile()) return false;
        if (auxPaths.has(rel)) continue;
        const expected = expectedFiles.get(rel);
        if (!expected) return false;
        seen.add(rel);
        const st = await lstat(full);
        if (st.isSymbolicLink() || !st.isFile() || st.size !== expected.bytes) return false;
        const actualSha = await new Promise<string>((resolve, reject) => {
          const hash = createHash('sha256');
          const stream = createReadStream(full);
          stream.on('data', chunk => hash.update(chunk));
          stream.on('end', () => resolve(hash.digest('hex')));
          stream.on('error', reject);
        });
        const post = await lstat(full);
        if (
          actualSha !== expected.sha256 ||
          post.isSymbolicLink() ||
          !post.isFile() ||
          post.ino !== st.ino ||
          post.dev !== st.dev ||
          post.size !== st.size ||
          post.mtimeMs !== st.mtimeMs
        ) {
          return false;
        }
      }
      return true;
    };
    if (!await walk(project.copyDirectory, '')) return false;
    return seen.size === expectedFiles.size;
  }

  private async resolvePreAttemptTreeSha256(
    project: ProjectCopy,
    restoredTreeSha256: string | undefined,
    liveOccupantSource: InternalTask | undefined,
  ): Promise<string> {
    if (restoredTreeSha256 !== undefined) return restoredTreeSha256;
    if (liveOccupantSource?.project?.archiveSha256) {
      try {
        const archive = await this.loadArchiveForTask(liveOccupantSource);
        if (await this.verifyLiveCopyMatchesArchive(project, archive.manifest)) {
          return archive.manifest.treeSha256;
        }
      } catch {
        // Fall back to canonical Git fingerprinting when archive verification or Node walk does not match cleanly.
      }
    }
    return await fingerprintProjectCopy(project, this.config);
  }

  private async tryFallbackAbsentConversation(
    task: InternalTask,
    failedResult: Partial<AgyExecutionResult>,
    preAttemptTreeSha256: string,
    policyReceiptOffset: number,
    isAgyWrite: boolean,
  ): Promise<{
    result: ExecutionResult;
    styles?: Map<string, LineEndingStyle>;
    boms?: Set<string>;
    policyReceiptOffset: number;
  } | undefined> {
    const record = task.record;
    const project = task.project;
    if (!project || !task.options.resumeFromTaskId || !task.options.sessionId) return undefined;
    const processCleanup = failedResult.processCleanup ?? record.processCleanup;
    // Always require positive proof of clean process exit; missing PID or missing cleanup record forbids fallback.
    if (processCleanup?.verified !== true) return undefined;
    try {
      await this.assertCopyCleanupConfirmed(project, { excludeTaskId: record.taskId, lockHeld: true });
      if (await readLineEndingConversionsMarker(project)) return undefined;
      await verifyManagedCopy(project);
      await ensureAgentGuard(project, record.mode ?? 'write');
      await assertNoAgentConfigInCopy(project, record.mode ?? 'write');
      const postAttemptTreeSha256 = await fingerprintProjectCopy(project, this.config);
      if (postAttemptTreeSha256 !== preAttemptTreeSha256) return undefined;
    } catch {
      return undefined;
    }
    let nextPolicyOffset = policyReceiptOffset;
    if (project.executionPolicy) {
      try {
        const receipt = await readExecutionPolicyReceipt(
          project.executionPolicy,
          project.executionStateDirectory ?? this.config.stateDirectory,
          policyReceiptOffset,
        );
        if (receipt.decisionCount > 0 || receipt.deniedCount > 0) return undefined;
        nextPolicyOffset = receipt.nextOffset;
      } catch {
        return undefined;
      }
      task.editReceipts = { offset: nextPolicyOffset, pending: new Map(), ambiguous: new Set() };
    }
    const previousSessionId = task.options.sessionId;
    const resumeSource = this.tasks.get(task.options.resumeFromTaskId);
    const doneFiles = (await previewProjectCopy(project, this.config)).files.map(file => file.path);
    const priorCause = task.options.resumeContext?.knownCause ?? (resumeSource ? this.knownResumeCause(resumeSource.record) : undefined);
    const knownCause = priorCause
      ? `the prior conversation was no longer available after ${priorCause}`
      : 'the prior conversation was no longer available';
    const freshResumeContext: ResumeContext = {
      hasConversation: false,
      previousTaskId: task.options.resumeFromTaskId,
      previousStatus: resumeSource?.record.status ?? 'failed',
      knownCause,
      doneFiles,
      remainingSummary: this.summarizeRemainingWork(resumeSource, record.acceptanceCriteria, record.mode ?? 'write'),
    };
    record.sessionId = undefined;
    record.usageIsResume = false;
    record.usageBaseline = undefined;
    record.result = undefined;
    record.usage = undefined;
    record.exitCode = undefined;
    this.events.append(record.taskId, 'session.fallback', {
      previousSessionId,
      reason: 'AGY_CONVERSATION_NOT_FOUND',
    });
    const step = await this.runDelegatedStep(
      task,
      { ...task.options, sessionId: undefined, resumeContext: freshResumeContext },
      { prepareLf: isAgyWrite, convertLf: isAgyWrite },
    );
    return { ...step, policyReceiptOffset: nextPolicyOffset };
  }

  private localTestRequest(task: InternalTask): LocalNativeTestRequest {
    const request = task.options.nativeTest;
    if (!request || !('backend' in request) || !isLocalTestBackend(request.backend)) {
      throw new BridgeError('WINDOWS_EXECUTION_UNVERIFIED', 'Missing frozen local test request');
    }
    return request;
  }

  private async beginLocalNativeTest(task: InternalTask, request: LocalNativeTestRequest): Promise<void> {
    if (request.backend === 'windows-lpac') {
      await recoverWindowsExecutions(this.config.stateDirectory, { requireIdle: Boolean(task.options.parentCheckpointTaskId), ifPending: true });
    } else if (request.backend === 'windows-processcontainer' && task.project) {
      await this.recoverLpacBeforeProcessContainer(task.project);
    }
    const { label } = localTestBackendInfo[request.backend];
    const release = this.state.acquire('sandbox-policy');
    try {
      const current = this.state.loadSandboxPolicy();
      if (current.sha256 !== request.policySha256) {
        throw new BridgeError('SANDBOX_POLICY_CHANGED', `Sandbox policy changed while this ${label} test was queued`);
      }
      const selected = await resolveSandboxSelection(current.policy, request.sandbox, task.record.workingDirectory,
        this.config.stateDirectory, this.forbiddenDirectories(), this.config, this.config.windowsNodeCacheDirectory);
      if (JSON.stringify(selected) !== JSON.stringify(request.sandbox)) {
        throw new BridgeError('SANDBOX_POLICY_CHANGED', `Sandbox selection changed while this ${label} test was queued`);
      }
      if (task.termination) return;
      task.record.status = 'starting';
      task.record.startedAt = new Date().toISOString();
      this.events.append(task.record.taskId, 'task.started', { backend: request.backend, policySha256: request.policySha256 });
    } finally { release(); }
  }

  private remainingSeconds(deadline: number): number {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return 0;
    return Math.max(1, Math.ceil(remaining / 1000));
  }

  private async recoverLpacBeforeProcessContainer(project: ProjectCopy): Promise<void> {
    if (process.platform !== 'win32') return;
    for (const state of this.copyExecutionStates(project.copyDirectory, project.executionStateDirectory)) {
      await recoverWindowsExecutions(state, { requireIdle: true, ifPending: true });
    }
    await this.assertNoPendingMcpCustody(project.copyDirectory, project.executionStateDirectory);
  }

  private localTestProtectedPaths(sourceDirectory: string): string[] {
    return [sourceDirectory, this.config.stateDirectory,
      ...(this.config.windowsNodeCacheDirectory ? [this.config.windowsNodeCacheDirectory] : []), ...this.forbiddenDirectories()];
  }

  private processContainerSettings(project: ProjectCopy, sandbox: LocalNativeTestRequest['sandbox'], hasAgentPolicy: boolean) {
    return {
      copyDirectory: project.copyDirectory, stateDirectory: this.config.stateDirectory,
      protectedPaths: [...this.localTestProtectedPaths(project.sourceDirectory), project.gitDirectory,
        ...(project.executionStateDirectory ? [project.executionStateDirectory] : [])],
      maxFiles: this.config.maxCopyFiles, sandbox,
      managedMcpConfig: hasAgentPolicy || project.executionPolicy !== undefined,
    };
  }

  private async executeLocalCommand(task: InternalTask, request: LocalNativeTestRequest, timeoutSeconds: number, deadline: number):
    Promise<WindowsExecution | LinuxExecution | Awaited<ReturnType<typeof processContainerExecutor.execute>>> {
    if (!task.project) throw new BridgeError('TASK_NOT_READY', 'Local tests require an isolated project copy');
    const protectedPaths = this.localTestProtectedPaths(task.record.workingDirectory);
    const onProcess = (child: ChildProcessWithoutNullStreams) => {
      task.child = child;
      task.record.pid = child.pid;
      this.events.append(task.record.taskId, 'process.started', { pid: child.pid, executor: request.backend });
    };
    if (request.backend === 'windows-lpac') {
      if (this.config.windowsNodeRuntime === 'portable') {
        assertWindowsNodeCacheDirectoryUsable(this.config);
      }
      const controller = new AbortController();
      task.nativeAbort = controller;
      try {
        return await executeWindowsTest({ executable: request.executable, args: request.args }, task.project.copyDirectory, {
          timeoutSeconds, maxRuntimeBytes: this.config.maxCopyBytes, maxFiles: this.config.maxCopyFiles,
          mode: task.record.mode, stateDirectory: this.config.stateDirectory,
          protectedPaths,
          windowsNodeRuntime: this.config.windowsNodeRuntime, portableNodeCacheDirectory: this.config.windowsNodeCacheDirectory,
          portableNodeCacheDirectoryInvalid: this.config.windowsNodeCacheDirectoryInvalid,
          sandbox: request.sandbox, signal: controller.signal,
          ...(task.project.executionPolicy ? {
            managedMcpConfig: {
              executionId: task.project.executionPolicy.executionId,
              executionStateDirectory: task.project.executionStateDirectory ?? this.config.stateDirectory,
              file: task.project.executionPolicy.files.find(entry => entry.path === '.agents/mcp_config.json'),
            },
          } : {}),
          onProcess,
        });
      } finally {
        if (task.nativeAbort === controller) task.nativeAbort = undefined;
        task.child = undefined;
      }
    }
    const controller = new AbortController();
    task.nativeAbort = controller;
    if (task.termination) controller.abort();
    try {
      if (request.backend === 'windows-processcontainer') {
        const project = task.project;
        await this.recoverLpacBeforeProcessContainer(project);
        const settings = this.processContainerSettings(project, request.sandbox, task.options.agentPolicy !== undefined);
        const launch: ProcessCleanupMarkerEntry = {
          launchId: randomUUID(), taskId: task.record.taskId, provider: request.backend,
          spawnedAt: new Date().toISOString(), containment: 'tracked',
        };
        return await processContainerExecutor.execute(request, {
          ...settings, deadline, signal: controller.signal,
          onLaunch: storage => {
            launch.processContainerStorage = storage;
            launch.spawnedAt = new Date().toISOString();
            upsertProcessCleanupMarkerEntrySync(project, launch);
            task.options.processContainerSpawnedAt = launch.spawnedAt;
            task.record.processCleanup = { verified: false, spawnedAt: launch.spawnedAt, checkedAt: launch.spawnedAt, remaining: 0, containment: 'tracked' };
            this.persist(task.record.taskId);
          },
          onProcess: async (child, controllerClosed) => {
            launch.pid = child.pid;
            upsertProcessCleanupMarkerEntrySync(project, launch);
            onProcess(child);
            const identities = await processContainerExecutor.listIdentities(controllerClosed).catch(() => []);
            const identity = !controllerClosed.aborted && child.exitCode === null && child.signalCode === null &&
              identities.find(entry => entry.pid === launch.pid && entry.parentPid === process.pid &&
                Number(entry.start) >= Date.parse(launch.spawnedAt) - processContainerStartSkewMs);
            if (identity) {
              launch.start = identity.start;
              task.record.processCleanup!.start = identity.start;
              upsertProcessCleanupMarkerEntrySync(project, launch);
              this.persist(task.record.taskId);
            }
          },
          confirmExit: () => confirmProcessContainerExit({
            pid: launch.pid, start: launch.start, spawnedAt: Date.parse(launch.spawnedAt), processGroup: false,
          }, AbortSignal.timeout(10_000)),
          onExitConfirmed: () => {
            launch.processContainerStorage!.exitConfirmed = true;
            upsertProcessCleanupMarkerEntrySync(project, launch);
          },
          onCleanup: () => {
            this.recordVerifiedCleanup(task.record.taskId);
            removeProcessCleanupMarkerEntrySync(project, launch.launchId);
          },
        });
      }
      if (request.backend === 'linux-bwrap') {
        if (!task.bwrapExcludedDirectories || !task.bwrapMountHistory) {
          throw new BridgeError(LINUX_BWRAP_EXCLUSIONS_UNVERIFIED, BWRAP_EXCLUSIONS_REASON);
        }
        this.refresh(false);
        // Keep previously verified paths across all attempts, including retries
        // after a workspace restore or a change to the retained snapshots.
        task.bwrapExcludedDirectories = this.verifyLinuxBwrapExclusions(task.project, task.bwrapExcludedDirectories, task.bwrapMountHistory);
        return await executeLinuxTest({ executable: request.executable, args: request.args }, task.project.copyDirectory, {
          timeoutSeconds, maxFiles: this.config.maxCopyFiles,
          mode: task.record.mode, stateDirectory: this.config.stateDirectory, gitDirectory: task.project.gitDirectory,
          protectedPaths,
          sandbox: request.sandbox, signal: controller.signal,
          detection: this.linuxBwrapOverride,
          bwrapExcludedDirectories: task.bwrapExcludedDirectories, mountHistory: task.bwrapMountHistory,
          collectBwrapExclusions: () => {
            if (!task.project || !task.bwrapExcludedDirectories) return undefined;
            const latest = this.linuxBwrapExclusions(task.project, task.bwrapExcludedDirectories);
            if (latest) task.bwrapExcludedDirectories = latest;
            return latest;
          },
          onProcess,
        });
      }
      throw new BridgeError('TEST_EXECUTION_UNVERIFIED', 'Unknown local test backend');
    } finally {
      if (task.nativeAbort === controller) task.nativeAbort = undefined;
      task.child = undefined;
    }
  }

  private async repairLocalTest(task: InternalTask, request: LocalNativeTestRequest, observedExitCode: number, timeoutSeconds: number): Promise<void> {
    if (task.termination) return;
    if (!task.project) throw new BridgeError('TASK_NOT_READY', 'Local test copy is unavailable');
    if (task.record.execution?.provider === 'opencode' && task.record.effort !== undefined) {
      delete task.pendingOpenCodeEffort;
      delete task.record.execution.observed.effort;
    }
    const { nativeTest: _nativeTest, outputSchema: _outputSchema, artifactPaths: _artifactPaths, ...baseOptions } = task.options;
    const options: RunOptions = { ...baseOptions, timeoutSeconds,
      prompt: 'The bridge observed this exact test command exit with code ' + observedExitCode + ': ' +
        JSON.stringify({ executable: request.executable, args: request.args }) +
        '. Make only relevant fixes in the isolated copy. Do not run tests, change the command, weaken assertions, alter sandbox permissions, or change bridge configuration. Stop after the repair so the bridge can rerun the same command.' };
    if (task.record.agentPolicy) options.agentPolicy = this.checkAgentPolicySnapshot(task.record.agentPolicy);
    if (task.options.agentPolicy && task.project.executionPolicy?.executionId !== task.record.taskId) {
      await this.assertNoPendingMcpCustody(task.project.copyDirectory, task.project.executionStateDirectory);
      await verifyManagedCopy(task.project);
      const stageRequest = {
        policy: task.options.agentPolicy,
        catalog: this.config.mcpCatalog,
        stateDirectory: this.config.stateDirectory,
        executionId: task.record.taskId,
        readOnlyRoots: task.options.craft ? [path.join(task.options.craft.root, 'skills')] : [],
      };
      if (process.platform === 'win32' && task.project.executionPolicy) {
        await handoffProjectExecutionPolicyWithProvenMcpConfig(task.project, stageRequest, this.config);
      } else {
        await removeStagedExecutionPolicyHelpers(task.project.copyDirectory);
        task.project.executionPolicy = undefined;
        task.project.executionStateDirectory = undefined;
        await stageProjectExecutionPolicy(task.project, stageRequest, this.config);
      }
    }
    await verifyManagedCopy(task.project);
    const receiptOffset = task.project.executionPolicy ? (await readExecutionPolicyReceipt(task.project.executionPolicy, task.project.executionStateDirectory ?? this.config.stateDirectory)).nextOffset : 0;
    task.editReceipts = task.project.executionPolicy ? { offset: receiptOffset, pending: new Map(), ambiguous: new Set() } : undefined;
    task.record.result = undefined;
    task.record.usage = undefined;
    const isAgy = this.taskExecutor(task.record) instanceof AgyExecutionAdapter;
    const { result: execResult, styles, boms } = await this.runDelegatedStep(task, options, {
      prepareLf: isAgy,
      convertLf: isAgy,
      repair: true,
    });
    if (task.termination) return;
    if (execResult.status !== 'completed') {
      const failure = this.resultFailure(task, execResult);
      throw new BridgeError(failure.code, failure.message);
    }
    const deniedReads = await this.verifyPolicyAndReadDenials(task, execResult, receiptOffset, 'Repair did not produce a new guarded finish');
    if (deniedReads) {
      const previous = task.record.deniedReads;
      task.record.deniedReads = {
        total: (previous?.total ?? 0) + deniedReads.total,
        items: [...(previous?.items ?? []), ...deniedReads.items].slice(0, MAX_DENIED_READS),
      };
      this.events.append(task.record.taskId, 'task.denied-reads', deniedReads);
    }
    this.recordToolErrors(task, execResult.toolErrors);
    if (styles && boms) await this.normalizeEditedFiles(task, styles, boms);
  }

  private async executeWindowsNativeTest(task: InternalTask): Promise<void> {
    return this.executeLocalNativeTest(task);
  }

  private async confirmCopyCleanupForLoop(task: InternalTask): Promise<boolean> {
    try {
      await this.assertCopyCleanupConfirmed(task.project!, { excludeTaskId: task.record.taskId, lockHeld: true });
      await this.verifyOpenCodeWriteCopy(task);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = error instanceof BridgeError && error.code === OPENCODE_COPY_DAMAGED
        ? error.code : 'PROCESS_CLEANUP_UNVERIFIED';
      await this.finalizeTask(task, 'failed', code, message);
      return false;
    }
  }

  private async prepareWindowsPrePrepRetryWorkspace(
    task: InternalTask,
    request: LocalNativeTestRequest,
  ): Promise<{ preparationMs: number; scopeSha256?: string }> {
    const causalParent = task.options.parentTaskId ? this.tasks.get(task.options.parentTaskId) : undefined;
    if (
      !this.isPrePrepWindowsLocalFailure(causalParent) ||
      causalParent.options.parentArchiveSha256 !== task.options.parentArchiveSha256
    ) {
      throw new BridgeError('CHECKPOINT_UNAVAILABLE', 'Pre-preparation parent state changed before native test execution');
    }
    const resolved = this.resolveWindowsPrePrepRetryChain(causalParent);
    const checkpointParent = resolved?.checkpointTask;
    if (
      !checkpointParent?.project ||
      checkpointParent.record.taskId !== task.options.parentCheckpointTaskId ||
      checkpointParent.project.archiveSha256 !== task.options.parentArchiveSha256
    ) {
      throw new BridgeError('CHECKPOINT_UNAVAILABLE', 'Parent task workspace checkpoint is no longer retained for native test execution');
    }
    await this.verifyPrePrepParentArchive(causalParent, checkpointParent, request.expectedSha256, task.record.taskId);
    await recoverWindowsExecutions(this.config.stateDirectory, { requireIdle: true });
    await this.ensureRootReadyForReuse(task.record.workingDirectory, {
      excludeTaskId: task.record.taskId,
      lockHeld: true,
    });
    const restored = await restoreTaskCheckpointIntoWorkspace({
      stateDirectory: this.config.stateDirectory,
      sourceTaskId: checkpointParent.record.taskId,
      expectedManifestSha256: task.options.parentArchiveSha256!,
      targetTaskId: task.record.taskId,
      targetLineageId: checkpointParent.project.lineageId!,
      limits: this.config,
    });
    task.workspacePrepared = true;
    task.project = this.cloneProject(restored.project, {
      ...(task.project?.modelProofFailure ? { modelProofFailure: task.project.modelProofFailure } : {}),
    });
    return { preparationMs: restored.preparationMs, scopeSha256: restored.scopeSha256 };
  }

  private async executeLocalNativeTest(task: InternalTask): Promise<void> {
    const request = this.localTestRequest(task);
    const { label, source } = localTestBackendInfo[request.backend];
    await this.beginLocalNativeTest(task, request);
    if (task.termination) { await this.finalizeTask(task, task.termination); return; }
    if (!task.project) throw new BridgeError('TASK_NOT_READY', `${label} tests require an isolated project copy`);
    task.releaseProject ??= this.acquireTaskCopy(task, this.projectLock(task.project));
    if (task.project.workspaceStateDirectory) {
      await this.moveLegacyWorkspace(task.record.workingDirectory, task, request.backend !== 'linux-bwrap');
      const parentTask = task.options.parentTaskId ? this.tasks.get(task.options.parentTaskId) : undefined;
      const metaFile = path.join(path.dirname(task.project.copyDirectory), WORKSPACE_META_FILE_NAME);
      const meta = readWorkspaceMetadata(metaFile);
      let nativePreparationInfo: { preparationMs: number; scopeSha256?: string } | undefined;
      if (request.backend === 'windows-lpac' && task.options.parentCheckpointTaskId) {
        nativePreparationInfo = await this.prepareWindowsPrePrepRetryWorkspace(task, request);
      } else if (parentTask && this.isPositiveLiveOccupant(parentTask, meta, task.record.workingDirectory)) {
        const livePrepStartMs = performance.now();
        await this.ensureRootReadyForReuse(task.record.workingDirectory, {
          excludeTaskId: task.record.taskId,
          allowUnarchivedOccupantTaskId: parentTask.record.taskId,
          lockHeld: true,
        });
        await verifyManagedCopy(task.project);
        const preparationMs = Math.round((performance.now() - livePrepStartMs) * 1000) / 1000;
        if (meta) {
          writeWorkspaceMetadata(metaFile, {
            version: 1,
            sourceDirectory: meta.sourceDirectory,
            rootKey: meta.rootKey,
            currentTaskId: task.record.taskId,
            currentLineageId: task.project.lineageId,
            lastPreparedDurationMs: preparationMs,
            updatedAt: new Date().toISOString(),
            ...(meta.windowsLpac ? { windowsLpac: meta.windowsLpac } : {}),
          });
        }
        task.workspacePrepared = true;
        nativePreparationInfo = { preparationMs };
      } else if (parentTask) {
        await this.ensureRootReadyForReuse(task.record.workingDirectory, {
          excludeTaskId: task.record.taskId,
          lockHeld: true,
        });
        const expectedManifestSha256 = parentTask.project?.archiveSha256 ?? task.options.parentArchiveSha256;
        if (!expectedManifestSha256) {
          throw new BridgeError('CHECKPOINT_UNAVAILABLE', 'Parent task workspace checkpoint digest is missing for native test execution');
        }
        const restored = await restoreTaskCheckpointIntoWorkspace({
          stateDirectory: this.config.stateDirectory,
          sourceTaskId: parentTask.record.taskId,
          expectedManifestSha256,
          targetTaskId: task.record.taskId,
          targetLineageId: task.project.lineageId ?? parentTask.project?.lineageId ?? randomUUID(),
          limits: this.config,
        });
        task.workspacePrepared = true;
        nativePreparationInfo = { preparationMs: restored.preparationMs, scopeSha256: restored.scopeSha256 };
        task.project = this.cloneProject(restored.project, {
          ...(task.project.modelProofFailure ? { modelProofFailure: task.project.modelProofFailure } : {}),
        });
      } else {
        await this.ensureRootReadyForReuse(task.record.workingDirectory, {
          excludeTaskId: task.record.taskId,
          lockHeld: true,
        });
        if (
          task.options.parentTaskId &&
          meta &&
          meta.currentTaskId === task.options.parentTaskId &&
          meta.fencedAt === undefined &&
          meta.fencedReason === undefined &&
          copyIdentity(meta.sourceDirectory) === copyIdentity(task.record.workingDirectory) &&
          existsSync(task.project.copyDirectory)
        ) {
          const livePrepStartMs = performance.now();
          await verifyManagedCopy(task.project);
          const preparationMs = Math.round((performance.now() - livePrepStartMs) * 1000) / 1000;
          writeWorkspaceMetadata(metaFile, {
            version: 1,
            sourceDirectory: meta.sourceDirectory,
            rootKey: meta.rootKey,
            currentTaskId: task.record.taskId,
            currentLineageId: task.project.lineageId,
            lastPreparedDurationMs: preparationMs,
            updatedAt: new Date().toISOString(),
            ...(meta.windowsLpac ? { windowsLpac: meta.windowsLpac } : {}),
          });
          task.workspacePrepared = true;
          nativePreparationInfo = { preparationMs };
        } else if (task.options.parentTaskId && task.options.parentArchiveSha256 && hasTaskArchive(this.config.stateDirectory, task.options.parentTaskId)) {
          const restored = await restoreTaskCheckpointIntoWorkspace({
            stateDirectory: this.config.stateDirectory,
            sourceTaskId: task.options.parentTaskId,
            expectedManifestSha256: task.options.parentArchiveSha256,
            targetTaskId: task.record.taskId,
            targetLineageId: task.project.lineageId ?? randomUUID(),
            limits: this.config,
          });
          task.workspacePrepared = true;
          nativePreparationInfo = { preparationMs: restored.preparationMs, scopeSha256: restored.scopeSha256 };
          task.project = this.cloneProject(restored.project, {
            ...(task.project.modelProofFailure ? { modelProofFailure: task.project.modelProofFailure } : {}),
          });
        } else {
          throw new BridgeError('CHECKPOINT_UNAVAILABLE', 'Parent task workspace checkpoint is unavailable for native test execution');
        }
      }
      if (nativePreparationInfo) {
        this.events.append(task.record.taskId, 'copy.ready', {
          copyDirectory: task.project.copyDirectory,
          preparationMs: nativePreparationInfo.preparationMs,
          ...(nativePreparationInfo.scopeSha256 ? { scopeSha256: nativePreparationInfo.scopeSha256 } : {}),
        });
      }
      if (task.options.agentPolicy && task.project.executionPolicy?.executionId !== task.record.taskId) {
        if (request.backend === 'windows-processcontainer') {
          assertProcessContainerSelection({ sandbox: request.sandbox, managedMcpConfig: true });
        }
        await verifyManagedCopy(task.project);
        const stageRequest = {
          policy: task.options.agentPolicy,
          catalog: this.config.mcpCatalog,
          stateDirectory: this.config.stateDirectory,
          executionId: task.record.taskId,
          readOnlyRoots: task.options.craft ? [path.join(task.options.craft.root, 'skills')] : [],
        };
        if (request.backend === 'windows-lpac') {
          await this.assertNoPendingMcpCustody(task.project.copyDirectory, task.project.executionStateDirectory);
          if (task.project.executionPolicy) {
            await handoffProjectExecutionPolicyWithProvenMcpConfig(task.project, stageRequest, this.config);
          } else {
            await stageProjectExecutionPolicy(task.project, stageRequest, this.config);
          }
        } else {
          await removeStagedExecutionPolicyHelpers(task.project.copyDirectory);
          task.project.executionPolicy = undefined;
          task.project.executionStateDirectory = undefined;
          await stageProjectExecutionPolicy(task.project, stageRequest, this.config);
        }
      }
    } else {
      await this.assertNoPendingMcpCustody(task.project.copyDirectory, task.project.executionStateDirectory);
      task.workspacePrepared = true;
    }
    const initial = await previewProjectCopy(task.project, this.config);
    if (initial.sha256 !== request.expectedSha256) throw new BridgeError('REVIEW_CHANGED', `Copy changed while the ${label} test was queued`);
    const deadline = Date.now() + task.options.timeoutSeconds! * 1000;
    let modelInvoked = false;
    task.timer = setTimeout(() => {
      task.termination ??= 'timeout';
      if (task.nativeAbort) task.nativeAbort.abort();
      if (task.executionAbort) task.executionAbort.abort('timeout');
      if (task.child && request.backend !== 'windows-processcontainer') this.terminate(task.child);
    }, task.options.timeoutSeconds! * 1000 + (request.backend === 'windows-processcontainer' ? processContainerTimeoutGraceMs : 0));
    task.timer.unref();
    try {
      for (let attempt = 1; attempt <= request.maxAttempts; attempt++) {
        if (task.termination) break;
        if (!await this.confirmCopyCleanupForLoop(task)) return;
        const remaining = this.remainingSeconds(deadline);
        if (!remaining) { task.termination ??= 'timeout'; break; }
        const beforePreview = await previewProjectCopy(task.project, this.config);
        const beforeTree = await fingerprintProjectCopy(task.project, this.config);
        if (attempt === 1 && beforePreview.sha256 !== request.expectedSha256) {
          throw new BridgeError('REVIEW_CHANGED', `Copy changed before the ${label} test command started`);
        }
        const result = await this.executeLocalCommand(task, request, remaining, deadline);
        const executionError = 'error' in result ? result.error : undefined;
        const afterTree = await fingerprintProjectCopy(task.project, this.config);
        const afterPreview = await previewProjectCopy(task.project, this.config);
        task.record.exitCode = result.exitCode;
        if (result.exitCode !== null) {
          task.record.tests = [...(task.record.tests || []).slice(-19), {
            command: JSON.stringify({ executable: request.executable, args: request.args }), exitCode: result.exitCode,
            output: redactDiagnostic(result.output), sha256: afterPreview.sha256, beforeSha256: beforePreview.sha256, recordedAt: new Date().toISOString(), source,
            treeSha256: afterTree, beforeTreeSha256: beforeTree, executionError: executionError && redactDiagnostic(executionError), truncated: result.truncated,
            attempt, testTaskId: task.record.taskId, sandbox: request.backend, sandboxSelection: request.sandbox,
            sandboxPolicySha256: request.policySha256,
            ...('processContainer' in result ? { processContainer: result.processContainer }
              : 'processesReaped' in result ? {} : { portableNode: result.portableNode }),
          }];
        }
        this.events.append(task.record.taskId, 'test.results', { attempt, exitCode: result.exitCode, sha256: afterPreview.sha256, sandbox: request.backend });
        if (task.termination) break;
        const receiptVerified = 'processContainer' in result ||
          ('processesReaped' in result ? result.processesReaped === true : result.profileDeleted === true);
        if (result.exitCode === null || executionError || !receiptVerified) {
          throw new BridgeError('TEST_EXECUTION_UNVERIFIED', `The ${label} executor did not return a clean, verified execution receipt`);
        }
        if (beforeTree !== afterTree) throw new BridgeError('TEST_CHANGED_PATCH', `Project files changed during the observed ${label} test command`);
        if (result.exitCode === 0) {
          if (!modelInvoked) task.record.usageProvenance = 'local-executor';
          await this.finalizeTask(task, 'completed');
          return;
        }
        if (attempt === request.maxAttempts) {
          if (!modelInvoked) task.record.usageProvenance = 'local-executor';
          await this.finalizeTask(task, 'failed', 'TEST_FAILED', `Observed ${label} test command failed`);
          return;
        }
        const repairSeconds = this.remainingSeconds(deadline);
        if (!repairSeconds) { task.termination ??= 'timeout'; break; }
        if (!await this.confirmCopyCleanupForLoop(task)) return;
        if (task.record.group) {
          const budgetLock = this.state.acquire('registry');
          try { this.refresh(); this.checkGroupBudget(task.record.group.groupId, { taskId: task.record.taskId, zeroTokens: !modelInvoked }); }
          finally { budgetLock(); }
        }
        modelInvoked = true;
        task.record.usageProvenance = undefined;
        await this.repairLocalTest(task, request, result.exitCode, repairSeconds);
      }
      if (task.termination) await this.finalizeTask(task, task.termination);
    } finally {
      this.clearTaskHandles(task);
    }
  }

  private delegatedRequest(
    record: TaskRecord,
    options: RunOptions,
    workingDirectory: string,
    prompt: string,
    repair?: boolean,
  ): ExecutionRequest {
    return {
      taskId: record.taskId,
      prompt,
      workingDirectory,
      role: options.role ?? record.role ?? 'implementer',
      model: record.model,
      effort: options.effort,
      session: options.sessionId ? { id: options.sessionId } : undefined,
      mode: record.mode ?? 'write',
      outputSchema: repair || options.nativeTest ? undefined : options.outputSchema,
    };
  }

  private async runDelegatedStep(
    task: InternalTask,
    options: RunOptions,
    config: {
      prepareLf: boolean;
      convertLf: boolean;
      repair?: boolean;
    },
  ): Promise<{ result: ExecutionResult; styles?: Map<string, LineEndingStyle>; boms?: Set<string> }> {
    const record = task.record;
    const project = task.project!;
    const mode = record.mode ?? 'write';
    const executor = this.taskExecutor(record);
    const isAgyExecutor = executor instanceof AgyExecutionAdapter;
    if (isAgyExecutor && mode === 'read-only' && options.agentPolicy) {
      this.checkAgentPolicySnapshot(options.agentPolicy);
    }
    const openCodeWrite = executor instanceof OpenCodeExecutionAdapter && mode === 'write';
    if (openCodeWrite) this.assertNoOpenCodeDamage(project);
    const role = record.roleDefinition ?? resolveRole(record.role ?? 'implementer');
    const deliveryRole = role.baseRole === 'implementer' || role.baseRole === 'reviewer';
    const isOpenCodeDelivery = executor instanceof OpenCodeExecutionAdapter && deliveryRole;
    const providedSkills = project.providedSkills ?? [];
    record.craftLoad = undefined;
    await verifyManagedCopy(project);
    await ensureAgentGuard(project, mode);
    await assertNoAgentConfigInCopy(project, mode);
    await verifyCraftSelection(options.craft, providedSkills, isOpenCodeDelivery);
    const permanent = providedSkills.filter(skill => PERMANENT_SKILLS.includes(skill.name.toLowerCase()));
    const craftLoad: NonNullable<TaskRecord['craftLoad']> = {
      prepared: permanent.map(({ name, sha256 }) => ({ name, sha256 })),
      delivered: [],
      initListing: 'not-observed',
      observedLoad: 'not-observed',
    };
    record.craftLoad = craftLoad;
    const effectiveAgyPolicy = project.executionPolicy?.policy ?? options.agentPolicy;
    if (deliveryRole && isAgyExecutor && effectiveAgyPolicy && !effectiveAgyPolicy.nativeTools.includes('view_file')) {
      throw new BridgeError('CRAFT_REQUIRED', 'The task’s effective agy tool policy does not allow view_file (or its read_file alias) for the mandatory Anti-AI Craft definitions and references');
    }
    if (isOpenCodeDelivery) executor.assertCraftReadable(permanent.flatMap(skill => skill.files.map(file => file.path)), mode);
    if (role.baseRole === 'reviewer' && mode !== 'read-only') throw new BridgeError('INVALID_ROLE', 'Reviewer delivery requires read-only mode');
    options = { ...options, role: role.name, roleDefinition: role, mode, acceptanceCriteria: record.acceptanceCriteria, providedSkills };
    const prompt = isOpenCodeDelivery ? taskPrompt(options, this.config.maxPromptChars, 'opencode')
      : !isAgyExecutor && options.handoff && !options.sessionId ? options.prompt + handoffContext(options.handoff)
      : options.prompt;
    let styles: Map<string, LineEndingStyle> | undefined;
    let boms: Set<string> | undefined;
    if (config.prepareLf) {
      ({ styles, boms } = await this.prepareLfCopy(task, config.convertLf));
    } else if (mode !== 'read-only') {
      await assertTextIsUtf8(project, await editableCopyFiles(project, this.config));
    }
    const controller = new AbortController();
    task.executionAbort = controller;
    if (task.termination) controller.abort(task.termination);
    let spawnedPid: number | undefined;
    let agyLaunchId: string | undefined;
    let agyLaunch: ProcessLaunch | undefined;
    let stepTimer: NodeJS.Timeout | undefined;
    let stepDeadlineAt: number | undefined;
    let hookResultSeen = false;
    const request = this.delegatedRequest(record, options, project.copyDirectory, prompt, config.repair);
    const startStepTimer = () => {
      if (!task.timer) {
        const timeoutMs = (options.timeoutSeconds ?? this.config.defaultTimeoutSeconds) * 1000;
        stepDeadlineAt = Date.now() + timeoutMs;
        stepTimer = setTimeout(() => {
          task.termination ??= 'timeout';
          controller.abort('timeout');
        }, timeoutMs);
        stepTimer.unref();
        task.timer = stepTimer;
      }
    };
    const clearStepTimer = () => {
      if (stepTimer) {
        clearTimeout(stepTimer);
        if (task.timer === stepTimer) task.timer = undefined;
        stepTimer = undefined;
      }
    };
    const recordFinalText = (response: unknown, structuredOutput: unknown) => {
      if (typeof response === 'string') this.captureMessages(task, response, 'final', true);
      if (structuredOutput && typeof structuredOutput === 'object' && typeof (structuredOutput as { summary?: unknown }).summary === 'string') {
        this.captureMessages(task, (structuredOutput as { summary: string }).summary, 'structured-final', true);
      }
    };
    const retainResult = (result: ExecutionResult): boolean => {
      const exitCode = (result as Partial<AgyExecutionResult>).exitCode;
      if (exitCode !== undefined) record.exitCode = exitCode;
      else if (!hookResultSeen && result.status === 'completed' && record.exitCode === undefined) record.exitCode = 0;
      if (result.session && !record.sessionId) record.sessionId = result.session.id;
      const delivery = result.promptDelivery;
      const expectedTransport = isAgyExecutor ? 'agy-stream-json-stdin' : isOpenCodeDelivery ? 'opencode-run-stdin' : undefined;
      if (delivery && delivery.transport === expectedTransport && delivery.sessionId === record.sessionId) {
        craftLoad.delivery = delivery;
        craftLoad.delivered = craftLoad.prepared;
      }
      if (result.usage !== undefined && record.usage === undefined) {
        record.usage = result.usage;
        record.lastObservedCliUsage = normalizeUsage(result.usage);
      }
      if (hookResultSeen || record.result !== undefined) return false;
      if (result.raw !== undefined) {
        record.result = sanitizePayload(result.raw).value;
        if (executor instanceof OpenCodeExecutionAdapter && request.effort !== undefined &&
            record.result && typeof record.result === 'object' && !Array.isArray(record.result)) {
          const receipt = record.result as Record<string, unknown>;
          const { effectiveEffort, processCleanup } = result as OpenCodeExecutionResult;
          // Keep the evidence private until all task-level checks succeed.
          delete receipt.effectiveEffort;
          if (receipt.effortVerification === 'confirmed') delete receipt.effortVerification;
          if (result.status === 'completed' && effectiveEffort === request.effort && processCleanup?.verified) {
            task.pendingOpenCodeEffort = effectiveEffort;
          }
        }
      } else if (result.status === 'completed') {
        record.result = sanitizePayload({
          status: 'SUCCESS',
          response: result.response,
          ...(result.structuredOutput !== undefined ? { structured_output: result.structuredOutput } : {}),
          ...(result.usage !== undefined ? { usage: result.usage } : {}),
        }).value;
      }
      return result.status === 'completed';
    };
    let result: ExecutionResult | undefined;
    let forwardFinalText = false;
    let readOnlyBaseline: ReadonlyMap<string, string> | undefined;
    let readOnlySnapshot: ReadonlyMap<string, string> | undefined;
    try {
      await this.assertCopyCleanupConfirmed(project, { excludeTaskId: record.taskId, lockHeld: true });
      if (mode === 'read-only') {
        readOnlyBaseline = record.handoff ? await snapshotCopyFiles(project, this.config) : project.baseline;
        readOnlySnapshot = await snapshotReadOnlyCopy(project, readOnlyBaseline, this.config);
      }
      if (executor instanceof AgyExecutionAdapter) {
        let launchedProject: AgyProjectBinding | undefined;
        let creation: Extract<ReturnType<typeof planAgyProjectLaunch>, { mode: 'create' }> | undefined;
        const root = copyIdentity(record.workingDirectory);
        const hooks: AgyExecutionHooks = {
          runOptions: options,
          spawnWorkingDirectory: project.copyDirectory,
          readOnlyPolicy: mode === 'read-only' ? project.executionPolicy : undefined,
          beforeSpawn: () => this.withAgyProjectLock(record.workingDirectory, () => {
            if (task.linuxAutoFallback) {
              task.linuxAutoFallback = this.verifyLinuxAutoFallback(task.linuxAutoFallback, task.project);
            }
            const check = this.agyProjectCheck(record.workingDirectory);
            const plan = planAgyProjectLaunch({
              ...check,
              cli: executor.cliAdapter,
              continuation: Boolean(task.options.resumeFromTaskId || options.sessionId || options.nativeTest || config.repair),
              binding: record.agyProject,
            });
            if (!plan) return undefined;
            if (copyIdentity(project.copyDirectory) !== copyIdentity(check.workspace.copyDirectory)) {
              throw new BridgeError('AGY_PROJECT_UNVERIFIED', 'Managed Antigravity tasks must launch in the fixed copy.');
            }
            if (plan.mode === 'create') {
              creation = plan;
              this.creatingAgyProjects.add(root);
              if (plan.previous) this.events.append(record.taskId, 'agy.project.warning', {
                code: 'AGY_PROJECT_DELETED', message: 'The automatic Antigravity project was deleted; creating a new project for this repository.',
              });
              return { mode: 'create' };
            }
            check.store.persist(plan.binding, plan.previous);
            record.agyProject = plan.binding;
            return { mode: 'reuse', name: plan.binding.name };
          }),
          onProjectRegistration: required => this.withAgyProjectLock(record.workingDirectory, () => {
            const check = this.agyProjectCheck(record.workingDirectory);
            const binding = verifyAgyProjectCreation(check, creation!, !required);
            if (!binding) return false;
            check.store.persist(binding, creation!.previous);
            record.agyProject = launchedProject = binding;
            this.persist(record.taskId);
            this.creatingAgyProjects.delete(root);
            return true;
          }),
          signal: controller.signal,
          deadlineAt: () => stepDeadlineAt,
          getTerminationReason: () => task.termination,
          repair: config.repair,
          onProcessStarted: (pid, isRepair) => {
            if (!creation) launchedProject = record.agyProject;
            spawnedPid = pid;
            agyLaunchId = randomUUID();
            const start = typeof pid === 'number' ? recordedProcessStart(pid) : undefined;
            agyLaunch = {
              containment: declaredProcessContainment(executor),
              ...(start ? { start } : {}),
            };
            record.pid = pid;
            record.status = 'running';
            this.events.append(record.taskId, 'process.started', isRepair ? { pid, repair: true } : { pid });
            startStepTimer();
          },
          onProcessExited: clearStepTimer,
          onProcessCleanup: cleanup => {
            const containment = cleanup.containment ?? agyLaunch?.containment ?? declaredProcessContainment(executor);
            const start = cleanup.start ?? agyLaunch?.start;
            const mergedCleanup: NonNullable<TaskRecord['processCleanup']> = {
              ...cleanup,
              containment,
              ...(start ? { start } : {}),
            };
            record.processCleanup = mergedCleanup;
            if (!mergedCleanup.verified) {
              upsertProcessCleanupMarkerEntrySync(project, {
                launchId: agyLaunchId ?? randomUUID(),
                taskId: record.taskId,
                provider: executor.identity.provider,
                ...(typeof spawnedPid === 'number' ? { pid: spawnedPid } : {}),
                spawnedAt: mergedCleanup.spawnedAt,
                containment,
                ...(start ? { start } : {}),
              });
            }
          },
          onAfterProcessExit: async () => {
            if (spawnedPid === undefined || record.processCleanup?.verified) {
              await this.restoreLineEndings(task);
            }
          },
          onEvent: (type, data, raw) => {
            this.events.append(record.taskId, type, data, raw);
          },
          onInit: init => {
            if (Array.isArray(init.skills)) {
              const listed: string[] = [];
              for (const entry of init.skills) {
                if (listed.length >= 64) break;
                const rawName = typeof entry === 'string'
                  ? entry
                  : entry && typeof entry === 'object' && !Array.isArray(entry) && typeof (entry as { name?: unknown }).name === 'string'
                  ? (entry as { name: string }).name
                  : undefined;
                if (rawName !== undefined) listed.push(rawName.slice(0, 128));
              }
              craftLoad.initListing = 'listed';
              craftLoad.listed = listed;
            } else {
              craftLoad.initListing = 'not-exposed';
              delete craftLoad.listed;
            }
            const requested = record.execution?.requested.model ?? null;
            const classification = classifyInitModel(requested, init.model);
            if (record.execution && classification.observed.status === 'observed') {
              record.execution.observed = classification.observed;
            }
            if (classification.mismatch) {
              const failure = this.modelProofFailure(record);
              if (failure) {
                project.modelProofFailure ??= failure;
              }
              this.events.append(record.taskId, 'model.mismatch', {
                requested,
                observed: classification.observed.model,
              });
            }
          },
          onSession: sessionId => {
            record.sessionId = sessionId;
          },
          onStreaming: () => {
            if (record.status === 'running') record.status = 'streaming';
          },
          onUsage: (usage, normalized) => {
            record.usage = usage;
            if (normalized) record.lastObservedCliUsage = normalized;
          },
          onRawResponseDelta: (stepIndex, textDelta) => {
            this.acceptResponseText(task, stepIndex, textDelta);
          },
          onResultFrame: frame => {
            hookResultSeen = true;
            record.result = frame;
          },
          onFinalText: recordFinalText,
          resolveEditMismatch: (toolName, state, rawErrorMsg, params) => this.resolveEditMismatch(task, toolName, state, rawErrorMsg, params),
          onNativeStep: (sourceStep, stepIndex) => {
            if (!task.nativeTest || task.nativeTest.steps.has(stepIndex)) return;
            const blocked = readNativeSandboxError(sourceStep, task.nativeTest);
            const failure = blocked && new BridgeError(blocked.code, redactDiagnostic(blocked.message));
            if (failure) {
              if (task.nativeTest.failure?.code !== 'AGY_SANDBOX_BYPASS_REQUESTED') task.nativeTest.failure = failure;
              this.events.append(record.taskId, 'test.blocked', { code: failure.code, message: failure.message });
            }
            const attempt = readNativeReceipt(sourceStep, task.nativeTest);
            if (attempt) {
              if (task.nativeTest.failure?.code !== 'AGY_SANDBOX_BYPASS_REQUESTED') task.nativeTest.failure = undefined;
              task.nativeTest.steps.add(stepIndex);
              task.nativeTest.attempts.push({ ...attempt, output: redactDiagnostic(attempt.output) });
              this.events.append(record.taskId, 'test.executed', { attempt: task.nativeTest.attempts.length, exitCode: attempt.receipt.exitCode });
              if (task.nativeTest.attempts.length > task.options.nativeTest!.maxAttempts) {
                task.termination ??= 'cancelled';
                controller.abort('cancelled');
              }
            }
          },
        };
        let executionThrew = false;
        try {
          if (task.linuxAutoFallback) {
            task.linuxAutoFallback = this.verifyLinuxAutoFallback(task.linuxAutoFallback, task.project);
          }
          result = await executor.execute(request, hooks);
        } catch (error) {
          executionThrew = true;
          throw error;
        } finally {
          try {
            if (launchedProject) {
              try {
                await this.verifyLaunchedAgyProject(record.workingDirectory, launchedProject);
              } catch (error) {
                const projectViolation = error instanceof BridgeError &&
                  (error.code.startsWith('AGY_PROJECT_') || error.code === 'AGENT_CONFIG_IN_COPY');
                if (!executionThrew || projectViolation) throw error;
              }
            }
          } finally {
            if (creation) this.creatingAgyProjects.delete(root);
          }
        }
      } else {
        // Pure ExecutionAdapter: pass ExecutionContext when cancel is supported, or bound host cancellation around execute(request).
        if (openCodeWrite) {
          project.openCodeWriteIdentity = await inspectOpenCodeWriteIdentity(project);
          this.persist(record.taskId);
        }
        record.status = 'running';
        startStepTimer();
        try {
          result = await this.executePureAdapterBounded(executor, request, task, controller.signal,
            executor instanceof OpenCodeExecutionAdapter ? this.openCodeWriteRuntime(project) : undefined);
          const credentialCheck = openCodeWrite ? (result as OpenCodeExecutionResult).openCodeCredentialCheck : undefined;
          if (credentialCheck) record.openCodeCredentialCheck = credentialCheck;
        } finally {
          if (openCodeWrite) await this.verifyOpenCodeWriteCopy(task);
        }
      }
    } catch (error) {
      result = undefined;
      if (spawnedPid === undefined) await this.restoreLineEndings(task).catch(() => undefined);
      if (error instanceof TypeError && error.message.startsWith('Execution capability unavailable:')) {
        throw new BridgeError('AGY_CAPABILITY_UNAVAILABLE', error.message);
      }
      throw error;
    } finally {
      clearStepTimer();
      if (task.executionAbort === controller) task.executionAbort = undefined;
      if (readOnlySnapshot) {
        try {
          if (result !== undefined) forwardFinalText = retainResult(result);
        } finally {
          await verifyReadOnlyCopy(project, readOnlyBaseline, readOnlySnapshot, this.config);
          // A returned pure-adapter result can stand; its cleanup marker still fences the copy.
          if ((isAgyExecutor || result === undefined) && record.processCleanup?.verified === false) {
            throw new BridgeError('READ_ONLY_COPY_UNVERIFIED', 'Could not verify the read-only copy after unconfirmed process cleanup');
          }
        }
      }
    }
    if (spawnedPid === undefined) {
      await this.restoreLineEndings(task).catch(() => undefined);
    }
    if (!readOnlySnapshot) forwardFinalText = retainResult(result);
    if (forwardFinalText && result.status === 'completed') {
      recordFinalText(result.response, result.structuredOutput);
    }
    return { result, styles, boms };
  }

  /**
   * Bounds a pure ExecutionAdapter against host cancellation and deadlines.
   * Adapters declaring `cancel: 'supported'` receive ExecutionContext (`signal`, `onProcessStarted`,
   * `onProcessCleanup`) and TaskManager awaits their process reconciliation after abort up to a 30 s safety bound.
   * Adapters without `cancel: 'supported'` receive only `request`; host cancellation or timeout frees the
   * TaskManager slot immediately and ignores late settlements without forcibly stopping provider internals.
   */
  private async executePureAdapterBounded(
    adapter: ExecutionAdapter,
    request: ExecutionRequest,
    task: InternalTask,
    signal: AbortSignal,
    writeRuntime?: OpenCodeWriteRuntime,
  ): Promise<ExecutionResult> {
    if (signal.aborted || task.termination) {
      const reason = task.termination ?? (signal.reason === 'timeout' ? 'timeout' : 'cancelled');
      throw new BridgeError(reason === 'timeout' ? 'TASK_TIMEOUT' : 'TASK_CANCELLED', `Task ${reason}`);
    }
    if (isCapabilitySupported(adapter.capabilities, 'cancel')) {
      let processStartedAtMs: number | undefined;
      type ActiveLaunch = { launchId: string; pid: number | undefined; spawnedAt: string; containment: ProcessContainment; start?: string };
      let currentLaunch: ActiveLaunch | undefined;
      const parallelLaunches = adapter instanceof OpenCodeExecutionAdapter && request.effort !== undefined;
      const unsettledLaunches = new Map<number | undefined, {
        launch: ActiveLaunch;
        cleanup: NonNullable<TaskRecord['processCleanup']>;
      }>();
      let pendingLaunch: ProcessLaunch | undefined;
      let fallbackSettled = false;
      const context = {
        signal,
        writeRuntime,
        onProcessLaunch: launch => {
          if (fallbackSettled) return;
          pendingLaunch = launch;
        },
        onProcessStarted: pid => {
          if (fallbackSettled) return;
          const launch = pendingLaunch;
          pendingLaunch = undefined;
          const nowMs = Date.now();
          processStartedAtMs = nowMs;
          const nowIso = new Date(nowMs).toISOString();
          const launchId = randomUUID();
          const containment = launch?.containment ?? declaredProcessContainment(adapter);
          const start = launch?.start ?? (typeof pid === 'number' ? recordedProcessStart(pid) : undefined);
          currentLaunch = {
            launchId,
            pid,
            spawnedAt: nowIso,
            containment,
            ...(start ? { start } : {}),
          };
          if (typeof pid === 'number') task.record.pid = pid;
          task.record.status = 'running';
          task.record.processCleanup = {
            verified: false,
            spawnedAt: nowIso,
            checkedAt: nowIso,
            remaining: 0,
            containment,
            ...(start ? { start } : {}),
          };
          if (!parallelLaunches) unsettledLaunches.clear();
          unsettledLaunches.set(pid, { launch: currentLaunch, cleanup: task.record.processCleanup });
          if (task.project) {
            upsertProcessCleanupMarkerEntrySync(task.project, {
              launchId,
              taskId: task.record.taskId,
              provider: adapter.identity.provider,
              ...(typeof pid === 'number' ? { pid } : {}),
              spawnedAt: nowIso,
              containment,
              ...(start ? { start } : {}),
            });
          }
          this.events.append(task.record.taskId, 'process.started', { pid });
          this.persist(task.record.taskId);
        },
        onProcessCleanup: (cleanup, pid) => {
          if (fallbackSettled) return;
          const launchPid = pid ?? currentLaunch?.pid;
          const matchingLaunch = unsettledLaunches.get(launchPid)?.launch ?? (pid === undefined ? currentLaunch : undefined);
          const containment = cleanup.containment ?? matchingLaunch?.containment ?? declaredProcessContainment(adapter);
          const start = cleanup.start ?? matchingLaunch?.start;
          const mergedCleanup: NonNullable<TaskRecord['processCleanup']> = {
            ...cleanup,
            containment,
            ...(start ? { start } : {}),
          };
          const launch = matchingLaunch ?? {
            launchId: randomUUID(),
            pid: launchPid,
            spawnedAt: mergedCleanup.spawnedAt,
            containment,
            ...(start ? { start } : {}),
          };
          if (mergedCleanup.verified) unsettledLaunches.delete(launchPid);
          else unsettledLaunches.set(launchPid, { launch, cleanup: mergedCleanup });
          const outstanding = unsettledLaunches.values().next().value;
          task.record.processCleanup = outstanding?.cleanup ?? mergedCleanup;
          if (outstanding?.launch.pid !== undefined) task.record.pid = outstanding.launch.pid;
          if (task.project) {
            if (mergedCleanup.verified) {
              if (matchingLaunch) {
                removeProcessCleanupMarkerEntrySync(task.project, matchingLaunch.launchId);
              }
            } else {
              upsertProcessCleanupMarkerEntrySync(task.project, {
                launchId: launch.launchId,
                taskId: task.record.taskId,
                provider: adapter.identity.provider,
                ...(typeof launch.pid === 'number' ? { pid: launch.pid } : {}),
                spawnedAt: mergedCleanup.spawnedAt,
                containment,
                ...(start ? { start } : {}),
              });
            }
          }
          this.events.append(task.record.taskId, 'process.cleanup', {
            verified: mergedCleanup.verified,
            remaining: mergedCleanup.remaining,
          });
        },
      } satisfies OpenCodeExecutionContext;
      const execPromise = Promise.resolve().then(() => adapter.execute(request, context));
      execPromise.catch(() => undefined);
      return await new Promise<ExecutionResult>((resolve, reject) => {
        let settled = false;
        let abortTimeout: NodeJS.Timeout | undefined;
        const cleanup = () => {
          signal.removeEventListener('abort', onAbort);
          if (abortTimeout) {
            clearTimeout(abortTimeout);
            abortTimeout = undefined;
          }
        };
        const onAbort = () => {
          if (settled || abortTimeout) return;
          abortTimeout = setTimeout(() => {
            if (settled) return;
            settled = true;
            fallbackSettled = true;
            cleanup();
            const nowIso = new Date().toISOString();
            const launch = unsettledLaunches.values().next().value?.launch ?? currentLaunch ?? {
              launchId: randomUUID(),
              pid: undefined,
              spawnedAt: new Date(processStartedAtMs ?? Date.now()).toISOString(),
              containment: declaredProcessContainment(adapter),
            };
            currentLaunch = launch;
            task.record.processCleanup = {
              verified: false,
              spawnedAt: launch.spawnedAt,
              checkedAt: nowIso,
              remaining: 0,
              containment: launch.containment,
              ...(launch.start ? { start: launch.start } : {}),
            };
            if (task.project) {
              upsertProcessCleanupMarkerEntrySync(task.project, {
                launchId: launch.launchId,
                taskId: task.record.taskId,
                provider: adapter.identity.provider,
                ...(typeof launch.pid === 'number' ? { pid: launch.pid } : {}),
                spawnedAt: launch.spawnedAt,
                containment: launch.containment,
                ...(launch.start ? { start: launch.start } : {}),
              });
            }
            this.events.append(task.record.taskId, 'process.cleanup', {
              verified: false,
              remaining: 0,
            });
            const reason = task.termination ?? (signal.reason === 'timeout' ? 'timeout' : 'cancelled');
            reject(new BridgeError(reason === 'timeout' ? 'TASK_TIMEOUT' : 'TASK_CANCELLED', `Task ${reason}`));
          }, 30_000);
          abortTimeout.unref();
        };
        signal.addEventListener('abort', onAbort, { once: true });
        execPromise.then(
          result => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(result);
          },
          error => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(error);
          },
        );
      });
    }
    const execPromise = Promise.resolve().then(() => adapter.execute(request));
    execPromise.catch(() => undefined);
    return await new Promise<ExecutionResult>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        signal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (request.mode === 'read-only') {
          reject(new BridgeError('READ_ONLY_COPY_UNVERIFIED', 'Could not verify the read-only copy while execution was still pending'));
          return;
        }
        const reason = task.termination ?? 'cancelled';
        reject(new BridgeError(reason === 'timeout' ? 'TASK_TIMEOUT' : 'TASK_CANCELLED', `Task ${reason}`));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      execPromise.then(
        result => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(result);
        },
        error => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        },
      );
    });
  }

  private recordToolErrors(task: InternalTask, toolErrors: DeniedReads | undefined): void {
    if (!toolErrors || toolErrors.total <= 0) return;
    const previous = task.record.toolErrors;
    task.record.toolErrors = {
      total: (previous?.total ?? 0) + toolErrors.total,
      items: [...(previous?.items ?? []), ...toolErrors.items].slice(0, MAX_DENIED_READS),
    };
    this.events.append(task.record.taskId, 'task.tool-errors', toolErrors);
  }

  private async verifyPolicyAndReadDenials(
    task: InternalTask,
    execResult: ExecutionResult,
    receiptOffset: number,
    unverifiedMessage: string,
  ): Promise<DeniedReads | undefined> {
    await this.verifyAndRecordExecutionPolicy(task, receiptOffset, unverifiedMessage);
    const deniedReads = (execResult as Partial<AgyExecutionResult>).deniedReads;
    const receiptDeniedReads = task.record.agentPolicyReceipt?.deniedReadCount ?? 0;
    const reportedTotal = deniedReads?.total ?? 0;
    if (!task.project?.executionPolicy) {
      if (reportedTotal > 0) {
        throw new BridgeError('AGY_PROCESS_FAILED', deniedReads?.items[0]?.reason || 'Read tool call denied by pre-tool hook');
      }
      return undefined;
    }
    if (reportedTotal > receiptDeniedReads) {
      throw new BridgeError(
        'AGY_PROCESS_FAILED',
        `CLI reported ${reportedTotal} denied read call${reportedTotal === 1 ? '' : 's'} but the execution policy receipt recorded ${receiptDeniedReads}`,
      );
    }
    if (receiptDeniedReads === 0) return undefined;
    return {
      total: receiptDeniedReads,
      items: deniedReads?.items ?? [],
    };
  }

  private async verifyAndRecordExecutionPolicy(task: InternalTask, receiptOffset: number, unverifiedMessage: string): Promise<void> {
    if (!task.project?.executionPolicy) return;
    const record = task.record;
    await verifyManagedCopy(task.project);
    const receipt = await readExecutionPolicyReceipt(
      task.project.executionPolicy,
      task.project.executionStateDirectory ?? this.config.stateDirectory,
      receiptOffset,
      record.sessionId,
      { includeUnboundNonReadDenials: true },
    );
    if (!record.sessionId) {
      throw new BridgeError('AGENT_POLICY_UNVERIFIED', unverifiedMessage);
    }
    record.agentPolicyReceipt = {
      sha256: receipt.sha256,
      decisionCount: receipt.decisionCount,
      deniedCount: receipt.deniedCount,
      ...(receipt.deniedReadCount > 0 ? { deniedReadCount: receipt.deniedReadCount } : {}),
    };
    const nonReadDeniedCount = receipt.deniedCount - receipt.deniedReadCount;
    if (nonReadDeniedCount > 0) {
      throw new BridgeError(
        'AGY_PROCESS_FAILED',
        `Execution policy pre-tool hook denied ${nonReadDeniedCount} tool call${nonReadDeniedCount === 1 ? '' : 's'}`,
      );
    }
    if (!receipt.guardedFinish) {
      throw new BridgeError('AGENT_POLICY_UNVERIFIED', unverifiedMessage);
    }
  }

  private mustFailCopyIntegrity(task: InternalTask, code: string | undefined): boolean {
    return code === OPENCODE_COPY_DAMAGED || (task.record.mode === 'read-only' && code !== undefined &&
      (code === 'READ_ONLY_VIOLATION' || TAMPER_ERROR_CODES.has(code)));
  }

  private async finalizeFromError(task: InternalTask, error: unknown, fallbackCode: string): Promise<void> {
    if (error instanceof BridgeError && this.mustFailCopyIntegrity(task, error.code)) {
      await this.finalizeTask(task, 'failed', error.code, error.message);
      return;
    }
    if (task.termination) {
      const cleanupMessage = error instanceof BridgeError && error.code === OPENCODE_WRITE_RUNTIME_CLEANUP_FAILED
        ? error.message : undefined;
      await this.finalizeTask(task, task.termination, undefined, cleanupMessage);
      return;
    }
    const rawCode = error instanceof BridgeError ? error.code : fallbackCode;
    // Provider-supplied TASK_CANCELLED / TASK_TIMEOUT codes must not impersonate host cancellation or timeout.
    const code = (rawCode === 'TASK_CANCELLED' || rawCode === 'TASK_TIMEOUT') ? 'AGY_PROCESS_FAILED' : rawCode;
    const rawMessage = error instanceof Error ? redactDiagnostic(error.message) : redactDiagnostic(String(error));
    const message = rawCode !== code
      ? `Provider reported ${rawCode} without host termination: ${rawMessage}`
      : rawMessage;
    await this.finalizeTask(task, 'failed', code, message);
  }

  private terminalStateFromResult(task: InternalTask, _result: ExecutionResult): 'failed' | 'cancelled' | 'timeout' {
    return task.termination ?? 'failed';
  }

  private resultFailure(task: InternalTask, result: ExecutionResult): { code: string; message: string } {
    if (result.status === 'failed' || result.status === 'cancelled' || result.status === 'timeout') {
      if (
        !task.termination &&
        (result.status === 'cancelled' || result.status === 'timeout' || result.error.code === 'TASK_CANCELLED' || result.error.code === 'TASK_TIMEOUT')
      ) {
        return {
          code: 'AGY_PROCESS_FAILED',
          message: `Provider reported ${result.status} (${result.error.code}) without host termination: ${redactDiagnostic(result.error.message)}`,
        };
      }
      return result.error;
    }
    if (result.status === 'needs-host') {
      return {
        code: 'AGY_PROCESS_FAILED',
        message: `Execution requires host action (${result.message.kind}): ${redactDiagnostic(result.message.text)}`,
      };
    }
    return {
      code: 'AGY_PROCESS_FAILED',
      message: `Execution ended with incomplete status: ${result.status}`,
    };
  }

  private resolveEditMismatch(
    task: InternalTask,
    toolName: unknown,
    state: unknown,
    rawErrorMsg: string | undefined,
    params: Record<string, unknown> | undefined,
  ): { mismatch: string; target?: { sha256: string; bytes: number; lines: number } } | undefined {
    const project = task.project;
    const record = task.record;
    let matchedEdit: ReceiptEdit | undefined;
    if (toolName === 'edit_file' && (state === 'DONE' || (state === 'ERROR' && !/denied by pre-tool hook/i.test(rawErrorMsg ?? '')))) {
      if (project?.executionPolicy && task.editReceipts) {
        try {
          const { nextOffset, edits } = readReceiptEditsSync(project.executionPolicy, task.editReceipts.offset, record.sessionId);
          task.editReceipts.offset = nextOffset;
          for (const edit of edits) {
            if (task.editReceipts.ambiguous.has(edit.pathSha256)) continue;
            const list = task.editReceipts.pending.get(edit.pathSha256);
            if (list) list.push(edit);
            else task.editReceipts.pending.set(edit.pathSha256, [edit]);
          }
          const pathSha256 = createHash('sha256').update(String(params?.Path), 'utf8').digest('hex');
          if (!task.editReceipts.ambiguous.has(pathSha256)) {
            const pending = task.editReceipts.pending.get(pathSha256);
            if (pending && pending.length > 1) {
              task.editReceipts.ambiguous.add(pathSha256);
              task.editReceipts.pending.delete(pathSha256);
            } else matchedEdit = pending?.shift();
          }
        } catch {
          task.editReceipts = undefined;
        }
      }
    }
    if (state !== 'ERROR') return undefined;
    const redactedMsg = rawErrorMsg !== undefined ? redactDiagnostic(rawErrorMsg).slice(0, 500) : '';
    if (toolName !== 'edit_file' || !/target (content|text) (was )?not found/i.test(redactedMsg)) return undefined;
    return matchedEdit
      ? {
          mismatch: matchedEdit.mismatch === 'none' ? 'unknown' : matchedEdit.mismatch,
          target: { sha256: matchedEdit.targetSha256, bytes: matchedEdit.targetBytes, lines: matchedEdit.targetLines },
        }
      : { mismatch: 'unknown' };
  }

  private acceptResponseText(task: InternalTask, index: number, text: string): void {
    const record = task.record;
    task.publicResponses ??= new Map();
    if (task.publicResponses.size >= 200 && !task.publicResponses.has(index)) {
      if (record.group) record.peerRequestsTruncated = true;
      return;
    }
    const room = Math.max(0, 1024 * 1024 - (task.responseChars ?? 0));
    const delta = text.slice(0, room);
    if (delta.length < text.length && !task.messageBufferLimited) {
      task.messageBufferLimited = true;
      if (record.group) record.peerRequestsTruncated = true;
      appendMessage(record, 'blocker', 'bridge', 'The public message buffer reached its limit; inspect retained history and the full result for omitted details.');
      this.events.append(record.taskId, 'message.truncated', { limitChars: 1024 * 1024 });
    }
    task.responseChars = (task.responseChars ?? 0) + delta.length;
    const accumulated = (task.publicResponses.get(index) ?? '') + delta;
    task.publicResponses.set(index, accumulated);
    // Envelopes are routed while the turn streams; captureMessages redacts each decoded body, after deltas are rejoined.
    if (accumulated.includes('</black-gravity-')) this.captureMessages(task, accumulated, String(index));
  }

  private captureMessages(task: InternalTask, text: string, step: string, final = false): void {
    if (task.record.group) {
      const peers = extractPeerMessages(text);
      let changed = false;
      for (const input of peers.messages) {
        // Envelope bodies are JSON, so escaped credentials only become visible after decoding.
        const normalized = { ...input, messageId: input.messageId.toLowerCase(), text: redactDiagnostic(input.text) };
        if (task.record.peerRequests?.some(old => old.messageId === normalized.messageId && old.toNode === normalized.toNode && old.text === normalized.text)) continue;
        if ((task.record.peerRequests?.length ?? 0) >= 20) { task.record.peerRequestsTruncated = true; break; }
        task.record.peerRequests = [...(task.record.peerRequests ?? []), normalized]; changed = true;
      }
      if (peers.truncated) task.record.peerRequestsTruncated = true;
      if (changed || task.record.peerRequestsTruncated) this.events.append(task.record.taskId, 'peer.requests-observed', { count: task.record.peerRequests?.length ?? 0, truncated: task.record.peerRequestsTruncated ?? false });
    }
    task.messageKeys ??= new Set();
    for (const decoded of extractAgentMessages(text)) {
      const input = { ...decoded, text: redactDiagnostic(decoded.text) };
      const payload = JSON.stringify(input);
      const key = step + ':' + createHash('sha256').update(payload).digest('hex');
      if (task.messageKeys.has(key) || (final && task.record.messages?.some(message => message.source === 'agy-reported' && message.kind === input.kind && message.text === input.text))) continue;
      if (task.messageKeys.size >= 1000) {
        if (!task.messageLimitReported) {
          task.messageLimitReported = true;
          appendMessage(task.record, 'blocker', 'bridge', 'The message forwarding limit was reached; inspect retained history and the full result after execution for omitted public messages.');
          this.events.append(task.record.taskId, 'message.truncated', { maxForwardedMessages: 1000 });
        }
        continue;
      }
      task.messageKeys.add(key);
      const message = appendMessage(task.record, input.kind, 'agy-reported', input.text);
      this.events.append(task.record.taskId, 'message.reported', { messageId: message.messageId, sequence: message.sequence, kind: message.kind });
    }
  }

  private finish(task: InternalTask, status: 'completed' | 'failed' | 'cancelled' | 'timeout', code?: string, message?: string): void {
    if (terminal.has(task.record.status)) return;
    if (task.record.result && typeof (task.record.result as Record<string, unknown>).error === 'string') {
      (task.record.result as Record<string, unknown>).error = redactDiagnostic((task.record.result as { error: string }).error);
    }
    // A termination request may arrive while the task is being archived.
    ({ status, code, message } = this.computeTerminalOutcome(task, status, code, message));
    const execution = task.record.execution;
    if (!(this.pendingSnapshots && status === 'completed') && execution?.provider === 'opencode' && task.record.effort !== undefined) {
      const receipt = typeof task.record.result === 'object' && task.record.result !== null && !Array.isArray(task.record.result)
        ? task.record.result as Record<string, unknown> : undefined;
      const effort = task.pendingOpenCodeEffort;
      if (status === 'completed' && effort !== undefined && task.record.processCleanup?.verified === true && receipt) {
        task.record.execution = { ...execution, observed: { ...execution.observed, effort } };
        task.record.result = { ...receipt, effectiveEffort: effort, effortVerification: 'confirmed' };
      } else {
        delete execution.observed.effort;
        if (receipt) {
          delete receipt.effectiveEffort;
          if (receipt.effortVerification === 'confirmed') delete receipt.effortVerification;
        }
      }
      delete task.pendingOpenCodeEffort;
    }
    // The checkpoint is local to this publication, not inherited by any later turn.
    // It precedes the terminal event but follows verification, archiving and cancellation.
    if (!this.pendingSnapshots && status === 'completed' && hasCompletionEvidence(task.record)) {
      this.persist(task.record.taskId, true);
    }
    task.record.status = status;
    task.record.completedAt = new Date().toISOString();
    if (code) task.record.error = { code, message: redactDiagnostic(message || code) };
    if (status !== 'completed') this.failPendingInbox(task.project ? this.lineageKey(task) : undefined, task, status === 'cancelled' ? 'cancelled' : 'failed', code ?? 'TASK_NOT_COMPLETED');
    const output = task.record.result as { response?: unknown; structured_output?: { summary?: unknown } } | undefined;
    const reported = typeof output?.structured_output?.summary === 'string' ? output.structured_output.summary : typeof output?.response === 'string' && output.response.trim() ? output.response : task.record.report?.data.summary;
    const hasPeerEnvelope = typeof reported === 'string' && reported.includes('<black-gravity-peer-message>');
    const text = hasPeerEnvelope ? 'Peer messages retained by the coordinator; inspect the referenced result for the final response.' : typeof reported === 'string' && reported.trim() ? reported.replace(/<black-gravity-message>[\s\S]*?<\/black-gravity-message>/g, '').trim() || 'Execution ended; inspect the referenced result.' : 'Execution ended with status ' + status + '; inspect the current verification and tests.';
    const source = !hasPeerEnvelope && status === 'completed' && typeof reported === 'string' && task.record.usageProvenance !== 'local-executor' ? 'agy-reported' : 'bridge';
    appendMessage(task.record, status === 'completed' ? 'final' : 'error', source,
      status === 'completed' ? text : (task.record.error?.code ?? status) + ': ' + (task.record.error?.message ?? text), resultReference(task.record));
    this.events.append(task.record.taskId, `task.${status}`, task.record.error || { exitCode: task.record.exitCode });
  }

  private unverifiedCleanupError(
    taskIds: readonly string[],
    reasons?: readonly { taskId: string; reason: ProcessCleanupReason }[],
  ): BridgeError {
    const unique = [...new Set(taskIds)];
    const details = reasons?.map(({ taskId, reason: { code, cause, elapsedMs } }) =>
      `${taskId}=${code}${cause === undefined ? '' : `/${cause}`}${elapsedMs === undefined ? '' : ` ${elapsedMs}ms`}`,
    ).join(', ');
    return new BridgeError(
      'PROCESS_CLEANUP_UNVERIFIED',
      `Processes started by task ${unique.join(', ')} may still be running; discard the task (black_gravity_discard) to release this copy` +
        (details ? ` [cleanup: ${details}]` : ''),
    );
  }

  private assertNoUnconfirmedUntrackedLaunch(copyDirectory: string): void {
    const copyKey = workspaceCopyLockPath(copyDirectory);
    const blockingTaskIds: string[] = [];
    for (const candidate of this.tasks.values()) {
      if (!candidate.record.discardedAt && candidate.project && this.projectKey(candidate.project) === copyKey && this.recordBlocksCleanup(candidate.record)) {
        blockingTaskIds.push(candidate.record.taskId);
      }
    }
    if (blockingTaskIds.length > 0) {
      throw this.unverifiedCleanupError(blockingTaskIds, blockingTaskIds.map(taskId => ({ taskId, reason: { code: 'untracked-launch' } })));
    }
  }

  private rebootCleanupProof(task: InternalTask): { start: string; currentBootId: string } | undefined {
    const { execution, processCleanup } = task.record;
    if (execution?.provider !== 'opencode' || processCleanup?.containment !== 'contained' ||
        processCleanup.verified !== false || this.isPendingProcessContainerCleanup(task)) return;
    const { start } = processCleanup;
    if (start === undefined) return;
    const currentBootId = this.cleanupBootId();
    if (currentBootId && launchEndedByReboot(start, { platform: this.cleanupPlatform, bootId: () => currentBootId })) {
      return { start, currentBootId };
    }
  }

  private matchesRebootCleanupEntry(entry: ProcessCleanupMarkerEntry, taskId: string, start: string): boolean {
    return entry.provider === 'opencode' && entry.containment === 'contained' &&
      entry.processContainerStorage === undefined && entry.taskId === taskId && entry.start === start;
  }

  private releaseCleanupAfterReboot(
    project: Pick<ProjectCopy, 'copyDirectory' | 'gitDirectory'>,
    options?: { lockHeld?: boolean; excludeTaskId?: string },
  ): void {
    if (this.cleanupPlatform !== 'linux') return;
    const rebooted = [...this.tasks.values()].flatMap(task => {
      if (task.record.taskId === options?.excludeTaskId || task.record.discardedAt || !terminal.has(task.record.status) ||
          !task.project || !this.sameCanonicalCopy(task.project, project)) return [];
      const proof = this.rebootCleanupProof(task);
      return proof ? [{ task, ...proof }] : [];
    });
    if (!rebooted.length || this.hasQuarantinedCopySibling(project)) return;

    const copyLock = this.projectLock(project);
    let releaseCopy: (() => void) | undefined;
    try {
      if (!options?.lockHeld) {
        if (this.isProjectBusy(project) || this.hasLocalCopyLock(copyLock)) return;
        releaseCopy = this.state.acquire(copyLock);
      }
      let marker: ProcessCleanupMarker | undefined;
      try {
        assertNoLinkAncestrySync(project.gitDirectory, this.config.stateDirectory);
        marker = readProcessCleanupMarkerSync(project);
      } catch {
        return; // Leave unreadable markers to the caller's cleanup guard.
      }
      const entries = marker?.entries ?? [];
      for (const { task, start, currentBootId } of rebooted) {
        const { taskId } = task.record;
        const releaseSnapshot = this.lockTaskSnapshots([taskId], true);
        if (!releaseSnapshot) continue;
        try {
          if (!this.checkTaskWritable(task)) continue;
          const matching = new Set(entries.filter(entry => this.matchesRebootCleanupEntry(entry, taskId, start)));
          const otherLaunchIds = new Set(entries.filter(entry => !matching.has(entry)).map(entry => entry.launchId));
          const launchIds = [...matching].map(entry => entry.launchId).filter(id => !otherLaunchIds.has(id));
          // If snapshot publication fails, the unverified record is still eligible on retry.
          if (launchIds.length) removeProcessCleanupMarkerEntriesSync(project, launchIds);
          this.recordVerifiedCleanup(taskId, { recordedBootId: start.split(':', 1)[0]!, currentBootId });
        } finally { releaseSnapshot(); }
      }
    } catch (error) {
      if (!(error instanceof StateLockContention || error instanceof StateLockUnverified)) throw error;
    } finally { releaseCopy?.(); }
  }

  private async confirmRootCleanupForRelease(
    project: Pick<ProjectCopy, 'copyDirectory' | 'gitDirectory'>,
    options?: { excludeTaskId?: string },
  ): Promise<{ confirmed: true } | { confirmed: false; blockingTaskIds: string[] }> {
    this.releaseCleanupAfterReboot(project, { lockHeld: true, excludeTaskId: options?.excludeTaskId });
    let marker: ProcessCleanupMarker | undefined;
    try {
      marker = readProcessCleanupMarkerSync(project);
    } catch {
      return { confirmed: false, blockingTaskIds: ['unknown'] };
    }
    const unconfirmedTasks = [...this.tasks.values()].filter(candidate =>
      candidate.record.taskId !== options?.excludeTaskId &&
      !candidate.record.discardedAt &&
      candidate.project &&
      this.sameCanonicalCopy(candidate.project, project) &&
      candidate.record.processCleanup?.verified === false,
    );
    const nonTrackedTasks = unconfirmedTasks.filter(candidate => this.recordContainment(candidate.record) !== 'tracked');
    const foreignTasks = unconfirmedTasks.filter(candidate => !this.checkTaskWritable(candidate));
    if (nonTrackedTasks.length || foreignTasks.length) {
      return {
        confirmed: false,
        blockingTaskIds: [
          ...nonTrackedTasks.map(candidate => candidate.record.taskId),
          ...foreignTasks.map(candidate => candidate.record.taskId),
        ],
      };
    }
    if (marker && marker.entries.length > 0) {
      const blocked = await this.reconcileTrackedCleanupEntries(project, marker);
      if (blocked.length) return { confirmed: false, blockingTaskIds: blocked.map(item => item.taskId) };
    }
    const stillUnconfirmed = unconfirmedTasks.filter(candidate =>
      candidate.record.processCleanup?.verified === false &&
      this.tasks.get(candidate.record.taskId)?.record.processCleanup?.verified !== true);
    const failedRecordIds: string[] = [];
    const verifiedRecords: InternalTask[] = [];
    for (const candidate of stillUnconfirmed) {
      if (this.isPendingProcessContainerCleanup(candidate)) {
        failedRecordIds.push(candidate.record.taskId);
        continue;
      }
      const cleanup = candidate.record.processCleanup!;
      const retry = await reconcileLaunchIdentity({
        pid: candidate.record.pid,
        start: cleanup.start,
        spawnedAt: Date.parse(cleanup.spawnedAt),
        processGroup: process.platform !== 'win32',
      });
      if (retry.verified) {
        verifiedRecords.push(candidate);
      } else {
        failedRecordIds.push(candidate.record.taskId);
      }
    }
    if (failedRecordIds.length > 0) {
      return { confirmed: false, blockingTaskIds: failedRecordIds };
    }
    const verifiedIds = verifiedRecords.map(candidate => candidate.record.taskId);
    const release = this.lockTaskSnapshots(verifiedIds, true);
    if (!release) return { confirmed: false, blockingTaskIds: verifiedIds };
    try {
      for (const candidate of verifiedRecords) if (!this.checkTaskWritable(candidate)) failedRecordIds.push(candidate.record.taskId);
      if (failedRecordIds.length) return { confirmed: false, blockingTaskIds: failedRecordIds };
      for (const taskId of verifiedIds) this.recordVerifiedCleanup(taskId);
    } finally { release(); }
    return { confirmed: true };
  }

  private async archiveTaskBeforeTerminal(
    task: InternalTask,
    status: 'completed' | 'failed' | 'cancelled' | 'timeout',
    errorCode?: string,
  ): Promise<void> {
    task.archiveAttempted = true;
    const project = task.project;
    if (!project?.workspaceStateDirectory || task.record.discardedAt) return;
    if (!task.workspacePrepared || !task.releaseProject) return;
    if (!this.statusRequiresCheckpointArchive(project, task.record, status, errorCode)) return;
    if (task.record.processCleanup?.verified === false) return;
    const metaFile = path.join(path.dirname(project.copyDirectory), WORKSPACE_META_FILE_NAME);
    let meta: WorkspaceMetadata | undefined;
    try {
      meta = readWorkspaceMetadata(metaFile);
    } catch {
      return;
    }
    if (
      !meta ||
      meta.currentTaskId !== task.record.taskId ||
      copyIdentity(meta.sourceDirectory) !== copyIdentity(project.sourceDirectory) ||
      (meta.currentLineageId && project.lineageId && meta.currentLineageId !== project.lineageId) ||
      meta.fencedAt !== undefined ||
      meta.fencedReason !== undefined
    ) {
      return;
    }
    try {
      const marker = readProcessCleanupMarkerSync(project);
      if (marker && marker.entries.length > 0) return;
    } catch {
      return;
    }
    try {
      if (await readLineEndingConversionsMarker(project)) return;
    } catch {
      return;
    }
    try {
      const manifest = await archiveTaskCheckpoint({
        stateDirectory: this.config.stateDirectory,
        taskId: task.record.taskId,
        lineageId: project.lineageId ?? randomUUID(),
        mode: task.record.mode ?? 'write',
        project,
        limits: this.config,
        artifacts: task.record.artifacts,
      });
      project.archivedAt = manifest.archivedAt;
      project.archiveSha256 = manifest.manifestSha256;
    } catch {
      // Leave archiveSha256 unset; task remains an unarchived occupant so security tamper checks and reuse fences remain intact.
    }
  }

  private async recoverInterruptedCheckpointUnderLock(task: InternalTask): Promise<VerifiedTaskArchive> {
    this.assertTaskWritable(task);
    if (task.record.mode === 'read-only') {
      throw new BridgeError('READ_ONLY_COPY_UNVERIFIED', 'Cannot verify an interrupted read-only turn without its pre-execution snapshot');
    }
    const project = task.project;
    if (
      task.record.status !== 'failed' ||
      task.record.error?.code !== 'SERVER_RESTARTED' ||
      !project?.workspaceStateDirectory ||
      task.record.discardedAt ||
      task.record.integratedAt ||
      project.archivedAt ||
      project.archiveSha256
    ) {
      throw new BridgeError('CHECKPOINT_UNAVAILABLE', `Task ${task.record.taskId} is not eligible for first-time interrupted checkpoint recovery`);
    }
    if (hasTaskArchive(this.config.stateDirectory, task.record.taskId) || existsSync(archiveDirectoryFor(this.config.stateDirectory, task.record.taskId))) {
      throw new BridgeError('ARCHIVE_VERIFICATION_FAILED', `Existing archive path for interrupted task ${task.record.taskId} cannot be recreated`);
    }
    const canonical = this.liveWorkspacePaths(task.record.workingDirectory);
    if (
      copyIdentity(canonical.copyDirectory) !== copyIdentity(project.copyDirectory) ||
      copyIdentity(canonical.gitDirectory) !== copyIdentity(project.gitDirectory) ||
      !workspaceDirectoryPresent(canonical.copyDirectory, canonical.stateDirectory) ||
      !workspaceDirectoryPresent(canonical.gitDirectory, canonical.stateDirectory)
    ) {
      throw new BridgeError('CHECKPOINT_INVALID', `Interrupted task ${task.record.taskId} workspace path mismatch`);
    }
    if (this.hasQuarantinedCopySibling(canonical)) {
      throw new BridgeError('TASK_NOT_READY', 'Another snapshot of this copy is quarantined');
    }
    await this.assertNoPendingMcpCustody(project.copyDirectory, project.executionStateDirectory);
    const hasNonTerminal = [...this.tasks.values()].some(
      other =>
        other.record.taskId !== task.record.taskId &&
        !other.record.discardedAt &&
        other.project &&
        this.sameCanonicalCopy(other.project, canonical) &&
        !terminal.has(other.record.status),
    );
    if (hasNonTerminal) {
      throw new BridgeError('TASK_NOT_READY', 'Wait for all operations on this copy to finish');
    }
    assertNoLinkAncestrySync(canonical.metadataPath, canonical.stateDirectory);
    const meta = readWorkspaceMetadata(canonical.metadataPath);
    if (
      !meta ||
      meta.currentTaskId !== task.record.taskId ||
      meta.sourceDirectory !== project.sourceDirectory ||
      (meta.currentLineageId && project.lineageId && meta.currentLineageId !== project.lineageId)
    ) {
      throw new BridgeError('CHECKPOINT_INVALID', `Workspace bytes do not positively belong to interrupted task ${task.record.taskId}`);
    }
    const cleanup = await this.confirmRootCleanupForRelease(canonical);
    if (!cleanup.confirmed) {
      throw this.unverifiedCleanupError(cleanup.blockingTaskIds);
    }
    await this.verifyOpenCodeWriteCopy(task);
    const postMarker = readProcessCleanupMarkerSync(project);
    if (postMarker && postMarker.entries.length > 0) {
      throw this.unverifiedCleanupError(postMarker.entries.map(entry => entry.taskId));
    }
    const releaseSnapshot = this.lockTaskSnapshot(task.record.taskId, false)!;
    try {
      this.assertTaskWritable(task);
      const conversions = await readLineEndingConversionsMarker(project);
      if (conversions) {
        if (conversions.taskId !== task.record.taskId) {
          throw new BridgeError('LINE_ENDINGS_UNRESTORED', 'Unrestored line endings belong to a different task');
        }
        await this.restoreLineEndings(task);
      }
      const manifest = await archiveTaskCheckpoint({
        stateDirectory: this.config.stateDirectory,
        taskId: task.record.taskId,
        lineageId: project.lineageId ?? meta.currentLineageId ?? randomUUID(),
        mode: task.record.mode ?? 'write',
        project,
        limits: this.config,
        artifacts: task.record.artifacts,
        verifyBaselineMap: true,
        requireFreshArchive: true,
      });
      const verified = await loadVerifiedTaskArchive(this.config.stateDirectory, task.record.taskId, {
        expectedManifestSha256: manifest.manifestSha256,
        verifyAllBlobs: true,
      });
      project.archivedAt = manifest.archivedAt;
      project.archiveSha256 = manifest.manifestSha256;
      this.persist(task.record.taskId);
      return verified;
    } finally { releaseSnapshot(); }
  }

  private liveWorkspacePaths(workingDirectory: string) {
    const named = canonicalWorkspacePaths(this.config.stateDirectory, workingDirectory);
    const legacyCopy = legacyWorkspaceCopyPath(named.copyDirectory);
    const legacyExists = workspaceDirectoryPresent(legacyCopy, named.stateDirectory);
    if (legacyExists && workspaceDirectoryPresent(named.copyDirectory, named.stateDirectory)) {
      throw new BridgeError('TASK_NOT_READY', 'Both fixed copy layouts exist; refusing to reuse the workspace');
    }
    return legacyExists ? { ...named, copyDirectory: legacyCopy } : named;
  }

  private async ensureRootReadyForReuse(
    workingDirectory: string,
    options: { excludeTaskId?: string; allowUnarchivedOccupantTaskId?: string; lockHeld: boolean },
  ): Promise<void> {
    const canonical = this.liveWorkspacePaths(workingDirectory);
    this.assertNoOpenCodeDamage(canonical);
    if (this.hasQuarantinedCopySibling(canonical)) {
      throw new BridgeError('TASK_NOT_READY', 'Another snapshot of this copy is quarantined');
    }
    const hasNonTerminal = [...this.tasks.values()].some(
      task =>
        task.record.taskId !== options.excludeTaskId &&
        !task.record.discardedAt &&
        task.project &&
        this.sameCanonicalCopy(task.project, canonical) &&
        !terminal.has(task.record.status),
    );
    if (hasNonTerminal) {
      throw new BridgeError('TASK_NOT_READY', 'Wait for all operations on this copy to finish');
    }
    const workspaceExists = existsSync(canonical.gitDirectory) || existsSync(canonical.copyDirectory);
    const rootTasks = [...this.tasks.values()].filter(
      task =>
        task.record.taskId !== options.excludeTaskId &&
        !task.record.discardedAt &&
        task.project &&
        this.sameCanonicalCopy(task.project, canonical),
    );
    await this.assertNoPendingMcpCustody(canonical.copyDirectory);
    let meta: WorkspaceMetadata | undefined;
    if (workspaceExists || rootTasks.length > 0) {
      if (existsSync(canonical.gitDirectory)) {
        await checkFenceMarker(canonical);
      }
      const cleanup = await this.confirmRootCleanupForRelease(canonical, { excludeTaskId: options.excludeTaskId });
      if (!cleanup.confirmed) {
        throw this.unverifiedCleanupError(cleanup.blockingTaskIds);
      }
      await this.verifyRetainedOpenCodeWrite(canonical);
      meta = readWorkspaceMetadata(canonical.metadataPath);
      if (existsSync(canonical.gitDirectory)) {
        const conversions = await readLineEndingConversionsMarker(canonical);
        const recoverableOwner = conversions
          ? rootTasks.find(candidate =>
              candidate.record.taskId === conversions.taskId &&
              candidate.record.taskId === meta?.currentTaskId &&
              candidate.record.status === 'failed' &&
              candidate.record.error?.code === 'SERVER_RESTARTED' &&
              !candidate.project?.archivedAt &&
              !candidate.project?.archiveSha256)
          : undefined;
        if (conversions && !recoverableOwner) {
          throw new BridgeError('LINE_ENDINGS_UNRESTORED', 'A previous run left files converted to LF; confirm its processes ended before starting another');
        }
      }
    }
    meta ??= readWorkspaceMetadata(canonical.metadataPath);
    for (const candidate of rootTasks) {
      if (
        candidate.record.taskId === meta?.currentTaskId &&
        candidate.record.error?.code &&
        TAMPER_ERROR_CODES.has(candidate.record.error.code)
      ) {
        throw new BridgeError(
          'TASK_NOT_READY',
          `Previous task ${candidate.record.taskId} on this workspace failed integrity verification (${candidate.record.error.code}); inspect or discard it before starting new work`,
        );
      }
      if (!this.requiresCheckpointArchive(candidate)) continue;
      const isExemptLiveOccupant = Boolean(
        options.allowUnarchivedOccupantTaskId &&
        candidate.record.taskId === options.allowUnarchivedOccupantTaskId &&
        copyIdentity(candidate.project!.copyDirectory) === copyIdentity(canonical.copyDirectory) &&
        meta?.currentTaskId === candidate.record.taskId &&
        copyIdentity(meta.sourceDirectory) === copyIdentity(workingDirectory) &&
        (!meta.currentLineageId || !candidate.project?.lineageId || meta.currentLineageId === candidate.project.lineageId),
      );
      if (!candidate.project?.archiveSha256) {
        if (isExemptLiveOccupant) {
          continue;
        }
        if (
          candidate.record.status === 'failed' &&
          candidate.record.error?.code === 'SERVER_RESTARTED' &&
          !candidate.project?.archivedAt &&
          this.isCurrentOccupant(candidate)
        ) {
          await this.recoverInterruptedCheckpointUnderLock(candidate);
        } else {
          throw new BridgeError(
            'TASK_NOT_READY',
            `Previous task ${candidate.record.taskId} on this workspace has an unarchived checkpoint; inspect or discard it before starting new work`,
          );
        }
      }
      const mustVerify = candidate.record.taskId === meta?.currentTaskId ||
        (!meta?.currentTaskId && existsSync(canonical.copyDirectory) && candidate === rootTasks.at(-1));
      if (mustVerify) {
        try {
          await this.loadArchiveForTask(candidate);
        } catch {
          throw new BridgeError(
            'ARCHIVE_VERIFICATION_FAILED',
            `Required checkpoint archive for task ${candidate.record.taskId} is missing or failed integrity verification; workspace was not modified`,
          );
        }
      }
    }
    if (existsSync(canonical.gitDirectory) && await readLineEndingConversionsMarker(canonical)) {
      throw new BridgeError('LINE_ENDINGS_UNRESTORED', 'A previous run left files converted to LF; confirm its processes ended before starting another');
    }
  }

  private recordVerifiedCleanup(taskId: string, reboot?: { recordedBootId: string; currentBootId: string }): void {
    const task = this.tasks.get(taskId);
    const cleanup = task?.record.processCleanup;
    if (task && cleanup?.verified === false) {
      if (this.isPendingProcessContainerCleanup(task)) delete task.options.processContainerSpawnedAt;
      task.record.processCleanup = { ...cleanup, verified: true, checkedAt: new Date().toISOString(), remaining: 0 };
      const { events, cursor } = this.events.snapshot(taskId);
      const preserve = terminal.has(task.record.status) && !this.preservingTaskEvents.has(taskId);
      if (preserve) this.preservingTaskEvents.add(taskId);
      try {
        if (reboot) this.events.append(taskId, 'process.cleanup', { verified: true, reason: 'boot-id-changed', ...reboot });
        else this.persist(taskId);
      } catch (error) {
        task.record.processCleanup = cleanup;
        if (reboot) this.events.restore(taskId, events, cursor);
        throw error;
      } finally {
        if (preserve) this.preservingTaskEvents.delete(taskId);
      }
    }
  }

  private async reconcileTrackedCleanupEntries(
    project: Pick<ProjectCopy, 'copyDirectory' | 'gitDirectory'>,
    marker: ProcessCleanupMarker,
  ): Promise<{ taskId: string; reason: ProcessCleanupReason }[]> {
    const untrackedEntries = this.untrackedCleanupEntries(marker);
    if (untrackedEntries.length) return untrackedEntries;
    const taskIds = [...new Set(marker.entries.map(entry => entry.taskId))];
    const owners = new Map<string, TaskOwner | undefined>();
    for (const taskId of taskIds) {
      const owner = this.state.readTaskOwner(taskId);
      if (owner && !this.canWriteOwner(owner)) return [{ taskId, reason: { code: 'foreign-owner' } }];
      owners.set(taskId, owner);
    }
    const blocked: { taskId: string; reason: ProcessCleanupReason }[] = [];
    for (const entry of marker.entries) {
      const launch = {
        pid: entry.pid,
        start: entry.start,
        spawnedAt: Date.parse(entry.spawnedAt),
        processGroup: process.platform !== 'win32',
      };
      let reason: ProcessCleanupReason | undefined;
      if (entry.provider !== 'windows-processcontainer') {
        const cleanup = await reconcileLaunchIdentity(launch);
        if (!cleanup.verified) reason = cleanup.reason ?? { code: 'listing-failed', cause: 'other' };
      } else if (entry.processContainerStorage === undefined) {
        reason = { code: 'processcontainer-storage-missing' };
      } else {
        try {
          if (!await recoverProcessContainer(launch, this.config.stateDirectory, entry.processContainerStorage)) {
            reason = { code: 'processcontainer-unconfirmed', cause: 'not-ended' };
          }
        } catch {
          reason = { code: 'processcontainer-unconfirmed', cause: 'error' };
        }
      }
      if (reason) blocked.push({ taskId: entry.taskId, reason });
    }
    if (blocked.length) return blocked;
    const release = this.lockTaskSnapshots(taskIds, true);
    if (!release) return taskIds.map(taskId => ({ taskId, reason: { code: 'snapshot-lock-unavailable' } }));
    try {
      for (const taskId of taskIds) {
        const expected = owners.get(taskId);
        const current = this.state.readTaskOwner(taskId);
        if (current ? !expected || !sameTaskOwner(expected, current) || !this.canWriteOwner(current) : expected !== undefined) {
          return [{ taskId, reason: { code: 'owner-changed' } }];
        }
        const task = this.tasks.get(taskId);
        if (task?.record.processCleanup?.verified === false && !this.checkTaskWritable(task)) {
          return [{ taskId, reason: { code: 'task-not-writable' } }];
        }
      }
      for (const taskId of taskIds) this.recordVerifiedCleanup(taskId);
      removeProcessCleanupMarkerEntriesSync(project, marker.entries.map(entry => entry.launchId));
      return [];
    } finally { release(); }
  }

  private untrackedCleanupEntries(marker: ProcessCleanupMarker): { taskId: string; reason: ProcessCleanupReason }[] {
    return marker.entries.filter(entry => this.entryContainment(entry) !== 'tracked')
      .map(({ taskId }) => ({ taskId, reason: { code: 'untracked-entry' } }));
  }

  private async assertCopyCleanupConfirmed(
    project: ProjectCopy,
    options?: { excludeTaskId?: string; lockHeld?: boolean; allowMissingCopy?: boolean },
  ): Promise<void> {
    if (!options?.allowMissingCopy) {
      try {
        await assertManagedCopyPresent(project);
      } catch (error) {
        const task = this.preparingCopies.get(project);
        if (error instanceof ManagedCopyMissingError && task?.owned && task.project === project && !task.workspacePrepared &&
            (task.record.status === 'queued' || task.record.status === 'starting')) {
          throw new BridgeError('COPY_PREPARING', 'The isolated copy of this task is still being prepared; retry after preparation finishes.');
        }
        throw error;
      }
    }
    if (this.hasQuarantinedCopySibling(project)) {
      throw new BridgeError('TASK_NOT_READY', 'Another snapshot of this copy is quarantined');
    }
    this.releaseCleanupAfterReboot(project, options);
    this.assertNoUnconfirmedUntrackedLaunch(project.copyDirectory);
    const marker = readProcessCleanupMarkerSync(project);
    if (!marker || marker.entries.length === 0) return;

    const untrackedEntries = this.untrackedCleanupEntries(marker);
    if (untrackedEntries.length > 0) {
      throw this.unverifiedCleanupError(untrackedEntries.map(entry => entry.taskId), untrackedEntries);
    }

    const copyKey = this.projectKey(project);
    const hasNonTerminal = [...this.tasks.values()].some(
      task =>
        task.project &&
        this.projectKey(task.project) === copyKey &&
        task.record.taskId !== options?.excludeTaskId &&
        !terminal.has(task.record.status),
    );
    if ((!options?.lockHeld && this.isProjectBusy(project)) || hasNonTerminal) {
      throw new BridgeError('TASK_NOT_READY', 'Wait for all operations on this copy to finish');
    }

    let release: (() => void) | undefined;
    if (!options?.lockHeld) this.busyProjects.add(copyKey);
    try {
      if (!options?.lockHeld) release = this.state.acquire(this.projectLock(project));
      const freshMarker = options?.lockHeld ? marker : readProcessCleanupMarkerSync(project);
      if (!freshMarker || freshMarker.entries.length === 0) return;
      const blocked = await this.reconcileTrackedCleanupEntries(project, freshMarker);
      if (blocked.length) throw this.unverifiedCleanupError(blocked.map(item => item.taskId), blocked);
    } finally {
      release?.();
      if (!options?.lockHeld) this.busyProjects.delete(copyKey);
    }
  }

  // A copy whose processes may still run cannot be reused; another observation may confirm they ended.
  private async assertProcessesReconciled(record: TaskRecord): Promise<void> {
    const existing = this.tasks.get(record.taskId);
    const processContainerCleanup = this.isPendingProcessContainerCleanup(existing, record);
    const fencedArchived = existing ? await this.hasVerifiedFencedFailedPrepArchive(existing) : false;
    if (existing?.project) {
      this.assertNoOpenCodeDamage(existing.project);
      await this.assertCopyCleanupConfirmed(existing.project, {
        ...(fencedArchived ? { allowMissingCopy: true } : {}),
      });
    } else if (record.copyDirectory) {
      this.assertNoUnconfirmedUntrackedLaunch(record.copyDirectory);
    }
    if (record.processCleanup?.verified === false && processContainerCleanup) {
      const cleanup = this.tasks.get(record.taskId)?.record.processCleanup;
      if (cleanup?.verified !== true || cleanup.spawnedAt !== record.processCleanup.spawnedAt) throw this.unverifiedCleanupError([record.taskId]);
      record.processCleanup = cleanup;
    }
    const cleanup = record.processCleanup;
    if (!cleanup) return;
    if (!cleanup.verified) {
      if (this.recordContainment(record) !== 'tracked') {
        throw this.unverifiedCleanupError([record.taskId]);
      }
      if (existing) this.assertTaskWritable(existing);
      const retry = await reconcileLaunchIdentity({
        pid: record.pid,
        start: cleanup.start,
        spawnedAt: Date.parse(cleanup.spawnedAt),
        processGroup: process.platform !== 'win32',
      });
      const verified = { ...cleanup, verified: retry.verified, checkedAt: new Date().toISOString(), remaining: retry.remaining.length };
      if (!retry.verified) {
        record.processCleanup = verified;
        throw this.unverifiedCleanupError([record.taskId]);
      }
      if (existing) this.writeTaskRecord(existing, current => {
        current.record.processCleanup = verified;
        this.persist(record.taskId);
      });
      record.processCleanup = verified;
    }
    // Only this task's own launch, whose cleanup is now confirmed, can release the files it converted. Every write of the
    // conversion record happens under the copy's lock, so ownership is checked again while holding it.
    const task = this.tasks.get(record.taskId);
    const project = task?.project;
    if (!project) return;
    if (this.hasQuarantinedCopySibling(project)) {
      throw new BridgeError('TASK_NOT_READY', 'Another snapshot of this copy is quarantined');
    }
    const lineEndings = fencedArchived
      ? (existsSync(project.gitDirectory) ? await readLineEndingConversionsMarker(project) : undefined)
      : await readLineEndingConversions(project);
    if (lineEndings?.taskId !== record.taskId) return;
    const copyKey = this.projectKey(project);
    if (this.busyProjects.has(copyKey) || [...this.tasks.values()].some(other => other.project && this.sameCanonicalCopy(other.project, project) && !terminal.has(other.record.status))) {
      throw new BridgeError('TASK_NOT_READY', 'Wait for all operations on this copy to finish');
    }
    this.busyProjects.add(copyKey);
    let release: (() => void) | undefined;
    try {
      release = this.state.acquire(this.projectLock(project));
      if (this.hasQuarantinedCopySibling(project)) {
        throw new BridgeError('TASK_NOT_READY', 'Another snapshot of this copy is quarantined');
      }
      if ((await readLineEndingConversions(project))?.taskId === record.taskId) {
        const releaseSnapshot = this.lockTaskSnapshot(record.taskId, false)!;
        try {
          this.assertTaskWritable(task!);
          await this.restoreLineEndings(task!);
        } finally { releaseSnapshot(); }
      }
    } finally { release?.(); this.busyProjects.delete(copyKey); }
  }

  // The CLI's edit tool matches text exactly and fails on CRLF, so pure CRLF files run as LF. The list is recorded with the
  // copy before the first rewrite; until the files regain their exact bytes, the copy refuses to be previewed, tested, forked or integrated.
  private async prepareLfCopy(task: InternalTask, convert: boolean): Promise<{ styles: Map<string, LineEndingStyle>; boms: Set<string> }> {
    const project = task.project!;
    if (await readLineEndingConversions(project)) throw new BridgeError('LINE_ENDINGS_UNRESTORED', 'A previous run left files converted to LF; confirm its processes ended before starting another');
    const editable = await editableCopyFiles(project, this.config);
    await assertTextIsUtf8(project, editable);
    const { styles, boms, conversions } = await planLineEndings(project.copyDirectory, editable);
    // The cleanup on record must describe this launch, never an earlier one; it is persisted before any file changes.
    task.record.processCleanup = undefined;
    this.persist(task.record.taskId);
    try {
      if (convert && conversions.length) {
        await writeLineEndingConversions(project, { taskId: task.record.taskId, files: conversions, existingBefore: await listCopyFiles(project.copyDirectory) });
        const converted = await convertCrlfToLf(project.copyDirectory, conversions);
        this.events.append(task.record.taskId, 'copy.line-endings-converted', { files: converted.length });
      }
      if (task.termination) throw new BridgeError('TASK_TERMINATED', 'The task was stopped before the CLI started');
      return { styles, boms };
    } catch (error) {
      // No process was started, so restoring is safe; if it fails, the record stays and keeps blocking every read of the copy.
      await this.restoreLineEndings(task).catch(() => undefined);
      throw error;
    }
  }

  private async restoreLineEndings(task: InternalTask): Promise<void> {
    const project = task.project!;
    const converted = await readLineEndingConversions(project);
    if (!converted) return;
    const restored = await restoreCrlfLineEndings(project.copyDirectory, converted.files, converted.existingBefore);
    await clearLineEndingConversions(project);
    this.events.append(task.record.taskId, 'copy.line-endings-restored', { files: converted.files.length, rewritten: restored.length });
  }

  // CLI editing tools may change line endings or drop a BOM; each edited file regains the style and the BOM it had before the
  // run. Files are rewritten only after every process of the run is confirmed gone, so nothing can swap directories mid-write.
  private async normalizeEditedFiles(task: InternalTask, styles: ReadonlyMap<string, LineEndingStyle>, boms: ReadonlySet<string>): Promise<void> {
    if (!task.record.processCleanup?.verified) return;
    const project = task.project!;
    const preview = await previewProjectCopy(project, this.config);
    const paths = preview.fileSummaries.filter(file => file.binary === false && file.status !== 'D').map(file => file.path);
    const normalized = await normalizeEditedLineEndings(project.copyDirectory, paths, async relative => styles.get(relative));
    if (normalized.length > 0) this.events.append(task.record.taskId, 'patch.line-endings-normalized', { paths: normalized });
    const restored = await restoreByteOrderMarks(project.copyDirectory, paths, boms);
    if (restored.length > 0) this.events.append(task.record.taskId, 'patch.bom-restored', { paths: restored });
    if (normalized.length > 0 || restored.length > 0) await previewProjectCopy(project, this.config);
  }

  private terminate(child: ChildProcessWithoutNullStreams): void {
    terminateSubprocess(child);
  }
}
