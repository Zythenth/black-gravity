import type { CraftLoad, CraftSelection } from './craft.js';
import type { PeerMessageInput, PeerOrigin, PeerContext } from './peer-messages.js';
import type { GroupAdmission, GroupAssignment } from './group-contract.js';
import type { MemorySnapshot, MemorySummary } from './project-memory.js';
import type { MemorySelection } from './memory-context.js';
import type { BridgeMessage, DeliveryMode } from './messages.js';
import type { ProvidedSkill, StagedSkill } from './skills.js';
import type { AcceptanceCriterion, VerificationRecord } from './verification.js';
import type { BridgeNativeTestRequest } from './native-tests.js';
import type { RoleReport, TaskRole, RoleDefinition, Effort } from './roles.js';
import type { UsageCounters, taskTokenUsage } from './usage.js';
import type { HandoffContext } from './handoff.js';
import type { Comparison } from './comparison.js';
import type { SandboxSelection } from './sandbox-policy.js';
import type { PortableNodeIdentity } from './portable-node.js';
import type { ArtifactReference } from './artifacts.js';
import type { AgentPolicySelection, ResolvedAgentPolicy } from './agent-policy.js';
import type { ExecutionIdentity, ProcessContainment } from './execution-contract.js';
import type { AgyProjectBinding } from './agy-projects.js';
import type { OpenCodeCredentialCheck } from './opencode-write-credentials.js';

export type { ArtifactReference } from './artifacts.js';

export const OPENCODE_WRITE_DATA_DIRECTORY = 'opencode-data';

export type TaskStatus = 'queued' | 'starting' | 'running' | 'streaming' | 'completed' | 'failed' | 'cancelled' | 'timeout';

export interface BridgeEvent {
  taskId: string;
  sequence: number;
  timestamp: string;
  type: string;
  data: unknown;
  raw?: unknown;
}

export interface DeniedRead {
  toolName: string;
  path?: string;
  reason: string;
}

export interface DeniedReads {
  total: number;
  items: DeniedRead[];
}

export interface TaskRecord {
  peerRequests?: PeerMessageInput[];
  peerRequestsTruncated?: boolean;
  group?: GroupAssignment;
  memory?: MemorySummary[];
  deliveryMode?: DeliveryMode;
  messages?: BridgeMessage[];
  messageCursor?: number;
  providedSkills?: readonly StagedSkill[];
  taskId: string;
  sessionId?: string;
  pid?: number;
  model?: string;
  effort?: Effort;
  execution?: ExecutionIdentity;
  agyProject?: AgyProjectBinding;
  prompt: string;
  workingDirectory: string;
  status: TaskStatus;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  exitCode?: number | null;
  error?: { code: string; message: string };
  usage?: unknown;
  result?: unknown;
  openCodeCredentialCheck?: OpenCodeCredentialCheck;
  copyDirectory?: string;
  includedFiles?: string[];
  integratedAt?: string;
  discardedAt?: string;
  mode?: 'write' | 'read-only';
  tests?: TestEvidence[];
  acceptanceCriteria?: AcceptanceCriterion[];
  verification?: VerificationRecord;
  role?: TaskRole;
  roleDefinition?: RoleDefinition;
  report?: RoleReport;
  usageIsResume?: boolean;
  usageBaseline?: UsageCounters;
  usageProvenance?: 'local-executor';
  lastObservedCliUsage?: UsageCounters;
  tokenUsage?: ReturnType<typeof taskTokenUsage>;
  handoff?: HandoffContext;
  comparison?: Comparison;
  continuationTaskId?: string;
  parentTaskId?: string;
  sourceMessage?: { taskId: string; messageId: string };
  inbox?: CallerInboxItem[];
  dispatching?: { messageId: string; continuationTaskId?: string; ownerId?: string };
  outputSchema?: Record<string, unknown>;
  artifactPaths?: string[];
  structuredResult?: { value: unknown; sha256: string };
  artifacts?: ArtifactReference[];
  agentPolicy?: ResolvedAgentPolicy;
  agentPolicyReceipt?: { sha256: string; decisionCount: number; deniedCount: number; deniedReadCount?: number };
  deniedReads?: DeniedReads;
  toolErrors?: DeniedReads;
  processCleanup?: { verified: boolean; spawnedAt: string; checkedAt: string; remaining: number; containment?: ProcessContainment; start?: string };
  craft?: { revision: string; manifestSha256: string; permanent: string[]; catalog: string[] };
  craftLoad?: CraftLoad;
}

export type CallerReceiptState = 'queued' | 'sent' | 'failed' | 'cancelled';

export interface CallerMessageReceipt {
  messageId: string;
  taskId: string;
  state: CallerReceiptState;
  continuationTaskId?: string;
  error?: { code: string; message: string };
}

export interface CallerInboxItem {
  peerOrigin?: PeerOrigin;
  messageId: string;
  taskId: string;
  text: string;
  receivedAt: string;
  receipt: CallerMessageReceipt;
}

export interface TestEvidence {
  command: string;
  exitCode: number;
  output: string;
  outputSha256?: string;
  outputOmitted?: true;
  inheritedFrom?: string;
  sha256: string;
  beforeSha256?: string;
  recordedAt: string;
  source: 'client-reported' | 'agy-tool' | 'windows-executor' | 'linux-executor';
  treeSha256?: string;
  beforeTreeSha256?: string;
  executionError?: string;
  truncated?: boolean;
  attempt?: number;
  testTaskId?: string;
  sandbox?: 'agy-native-requested' | import('./native-tests.js').LocalTestBackend;
  sandboxSelection?: SandboxSelection;
  sandboxPolicySha256?: string;
  portableNode?: PortableNodeIdentity;
  processContainer?: import('./windows-processcontainer.js').ProcessContainerReceipt;
}

export interface ResumeContext {
  hasConversation: boolean;
  previousTaskId: string;
  previousStatus: TaskStatus;
  knownCause?: string;
  doneFiles?: string[];
  remainingSummary?: string;
}

export interface RunOptions extends AgentPolicySelection {
  resumeContext?: ResumeContext;
  resumeFromTaskId?: string;
  parentCheckpointTaskId?: string;
  parentArchiveSha256?: string;
  handoffArchiveSha256?: string;
  peerContext?: PeerContext;
  peerOrigin?: PeerOrigin;
  groupAdmission?: GroupAdmission;
  group?: GroupAssignment;
  memory?: MemorySelection;
  memorySnapshots?: MemorySnapshot[];
  agentPolicy?: ResolvedAgentPolicy;
  deliveryMode?: DeliveryMode;
  skills?: readonly ProvidedSkill[];
  providedSkills?: readonly StagedSkill[];
  craft?: CraftSelection;
  roleDefinition?: RoleDefinition;
  comparison?: Comparison;
  contextTaskId?: string;
  expectedContextSha256?: string;
  decisions?: string[];
  handoff?: HandoffContext;
  role?: TaskRole;
  nativeTest?: BridgeNativeTestRequest;
  acceptanceCriteria?: AcceptanceCriterion[];
  prompt: string;
  provider?: string;
  model?: string | null;
  effort?: Effort;
  workingDirectory: string;
  sessionId?: string;
  timeoutSeconds?: number;
  isolateWorktree?: boolean;
  includePaths?: string[];
  mode?: 'write' | 'read-only';
  parentTaskId?: string;
  sourceMessage?: { taskId: string; messageId: string };
  outputSchema?: Record<string, unknown>;
  artifactPaths?: string[];
}

export class BridgeError extends Error {
  constructor(public readonly code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'BridgeError';
  }
}
