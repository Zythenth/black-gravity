import type { TaskStatus, RunOptions, TaskRecord, DeniedReads } from './types.js';
import type { TaskRole, Effort } from './roles.js';
import type { BridgeMessage } from './messages.js';
import type { CraftLoad } from './craft.js';

export type CapabilitySupport = 'supported' | 'unsupported' | 'unknown';
export type ExecutionCapability =
  | 'read' | 'write' | 'sandbox' | 'network' | 'skills' | 'resources'
  | 'structuredOutput' | 'cancel' | 'resume' | 'observableUsage' | 'modelList';
export type ExecutionCapabilities = Readonly<Partial<Record<ExecutionCapability, CapabilitySupport>>>;

// contained: the kernel proves every process of the launch ended (PID namespace).
// tracked: every process of the executor stays within reach of identity reconciliation (PID plus start time).
// none: the executor may leave processes outside tracking, or records no identity.
export type ProcessContainment = 'contained' | 'tracked' | 'none';
export const PROCESS_CONTAINMENT_LEVELS: readonly ProcessContainment[] = ['contained', 'tracked', 'none'];
export interface ProcessLaunch { readonly containment: ProcessContainment; readonly start?: string }

export function isCapabilitySupported(capabilities: ExecutionCapabilities, key: ExecutionCapability): boolean {
  return Object.hasOwn(capabilities, key) && capabilities[key] === 'supported';
}

export interface ExecutionAdapterIdentity {
  readonly id: string;
  readonly provider: string;
  readonly version: string;
}

export interface ExecutionIdentity {
  provider: string;
  adapterId: string;
  adapterVersion: string;
  requested: {
    model: string | null;
    effort: Effort | null;
  };
  observed: {
    model: string | null;
    status: 'observed' | 'not-observable';
    effort?: Effort;
  };
}

export interface ExecutionRequest {
  readonly taskId: string;
  readonly prompt: string;
  readonly workingDirectory: string;
  readonly role: TaskRole;
  readonly model?: string | null;
  readonly effort?: Effort;
  readonly session?: { readonly id: string };
  readonly mode: 'write' | 'read-only';
  readonly outputSchema?: RunOptions['outputSchema'];
}

export type ExecutionHostMessage = Pick<BridgeMessage, 'text'> & {
  readonly kind: 'question' | 'blocker';
};

interface ExecutionResultFields {
  readonly taskId: string;
  readonly session?: { readonly id: string };
  readonly raw?: unknown;
  readonly usage?: unknown;
  // Local CLI transport evidence, not evidence that a model read or applied any file.
  readonly promptDelivery?: Readonly<NonNullable<CraftLoad['delivery']>>;
}

// Native statuses belong to adapters. NEEDS_HOST is an internal result, not a new durable TaskStatus.
export type ExecutionResult = ExecutionResultFields & (
  | { readonly status: Exclude<TaskStatus, 'completed' | 'failed' | 'cancelled' | 'timeout'> }
  | { readonly status: 'needs-host'; readonly message: ExecutionHostMessage }
  | { readonly status: 'completed'; readonly response: string; readonly structuredOutput?: unknown; readonly toolErrors?: DeniedReads }
  | { readonly status: 'failed' | 'cancelled' | 'timeout'; readonly error: NonNullable<TaskRecord['error']> }
);

export interface ExecutionModel {
  readonly id: string;
}

export interface ExecutionContext {
  readonly signal?: AbortSignal;
  // Adapters call it right before onProcessStarted to report the containment level (and start identity when known) of that launch.
  readonly onProcessLaunch?: (launch: ProcessLaunch) => void;
  readonly onProcessStarted?: (pid: number | undefined) => void;
  // Pass the launch PID when more than one subprocess can be active.
  readonly onProcessCleanup?: (cleanup: NonNullable<TaskRecord['processCleanup']>, pid?: number) => void;
}

export interface ExecutionAdapter {
  readonly identity: ExecutionAdapterIdentity;
  readonly capabilities: ExecutionCapabilities;
  readonly processContainment?: ProcessContainment;
  execute(request: ExecutionRequest, context?: ExecutionContext): Promise<ExecutionResult>;
  // Declares the model-listing capability for the new-model notice.
  listModels?(): Promise<readonly ExecutionModel[]>;
  // Checks synchronously whether the executor is locally available without starting a process.
  availability?(): { available: true } | { available: false; reason: string };
  version?(): Promise<string>;
}

export function declaredProcessContainment(adapter: Pick<ExecutionAdapter, 'processContainment'> | undefined): ProcessContainment {
  return adapter?.processContainment ?? 'none';
}

// This checks advertised support only. It grants no permissions and does not validate provider output.
export function assertExecutionCapabilities(request: ExecutionRequest, capabilities: ExecutionCapabilities): void {
  const required: ExecutionCapability[] = [request.mode === 'write' ? 'write' : 'read'];
  if (request.session) required.push('resume');
  if (request.outputSchema !== undefined) required.push('structuredOutput');
  for (const key of required) {
    if (!isCapabilitySupported(capabilities, key)) throw new TypeError('Execution capability unavailable: ' + key);
  }
}
