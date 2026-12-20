import { defaultMinimumFreeBytes } from './disk-space.js';
import path from 'node:path';
import { realpathSync, statSync } from 'node:fs';
import { selectableAgyProjectName } from './agy-projects.js';
import { copyIdentity } from './workspace-paths.js';
import {
  nativeToolSchema,
  mcpCatalogEntrySchema,
  type NativeTool,
  type McpCatalogEntry,
} from './agent-policy.js';
import { BridgeError } from './types.js';
import { readPreauthorizedIntegrationRoots } from './integration-policy.js';
import os from 'node:os';
import { toolProfileSchema, type ToolProfile } from './tool-profiles.js';
import {
  customRoleElementSchema,
  type RoleDefinition,
} from './roles.js';
import type { WindowsNodeRuntime } from './portable-node.js';

import {
  type SecretExceptionsPolicy,
  isForbiddenAllowedEnvVar,
  validateRelativeGlobPattern,
} from './hardening-policy.js';

export type { SecretExceptionsPolicy } from './hardening-policy.js';
export const TEST_EXECUTORS = ['agy', 'windows-lpac', 'windows-processcontainer', 'linux-bwrap'] as const;
export type TestExecutor = (typeof TEST_EXECUTORS)[number];
export type ApprovalMode = 'auto' | 'ask';
export type ConfigurationIssueReason =
  | 'invalid-json'
  | 'not-a-list'
  | 'too-many-entries'
  | 'not-a-string'
  | 'not-absolute'
  | 'not-found'
  | 'access-denied'
  | 'not-a-directory'
  | 'volume-root'
  | 'unresolvable'
  | 'not-an-object'
  | 'legacy-format'
  | 'invalid-format'
  | 'invalid-name'
  | 'forbidden-name'
  | 'invalid-pattern'
  | 'invalid-entry'
  | 'duplicate'
  | 'too-large'
  | 'unsafe-file'
  | 'link'
  | 'not-directory'
  | 'unusable'
  | 'opt-out-unsupported'
  | 'legacy-state-busy'
  | 'legacy-state-conflict'
  | 'legacy-state-migration-failed';
export interface ConfigurationIssue { variable: string; index?: number; reason: ConfigurationIssueReason }

function positiveInteger(value: string | undefined, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new Error(`Invalid numeric configuration: ${value}`);
  return n;
}

export interface ProjectLimits {
  minimumFreeBytes?: number;
  maxCopyFiles: number;
  maxCopyBytes: number;
  maxChangedFiles: number;
  secretExclusions?: readonly string[];
  secretExceptions?: SecretExceptionsPolicy | readonly string[];
  secretExclusionsInvalid?: boolean;
}
export const DEFAULT_PROJECT_LIMITS: ProjectLimits = {
  maxCopyFiles: 10000,
  maxCopyBytes: 256 * 1024 * 1024,
  maxChangedFiles: 100,
  secretExclusions: [],
  secretExceptions: { version: 2, namePatterns: [] },
};

export interface Config extends ProjectLimits {
  approvalMode: ApprovalMode;
  antiAiCraftOptOutRequested?: boolean;
  antiAiCraftDirectory?: string;
  antiAiCraftDirectoryInvalid?: boolean;
  toolProfile: ToolProfile;
  preauthorizedIntegrationRoots: string[];
  configurationIssues: ConfigurationIssue[];
  customRoles: RoleDefinition[];
  allowedAgyTools: NativeTool[];
  enforceAgentPolicy: boolean;
  mcpCatalog: McpCatalogEntry[];
  agyPath: string;
  agyPathInvalid?: boolean;
  agyProjects: Record<string, string>;
  agyProjectsInvalid?: boolean;
  openCodePath?: string;
  openCodePathInvalid?: boolean;
  defaultModel?: string;
  maxConcurrentTasks: number;
  maxConcurrentOpenCodeTasks: number;
  maxQueuedTasks: number;
  maxRetainedTasks: number;
  defaultTimeoutSeconds: number;
  eventBufferSize: number;
  maxPromptChars: number;
  copyRetentionHours: number;
  maxRetainedTaskBytes: number;
  stateDirectory: string;
  stateDirectoryInvalid?: boolean;
  memoryMaxEntries: number;
  memoryMaxBytes: number;
  memoryMaxEntryBytes: number;
  forbiddenDirectories: string[];
  forbiddenDirectoriesInvalid?: boolean;
  testExecutor: TestExecutor;
  testExecutorExplicit: boolean;
  windowsNodeRuntime: WindowsNodeRuntime;
  windowsNodeCacheDirectory?: string;
  windowsNodeCacheDirectoryInvalid?: boolean;
  secretExclusions: string[];
  secretExceptions: SecretExceptionsPolicy;
  allowedEnvVars: string[];
}

// Opt-out is no longer supported: 'off' records a configuration issue and rejects opt-out while skills keep loading.
function readAntiAiCraft(value: string | undefined): {
  antiAiCraftOptOutRequested?: true;
  issues: ConfigurationIssue[];
} {
  if (value === undefined || value === 'on') return { issues: [] };
  if (value === 'off') {
    return {
      antiAiCraftOptOutRequested: true,
      issues: [{ variable: 'BRIDGE_ANTI_AI_CRAFT', reason: 'opt-out-unsupported' }],
    };
  }
  throw new Error('BRIDGE_ANTI_AI_CRAFT must be on or off');
}

function approvalMode(value: string | undefined): ApprovalMode {
  if (value === undefined) return 'auto';
  if (value === 'auto' || value === 'ask') return value;
  throw new Error('BRIDGE_APPROVAL_MODE must be auto or ask');
}

function testExecutor(value: string | undefined): TestExecutor {
  if (value === undefined) return process.platform === 'win32' ? 'windows-lpac' : 'agy';
  const selected = TEST_EXECUTORS.find(executor => executor === value);
  if (selected) return selected;
  throw new Error('BRIDGE_TEST_EXECUTOR must be agy, windows-lpac, windows-processcontainer, or linux-bwrap');
}

function windowsNodeRuntime(value: string | undefined): WindowsNodeRuntime {
  if (value === undefined) return 'system';
  if (value === 'system' || value === 'portable') return value;
  throw new Error('BRIDGE_WINDOWS_NODE_RUNTIME must be system or portable');
}

function parseJsonList(
  value: string | undefined,
  variable: string,
  maxEntries?: number
): { items: unknown[]; issues: ConfigurationIssue[] } {
  if (value === undefined) return { items: [], issues: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return { items: [], issues: [{ variable, reason: 'invalid-json' }] };
  }
  if (!Array.isArray(parsed)) {
    return { items: [], issues: [{ variable, reason: 'not-a-list' }] };
  }
  if (maxEntries !== undefined && parsed.length > maxEntries) {
    return { items: [], issues: [{ variable, reason: 'too-many-entries' }] };
  }
  return { items: parsed, issues: [] };
}

interface SafeParser<T> {
  safeParse(data: unknown): { success: true; data: T } | { success: false };
}

function validateUniqueEntries<T>(
  items: unknown[],
  variable: string,
  schema: SafeParser<T>,
  getKey: (item: T) => string
): { valid: T[]; issues: ConfigurationIssue[] } {
  const candidateEntries: Array<{ index: number; entry: T }> = [];
  const issues: ConfigurationIssue[] = [];
  for (let i = 0; i < items.length; i++) {
    const result = schema.safeParse(items[i]);
    if (!result.success) {
      issues.push({ variable, index: i, reason: 'invalid-entry' });
    } else {
      candidateEntries.push({ index: i, entry: result.data });
    }
  }
  const keyCounts = new Map<string, number>();
  for (const item of candidateEntries) {
    const key = getKey(item.entry);
    keyCounts.set(key, (keyCounts.get(key) ?? 0) + 1);
  }
  const valid: T[] = [];
  for (const item of candidateEntries) {
    const key = getKey(item.entry);
    if (keyCounts.get(key)! > 1) {
      issues.push({ variable, index: item.index, reason: 'duplicate' });
    } else {
      valid.push(item.entry);
    }
  }
  issues.sort((a, b) => (a.index ?? -1) - (b.index ?? -1));
  return { valid, issues };
}

function readSecretExceptionsConfig(value: string | undefined): { secretExceptions: SecretExceptionsPolicy; issues: ConfigurationIssue[] } {
  const variable = 'BRIDGE_SECRET_EXCEPTIONS';
  const emptyPolicy: SecretExceptionsPolicy = { version: 2, namePatterns: [] };
  if (value === undefined) return { secretExceptions: emptyPolicy, issues: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return { secretExceptions: emptyPolicy, issues: [{ variable, reason: 'invalid-json' }] };
  }
  if (Array.isArray(parsed)) {
    if (parsed.length === 0) return { secretExceptions: emptyPolicy, issues: [] };
    return { secretExceptions: emptyPolicy, issues: [{ variable, reason: 'legacy-format' }] };
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return { secretExceptions: emptyPolicy, issues: [{ variable, reason: 'not-an-object' }] };
  }
  const obj = parsed as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (
    keys.length !== 2 ||
    !Object.hasOwn(obj, 'version') ||
    !Object.hasOwn(obj, 'namePatterns') ||
    obj.version !== 2 ||
    !Array.isArray(obj.namePatterns)
  ) {
    return { secretExceptions: emptyPolicy, issues: [{ variable, reason: 'invalid-format' }] };
  }
  const validatedPatterns: string[] = [];
  const seenPatterns = new Set<string>();
  const issues: ConfigurationIssue[] = [];
  for (let i = 0; i < obj.namePatterns.length; i++) {
    const item = obj.namePatterns[i];
    if (typeof item !== 'string') {
      issues.push({ variable, index: i, reason: 'not-a-string' });
      continue;
    }
    let validated: string;
    try {
      validated = validateRelativeGlobPattern(item, 'BRIDGE_SECRET_EXCEPTIONS.namePatterns');
    } catch {
      issues.push({ variable, index: i, reason: 'invalid-pattern' });
      continue;
    }
    if (!seenPatterns.has(validated)) {
      seenPatterns.add(validated);
      validatedPatterns.push(validated);
    }
  }
  return { secretExceptions: { version: 2, namePatterns: validatedPatterns }, issues };
}

function readAllowedEnvVars(value: string | undefined): { allowedEnvVars: string[]; issues: ConfigurationIssue[] } {
  const variable = 'BRIDGE_ALLOWED_ENV_VARS';
  const list = parseJsonList(value, variable);
  if (list.issues.length > 0) return { allowedEnvVars: [], issues: list.issues };
  const allowedEnvVars: string[] = [];
  const seen = new Set<string>();
  const issues: ConfigurationIssue[] = [];
  for (let i = 0; i < list.items.length; i++) {
    const item = list.items[i];
    if (typeof item !== 'string') {
      issues.push({ variable, index: i, reason: 'not-a-string' });
      continue;
    }
    const trimmed = item.trim();
    if (!trimmed || trimmed.includes('\0') || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) {
      issues.push({ variable, index: i, reason: 'invalid-name' });
      continue;
    }
    if (isForbiddenAllowedEnvVar(trimmed)) {
      issues.push({ variable, index: i, reason: 'forbidden-name' });
      continue;
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      allowedEnvVars.push(trimmed);
    }
  }
  return { allowedEnvVars, issues };
}

function readMcpCatalog(value: string | undefined): { mcpCatalog: McpCatalogEntry[]; issues: ConfigurationIssue[] } {
  const variable = 'BRIDGE_MCP_CATALOG';
  const list = parseJsonList(value, variable, 20);
  if (list.issues.length > 0) return { mcpCatalog: [], issues: list.issues };
  const { valid, issues } = validateUniqueEntries(list.items, variable, mcpCatalogEntrySchema, entry => entry.id);
  let validRemaining = valid;
  if (validRemaining.length > 0) {
    const serialized = JSON.stringify(validRemaining);
    if (Buffer.byteLength(serialized, 'utf8') > 1024 * 1024) {
      validRemaining = [];
      issues.push({ variable, reason: 'too-large' });
    }
  }
  return { mcpCatalog: validRemaining, issues };
}

function readCustomRoles(value: string | undefined): { customRoles: RoleDefinition[]; issues: ConfigurationIssue[] } {
  const variable = 'BRIDGE_CUSTOM_ROLES';
  const list = parseJsonList(value, variable, 20);
  if (list.issues.length > 0) return { customRoles: [], issues: list.issues };
  const { valid, issues } = validateUniqueEntries(list.items, variable, customRoleElementSchema, role => role.name);
  return { customRoles: valid, issues };
}

function readAllowedAgyTools(value: string | undefined): {
  allowedAgyTools: NativeTool[];
  enforceAgentPolicy: boolean;
  issues: ConfigurationIssue[];
} {
  const variable = 'BRIDGE_ALLOWED_AGY_TOOLS';
  if (value === undefined) {
    return {
      allowedAgyTools: [...nativeToolSchema.options],
      enforceAgentPolicy: false,
      issues: [],
    };
  }
  const list = parseJsonList(value, variable, 5);
  if (list.issues.length > 0) {
    return {
      allowedAgyTools: [],
      enforceAgentPolicy: true,
      issues: list.issues,
    };
  }
  const valid: NativeTool[] = [];
  const seen = new Set<string>();
  const issues: ConfigurationIssue[] = [];
  for (let i = 0; i < list.items.length; i++) {
    const item = list.items[i];
    const parsed = nativeToolSchema.safeParse(item);
    if (!parsed.success) {
      issues.push({ variable, index: i, reason: 'invalid-entry' });
      continue;
    }
    if (seen.has(parsed.data)) {
      issues.push({ variable, index: i, reason: 'duplicate' });
    } else {
      seen.add(parsed.data);
      valid.push(parsed.data);
    }
  }
  return {
    allowedAgyTools: valid,
    enforceAgentPolicy: true,
    issues,
  };
}

function readSecretExclusionsConfig(value: string | undefined): {
  secretExclusions: string[];
  secretExclusionsInvalid?: boolean;
  issues: ConfigurationIssue[];
} {
  const variable = 'BRIDGE_SECRET_EXCLUSIONS';
  if (value === undefined) return { secretExclusions: [], issues: [] };
  const list = parseJsonList(value, variable);
  if (list.issues.length > 0) {
    return { secretExclusions: [], secretExclusionsInvalid: true, issues: list.issues };
  }
  const issues: ConfigurationIssue[] = [];
  const items: string[] = [];
  for (let i = 0; i < list.items.length; i++) {
    const item = list.items[i];
    if (typeof item !== 'string') {
      issues.push({ variable, index: i, reason: 'invalid-entry' });
      continue;
    }
    const trimmed = item.trim();
    if (!trimmed || trimmed.includes('\0')) {
      issues.push({ variable, index: i, reason: 'invalid-entry' });
      continue;
    }
    let validated: string;
    try {
      validated = validateRelativeGlobPattern(trimmed, variable);
      if (validateRelativeGlobPattern(validated, variable) !== validated) {
        issues.push({ variable, index: i, reason: 'invalid-pattern' });
        continue;
      }
    } catch {
      issues.push({ variable, index: i, reason: 'invalid-pattern' });
      continue;
    }
    items.push(validated);
  }
  if (issues.length > 0) {
    return { secretExclusions: [], secretExclusionsInvalid: true, issues };
  }
  return { secretExclusions: [...new Set(items)], issues: [] };
}

export function assertSecretExclusionsUsable(limits: ProjectLimits): void {
  if (limits.secretExclusionsInvalid) {
    throw new BridgeError('INVALID_CONFIGURATION', 'BRIDGE_SECRET_EXCLUSIONS is invalid. See configurationIssues in black_gravity_health.');
  }
}

export function assertForbiddenDirectoriesUsable(config: Pick<Config, 'forbiddenDirectoriesInvalid'>): void {
  if (config.forbiddenDirectoriesInvalid) {
    throw new BridgeError('INVALID_CONFIGURATION', 'FORBIDDEN_DIRECTORIES is invalid. See configurationIssues in black_gravity_health.');
  }
}

export function assertAntiAiCraftDirectoryUsable(config: Pick<Config, 'antiAiCraftDirectoryInvalid'>): void {
  if (config.antiAiCraftDirectoryInvalid) {
    throw new BridgeError('INVALID_CONFIGURATION', 'BRIDGE_ANTI_AI_CRAFT_DIRECTORY is invalid. See configurationIssues in black_gravity_health.');
  }
}

export function assertWindowsNodeCacheDirectoryUsable(config: Pick<Config, 'windowsNodeCacheDirectoryInvalid'>): void {
  if (config.windowsNodeCacheDirectoryInvalid) {
    throw new BridgeError('INVALID_CONFIGURATION', 'BRIDGE_WINDOWS_NODE_CACHE_DIRECTORY is invalid. See configurationIssues in black_gravity_health.');
  }
}

export function assertAgyPathUsable(config: Pick<Config, 'agyPathInvalid'>): void {
  if (config.agyPathInvalid) {
    throw new BridgeError('INVALID_CONFIGURATION', 'AGY_PATH is invalid. See configurationIssues in black_gravity_health.');
  }
}

export function assertStateDirectoryUsable(config: Pick<Config, 'stateDirectoryInvalid'>): void {
  if (config.stateDirectoryInvalid) {
    throw new BridgeError('INVALID_STATE_DIRECTORY', 'BRIDGE_STATE_DIRECTORY is invalid. See configurationIssues in black_gravity_health.');
  }
}

export function isFullWindowsRoot(entry: string): boolean {
  if (/^[A-Za-z]:[\\/]/.test(entry)) return true;
  if (/^(?:\\\\|\/\/)(?![\\/]|[?.][\\/])[^\\/]+[\\/][^\\/]+(?:[\\/].*)?$/.test(entry)) return true;
  return false;
}

export function isFullWindowsPath(entry: string): boolean {
  if (isFullWindowsRoot(entry)) return true;
  if (/^\\\\\?\\(?:[A-Za-z]:[\\/]|UNC[\\/][^\\/]+[\\/][^\\/]+(?:[\\/].*)?$)/i.test(entry)) return true;
  if (/^\\\\\?\\Volume\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}[\\/]/i.test(entry)) return true;
  return false;
}

const WINDOWS_ROOT_PREFIX = /^\\\\\?\\(?:Volume\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}[\\/]|[A-Za-z]:[\\/]|UNC[\\/])|^[A-Za-z]:[\\/]|^(?:\\\\|\/\/)/i;
const WINDOWS_RESERVED_PATH_CHARS = /[\u0001-\u001f<>:"|*?]/;

export function validateStateDirectory(directory: string): { valid: true } | { valid: false; reason: 'not-absolute' | 'invalid-entry' } {
  if (directory.includes('\0')) {
    return { valid: false, reason: 'invalid-entry' };
  }
  const isAbsolute = process.platform === 'win32'
    ? isFullWindowsPath(directory)
    : path.isAbsolute(directory);
  if (!isAbsolute) {
    return { valid: false, reason: 'not-absolute' };
  }
  if (process.platform === 'win32') {
    const prefix = directory.match(WINDOWS_ROOT_PREFIX)?.[0];
    const remainder = directory.slice(prefix ? prefix.length : 0);
    if (WINDOWS_RESERVED_PATH_CHARS.test(remainder)) {
      return { valid: false, reason: 'invalid-entry' };
    }
    if (remainder.split(/[\\/]+/).some(part => part.length > 255)) {
      return { valid: false, reason: 'invalid-entry' };
    }
  }
  return { valid: true };
}

export function defaultStateDirectory(home: string = os.homedir()): string {
  return path.join(home, '.black-gravity');
}

// The default root used before the rename. It is only ever read, to migrate it once into the current default root.
export function legacyStateDirectory(home: string = os.homedir()): string {
  return path.join(home, '.antigravity-mcp-bridge');
}

function readAntiAiCraftDirectory(value: string | undefined): {
  antiAiCraftDirectory?: string;
  antiAiCraftDirectoryInvalid?: boolean;
  issues: ConfigurationIssue[];
} {
  const variable = 'BRIDGE_ANTI_AI_CRAFT_DIRECTORY';
  if (!value) return { issues: [] };
  if (value.includes('\0')) {
    return { antiAiCraftDirectoryInvalid: true, issues: [{ variable, reason: 'invalid-entry' }] };
  }
  const isAbsolute = process.platform === 'win32'
    ? isFullWindowsPath(value)
    : path.isAbsolute(value);
  if (!isAbsolute) {
    return { antiAiCraftDirectoryInvalid: true, issues: [{ variable, reason: 'not-absolute' }] };
  }
  return { antiAiCraftDirectory: path.resolve(value), issues: [] };
}

function readWindowsNodeCacheDirectory(value: string | undefined): {
  windowsNodeCacheDirectory?: string;
  windowsNodeCacheDirectoryInvalid?: boolean;
  issues: ConfigurationIssue[];
} {
  const variable = 'BRIDGE_WINDOWS_NODE_CACHE_DIRECTORY';
  if (value === undefined) {
    const defaultDirectory = path.resolve(path.join(defaultStateDirectory(), 'windows-runtimes'));
    return { windowsNodeCacheDirectory: defaultDirectory, issues: [] };
  }
  if (value.includes('\0')) {
    return { windowsNodeCacheDirectoryInvalid: true, issues: [{ variable, reason: 'invalid-entry' }] };
  }
  if (process.platform === 'win32') {
    if (/^(?:\\\\|\/\/|\\\\\?\\)/.test(value)) {
      return { windowsNodeCacheDirectoryInvalid: true, issues: [{ variable, reason: 'invalid-entry' }] };
    }
    if (!/^[A-Za-z]:[\\/]/.test(value)) {
      return { windowsNodeCacheDirectoryInvalid: true, issues: [{ variable, reason: 'not-absolute' }] };
    }
    if (value.slice(2).includes(':')) {
      return { windowsNodeCacheDirectoryInvalid: true, issues: [{ variable, reason: 'invalid-entry' }] };
    }
    if (value.slice(2).split(/[\\/]+/).filter(Boolean).some(part => part === '.' || part === '..')) {
      return { windowsNodeCacheDirectoryInvalid: true, issues: [{ variable, reason: 'invalid-entry' }] };
    }
  } else {
    if (!path.isAbsolute(value)) {
      return { windowsNodeCacheDirectoryInvalid: true, issues: [{ variable, reason: 'not-absolute' }] };
    }
    if (value.split(/[\\/]+/).filter(Boolean).some(part => part === '.' || part === '..')) {
      return { windowsNodeCacheDirectoryInvalid: true, issues: [{ variable, reason: 'invalid-entry' }] };
    }
  }
  const resolved = path.resolve(value);
  if (resolved === path.parse(resolved).root) {
    return { windowsNodeCacheDirectoryInvalid: true, issues: [{ variable, reason: 'volume-root' }] };
  }
  return { windowsNodeCacheDirectory: resolved, issues: [] };
}

function readAgyPath(value: string | undefined): {
  agyPath: string;
  agyPathInvalid?: boolean;
  issues: ConfigurationIssue[];
} {
  const variable = 'AGY_PATH';
  if (!value) {
    return { agyPath: 'agy', issues: [] };
  }
  if (value.includes('\0')) {
    return { agyPath: '', agyPathInvalid: true, issues: [{ variable, reason: 'invalid-entry' }] };
  }
  const isPath = process.platform === 'win32'
    ? value.includes('/') || value.includes('\\') || value.includes(':')
    : value.includes('/') || value.includes('\\');
  if (isPath) {
    const isAbsolute = process.platform === 'win32'
      ? isFullWindowsPath(value)
      : path.isAbsolute(value);
    if (!isAbsolute) {
      return { agyPath: '', agyPathInvalid: true, issues: [{ variable, reason: 'not-absolute' }] };
    }
  }
  return { agyPath: value, issues: [] };
}

function readAgyProjects(value: string | undefined): { projects: Record<string, string>; issues: ConfigurationIssue[] } {
  const variable = 'BRIDGE_AGY_PROJECTS';
  const projects: Record<string, string> = Object.create(null);
  const invalid = (reason: ConfigurationIssueReason) => ({ projects, issues: [{ variable, reason }] });
  if (value === undefined) return { projects, issues: [] };
  if (Buffer.byteLength(value) > 64 * 1024) return invalid('too-large');
  let parsed: unknown;
  try { parsed = JSON.parse(value); }
  catch { return invalid('invalid-json'); }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return invalid('not-an-object');
  // JSON.parse keeps only the last value of a repeated key. Inspect the original top-level keys as well.
  const keys: string[] = [];
  let depth = 0;
  for (const token of value.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}\[\]]/gu)) {
    if (token[1]) {
      if (depth === 1 && token[2]) keys.push(JSON.parse(token[1]) as string);
    } else depth += token[0] === '{' || token[0] === '[' ? 1 : -1;
  }
  if (keys.length > 256) return invalid('too-many-entries');
  const issues: ConfigurationIssue[] = [];
  for (const [index, key] of keys.entries()) {
    const name = (parsed as Record<string, unknown>)[key];
    let reason: ConfigurationIssueReason | undefined;
    if (!selectableAgyProjectName(name)) reason = 'invalid-name';
    else if (!(process.platform === 'win32' ? isFullWindowsPath(key) : path.isAbsolute(key))) reason = 'not-absolute';
    else {
      try {
        const canonical = realpathSync.native(key);
        const identity = copyIdentity(canonical);
        if (!statSync(canonical).isDirectory()) reason = 'not-a-directory';
        else if (Object.hasOwn(projects, identity)) reason = 'duplicate';
        else projects[identity] = name;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        reason = code === 'ENOENT' ? 'not-found' : code === 'ENOTDIR' ? 'not-a-directory' : 'unresolvable';
      }
    }
    if (reason) issues.push({ variable, index, reason });
  }
  return { projects, issues };
}

function readOpenCodePath(value: string | undefined): {
  openCodePath?: string;
  openCodePathInvalid?: boolean;
  issues: ConfigurationIssue[];
} {
  const variable = 'OPENCODE_PATH';
  if (!value) return { issues: [] };
  if (value.includes('\0')) {
    return { openCodePathInvalid: true, issues: [{ variable, reason: 'invalid-entry' }] };
  }
  const isAbsolute = process.platform === 'win32'
    ? isFullWindowsPath(value)
    : path.isAbsolute(value);
  if (!isAbsolute) {
    return { openCodePathInvalid: true, issues: [{ variable, reason: 'not-absolute' }] };
  }
  return { openCodePath: value, issues: [] };
}

function readForbiddenDirectories(value: string | undefined): {
  forbiddenDirectories: string[];
  forbiddenDirectoriesInvalid?: boolean;
  issues: ConfigurationIssue[];
} {
  const variable = 'FORBIDDEN_DIRECTORIES';
  if (!value) return { forbiddenDirectories: [], issues: [] };
  const entries = value.split(path.delimiter).filter(Boolean);
  const issues: ConfigurationIssue[] = [];
  const valid: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.includes('\0')) {
      issues.push({ variable, index: i, reason: 'invalid-entry' });
      continue;
    }
    const isAbsolute = process.platform === 'win32'
      ? isFullWindowsRoot(entry)
      : path.isAbsolute(entry);
    if (!isAbsolute) {
      issues.push({ variable, index: i, reason: 'not-absolute' });
      continue;
    }
    valid.push(path.resolve(entry));
  }
  if (issues.length > 0) {
    return { forbiddenDirectories: valid, forbiddenDirectoriesInvalid: true, issues };
  }
  return { forbiddenDirectories: valid, issues: [] };
}

function readStateDirectory(value: string | undefined): {
  stateDirectory: string;
  stateDirectoryInvalid?: boolean;
  issues: ConfigurationIssue[];
} {
  const variable = 'BRIDGE_STATE_DIRECTORY';
  if (!value) {
    return { stateDirectory: defaultStateDirectory(), issues: [] };
  }
  const validation = validateStateDirectory(value);
  if (!validation.valid) {
    return { stateDirectory: '', stateDirectoryInvalid: true, issues: [{ variable, reason: validation.reason }] };
  }
  return { stateDirectory: path.resolve(value), issues: [] };
}

export function stateDirectoryFrom(env: NodeJS.ProcessEnv): string {
  return env.BRIDGE_STATE_DIRECTORY || defaultStateDirectory();
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const defaultModel = env.BRIDGE_DEFAULT_MODEL;
  if (defaultModel !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(defaultModel)) {
    throw new Error('BRIDGE_DEFAULT_MODEL must be an exact model ID');
  }
  const memoryMaxEntries = positiveInteger(env.BRIDGE_MEMORY_MAX_ENTRIES, 100, 10000);
  const memoryMaxBytes = positiveInteger(env.BRIDGE_MEMORY_MAX_BYTES, 1024 * 1024, 64 * 1024 * 1024);
  const memoryMaxEntryBytes = positiveInteger(env.BRIDGE_MEMORY_MAX_ENTRY_BYTES, 64 * 1024, 1024 * 1024);
  if (memoryMaxEntryBytes > memoryMaxBytes) throw new Error('BRIDGE_MEMORY_MAX_ENTRY_BYTES cannot exceed BRIDGE_MEMORY_MAX_BYTES');
  const preauthorized = readPreauthorizedIntegrationRoots(env.BRIDGE_PREAUTHORIZED_INTEGRATION_ROOTS);
  const allowedEnv = readAllowedEnvVars(env.BRIDGE_ALLOWED_ENV_VARS);
  const secretExceptions = readSecretExceptionsConfig(env.BRIDGE_SECRET_EXCEPTIONS);
  const mcpCatalog = readMcpCatalog(env.BRIDGE_MCP_CATALOG);
  const customRoles = readCustomRoles(env.BRIDGE_CUSTOM_ROLES);
  const allowedAgyTools = readAllowedAgyTools(env.BRIDGE_ALLOWED_AGY_TOOLS);
  const secretExclusions = readSecretExclusionsConfig(env.BRIDGE_SECRET_EXCLUSIONS);
  const forbiddenDirs = readForbiddenDirectories(env.FORBIDDEN_DIRECTORIES);
  const antiAiCraftSetting = readAntiAiCraft(env.BRIDGE_ANTI_AI_CRAFT);
  const antiAiCraftDir = readAntiAiCraftDirectory(env.BRIDGE_ANTI_AI_CRAFT_DIRECTORY);
  const windowsNodeCache = readWindowsNodeCacheDirectory(env.BRIDGE_WINDOWS_NODE_CACHE_DIRECTORY);
  const agyPath = readAgyPath(env.AGY_PATH);
  const agyProjects = readAgyProjects(env.BRIDGE_AGY_PROJECTS);
  const openCodePath = readOpenCodePath(env.OPENCODE_PATH);
  const stateDir = readStateDirectory(env.BRIDGE_STATE_DIRECTORY);
  const configurationIssues: ConfigurationIssue[] = [
    ...stateDir.issues,
    ...preauthorized.issues,
    ...allowedEnv.issues,
    ...secretExceptions.issues,
    ...mcpCatalog.issues,
    ...customRoles.issues,
    ...allowedAgyTools.issues,
    ...secretExclusions.issues,
    ...forbiddenDirs.issues,
    ...antiAiCraftSetting.issues,
    ...antiAiCraftDir.issues,
    ...windowsNodeCache.issues,
    ...agyPath.issues,
    ...agyProjects.issues,
    ...openCodePath.issues,
  ];
  return {
    approvalMode: approvalMode(env.BRIDGE_APPROVAL_MODE),
    ...(antiAiCraftSetting.antiAiCraftOptOutRequested ? { antiAiCraftOptOutRequested: true } : {}),
    ...(antiAiCraftDir.antiAiCraftDirectory ? { antiAiCraftDirectory: antiAiCraftDir.antiAiCraftDirectory } : {}),
    ...(antiAiCraftDir.antiAiCraftDirectoryInvalid ? { antiAiCraftDirectoryInvalid: true } : {}),
    toolProfile: toolProfileSchema.parse(env.BRIDGE_TOOL_PROFILE ?? 'full'),
    preauthorizedIntegrationRoots: preauthorized.roots,
    configurationIssues,
    customRoles: customRoles.customRoles,
    enforceAgentPolicy: allowedAgyTools.enforceAgentPolicy || env.BRIDGE_MCP_CATALOG !== undefined,
    allowedAgyTools: allowedAgyTools.allowedAgyTools,
    mcpCatalog: mcpCatalog.mcpCatalog,
    agyPath: agyPath.agyPath,
    ...(agyPath.agyPathInvalid ? { agyPathInvalid: true } : {}),
    agyProjects: agyProjects.projects,
    ...(agyProjects.issues.length ? { agyProjectsInvalid: true } : {}),
    ...(openCodePath.openCodePath !== undefined ? { openCodePath: openCodePath.openCodePath } : {}),
    ...(openCodePath.openCodePathInvalid ? { openCodePathInvalid: true } : {}),
    defaultModel,
    maxConcurrentTasks: positiveInteger(env.MAX_CONCURRENT_TASKS, 1, 16),
    maxConcurrentOpenCodeTasks: positiveInteger(env.MAX_CONCURRENT_OPENCODE_TASKS, 1, 16),
    maxQueuedTasks: positiveInteger(env.MAX_QUEUED_TASKS, 20, 1000),
    maxRetainedTasks: positiveInteger(env.MAX_RETAINED_TASKS, 100, 10000),
    defaultTimeoutSeconds: positiveInteger(env.DEFAULT_TIMEOUT_SECONDS, 1800, 86400),
    eventBufferSize: positiveInteger(env.EVENT_BUFFER_SIZE, 2000, 100000),
    maxPromptChars: positiveInteger(env.MAX_PROMPT_CHARS, 50000, 1000000),
    copyRetentionHours: positiveInteger(env.COPY_RETENTION_HOURS, 168, 87600),
    maxRetainedTaskBytes: positiveInteger(env.MAX_RETAINED_TASK_BYTES, 2 * 1024 ** 3, 1024 ** 4),
    stateDirectory: stateDir.stateDirectory,
    ...(stateDir.stateDirectoryInvalid ? { stateDirectoryInvalid: true } : {}),
    memoryMaxEntries,
    memoryMaxBytes,
    memoryMaxEntryBytes,
    minimumFreeBytes: positiveInteger(env.BRIDGE_MIN_FREE_BYTES, defaultMinimumFreeBytes, Number.MAX_SAFE_INTEGER),
    maxCopyFiles: positiveInteger(env.MAX_COPY_FILES, DEFAULT_PROJECT_LIMITS.maxCopyFiles, 1000000),
    maxCopyBytes: positiveInteger(env.MAX_COPY_BYTES, DEFAULT_PROJECT_LIMITS.maxCopyBytes, 1024 ** 4),
    maxChangedFiles: positiveInteger(env.MAX_CHANGED_FILES, DEFAULT_PROJECT_LIMITS.maxChangedFiles, 1000000),
    forbiddenDirectories: forbiddenDirs.forbiddenDirectories,
    ...(forbiddenDirs.forbiddenDirectoriesInvalid ? { forbiddenDirectoriesInvalid: true } : {}),
    testExecutor: testExecutor(env.BRIDGE_TEST_EXECUTOR),
    testExecutorExplicit: env.BRIDGE_TEST_EXECUTOR !== undefined,
    windowsNodeRuntime: windowsNodeRuntime(env.BRIDGE_WINDOWS_NODE_RUNTIME),
    windowsNodeCacheDirectory: windowsNodeCache.windowsNodeCacheDirectory,
    ...(windowsNodeCache.windowsNodeCacheDirectoryInvalid ? { windowsNodeCacheDirectoryInvalid: true } : {}),
    secretExclusions: secretExclusions.secretExclusions,
    ...(secretExclusions.secretExclusionsInvalid ? { secretExclusionsInvalid: true } : {}),
    secretExceptions: secretExceptions.secretExceptions,
    allowedEnvVars: allowedEnv.allowedEnvVars,
  };
}

export function configurationWarning(issues: readonly ConfigurationIssue[]): string | undefined {
  if (issues.length === 0) return undefined;
  const formatted = issues.map(issue => `${issue.variable}${issue.index !== undefined ? `[${issue.index}]` : ''} ${issue.reason}`).join(', ');
  return `Invalid configuration entries were ignored or made the affected feature unavailable (nothing was granted from them): ${formatted}. See configurationIssues in black_gravity_health.`;
}
