import { checkDiskSpace, openCodePreparationBytes } from './disk-space.js';
/**
 * OpenCode CLI execution adapter.
 * Runs `opencode` with `--standalone` so each invocation uses an isolated server and honors adapter environment variables.
 * Write mode requires Bubblewrap and the fixed file-tool policy.
 * Never passes `--auto`, so any permission resolving to "ask" is auto-rejected in non-interactive runs and classified as
 * `EXECUTION_INCOMPLETE`. Ordinary read/glob/grep missing-path, non-directory, binary, media-limit, and offset errors
 * inside the copy are classified as bounded `toolErrors` instead of `EXECUTION_INCOMPLETE`, while permission denials,
 * external paths, write-tool errors, disallowed tools, and unclassified errors remain incomplete. Inherited `OPENCODE_*` variables are stripped,
 * project/Claude configs are neutralized via the `OPENCODE_*` environment variables constructed below, and formatters and
 * language servers are disabled in both modes.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, constants, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual, promisify } from 'node:util';
import { MAX_DENIED_READS } from './agy-execution-adapter.js';
import { cliEnvironment } from './cli-environment.js';
import {
  assertExecutionCapabilities,
  type ExecutionAdapter,
  type ExecutionAdapterIdentity,
  type ExecutionCapabilities,
  type ExecutionContext,
  type ExecutionModel,
  type ExecutionRequest,
  type ExecutionResult,
  type ProcessContainment,
} from './execution-contract.js';
import { detectBubblewrap, parseBwrapStatus, resolveTrustedBwrap } from './linux-executor.js';
import { assertUnaliasedOpenCodePaths, canonicalOpenCodeDataPath, openCodeNativeDataDirectory, openCodeReadDiagnostic, openCodeRuntimeDataPath, openCodeWritePathError, openCodeWriteRuntimeError, openCodeWriteSandbox, OPENCODE_WRITE_RUNTIME_CLEANUP_FAILED, removeOpenCodeWriteOverlay, requireOpenCodeReadContainment, requireOpenCodeWriteContainment, type OpenCodeWriteRuntime } from './opencode-write-sandbox.js';
import { compareOpenCodeWriteCredentials, openCodeWriteDataError, prepareOpenCodeWriteData, type OpenCodeCredentialCheck } from './opencode-write-credentials.js';
import {
  countPidNamespaceMembers,
  expandMatchedTargets,
  listProcessIdentities,
  PROCESS_LISTING_TIMEOUT_MS,
  reconcileTrackedProcesses,
  readProcessStart,
  startOrder,
  verifyProcessIdentity,
  type ProcessIdentity,
} from './process-tree.js';
import { effortSchema, type Effort } from './roles.js';
import { LineParser } from './stream-parser.js';
import { makeOwnedTempDirectory, removeTempDirectoryOwner } from './temporary-directories.js';
import {
  decodeJsonEscapes,
  redactDiagnostic,
  registerOwnedProcessGroup,
  terminateSubprocess,
  type RedactionState,
} from './subprocess.js';
import { BridgeError, type DeniedRead, type DeniedReads, type TaskRecord } from './types.js';

export const OPENCODE_ADAPTER_VERSION = '3';
export const MAX_OPENCODE_PROVIDER_RETRIES = 3;
export const OPENCODE_TERMINATION_GRACE_MS = 3000;
export const OPENCODE_RESUME_REQUIRES_PID_NAMESPACE = 'OPENCODE_RESUME_REQUIRES_PID_NAMESPACE';
export const OPENCODE_READ_AGENT = 'black-gravity-read';
export const OPENCODE_READ_TOOLS = ['read', 'glob', 'grep'] as const;
export const OPENCODE_WRITE_AGENT = 'black-gravity-write';
export const OPENCODE_WRITE_TOOLS = ['read', 'glob', 'grep', 'edit', 'write', 'patch'] as const;

const MAX_LINE_CHARS = 2_000_000;
const MAX_RESPONSE_CHARS = 1_048_576;
const MAX_STDERR_CHARS = 10_000;
const MAX_INCOMPLETE_ITEMS = 10;
const MAX_INCOMPLETE_ITEM_CHARS = 300;
const MAX_RAW_TOOL_CALLS = 50;
const MAX_RAW_TOOL_FIELD_CHARS = 100;
const MAX_UNKNOWN_EFFECTS = 10;
const MAX_ERROR_MESSAGE_CHARS = 2000;
const MAX_TRACKED_PROCESSES = 256;

const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
const VARIANT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CATALOG_LISTENER_PATTERN = /^server listening on http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/;
const CATALOG_POLL_MS = 4000;
const CATALOG_MAX_BYTES = 8 * MAX_RESPONSE_CHARS;
const EFFORT_VERIFICATION_UNAVAILABLE = 'OPENCODE_EFFORT_VERIFICATION_UNAVAILABLE';
const LISTED_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\/\S+$/;
const SESSION_ID_PATTERN = /^ses_[A-Za-z0-9]{1,124}$/;
const VERSION_PATTERN = /^opencode v?(\S+)\s*$/m;
const VERIFIED_CLI_VERSION = '2.4.3';
const CONFIG_CHECK_TIMEOUT = 15_000;
const DATA_MOUNT_PROBE_TIMEOUT = 5000;
// Inline so the packaged bridge can launch it without a separate runtime file.
// Only the bridge owns the IPC channel; the CLI receives no control descriptor.
const EFFORT_UTILITY_LAUNCHER = `
  const { spawn } = require('node:child_process');
  let utility;
  let stopping = false;
  function stop() {
    if (stopping) return;
    stopping = true;
    if (utility && utility.exitCode === null && utility.signalCode === null) utility.kill('SIGKILL');
    if (!utility) finish(1);
  }
  function finish(code) {
    process.exitCode = code;
    if (process.connected) process.send({ reaped: true }, () => {
      if (process.connected) process.disconnect();
    });
  }
  process.on('disconnect', () => {
    if (utility) stop();
  });
  if (process.platform !== 'win32') process.on('SIGTERM', stop);
  process.on('message', message => {
    if (message === 'stop') return stop();
    if (stopping || utility || !process.connected) return;
    const { command, args, cwd, env } = message;
    utility = spawn(command, args, { cwd, env, shell: false, windowsHide: true,
      stdio: ['ignore', 'inherit', 'inherit'] });
    utility.on('error', () => { process.exitCode = 1; });
    if (utility.pid) process.send({ utilityPid: utility.pid }, () => {});
    utility.once('close', code => finish(code === 0 && !process.exitCode ? 0 : 1));
  });
`;
const execFileAsync = promisify(execFile);
const EXTENSION_POLICY = {
  policies: [
    { action: 'mcp.use', resource: '*', effect: 'deny' },
    { action: 'plugin.use', resource: '*', effect: 'deny' },
  ],
};
const REGION_UNAVAILABLE_PATTERN = /hosted outside Europe and the United States|privacy#regions/i;
const READ_TOOLS_SET: ReadonlySet<string> = new Set(OPENCODE_READ_TOOLS);
const WRITE_TOOLS_SET: ReadonlySet<string> = new Set(OPENCODE_WRITE_TOOLS);

export interface OpenCodePermissionRule {
  action: string;
  resource: string;
  effect: 'allow' | 'deny' | 'ask';
}

export interface OpenCodeAdapterOptions {
  minimumFreeBytes?: number;
  executable: string;
  prefixArgs?: readonly string[];
  allowedEnvVars?: readonly string[];
  env?: NodeJS.ProcessEnv;
  listProcesses?: () => Promise<ProcessIdentity[]>;
  containment?: 'auto' | 'none';
  bwrapPath?: string;
}

export type OpenCodeExecutionResult = ExecutionResult & {
  readonly processCleanup?: TaskRecord['processCleanup'];
  readonly openCodeCredentialCheck?: OpenCodeCredentialCheck;
  readonly effectiveEffort?: Effort;
};

export type OpenCodeExecutionContext = ExecutionContext & { writeRuntime?: OpenCodeWriteRuntime };

export function openCodeSecretReadRules(): OpenCodePermissionRule[] {
  return [
    { action: 'read', resource: '*.env', effect: 'deny' },
    { action: 'read', resource: '*.env.*', effect: 'deny' },
    { action: 'read', resource: '*.env.example', effect: 'allow' },
    { action: 'read', resource: '*.env.sample', effect: 'allow' },
    { action: 'read', resource: '*.env.template', effect: 'allow' },
    { action: 'read', resource: '*.env.dist', effect: 'allow' },
  ];
}

function buildOpenCodePermissions(writeRules: readonly OpenCodePermissionRule[] = []): OpenCodePermissionRule[] {
  return [
    { action: '*', resource: '*', effect: 'deny' },
    { action: 'read', resource: '*', effect: 'allow' },
    { action: 'glob', resource: '*', effect: 'allow' },
    { action: 'grep', resource: '*', effect: 'allow' },
    ...writeRules,
    { action: 'external_directory', resource: '*', effect: 'deny' },
    ...openCodeSecretReadRules(),
  ];
}

export function openCodeReadOnlyPermissions(): OpenCodePermissionRule[] {
  return buildOpenCodePermissions();
}

export function openCodeWritePermissions(): OpenCodePermissionRule[] {
  return buildOpenCodePermissions([
    { action: 'edit', resource: '*', effect: 'allow' },
    { action: 'edit', resource: '.', effect: 'deny' },
    { action: 'edit', resource: '..', effect: 'deny' },
    { action: 'edit', resource: '../*', effect: 'deny' },
    { action: 'edit', resource: '/*', effect: 'deny' },
    { action: 'edit', resource: '?:*', effect: 'deny' },
  ]);
}

export function openCodeConfigContent(mode: 'read-only' | 'write' = 'read-only'): string {
  const isWrite = mode === 'write';
  const permissions = isWrite ? openCodeWritePermissions() : openCodeReadOnlyPermissions();
  const agent = isWrite ? OPENCODE_WRITE_AGENT : OPENCODE_READ_AGENT;
  const description = isWrite
    ? 'Black Gravity write executor confined to the isolated copy'
    : 'Black Gravity read-only executor';
  return JSON.stringify({
    formatter: false,
    lsp: false,
    permissions,
    agents: {
      [agent]: {
        description,
        mode: 'primary',
        permissions,
      },
    },
  });
}

export function openCodeEnvironment(
  allowedEnvVars: readonly string[],
  source: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  mode: 'read-only' | 'write' = 'read-only',
): NodeJS.ProcessEnv {
  const env = cliEnvironment(allowedEnvVars, source, platform);
  const isWindows = platform === 'win32';
  for (const key of Object.keys(env)) {
    if (isWindows ? key.toUpperCase().startsWith('OPENCODE_') : key.startsWith('OPENCODE_')) {
      delete env[key];
    } else if (isWindows && key !== key.toUpperCase() && /^(?:HOME|USERPROFILE|XDG_DATA_HOME)$/i.test(key)) {
      env[key.toUpperCase()] = env[key];
      delete env[key];
    }
  }
  env.OPENCODE_DISABLE_PROJECT_CONFIG = '1';
  env.OPENCODE_CONFIG_PROJECT_DISABLE = '1';
  env.OPENCODE_DISABLE_CLAUDE_CODE = '1';
  env.OPENCODE_DISABLE_AUTOUPDATE = '1';
  env.OPENCODE_CONFIG_CONTENT = openCodeConfigContent(mode);
  return env;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function configCheckError(reason: string): BridgeError {
  return new BridgeError('OPENCODE_CONFIG_REFUSED', reason);
}

function checkConfigSources(stdout: string, globalDir: string, inline: unknown): void {
  let sources: unknown;
  try { sources = JSON.parse(stdout); } catch { /* rejected below */ }
  if (!Array.isArray(sources)) throw configCheckError('Unexpected OpenCode configuration response');
  const policyFile = path.join(globalDir, 'opencode.json');
  let directory = false;
  let policy = false;
  let document = false;
  for (const source of sources) {
    if (!isRecord(source)) throw configCheckError('Unexpected OpenCode configuration source');
    if (source.type === 'directory' && source.path === globalDir && Object.keys(source).length === 2 && !directory) {
      directory = true;
      continue;
    }
    if (source.type !== 'document' || !isRecord(source.info)) throw configCheckError('Unexpected OpenCode configuration source');
    const { info } = source;
    if ('mcp' in info && (!isRecord(info.mcp) ||
        Object.keys(info.mcp).some(key => key !== 'servers') ||
        !isRecord(info.mcp.servers) || Object.keys(info.mcp.servers).length !== 0)) {
      throw configCheckError('Residual MCP server entries or settings in an OpenCode configuration document');
    }
    if (('plugins' in info && (!Array.isArray(info.plugins) || info.plugins.length !== 0)) || 'plugin' in info) {
      throw configCheckError('Residual plugin entries or settings in an OpenCode configuration document');
    }
    if (source.path === policyFile && Object.keys(source).length === 3 && !policy && isDeepStrictEqual(info, EXTENSION_POLICY)) {
      policy = true;
    } else if (Object.keys(source).length === 2 && !document && isDeepStrictEqual(info, inline)) {
      document = true;
    } else {
      throw configCheckError('OpenCode configuration is outside the fixed file-tool policy');
    }
  }
  if (!directory || !policy || !document) throw configCheckError('OpenCode configuration policy could not be confirmed');
}

function privateConfigDirectory(env: NodeJS.ProcessEnv, cwd?: string): { root: string; directory: string } {
  const programData = Object.entries(env).find(([key]) => key.toUpperCase() === 'PROGRAMDATA')?.[1];
  const systemRoots =
    process.platform === 'linux' ? ['/etc/opencode'] :
    process.platform === 'darwin' ? ['/Library/Application Support/opencode', '/Library/Managed Preferences'] :
    process.platform === 'win32' ? [path.join(programData ?? 'C:\\ProgramData', 'opencode')] : [];
  if (systemRoots.length === 0 || systemRoots.some(root => !path.isAbsolute(root))) {
    throw configCheckError('OpenCode system configuration roots could not be confirmed');
  }
  for (const root of systemRoots) {
    try {
      lstatSync(root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
    }
    // These sources outrank the generated policy. Do not start even a probe.
    throw configCheckError('OpenCode system or managed configuration is present or unreadable');
  }
  let root: string | undefined;
  try {
    const temp = realpathSync(os.tmpdir());
    if (cwd && isInsideOrEqualDirectory(temp, realpathSync(cwd))) throw configCheckError('OpenCode configuration storage is inside the task directory');
    root = makeOwnedTempDirectory(path.join(temp, 'bg-opencode-config-'));
    const directory = path.join(root, 'opencode');
    mkdirSync(directory, { mode: 0o700 });
    writeFileSync(path.join(directory, 'opencode.json'), JSON.stringify(EXTENSION_POLICY), { mode: 0o600, flag: 'wx' });
    for (const key of Object.keys(env)) {
      if (['XDG_CONFIG_HOME', 'XDG_CONFIG_DIRS'].includes(key.toUpperCase())) delete env[key];
    }
    env.XDG_CONFIG_HOME = root;
    env.XDG_CONFIG_DIRS = root;
    return { root, directory };
  } catch (error) {
    if (root) removePrivateConfigDirectory(root);
    if (error instanceof BridgeError) throw error;
    throw configCheckError('Could not create private OpenCode configuration');
  }
}

function removePrivateConfigDirectory(root: string): void {
  rmSync(root, { recursive: true, force: true });
  removeTempDirectoryOwner(root);
}

function asNonNegativeSafeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function asNonNegativeFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function appendBoundedStderr(current: string, addition: string): string {
  const next = current ? `${current}\n${addition}` : addition;
  return next.length > MAX_STDERR_CHARS ? next.slice(-MAX_STDERR_CHARS) : next;
}

function spawnFailureError(error: unknown, secrets: readonly string[] = []): BridgeError {
  if (error instanceof BridgeError) return error;
  const raw = error instanceof Error ? error.message : String(error);
  return new BridgeError('OPENCODE_UNAVAILABLE', redactChild(`OpenCode CLI unavailable: ${raw}`, secrets));
}

const SECRET_ENV_NAME_PATTERN = /TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|CREDENTIAL/i;

function childEnvironmentSecrets(env: NodeJS.ProcessEnv): string[] {
  return Object.entries(env)
    .flatMap(([name, secret]) =>
      secret && secret.length >= 8 && SECRET_ENV_NAME_PATTERN.test(name)
        ? [secret, ...secret.split(/\r?\n/).filter(line => line !== secret && line.trim().length >= 8)]
        : [],
    )
    .sort((left, right) => right.length - left.length);
}

function redactChild(
  value: string | undefined | null,
  secrets: readonly string[],
  state?: RedactionState,
): string {
  const text = redactDiagnostic(value, state);
  if (!text || secrets.length === 0) return text;
  const replaceSecrets = (input: string): string => {
    let out = input;
    for (const secret of secrets) {
      out = out.split(secret).join('[redacted]');
    }
    return out;
  };
  const literalRedacted = replaceSecrets(text);
  const decoded = decodeJsonEscapes(text);
  if (decoded !== text && secrets.some(secret => decoded.includes(secret))) {
    return replaceSecrets(decoded);
  }
  return literalRedacted;
}

function isInsideOrEqualDirectory(
  candidatePath: string,
  directoryPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const from = platform === 'win32' ? directoryPath.toLowerCase() : directoryPath;
  const to = platform === 'win32' ? candidatePath.toLowerCase() : candidatePath;
  const relative = pathImpl.relative(from, to);
  return relative !== '..' && !relative.startsWith(`..${pathImpl.sep}`) && !pathImpl.isAbsolute(relative);
}

export function sanitizeChildPath(
  value: string | undefined,
  untrustedDirectory: string | undefined,
  platform: NodeJS.Platform = process.platform,
): string {
  if (!value) return '';
  const isWin32 = platform === 'win32';
  const delimiter = isWin32 ? ';' : ':';
  const pathImpl = isWin32 ? path.win32 : path.posix;

  let realUntrustedDir: string | undefined;
  if (untrustedDirectory !== undefined) {
    try {
      realUntrustedDir = realpathSync(untrustedDirectory);
    } catch {
      realUntrustedDir = untrustedDirectory;
    }
  }

  const kept: string[] = [];
  const seen = new Set<string>();
  for (const entry of value.split(delimiter)) {
    if (!entry || !pathImpl.isAbsolute(entry)) continue;
    let realEntry: string;
    try {
      realEntry = realpathSync(entry);
    } catch {
      continue;
    }
    if (realUntrustedDir !== undefined && isInsideOrEqualDirectory(realEntry, realUntrustedDir, platform)) {
      continue;
    }
    const dedupeKey = isWin32 ? realEntry.toLowerCase() : realEntry;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    kept.push(realEntry);
  }
  return kept.join(delimiter);
}

function applySanitizedChildPath(env: NodeJS.ProcessEnv, untrustedDirectory: string | undefined): void {
  const pathKey = process.platform === 'win32'
    ? Object.keys(env).find(key => key.toUpperCase() === 'PATH')
    : (Object.hasOwn(env, 'PATH') ? 'PATH' : undefined);
  if (pathKey !== undefined && typeof env[pathKey] === 'string') {
    env[pathKey] = sanitizeChildPath(env[pathKey], untrustedDirectory);
  }
}

interface TokenAccumulator {
  hasInput: boolean;
  input: number;
  hasOutput: boolean;
  output: number;
  hasReasoning: boolean;
  reasoning: number;
  hasCacheRead: boolean;
  cacheRead: number;
  hasTotal: boolean;
  total: number;
  hasCost: boolean;
  cost: number;
}

function createTokenAccumulator(): TokenAccumulator {
  return {
    hasInput: true,
    input: 0,
    hasOutput: true,
    output: 0,
    hasReasoning: true,
    reasoning: 0,
    hasCacheRead: true,
    cacheRead: 0,
    hasTotal: true,
    total: 0,
    hasCost: true,
    cost: 0,
  };
}

function accumulateStepFinish(acc: TokenAccumulator, part: Record<string, unknown> | undefined): void {
  const tokens = part && isRecord(part.tokens) ? part.tokens : undefined;
  const cache = tokens && isRecord(tokens.cache) ? tokens.cache : undefined;

  const input = asNonNegativeSafeInt(tokens?.input);
  if (input === undefined) acc.hasInput = false;
  else acc.input += input;

  const output = asNonNegativeSafeInt(tokens?.output);
  if (output === undefined) acc.hasOutput = false;
  else acc.output += output;

  const reasoning = asNonNegativeSafeInt(tokens?.reasoning);
  if (reasoning === undefined) acc.hasReasoning = false;
  else acc.reasoning += reasoning;

  const cacheRead = asNonNegativeSafeInt(cache?.read);
  if (cacheRead === undefined) acc.hasCacheRead = false;
  else acc.cacheRead += cacheRead;

  const total = asNonNegativeSafeInt(tokens?.total);
  if (total === undefined) acc.hasTotal = false;
  else acc.total += total;

  const cost = asNonNegativeFiniteNumber(part?.cost);
  if (cost === undefined) acc.hasCost = false;
  else acc.cost += cost;
}

function finalizeUsage(acc: TokenAccumulator, stepFinishes: number): Record<string, number> | undefined {
  if (stepFinishes === 0) return undefined;
  const usage: Record<string, number> = {};
  const inputOk = acc.hasInput && Number.isSafeInteger(acc.input);
  const outputOk = acc.hasOutput && Number.isSafeInteger(acc.output);
  const reasoningOk = acc.hasReasoning && Number.isSafeInteger(acc.reasoning);
  const cacheReadOk = acc.hasCacheRead && Number.isSafeInteger(acc.cacheRead);
  const totalOk = acc.hasTotal && Number.isSafeInteger(acc.total);

  if (inputOk) usage.input_tokens = acc.input;
  if (outputOk) usage.output_tokens = acc.output;
  if (reasoningOk) usage.thinking_tokens = acc.reasoning;
  if (cacheReadOk) usage.cache_read_tokens = acc.cacheRead;
  if (totalOk) {
    usage.total_tokens = acc.total;
  } else if (inputOk && outputOk && reasoningOk) {
    const derived = acc.input + acc.output + acc.reasoning;
    if (Number.isSafeInteger(derived)) usage.total_tokens = derived;
  }
  if (acc.hasCost && Number.isFinite(acc.cost)) usage.cost = acc.cost;

  return Object.keys(usage).length > 0 ? usage : undefined;
}

function terminationReason(signal: AbortSignal): 'cancelled' | 'timeout' {
  return signal.reason === 'timeout' ? 'timeout' : 'cancelled';
}

function terminationError(reason: 'cancelled' | 'timeout'): { code: string; message: string } {
  return reason === 'timeout'
    ? { code: 'TASK_TIMEOUT', message: 'Task execution timed out' }
    : { code: 'TASK_CANCELLED', message: 'Task cancelled' };
}

type ProviderErrorCode =
  | 'OPENCODE_REGION_UNAVAILABLE'
  | 'OPENCODE_AUTH_REQUIRED'
  | 'OPENCODE_QUOTA_EXCEEDED';

function classifyProviderError(errType: string | undefined, message: string): ProviderErrorCode | undefined {
  if (REGION_UNAVAILABLE_PATTERN.test(message)) {
    return 'OPENCODE_REGION_UNAVAILABLE';
  }
  if (errType === 'provider.auth') {
    return 'OPENCODE_AUTH_REQUIRED';
  }
  if (errType === 'provider.quota') {
    return 'OPENCODE_QUOTA_EXCEEDED';
  }
  return undefined;
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f\u0085\u2028\u2029]/;
const READ_NOT_FOUND_RE = /^File not found: (.+)(?:\n\nThe folder (.+)\.)?(?:\n\nDid you mean one of these\?\n([\s\S]*))?$/;
const MISSING_FOLDER_SEPARATOR = ' does not exist. The nearest folder that does is ';
const READ_BINARY_RE = /^Cannot read binary file: (.+)$/;
const READ_MEDIA_LIMIT_RE = /^Media exceeds 20971520 byte ingestion limit: (.+)$/;
const READ_NEGATIVE_OFFSET_RE = /^A negative offset only works for files, and (.+) is a directory$/;
const SEARCH_PATH_MISSING_RE = /^Search path does not exist: (.+)$/;
const SEARCH_NOT_DIRECTORY_RE = /^Search path is not a directory: (.+)$/;

interface ReadToolError {
  path: string;
  directories?: readonly [string, string];
  suggestions?: string;
  relativePath?: 'binary' | 'other';
  requiresRequest?: boolean;
}

function extractReadToolError(tool: string, error: string): ReadToolError | undefined {
  if (tool === 'read') {
    const notFound = READ_NOT_FOUND_RE.exec(error);
    if (notFound?.[1] !== undefined) {
      const [, , folderParagraph, suggestions] = notFound;
      let directories: ReadToolError['directories'];
      if (folderParagraph !== undefined) {
        const lastSeparatorStart = folderParagraph.length - MISSING_FOLDER_SEPARATOR.length - 1;
        const separator = folderParagraph.lastIndexOf(MISSING_FOLDER_SEPARATOR, lastSeparatorStart);
        if (separator <= 0) return undefined;
        directories = [
          folderParagraph.slice(0, separator),
          folderParagraph.slice(separator + MISSING_FOLDER_SEPARATOR.length),
        ];
      }
      return {
        path: notFound[1],
        directories,
        suggestions,
        requiresRequest: suggestions !== undefined,
      };
    }
    const binaryPath = READ_BINARY_RE.exec(error)?.[1];
    if (binaryPath !== undefined) return { path: binaryPath, relativePath: 'binary' };

    const relativePath = READ_MEDIA_LIMIT_RE.exec(error)?.[1] ?? READ_NEGATIVE_OFFSET_RE.exec(error)?.[1];
    if (relativePath !== undefined) return { path: relativePath, relativePath: 'other', requiresRequest: true };
  }
  if (tool === 'grep' || tool === 'glob') {
    const missingPath = SEARCH_PATH_MISSING_RE.exec(error)?.[1];
    if (missingPath !== undefined) return { path: missingPath };

    if (tool === 'glob') {
      const notDirectory = SEARCH_NOT_DIRECTORY_RE.exec(error)?.[1];
      if (notDirectory !== undefined) return { path: notDirectory, requiresRequest: true };
    }
  }
  return undefined;
}

function normalizeLookAlikeName(name: string): string {
  return name.normalize('NFC').replace(/[\u00a0\u202f]/g, ' ').replace(/[\u2018\u2019]/g, "'");
}

function matchesRelativeReadPath(reportedPath: string, requestedPath: string, workingDirs: readonly string[]): boolean {
  return workingDirs.some(directory => {
    const reported = path.resolve(directory, reportedPath);
    const relative = path.relative(directory, reported);
    if (!isInsideOrEqualDirectory(reported, directory) || reportedPath !== (relative.replaceAll(path.sep, '/') || '.')) return false;

    const requested = path.resolve(directory, requestedPath);
    return path.relative(path.dirname(reported), path.dirname(requested)) === '' &&
      normalizeLookAlikeName(path.basename(reported)) === normalizeLookAlikeName(path.basename(requested));
  });
}

function withinEditDistance(left: string, right: string, edits: number, leftIndex = 0, rightIndex = 0): boolean {
  if (Math.abs((left.length - leftIndex) - (right.length - rightIndex)) > edits) return false;

  while (leftIndex < left.length && rightIndex < right.length && left[leftIndex] === right[rightIndex]) {
    leftIndex += 1;
    rightIndex += 1;
  }
  if (leftIndex === left.length || rightIndex === right.length) return true;
  if (edits === 0) return false;

  return withinEditDistance(left, right, edits - 1, leftIndex + 1, rightIndex + 1) ||
    withinEditDistance(left, right, edits - 1, leftIndex + 1, rightIndex) ||
    withinEditDistance(left, right, edits - 1, leftIndex, rightIndex + 1);
}

function nameStem(name: string): string {
  return name.slice(0, name.length - path.extname(name).length) || name;
}

// This mirrors OpenCode v2.4.3; recheck it when the supported version changes.
function isSimilarSuggestion(name: string, wantedName: string): boolean {
  const candidate = name.toLowerCase();
  const wanted = wantedName.toLowerCase();
  if (candidate === wanted) return true;
  if (normalizeLookAlikeName(candidate) === normalizeLookAlikeName(wanted)) return false;

  const candidateStem = nameStem(candidate);
  const wantedStem = nameStem(wanted);
  if (candidateStem === wantedStem) return true;
  if (wantedStem.length < 3) return false;
  if (candidateStem.length >= 3 && (
    candidate.includes(wanted) || wanted.includes(candidate) ||
    candidateStem.includes(wantedStem) || wantedStem.includes(candidateStem)
  )) {
    return true;
  }
  return withinEditDistance(candidateStem, wantedStem, wantedStem.length < 5 ? 1 : 2);
}

function hasValidReadSuggestions(
  block: string,
  base: string,
  wantedName: string,
  isSafePath: (candidate: string) => boolean,
): boolean {
  const lines = block.split('\n', 4);
  if (lines.length > 3 || new Set(lines).size !== lines.length) return false;

  return lines.every(line => {
    const name = path.basename(line);
    return name !== '' && name !== '.' && name !== '..' && name !== wantedName &&
      !line.startsWith('Permission denied:') && line === path.join(base, name) &&
      isSafePath(line) && isSimilarSuggestion(name, wantedName);
  });
}

export function classifyOpenCodeReadToolError(
  tool: string,
  error: string,
  input: unknown,
  workingDirectory: string,
  secrets: readonly string[] = [],
): DeniedRead | undefined {
  if (typeof tool !== 'string' || typeof error !== 'string' || typeof workingDirectory !== 'string' || !workingDirectory) {
    return undefined;
  }
  const extracted = extractReadToolError(tool, error);
  if (extracted === undefined) {
    return undefined;
  }

  const resolvedWorkingDir = path.resolve(workingDirectory);
  let realWorkingDir: string;
  try {
    realWorkingDir = path.resolve(realpathSync(resolvedWorkingDir));
  } catch {
    realWorkingDir = resolvedWorkingDir;
  }

  const workingDirs = [resolvedWorkingDir, realWorkingDir];
  const isSafePath = (candidate: string): boolean => {
    if (CONTROL_CHAR_RE.test(candidate)) return false;
    const resolved = path.resolve(resolvedWorkingDir, candidate);
    return workingDirs.some(directory => isInsideOrEqualDirectory(resolved, directory));
  };

  const requestedPaths = isRecord(input)
    ? [input.path, input.filePath].filter(value => typeof value === 'string')
    : [];
  const [requestedPath, alternatePath] = requestedPaths;
  if (alternatePath !== undefined && alternatePath !== requestedPath) return undefined;

  const { path: reportedPath, relativePath, directories, suggestions, requiresRequest } = extracted;
  if ((requiresRequest && requestedPaths.length === 0) ||
      ![reportedPath, ...(directories ?? []), ...requestedPaths].every(isSafePath)) {
    return undefined;
  }

  // OpenCode may expand ~/, so cwd-relative resolution cannot verify the expanded path.
  const homeRelative = requestedPath === '~' || requestedPath?.startsWith('~/');
  if (relativePath !== undefined) {
    if (homeRelative && relativePath !== 'binary') return undefined;
    if (requestedPath !== undefined && !homeRelative &&
        !matchesRelativeReadPath(reportedPath, requestedPath, workingDirs)) return undefined;
  } else if (requestedPath !== undefined &&
      (requestedPath !== reportedPath || (homeRelative && directories && suggestions !== undefined))) {
    return undefined;
  }

  if (suggestions !== undefined) {
    let base = path.dirname(reportedPath);
    let wantedName = path.basename(reportedPath);
    if (directories) {
      const [missingDir, nearestDir] = directories;
      if (requestedPath === undefined || path.resolve(missingDir) !== missingDir ||
          nearestDir !== path.dirname(missingDir) ||
          !workingDirs.some(directory =>
            isInsideOrEqualDirectory(path.dirname(path.resolve(directory, requestedPath)), missingDir))) {
        return undefined;
      }
      base = nearestDir;
      wantedName = path.basename(missingDir);
    }
    if (!hasValidReadSuggestions(suggestions, base, wantedName, isSafePath)) return undefined;
  }

  return {
    toolName: tool,
    path: redactChild(requestedPath ?? reportedPath, secrets).slice(0, 1000),
    reason: redactChild(error, secrets).slice(0, 500),
  };
}

function normalizeComparableDirectory(directory: string): string {
  const resolved = realpathSync(directory);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isChildUnreaped(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

async function verifyPidNamespaceEmpty(
  link: string | undefined,
  timeoutMs = 3000,
): Promise<{ verified: boolean; remaining: number }> {
  if (!link) {
    return { verified: false, remaining: 0 };
  }
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let members: number;
    try {
      members = countPidNamespaceMembers(link);
    } catch {
      return { verified: false, remaining: 0 };
    }
    if (members === 0) {
      return { verified: true, remaining: 0 };
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return { verified: false, remaining: members };
    }
    await new Promise<void>(resolve => {
      setTimeout(resolve, Math.min(100, remainingMs));
    });
  }
}

interface ContainedCommandOptions {
  commandArgs: readonly string[];
  workingDirectory: string;
  executable: string;
  bwrapPath: string | undefined;
  writeSandbox?: readonly string[];
  writableCopy?: boolean;
  captureNamespace?: boolean;
  gateUtility?: boolean;
  env: NodeJS.ProcessEnv;
  childSecrets: readonly string[];
  context?: ExecutionContext;
  stdinText?: string;
  onExit?: () => void;
  stdoutLineLimit?: number;
  onStdoutLine: (line: string, requestStop: () => void) => void;
  onStdoutOverflow?: () => void;
  onStderrLine?: (line: string) => void;
  onStderrOverflow?: () => void;
}

interface ContainedCommandResult {
  containmentMode: 'pid-namespace' | 'process-tree';
  exitCode: number | null;
  closeSignal: NodeJS.Signals | null;
  hostStopReason: 'cancelled' | 'timeout' | undefined;
  stdinWritten: boolean;
  processCleanup: NonNullable<TaskRecord['processCleanup']>;
}

type EffortCommandTarget = Pick<ContainedCommandOptions,
  'workingDirectory' | 'executable' | 'bwrapPath' | 'writeSandbox' | 'env' | 'childSecrets' | 'context'>;

export class OpenCodeExecutionAdapter implements ExecutionAdapter {
  readonly identity: ExecutionAdapterIdentity = {
    id: 'opencode-cli',
    provider: 'opencode',
    version: OPENCODE_ADAPTER_VERSION,
  };

  // Launches inside the PID namespace report 'contained' per launch, while launches without it stay 'none'
  // because the server child started with setsid escapes identity tracking.
  readonly processContainment: ProcessContainment = 'none';

  readonly capabilities: ExecutionCapabilities = Object.freeze({
    read: 'supported',
    write: 'supported',
    sandbox: 'unsupported',
    network: 'unknown',
    skills: 'unsupported',
    resources: 'unknown',
    structuredOutput: 'unsupported',
    cancel: 'supported',
    resume: 'supported',
    observableUsage: 'supported',
    modelList: 'supported',
  });

  constructor(private readonly options: OpenCodeAdapterOptions) {
    if (!path.isAbsolute(options.executable)) {
      throw new BridgeError('OPENCODE_UNAVAILABLE', 'OpenCode executable must be an absolute path');
    }
    if (options.bwrapPath !== undefined && (!options.bwrapPath || options.bwrapPath.includes('\0') || !path.isAbsolute(options.bwrapPath))) {
      throw new BridgeError('OPENCODE_UNAVAILABLE', 'Bubblewrap path must be an absolute path');
    }
  }

  assertCraftReadable(files: readonly string[], mode: ExecutionRequest['mode']): void {
    const tools = mode === 'write' ? WRITE_TOOLS_SET : READ_TOOLS_SET;
    // Verified staged paths are already Location-relative with `/` separators. OpenCode's
    // whole-resource wildcards can span separators, unlike the bridge's project globs.
    const permissions = (mode === 'write' ? openCodeWritePermissions() : openCodeReadOnlyPermissions()).reverse()
      .filter(rule => rule.action === 'read' || rule.action === '*')
      .map(rule => {
        const pattern = rule.resource.split(/([*?])/).map(part => part === '*' ? '.*' : part === '?' ? '.' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('');
        return { effect: rule.effect, resource: new RegExp(`^${pattern}$`, process.platform === 'win32' ? 'is' : 's') };
      });
    if (this.capabilities.read !== 'supported' || !tools.has('read') || files.some(file =>
      permissions.find(rule => rule.resource.test(file))?.effect !== 'allow'
    )) {
      throw new BridgeError('CRAFT_REQUIRED', 'OpenCode’s fixed read tools do not permit reading all mandatory Anti-AI Craft input');
    }
  }

  private resolveBwrapPath(workingDirectory: string, write = false, protectedRoots: readonly string[] = []): string | undefined {
    const mode = this.options.containment ?? 'auto';
    if (mode === 'none' || process.platform !== 'linux') {
      return undefined;
    }
    if (this.options.bwrapPath !== undefined) {
      try {
        statSync(this.options.bwrapPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      }
      const trusted = resolveTrustedBwrap(this.options.bwrapPath, workingDirectory);
      if (!trusted || protectedRoots.some(root => isInsideOrEqualDirectory(trusted, root))) {
        throw new BridgeError('OPENCODE_UNAVAILABLE', 'Bubblewrap path must be outside the task working directory');
      }
      const detection = detectBubblewrap({ bwrapPath: trusted, untrustedDirectory: workingDirectory });
      return detection.available ? detection.path : undefined;
    }
    const detection = detectBubblewrap({
      untrustedDirectory: workingDirectory,
      ...(write ? { env: { PATH: '/usr/bin:/bin' } } : {}),
    });
    return detection.available && detection.path &&
      !protectedRoots.some(root => isInsideOrEqualDirectory(detection.path!, root)) ? detection.path : undefined;
  }

  assertWriteSource(workingDirectory: string): void {
    const env = openCodeEnvironment([], this.options.env ?? process.env);
    if (!env.XDG_DATA_HOME && !env.HOME && !env.USERPROFILE) return;
    const data = openCodeNativeDataDirectory(env);
    const canonical = canonicalOpenCodeDataPath(data);
    if ([data, canonical].some(directory => isInsideOrEqualDirectory(directory, workingDirectory) ||
        isInsideOrEqualDirectory(workingDirectory, directory))) {
      throw openCodeWritePathError('The project overlaps the native OpenCode data directory.',
        'Keep the project and native data in separate directories.');
    }
    if (process.platform === 'linux') assertUnaliasedOpenCodePaths([workingDirectory]);
  }

  private wrapWithContainment(
    bwrapPath: string | undefined,
    workingDirectory: string,
    executable: string,
    args: readonly string[],
    writeSandbox?: readonly string[],
    writableCopy = false,
    statusFd?: number,
  ): { command: string; args: string[]; containment: 'pid-namespace' | 'process-tree' } {
    if (!bwrapPath) {
      if (args.at(-1) !== '--version' || writeSandbox) requireOpenCodeReadContainment();
      return { command: executable, args: [...args], containment: 'process-tree' };
    }
    if (!writeSandbox) throw openCodeWriteRuntimeError();
    return {
      command: bwrapPath,
      args: [
        ...(statusFd !== undefined ? ['--json-status-fd', String(statusFd)] : []),
        ...writeSandbox,
        writableCopy ? '--bind' : '--ro-bind', workingDirectory, workingDirectory,
        '--remount-ro', '/',
        '--chdir', workingDirectory,
        '--',
        executable,
        ...args,
      ],
      containment: 'pid-namespace',
    };
  }

  private resolveExecutable(workingDirectory?: string, secrets: readonly string[] = []): string {
    let realExecutable: string;
    try {
      realExecutable = realpathSync(this.options.executable);
    } catch (error) {
      throw spawnFailureError(error, secrets);
    }
    if (workingDirectory !== undefined) {
      let realWorkingDir: string;
      try {
        realWorkingDir = realpathSync(workingDirectory);
      } catch (error) {
        throw spawnFailureError(error, secrets);
      }
      if (isInsideOrEqualDirectory(realExecutable, realWorkingDir)) {
        throw new BridgeError('OPENCODE_UNAVAILABLE', 'OpenCode executable must be outside the task working directory');
      }
    }
    return realExecutable;
  }

  private async prepareWriteSandboxData(
    bwrap: string, sandbox: ReturnType<typeof openCodeWriteSandbox>, cwd: string, writableCopy = false, signal?: AbortSignal,
  ): Promise<void> {
    const checkCancellation = () => {
      if (!signal?.aborted) return;
      const { code, message } = terminationError(terminationReason(signal));
      throw new BridgeError(code, message);
    };
    try {
      checkCancellation();
      await prepareOpenCodeWriteData(bwrap, sandbox.dataArgs, sandbox.fresh);
      // Exercise the configuration and execution mounts without starting OpenCode.
      for (const [sandboxArgs, writable] of [[sandbox.args, writableCopy], [sandbox.configArgs, false]] as const) {
        checkCancellation();
        const probe = this.wrapWithContainment(bwrap, cwd, '/bin/true', [], sandboxArgs, writable);
        try {
          await execFileAsync(probe.command, probe.args, {
            cwd: '/', env: {}, timeout: DATA_MOUNT_PROBE_TIMEOUT, killSignal: 'SIGKILL', maxBuffer: 4096,
          });
        } catch {
          throw openCodeWriteDataError('mount');
        }
      }
      checkCancellation();
      if (sandbox.fresh) {
        try { sandbox.markReady(); }
        catch { throw openCodeWriteDataError('unverified'); }
      }
    } catch (error) {
      const failure = error instanceof BridgeError ? error : openCodeWriteDataError('unverified');
      sandbox.rollback(failure);
      throw failure;
    }
  }

  async execute(request: ExecutionRequest, context?: OpenCodeExecutionContext): Promise<OpenCodeExecutionResult> {
    assertExecutionCapabilities(request, this.capabilities);
    if (request.role === 'reviewer' && request.mode !== 'read-only') {
      throw new BridgeError('INVALID_ROLE', 'The OpenCode reviewer requires read-only mode');
    }

    if (context?.signal?.aborted) {
      const reason = terminationReason(context.signal);
      return {
        taskId: request.taskId,
        status: reason,
        error: terminationError(reason),
      };
    }

    const model = request.model ?? undefined;
    if (model !== undefined && model !== '' && !MODEL_ID_PATTERN.test(model)) {
      throw new BridgeError('INVALID_MODEL', `Invalid OpenCode model identifier: ${redactDiagnostic(model).slice(0, 200)}`);
    }
    const effort = request.effort;
    if (effort !== undefined && (!effortSchema.safeParse(effort).success || !model)) {
      throw new BridgeError('INVALID_EFFORT', 'OpenCode effort requires low, medium, high, xhigh or max and a selected provider/model.');
    }

    if (request.session && !SESSION_ID_PATTERN.test(request.session.id)) {
      throw new BridgeError('INVALID_SESSION', `Invalid OpenCode session identifier: ${redactDiagnostic(request.session.id).slice(0, 200)}`);
    }

    const isWrite = request.mode === 'write';
    const agent = isWrite ? OPENCODE_WRITE_AGENT : OPENCODE_READ_AGENT;
    const allowedTools = isWrite ? WRITE_TOOLS_SET : READ_TOOLS_SET;

    const runtime = context?.writeRuntime;
    const destinations = [os.tmpdir()];
    if (runtime) destinations.push(runtime.stateDirectory, openCodeRuntimeDataPath(runtime.stateDirectory, runtime.key));
    checkDiskSpace(destinations, openCodePreparationBytes, this.options.minimumFreeBytes);
    const detectedBwrap = this.resolveBwrapPath(request.workingDirectory, isWrite, runtime && [runtime.stateDirectory, ...runtime.protectedRoots]);
    const writeBwrap = isWrite ? requireOpenCodeWriteContainment(process.platform, detectedBwrap) : undefined;
    if (isWrite && !runtime) throw openCodeWriteRuntimeError();

    if (request.session && detectedBwrap === undefined) {
      return {
        taskId: request.taskId,
        status: 'failed',
        error: {
          code: OPENCODE_RESUME_REQUIRES_PID_NAMESPACE,
          message: 'Resuming an OpenCode session requires the Bubblewrap PID namespace (Linux with bwrap available and containment auto); without it the bridge cannot confirm that the session check and the run left no processes. Start a new task instead.',
        },
      };
    }
    const env = openCodeEnvironment(
      this.options.allowedEnvVars ?? [],
      this.options.env ?? process.env,
      process.platform,
      request.mode,
    );
    applySanitizedChildPath(env, request.workingDirectory);
    env.PWD = request.workingDirectory;
    const childSecrets = childEnvironmentSecrets(env);
    const executable = this.resolveExecutable(request.workingDirectory, childSecrets);
    const bwrapPath = writeBwrap ?? requireOpenCodeReadContainment(detectedBwrap);

    const config = privateConfigDirectory(env, request.workingDirectory);
    let release: (() => void) | undefined;
    try {
      release = runtime?.acquire();
      const storage = path.join(config.root, 'storage');
      if (!runtime) mkdirSync(storage, { mode: 0o700 });
      const sandbox = openCodeWriteSandbox(request.workingDirectory, executable, config.directory, env,
        runtime ?? { stateDirectory: storage, key: 'turn', protectedRoots: [] },
        !isWrite);
      try {
        await this.prepareWriteSandboxData(bwrapPath, sandbox, request.workingDirectory, isWrite, context?.signal);
        await this.checkConfig(request.workingDirectory, env, config.directory, bwrapPath, context?.signal, sandbox.configArgs, executable);
      } catch (error) {
        if (!context?.signal?.aborted ||
            (error instanceof BridgeError && error.code === OPENCODE_WRITE_RUNTIME_CLEANUP_FAILED)) throw error;
        const reason = terminationReason(context.signal);
        return { taskId: request.taskId, status: reason, error: terminationError(reason) };
      }
      const result = await this.executeChecked(request, context, env, executable, bwrapPath, childSecrets, agent, allowedTools,
        config.root, sandbox.args, sandbox.configArgs);
      if (!isWrite) return result;
      const openCodeCredentialCheck = await compareOpenCodeWriteCredentials(bwrapPath, sandbox.comparisonArgs, result.processCleanup?.verified === true);
      return { ...result, openCodeCredentialCheck };
    } catch (error) {
      throw !isWrite && error instanceof BridgeError ? openCodeReadDiagnostic(error) : error;
    } finally {
      try {
        removePrivateConfigDirectory(config.root);
      } finally {
        release?.();
      }
    }
  }

  private async executeChecked(
    request: ExecutionRequest,
    context: ExecutionContext | undefined,
    env: NodeJS.ProcessEnv,
    executable: string,
    bwrapPath: string | undefined,
    childSecrets: readonly string[],
    agent: string,
    allowedTools: ReadonlySet<string>,
    configRoot: string,
    writeSandbox?: readonly string[],
    configSandbox?: readonly string[],
  ): Promise<OpenCodeExecutionResult> {
    const isWrite = request.mode === 'write';
    const model = request.model;
    let sessionListCleanup: NonNullable<TaskRecord['processCleanup']> | undefined;
    if (request.session || isWrite) {
      let listStdout = '';
      let listStdoutExceeded = false;
      const listContext = {
        ...context,
        signal: AbortSignal.any([AbortSignal.timeout(CONFIG_CHECK_TIMEOUT), ...(context?.signal ? [context.signal] : [])]),
      };
      const sessionListResult = await this.runContainedCommand({
        commandArgs: ['session', 'list', '--standalone', '--format', 'json'],
        workingDirectory: request.workingDirectory,
        executable,
        bwrapPath,
        writeSandbox,
        env,
        childSecrets,
        context: listContext,
        captureNamespace: true,
        onStdoutLine: line => {
          if (listStdoutExceeded) return;
          const next = `${line}\n`;
          if (listStdout.length + next.length > MAX_RESPONSE_CHARS) {
            listStdoutExceeded = true;
            return;
          }
          listStdout += next;
        },
        onStdoutOverflow: () => {
          listStdoutExceeded = true;
        },
      });
      sessionListCleanup = sessionListResult.processCleanup;

      const hostStopReason = context?.signal?.aborted ? terminationReason(context.signal) : undefined;
      if (hostStopReason) {
        return {
          taskId: request.taskId,
          status: hostStopReason,
          error: terminationError(hostStopReason),
          processCleanup: sessionListResult.processCleanup,
        };
      }

      if (listContext.signal.aborted ||
          listStdoutExceeded || sessionListResult.exitCode !== 0 || sessionListResult.closeSignal !== null ||
          !sessionListResult.processCleanup.verified) {
        if (isWrite) {
          const { code, message } = openCodeWriteRuntimeError();
          return {
            taskId: request.taskId,
            status: 'failed',
            error: { code, message },
            processCleanup: sessionListResult.processCleanup,
          };
        }
        return {
          taskId: request.taskId,
          status: 'failed',
          error: {
            code: 'OPENCODE_SESSION_NOT_FOUND',
            message: `OpenCode session ${redactChild(request.session?.id, childSecrets)} could not be confirmed`,
          },
          processCleanup: sessionListResult.processCleanup,
        };
      }

      let parsedList: unknown;
      try {
        parsedList = JSON.parse(listStdout);
      } catch {
        parsedList = undefined;
      }
      if (!Array.isArray(parsedList)) {
        const { code, message } = isWrite && !request.session
          ? openCodeWriteRuntimeError()
          : { code: 'OPENCODE_SESSION_NOT_FOUND', message: 'OpenCode did not return a valid session list' };
        return {
          taskId: request.taskId,
          status: 'failed',
          error: { code, message },
          processCleanup: sessionListResult.processCleanup,
        };
      }

      if (request.session) {
        const sessionId = request.session.id;
        let expectedDir: string;
        try {
          expectedDir = normalizeComparableDirectory(request.workingDirectory);
        } catch (error) {
          throw spawnFailureError(error, childSecrets);
        }

        const matched = parsedList.some(entry => {
          if (!isRecord(entry) || entry.id !== sessionId || typeof entry.directory !== 'string' || !entry.directory) {
            return false;
          }
          try {
            return normalizeComparableDirectory(entry.directory) === expectedDir;
          } catch {
            return false;
          }
        });
        if (!matched) {
          return {
            taskId: request.taskId,
            status: 'failed',
            error: {
              code: 'OPENCODE_SESSION_NOT_FOUND',
              message: `OpenCode session ${redactChild(sessionId, childSecrets)} does not belong to this task copy`,
            },
            processCleanup: sessionListResult.processCleanup,
          };
        }
      }
    }

    if (model && request.effort && !context?.signal?.aborted) {
      try {
        await this.checkEffort(model, request.effort, configRoot, configSandbox, {
          workingDirectory: request.workingDirectory, executable, bwrapPath, writeSandbox, env, childSecrets,
          context: {
            ...context,
            onProcessCleanup: (cleanup, pid) => {
              if (sessionListCleanup?.verified !== false) sessionListCleanup = cleanup;
              context?.onProcessCleanup?.(cleanup, pid);
            },
          },
        });
      } catch (error) {
        if (!(error instanceof BridgeError)) throw error;
        if (!context?.signal?.aborted || error.code === 'OPENCODE_EFFORT_CLEANUP_FAILED') {
          return {
            taskId: request.taskId,
            status: 'failed',
            error: { code: error.code, message: error.message },
            ...(sessionListCleanup ? { processCleanup: sessionListCleanup } : {}),
          };
        }
      }
    }
    if (context?.signal?.aborted) {
      const reason = terminationReason(context.signal);
      return {
        taskId: request.taskId,
        status: reason,
        error: terminationError(reason),
        ...(sessionListCleanup ? { processCleanup: sessionListCleanup } : {}),
      };
    }

    const commandArgs = [
      'run', '--standalone', '--format', 'json', '--archived', '--agent', agent,
      ...(model ? ['--model', request.effort ? `${model}#${request.effort}` : model] : []),
      ...(request.session ? ['--session', request.session.id] : []),
    ];

    let sessionID: string | undefined;
    let sessionMismatch: string | undefined;
    let conflictingSession = false;
    let stepSessionId: string | undefined;
    let stepStarts = 0;
    let stepFinishes = 0;
    const finishedMessages = new Set<string>();
    let missingFinishedMessage = false;
    let variantUnavailable = false;
    let protocolErrors = 0;
    let truncated = false;
    let totalResponseChars = 0;
    let stderr = '';
    const stderrState: RedactionState = {};
    const textParts = new Map<string, string>();
    const toolCalls: Array<{ tool: string; status: string }> = [];
    const latestToolCalls = new Map<string, { tool: string; status: string; detail: string }>();
    let toolCallSeq = 0;
    const incompleteItems: string[] = [];
    const classifiedToolErrorKeys = new Set<string>();
    const toolErrorItems: DeniedRead[] = [];
    let toolErrorTotal = 0;
    const errorMessages: string[] = [];
    let providerRetries = 0;
    let retryLimitStopRequested = false;
    let providerFailure: { code: string; message: string } | undefined;
    const tokenAcc = createTokenAccumulator();

    const addIncomplete = (tool: string, detail: string) => {
      if (incompleteItems.length < MAX_INCOMPLETE_ITEMS) {
        incompleteItems.push(redactChild(`${tool}: ${detail}`, childSecrets).slice(0, MAX_INCOMPLETE_ITEM_CHARS));
      }
    };

    const { containmentMode, exitCode, closeSignal, hostStopReason, processCleanup, stdinWritten } = await this.runContainedCommand({
      commandArgs,
      workingDirectory: request.workingDirectory,
      executable,
      bwrapPath,
      writeSandbox,
      writableCopy: isWrite,
      captureNamespace: true,
      env,
      childSecrets,
      context,
      stdinText: request.prompt,
      onStdoutLine: (line, requestStop) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          protocolErrors += 1;
          return;
        }
        if (!isRecord(parsed)) {
          protocolErrors += 1;
          return;
        }

        const part = isRecord(parsed.part) ? parsed.part : undefined;
        for (const candidate of [parsed.sessionID, part?.sessionID]) {
          if (typeof candidate === 'string' && candidate.length > 0) {
            if (request.session && candidate !== request.session.id) {
              if (!sessionMismatch) {
                sessionMismatch = candidate;
                requestStop();
              }
              return;
            }
            if (sessionID !== undefined && candidate !== sessionID) conflictingSession = true;
            if (sessionID === undefined) sessionID = candidate;
          }
        }

        const stepId = part?.sessionID ?? parsed.sessionID;
        if (((parsed.type === 'step_start' && part?.type === 'step-start') ||
             (parsed.type === 'step_finish' && part?.type === 'step-finish')) &&
            typeof stepId === 'string' && SESSION_ID_PATTERN.test(stepId)) stepSessionId = stepId;

        switch (parsed.type) {
          case 'text': {
            const delta = typeof part?.text === 'string' ? part.text : '';
            const partId = typeof part?.id === 'string' && part.id ? part.id : '__default__';
            const isNew = !textParts.has(partId);
            const sepCost = isNew && textParts.size > 0 ? 2 : 0;
            if (!truncated) {
              const remaining = MAX_RESPONSE_CHARS - totalResponseChars - sepCost;
              if (remaining <= 0) {
                truncated = true;
              } else {
                const kept = delta.slice(0, remaining);
                if (kept.length < delta.length) truncated = true;
                textParts.set(partId, (textParts.get(partId) ?? '') + kept);
                totalResponseChars += sepCost + kept.length;
              }
            }
            break;
          }
          case 'reasoning':
            break;
          case 'tool_use': {
            const tool = typeof part?.tool === 'string' && part.tool ? part.tool : 'unknown';
            const state = part && isRecord(part.state) ? part.state : undefined;
            const status = typeof state?.status === 'string' && state.status ? state.status : 'unknown';
            const redactedTool = redactChild(tool, childSecrets).slice(0, MAX_RAW_TOOL_FIELD_CHARS);
            const redactedStatus = redactChild(status, childSecrets).slice(0, MAX_RAW_TOOL_FIELD_CHARS);
            if (toolCalls.length < MAX_RAW_TOOL_CALLS) {
              toolCalls.push({
                tool: redactedTool,
                status: redactedStatus,
              });
            }
            const callKey = typeof part?.callID === 'string' && part.callID
              ? part.callID
              : typeof part?.id === 'string' && part.id
                ? part.id
                : `__unnamed_${toolCallSeq}`;
            toolCallSeq += 1;
            const rawError = typeof state?.error === 'string' ? state.error : undefined;
            const rawDetail = rawError && rawError.trim()
              ? rawError.trim()
              : status;
            latestToolCalls.set(callKey, { tool: redactedTool, status: redactedStatus, detail: rawDetail });
            const classifiedToolError =
              status === 'error' && allowedTools.has(tool) && rawError !== undefined
                ? classifyOpenCodeReadToolError(tool, rawError, state?.input, request.workingDirectory, childSecrets)
                : undefined;
            if (classifiedToolError) {
              if (!classifiedToolErrorKeys.has(callKey)) {
                classifiedToolErrorKeys.add(callKey);
                toolErrorTotal += 1;
                if (toolErrorItems.length < MAX_DENIED_READS) {
                  toolErrorItems.push(classifiedToolError);
                }
              }
            } else if (!allowedTools.has(tool) || (status !== 'completed' && status !== 'pending' && status !== 'running')) {
              addIncomplete(tool, rawDetail);
            }
            break;
          }
          case 'step_start':
            stepStarts += 1;
            break;
          case 'step_finish':
            stepFinishes += 1;
            accumulateStepFinish(tokenAcc, part);
            if (request.effort) {
              if (part?.type === 'step-finish' && typeof part.messageID === 'string' && part.messageID &&
                  typeof stepId === 'string' && SESSION_ID_PATTERN.test(stepId)) {
                finishedMessages.add(part.messageID);
              } else {
                missingFinishedMessage = true;
              }
            }
            break;
          case 'background_wait': {
            const jobs = Array.isArray(parsed.jobs) ? parsed.jobs.length : 0;
            addIncomplete('background_wait', jobs > 0 ? `${jobs} job(s)` : 'pending');
            break;
          }
          case 'error': {
            const errObj = isRecord(parsed.error) ? parsed.error : undefined;
            const errType = typeof errObj?.type === 'string' ? errObj.type.trim() : undefined;
            const rawMsg = typeof errObj?.message === 'string' && errObj.message.trim()
              ? errObj.message.trim()
              : typeof parsed.error === 'string' && parsed.error.trim()
                ? parsed.error.trim()
                : 'OpenCode error event';
            const redactedMsg = redactChild(rawMsg, childSecrets).slice(0, MAX_ERROR_MESSAGE_CHARS);
            errorMessages.push(redactedMsg);
            const classified = classifyProviderError(errType, redactedMsg);
            if (classified && !providerFailure) {
              providerFailure = { code: classified, message: redactedMsg };
              requestStop();
            }
            break;
          }
          case 'retry': {
            if (retryLimitStopRequested) break;
            providerRetries += 1;
            const errObj = isRecord(parsed.error) ? parsed.error : undefined;
            const errType = typeof errObj?.type === 'string' ? errObj.type.trim() : undefined;
            const errStatus = typeof errObj?.status === 'number' && Number.isFinite(errObj.status) ? errObj.status : undefined;
            const rawMsg = typeof errObj?.message === 'string' && errObj.message.trim()
              ? errObj.message.trim()
              : 'OpenCode provider retry';
            const redactedMsg = redactChild(rawMsg, childSecrets).slice(0, MAX_ERROR_MESSAGE_CHARS);
            const classified = classifyProviderError(errType, redactedMsg);
            if (classified && !providerFailure) {
              providerFailure = { code: classified, message: redactedMsg };
              requestStop();
            }
            if (providerRetries > MAX_OPENCODE_PROVIDER_RETRIES) {
              if (!providerFailure) {
                const typeLabel = errType ? redactChild(errType, childSecrets).slice(0, 100) : 'unknown';
                const statusLabel = errStatus !== undefined ? String(errStatus) : 'unknown';
                const message = redactChild(
                  `OpenCode exceeded provider retry limit (${MAX_OPENCODE_PROVIDER_RETRIES}) after ${typeLabel} (${statusLabel}): ${redactedMsg}`,
                  childSecrets,
                ).slice(0, MAX_ERROR_MESSAGE_CHARS);
                providerFailure = { code: 'OPENCODE_RETRY_LIMIT', message };
              }
              retryLimitStopRequested = true;
              requestStop();
            }
            break;
          }
          default:
            break;
        }
      },
      onStdoutOverflow: () => {
        protocolErrors += 1;
      },
      onStderrLine: line => {
        if (request.effort && /variant unavailable/i.test(line)) variantUnavailable = true;
        const redacted = redactChild(line, childSecrets, stderrState);
        stderr = appendBoundedStderr(stderr, redacted);
        const lower = redacted.toLowerCase();
        if (lower.includes('permission requested:') || lower.includes('auto-rejecting')) {
          addIncomplete('permission', redacted);
        }
      },
      onStderrOverflow: () => {
        stderr = appendBoundedStderr(stderr, '[stderr line truncated]');
      },
    });

    for (const item of latestToolCalls.values()) {
      if (item.status === 'pending' || item.status === 'running') {
        addIncomplete(item.tool, item.detail);
      }
    }

    const response = redactChild([...textParts.values()].join('\n\n'), childSecrets);
    const usage = finalizeUsage(tokenAcc, stepFinishes);
    const session = sessionID ? { id: sessionID } : undefined;
    const isCompleted =
      !hostStopReason &&
      !sessionMismatch &&
      !providerFailure &&
      incompleteItems.length === 0 &&
      exitCode === 0 &&
      closeSignal === null &&
      errorMessages.length === 0 &&
      !variantUnavailable &&
      protocolErrors === 0 &&
      !truncated &&
      stepFinishes > 0;

    const unknownEffects = isCompleted
      ? []
      : [...latestToolCalls.values()]
          .filter(item => item.status === 'pending' || item.status === 'running')
          .slice(0, MAX_UNKNOWN_EFFECTS)
          .map(({ tool, status }) => ({ tool, status }));

    if (isWrite && !isCompleted && stepStarts > stepFinishes && unknownEffects.length < MAX_UNKNOWN_EFFECTS) {
      if (!unknownEffects.some(item => item.tool === 'unknown' && item.status === 'interrupted')) {
        unknownEffects.push({ tool: 'unknown', status: 'interrupted' });
      }
    }

    const withUnknownEffects = (message: string): string => {
      if (unknownEffects.length === 0) return message;
      const summary = unknownEffects.map(item => `${item.tool}(${item.status})`).join(', ');
      return redactChild(`${message}; effects unknown for: ${summary}; inspect the copy before reuse`, childSecrets);
    };

    const baseRaw = {
      provider: 'opencode',
      containment: containmentMode,
      exitCode,
      signal: closeSignal,
      sessionID: sessionID ? redactChild(sessionID, childSecrets) : null,
      stepFinishes,
      textParts: textParts.size,
      toolCalls,
      protocolErrors,
      truncated,
      ...(providerRetries > 0 ? { providerRetries } : {}),
      ...(unknownEffects.length > 0 ? { unknownEffects } : {}),
      ...(usage ? { usage } : {}),
    };
    const common = {
      taskId: request.taskId,
      ...(session ? { session } : {}),
      ...(usage ? { usage } : {}),
      processCleanup,
      ...(stdinWritten && stepSessionId && stepSessionId === sessionID && !sessionMismatch && !conflictingSession && protocolErrors === 0
        ? { promptDelivery: { transport: 'opencode-run-stdin' as const, sessionId: stepSessionId } } : {}),
    };

    if (hostStopReason) {
      const err = terminationError(hostStopReason);
      return {
        ...common,
        raw: baseRaw,
        status: hostStopReason,
        error: {
          code: err.code,
          message: withUnknownEffects(err.message),
        },
      };
    }

    if (sessionMismatch) {
      return {
        ...common,
        raw: baseRaw,
        status: 'failed',
        error: {
          code: 'OPENCODE_SESSION_MISMATCH',
          message: withUnknownEffects(
            redactChild(
              `OpenCode returned session ${sessionMismatch} instead of requested session ${request.session?.id ?? ''}`,
              childSecrets,
            ),
          ),
        },
      };
    }

    if (providerFailure) {
      return {
        ...common,
        raw: baseRaw,
        status: 'failed',
        error: {
          code: providerFailure.code,
          message: withUnknownEffects(providerFailure.message),
        },
      };
    }

    if (incompleteItems.length > 0) {
      return {
        ...common,
        raw: baseRaw,
        status: 'failed',
        error: {
          code: 'EXECUTION_INCOMPLETE',
          message: withUnknownEffects(`OpenCode run incomplete: ${incompleteItems.join('; ')}`),
        },
      };
    }

    if (!variantUnavailable && (exitCode !== 0 || closeSignal !== null || errorMessages.length > 0 || protocolErrors > 0 || truncated)) {
      const detail = errorMessages.length > 0
        ? errorMessages.join('; ')
        : stderr.trim()
          ? stderr.trim()
          : closeSignal !== null
            ? `OpenCode terminated with signal ${closeSignal}`
            : exitCode !== 0
              ? `OpenCode exited with code ${exitCode ?? 'unknown'}`
              : protocolErrors > 0
                ? `OpenCode emitted ${protocolErrors} protocol error(s)`
                : 'OpenCode response exceeded 1048576 characters and was truncated';
      return {
        ...common,
        raw: baseRaw,
        status: 'failed',
        error: {
          code: 'OPENCODE_PROCESS_FAILED',
          message: withUnknownEffects(redactChild(detail, childSecrets)),
        },
      };
    }

    if (request.effort && (stepFinishes === 0 || variantUnavailable)) {
      return {
        ...common,
        raw: { ...baseRaw, response, effortVerification: 'unavailable' },
        status: 'failed',
        error: {
          code: EFFORT_VERIFICATION_UNAVAILABLE,
          message: withUnknownEffects(variantUnavailable
            ? 'OpenCode reported Variant unavailable during the run.'
            : 'OpenCode produced no finished step to verify the requested effort.'),
        },
      };
    }

    if (stepFinishes === 0) {
      return {
        ...common,
        raw: baseRaw,
        status: 'failed',
        error: {
          code: 'OPENCODE_PROCESS_FAILED',
          message: withUnknownEffects('OpenCode run produced no finished step'),
        },
      };
    }

    const toolErrors: DeniedReads | undefined = toolErrorTotal > 0
      ? { total: toolErrorTotal, items: toolErrorItems }
      : undefined;

    let effortVerification: 'confirmed' | 'mismatch' | 'unavailable' | undefined;
    let effectiveEffort: Effort | undefined;
    if (model && request.effort) {
      effortVerification = 'unavailable';
      if (!context?.signal?.aborted && processCleanup.verified && sessionID && SESSION_ID_PATTERN.test(sessionID) &&
          stepSessionId === sessionID && !conflictingSession && !missingFinishedMessage && finishedMessages.size > 0) {
        const verification = await this.verifyEffort(sessionID, model, request.effort, finishedMessages, {
          workingDirectory: request.workingDirectory, executable, bwrapPath, writeSandbox, env, childSecrets, context,
        });
        effortVerification = verification.status;
        if (verification.cleanup) common.processCleanup = verification.cleanup;
        if (effortVerification === 'confirmed') effectiveEffort = request.effort;
      }
      if (context?.signal?.aborted && common.processCleanup.verified) {
        const reason = terminationReason(context.signal);
        return { ...common, raw: { ...baseRaw, response, effortVerification: 'unavailable' },
          status: reason, error: terminationError(reason) };
      }
      if (effortVerification !== 'confirmed') {
        return {
          ...common,
          raw: { ...baseRaw, response, effortVerification },
          status: 'failed',
          error: effortVerification === 'mismatch'
            ? { code: 'OPENCODE_EFFORT_MISMATCH', message: 'OpenCode session metadata differs from the requested model or effort.' }
            : { code: EFFORT_VERIFICATION_UNAVAILABLE, message: 'OpenCode did not confirm the effort used for the completed turn.' },
        };
      }
    }

    return {
      ...common,
      raw: {
        ...baseRaw, response,
        ...(effortVerification ? { effortVerification } : {}),
        ...(effectiveEffort ? { effectiveEffort } : {}),
      },
      ...(effectiveEffort ? { effectiveEffort } : {}),
      status: 'completed',
      response,
      ...(toolErrors ? { toolErrors } : {}),
    };
  }

  private async checkEffort(
    model: string, effort: Effort, configRoot: string, configSandbox: readonly string[] | undefined, target: EffortCommandTarget,
  ): Promise<void> {
    const unavailable = () => new BridgeError('OPENCODE_EFFORT_CATALOG_UNAVAILABLE',
      'OpenCode did not return a valid private effort catalog.');
    const cleanupFailed = () => new BridgeError('OPENCODE_EFFORT_CLEANUP_FAILED',
      'Could not confirm cleanup of a private OpenCode effort catalog process.');
    const catalogDirectory = path.join(configRoot, 'catalog');
    mkdirSync(catalogDirectory, { mode: 0o700 });
    const password = randomBytes(32).toString('hex');
    const serverEnv: NodeJS.ProcessEnv = { ...target.env, PWD: catalogDirectory, OPENCODE_PASSWORD: password };
    for (const key of Object.keys(serverEnv)) {
      if (/_proxy$/i.test(key)) delete serverEnv[key];
    }
    // Only serve opens the lineage database. The API client needs the
    // private policy and loopback authentication, with no proxy or provider credentials.
    const clientEnv: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(target.env)) {
      if (/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|SYSTEMDRIVE|OPENCODE_.*|XDG_CONFIG_(HOME|DIRS))$/i.test(key)) {
        clientEnv[key] = value;
      }
    }
    Object.assign(clientEnv, {
      OPENCODE_PASSWORD: password,
      HOME: catalogDirectory, USERPROFILE: catalogDirectory, APPDATA: catalogDirectory, LOCALAPPDATA: catalogDirectory,
      XDG_DATA_HOME: catalogDirectory, XDG_STATE_HOME: catalogDirectory, XDG_CACHE_HOME: catalogDirectory,
      XDG_RUNTIME_DIR: catalogDirectory,
      TMPDIR: catalogDirectory, TEMP: catalogDirectory, TMP: catalogDirectory, PWD: catalogDirectory,
    });

    const stop = new AbortController();
    const exited = new AbortController();
    const deadline = AbortSignal.timeout(CONFIG_CHECK_TIMEOUT);
    const signals = [deadline, ...(target.context?.signal ? [target.context.signal] : [])];
    const childSecrets = [...target.childSecrets, password];
    let unverifiedCleanup = false;
    const lifecycle = {
      ...target.context,
      onProcessCleanup: (cleanup: NonNullable<TaskRecord['processCleanup']>, pid?: number) => {
        unverifiedCleanup ||= !cleanup.verified;
        target.context?.onProcessCleanup?.(cleanup, pid);
      },
    };
    let publishPort!: (port: number | undefined) => void;
    const ready = new Promise<number | undefined>(resolve => { publishPort = resolve; });
    let port: number | undefined;
    let outputSize = 0;
    const invalidateListener = () => exited.abort();
    const server = this.runContainedCommand({
      ...target,
      commandArgs: ['serve', '--hostname', '127.0.0.1', '--port', '0'],
      workingDirectory: catalogDirectory,
      // model.list qualifies its location inside serve. Expose only the validated task copy.
      writeSandbox: target.writeSandbox && [
        ...target.writeSandbox, '--ro-bind', target.workingDirectory, target.workingDirectory,
      ],
      env: serverEnv,
      childSecrets,
      captureNamespace: true,
      stdoutLineLimit: MAX_STDERR_CHARS,
      context: { ...lifecycle, signal: AbortSignal.any([...signals, stop.signal, exited.signal]) },
      onExit: invalidateListener,
      onStdoutLine: line => {
        outputSize += line.length + 1;
        if (outputSize > MAX_STDERR_CHARS) return invalidateListener();
        const listener = CATALOG_LISTENER_PATTERN.exec(line);
        if (!listener) {
          if (line.startsWith('server listening')) invalidateListener();
          return;
        }
        const advertisedPort = Number(listener[1]);
        if (port !== undefined || advertisedPort > 65535) return invalidateListener();
        port = advertisedPort;
        publishPort(port);
      },
      onStdoutOverflow: invalidateListener,
      onStderrLine: line => {
        outputSize += line.length + 1;
        if (outputSize > MAX_STDERR_CHARS) invalidateListener();
      },
      onStderrOverflow: invalidateListener,
    }).catch(() => undefined).finally(invalidateListener);

    const signal = AbortSignal.any([...signals, exited.signal]);
    const failIfAborted = () => publishPort(undefined);
    signal.addEventListener('abort', failIfAborted, { once: true });
    try {
      if (signal.aborted) failIfAborted();
      const serverPort = await ready;
      if (serverPort === undefined) throw unavailable();
      signal.throwIfAborted();
      const args = [
        'api', 'model.list',
        '--param', `location[directory]=${target.workingDirectory}`,
        '--server', `http://127.0.0.1:${serverPort}`,
      ];
      const pollUntil = performance.now() + CATALOG_POLL_MS;
      for (;;) {
        signal.throwIfAborted();
        let stdout = '';
        let outputBytes = 0;
        const oversized = new AbortController();
        const countOutput = (line: string) => {
          outputBytes += Buffer.byteLength(line) + 1;
          if (outputBytes > CATALOG_MAX_BYTES) oversized.abort();
        };
        const query = await this.runContainedCommand({
          ...target,
          commandArgs: args,
          workingDirectory: catalogDirectory,
          writeSandbox: configSandbox,
          writableCopy: true,
          env: clientEnv,
          childSecrets,
          context: { ...lifecycle, signal: AbortSignal.any([
            signal, oversized.signal, ...(target.bwrapPath ? [AbortSignal.timeout(5000)] : []),
          ]) },
          captureNamespace: true,
          gateUtility: true,
          stdoutLineLimit: CATALOG_MAX_BYTES,
          onStdoutLine: line => {
            countOutput(line);
            if (!oversized.signal.aborted) stdout += `${line}\n`;
          },
          onStdoutOverflow: () => oversized.abort(),
          onStderrLine: countOutput,
          onStderrOverflow: () => oversized.abort(),
        });
        if (!query.processCleanup.verified) throw cleanupFailed();
        signal.throwIfAborted();
        if (oversized.signal.aborted || query.hostStopReason ||
            query.exitCode !== 0 || query.closeSignal !== null) throw unavailable();
        const result = catalogEffort(stdout, target.workingDirectory, model, effort);
        if (result === 'invalid') throw unavailable();
        if (result === 'available') return;
        const remaining = pollUntil - performance.now();
        if (remaining <= 0) {
          const displayModel = redactChild(model, target.childSecrets).slice(0, 200);
          if (result === 'model-missing') {
            throw new BridgeError('MODEL_NOT_AVAILABLE', `OpenCode effort catalog does not list ${displayModel}.`);
          }
          throw new BridgeError('OPENCODE_EFFORT_UNAVAILABLE', `OpenCode model ${displayModel} does not list effort ${effort}.`);
        }
        await delay(Math.min(250, remaining), undefined, { signal });
      }
    } catch (error) {
      if (error instanceof BridgeError) throw error;
      throw unavailable();
    } finally {
      signal.removeEventListener('abort', failIfAborted);
      stop.abort();
      const result = await server;
      if (unverifiedCleanup) throw cleanupFailed();
      if (!result) throw unavailable();
    }
  }

  private async verifyEffort(
    sessionId: string, model: string, effort: Effort, finishedMessages: ReadonlySet<string>, target: EffortCommandTarget,
  ): Promise<{ status: 'confirmed' | 'mismatch' | 'unavailable'; cleanup?: NonNullable<TaskRecord['processCleanup']> }> {
    const timeout = AbortSignal.timeout(CONFIG_CHECK_TIMEOUT);
    const signal = target.context?.signal ? AbortSignal.any([target.context.signal, timeout]) : timeout;
    const exported = exportedEffortReader(sessionId, model, effort, finishedMessages);
    let invalid = false;
    let result: ContainedCommandResult;
    try {
      result = await this.runContainedCommand({
        ...target,
        commandArgs: ['session', 'export', sessionId, '--standalone', '--sanitize'],
        captureNamespace: true,
        gateUtility: true,
        stdoutLineLimit: MAX_RESPONSE_CHARS,
        context: { ...target.context, signal },
        onStdoutLine: (line, stop) => {
          if (invalid) return;
          const error = exported.write(line);
          invalid = error !== undefined;
          if (error === 'overflow') stop();
        },
        onStdoutOverflow: () => { invalid = true; },
        onStderrLine: () => { invalid = true; },
        onStderrOverflow: () => { invalid = true; },
      });
    } catch (error) {
      if (error instanceof BridgeError && error.code === 'OPENCODE_UNAVAILABLE') return { status: 'unavailable' };
      throw error;
    }
    const cleanup = result.processCleanup;
    if (signal.aborted || invalid || result.exitCode !== 0 || result.closeSignal !== null || !cleanup.verified) {
      return { status: 'unavailable', cleanup };
    }
    return { status: exported.finish(), cleanup };
  }

  private async runContainedCommand(options: ContainedCommandOptions): Promise<ContainedCommandResult> {
    const {
      commandArgs,
      workingDirectory,
      executable,
      bwrapPath,
      writeSandbox,
      writableCopy,
      captureNamespace,
      gateUtility,
      env,
      childSecrets,
      context,
      stdinText,
      onExit,
      stdoutLineLimit,
      onStdoutLine,
      onStdoutOverflow,
      onStderrLine,
      onStderrOverflow,
    } = options;

    const prefixArgs = this.options.prefixArgs ? [...this.options.prefixArgs] : [];
    const args = [...prefixArgs, ...commandArgs];

    const isPosix = process.platform !== 'win32';
    const usePidNamespace = bwrapPath !== undefined;
    const gated = gateUtility === true && !usePidNamespace;
    const listProcesses = gated ? async () => {
      const capture = new AbortController();
      try {
        return await Promise.race([
          this.options.listProcesses?.() ?? listProcessIdentities({ signal: capture.signal }),
          delay(PROCESS_LISTING_TIMEOUT_MS, undefined, { signal: capture.signal }).then(() => {
            throw new Error('OpenCode utility process listing timed out');
          }),
        ]);
      } finally {
        capture.abort();
      }
    } : this.options.listProcesses ?? listProcessIdentities;
    // Read the actual namespace init before allowing lineage data to be reused.
    const statusFd = usePidNamespace && (writableCopy || captureNamespace) ? 3 : undefined;
    const launch = this.wrapWithContainment(bwrapPath, workingDirectory, executable, args, writeSandbox, writableCopy, statusFd);
    const containmentMode = launch.containment;
    const spawnedAt = Date.now();
    let child: ChildProcess;
    try {
      child = spawn(gated ? process.execPath : launch.command, gated
        ? ['--input-type=commonjs', '-e', EFFORT_UTILITY_LAUNCHER]
        : launch.args, {
        cwd: gated ? path.dirname(process.execPath) : workingDirectory,
        env: gated ? { SystemRoot: process.env.SystemRoot } : env,
        detached: isPosix,
        windowsHide: true,
        shell: false,
        stdio: [stdinText !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe',
          ...(gated ? ['ipc' as const] : statusFd !== undefined ? ['pipe' as const] : [])],
      });
    } catch (error) {
      throw spawnFailureError(error, childSecrets);
    }

    if (isPosix && !usePidNamespace) {
      registerOwnedProcessGroup(child);
    }

    let childClosed = false;
    let exitCode: number | null = null;
    let closeSignal: NodeJS.Signals | null = null;
    let utilityReleased = false;
    let utilityReaped = false;
    let utilityPid: number | undefined;
    if (gated) {
      child.on('message', (message: { reaped?: boolean; utilityPid?: number }) => {
        if (message.reaped) utilityReaped = true;
        if (message.utilityPid !== undefined) utilityPid = message.utilityPid;
      });
    }

    const tracked = new Map<string, ProcessIdentity>();
    let rootStart: string | undefined;
    let namespaceInit: ProcessIdentity | undefined;
    let stoppedNamespaceInit = false;
    let capturedNsLink: string | undefined;
    let trackingFailed = false;
    let statusText = '';
    const statusStream = statusFd === undefined ? undefined : child.stdio[statusFd];
    let resolveNamespaceInit: (() => void) | undefined;
    const captureNamespaceInit = statusStream && new Promise<void>(resolve => { resolveNamespaceInit = resolve; });
    statusStream?.on('error', () => {});
    statusStream?.once('close', () => resolveNamespaceInit?.());
    statusStream?.on('data', (chunk: Buffer) => {
      if (statusText.length + chunk.length > 4096 || namespaceInit || child.pid === undefined || !isChildUnreaped(child)) return;
      statusText += chunk.toString('utf8');
      const pid = parseBwrapStatus(statusText).childPid;
      if (pid === undefined || pid <= 1 || pid === child.pid) return;
      try {
        const start = readProcessStart(pid);
        const link = readlinkSync(`/proc/${pid}/ns/pid`);
        const status = readFileSync(`/proc/${pid}/status`, 'utf8');
        const parent = /^PPid:\s+(\d+)$/m.exec(status)?.[1];
        if (start && parent === String(child.pid) && link !== readlinkSync('/proc/self/ns/pid')) {
          capturedNsLink = link;
          namespaceInit = { pid, parentPid: child.pid, start };
          resolveNamespaceInit?.();
        }
      } catch {
        // A child that already ended will be accounted for by Bubblewrap's exit.
      }
    });
    const recordTracked = (list: readonly ProcessIdentity[]): ProcessIdentity[] => {
      if (child.pid === undefined) return [];
      const seeds: Array<{ pid: number; start?: string }> = [
        ...(rootStart !== undefined ? [{ pid: child.pid, start: rootStart }] : []),
        ...tracked.values(),
      ];
      const matched = expandMatchedTargets(list, seeds);
      for (const proc of matched) {
        if (proc.pid === child.pid && proc.start === rootStart) continue;
        const key = `${proc.pid}\0${proc.start}`;
        if (tracked.has(key)) continue;
        if (tracked.size >= MAX_TRACKED_PROCESSES) {
          trackingFailed = true;
          break;
        }
        tracked.set(key, proc);
      }
      return matched;
    };

    let initialCaptureDone = false;
    const initialCapturePromise = (async () => {
      if (child.pid === undefined) {
        trackingFailed = true;
        return;
      }
      if (usePidNamespace && statusStream) {
        // Let Bubblewrap report its namespace before writing stdin or stopping.
        // Keep the readiness wait bounded even if mount setup hangs.
        let deadline: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            captureNamespaceInit,
            new Promise<void>(resolve => { deadline = setTimeout(resolve, 500); }),
          ]);
        } finally {
          clearTimeout(deadline);
        }
        return;
      }
      if (usePidNamespace) {
        let selfNsLink: string;
        try {
          selfNsLink = readlinkSync('/proc/self/ns/pid');
        } catch {
          trackingFailed = true;
          return;
        }
        const deadline = Date.now() + 500;
        for (;;) {
          let list: ProcessIdentity[];
          try {
            list = await listProcesses();
          } catch {
            trackingFailed = true;
            return;
          }
          if (childClosed || !isChildUnreaped(child)) {
            trackingFailed = true;
            return;
          }
          const directChildren = list.filter(p => p.parentPid === child.pid);
          for (const directChild of directChildren) {
            try {
              const nsLink = readlinkSync(`/proc/${directChild.pid}/ns/pid`);
              if (nsLink && nsLink !== selfNsLink) {
                capturedNsLink = nsLink;
                return;
              }
            } catch {
              // Child may have exited or not be readable yet; keep checking.
            }
          }
          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) {
            trackingFailed = true;
            return;
          }
          await new Promise<void>(resolve => {
            const t = setTimeout(resolve, Math.min(10, remainingMs));
            t.unref();
          });
        }
      }
      try {
        const list = await listProcesses();
        if (childClosed || !isChildUnreaped(child)) {
          trackingFailed = true;
          return;
        }
        const rootEntry = list.find(p => p.pid === child.pid &&
          (!gated || (p.parentPid === process.pid && Number.isFinite(startOrder(p)))));
        if (rootEntry) {
          rootStart = rootEntry.start;
          recordTracked(list);
        } else {
          trackingFailed = true;
        }
      } catch {
        trackingFailed = true;
      }
    })().finally(() => {
      initialCaptureDone = true;
    });

    let hostStopReason: 'cancelled' | 'timeout' | undefined;
    let stopRequested = false;
    let stopPromise: Promise<void> | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    let resolveGrace: (() => void) | undefined;
    const graceElapsedPromise = new Promise<void>(resolve => {
      resolveGrace = resolve;
    });

    const clearGrace = () => {
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = undefined;
      }
      resolveGrace?.();
      resolveGrace = undefined;
    };
    const startGrace = () => {
      graceTimer = setTimeout(() => {
        if (child.connected) {
          // The IPC drain deadline elapsed. Give a live launcher time to
          // reap via its disconnect handler before forced tree cleanup.
          child.disconnect();
          if (!utilityReaped && isChildUnreaped(child)) {
            graceTimer = setTimeout(clearGrace, OPENCODE_TERMINATION_GRACE_MS);
            graceTimer.unref();
            return;
          }
        }
        clearGrace();
      }, OPENCODE_TERMINATION_GRACE_MS);
      graceTimer.unref();
    };
    const sendToLauncher = (message: 'stop' | {
      command: string; args: readonly string[]; cwd: string; env: NodeJS.ProcessEnv;
    }) => {
      if (childClosed || !isChildUnreaped(child) || !child.connected) return;
      child.send(message, error => {
        // A failed write can race a buffered reaping acknowledgement.
        // Enter bounded cleanup without closing the IPC read side here.
        if (error && !childClosed) stop('caller');
      });
    };

    type StopReason = 'host-cancelled' | 'host-timeout' | 'caller';
    const stop = (reason: StopReason) => {
      stopRequested = true;
      if (reason === 'host-cancelled') hostStopReason ??= 'cancelled';
      else if (reason === 'host-timeout') hostStopReason ??= 'timeout';
      if (stopPromise) return;
      stopPromise = (async () => {
        await initialCapturePromise;
        if (gated) {
          // Capture surviving descendants before asking the launcher to stop
          // the foreground CLI by its own ChildProcess handle (also on Windows).
          if (utilityReleased && isChildUnreaped(child)) {
            try { recordTracked(await listProcesses()); } catch { trackingFailed = true; }
          }
          if (!childClosed) {
            sendToLauncher('stop');
            startGrace();
          }
          return;
        }
        if (childClosed || !isChildUnreaped(child) || child.pid === undefined) {
          clearGrace();
          return;
        }
        if (usePidNamespace) {
          graceTimer = setTimeout(clearGrace, OPENCODE_TERMINATION_GRACE_MS);
          graceTimer.unref();
          if (namespaceInit && verifyProcessIdentity(namespaceInit)) {
            try {
              process.kill(namespaceInit.pid, 'SIGKILL');
              stoppedNamespaceInit = true;
              return;
            } catch {
              // Fall back to killing the wrapper and verifying the namespace.
            }
          }
          try {
            child.kill('SIGKILL');
          } catch {
            // Ignore if already exited
          }
          return;
        }
        let freshList: ProcessIdentity[] | undefined;
        try {
          freshList = await listProcesses();
        } catch {
          trackingFailed = true;
        }
        if (childClosed || !isChildUnreaped(child) || child.pid === undefined) {
          clearGrace();
          return;
        }
        if (freshList !== undefined) {
          const rootInFresh = rootStart !== undefined && freshList.some(
            p => p.pid === child.pid && p.start === rootStart,
          );
          const matched = recordTracked(freshList);
          if (process.platform === 'win32') {
            if (rootInFresh && isChildUnreaped(child)) {
              try { child.kill(); } catch { /* ignore */ }
            }
          } else {
            if (rootInFresh && isChildUnreaped(child) && child.pid > 1) {
              try {
                process.kill(-child.pid, 'SIGTERM');
              } catch {
                if (isChildUnreaped(child)) {
                  try { child.kill('SIGTERM'); } catch { /* ignore */ }
                }
              }
            }
            for (const proc of matched) {
              if (proc.pid !== child.pid && proc.pid > 1 && verifyProcessIdentity(proc)) {
                try { process.kill(proc.pid, 'SIGTERM'); } catch { /* ignore */ }
              }
            }
          }
        }
        if (!childClosed) {
          graceTimer = setTimeout(() => {
            graceTimer = undefined;
            resolveGrace?.();
            resolveGrace = undefined;
          }, OPENCODE_TERMINATION_GRACE_MS);
          graceTimer.unref();
        } else {
          clearGrace();
        }
      })();
    };

    const requestStop = () => {
      stop('caller');
    };

    const stdoutParser = new LineParser(
      line => onStdoutLine(line, requestStop),
      stdoutLineLimit ?? MAX_LINE_CHARS,
      onStdoutOverflow,
    );
    const stderrParser = new LineParser(
      line => onStderrLine?.(line),
      MAX_LINE_CHARS,
      onStderrOverflow,
    );

    const onStdoutData = (chunk: Buffer) => stdoutParser.write(chunk);
    const onStderrData = (chunk: Buffer) => stderrParser.write(chunk);
    let stdinWritten = false;
    let stdinError = false;
    const onStdinError = () => {
      // Ignore EPIPE / closed stdin when child exits early or fails to spawn.
      stdinError = true;
    };
    const onStreamError = () => {
      // Ignore stream errors; exit/close or child error governs settlement.
    };

    const onAbort = () => {
      if (!context?.signal) return;
      stop(terminationReason(context.signal) === 'timeout' ? 'host-timeout' : 'host-cancelled');
    };

    let pollInFlight: Promise<void> | undefined;
    const pollTimer = !usePidNamespace
      ? setInterval(() => {
          if (childClosed || pollInFlight || child.pid === undefined || !initialCaptureDone) return;
          pollInFlight = Promise.resolve().then(() => listProcesses()).then(
            list => {
              if (captureNamespace || !childClosed) recordTracked(list);
            },
            () => {
              trackingFailed = true;
            },
          ).finally(() => {
            pollInFlight = undefined;
          });
        }, 1000)
      : undefined;
    pollTimer?.unref();

    const cleanupListeners = () => {
      if (pollTimer) clearInterval(pollTimer);
      clearGrace();
      context?.signal?.removeEventListener('abort', onAbort);
      child.stdin?.removeListener('error', onStdinError);
      statusStream?.destroy();
      child.stdout?.removeListener('data', onStdoutData);
      child.stdout?.removeListener('error', onStreamError);
      child.stderr?.removeListener('data', onStderrData);
      child.stderr?.removeListener('error', onStreamError);
    };

    let spawnError: Error | undefined;
    if (onExit) child.once('exit', onExit);
    if (gated) {
      // Exit can precede buffered IPC messages. EOF without acknowledgement
      // starts cleanup even if descendants still hold stdout/stderr open.
      child.once('disconnect', () => { if (!utilityReaped) stop('caller'); });
    }
    const closePromise = new Promise<void>(resolve => {
      const onChildError = (error: Error) => {
        if (childClosed || (captureNamespace && child.pid !== undefined)) return;
        childClosed = true;
        spawnError = error;
        child.removeListener('close', onClose);
        resolve();
      };
      const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
        if (childClosed) return;
        childClosed = true;
        exitCode = code;
        closeSignal = signal;
        child.removeListener('error', onChildError);
        clearGrace();
        resolve();
      };
      child.once('error', onChildError);
      child.once('close', onClose);
    });

    child.stdin?.on('error', onStdinError);
    child.stdout?.on('data', onStdoutData);
    child.stdout?.on('error', onStreamError);
    child.stderr?.on('data', onStderrData);
    child.stderr?.on('error', onStreamError);

    if (context?.signal) {
      if (context.signal.aborted) {
        onAbort();
      } else {
        context.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    let startHookError: unknown;
    let hasStartHookError = false;
    if (child.pid !== undefined && (context?.onProcessLaunch || context?.onProcessStarted)) {
      try {
        context?.onProcessLaunch?.({ containment: usePidNamespace ? 'contained' : 'none' });
        context.onProcessStarted?.(child.pid);
      } catch (error) {
        startHookError = error;
        hasStartHookError = true;
        stop('host-cancelled');
      }
    }

    await initialCapturePromise;
    if (gated) {
      if (trackingFailed || stopRequested || !isChildUnreaped(child) || !child.connected) {
        stop('caller');
      } else {
        utilityReleased = true;
        sendToLauncher({ command: launch.command, args: launch.args, cwd: workingDirectory, env });
      }
    } else if (!hasStartHookError) {
      if (stdinText !== undefined) {
        child.stdin?.end(stdinText, 'utf8', () => { stdinWritten = child.stdin?.writableFinished === true; });
      }
    } else {
      try {
        child.stdin?.destroy();
      } catch {
        // Ignore stdin destroy errors when aborting after hook failure.
      }
    }

    await Promise.race([closePromise, graceElapsedPromise]);
    if (pollTimer) clearInterval(pollTimer);
    context?.signal?.removeEventListener('abort', onAbort);
    if (captureNamespace) await pollInFlight;

    if (spawnError && !hasStartHookError) {
      cleanupListeners();
      try {
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {
        // Ignore stream destroy errors during spawn failure cleanup.
      }
      throw spawnFailureError(spawnError, childSecrets);
    }

    if (stopPromise) {
      await stopPromise;
    }

    let cleanupVerified = false;
    let cleanupRemaining = 0;
    if (usePidNamespace) {
      if (!childClosed) {
        await Promise.race([
          closePromise,
          new Promise<void>(resolve => {
            const t = setTimeout(resolve, OPENCODE_TERMINATION_GRACE_MS);
            t.unref();
          }),
        ]);
      }
      if (childClosed && !spawnError && exitCode !== null && closeSignal === null && (!stopRequested || stoppedNamespaceInit)) {
        // Spontaneous exit counts as proof because bwrap (trusted) reaps the namespace init, and the kernel empties the namespace, before it exits; a bridge-initiated kill does not.
        cleanupVerified = true;
        cleanupRemaining = 0;
      } else {
        const nsCheck = await verifyPidNamespaceEmpty(capturedNsLink);
        cleanupVerified = nsCheck.verified && !trackingFailed;
        cleanupRemaining = nsCheck.remaining;
      }
    } else {
      if (!childClosed && child.pid !== undefined && isChildUnreaped(child)) {
        if (process.platform === 'win32') {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        } else if (child.pid > 1) {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {
            if (isChildUnreaped(child)) {
              try { child.kill('SIGKILL'); } catch { /* ignore */ }
            }
          }
        }
      }

      let unconfirmedLeftovers = false;
      const cleanup = child.pid !== undefined
        ? await reconcileTrackedProcesses(
            { pid: child.pid, ...(rootStart !== undefined ? { start: rootStart } : {}), processGroup: isPosix },
            [...tracked.values()],
            { list: gated && !isPosix ? async () => {
              const list = await listProcesses();
              // Windows retains parent PIDs after exit. These links alone
              // can't authorize a kill once the parents are gone.
              unconfirmedLeftovers = list.some(proc =>
                (proc.parentPid === child.pid || (utilityPid !== undefined && proc.parentPid === utilityPid)) &&
                Number(proc.start) >= spawnedAt - 2000);
              return list;
            } : listProcesses },
          )
        : { verified: false, method: 'process-tree' as const, remaining: [] };
      cleanupVerified = cleanup.verified && !trackingFailed;
      if (gated && isPosix && child.pid !== undefined && child.pid > 1) {
        try {
          process.kill(-child.pid, 0);
          unconfirmedLeftovers = true;
        } catch (error) {
          unconfirmedLeftovers = (error as NodeJS.ErrnoException).code !== 'ESRCH';
        }
      }
      if (gated && (!utilityReaped || unconfirmedLeftovers)) cleanupVerified = false;
      cleanupRemaining = cleanup.remaining.length;
    }

    if (!childClosed) {
      if (captureNamespace && usePidNamespace && isChildUnreaped(child)) {
        try { child.kill('SIGKILL'); } catch { /* already exited */ }
      }
      await Promise.race([
        closePromise,
        new Promise<void>(resolve => {
          const t = setTimeout(resolve, 250);
          t.unref();
        }),
      ]);
      try {
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {
        // Ignore stream destroy errors after reconciliation.
      }
    }

    cleanupListeners();
    stdoutParser.end();
    stderrParser.end();

    const processCleanup: NonNullable<TaskRecord['processCleanup']> = {
      verified: cleanupVerified && (!captureNamespace || childClosed),
      spawnedAt: new Date(spawnedAt).toISOString(),
      checkedAt: new Date().toISOString(),
      remaining: cleanupRemaining,
      containment: usePidNamespace ? 'contained' : 'none',
    };
    try {
      if (captureNamespace) context?.onProcessCleanup?.(processCleanup, child.pid);
      else context?.onProcessCleanup?.(processCleanup);
    } catch (error) {
      if (!hasStartHookError) {
        throw error;
      }
    }
    if (hasStartHookError) {
      throw startHookError;
    }

    return {
      containmentMode,
      exitCode,
      closeSignal,
      hostStopReason,
      stdinWritten: stdinWritten && !stdinError,
      processCleanup,
    };
  }

  async listModels(): Promise<readonly ExecutionModel[]> {
    if (process.platform !== 'linux' || this.options.containment === 'none') requireOpenCodeReadContainment();
    const env = openCodeEnvironment(this.options.allowedEnvVars ?? [], this.options.env ?? process.env);
    applySanitizedChildPath(env, undefined);
    checkDiskSpace([os.tmpdir()], openCodePreparationBytes, this.options.minimumFreeBytes);
    const config = privateConfigDirectory(env);
    let stdout: string;
    try {
      const cwd = path.join(config.root, 'catalog');
      const stateDirectory = path.join(config.root, 'storage');
      mkdirSync(cwd, { mode: 0o700 });
      mkdirSync(stateDirectory, { mode: 0o700 });
      const bwrapPath = requireOpenCodeReadContainment(this.resolveBwrapPath(cwd));
      const executable = this.resolveExecutable(config.root, childEnvironmentSecrets(env));
      const sandbox = openCodeWriteSandbox(cwd, executable, config.directory, env,
        { stateDirectory, key: 'model-catalog', protectedRoots: [] }, true);
      await this.prepareWriteSandboxData(bwrapPath, sandbox, cwd);
      await this.checkConfig(cwd, env, config.directory, bwrapPath, undefined, sandbox.configArgs, executable);
      stdout = await this.runUtility(['models', '--standalone'],
        { cwd, env, bwrapPath, executable, writeSandbox: sandbox.args });
    } catch (error) {
      throw error instanceof BridgeError ? openCodeReadDiagnostic(error) : error;
    } finally {
      removePrivateConfigDirectory(config.root);
    }
    return parseOpenCodeModels(stdout);
  }

  async validateWriteModel(model: string, source: string, stateDirectory: string): Promise<void> {
    checkDiskSpace([os.tmpdir(), stateDirectory], openCodePreparationBytes, this.options.minimumFreeBytes);
    const state = realpathSync(stateDirectory);
    const bwrap = requireOpenCodeWriteContainment(process.platform, this.resolveBwrapPath(source, true, [state]));
    this.assertWriteSource(source);
    if (!MODEL_ID_PATTERN.test(model)) {
      throw new BridgeError('INVALID_MODEL', 'Invalid OpenCode model identifier; use a provider/model identifier.');
    }

    const env = openCodeEnvironment(this.options.allowedEnvVars ?? [], this.options.env ?? process.env, 'linux', 'write');
    applySanitizedChildPath(env, source);
    const childSecrets = childEnvironmentSecrets(env);
    const executable = this.resolveExecutable(source, childSecrets);
    let temp: string;
    try {
      temp = realpathSync(os.tmpdir());
    } catch {
      throw openCodeWriteRuntimeError('Temporary OpenCode model storage is unavailable.',
        'Set TMPDIR to a private writable location.');
    }
    const native = openCodeNativeDataDirectory(env);
    if ([source, state, native].some(root => isInsideOrEqualDirectory(temp, root))) {
      throw openCodeWritePathError('Temporary OpenCode model storage would be inside a protected directory.',
        'Set TMPDIR to a separate directory outside projects, native data and bridge state.');
    }
    const config = privateConfigDirectory(env, source);
    const cwd = path.join(config.root, 'catalog');
    const storage = path.join(config.root, 'storage');
    const key = 'model-catalog';
    let catalogFailure: string | undefined;
    let preparationCleanupFailed = false;
    try {
      let sandbox: ReturnType<typeof openCodeWriteSandbox>;
      try {
        mkdirSync(cwd, { mode: 0o700 });
        mkdirSync(storage, { mode: 0o700 });
        env.PWD = cwd;
        sandbox = openCodeWriteSandbox(cwd, executable, config.directory, env,
          { stateDirectory: storage, key, protectedRoots: [source, state] });
        await this.prepareWriteSandboxData(bwrap, sandbox, cwd);
      } catch (error) {
        if (error instanceof BridgeError) throw error;
        throw openCodeWriteRuntimeError();
      }
      await this.checkConfig(cwd, env, config.directory, bwrap, undefined, sandbox.configArgs, executable);

      const signal = AbortSignal.timeout(CONFIG_CHECK_TIMEOUT);
      let stdout = '';
      let bounded = true;
      const { exitCode, closeSignal, processCleanup } = await this.runContainedCommand({
        commandArgs: ['models', '--standalone'], workingDirectory: cwd, executable,
        bwrapPath: bwrap, writeSandbox: sandbox.args, env, childSecrets, context: { signal }, captureNamespace: true,
        onStdoutLine: (line, stop) => {
          if (!bounded) return;
          if (stdout.length + line.length + 1 > MAX_RESPONSE_CHARS) {
            bounded = false;
            stop();
            return;
          }
          stdout += `${line}\n`;
        },
        onStdoutOverflow: () => { bounded = false; },
        onStderrLine: () => { /* Catalog stderr is not a trusted setup diagnostic and can contain secrets. */ },
      });
      const models = parseOpenCodeModels(stdout);
      if (signal.aborted || !processCleanup.verified || !bounded || exitCode !== 0 || closeSignal !== null ||
          (models.length === 0 && stdout.trim() !== '')) {
        throw new BridgeError('OPENCODE_PROCESS_FAILED', 'OpenCode could not read the contained model catalog. Check the CLI and provider availability.');
      }
      if (!models.some(item => item.id === model)) {
        throw new BridgeError('MODEL_NOT_AVAILABLE', `Model is not listed by opencode: ${redactChild(model, childSecrets)}`);
      }
    } catch (error) {
      preparationCleanupFailed = error instanceof BridgeError && error.code === OPENCODE_WRITE_RUNTIME_CLEANUP_FAILED;
      // On a double failure, retain only known public codes. Subprocess and
      // filesystem errors can contain configuration paths or raw output.
      const publicCodes = [
        'MODEL_NOT_AVAILABLE', 'OPENCODE_CONFIG_REFUSED', 'OPENCODE_PROCESS_FAILED', 'OPENCODE_UNAVAILABLE',
        'OPENCODE_WRITE_RUNTIME_UNAVAILABLE', 'OPENCODE_WRITE_UNCONTAINED', 'OPENCODE_NATIVE_DATA_UNSAFE_MODE',
      ];
      catalogFailure = error instanceof BridgeError && publicCodes.includes(error.code)
        ? ` The model catalog check also failed (${error.code}).`
        : ' The model catalog check also failed.';
      throw error;
    } finally {
      if (!preparationCleanupFailed) {
        try {
          removeOpenCodeWriteOverlay(storage, key);
        } catch {
          throw new BridgeError(OPENCODE_WRITE_RUNTIME_CLEANUP_FAILED,
            'Could not remove the private OpenCode model catalog data. The temporary directory was preserved for diagnosis.' +
            (catalogFailure ?? ''));
        }
        try {
          const root = lstatSync(config.root, { throwIfNoEntry: false });
          if (root) {
            if (!root.isDirectory() || root.uid !== process.getuid!() || (root.mode & 0o777) !== 0o700 ||
                realpathSync(config.root) !== config.root) throw new Error('Unexpected temporary model catalog root');
            assertUnaliasedOpenCodePaths([config.root], false);
            removePrivateConfigDirectory(config.root);
          }
        } catch {
          throw new BridgeError(OPENCODE_WRITE_RUNTIME_CLEANUP_FAILED,
            'Could not remove the neutral temporary OpenCode model catalog root after private data cleanup.' +
            (catalogFailure ?? ''));
        }
      }
    }
  }

  availability(): { available: true } | { available: false; reason: string } {
    try {
      const real = realpathSync(this.options.executable);
      if (!statSync(real).isFile()) {
        return { available: false, reason: 'OPENCODE_UNAVAILABLE: OpenCode executable is not a regular file' };
      }
      if (process.platform !== 'win32') {
        accessSync(real, constants.X_OK);
      }
      return { available: true };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      const detail = code === 'ENOENT' || code === 'ENOTDIR'
        ? 'OpenCode executable not found'
        : code === 'EACCES' || code === 'EPERM'
          ? 'OpenCode executable is not executable'
          : code
            ? `OpenCode executable unavailable (${code})`
            : redactDiagnostic(error instanceof Error ? error.message : String(error)) || 'OpenCode executable unavailable';
      return { available: false, reason: `OPENCODE_UNAVAILABLE: ${detail}` };
    }
  }

  async version(): Promise<string> {
    const stdout = await this.runUtility(['--version'], { env: { SystemRoot: process.env.SystemRoot } });
    const match = VERSION_PATTERN.exec(stdout);
    if (!match?.[1]) {
      throw new BridgeError('OPENCODE_PROCESS_FAILED', 'Unexpected OpenCode --version output');
    }
    return match[1];
  }

  private async checkConfig(
    cwd: string, env: NodeJS.ProcessEnv, directory: string, bwrapPath?: string, taskSignal?: AbortSignal,
    writeSandbox?: readonly string[], executable?: string,
  ): Promise<void> {
    const deadline = AbortSignal.timeout(CONFIG_CHECK_TIMEOUT);
    const signal = taskSignal ? AbortSignal.any([taskSignal, deadline]) : deadline;
    const options = { cwd, env, signal, bwrapPath, confidential: true, writeSandbox, executable };
    const version = await this.runUtility(['--version'], options);
    if (version.trim() !== `opencode v${VERIFIED_CLI_VERSION}`) {
      throw configCheckError('OpenCode version is not supported for verifying the configuration policy');
    }
    let stdout: string;
    try {
      stdout = await this.runUtility(['debug', 'config', '--standalone'], options);
    } catch (error) {
      if (writeSandbox && !signal.aborted) throw openCodeWriteRuntimeError();
      throw error;
    }
    checkConfigSources(stdout, directory, JSON.parse(env.OPENCODE_CONFIG_CONTENT!));
    if (signal.aborted) throw configCheckError('OpenCode configuration check interrupted');
  }

  private async runUtility(
    commandArgs: readonly string[],
    options?: { cwd?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal; bwrapPath?: string; confidential?: boolean; writeSandbox?: readonly string[]; executable?: string },
  ): Promise<string> {
    const confidential = options?.confidential === true;
    const utilityError = () => configCheckError('OpenCode configuration command failed or timed out');
    const signal = options?.signal ?? AbortSignal.timeout(CONFIG_CHECK_TIMEOUT);
    if (signal.aborted) {
      throw confidential ? utilityError() : new BridgeError('OPENCODE_PROCESS_FAILED', 'OpenCode utility command aborted');
    }

    const prefixArgs = this.options.prefixArgs ? [...this.options.prefixArgs] : [];
    const args = [...prefixArgs, ...commandArgs];
    const env = options?.env ?? (() => {
      const built = openCodeEnvironment(this.options.allowedEnvVars ?? [], this.options.env ?? process.env);
      applySanitizedChildPath(built, undefined);
      return built;
    })();
    const childSecrets = childEnvironmentSecrets(env);
    let executable: string;
    try { executable = options?.executable ?? this.resolveExecutable(options?.cwd, childSecrets); }
    catch (error) { throw confidential ? utilityError() : error; }
    const utilityCwd = options?.cwd ?? os.tmpdir();
    const launch = this.wrapWithContainment(options?.bwrapPath, utilityCwd, executable, args, options?.writeSandbox);

    return await new Promise<string>((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = spawn(launch.command, launch.args, {
          cwd: utilityCwd,
          env,
          windowsHide: true,
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        reject(confidential ? utilityError() : spawnFailureError(error, childSecrets));
        return;
      }

      let settled = false;
      let abortTimer: NodeJS.Timeout | undefined;
      let stdout = '';
      let stdoutExceeded = false;
      let stderr = '';
      const stderrState: RedactionState = {};

      const stdoutParser = new LineParser(
        line => {
          if (stdoutExceeded) return;
          const next = `${line}\n`;
          if (stdout.length + next.length > MAX_RESPONSE_CHARS) {
            stdoutExceeded = true;
            return;
          }
          stdout += next;
        },
        MAX_LINE_CHARS,
        () => {
          stdoutExceeded = true;
        },
      );
      const stderrParser = new LineParser(
        line => {
          if (!confidential) stderr = appendBoundedStderr(stderr, redactChild(line, childSecrets, stderrState));
        },
        MAX_LINE_CHARS,
      );

      const onStdoutData = (chunk: Buffer) => stdoutParser.write(chunk);
      const onStderrData = (chunk: Buffer) => stderrParser.write(chunk);
      const onStreamError = () => {
        // Ignore stream errors; child error/close governs settlement.
      };
      const onAbort = () => {
        terminateSubprocess(child);
        abortTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          child.stdout?.destroy();
          child.stderr?.destroy();
          reject(confidential ? utilityError() : new BridgeError('OPENCODE_PROCESS_FAILED', 'OpenCode utility command timed out'));
        }, OPENCODE_TERMINATION_GRACE_MS);
      };

      const cleanup = () => {
        signal.removeEventListener('abort', onAbort);
        clearTimeout(abortTimer);
        child.stdout?.removeListener('data', onStdoutData);
        child.stdout?.removeListener('error', onStreamError);
        child.stderr?.removeListener('data', onStderrData);
        child.stderr?.removeListener('error', onStreamError);
        child.removeListener('error', onChildError);
        child.removeListener('close', onClose);
      };

      const onChildError = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          child.stdout?.destroy();
          child.stderr?.destroy();
        } catch {
          // Ignore stream destroy errors.
        }
        reject(confidential ? utilityError() : spawnFailureError(error, childSecrets));
      };

      const onClose = (exitCode: number | null, closeSignal: NodeJS.Signals | null) => {
        if (settled) return;
        settled = true;
        cleanup();
        stdoutParser.end();
        stderrParser.end();

        if (signal.aborted) {
          reject(confidential ? utilityError() : new BridgeError('OPENCODE_PROCESS_FAILED', 'OpenCode utility command timed out'));
          return;
        }
        if (stdoutExceeded) {
          reject(confidential ? utilityError() : new BridgeError('OPENCODE_PROCESS_FAILED', 'OpenCode output exceeded 1048576 characters'));
          return;
        }
        if (exitCode !== 0 || closeSignal !== null) {
          if (confidential) { reject(utilityError()); return; }
          const detail = stderr.trim()
            ? stderr.trim()
            : closeSignal !== null
              ? `OpenCode terminated with signal ${closeSignal}`
              : `OpenCode exited with code ${exitCode ?? 'unknown'}`;
          reject(new BridgeError('OPENCODE_PROCESS_FAILED', redactChild(detail, childSecrets)));
          return;
        }
        resolve(stdout);
      };

      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });

      child.stdout?.on('data', onStdoutData);
      child.stdout?.on('error', onStreamError);
      child.stderr?.on('data', onStderrData);
      child.stderr?.on('error', onStreamError);
      child.once('error', onChildError);
      child.once('close', onClose);
    });
  }
}

function catalogEffort(
  stdout: string, directory: string, model: string, effort: Effort,
): 'available' | 'model-missing' | 'variant-missing' | 'invalid' {
  let catalog: unknown;
  try {
    catalog = JSON.parse(stdout);
    if (!isRecord(catalog) || !isRecord(catalog.location) || typeof catalog.location.directory !== 'string' ||
        !path.isAbsolute(catalog.location.directory) ||
        (process.platform === 'win32' && path.parse(catalog.location.directory).root.length === 1) ||
        catalog.location.directory.includes('\0') ||
        !Array.isArray(catalog.data)) return 'invalid';
    // Compare the reported path lexically; do not resolve an untrusted path on the host.
    const comparable = (dir: string) => process.platform === 'win32'
      ? path.toNamespacedPath(path.resolve(dir)).toLowerCase()
      : path.resolve(dir);
    const reported = comparable(catalog.location.directory);
    if (reported !== comparable(directory) && reported !== comparable(realpathSync(directory))) return 'invalid';
  } catch {
    return 'invalid';
  }
  const separator = model.indexOf('/');
  const providerID = model.slice(0, separator);
  const modelID = model.slice(separator + 1);
  const seen = new Set<string>();
  let status: 'available' | 'model-missing' | 'variant-missing' = 'model-missing';
  for (const entry of catalog.data) {
    if (!isRecord(entry) || typeof entry.providerID !== 'string' || !entry.providerID ||
        typeof entry.id !== 'string' || !entry.id || !Array.isArray(entry.variants)) return 'invalid';
    const key = JSON.stringify([entry.providerID, entry.id]);
    if (seen.has(key)) return 'invalid';
    seen.add(key);
    const variants = new Set<string>();
    for (const variant of entry.variants) {
      if (!isRecord(variant) || typeof variant.id !== 'string' || !VARIANT_ID_PATTERN.test(variant.id) ||
          variants.has(variant.id)) return 'invalid';
      variants.add(variant.id);
    }
    if (entry.providerID === providerID && entry.id === modelID) status = variants.has(effort) ? 'available' : 'variant-missing';
  }
  return status;
}

function exportedEffortReader(sessionId: string, model: string, effort: Effort, finishedMessages: ReadonlySet<string>) {
  const separator = model.indexOf('/');
  const providerID = model.slice(0, separator);
  const modelID = model.slice(separator + 1);
  const pending = new Set(finishedMessages);
  let mismatch = false;

  const checkMessage = (message: unknown): boolean => {
    if (!isRecord(message) || typeof message.id !== 'string' || !message.id || typeof message.type !== 'string' || !message.type) {
      return false;
    }
    const { id } = message;
    if (!finishedMessages.has(id)) return true;
    const observed = message.model;
    if (!pending.delete(id) || message.type !== 'assistant' || message.error !== undefined ||
        !isRecord(observed) || typeof observed.providerID !== 'string' || !observed.providerID ||
        typeof observed.id !== 'string' || !observed.id ||
        typeof observed.variant !== 'string' || !VARIANT_ID_PATTERN.test(observed.variant)) return false;
    if (observed.providerID !== providerID || observed.id !== modelID || observed.variant !== effort) mismatch = true;
    return true;
  };

  // Copy slices so the skeleton cannot retain the message text from the same line.
  const skeleton = { bytes: Buffer.alloc(MAX_RESPONSE_CHARS * 2), length: 0 };
  const message = { bytes: Buffer.alloc(MAX_RESPONSE_CHARS * 2), length: 0 };
  const append = (buffer: typeof skeleton, text: string): boolean => {
    if (buffer.length + text.length > MAX_RESPONSE_CHARS) return false;
    buffer.bytes.write(text, buffer.length * 2, text.length * 2, 'utf16le');
    buffer.length += text.length;
    return true;
  };
  let depth = 0;
  let messagesKey = false;
  let hasMessages = false;
  let inMessages = false;
  let messageCount = 0;

  return {
    write(line: string): 'invalid' | 'overflow' | undefined {
      const text = `${line}\n`;
      let start = 0;
      let rootStringStart = -1;
      let inString = false;
      let escaped = false;
      try {
        for (let i = 0; i < text.length; i++) {
          const char = text[i];
          if (inString) {
            if (char === '\n') return 'invalid';
            if (escaped) escaped = false;
            else if (char === '\\') escaped = true;
            else if (char === '"') {
              inString = false;
              if (rootStringStart !== -1) {
                messagesKey = JSON.parse(text.slice(rootStringStart, i + 1)) === 'messages';
                rootStringStart = -1;
              }
            }
            continue;
          }
          if (char === ' ' || char === '\t' || char === '\r' || char === '\n') continue;
          if (depth === 1) {
            if (inMessages && char !== '[') return 'invalid';
            if (char === ':' && messagesKey) {
              if (hasMessages) return 'invalid';
              hasMessages = true;
              inMessages = true;
            }
            messagesKey = false;
          }
          if (inMessages && depth === 2) {
            // Only generated indexes may stand in for objects; keep the original separators.
            if (char === '{') {
              if (!append(skeleton, text.slice(start, i))) return 'overflow';
              start = i;
            } else if (char === ']') {
              inMessages = false;
            } else if (char !== ',') {
              return 'invalid';
            }
          }
          if (char === '"') {
            inString = true;
            if (depth === 1) rootStringStart = i;
          } else if (char === '{' || char === '[') {
            depth++;
          } else if (char === '}' || char === ']') {
            depth--;
            if (inMessages && depth === 2) {
              if (!append(message, text.slice(start, i + 1))) return 'overflow';
              if (!checkMessage(JSON.parse(message.bytes.toString('utf16le', 0, message.length * 2)))) return 'invalid';
              message.length = 0;
              if (!append(skeleton, String(messageCount++))) return 'overflow';
              start = i + 1;
            }
          }
        }
        const buffer = inMessages && depth > 2 ? message : skeleton;
        return append(buffer, text.slice(start)) ? undefined : 'overflow';
      } catch {
        return 'invalid';
      }
    },
    finish(): 'confirmed' | 'mismatch' | 'unavailable' {
      if (depth !== 0 || !hasMessages) return 'unavailable';
      let exported: unknown;
      try { exported = JSON.parse(skeleton.bytes.toString('utf16le', 0, skeleton.length * 2)); } catch { return 'unavailable'; }
      if (!isRecord(exported) || !isRecord(exported.info) || exported.info.id !== sessionId ||
          !Array.isArray(exported.messages) || exported.messages.length !== messageCount ||
          !exported.messages.every((index, expected) => index === expected)) return 'unavailable';
      if (mismatch) return 'mismatch';
      if (pending.size !== 0) return 'unavailable';
      return 'confirmed';
    },
  };
}

function parseOpenCodeModels(stdout: string): ExecutionModel[] {
  const seen = new Set<string>();
  const models: ExecutionModel[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!LISTED_MODEL_PATTERN.test(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    models.push({ id: trimmed });
  }
  return models;
}
