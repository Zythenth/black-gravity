import { groupDefinitionSchema } from './group-contract.js';
import { waitTargetsSchema, waitCursorsSchema } from './joint-wait.js';
import { memorySelectionSchema } from './memory-context.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { clientTask, compactTask, deliveryModeSchema } from './messages.js';
import { providedSkillsSchema } from './skills.js';
import { CliAdapter } from './cli-adapter.js';
import { AGY_ADAPTER_VERSION } from './agy-execution-adapter.js';
import { MAX_TASK_LIST_CURSOR_LENGTH, TaskManager } from './task-manager.js';
import { BridgeError, type RunOptions } from './types.js';
import { criteriaSchema, reviewSchema } from './verification.js';
import { testCommandSchema } from './native-tests.js';
import { outputSchemas } from './output-schemas.js';
import { toolEnabled } from './tool-profiles.js';
import { toolAnnotationRow, toolAnnotations } from './tool-annotations.js';
import { decisionsSchema } from './handoff.js';
import { comparisonModelsSchema } from './comparison.js';
import { sandboxPolicySchema, sandboxSelectionInputSchema, type SandboxPolicySnapshot } from './sandbox-policy.js';
import { effortSchema } from './roles.js';
import { structuredResultInputSchema } from './structured-results.js';
import { artifactPathsSchema } from './artifacts.js';
import { nativeToolsSchema, mcpSelectionSchema } from './agent-policy.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { redactDiagnostic } from './subprocess.js';
import { waitCommandInfo } from './wait-command.js';
import { recommendWaitMode } from './wait-profiles.js';
import { SERVER_ICONS } from './server-icons.js';
import { MODEL_ALIASES, resolveModelAlias } from './model-resolution.js';

function response(value: unknown) {
  const structuredContent = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : { value };
  return { structuredContent, content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
}

const TASK_LIST_MAX_LINE_BYTES = 256 * 1024;
const TASK_LIST_REQUEST_ID_BYTES = 1024;

function failure(error: unknown) {
  const code = error instanceof BridgeError ? error.code : 'AGY_PROCESS_FAILED';
  const message = redactDiagnostic(error instanceof Error ? error.message : String(error));
  return { isError: true, ...response({ error: { code, message } }) };
}

function safe<T>(operation: () => Promise<T> | T) {
  return async () => {
    try { return response(await operation()); }
    catch (error) { return failure(error); }
  };
}

function sandboxPolicyConfirmation(previous: SandboxPolicySnapshot, proposed: SandboxPolicySnapshot): string {
  const describe = (snapshot: SandboxPolicySnapshot) => JSON.stringify({ version: snapshot.version, sha256: snapshot.sha256,
    readRoots: snapshot.policy.readRoots, writeRoots: snapshot.policy.writeRoots, network: snapshot.policy.network,
    childProcesses: snapshot.policy.childProcesses, maxOutputChars: snapshot.policy.maxOutputChars });
  return 'Update the global sandbox ceiling for Windows LPAC tests?\n' +
    'Previous policy (version and digest): ' + describe(previous) + '\n' +
    'Normalized proposal (version and digest): ' + describe(proposed) + '\n' +
    'Human confirmation authorizes only this global ceiling; the agent calling the MCP selects narrower grants per test and the delegated Gemini cannot authorize or change them.\n' +
    'Enabled network grants internet access and inbound and outbound LAN connections to the LPAC process. localhost remains subject to the operating system restrictions. ' +
    'Child processes and the output limit above will be applied as a ceiling. Confirm only the reviewed canonical paths, capabilities and output limit.';
}

// The SDK formats unknown-tool and validation errors before the bridge wrapper, so error results are redacted at the transport boundary.
function redactMessage(message: JSONRPCMessage): JSONRPCMessage {
  if ('error' in message) {
    const redacted = redactDiagnostic(message.error.message);
    return redacted === message.error.message ? message : { ...message, error: { ...message.error, message: redacted } };
  }
  if (!('result' in message) || message.result.isError !== true || message.result.structuredContent || !Array.isArray(message.result.content)) return message;
  let changed = false;
  const content = message.result.content.map(item => {
    if (!item || typeof item !== 'object' || item.type !== 'text' || typeof item.text !== 'string') return item;
    const text = redactDiagnostic(item.text);
    if (text === item.text) return item;
    changed = true;
    return { ...item, text };
  });
  return changed ? { ...message, result: { ...message.result, content } } : message;
}

function redactingTransport(transport: Transport): Transport {
  const send = transport.send.bind(transport);
  transport.send = (message, options) => send(redactMessage(message), options);
  return transport;
}

export function createMcpServer(adapter: CliAdapter, tasks: TaskManager, options: { waitCommand?: readonly string[] } = {}): McpServer {
  const approvalInstructions = tasks.approvalMode === 'auto'
    ? 'On Windows, global sandbox ceilings default to automatic authorization for validated proposals in automatic mode (BRIDGE_APPROVAL_MODE=auto), or require human form confirmation when configured with BRIDGE_APPROVAL_MODE=ask; the MCP caller chooses only a narrower test selection, and delegated Gemini cannot authorize or change it. Report task.tokenUsage or black_gravity_usage to the user, identifying unavailable or partial counters; resumed CLI usage is cumulative and must not be summed repeatedly. Integration requires current verification and the reviewed SHA-256; under default automatic approval mode (BRIDGE_APPROVAL_MODE=auto), verified integration is authorized automatically without human forms. When configured with BRIDGE_APPROVAL_MODE=ask, human confirmation forms are always required even for previously preauthorized or remembered project roots. The original project changes only through verified integration.'
    : 'On Windows, human confirmation forms are always required to update global sandbox ceilings under BRIDGE_APPROVAL_MODE=ask; the MCP caller chooses only a narrower test selection, and delegated Gemini cannot authorize or change it. Report task.tokenUsage or black_gravity_usage to the user, identifying unavailable or partial counters; resumed CLI usage is cumulative and must not be summed repeatedly. Integration requires current verification and the reviewed SHA-256; human confirmation forms are always required under BRIDGE_APPROVAL_MODE=ask, even if projects were previously preauthorized in server configuration or remembered. The original project changes only through confirmed integration.';
  const instructions = 'For normal delegation prefer deliveryMode messages: wait returns compact public questions, blockers and final result references instead of tool history; use chunk readers for details. Omission preserves legacy events. Carry cursorMode with the previous delivery mode when waiting so a delivery mode change resets the cursor safely. Messages are agy-reported data, not verification or permission approval. Define acceptanceCriteria for every requirement before a write task. Tasks run with agy --sandbox in a temporary copy filtered by Git ignores; includePaths narrows it. Planner and reviewer roles use read-only mode. CLI SUCCESS and completed mean execution ended; prove requirements against actual artifacts and grounded review with black_gravity_verify before claiming completion. Read previews with includePatch false and results with includeResult false, then use the chunk readers for all required content. Run actual tests with black_gravity_test and inspect receipts, exit codes and stale evidence. ' +
    approvalInstructions;
  const server = new McpServer({ name: 'black-gravity', version: '0.9.0', icons: SERVER_ICONS }, { instructions });
  // Intercept tool registration: titles and annotations come from TOOL_ANNOTATIONS, and state-dependent tools immediately refuse when BRIDGE_STATE_DIRECTORY is invalid/degraded.
  const statelessTools = new Set(['black_gravity_health', 'black_gravity_capabilities', 'black_gravity_list_models', 'black_gravity_resolve_model', 'black_gravity_roles']);
  const originalRegisterTool = server.registerTool.bind(server);
  server.registerTool = ((name: string, ...args: unknown[]) => {
    const row = toolAnnotationRow(name);
    args[0] = { ...(args[0] as Record<string, unknown>), title: row.title, annotations: toolAnnotations(name) };
    if (!statelessTools.has(name)) {
      const handlerIndex = args.length - 1;
      const handler = args[handlerIndex];
      if (typeof handler === 'function') {
        const originalHandler = handler as (...handlerArgs: unknown[]) => unknown;
        args[handlerIndex] = async (...handlerArgs: unknown[]) => {
          if (!tasks.isStateDirectoryUsable()) {
            return failure(new BridgeError('INVALID_STATE_DIRECTORY', 'BRIDGE_STATE_DIRECTORY is invalid. See configurationIssues in black_gravity_health.'));
          }
          return originalHandler(...handlerArgs);
        };
      }
    }
    return (originalRegisterTool as (...toolArgs: unknown[]) => unknown)(name, ...args);
  }) as typeof server.registerTool;
  const configuredRoleSchema = z.enum(tasks.roles().map(role => role.name) as [string, ...string[]]);
  const waitCommand = (args: readonly string[] = []) =>
    options.waitCommand
      ? {
          waitCommand: {
            ...waitCommandInfo([...options.waitCommand, ...args]),
            ...recommendWaitMode(server.server.getClientVersion()),
          },
        }
      : {};

  const providerEnum = z.enum(tasks.executorProviders);

  if (toolEnabled(tasks.toolProfile, 'black_gravity_health')) server.registerTool('black_gravity_health', {
    outputSchema: outputSchemas.black_gravity_health,
    description: 'Inspect installed agy version, authentication, supported capabilities, and registered executor availability.',
    inputSchema: {},
  }, safe(async () => {
    const hasElicitation = Boolean(server.server.getClientCapabilities()?.elicitation?.form);
    const integrateEnabled = toolEnabled(tasks.toolProfile, 'black_gravity_integrate');
    const autoMode = tasks.approvalMode === 'auto';
    const available = integrateEnabled && (autoMode || hasElicitation);
    const method = autoMode ? 'automatic' : 'mcp-form-elicitation';
    const agyHealth = await adapter.health();
    const executors = await tasks.executorStatus({
      installed: agyHealth.installed,
      version: agyHealth.version,
      error: agyHealth.error,
    });
    return {
      ...agyHealth,
      toolProfile: tasks.toolProfile,
      approvalMode: tasks.approvalMode,
      configurationIssues: tasks.configurationIssues,
      maintenanceIssues: tasks.maintenanceIssues,
      ...(tasks.isStateDirectoryUsable() ? { quarantinedTasks: tasks.currentQuarantinedTasks() } : {}),
      windowsRuntime: await tasks.windowsRuntimeStatus(),
      testExecutor: tasks.testExecutorStatus(),
      antiAiCraft: await tasks.antiAiCraftStatus(),
      executors,
      ...(tasks.isStateDirectoryUsable() ? waitCommand() : {}),
      bridgeLimitations: {
        interactiveReplies: { available: false, reason: 'The verified agy headless protocol rejects control_request/control_response. This bridge cannot answer pending permission requests; use supported sandbox permissions and inspect failures.' },
        preflightTokenCount: { available: false, exactTokens: null, reason: 'No verified agy command counts tokens before sending. Observe result usage after execution; do not infer exact tokens from character counts.' },
      },
      integrationApproval: {
        available,
        mode: tasks.approvalMode,
        method,
        preauthorizedProjectCount: tasks.preauthorizedProjectCount,
      },
    };
  }));

  if (toolEnabled(tasks.toolProfile, 'black_gravity_list_models')) server.registerTool('black_gravity_list_models', {
    outputSchema: outputSchemas.black_gravity_list_models,
    description: 'List model IDs returned by the selected provider (defaults to the primary executor).',
    inputSchema: { provider: providerEnum.optional() },
  }, async ({ provider }) => safe(async () => ({ models: await tasks.listModels(provider) }))());

  if (toolEnabled(tasks.toolProfile, 'black_gravity_capabilities')) server.registerTool('black_gravity_capabilities', {
    outputSchema: outputSchemas.black_gravity_capabilities,
    description: 'Report which capabilities each installed CLI and registered executor exposes, using only version, help, and adapter metadata. Starts no task and no login. Unknown is not support.',
    inputSchema: {},
  }, safe(async () => {
    const agyRecord = await adapter.capabilityRecord({ id: 'agy', version: AGY_ADAPTER_VERSION });
    const executors = await tasks.executorCapabilities(agyRecord);
    return { clis: [agyRecord], executors };
  }));

  if (toolEnabled(tasks.toolProfile, 'black_gravity_resolve_model')) server.registerTool('black_gravity_resolve_model', {
    outputSchema: outputSchemas.black_gravity_resolve_model,
    description: 'Resolve the Flash or Argon alias to an exact model ID returned by agy models for the requested effort, never substituting another model or effort. Starts no task. Reports whether the CLI exposes the effective model.',
    inputSchema: { alias: z.enum(MODEL_ALIASES), effort: effortSchema.optional() },
  }, async ({ alias, effort }) => safe(async () => {
    const capabilities = await adapter.capabilityRecord({ id: 'agy', version: AGY_ADAPTER_VERSION });
    let models: Awaited<ReturnType<CliAdapter['listModels']>> | null = null;
    let listError: { code: string } | undefined;
    if (capabilities.installed) {
      try {
        models = await adapter.listModels();
      } catch (error) {
        if (error instanceof BridgeError) {
          models = null;
          listError = { code: error.code };
        } else {
          throw error;
        }
      }
    }
    return {
      resolution: resolveModelAlias({
        alias,
        effort: effort ?? 'high',
        cli: { installed: capabilities.installed, version: capabilities.version },
        models,
        ...(listError ? { listError } : {}),
      }),
    };
  })());

  if (toolEnabled(tasks.toolProfile, 'black_gravity_get_model')) server.registerTool('black_gravity_get_model', {
    outputSchema: outputSchemas.black_gravity_get_model,
    description: 'Return the default model selected for subsequent bridge tasks of the selected provider (defaults to primary). Null means the provider chooses its own default.',
    inputSchema: { provider: providerEnum.optional() },
  }, async ({ provider }) => safe(() => ({ model: tasks.getModel(provider) ?? null, ...(provider !== undefined ? { provider } : {}) }))());

  if (toolEnabled(tasks.toolProfile, 'black_gravity_get_sandbox_policy')) server.registerTool('black_gravity_get_sandbox_policy', {
    outputSchema: outputSchemas.black_gravity_get_sandbox_policy,
    description: 'Read the normalized global ceiling for bridge-owned Windows LPAC test selections.',
    inputSchema: {},
  }, safe(() => tasks.getSandboxPolicy()));

  if (toolEnabled(tasks.toolProfile, 'black_gravity_usage')) server.registerTool('black_gravity_usage', {
    outputSchema: outputSchemas.black_gravity_usage,
    description: 'Consolidate final CLI usage by retained task, session and requested model. Resumed task counters are session deltas, not repeated cumulative totals. Missing counters stay null. This does not report account quota or billing; disclose partial or unavailable usage to the user.',
    inputSchema: { taskId: z.string().uuid().optional(), sessionId: z.string().min(1).max(128).optional(), model: z.string().min(1).max(128).optional() },
  }, async filters => safe(() => tasks.usage(filters))());

  if (toolEnabled(tasks.toolProfile, 'black_gravity_list_project_files')) server.registerTool('black_gravity_list_project_files', {
    outputSchema: outputSchemas.black_gravity_list_project_files,
    description: 'List tracked and untracked files excluding Git ignore, local exclude matches, and the active secret policy.',
    inputSchema: { workingDirectory: z.string().min(1) },
  }, async ({ workingDirectory }) => safe(async () => ({ files: await tasks.listProjectFiles(workingDirectory) }))());

  if (toolEnabled(tasks.toolProfile, 'black_gravity_set_model')) server.registerTool('black_gravity_set_model', {
    outputSchema: outputSchemas.black_gravity_set_model,
    description: 'Persist an exact model ID from the selected provider\'s model list as the bridge default (defaults to primary). Null resets to the provider default (for primary, overrides BRIDGE_DEFAULT_MODEL). Does not alter CLI global settings.',
    inputSchema: { model: z.string().min(1).max(128).nullable(), provider: providerEnum.optional() },
  }, async ({ model, provider }) => safe(async () => ({ model: await tasks.setModel(model, provider), ...(provider !== undefined ? { provider } : {}) }))());

  if (tasks.toolProfile === 'full' || tasks.toolProfile === 'implementation') server.registerTool('black_gravity_set_sandbox_policy', {
    outputSchema: outputSchemas.black_gravity_set_sandbox_policy,
    description: 'Propose a normalized global ceiling for bridge-owned Windows LPAC tests. In automatic mode (default), validated proposals are applied automatically. With BRIDGE_APPROVAL_MODE=ask, a human must confirm the exact prior and proposed digests through an MCP form.',
    inputSchema: { policy: sandboxPolicySchema, expectedSha256: z.string().regex(/^[a-f0-9]{64}$/) },
  }, async ({ policy, expectedSha256 }) => safe(() => tasks.setSandboxPolicy(policy, expectedSha256, tasks.approvalMode === 'auto' ? undefined : async (previous, proposed) => {
    if (!server.server.getClientCapabilities()?.elicitation?.form) {
      throw new BridgeError('APPROVAL_UNAVAILABLE', 'The MCP client must support form elicitation to update the sandbox policy');
    }
    const answer = await server.server.elicitInput({ mode: 'form', message: sandboxPolicyConfirmation(previous, proposed),
      requestedSchema: { type: 'object', properties: { confirm: { type: 'boolean', title: 'I confirm this sandbox policy', default: false } }, required: ['confirm'] },
    }, { timeout: 300000 }).catch(() => {
      throw new BridgeError('APPROVAL_FAILED', 'Sandbox policy confirmation failed or timed out; no changes were applied');
    });
    return answer.action === 'accept' && answer.content?.confirm === true;
  }))());

  if (toolEnabled(tasks.toolProfile, 'black_gravity_roles')) server.registerTool('black_gravity_roles', {
    outputSchema: outputSchemas.black_gravity_roles,
    description: 'List built-in and custom role names, base contracts and descriptions. Custom roles are configured in BRIDGE_CUSTOM_ROLES; instructions are snapshotted per task and inherited by resume. Planning/review bases remain read-only with existing structured reports.',
    inputSchema: {},
  }, safe(() => ({ roles: tasks.roles() })));

  if (toolEnabled(tasks.toolProfile, 'black_gravity_get_agent_policy')) server.registerTool('black_gravity_get_agent_policy', {
    outputSchema: outputSchemas.black_gravity_get_agent_policy,
    description: 'Read human-configured native tool ceilings and trusted MCP IDs/tools. Select allowedTools and mcpServers per task; credentials and transports are private. MCP also requires a native agy allow-rule for the exact server/tool. The bridge does not grant it or modify global settings.',
    inputSchema: {},
  }, safe(() => tasks.agentPolicyCatalog()));

  const memoryInput = { workingDirectory: z.string().min(1), specialist: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/) };
  const memoryHash = z.string().regex(/^[a-f0-9]{64}$/);
  if (toolEnabled(tasks.toolProfile, 'black_gravity_memory_list')) server.registerTool('black_gravity_memory_list', {
    outputSchema: outputSchemas.black_gravity_memory_list,
    description: 'List private specialist memory metadata and limits for this exact Git root. No stored text is returned or imported automatically.',
    inputSchema: { workingDirectory: memoryInput.workingDirectory },
  }, async ({ workingDirectory }) => safe(() => tasks.listMemory(workingDirectory))());
  if (toolEnabled(tasks.toolProfile, 'black_gravity_memory_read')) server.registerTool('black_gravity_memory_read', {
    outputSchema: outputSchemas.black_gravity_memory_read,
    description: 'Read the selected memory version as revisable data. Use its sha256 from memory_list for every chunk; contentSha256 identifies text only.',
    inputSchema: { ...memoryInput, expectedSha256: memoryHash, offset: z.number().int().nonnegative().optional(), limit: z.number().int().min(2).max(50000).optional() },
  }, async ({ workingDirectory, specialist, expectedSha256, offset, limit }) => safe(() => tasks.readMemory(workingDirectory, specialist, expectedSha256, offset, limit))());
  if (toolEnabled(tasks.toolProfile, 'black_gravity_memory_write')) server.registerTool('black_gravity_memory_write', {
    outputSchema: outputSchemas.black_gravity_memory_write,
    description: 'Store caller-reviewed memory outside the project. Null expectedSha256 creates only; replacing existing content requires its current hash. Does not send text to agy.',
    inputSchema: { ...memoryInput, text: z.string().min(1).max(1024 * 1024), expectedSha256: memoryHash.nullable() },
  }, async ({ workingDirectory, specialist, text, expectedSha256 }) => safe(() => tasks.writeMemory(workingDirectory, specialist, text, expectedSha256))());
  if (toolEnabled(tasks.toolProfile, 'black_gravity_memory_remove')) server.registerTool('black_gravity_memory_remove', {
    outputSchema: outputSchemas.black_gravity_memory_remove,
    description: 'Remove exactly the reviewed memory version. Existing task snapshots remain immutable until their retained task state is removed.',
    inputSchema: { ...memoryInput, expectedSha256: memoryHash },
  }, async ({ workingDirectory, specialist, expectedSha256 }) => safe(() => tasks.removeMemory(workingDirectory, specialist, expectedSha256))());

  const groupIdInput = { groupId: z.string().uuid() };
  if (toolEnabled(tasks.toolProfile, 'black_gravity_workflow_result')) server.registerTool('black_gravity_workflow_result', {
    outputSchema: outputSchemas.black_gravity_workflow_result,
    description: 'Revalidate retained workflow checkpoints and return only the final public summary and hashed result reference. Intermediate outputs remain private. Completion does not authorize integration.',
    inputSchema: groupIdInput,
  }, async ({ groupId }) => safe(() => tasks.groups.workflowResult(groupId))());
  if (toolEnabled(tasks.toolProfile, 'black_gravity_peer_receipts')) server.registerTool('black_gravity_peer_receipts', {
    outputSchema: outputSchemas.black_gravity_peer_receipts,
    description: 'Read a bounded snapshot page of public agy peer-message delivery metadata and hashes. Bodies stay in private state. queued waits for a turn; sent means a continuation was accepted, not that the model read or approved anything. Re-read a page to inspect changed receipt states.',
    inputSchema: { ...groupIdInput, after: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(), limit: z.number().int().min(1).max(20).optional() },
  }, async ({ groupId, after, limit }) => safe(() => tasks.groups.peerReceipts(groupId, after, limit))());
  if (toolEnabled(tasks.toolProfile, 'black_gravity_group_create')) server.registerTool('black_gravity_group_create', {
    outputSchema: outputSchemas.black_gravity_group_create,
    description: 'Persist a bounded group with configured specialist owners and dependencies. Use a stable client-generated UUID; repeating the same definition returns the existing group, a different definition is rejected. No model starts until group_start.',
    inputSchema: { ...groupIdInput, definition: groupDefinitionSchema },
  }, async ({ groupId, definition }) => safe(async () => ({ group: await tasks.groups.create(groupId, definition) }))());
  if (toolEnabled(tasks.toolProfile, 'black_gravity_group_start')) server.registerTool('black_gravity_group_start', {
    outputSchema: outputSchemas.black_gravity_group_start,
    description: 'Start pending nodes whose prerequisites completed. Bind to the saved definition hash. Explicit resume recovers accepted task IDs and never repeats terminal nodes. Interrupted provider tasks remain failed; no automatic provider replay.',
    inputSchema: { ...groupIdInput, expectedDefinitionSha256: z.string().regex(/^[a-f0-9]{64}$/) },
  }, async ({ groupId, expectedDefinitionSha256 }) => safe(() => {
    const group = tasks.groups.start(groupId, expectedDefinitionSha256);
    return { group, ...waitCommand(['--group', group.groupId]) };
  })());
  if (toolEnabled(tasks.toolProfile, 'black_gravity_group_status')) server.registerTool('black_gravity_group_status', {
    outputSchema: outputSchemas.black_gravity_group_status,
    description: 'Return node owners, dependencies, statuses and task references without task prompts, file histories or intermediate results. Group completion is execution state, not patch verification.',
    inputSchema: groupIdInput,
  }, async ({ groupId }) => safe(() => ({ group: tasks.groups.status(groupId) }))());
  if (toolEnabled(tasks.toolProfile, 'black_gravity_groups')) server.registerTool('black_gravity_groups', {
    outputSchema: outputSchemas.black_gravity_groups,
    description: 'List retained group metadata. Group definitions and task prompts stay in private server state.',
    inputSchema: {},
  }, safe(() => ({ groups: tasks.groups.list() })));
  if (toolEnabled(tasks.toolProfile, 'black_gravity_group_wait')) server.registerTool('black_gravity_group_wait', {
    outputSchema: outputSchemas.black_gravity_group_wait,
    description: 'Wait up to60 seconds for public messages or group completion. At most4 messages total, one per task; return per-task cursors and truncation indicators. Waiting cancellation leaves tasks running. No raw tool history.',
    inputSchema: { ...groupIdInput, cursors: waitCursorsSchema.optional(), timeoutSeconds: z.number().int().min(1).max(60).optional() },
  }, async ({ groupId, cursors, timeoutSeconds }, extra) => safe(() => tasks.groups.wait(groupId, cursors, timeoutSeconds, extra.signal))());
  if (toolEnabled(tasks.toolProfile, 'black_gravity_group_cancel')) server.registerTool('black_gravity_group_cancel', {
    outputSchema: outputSchemas.black_gravity_group_cancel,
    description: 'Stop future nodes and cancel tasks in the coordinating server. Partial copies remain for inspection. Other live servers retain ownership of their tasks.',
    inputSchema: groupIdInput,
  }, async ({ groupId }) => safe(async () => ({ group: await tasks.groups.cancel(groupId) }))());
  if (toolEnabled(tasks.toolProfile, 'black_gravity_wait_many')) server.registerTool('black_gravity_wait_many', {
    outputSchema: outputSchemas.black_gravity_wait_many,
    description: 'Wait jointly for1..32 retained task IDs with independent message cursors. Returns at most4 public messages total, no tool history. Missing tasks are explicit per-target errors. ready means all targets ended, not that they succeeded.',
    inputSchema: { targets: waitTargetsSchema, timeoutSeconds: z.number().int().min(1).max(60).optional() },
  }, async ({ targets, timeoutSeconds }, extra) => safe(async () => {
    const result = await tasks.waitMany(targets, timeoutSeconds, extra.signal);
    const waitArgs = result.tasks.filter(task => !task.error).map(task => `${task.taskId}:${task.nextCursor}`);
    return { ...result, ...(waitArgs.length > 0 ? waitCommand(waitArgs) : {}) };
  })());

  const runSchema = {
    prompt: z.string().min(1),
    model: z.string().min(1).max(128).nullable().optional(),
    workingDirectory: z.string().min(1),
    sessionId: z.string().min(1).max(128).optional(),
    timeoutSeconds: z.number().int().min(1).max(86400).optional(),
    isolateWorktree: z.boolean().optional(),
    includePaths: z.array(z.string().min(1)).min(1).optional(),
    memory: memorySelectionSchema.optional(),
    skills: providedSkillsSchema.optional(),
    deliveryMode: deliveryModeSchema.optional(),
    mode: z.enum(['write', 'read-only']).optional(),
    acceptanceCriteria: criteriaSchema.optional(),
    role: configuredRoleSchema.optional(),
    effort: effortSchema.optional(),
    allowedTools: nativeToolsSchema.optional(),
    mcpServers: mcpSelectionSchema.optional(),
    outputSchema: structuredResultInputSchema.optional(),
    artifactPaths: artifactPathsSchema.optional(),
  };
  const startTask = async (args: RunOptions) => {
    const task = await tasks.run(args);
    return { task, ...waitCommand([task.taskId]) };
  };
  if (toolEnabled(tasks.toolProfile, 'black_gravity_run')) server.registerTool('black_gravity_run', {
    outputSchema: outputSchemas.black_gravity_run,
    description: 'Copy non-ignored project files to a temporary directory and run agy --sandbox there. includePaths narrows copied files or folders. Returns a taskId; source is unchanged.',
    inputSchema: runSchema,
  }, async args => safe(async () => {
    const { task, ...wait } = await startTask({ ...args, provider: tasks.executorIdentity.provider });
    return { task: clientTask(task), ...wait };
  })());

  if (toolEnabled(tasks.toolProfile, 'black_gravity_dispatch')) server.registerTool('black_gravity_dispatch', {
    outputSchema: outputSchemas.black_gravity_dispatch,
    description: 'Start a task through the provider-neutral entry: select an executor from the registered providers (each provider\'s availability is reported in black_gravity_health) and pass the same task fields as black_gravity_run. The input is strict and rejected before dispatch when invalid; the response is compact and large content stays behind the result and patch readers.',
    inputSchema: z.object({ provider: providerEnum, ...runSchema }).strict(),
  }, async ({ provider, ...args }) => safe(async () => {
    const { task, ...wait } = await startTask({ ...args, provider });
    const execution = task.execution;
    return {
      task: compactTask(task),
      executor: execution
        ? { provider: execution.provider, adapterId: execution.adapterId, adapterVersion: execution.adapterVersion }
        : { provider: tasks.executorIdentity.provider, adapterId: tasks.executorIdentity.id, adapterVersion: tasks.executorIdentity.version },
      ...wait,
    };
  })());

  if (toolEnabled(tasks.toolProfile, 'black_gravity_resume')) server.registerTool('black_gravity_resume', {
    outputSchema: outputSchemas.black_gravity_resume,
    description: 'Continue a completed session in its existing isolated copy. Pass exactly one: taskId (preferred) or a sessionId obtained from black_gravity_status. A task that is unknown, running, failed (except TEST_FAILED), integrated or from another project is refused before anything starts.',
    inputSchema: { ...runSchema, taskId: z.string().uuid().optional(), sessionId: z.string().min(1).max(128).optional() },
  }, async ({ taskId, ...args }) => safe(async () => {
    const task = await tasks.resume(args, taskId);
    return { task: clientTask(task), ...waitCommand([task.taskId]) };
  })());

  if (toolEnabled(tasks.toolProfile, 'black_gravity_context')) server.registerTool('black_gravity_context', {
    outputSchema: outputSchemas.black_gravity_context,
    description: 'Inspect the current tree hash, structured report, criteria and inherited decisions of a completed task before transferring it to another role. Reports and decisions remain claims; a hash proves content identity only.',
    inputSchema: { taskId: z.string().uuid() },
  }, async ({ taskId }) => safe(() => tasks.context(taskId))());

  if (toolEnabled(tasks.toolProfile, 'black_gravity_handoff')) server.registerTool('black_gravity_handoff', {
    outputSchema: outputSchemas.black_gravity_handoff,
    description: 'Start a new conversation in an independent copy of a completed task, carrying its structured report, decisions, criteria and test provenance, optionally on another registered provider. Bind to the treeSha256 from context. Reviewers inspect modified files without altering the implementation copy. Verification and human integration approval remain required.',
    inputSchema: { sourceTaskId: z.string().uuid(), expectedContextSha256: z.string().regex(/^[a-f0-9]{64}$/),
      provider: providerEnum.optional(),
      memory: memorySelectionSchema.optional(), allowedTools: nativeToolsSchema.optional(), mcpServers: mcpSelectionSchema.optional(),
      prompt: z.string().min(1), role: configuredRoleSchema, effort: effortSchema.optional(), model: z.string().min(1).max(128).nullable().optional(), decisions: decisionsSchema.optional(),
      timeoutSeconds: z.number().int().min(1).max(86400).optional() },
  }, async ({ sourceTaskId, ...args }) => safe(async () => {
    const source = tasks.status(sourceTaskId);
    const task = await tasks.run({ ...args, contextTaskId: sourceTaskId, workingDirectory: source.workingDirectory });
    return { task: clientTask(task), ...waitCommand([task.taskId]) };
  })());

  if (toolEnabled(tasks.toolProfile, 'black_gravity_compare')) server.registerTool('black_gravity_compare', {
    outputSchema: outputSchemas.black_gravity_compare,
    description: 'Start read-only reviewer tasks with 2 to 4 distinct agy model IDs against independent copies of the same hashed context. Each model consumes quota. Returns task IDs and comparison ID; inspect start errors and wait for each task before synthesizing.',
    inputSchema: { sourceTaskId: z.string().uuid(), expectedContextSha256: z.string().regex(/^[a-f0-9]{64}$/),
      models: comparisonModelsSchema, prompt: z.string().min(1), timeoutSeconds: z.number().int().min(1).max(86400).optional() },
  }, async ({ sourceTaskId, expectedContextSha256, models, prompt, timeoutSeconds }) =>
    safe(async () => {
      const result = await tasks.compare(sourceTaskId, expectedContextSha256, models, prompt, timeoutSeconds);
      return { ...result, ...(result.taskIds.length > 0 ? waitCommand(result.taskIds) : {}) };
    })());

  if (toolEnabled(tasks.toolProfile, 'black_gravity_comparison')) server.registerTool('black_gravity_comparison', {
    outputSchema: outputSchemas.black_gravity_comparison,
    description: 'Read retained comparison opinions, per-model failures, token usage and findings grouped by exact file/line/quote. Distinguish identical findings, different interpretations and findings not reported by every model. Missing or failed opinions are not agreement. Check contextStale, complete and unverified fields; Codex must inspect and synthesize the evidence. No integration is performed.',
    inputSchema: { comparisonId: z.string().uuid() },
  }, async ({ comparisonId }) => safe(() => tasks.comparison(comparisonId))());

  if (toolEnabled(tasks.toolProfile, 'black_gravity_preview')) server.registerTool('black_gravity_preview', {
    outputSchema: outputSchemas.black_gravity_preview,
    description: 'Return A/M/D files, per-file line statistics, totals, binary markers, patch, SHA-256 and client-reported test evidence with stale markers. Requires a finished task.',
    inputSchema: { taskId: z.string().uuid(), includePatch: z.boolean().optional() },
  }, async ({ taskId, includePatch }) => safe(() => tasks.preview(taskId, includePatch))());

  const chunkInput = { offset: z.number().int().min(0).optional(), limit: z.number().int().min(2).max(50000).optional() };
  if (toolEnabled(tasks.toolProfile, 'black_gravity_read_patch')) server.registerTool('black_gravity_read_patch', {
    outputSchema: outputSchemas.black_gravity_read_patch,
    description: 'Read at most 50000 UTF-16 units of the current patch, optionally selecting a changed path. Bind every read to the full preview hash. Follow nextOffset until hasMore is false. Use preview with includePatch false for metadata.',
    inputSchema: { taskId: z.string().uuid(), expectedSha256: z.string().regex(/^[a-f0-9]{64}$/), path: z.string().min(1).max(1000).optional(), ...chunkInput },
  }, async ({ taskId, expectedSha256, path, offset, limit }) => safe(() => tasks.readPatch(taskId, expectedSha256, path, offset, limit))());

  if (toolEnabled(tasks.toolProfile, 'black_gravity_read_result')) server.registerTool('black_gravity_read_result', {
    outputSchema: outputSchemas.black_gravity_read_result,
    description: 'Read the final CLI result serialized as JSON in bounded chunks. Returns ready false while active. Keep contentSha256 for subsequent requests and reconstruct the JSON by concatenating text.',
    inputSchema: { taskId: z.string().uuid(), expectedContentSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(), ...chunkInput },
  }, async ({ taskId, offset, limit, expectedContentSha256 }) => safe(() => tasks.readResult(taskId, offset, limit, expectedContentSha256))());

  if (toolEnabled(tasks.toolProfile, 'black_gravity_verify')) server.registerTool('black_gravity_verify', {
    outputSchema: outputSchemas.black_gravity_verify,
    description: 'Check actual artifacts and ground Codex review quotes in file lines. Requires criteria defined before the task. A CLI SUCCESS or unsupported claim is not verification; client review remains client-reported.',
    inputSchema: { taskId: z.string().uuid(), expectedSha256: z.string().regex(/^[a-f0-9]{64}$/), reviews: reviewSchema.optional() },
  }, async ({ taskId, expectedSha256, reviews }) => safe(() => tasks.verify(taskId, expectedSha256, reviews))());

  if (toolEnabled(tasks.toolProfile, 'black_gravity_test')) server.registerTool('black_gravity_test', {
    outputSchema: outputSchemas.black_gravity_test,
    description: 'Start an asynchronous exact-command test. Windows defaults to the bridge-owned LPAC executor and supports explicit ProcessContainer selection on x64 Windows with PSEC. The explicit legacy agy backend keeps its native sandbox flow. Within a human-authorized global ceiling, the MCP caller chooses the narrower test selection; delegated Gemini cannot authorize or change it. Captures actual output, exit status and file fingerprints. Optionally permits up to three repair retries. Use the returned taskId for events, result, review and integration.',
    inputSchema: { taskId: z.string().uuid(), expectedSha256: z.string().regex(/^[a-f0-9]{64}$/), command: testCommandSchema,
      retries: z.number().int().min(0).max(3).optional(), timeoutSeconds: z.number().int().min(1).max(86400).optional(),
      sandbox: sandboxSelectionInputSchema.optional() },
  }, async ({ taskId, expectedSha256, command, retries, timeoutSeconds, sandbox }) => safe(async () =>
    ({ task: clientTask(await tasks.startTests(taskId, expectedSha256, command, retries, timeoutSeconds, sandbox)) }))());

  if (toolEnabled(tasks.toolProfile, 'black_gravity_record_test')) server.registerTool('black_gravity_record_test', {
    outputSchema: outputSchemas.black_gravity_record_test,
    description: 'Record a test already executed by the client in the isolated copy. Bind command, exit code and output to the reviewed patch. These are client-reported results; the bridge does not execute or independently verify the command. Do not include secrets in output.',
    inputSchema: { taskId: z.string().uuid(), expectedSha256: z.string().regex(/^[a-f0-9]{64}$/), command: z.string().min(1).max(1000),
      exitCode: z.number().int().min(0).max(255), output: z.string().max(4000).optional() },
  }, async ({ taskId, expectedSha256, command, exitCode, output }) => safe(() => tasks.recordTest(taskId, expectedSha256, command, exitCode, output))());

  if (toolEnabled(tasks.toolProfile, 'black_gravity_integrate')) server.registerTool('black_gravity_integrate', {
    outputSchema: outputSchemas.black_gravity_integrate,
    description: 'Apply a currently verified patch bound to its preview SHA-256. In automatic mode (default), verified integration is authorized automatically. With BRIDGE_APPROVAL_MODE=ask, an MCP confirmation form is always required even for previously authorized or remembered roots. Caller text or tool arguments cannot grant authorization.',
    inputSchema: { taskId: z.string().uuid(), expectedSha256: z.string().regex(/^[a-f0-9]{64}$/) },
  }, async ({ taskId, expectedSha256 }) => safe(() => tasks.integrate(taskId, expectedSha256, tasks.approvalMode === 'auto' ? undefined : async preview => {
    if (!server.server.getClientCapabilities()?.elicitation?.form) {
      throw new BridgeError('APPROVAL_UNAVAILABLE', 'The MCP client must support form elicitation to confirm integration');
    }
    const files = preview.fileSummaries.map(file => `${file.status} ${JSON.stringify(file.path)} (${file.binary ? 'binary' : '+' + file.insertions + ' -' + file.deletions})`).join('\n');
    const answer = await server.server.elicitInput({ mode: 'form',
      message: `Apply ${preview.summary.filesChanged} file(s) to the original project?\nSource: ${JSON.stringify(preview.sourceDirectory)}\nTask: ${taskId}\nReviewed SHA-256: ${preview.sha256}\n${files}\nIntegration modifies the original. Confirm only after reviewing the patch and the tests.`,
      requestedSchema: { type: 'object', properties: {
        confirm: { type: 'boolean', title: 'I confirm the integration of this patch', default: false },
      }, required: ['confirm'] },
    }, { timeout: 300000 }).catch(() => {
      throw new BridgeError('APPROVAL_FAILED', 'Client confirmation failed or timed out; no changes were applied');
    });
    return { confirmed: answer.action === 'accept' && answer.content?.confirm === true };
  }))());

  if (toolEnabled(tasks.toolProfile, 'black_gravity_discard')) server.registerTool('black_gravity_discard', {
    outputSchema: outputSchemas.black_gravity_discard,
    description: 'Delete the copy and baseline of a finished task, including resumed tasks sharing that copy. Active copies are refused. The source project is preserved.',
    inputSchema: { taskId: z.string().uuid() },
  }, async ({ taskId }) => safe(async () => ({ task: clientTask(await tasks.discard(taskId)) }))());

  if (toolEnabled(tasks.toolProfile, 'black_gravity_cleanup')) server.registerTool('black_gravity_cleanup', {
    outputSchema: outputSchemas.black_gravity_cleanup,
    description: 'Remove expired copies, enforce retained storage limits, and report unreferenced archives, receipts and private OpenCode data removed.',
    inputSchema: {},
  }, safe(() => tasks.cleanup()));

  if (toolEnabled(tasks.toolProfile, 'black_gravity_send_message')) server.registerTool('black_gravity_send_message', {
    outputSchema: outputSchemas.black_gravity_send_message,
    description: 'Queue bounded caller text for the retained conversation. A running turn finishes first; then the bridge starts an official session continuation. Sent means the bridge accepted that new task, not proof the model read it. Cannot approve permissions or integration.',
    inputSchema: { taskId: z.string().uuid(), messageId: z.string().uuid(), text: z.string().min(1).max(2000) },
  }, async ({ taskId, messageId, text }) => safe(() => tasks.sendMessage(taskId, messageId, text))());

  if (toolEnabled(tasks.toolProfile, 'black_gravity_set_delivery_mode')) server.registerTool('black_gravity_set_delivery_mode', {
    outputSchema: outputSchemas.black_gravity_set_delivery_mode,
    description: 'Select compact public messages or legacy full events. This changes local task metadata, not agy permissions. Cursors belong to their delivery mode; restart after zero when switching.',
    inputSchema: { taskId: z.string().uuid(), deliveryMode: deliveryModeSchema },
  }, async ({ taskId, deliveryMode }) => safe(() => tasks.setDeliveryMode(taskId, deliveryMode))());

  if (toolEnabled(tasks.toolProfile, 'black_gravity_status')) server.registerTool('black_gravity_status', {
    outputSchema: outputSchemas.black_gravity_status,
    description: 'Return task metadata, status, process ID and isolated copy path when available.',
    inputSchema: { taskId: z.string().uuid() },
  }, async ({ taskId }) => safe(() => ({ task: clientTask(tasks.status(taskId)) }))());

  if (toolEnabled(tasks.toolProfile, 'black_gravity_tasks')) server.registerTool('black_gravity_tasks', {
    outputSchema: outputSchemas.black_gravity_tasks,
    description: 'Recover retained task IDs and compact listing metadata, newest first. Defaults to 20 tasks; follow page.nextCursor until null.',
    inputSchema: { limit: z.number().int().min(1).max(50).default(20),
      // The listing checks the length before decoding so overlong cursors get the same tool error as malformed ones.
      cursor: z.string().optional().meta({ maxLength: MAX_TASK_LIST_CURSOR_LENGTH }) },
  }, async ({ limit, cursor }, { requestId }) => safe(() => {
    if (Buffer.byteLength(JSON.stringify(requestId), 'utf8') > TASK_LIST_REQUEST_ID_BYTES) {
      throw new BridgeError('REQUEST_ID_TOO_LONG', 'Use a JSON-RPC request id whose JSON serialization is at most 1024 UTF-8 bytes.');
    }
    // Count both page representations and the terminating newline that stdio writes.
    return tasks.listPage(limit, cursor, page => Buffer.byteLength(JSON.stringify({
      result: response(page), jsonrpc: '2.0', id: requestId,
    }) + '\n', 'utf8'), TASK_LIST_MAX_LINE_BYTES);
  })());

  if (toolEnabled(tasks.toolProfile, 'black_gravity_events')) server.registerTool('black_gravity_events', {
    outputSchema: outputSchemas.black_gravity_events,
    description: 'Read live normalized agy events after a sequence cursor. Includes original agy event payloads.',
    inputSchema: { taskId: z.string().uuid(), after: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(1000).optional() },
  }, async ({ taskId, after, limit }) => safe(() => tasks.readEvents(taskId, after, limit))());

  if (toolEnabled(tasks.toolProfile, 'black_gravity_wait')) server.registerTool('black_gravity_wait', {
    outputSchema: outputSchemas.black_gravity_wait,
    description: 'Wait up to 60 seconds. In messages mode, return early on a compact public question/blocker and exclude raw events/progress notifications. In legacy events mode, retain observed event progress and bounded history. Carry cursorMode from the previous response to reset safely after a delivery change. A wait timeout/cancellation leaves the task running; disclose truncated history.',
    inputSchema: { taskId: z.string().uuid(), cursorMode: deliveryModeSchema.optional(), after: z.number().int().min(0).optional(), timeoutSeconds: z.number().int().min(1).max(60).optional() },
  }, async ({ taskId, after, timeoutSeconds, cursorMode }, extra) => safe(() => tasks.wait(taskId, after, timeoutSeconds, extra.signal,
    extra._meta?.progressToken === undefined ? undefined : async event => {
      await extra.sendNotification({ method: 'notifications/progress', params: {
        progressToken: extra._meta!.progressToken!, progress: event.sequence, message: taskId + ': ' + event.type,
      } });
    }, cursorMode))());

  if (toolEnabled(tasks.toolProfile, 'black_gravity_result')) server.registerTool('black_gravity_result', {
    outputSchema: outputSchemas.black_gravity_result,
    description: 'Return terminal result, usage and error once the task finishes. Use black_gravity_preview for the patch.',
    inputSchema: { taskId: z.string().uuid(), includeResult: z.boolean().optional() },
  }, async ({ taskId, includeResult }) => safe(() => {
    const result = tasks.result(taskId);
    if (includeResult !== false && result.task.deliveryMode !== 'messages') return { ...result, task: clientTask(result.task) };
    const { prompt, result: output, includedFiles: _includedFiles, report, handoff, roleDefinition, messages, messageCursor, inbox, dispatching, sourceMessage, peerRequests, peerRequestsTruncated, outputSchema, artifactPaths, structuredResult, artifacts, ...metadata } = result.task;
    void messages; void messageCursor; void inbox; void dispatching; void sourceMessage; void peerRequests; void peerRequestsTruncated;
    void outputSchema; void artifactPaths; void structuredResult; void artifacts;
    return { ...result, task: result.task.deliveryMode === 'messages' ? compactTask(result.task) : metadata, resultAvailable: output !== undefined, reportAvailable: report !== undefined,
      handoffAvailable: handoff !== undefined, roleDefinitionAvailable: roleDefinition !== undefined, includedFileCount: tasks.includedFileCount(taskId),
      structuredResultAvailable: result.task.structuredResult !== undefined, artifactCount: result.task.artifacts?.length };
  })());

  if (toolEnabled(tasks.toolProfile, 'black_gravity_cancel')) server.registerTool('black_gravity_cancel', {
    outputSchema: outputSchemas.black_gravity_cancel,
    description: 'Cancel a queued task or terminate its local agy process.',
    inputSchema: { taskId: z.string().uuid() },
  }, async ({ taskId }) => safe(async () => ({ task: clientTask(await tasks.cancel(taskId)) }))());

  if (toolEnabled(tasks.toolProfile, 'black_gravity_sessions')) server.registerTool('black_gravity_sessions', {
    outputSchema: outputSchemas.black_gravity_sessions,
    description: 'List conversation IDs recovered from local persisted tasks. agy does not advertise a session-list command.',
    inputSchema: {},
  }, safe(() => ({ sessions: tasks.sessions(), scope: 'local bridge state' })));

  if (toolEnabled(tasks.toolProfile, 'black_gravity_read_structured_result')) server.registerTool('black_gravity_read_structured_result', {
    outputSchema: outputSchemas.black_gravity_read_structured_result,
    description: 'Read the independently validated structured result JSON in bounded chunks. Completed tasks only. Bind reads to contentSha256 and follow nextOffset until hasMore is false.',
    inputSchema: { taskId: z.string().uuid(), expectedContentSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(), ...chunkInput },
  }, async ({ taskId, offset, limit, expectedContentSha256 }) => safe(() => tasks.readStructuredResult(taskId, offset, limit, expectedContentSha256))());

  if (toolEnabled(tasks.toolProfile, 'black_gravity_artifacts')) server.registerTool('black_gravity_artifacts', {
    outputSchema: outputSchemas.black_gravity_artifacts,
    description: 'List artifacts recorded for a completed task with their SHA-256 and byte sizes.',
    inputSchema: { taskId: z.string().uuid() },
  }, async ({ taskId }) => safe(() => tasks.listArtifacts(taskId))());

  if (toolEnabled(tasks.toolProfile, 'black_gravity_read_artifact')) server.registerTool('black_gravity_read_artifact', {
    outputSchema: outputSchemas.black_gravity_read_artifact,
    description: 'Read recorded artifact bytes encoded as base64 in bounded chunks. Bound reads to the recorded artifact SHA-256.',
    inputSchema: {
      taskId: z.string().uuid(),
      path: z.string().min(1).max(1000),
      expectedSha256: z.string().regex(/^[a-f0-9]{64}$/),
      offset: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(65536).optional(),
    },
  }, async ({ taskId, path, expectedSha256, offset, limit }) => safe(() => tasks.readArtifact(taskId, path, expectedSha256, offset, limit))());

  const connect = server.connect.bind(server);
  server.connect = transport => connect(redactingTransport(transport));

  return server;
}
