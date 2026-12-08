import * as crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as path from 'node:path';
import { closeSync, constants as fsConstants, fstatSync, openSync, readSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import { z } from 'zod';

import { BridgeError } from './types.js';
import type {
  ResolvedAgentPolicy,
  McpCatalogEntry,
} from './agent-policy.js';
import {
  resolvedAgentPolicySchema,
  mcpCatalogSchema,
} from './agent-policy.js';
import type { ProjectLimits } from './config.js';
import { hasOwnedPrefix } from './state-migration.js';
import { isOwnedWorkspacePath, movedLegacyWorkspaceCopy } from './workspace-paths.js';

export const EXECUTION_POLICY_PATHS = [
  '.agents/hooks.json',
  '.agents/bridge-execution-hook.mjs',
  '.agents/bridge-execution-policy.json',
  '.agents/mcp_config.json',
] as const;

export interface StagedExecutionPolicy {
  policy: ResolvedAgentPolicy;
  executionId: string;
  receiptPath: string;
  receiptIdentity: { dev: string; ino: string };
  files: Array<{ path: string; sha256: string; bytes: number }>;
  requiredNativePermissions: string[];
}

export type EditMismatch = 'none' | 'line-endings' | 'whitespace' | 'unicode' | 'unknown';

export interface ReceiptEdit {
  pathSha256: string;
  targetSha256: string;
  targetBytes: number;
  targetLines: number;
  mismatch: EditMismatch;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/i;
const MCP_PERMISSION_REGEX = /^mcp\([A-Za-z0-9][A-Za-z0-9_-]{0,127}\/[A-Za-z0-9_.-]+\)$/;
const UINT32_MAX = 0xffffffff;

export const MCP_CONFIG_WITNESSES_DIR_NAME = 'execution-mcp-witnesses';

export const mcpConfigStagingWitnessSchema = z
  .object({
    version: z.literal(1),
    executionId: z.string().regex(UUID_REGEX),
    copyDirectory: z.string().min(1).max(4000),
    agentsDirectory: z.string().min(1).max(4000),
    mcpConfigPath: z.string().min(1).max(4000),
    copyVolume: z.number().int().min(0).max(UINT32_MAX),
    copyFileIndexHigh: z.number().int().min(0).max(UINT32_MAX),
    copyFileIndexLow: z.number().int().min(0).max(UINT32_MAX),
    agentsVolume: z.number().int().min(0).max(UINT32_MAX),
    agentsFileIndexHigh: z.number().int().min(0).max(UINT32_MAX),
    agentsFileIndexLow: z.number().int().min(0).max(UINT32_MAX),
    volume: z.number().int().min(0).max(UINT32_MAX),
    fileIndexHigh: z.number().int().min(0).max(UINT32_MAX),
    fileIndexLow: z.number().int().min(0).max(UINT32_MAX),
    bytes: z.number().int().min(0).max(1024 * 1024),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

export type McpConfigStagingWitness = z.infer<typeof mcpConfigStagingWitnessSchema>;

function windowsObjectIdentityFromStat(
  stat: { dev: bigint; ino: bigint },
  label: string,
): { volume: number; fileIndexHigh: number; fileIndexLow: number } {
  if (
    stat.dev < 0n ||
    stat.dev > 0xffffffffn ||
    stat.ino < 0n ||
    stat.ino > 0xffffffffffffffffn
  ) {
    throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', `Invalid Windows object identity for ${label}`);
  }
  return {
    volume: Number(stat.dev),
    fileIndexHigh: Number((stat.ino >> 32n) & 0xffffffffn),
    fileIndexLow: Number(stat.ino & 0xffffffffn),
  };
}

export function mcpConfigWitnessPath(stateDirectory: string, executionId: string): string {
  if (typeof executionId !== 'string' || !UUID_REGEX.test(executionId)) {
    throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', `Invalid executionId for MCP config witness: ${String(executionId)}`);
  }
  return path.join(path.resolve(stateDirectory), MCP_CONFIG_WITNESSES_DIR_NAME, `${executionId.toLowerCase()}.json`);
}

export async function readMcpConfigWitness(
  stateDirectory: string,
  executionId: string,
): Promise<McpConfigStagingWitness | undefined> {
  if (typeof executionId !== 'string' || !UUID_REGEX.test(executionId)) {
    throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', `Invalid executionId for MCP config witness: ${String(executionId)}`);
  }
  await assertNoLinkAncestry(stateDirectory, 'stateDirectory');
  const resolvedState = path.resolve(stateDirectory);
  const stateInfo = await fsp.lstat(resolvedState).catch(() => undefined);
  if (!stateInfo || !stateInfo.isDirectory() || stateInfo.isSymbolicLink()) {
    throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', 'stateDirectory must be an existing non-link directory');
  }
  const canonicalState = await fsp.realpath(resolvedState);
  const expectedPath = path.join(canonicalState, MCP_CONFIG_WITNESSES_DIR_NAME, `${executionId.toLowerCase()}.json`);
  const authorizedPath = path.join(resolvedState, MCP_CONFIG_WITNESSES_DIR_NAME, `${executionId.toLowerCase()}.json`);
  await assertNoLinkAncestry(authorizedPath, 'mcpWitnessPath');
  let stat;
  try {
    stat = await fsp.lstat(authorizedPath, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size <= 0n || stat.size > 65536n) {
    throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', 'Managed MCP config staging witness is unsafe or invalid');
  }
  const canonicalActual = await fsp.realpath(authorizedPath);
  if (!pathsEqual(canonicalActual, expectedPath)) {
    throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', 'Managed MCP config staging witness canonical path mismatch');
  }
  let raw: unknown;
  let handle: Awaited<ReturnType<typeof fsp.open>> | undefined;
  try {
    handle = await fsp.open(authorizedPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const handleStat = await handle.stat({ bigint: true });
    if (
      !handleStat.isFile() ||
      handleStat.isSymbolicLink() ||
      handleStat.nlink !== 1n ||
      handleStat.dev !== stat.dev ||
      handleStat.ino !== stat.ino ||
      handleStat.size <= 0n ||
      handleStat.size > 65536n
    ) {
      throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', 'Managed MCP config staging witness changed during handle verification');
    }
    raw = JSON.parse(await handle.readFile({ encoding: 'utf8' }));
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', 'Managed MCP config staging witness is unreadable');
  } finally {
    await handle?.close();
  }
  const parsed = mcpConfigStagingWitnessSchema.safeParse(raw);
  if (!parsed.success || parsed.data.executionId.toLowerCase() !== executionId.toLowerCase()) {
    throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', 'Managed MCP config staging witness schema or identity mismatch');
  }
  return parsed.data;
}

export async function removeMcpConfigWitness(stateDirectory: string, executionId: string): Promise<void> {
  if (typeof executionId !== 'string' || !UUID_REGEX.test(executionId)) return;
  await assertNoLinkAncestry(stateDirectory, 'stateDirectory');
  const resolvedState = path.resolve(stateDirectory);
  const stateInfo = await fsp.lstat(resolvedState).catch(() => undefined);
  if (!stateInfo || !stateInfo.isDirectory() || stateInfo.isSymbolicLink()) return;
  const canonicalState = await fsp.realpath(resolvedState);
  const expectedPath = path.join(canonicalState, MCP_CONFIG_WITNESSES_DIR_NAME, `${executionId.toLowerCase()}.json`);
  const authorizedPath = path.join(resolvedState, MCP_CONFIG_WITNESSES_DIR_NAME, `${executionId.toLowerCase()}.json`);
  await assertNoLinkAncestry(authorizedPath, 'mcpWitnessPath');
  let stat;
  try {
    stat = await fsp.lstat(authorizedPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
    throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', 'Refusing to delete an unsafe managed MCP config witness');
  }
  const canonicalActual = await fsp.realpath(authorizedPath);
  if (!pathsEqual(canonicalActual, expectedPath)) {
    throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', 'Managed MCP config witness cleanup canonical mismatch');
  }
  await fsp.unlink(authorizedPath);
}

export const stagedExecutionPolicyFileSchema = z
  .object({
    path: z.enum(EXECUTION_POLICY_PATHS),
    sha256: z.string().regex(SHA256_HEX_REGEX),
    bytes: z.number().int().nonnegative(),
  })
  .strict();

export const stagedExecutionPolicySchema = z
  .object({
    policy: resolvedAgentPolicySchema,
    executionId: z.string().regex(UUID_REGEX),
    receiptIdentity: z.object({ dev: z.string().regex(/^[0-9]+$/), ino: z.string().regex(/^[0-9]+$/) }).strict(),
    receiptPath: z
      .string()
      .min(1)
      .max(4000)
      .refine(
        (val) => {
          return (
            path.isAbsolute(val) &&
            (process.platform !== 'win32' || /^[A-Za-z]:[\\/]/.test(val))
          );
        },
        { message: 'receiptPath must be an absolute path' }
      ),
    files: z
      .array(stagedExecutionPolicyFileSchema)
      .length(4)
      .refine(
        (files) => {
          const paths = new Set(files.map((f) => f.path));
          const hashes = new Set(files.map((f) => f.sha256));
          return (
            paths.size === 4 &&
            hashes.size === 4 &&
            EXECUTION_POLICY_PATHS.every((p) => paths.has(p))
          );
        },
        { message: 'files must contain exactly the 4 managed execution policy paths with unique hashes' }
      ),
    requiredNativePermissions: z
      .array(z.string().regex(MCP_PERMISSION_REGEX))
      .refine((perms) => new Set(perms).size === perms.length, {
        message: 'Duplicate required native permissions',
      }),
  })
  .strict();

const WINDOWS_DEVICE_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
  'CONIN$', 'CONOUT$',
]);

function isWindowsDeviceName(segment: string): boolean {
  const base = segment.split('.')[0]!.toUpperCase();
  return WINDOWS_DEVICE_NAMES.has(base);
}

function pathsEqual(p1: string, p2: string): boolean {
  if (process.platform === 'win32') {
    return path.resolve(p1).toLowerCase() === path.resolve(p2).toLowerCase();
  }
  return path.resolve(p1) === path.resolve(p2);
}

function validatePathFormat(targetPath: string, label: string): void {
  if (typeof targetPath !== 'string' || !targetPath || targetPath.length > 4000) {
    throw new BridgeError('UNSAFE_PROJECT_PATH', `${label} must be a valid path string`);
  }
  if (!path.isAbsolute(targetPath)) {
    throw new BridgeError('UNSAFE_PROJECT_PATH', `${label} must be absolute: ${targetPath}`);
  }
  if (process.platform === 'win32') {
    if (!/^[A-Za-z]:[\\/]/.test(targetPath)) {
      throw new BridgeError('UNSAFE_PROJECT_PATH', `${label} must be a local Windows drive path: ${targetPath}`);
    }
    if (/^(?:\\\\|\/\/|\\\\\?\\)/.test(targetPath)) {
      throw new BridgeError('UNSAFE_PROJECT_PATH', `${label} cannot be a UNC or device namespace path: ${targetPath}`);
    }
    if (targetPath.slice(2).includes(':')) {
      throw new BridgeError('UNSAFE_PROJECT_PATH', `${label} cannot contain alternate data streams: ${targetPath}`);
    }
  }
  if (/[\x00-\x1f]/.test(targetPath)) {
    throw new BridgeError('UNSAFE_PROJECT_PATH', `${label} cannot contain control characters`);
  }
  if (targetPath.split(/[\\/]+/).some(part => part === '.' || part === '..')) throw new BridgeError('UNSAFE_PROJECT_PATH', 'Path traversal segments are not allowed');
  const resolved = path.resolve(targetPath);
  const parsed = path.parse(resolved);
  const relFromRoot = resolved.slice(parsed.root.length);
  const segments = relFromRoot.split(/[\\/]+/).filter(Boolean);
  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      throw new BridgeError('UNSAFE_PROJECT_PATH', `${label} cannot contain traversal segments`);
    }
    if (/[. ]$/.test(seg)) {
      throw new BridgeError('UNSAFE_PROJECT_PATH', `${label} cannot contain trailing dot or space: ${seg}`);
    }
    if (isWindowsDeviceName(seg)) {
      throw new BridgeError('UNSAFE_PROJECT_PATH', `${label} cannot contain device name: ${seg}`);
    }
  }
}

async function assertNoLinkAncestry(targetPath: string, label: string): Promise<void> {
  validatePathFormat(targetPath, label);
  const resolved = path.resolve(targetPath);
  const parsed = path.parse(resolved);
  const relFromRoot = resolved.slice(parsed.root.length);
  const segments = relFromRoot.split(/[\\/]+/).filter(Boolean);
  let current = parsed.root;
  for (const seg of segments) {
    current = path.join(current, seg);
    let stat;
    try {
      stat = await fsp.lstat(current);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        break;
      }
      throw err;
    }
    if (stat.isSymbolicLink()) {
      throw new BridgeError('UNSAFE_PROJECT_PATH', `${label} cannot have symlink or junction in path: ${current}`);
    }
  }
}

export function isDisplayableProjectPath(relative: string): boolean {
  // Single-line path literals only; do not turn repository names into diagnostic instructions or delimiters.
  return relative.length <= 96 &&
    /^(?:[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z0-9]+)*\/){0,5}[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z0-9]+)*(?![\s\S])/.test(relative) &&
    // A standalone MCP marker changes how the adapter classifies the framed hook denial.
    !/\bmcp\b/iu.test(relative) &&
    !/\bxox[baprs]-[0-9]{10,}-[A-Za-z0-9]{10,}/i.test(relative) &&
    !/(?:config|secret|credential|password|passwd|private|token|api[_-]?key|ignore|instruction|prompt|override|execute|delete|upload)/i.test(relative) &&
    !/(?:^|[\/_.-])(?:env|run|command|reveal|send)(?:[\/_.-]|$)|\.(?:key|pem|pub|crt|cer)(?:\/|$)|(?:^|\/)(?:agents|gemini|claude)\.md$/i.test(relative);
}

interface ProjectPathHint {
  path: string;
  dev: string;
  ino: string;
  ctimeNs: string;
}

export const MAX_DIAGNOSTIC_SCOPE_PATHS = 10_000;
export type ProjectSelectorScope = 'all' | { files: readonly string[]; directories: readonly string[] };

interface HookProjectPaths {
  scope: 'all' | { files: string[]; directories?: string[] } | null;
  hints?: readonly ProjectPathHint[];
}

async function hookMain(displayablePath: typeof isDisplayableProjectPath) {
  const fsp = await import('node:fs/promises');
  const path = await import('node:path');
  const crypto = await import('node:crypto');
  const url = await import('node:url');

  const WINDOWS_DEVICE_NAMES = new Set([
    'CON', 'PRN', 'AUX', 'NUL',
    'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
    'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
    'CONIN$', 'CONOUT$',
  ]);

  function isDeviceName(segment: string) {
    const base = segment.split('.')[0]!.toUpperCase();
    return WINDOWS_DEVICE_NAMES.has(base);
  }

  function isInside(parent: string, child: string) {
    const p = process.platform === 'win32' ? path.resolve(parent).toLowerCase() : path.resolve(parent);
    const c = process.platform === 'win32' ? path.resolve(child).toLowerCase() : path.resolve(child);
    const rel = path.relative(p, c);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  }

  function geminiConfig(segment: string) {
    return segment.toLowerCase() === '.gemini' || (process.platform === 'win32' && /^(?:gemini|ge[0-9a-f]{4})~\d+(\..*)?$/i.test(segment));
  }

  function canonicalProtected(target: string) {
    const parts = path.relative(manifest.canonicalCopyRoot, target).split(/[\\/]+/).filter(Boolean).map(part => part.toLowerCase());
    return parts.includes('.git') || parts[0] === '.agents' || parts.some(geminiConfig);
  }

  function emitDecision(decision: string, reason: string): never {
    console.log(JSON.stringify({ decision, reason }));
    process.exit(0);
  }

  // Every ancestor must be a real directory and the leaf a single-link regular file, all resolving inside the canonical root.
  async function safeRegularFile(root: string, canonicalRoot: string, segs: string[], target: string): Promise<boolean> {
    try {
      let current = root;
      for (const seg of segs.slice(0, -1)) {
        current = path.join(current, seg);
        const st = await fsp.lstat(current);
        if (st.isSymbolicLink() || !st.isDirectory() || !isInside(canonicalRoot, await fsp.realpath(current))) return false;
      }
      const leaf = await fsp.lstat(target);
      return !leaf.isSymbolicLink() && leaf.isFile() && leaf.nlink === 1 && isInside(canonicalRoot, await fsp.realpath(target));
    } catch {
      return false;
    }
  }

  async function projectPathExamples(): Promise<string[]> {
    const examples: string[] = [];
    const hints = manifest.projectPaths?.hints;
    if (!Array.isArray(hints) || !hints.length) return examples;
    const { constants } = await import('node:fs');
    const canPinDirectories = process.platform === 'linux';
    const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
    const descriptorPath = (handle: { fd: number }) => `/proc/self/fd/${handle.fd}`;
    const root = canPinDirectories ? await fsp.open('..', directoryFlags).catch(() => undefined) : undefined;
    try {
      if (canPinDirectories && (!root || path.relative(manifest.canonicalCopyRoot, await fsp.readlink(descriptorPath(root))) !== '')) return examples;
      for (const hint of hints.slice(0, 3)) {
        if (typeof hint?.path !== 'string' || !displayablePath(hint.path)) continue;
        const segments = hint.path.split('/');
        if (segments.some(isDeviceName) || (!root && segments.length > 1)) continue;
        const opened: Array<Awaited<ReturnType<typeof fsp.open>>> = [];
        try {
          let parent = root;
          let canonicalParent = manifest.canonicalCopyRoot;
          // Open each parent without following its final component, then address the next hop through that handle.
          for (const segment of segments.slice(0, -1)) {
            parent = await fsp.open(`${descriptorPath(parent!)}/${segment}`, directoryFlags);
            opened.push(parent);
            canonicalParent = path.join(canonicalParent, segment);
            if (await fsp.readlink(descriptorPath(parent)) !== canonicalParent) throw new Error('Hint directory changed');
          }
          const leaf = segments.at(-1)!;
          const stat = await fsp.lstat(parent ? `${descriptorPath(parent)}/${leaf}` : path.join('..', leaf), { bigint: true });
          if (!stat.isSymbolicLink() && stat.isFile() && stat.nlink === 1n && stat.dev.toString() === hint.dev &&
              stat.ino.toString() === hint.ino && stat.ctimeNs.toString() === hint.ctimeNs &&
              (!parent || await fsp.readlink(descriptorPath(parent)) === canonicalParent)) examples.push(hint.path);
        } catch {
          // Optional examples must not change a recorded decision.
        } finally {
          for (const handle of opened) await handle.close().catch(() => {});
        }
      }
    } catch {
      // No pinned copy root available.
    } finally {
      await root?.close().catch(() => {});
    }
    return examples;
  }

  // 1. Read manifest relative to hook cwd (.agents)
  const manifestPath = path.resolve(process.cwd(), 'bridge-execution-policy.json');
  let manifestStat;
  try {
    manifestStat = await fsp.lstat(manifestPath);
  } catch {
    emitDecision('deny', 'Denied by execution policy');
  }
  if (!manifestStat || manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
    emitDecision('deny', 'Denied by execution policy');
  }

  let manifest: { version: number; policy: ResolvedAgentPolicy; originalCopyRoot: string; canonicalCopyRoot: string; hookSha256: string; executionId: string; receiptPath: string; receiptIdentity: { dev: string; ino: string }; skillFiles: string[]; readOnlyRoots?: string[]; readOnlyCanonicalRoots?: string[]; projectPaths?: HookProjectPaths };
  try {
    const manifestText = await fsp.readFile(manifestPath, 'utf8');
    manifest = JSON.parse(manifestText);
  } catch {
    emitDecision('deny', 'Denied by execution policy');
  }
  if (!manifest || typeof manifest !== 'object' || manifest.version !== 1) {
    emitDecision('deny', 'Denied by execution policy');
  }

  // 2. Verify hook script source hash
  try {
    const scriptPath = url.fileURLToPath(import.meta.url);
    const hookStat = await fsp.lstat(scriptPath);
    if (hookStat.isSymbolicLink() || !hookStat.isFile()) {
      emitDecision('deny', 'Denied by execution policy');
    }
    const hookSource = await fsp.readFile(scriptPath, 'utf8');
    const hookHash = crypto.createHash('sha256').update(hookSource, 'utf8').digest('hex');
    if (hookHash !== manifest.hookSha256) {
      emitDecision('deny', 'Denied by execution policy');
    }
  } catch {
    emitDecision('deny', 'Denied by execution policy');
  }

  // 3. Verify public policy hash
  try {
    const publicPayload = {
      mode: manifest.policy.mode,
      nativeTools: manifest.policy.nativeTools,
      mcpServers: manifest.policy.mcpServers,
      catalogSha256: manifest.policy.catalogSha256,
      readOnlyDefault: manifest.policy.readOnlyDefault,
    };
    const policyHash = crypto.createHash('sha256').update(JSON.stringify(publicPayload)).digest('hex');
    if (policyHash !== manifest.policy.sha256) {
      emitDecision('deny', 'Denied by execution policy');
    }
  } catch {
    emitDecision('deny', 'Denied by execution policy');
  }

  // 4. Verify canonical workspace identity
  const isWindows = process.platform === 'win32';
  try {
    const expectedCanonical = path.resolve(manifest.canonicalCopyRoot);
    const actualCanonical = path.resolve(await fsp.realpath(path.resolve(process.cwd(), '..')));
    const match = isWindows
      ? expectedCanonical.toLowerCase() === actualCanonical.toLowerCase()
      : expectedCanonical === actualCanonical;
    if (!match) {
      emitDecision('deny', 'Denied by execution policy');
    }
  } catch {
    emitDecision('deny', 'Denied by execution policy');
  }

  // 5. Read bounded 1MiB stdin
  let rawStdin = '';
  try {
    rawStdin = await new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      process.stdin.on('data', chunk => {
        total += chunk.length;
        if (total > 1024 * 1024) {
          process.stdin.pause();
          reject(new Error('STDIN_TOO_LARGE'));
        } else {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
      });
      process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      process.stdin.on('error', reject);
    });
  } catch {
    emitDecision('deny', 'Denied by execution policy');
  }

  let input;
  try {
    input = JSON.parse(rawStdin);
  } catch {
    emitDecision('deny', 'Denied by execution policy');
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    emitDecision('deny', 'Denied by execution policy');
  }

  // Check workspacePaths if provided
  if (Array.isArray(input.workspacePaths) && input.workspacePaths.length > 0) {
    const origRoot = path.resolve(manifest.originalCopyRoot);
    const canonRoot = path.resolve(manifest.canonicalCopyRoot);
    const matchAny = input.workspacePaths.some((wp: unknown) => {
      if (typeof wp !== 'string') return false;
      const res = path.resolve(wp);
      return isWindows
        ? (res.toLowerCase() === origRoot.toLowerCase() || res.toLowerCase() === canonRoot.toLowerCase())
        : (res === origRoot || res === canonRoot);
    });
    if (!matchAny) {
      emitDecision('deny', 'Denied by execution policy');
    }
  }

  // 6. Evaluate decision
  const toolCall = input.toolCall;
  const toolName = toolCall?.name;
  const args = toolCall?.args;
  const conversationId = typeof input.conversationId === 'string' ? input.conversationId : null;

  let decision = 'deny';
  let reason = 'Denied by execution policy';
  let scopeGuidance = false;

  if (typeof toolName !== 'string') {
    decision = 'deny';
    reason = 'Invalid tool call';
  } else if (toolName === 'finish') {
    decision = 'allow';
    reason = 'Finish tool is permitted';
  } else if (toolName === 'call_mcp_tool') {
    let mcpAllowed = false;
    if (args && typeof args === 'object' && !Array.isArray(args)) {
      const keys = Object.keys(args).filter(key => key !== 'toolAction' && key !== 'toolSummary');
      const metadataValid = ['toolAction', 'toolSummary'].every(key => args[key] === undefined || (typeof args[key] === 'string' && args[key].length <= 2000));
      if (metadataValid && keys.length === 3 && keys.includes('ServerName') && keys.includes('ToolName') && keys.includes('Arguments')) {
        const { ServerName, ToolName, Arguments } = args;
        if (typeof ServerName === 'string' && typeof ToolName === 'string' &&
            Arguments && typeof Arguments === 'object' && !Array.isArray(Arguments)) {
          let argsBytes = 0;
          try {
            argsBytes = Buffer.byteLength(JSON.stringify(Arguments), 'utf8');
          } catch {
            argsBytes = 999999;
          }
          if (argsBytes <= 50000) {
            const s = manifest.policy.mcpServers?.find((srv: { serverName: string; tools: string[] }) => srv.serverName === ServerName);
            if (s && Array.isArray(s.tools) && s.tools.includes(ToolName)) {
              mcpAllowed = true;
            }
          }
        }
      }
    }
    if (mcpAllowed) {
      decision = 'allow';
      reason = 'MCP tool authorized by policy';
    } else {
      decision = 'deny';
      reason = 'MCP server, tool or argument envelope is not authorized';
    }
  } else if (
    [
      'view_file',
      'read_file',
      'write_to_file',
      'write_file',
      'replace_file_content',
      'multi_replace_file_content',
      'edit_file',
    ].includes(toolName)
  ) {
    const isModernFileTool = toolName === 'read_file' || toolName === 'write_file' || toolName === 'edit_file';
    const normalizedTool =
      toolName === 'read_file'
        ? 'view_file'
        : toolName === 'write_file'
          ? 'write_to_file'
          : toolName === 'edit_file'
            ? 'replace_file_content'
            : toolName;
    const requiredCapabilities =
      toolName === 'edit_file'
        ? ['replace_file_content', 'multi_replace_file_content']
        : [normalizedTool];
    const isWrite = normalizedTool !== 'view_file';
    if (!manifest.policy.nativeTools || !manifest.policy.nativeTools.some(tool => requiredCapabilities.includes(tool))) {
      decision = 'deny';
      reason = `Tool ${toolName} not allowed by native tools policy`;
    } else if (isWrite && manifest.policy.mode === 'read-only') {
      decision = 'deny';
      reason = 'Write tools not allowed in read-only mode';
    } else {
      const hasObjectArgs = Boolean(args) && typeof args === 'object' && !Array.isArray(args);
      const expectedTargetKey = isModernFileTool
        ? 'Path'
        : toolName === 'view_file'
          ? 'AbsolutePath'
          : 'TargetFile';
      const conflictingTargetKeys = [
        'Path',
        'AbsolutePath',
        'TargetFile',
        'path',
        'filePath',
        'file_path',
        'targetFile',
        'target_file',
        'absolutePath',
        'absolute_path',
      ].filter(key => key !== expectedTargetKey);
      const hasUnambiguousTarget =
        hasObjectArgs && !conflictingTargetKeys.some(key => key in args);
      const isPlainObject = (val: unknown): boolean =>
        Boolean(val) && typeof val === 'object' && !Array.isArray(val);
      const modernAllowedKeys =
        toolName === 'read_file'
          ? ['Path', 'StartLine', 'EndLine', 'ByteOffset', 'toolAction', 'toolSummary']
          : toolName === 'write_file'
            ? ['Path', 'Content', 'Overwrite', 'Append', 'ArtifactMetadata', 'toolAction', 'toolSummary']
            : ['Path', 'Target', 'Replacement', 'ArtifactMetadata', 'toolAction', 'toolSummary'];
      const modernMetadataValid =
        hasObjectArgs &&
        ['toolAction', 'toolSummary'].every(
          key => args[key] === undefined || (typeof args[key] === 'string' && args[key].length <= 2000)
        );
      const modernEnvelopeValid =
        !isModernFileTool ||
        (modernMetadataValid &&
          Object.keys(args).every(key => modernAllowedKeys.includes(key)) &&
          (toolName !== 'read_file' ||
            ((args.StartLine === undefined || (Number.isSafeInteger(args.StartLine) && args.StartLine >= 1)) &&
              (args.EndLine === undefined || (Number.isSafeInteger(args.EndLine) && args.EndLine >= 1)) &&
              (args.StartLine === undefined || args.EndLine === undefined || args.StartLine <= args.EndLine) &&
              (args.ByteOffset === undefined || (Number.isSafeInteger(args.ByteOffset) && args.ByteOffset >= 0)))) &&
          (toolName !== 'write_file' ||
            (typeof args.Content === 'string' &&
              (args.Overwrite === undefined || typeof args.Overwrite === 'boolean') &&
              (args.Append === undefined || typeof args.Append === 'boolean') &&
              !(args.Append === true && args.Overwrite === true) &&
              (args.ArtifactMetadata === undefined || isPlainObject(args.ArtifactMetadata)))) &&
          (toolName !== 'edit_file' ||
            (typeof args.Target === 'string' &&
              typeof args.Replacement === 'string' &&
              (args.ArtifactMetadata === undefined || isPlainObject(args.ArtifactMetadata)))));
      const rawTarget = hasUnambiguousTarget && modernEnvelopeValid ? args[expectedTargetKey] : undefined;
      let pathValid = typeof rawTarget === 'string' && rawTarget.length > 0 && rawTarget.length <= 4000;
      let pathDenyReason = 'Invalid or non-absolute target file path';
      if (pathValid) {
        if (!isWindows && rawTarget.includes('\\')) {
          pathValid = false;
          pathDenyReason = 'Target path cannot contain backslashes on non-Windows platforms';
        } else if (!path.isAbsolute(rawTarget)) {
          pathValid = false;
        } else if (isWindows) {
          if (!/^[A-Za-z]:[\\/]/.test(rawTarget) || /^(?:\\\\|\/\/|\\\\\?\\)/.test(rawTarget) || rawTarget.slice(2).includes(':')) {
            pathValid = false;
          }
        }
        if (pathValid && (/[\x00-\x1f]/.test(rawTarget) || rawTarget.split(/[\\/]+/).some((part: string) => part === '.' || part === '..'))) {
          pathValid = false;
        }
      }

      if (!pathValid) {
        decision = 'deny';
        reason = pathDenyReason;
      } else {
        const resolvedTarget = path.resolve(rawTarget);
        const insideOriginal = isInside(manifest.originalCopyRoot, resolvedTarget);
        const insideCanonical = isInside(manifest.canonicalCopyRoot, resolvedTarget);

        if (!insideOriginal && !insideCanonical) {
          // Bundled skill snapshots outside the copy may be read, never written, and only through real directories inside the root.
          const roots = (manifest.readOnlyRoots ?? []).filter(root => isInside(root, resolvedTarget));
          let readOnlyResource = false;
          if (toolName === 'read_file' || toolName === 'view_file') {
            for (const [index, root] of (manifest.readOnlyRoots ?? []).entries()) {
              const pinned = manifest.readOnlyCanonicalRoots?.[index];
              if (!pinned || !isInside(root, resolvedTarget)) continue;
              const rootStat = await fsp.lstat(root).catch(() => undefined);
              const current = await fsp.realpath(root).catch(() => undefined);
              const segs = path.relative(root, resolvedTarget).split(/[\\/]+/).filter(Boolean);
              const rootPinned = Boolean(rootStat?.isDirectory() && !rootStat.isSymbolicLink() && current && isInside(pinned, current) && isInside(current, pinned));
              if (rootPinned && segs.length > 0 && await safeRegularFile(root, pinned, segs, resolvedTarget)) {
                readOnlyResource = true;
                break;
              }
            }
          }
          decision = readOnlyResource ? 'allow' : 'deny';
          reason = readOnlyResource ? 'Read-only bundled skill resource' : roots.length > 0 ? 'Unsafe ancestry or non-regular file in read-only resource' : 'Path is outside the project copy';
          scopeGuidance = !readOnlyResource && roots.length === 0;
        } else {
          const rootUsed = insideOriginal ? manifest.originalCopyRoot : manifest.canonicalCopyRoot;
          let relToRoot = path.relative(rootUsed, resolvedTarget);
          if (isWindows && (relToRoot.startsWith('..') || path.isAbsolute(relToRoot))) {
            relToRoot = path.relative(path.resolve(rootUsed).toLowerCase(), path.resolve(resolvedTarget).toLowerCase());
          }
          const segs = relToRoot.split(/[\\/]+/).filter(Boolean);

          let segsSafe = true;
          for (const seg of segs) {
            if (seg === '.' || seg === '..' || /[. ]$/.test(seg) || isDeviceName(seg)) {
              segsSafe = false;
              break;
            }
          }
          if (isWrite && segs.length === 1 && ['node', 'node.exe', 'node.com', 'node.cmd', 'node.bat'].includes(segs[0]!.toLowerCase())) segsSafe = false;
          if (segs.some(s => s.toLowerCase() === '.git' || geminiConfig(s))) {
            segsSafe = false;
          }

          if (!segsSafe) {
            decision = 'deny';
            reason = 'Path contains invalid characters or accesses protected Git or Gemini configuration';
          } else if (segs[0]?.toLowerCase() === '.agents') {
            if (isWrite) {
              decision = 'deny';
              reason = 'All writes to .agents are denied';
            } else {
              const forwardRel = segs.join('/');
              if (!Array.isArray(manifest.skillFiles) || !manifest.skillFiles.includes(forwardRel)) {
                decision = 'deny';
                reason = 'Reads in .agents only permitted for explicitly allowed skill files';
              } else {
                if (await safeRegularFile(rootUsed, manifest.canonicalCopyRoot, segs, resolvedTarget)) {
                  decision = 'allow';
                  reason = 'Skill file read permitted';
                } else {
                  decision = 'deny';
                  reason = 'Unsafe ancestry or non-regular file in skill path';
                }
              }
            }
          } else {
            let ancestorFailure: string | undefined;
            let usedLegacyWriteFallback = false;
            let current = rootUsed;
            for (let i = 0; i < segs.length - 1; i++) {
              current = path.join(current, segs[i]!);
              let st;
              try {
                st = await fsp.lstat(current);
              } catch (error) {
                const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
                if (normalizedTool === 'write_to_file' && missing) break;
                ancestorFailure = missing ? 'A target ancestor is missing from the copy' : 'Could not inspect target ancestry';
                break;
              }
              if (st.isSymbolicLink() || !st.isDirectory()) {
                ancestorFailure = 'Target ancestry is not a safe directory';
                break;
              }
              try {
                const r = await fsp.realpath(current);
                if (!isInside(manifest.canonicalCopyRoot, r) || canonicalProtected(r)) {
                  ancestorFailure = 'Target ancestry resolved outside the canonical copy or into a protected path';
                  break;
                }
              } catch (error) {
                // Preserve the write fallback, but a failed realpath is not proof of absence.
                if (normalizedTool === 'write_to_file' && (error as NodeJS.ErrnoException).code === 'ENOENT') {
                  usedLegacyWriteFallback = true;
                  break;
                }
                ancestorFailure = 'Failed to verify target ancestry realpath';
                break;
              }
            }

            if (ancestorFailure) {
              decision = 'deny';
              reason = ancestorFailure;
            } else {
              let leafSt = null;
              let leafMissing = false;
              try {
                leafSt = await fsp.lstat(resolvedTarget);
              } catch (error) {
                leafMissing = (error as NodeJS.ErrnoException).code === 'ENOENT';
              }

              if (normalizedTool === 'view_file' || normalizedTool === 'replace_file_content' || normalizedTool === 'multi_replace_file_content') {
                if (!leafSt) {
                  decision = 'deny';
                  reason = leafMissing ? 'Target file is missing from the copy' : 'Could not inspect target file';
                } else if (leafSt.isSymbolicLink() || !leafSt.isFile() || leafSt.nlink !== 1) {
                  decision = 'deny';
                  reason = 'Target is not a safe regular file';
                } else {
                  try {
                    const realLeaf = await fsp.realpath(resolvedTarget);
                    if (!isInside(manifest.canonicalCopyRoot, realLeaf) || canonicalProtected(realLeaf)) {
                      decision = 'deny';
                      reason = 'Target file resolved outside canonical copy';
                    } else {
                      decision = 'allow';
                      reason = 'File access permitted';
                    }
                  } catch {
                    decision = 'deny';
                    reason = 'Failed to verify target file realpath';
                  }
                }
              } else if (normalizedTool === 'write_to_file') {
                if (leafSt) {
                  if (leafSt.isSymbolicLink() || !leafSt.isFile() || leafSt.nlink !== 1) {
                    decision = 'deny';
                    reason = 'Target leaf cannot be a symlink or directory';
                  } else {
                    try {
                      const realLeaf = await fsp.realpath(resolvedTarget);
                      if (!isInside(manifest.canonicalCopyRoot, realLeaf) || canonicalProtected(realLeaf)) {
                        decision = 'deny';
                        reason = 'Target file resolved outside canonical copy';
                      } else {
                        decision = 'allow';
                        reason = usedLegacyWriteFallback ? 'Write permitted by the existing creation policy' : 'Write to existing file permitted';
                      }
                    } catch {
                      decision = 'deny';
                      reason = 'Failed to verify target file realpath';
                    }
                  }
                } else {
                  decision = 'allow';
                  reason = leafMissing && !usedLegacyWriteFallback
                    ? 'New write leaf permitted through safe ancestry'
                    : 'Write permitted by the existing creation policy';
                }
              }
            }
            // Scope changes diagnostics only. Existing checks still decide access, including to new files.
            const scope = manifest.projectPaths?.scope;
            if (decision === 'deny' && scope !== undefined && scope !== 'all') {
              const hash = (relative: string) => crypto.createHash('sha256').update(JSON.stringify(relative)).digest('hex');
              // Match exact spelling without probing for case-folded or short-name aliases.
              const directories = scope?.directories;
              let member = Array.isArray(scope?.files) && scope.files.includes(hash(segs.join('/')));
              if (!member && Array.isArray(directories) && directories.length) {
                const directoryHashes = new Set(directories);
                member = segs.some((_, index) => directoryHashes.has(hash(segs.slice(0, index + 1).join('/'))));
              }
              if (!member) {
                reason = process.platform === 'linux' && Array.isArray(directories)
                  ? 'Path is outside the authorized project selection'
                  : 'Path could not be verified in the project copy';
                scopeGuidance = true;
              }
            }
          }
        }
      }
    }
  } else {
    decision = 'deny';
    reason = `Tool ${toolName} not permitted`;
  }

  // 7. Append to receipt
  let edit: { pathSha256: string; targetSha256: string; targetBytes: number; targetLines: number; mismatch: string } | undefined;
  if (toolName === 'edit_file' && decision === 'allow' && typeof args?.Target === 'string') {
    const target = args.Target as string;
    const rawPath = String(args.Path);
    let mismatch = 'unknown';
    try {
      const handle = await fsp.open(path.resolve(rawPath), 'r');
      try {
        const st = await handle.stat();
        if (st.isFile() && target.length > 0) {
          const maxBytes = 16 * 1024 * 1024;
          const buf = Buffer.alloc(maxBytes + 1);
          let length = 0;
          while (length < buf.length) {
            const { bytesRead } = await handle.read(buf, length, buf.length - length, length);
            if (bytesRead === 0) break;
            length += bytesRead;
          }
          if (length <= maxBytes) {
            const content = buf.subarray(0, length).toString('utf8');
            const lf = (s: string) => s.replace(/\r\n|\r/g, '\n');
            const ws = (s: string) => s.replace(/[ \t]+/g, ' ').replace(/ (?=\r|\n|$)/g, '');
            const uni = (s: string) => s.normalize('NFKC').replace(/[\u200b\u200c\u200d\u2060\ufeff]/g, '');
            if (content.includes(target)) mismatch = 'none';
            else if (lf(content).includes(lf(target))) mismatch = 'line-endings';
            else {
              const wsTarget = ws(target);
              if (wsTarget.length > 0 && ws(content).includes(wsTarget)) mismatch = 'whitespace';
              else {
                const uniTarget = uni(target);
                if (uniTarget.length > 0 && uni(content).includes(uniTarget)) mismatch = 'unicode';
              }
            }
          }
        }
      } finally {
        await handle.close();
      }
    } catch {}
    edit = {
      pathSha256: crypto.createHash('sha256').update(rawPath, 'utf8').digest('hex'),
      targetSha256: crypto.createHash('sha256').update(target, 'utf8').digest('hex'),
      targetBytes: Buffer.byteLength(target, 'utf8'),
      targetLines: target.split(/\r\n|\r|\n/).length,
      mismatch,
    };
  }

  const receiptEntry = JSON.stringify({
    executionId: manifest.executionId,
    policySha256: manifest.policy.sha256,
    conversationId,
    toolName: typeof toolName === 'string' ? toolName : 'unknown',
    decision,
    ...(edit ? { edit } : {}),
  }) + '\n';
  const entryBytes = Buffer.byteLength(receiptEntry, 'utf8');

  let receiptOk = false;
  try {
    const statBefore = await fsp.lstat(manifest.receiptPath, { bigint: true });
    if (!statBefore.isSymbolicLink() && statBefore.isFile() && statBefore.nlink === 1n && statBefore.dev.toString() === manifest.receiptIdentity?.dev && statBefore.ino.toString() === manifest.receiptIdentity?.ino) {
      if (statBefore.size + BigInt(entryBytes) <= 1048576n) {
        const handle = await fsp.open(manifest.receiptPath, 'a');
        try {
          const statAfter = await handle.stat({ bigint: true });
          if (statAfter.isFile() && statAfter.nlink === 1n && statAfter.dev === statBefore.dev && statAfter.ino === statBefore.ino && statAfter.size + BigInt(entryBytes) <= 1048576n) {
            await handle.write(receiptEntry);
            receiptOk = true;
          }
        } finally {
          await handle.close();
        }
      }
    }
  } catch {}

  if (!receiptOk) {
    decision = 'deny';
    reason = 'Receipt write error or receipt size limit exceeded';
  } else if (scopeGuidance) {
    reason += '. Use includePaths to select project paths for a new copy.';
    const examples = await projectPathExamples();
    if (examples.length) reason += ' Authorized project paths (relative to the copy): ' + JSON.stringify(examples);
  }

  emitDecision(decision, reason);
}

export function generateHookSource(): string {
  return `(${hookMain.toString()})(${isDisplayableProjectPath.toString()}).catch(() => {
  console.log(JSON.stringify({ decision: 'deny', reason: 'Denied by execution policy' }));
  process.exit(0);
});\n`;
}

interface ProvenMcpHandoffContext {
  previousPolicy: StagedExecutionPolicy;
  previousStateDirectory: string;
}

interface ExecutionPolicySetup {
  policy: ResolvedAgentPolicy;
  catalog: McpCatalogEntry[];
  stateDirectory: string;
  executionId: string;
  skillFiles?: readonly string[];
  readOnlyRoots?: readonly string[];
  projectPaths?: { selectors?: ProjectSelectorScope; admitted?: readonly string[]; hints: readonly ProjectPathHint[] };
}

function buildMcpConfigContent(policy: ResolvedAgentPolicy, catalog: McpCatalogEntry[]): string {
  const mcpConfig: Record<string, unknown> = {};
  for (const server of policy.mcpServers) {
    const entry = catalog.find((c) => c.id === server.serverId);
    if (!entry) {
      throw new BridgeError('POLICY_NOT_ALLOWED', `MCP server '${server.serverId}' not found in catalog`);
    }
    const serverConfig: Record<string, unknown> = {};
    if (entry.command !== undefined) {
      serverConfig.command = entry.command;
      if (entry.args !== undefined) serverConfig.args = entry.args;
      if (entry.env !== undefined) serverConfig.env = entry.env;
      if (entry.cwd !== undefined) serverConfig.cwd = entry.cwd;
    } else if (entry.serverUrl !== undefined) {
      serverConfig.serverUrl = entry.serverUrl;
      if (entry.headers !== undefined) serverConfig.headers = entry.headers;
    }
    const selectedToolSet = new Set(server.tools);
    const disabledTools = entry.tools
      .map((t) => t.name)
      .filter((t) => !selectedToolSet.has(t));
    if (disabledTools.length > 0) {
      serverConfig.disabledTools = disabledTools;
    }
    mcpConfig[server.serverName] = serverConfig;
  }
  return JSON.stringify({ mcpServers: mcpConfig }, null, 2) + '\n';
}

export async function stageExecutionPolicy(
  copyDirectory: string,
  setup: ExecutionPolicySetup,
  remaining: ProjectLimits
): Promise<StagedExecutionPolicy> {
  return stageExecutionPolicyInternal(copyDirectory, setup, remaining);
}

export async function handoffExecutionPolicyWithProvenMcpConfig(
  copyDirectory: string,
  setup: ExecutionPolicySetup,
  remaining: ProjectLimits,
  previousPolicy: StagedExecutionPolicy,
  previousStateDirectory: string,
): Promise<StagedExecutionPolicy> {
  return stageExecutionPolicyInternal(copyDirectory, setup, remaining, { previousPolicy, previousStateDirectory });
}

async function stageExecutionPolicyInternal(
  copyDirectory: string,
  setup: ExecutionPolicySetup,
  remaining: ProjectLimits,
  handoff?: ProvenMcpHandoffContext,
): Promise<StagedExecutionPolicy> {
  resolvedAgentPolicySchema.parse(setup.policy);
  mcpCatalogSchema.parse(setup.catalog);
  const selectedDefinitions = setup.policy.mcpServers.map(server => setup.catalog.find(entry => entry.id === server.serverId));
  if (selectedDefinitions.some(entry => !entry) || crypto.createHash('sha256').update(JSON.stringify(selectedDefinitions)).digest('hex') !== setup.policy.catalogSha256) throw new BridgeError('AGENT_POLICY_CHANGED', 'Trusted MCP catalog changed after task admission');
  // Validate stateDirectory: absolute, nonroot, nonlink
  await assertNoLinkAncestry(setup.stateDirectory, 'stateDirectory');
  const resolvedState = path.resolve(setup.stateDirectory);
  const stateParsed = path.parse(resolvedState);
  if (resolvedState === stateParsed.root) {
    throw new BridgeError('UNSAFE_PROJECT_PATH', 'stateDirectory cannot be a volume root');
  }

  const stateInfo = await fsp.lstat(resolvedState).catch(() => undefined);
  if (stateInfo && (stateInfo.isSymbolicLink() || !stateInfo.isDirectory())) {
    throw new BridgeError('UNSAFE_PROJECT_PATH', 'stateDirectory cannot be a symlink or non-directory');
  }

  const canonicalState = stateInfo ? await fsp.realpath(resolvedState) : resolvedState;
  if (pathsEqual(canonicalState, stateParsed.root)) {
    throw new BridgeError('UNSAFE_PROJECT_PATH', 'canonical stateDirectory cannot be a root directory');
  }

  // Validate owned copy root: either canonical fixed workspace under stateDirectory/workspaces/<rootKey>,
  // or legacy temporary copy directly under os.tmpdir() with owned prefix.
  const canonicalTmp = await fsp.realpath(os.tmpdir());
  const absoluteCopy = path.resolve(copyDirectory);
  const copyInfo = await fsp.lstat(absoluteCopy).catch(() => undefined);
  if (!copyInfo || !copyInfo.isDirectory() || copyInfo.isSymbolicLink()) {
    throw new BridgeError('UNSAFE_PROJECT_PATH', 'copyDirectory must be an existing non-link directory');
  }
  const canonicalCopy = await fsp.realpath(absoluteCopy);
  const isFixedWorkspace = isOwnedWorkspacePath(canonicalCopy, 'copy', [canonicalState]);
  if (isFixedWorkspace) {
    await assertNoLinkAncestry(absoluteCopy, 'copyDirectory');
  } else {
    const copyParent = path.dirname(absoluteCopy);
    const canonicalParent = await fsp.realpath(copyParent);
    if (!pathsEqual(canonicalTmp, canonicalParent) || !hasOwnedPrefix(path.basename(absoluteCopy), 'copy') || !hasOwnedPrefix(path.basename(canonicalCopy), 'copy')) {
      throw new BridgeError('UNSAFE_PROJECT_PATH', 'copyDirectory must be an owned workspace or temporary copy');
    }
    const relStateCopy = path.relative(canonicalState, canonicalCopy);
    if (relStateCopy === '' || (!relStateCopy.startsWith('..') && !path.isAbsolute(relStateCopy))) {
      throw new BridgeError('UNSAFE_PROJECT_PATH', 'copyDirectory cannot be inside stateDirectory');
    }
  }

  const relCopyState = path.relative(canonicalCopy, canonicalState);
  if (relCopyState === '' || (!relCopyState.startsWith('..') && !path.isAbsolute(relCopyState))) {
    throw new BridgeError('UNSAFE_PROJECT_PATH', 'stateDirectory cannot be inside copyDirectory');
  }

  // Validate executionId UUID
  if (typeof setup.executionId !== 'string' || !UUID_REGEX.test(setup.executionId)) {
    throw new BridgeError('POLICY_NOT_ALLOWED', `Invalid executionId UUID: ${String(setup.executionId)}`);
  }

  validatePathFormat(copyDirectory, 'copyDirectory');
  // The native hook resolves node in its .agents working directory on Windows.
  for (const directory of [copyDirectory, path.join(copyDirectory, '.agents')]) {
    for (const name of ['node', 'node.exe', 'node.com', 'node.cmd', 'node.bat']) {
      if (await fsp.lstat(path.join(directory, name)).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; })) throw new BridgeError('CONFLICTING_EXECUTION_POLICY', 'Project cannot shadow the trusted hook runtime');
    }
  }
  // Reject conflicting existing 4 managed paths before writing anything (fresh stage only)
  if (!handoff) {
    for (const managedPath of EXECUTION_POLICY_PATHS) {
      const target = path.join(copyDirectory, managedPath);
      let stat;
      try {
        stat = await fsp.lstat(target);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          continue;
        }
        throw err;
      }
      if (stat) {
        throw new BridgeError('CONFLICTING_EXECUTION_POLICY', `Conflicting managed path exists: ${managedPath}`);
      }
    }
  }

  // Validate .agents directory if it exists
  const agentsDir = path.join(copyDirectory, '.agents');
  try {
    const agentsStat = await fsp.lstat(agentsDir);
    if (agentsStat.isSymbolicLink()) {
      throw new BridgeError('UNSAFE_PROJECT_PATH', '.agents cannot be a symlink or junction');
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }

  // Validate allowed skillFiles (strict relative paths only below .agents/skills/)
  const allowedSkillFiles: string[] = [];
  if (setup.skillFiles) {
    for (const sf of setup.skillFiles) {
      if (typeof sf !== 'string' || !sf) {
        throw new BridgeError('POLICY_NOT_ALLOWED', 'skillFiles items must be non-empty strings');
      }
      const normalized = sf.replaceAll('\\', '/');
      if (!normalized.startsWith('.agents/skills/') || normalized.includes('..')) {
        throw new BridgeError('POLICY_NOT_ALLOWED', `skillFiles must be strictly relative paths below .agents/skills/: ${sf}`);
      }
      const parts = normalized.split('/');
      if (parts.some((p) => !p || p === '.' || p === '..')) {
        throw new BridgeError('POLICY_NOT_ALLOWED', `Invalid skillFile path: ${sf}`);
      }
      for (const part of parts) {
        if (isWindowsDeviceName(part) || /[. ]$/.test(part) || /[\x00-\x1f]/.test(part)) {
          throw new BridgeError('POLICY_NOT_ALLOWED', `Invalid skillFile path characters: ${sf}`);
        }
      }
      allowedSkillFiles.push(normalized);
    }
  }

  // Prepare private receipt file
  const canonicalReceiptsDir = path.join(canonicalState, 'execution-receipts');
  const canonicalReceiptPath = path.join(canonicalReceiptsDir, `${setup.executionId}.jsonl`);
  const authorizedReceiptsDir = path.join(resolvedState, 'execution-receipts');
  const authorizedReceiptPath = path.join(authorizedReceiptsDir, `${setup.executionId}.jsonl`);
  const canonicalWitnessesDir = path.join(canonicalState, MCP_CONFIG_WITNESSES_DIR_NAME);
  const canonicalWitnessPath = path.join(canonicalWitnessesDir, `${setup.executionId.toLowerCase()}.json`);
  const authorizedWitnessesDir = path.join(resolvedState, MCP_CONFIG_WITNESSES_DIR_NAME);
  const authorizedWitnessPath = path.join(authorizedWitnessesDir, `${setup.executionId.toLowerCase()}.json`);

  await fsp.mkdir(authorizedReceiptsDir, { recursive: true, mode: 0o700 });
  await assertNoLinkAncestry(authorizedReceiptPath, 'receiptPath');

  const createdFiles: string[] = [];
  let receiptIdentity!: { dev: string; ino: string };

  try {
    // Create receipt file exclusively (flag 'wx')
    try {
      const handle = await fsp.open(authorizedReceiptPath, 'wx', 0o600);
      try { const stat = await handle.stat({ bigint: true }); receiptIdentity = { dev: stat.dev.toString(), ino: stat.ino.toString() }; } finally { await handle.close(); }
      createdFiles.push(authorizedReceiptPath);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new BridgeError('RECEIPT_COLLISION', `Preexisting receipt file: ${canonicalReceiptPath}`);
      }
      throw err;
    }

    const canonicalActual = await fsp.realpath(authorizedReceiptPath);
    if (!pathsEqual(canonicalActual, canonicalReceiptPath)) {
      throw new BridgeError('UNSAFE_PROJECT_PATH', 'Receipt path canonical identity mismatch');
    }
    const receiptStat = await fsp.lstat(authorizedReceiptPath, { bigint: true });
    if (receiptStat.isSymbolicLink() || !receiptStat.isFile() || receiptStat.nlink !== 1n ||
        receiptStat.dev.toString() !== receiptIdentity.dev || receiptStat.ino.toString() !== receiptIdentity.ino) {
      throw new BridgeError('UNSAFE_PROJECT_PATH', 'Receipt file identity or link check failed');
    }

    const receiptPath = canonicalReceiptPath;

    // Build hooks.json
    const hooksJsonContent = JSON.stringify(
      {
        'bridge-execution-hook': {
          PreToolUse: [
            {
              matcher: '*',
              hooks: [
                {
                  type: 'command',
                  command: 'node bridge-execution-hook.mjs',
                  timeout: 10,
                },
              ],
            },
          ],
        },
      },
      null,
      2
    ) + '\n';

    // Build hook script
    const hookScriptContent = generateHookSource();
    const hookScriptSha256 = crypto
      .createHash('sha256')
      .update(hookScriptContent, 'utf8')
      .digest('hex');

    // Read-only roots are pinned to their canonical location so a later link swap cannot redirect them.
    const readOnlyRoots = [...(setup.readOnlyRoots ?? [])];
    const readOnlyCanonicalRoots: string[] = [];
    for (const root of readOnlyRoots) {
      const stat = await fsp.lstat(root);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new BridgeError('UNSAFE_PROJECT_PATH', 'Read-only skill roots must be real directories');
      readOnlyCanonicalRoots.push(await fsp.realpath(root));
    }
    // Build manifest JSON
    const manifestPayload = {
      version: 1,
      policy: setup.policy,
      originalCopyRoot: copyDirectory,
      canonicalCopyRoot: canonicalCopy,
      executionId: setup.executionId,
      receiptPath,
      receiptIdentity,
      skillFiles: allowedSkillFiles,
      readOnlyRoots,
      readOnlyCanonicalRoots,
      hookSha256: hookScriptSha256,
    };
    let manifestContent = JSON.stringify(manifestPayload, null, 2) + '\n';

    // Build MCP config
    const mcpConfigContent = buildMcpConfigContent(setup.policy, setup.catalog);
    const mcpConfigBuffer = Buffer.from(mcpConfigContent, 'utf8');
    const mcpConfigSha256 = crypto.createHash('sha256').update(mcpConfigBuffer).digest('hex');

    // Sum exact UTF8 helper bytes/file count against remaining limits
    const fileCount = 4;
    if (fileCount > remaining.maxCopyFiles) {
      throw new BridgeError('COPY_LIMIT_EXCEEDED', `Staging requires ${fileCount} files, but remaining limit is ${remaining.maxCopyFiles}`);
    }

    const hooksBytes = Buffer.byteLength(hooksJsonContent, 'utf8');
    const hookScriptBytes = Buffer.byteLength(hookScriptContent, 'utf8');
    let manifestBytes = Buffer.byteLength(manifestContent, 'utf8');
    const mcpConfigBytes = Buffer.byteLength(mcpConfigContent, 'utf8');
    const totalBytes = hooksBytes + hookScriptBytes + manifestBytes + mcpConfigBytes;

    if (totalBytes > remaining.maxCopyBytes) {
      throw new BridgeError('COPY_LIMIT_EXCEEDED', `Staging requires ${totalBytes} bytes, but remaining limit is ${remaining.maxCopyBytes}`);
    }
    if (setup.projectPaths) {
      const { selectors, admitted, hints } = setup.projectPaths;
      const hash = (relative: string) => crypto.createHash('sha256').update(JSON.stringify(relative)).digest('hex');
      const scope: HookProjectPaths['scope'] = selectors === 'all' ? 'all'
        : selectors && selectors.files.length + selectors.directories.length <= MAX_DIAGNOSTIC_SCOPE_PATHS
          ? { files: selectors.files.map(hash), directories: selectors.directories.map(hash) }
          : admitted && admitted.length <= MAX_DIAGNOSTIC_SCOPE_PATHS ? { files: admitted.map(hash) } : null;
      // A partial or unavailable selector set cannot justify a claim that a target was excluded.
      for (const projectPaths of [{ scope, hints }, { scope }, { scope: null, hints }, { scope: null }]) {
        const candidate = JSON.stringify({ ...manifestPayload, projectPaths }, null, 2) + '\n';
        const candidateBytes = Buffer.byteLength(candidate, 'utf8');
        if (totalBytes - manifestBytes + candidateBytes <= remaining.maxCopyBytes) {
          manifestContent = candidate;
          manifestBytes = candidateBytes;
          break;
        }
      }
    }

    const mcpConfigPath = path.join(copyDirectory, '.agents', 'mcp_config.json');
    let provenHandoffMcpStat: Awaited<ReturnType<Awaited<ReturnType<typeof fsp.open>>['stat']>> | undefined;
    if (handoff) {
      const resolvedPrevState = await fsp.realpath(path.resolve(handoff.previousStateDirectory)).catch(() => undefined);
      if (!resolvedPrevState || !pathsEqual(resolvedPrevState, canonicalState)) {
        throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', 'Managed MCP config handoff state boundary mismatch');
      }
      const prevMcpEntry = handoff.previousPolicy.files.find(entry => entry.path === '.agents/mcp_config.json');
      if (!prevMcpEntry || prevMcpEntry.bytes !== mcpConfigBytes || prevMcpEntry.sha256 !== mcpConfigSha256) {
        throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', 'Managed MCP config policy or digest changed across handoff');
      }
      const previousWitness = await readMcpConfigWitness(handoff.previousStateDirectory, handoff.previousPolicy.executionId);
      if (!previousWitness) {
        throw new BridgeError(
          'EXECUTION_POLICY_VERIFICATION_FAILED',
          'Managed MCP config staging witness is missing; refusing Windows LPAC transition without verified custody proof',
        );
      }
      const expectedAgentsCanonical = path.join(canonicalCopy, '.agents');
      const expectedMcpCanonical = path.join(expectedAgentsCanonical, 'mcp_config.json');
      const witnessCopy = pathsEqual(previousWitness.copyDirectory, canonicalCopy)
        ? canonicalCopy : movedLegacyWorkspaceCopy(canonicalCopy, canonicalState);
      if (
        !witnessCopy ||
        !pathsEqual(previousWitness.copyDirectory, witnessCopy) ||
        !pathsEqual(previousWitness.agentsDirectory, path.join(witnessCopy, '.agents')) ||
        !pathsEqual(previousWitness.mcpConfigPath, path.join(witnessCopy, '.agents', 'mcp_config.json')) ||
        previousWitness.bytes !== mcpConfigBytes ||
        previousWitness.sha256 !== mcpConfigSha256
      ) {
        throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', 'Managed MCP config staging witness does not match copy or digest');
      }
      const [copyStat, agentsStat, mcpLstat] = await Promise.all([
        fsp.lstat(copyDirectory, { bigint: true }),
        fsp.lstat(agentsDir, { bigint: true }),
        fsp.lstat(mcpConfigPath, { bigint: true }),
      ]);
      if (
        copyStat.isSymbolicLink() || !copyStat.isDirectory() ||
        agentsStat.isSymbolicLink() || !agentsStat.isDirectory() ||
        mcpLstat.isSymbolicLink() || !mcpLstat.isFile() || mcpLstat.nlink !== 1n || mcpLstat.size !== BigInt(mcpConfigBytes)
      ) {
        throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', 'Managed MCP config object identity does not match staging witness');
      }
      const [canonicalAgentsActual, canonicalMcpActual] = await Promise.all([
        fsp.realpath(agentsDir),
        fsp.realpath(mcpConfigPath),
      ]);
      if (!pathsEqual(canonicalAgentsActual, expectedAgentsCanonical) || !pathsEqual(canonicalMcpActual, expectedMcpCanonical)) {
        throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', 'Managed MCP config canonical path mismatch');
      }
      const copyId = windowsObjectIdentityFromStat(copyStat, 'copyDirectory');
      const agentsId = windowsObjectIdentityFromStat(agentsStat, '.agents');
      if (
        copyId.volume !== previousWitness.copyVolume ||
        copyId.fileIndexHigh !== previousWitness.copyFileIndexHigh ||
        copyId.fileIndexLow !== previousWitness.copyFileIndexLow ||
        agentsId.volume !== previousWitness.agentsVolume ||
        agentsId.fileIndexHigh !== previousWitness.agentsFileIndexHigh ||
        agentsId.fileIndexLow !== previousWitness.agentsFileIndexLow
      ) {
        throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', 'Managed MCP config parent identity does not match staging witness');
      }
      const mcpHandle = await fsp.open(mcpConfigPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
      try {
        const handleStat = await mcpHandle.stat({ bigint: true });
        const mcpId = windowsObjectIdentityFromStat(handleStat, '.agents/mcp_config.json');
        if (
          !handleStat.isFile() ||
          handleStat.isSymbolicLink() ||
          handleStat.nlink !== 1n ||
          handleStat.dev !== mcpLstat.dev ||
          handleStat.ino !== mcpLstat.ino ||
          handleStat.size !== BigInt(mcpConfigBytes) ||
          mcpId.volume !== previousWitness.volume ||
          mcpId.fileIndexHigh !== previousWitness.fileIndexHigh ||
          mcpId.fileIndexLow !== previousWitness.fileIndexLow
        ) {
          throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', 'Managed MCP config object identity does not match staging witness');
        }
        const liveBytes = await mcpHandle.readFile();
        if (
          liveBytes.length !== mcpConfigBytes ||
          crypto.createHash('sha256').update(liveBytes).digest('hex') !== mcpConfigSha256
        ) {
          throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', 'Managed MCP config content hash does not match staging witness');
        }
        provenHandoffMcpStat = handleStat;
      } finally {
        await mcpHandle.close();
      }
      // Verify the 3 non-MCP helpers against the previous policy manifest by open handle before rotating only those 3.
      const nonMcpPaths = EXECUTION_POLICY_PATHS.filter(p => p !== '.agents/mcp_config.json');
      const verifiedNonMcpToUnlink: string[] = [];
      for (const managedPath of nonMcpPaths) {
        const expected = handoff.previousPolicy.files.find(entry => entry.path === managedPath);
        if (!expected) {
          throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', `Previous policy manifest missing helper: ${managedPath}`);
        }
        const fullPath = path.join(copyDirectory, managedPath);
        const helperLstat = await fsp.lstat(fullPath, { bigint: true });
        if (helperLstat.isSymbolicLink() || !helperLstat.isFile() || helperLstat.nlink !== 1n || helperLstat.size !== BigInt(expected.bytes)) {
          throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', `Refusing to rotate unverified managed helper: ${managedPath}`);
        }
        if (!pathsEqual(await fsp.realpath(path.dirname(fullPath)), expectedAgentsCanonical)) {
          throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', `Managed helper parent escaped copy: ${managedPath}`);
        }
        const helperHandle = await fsp.open(fullPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
        try {
          const hStat = await helperHandle.stat({ bigint: true });
          if (!hStat.isFile() || hStat.isSymbolicLink() || hStat.nlink !== 1n || hStat.dev !== helperLstat.dev || hStat.ino !== helperLstat.ino || hStat.size !== BigInt(expected.bytes)) {
            throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', `Managed helper changed during verification: ${managedPath}`);
          }
          const content = await helperHandle.readFile();
          if (content.length !== expected.bytes || crypto.createHash('sha256').update(content).digest('hex') !== expected.sha256) {
            throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', `Managed helper digest mismatch: ${managedPath}`);
          }
        } finally {
          await helperHandle.close();
        }
        verifiedNonMcpToUnlink.push(fullPath);
      }
      for (const fullPath of verifiedNonMcpToUnlink) {
        await fsp.unlink(fullPath);
      }
    }

    // Write helper files
    await fsp.mkdir(agentsDir, { recursive: true, mode: 0o700 });

    const hooksPath = path.join(copyDirectory, '.agents', 'hooks.json');
    await fsp.writeFile(hooksPath, hooksJsonContent, { flag: 'wx', mode: 0o600 });
    createdFiles.push(hooksPath);

    const hookScriptPath = path.join(copyDirectory, '.agents', 'bridge-execution-hook.mjs');
    await fsp.writeFile(hookScriptPath, hookScriptContent, { flag: 'wx', mode: 0o600 });
    createdFiles.push(hookScriptPath);

    const manifestPath = path.join(copyDirectory, '.agents', 'bridge-execution-policy.json');
    await fsp.writeFile(manifestPath, manifestContent, { flag: 'wx', mode: 0o600 });
    createdFiles.push(manifestPath);

    let mcpHandleStat: Awaited<ReturnType<Awaited<ReturnType<typeof fsp.open>>['stat']>> | undefined = provenHandoffMcpStat;
    if (!handoff) {
      const mcpHandle = await fsp.open(mcpConfigPath, 'wx', 0o600);
      createdFiles.push(mcpConfigPath);
      try {
        let written = 0;
        while (written < mcpConfigBuffer.length) {
          const part = await mcpHandle.write(mcpConfigBuffer, written, mcpConfigBuffer.length - written, null);
          if (part.bytesWritten <= 0) {
            throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', 'Zero progress writing managed MCP config');
          }
          written += part.bytesWritten;
        }
        await mcpHandle.sync();
        mcpHandleStat = await mcpHandle.stat({ bigint: true });
      } finally {
        await mcpHandle.close();
      }
    }
    if (process.platform === 'win32') {
      if (!handoff) {
        // The LPAC controller skips existing children with protected DACLs.
        // Preserve the host user's ACL while keeping helper credentials out of tests.
        await promisify(execFile)(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe'), [mcpConfigPath, '/inheritance:d'], { windowsHide: true, timeout: 10000, maxBuffer: 8192 });
      }
      const [copyWinStat, agentsWinStat, mcpWinStat] = await Promise.all([
        fsp.lstat(copyDirectory, { bigint: true }),
        fsp.lstat(agentsDir, { bigint: true }),
        fsp.lstat(mcpConfigPath, { bigint: true }),
      ]);
      if (
        copyWinStat.isSymbolicLink() || !copyWinStat.isDirectory() ||
        agentsWinStat.isSymbolicLink() || !agentsWinStat.isDirectory() ||
        mcpWinStat.isSymbolicLink() || !mcpWinStat.isFile() || mcpWinStat.nlink !== 1n ||
        !mcpHandleStat ||
        mcpWinStat.dev !== mcpHandleStat.dev ||
        mcpWinStat.ino !== mcpHandleStat.ino ||
        mcpWinStat.size !== BigInt(mcpConfigBytes)
      ) {
        throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', 'Managed MCP config identity verification failed during staging');
      }
      const canonicalAgentsDir = await fsp.realpath(agentsDir);
      const canonicalMcpPath = await fsp.realpath(mcpConfigPath);
      if (
        !pathsEqual(canonicalAgentsDir, path.join(canonicalCopy, '.agents')) ||
        !pathsEqual(canonicalMcpPath, path.join(canonicalCopy, '.agents', 'mcp_config.json'))
      ) {
        throw new BridgeError('UNSAFE_PROJECT_PATH', 'Managed MCP config canonical path mismatch during staging');
      }
      const copyId = windowsObjectIdentityFromStat(copyWinStat, 'copyDirectory');
      const agentsId = windowsObjectIdentityFromStat(agentsWinStat, '.agents');
      const mcpId = windowsObjectIdentityFromStat(mcpWinStat, '.agents/mcp_config.json');
      const witnessPayload: McpConfigStagingWitness = mcpConfigStagingWitnessSchema.parse({
        version: 1,
        executionId: setup.executionId.toLowerCase(),
        copyDirectory: canonicalCopy,
        agentsDirectory: canonicalAgentsDir,
        mcpConfigPath: canonicalMcpPath,
        copyVolume: copyId.volume,
        copyFileIndexHigh: copyId.fileIndexHigh,
        copyFileIndexLow: copyId.fileIndexLow,
        agentsVolume: agentsId.volume,
        agentsFileIndexHigh: agentsId.fileIndexHigh,
        agentsFileIndexLow: agentsId.fileIndexLow,
        volume: mcpId.volume,
        fileIndexHigh: mcpId.fileIndexHigh,
        fileIndexLow: mcpId.fileIndexLow,
        bytes: mcpConfigBytes,
        sha256: mcpConfigSha256,
      });
      await fsp.mkdir(authorizedWitnessesDir, { recursive: true, mode: 0o700 });
      await assertNoLinkAncestry(authorizedWitnessPath, 'mcpWitnessPath');
      await fsp.writeFile(authorizedWitnessPath, JSON.stringify(witnessPayload) + '\n', { flag: 'wx', mode: 0o600 });
      createdFiles.push(authorizedWitnessPath);
      const canonicalWitnessActual = await fsp.realpath(authorizedWitnessPath);
      if (!pathsEqual(canonicalWitnessActual, canonicalWitnessPath)) {
        throw new BridgeError('UNSAFE_PROJECT_PATH', 'MCP config witness canonical identity mismatch');
      }
    }

    const hooksSha256 = crypto.createHash('sha256').update(hooksJsonContent, 'utf8').digest('hex');
    const manifestSha256 = crypto.createHash('sha256').update(manifestContent, 'utf8').digest('hex');

    const files = [
      { path: '.agents/hooks.json', sha256: hooksSha256, bytes: hooksBytes },
      { path: '.agents/bridge-execution-hook.mjs', sha256: hookScriptSha256, bytes: hookScriptBytes },
      { path: '.agents/bridge-execution-policy.json', sha256: manifestSha256, bytes: manifestBytes },
      { path: '.agents/mcp_config.json', sha256: mcpConfigSha256, bytes: mcpConfigBytes },
    ];

    const perms: string[] = [];
    for (const server of setup.policy.mcpServers) {
      for (const tool of server.tools) {
        perms.push(`mcp(${server.serverName}/${tool})`);
      }
    }
    const requiredNativePermissions = [...new Set(perms)].sort();

    const staged: StagedExecutionPolicy = {
      policy: setup.policy,
      executionId: setup.executionId,
      receiptPath,
      receiptIdentity,
      files,
      requiredNativePermissions,
    };

    return stagedExecutionPolicySchema.parse(staged);
  } catch (error) {
    let cleanupFailed = false;
    for (const created of createdFiles) {
      try {
        await assertNoLinkAncestry(created, 'created helper');
        const isReceipt = pathsEqual(created, authorizedReceiptPath);
        const isWitness = pathsEqual(created, authorizedWitnessPath);
        if (!isReceipt && !isWitness && !EXECUTION_POLICY_PATHS.some(file => pathsEqual(created, path.join(absoluteCopy, file)))) {
          throw new Error('Unsafe helper cleanup');
        }
        const expectedParent = isReceipt
          ? canonicalReceiptsDir
          : isWitness
            ? canonicalWitnessesDir
            : path.join(canonicalCopy, '.agents');
        if (!pathsEqual(await fsp.realpath(path.dirname(created)), expectedParent)) throw new Error('Helper cleanup parent changed');
        const current = await fsp.lstat(created, { bigint: true }).catch(error => {
          if (error.code === 'ENOENT') return undefined;
          throw error;
        });
        if (current && (!current.isFile() || current.isSymbolicLink() || current.nlink !== 1n ||
            (isReceipt && (current.dev.toString() !== receiptIdentity.dev || current.ino.toString() !== receiptIdentity.ino)))) {
          throw new Error('Helper cleanup identity changed');
        }
        await fsp.rm(created, { force: true });
      } catch { cleanupFailed = true; }
    }
    if (cleanupFailed) throw new BridgeError('EXECUTION_POLICY_CLEANUP_FAILED', 'Staging failed and helper cleanup could not be verified');
    throw error;
  }
}

export async function verifyExecutionPolicy(
  copyDirectory: string,
  staged: StagedExecutionPolicy,
  stateDirectory: string
): Promise<void> {
  const parsedStaged = stagedExecutionPolicySchema.safeParse(staged);
  if (!parsedStaged.success) {
    throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', `Invalid staged execution policy metadata: ${parsedStaged.error.message}`);
  }

  await assertNoLinkAncestry(copyDirectory, 'copyDirectory');
  await assertNoLinkAncestry(stateDirectory, 'stateDirectory');
  // Validate copy directory
  const copyInfo = await fsp.lstat(copyDirectory).catch(() => undefined);
  if (!copyInfo || !copyInfo.isDirectory() || copyInfo.isSymbolicLink()) {
    throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', 'copyDirectory must be a non-link directory');
  }

  // Validate state directory and receipt path boundary
  const resolvedState = path.resolve(stateDirectory);
  const stateInfo = await fsp.lstat(resolvedState).catch(() => undefined);
  if (!stateInfo || !stateInfo.isDirectory() || stateInfo.isSymbolicLink()) {
    throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', 'stateDirectory must be a non-link directory');
  }
  const canonicalState = await fsp.realpath(resolvedState);
  const expectedReceiptPath = path.join(canonicalState, 'execution-receipts', `${staged.executionId}.jsonl`);
  if (!pathsEqual(staged.receiptPath, expectedReceiptPath)) {
    throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', 'Receipt path boundary mismatch');
  }

  // Receipt must exist and be regular non-link file verified through authorized state address
  const authorizedReceiptPath = path.join(resolvedState, 'execution-receipts', `${staged.executionId}.jsonl`);
  await assertNoLinkAncestry(authorizedReceiptPath, 'receiptPath');
  const canonicalActual = await fsp.realpath(authorizedReceiptPath).catch(() => undefined);
  if (!canonicalActual || !pathsEqual(canonicalActual, expectedReceiptPath)) {
    throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', 'Receipt canonical path mismatch');
  }

  const identity = await fsp.lstat(authorizedReceiptPath, { bigint: true });
  if (identity.isSymbolicLink() || !identity.isFile() || identity.nlink !== 1n ||
      identity.dev.toString() !== staged.receiptIdentity.dev || identity.ino.toString() !== staged.receiptIdentity.ino) {
    throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', 'Private receipt file identity changed');
  }
  const receiptStat = await fsp.lstat(authorizedReceiptPath).catch(() => undefined);
  if (!receiptStat || receiptStat.isSymbolicLink() || !receiptStat.isFile()) {
    throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', 'Receipt file is missing or not a regular file');
  }

  // Check actual 4 regular files in copyDirectory
  for (const file of staged.files) {
    const fullPath = path.join(copyDirectory, file.path);
    await assertNoLinkAncestry(fullPath, 'managed helper');
    const stat = await fsp.lstat(fullPath).catch(() => undefined);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
      throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', `Managed helper is missing or not a regular file: ${file.path}`);
    }
    if (stat.size !== file.bytes) {
      throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', `File size mismatch for ${file.path}: expected ${file.bytes}, got ${stat.size}`);
    }
    const content = await fsp.readFile(fullPath);
    const sha256 = crypto.createHash('sha256').update(content).digest('hex');
    if (sha256 !== file.sha256) {
      throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', `File hash mismatch for ${file.path}`);
    }
  }

  // Cross-check manifest content
  const manifestPath = path.join(copyDirectory, '.agents', 'bridge-execution-policy.json');
  let manifest: any;
  try {
    const raw = await fsp.readFile(manifestPath, 'utf8');
    manifest = JSON.parse(raw);
  } catch {
    throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', 'Failed to read or parse bridge-execution-policy.json');
  }

  if (
    manifest.version !== 1 ||
    manifest.executionId !== staged.executionId ||
    manifest.policy?.sha256 !== staged.policy.sha256 ||
    !pathsEqual(manifest.receiptPath, staged.receiptPath)
  ) {
    throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', 'Manifest content mismatch with staged policy');
  }
}

export async function readExecutionPolicyReceipt(
  staged: StagedExecutionPolicy,
  stateDirectory: string,
  offset = 0,
  conversationId?: string,
  options?: { includeUnboundNonReadDenials?: boolean },
): Promise<{
  offset: number;
  nextOffset: number;
  sha256: string;
  guardedFinish: boolean;
  decisionCount: number;
  deniedCount: number;
  deniedReadCount: number;
}> {
  const parsedStaged = stagedExecutionPolicySchema.safeParse(staged);
  if (!parsedStaged.success) {
    throw new BridgeError('INVALID_RECEIPT', `Invalid staged execution policy metadata: ${parsedStaged.error.message}`);
  }

  // Validate stateDirectory
  await assertNoLinkAncestry(stateDirectory, 'stateDirectory');
  const resolvedState = path.resolve(stateDirectory);
  const stateInfo = await fsp.lstat(resolvedState).catch(() => undefined);
  if (!stateInfo || !stateInfo.isDirectory() || stateInfo.isSymbolicLink()) {
    throw new BridgeError('INVALID_RECEIPT', 'stateDirectory must be an existing non-link directory');
  }
  const canonicalState = await fsp.realpath(resolvedState);
  const expectedReceiptPath = path.join(canonicalState, 'execution-receipts', `${staged.executionId}.jsonl`);
  if (!pathsEqual(staged.receiptPath, expectedReceiptPath)) {
    throw new BridgeError('INVALID_RECEIPT', 'Receipt path does not match stateDirectory and executionId');
  }

  const authorizedReceiptPath = path.join(resolvedState, 'execution-receipts', `${staged.executionId}.jsonl`);
  await assertNoLinkAncestry(authorizedReceiptPath, 'receiptPath');
  const canonicalActual = await fsp.realpath(authorizedReceiptPath).catch(() => undefined);
  if (!canonicalActual || !pathsEqual(canonicalActual, expectedReceiptPath)) {
    throw new BridgeError('INVALID_RECEIPT', 'Receipt path does not match canonical stateDirectory and executionId');
  }

  const identity = await fsp.lstat(authorizedReceiptPath, { bigint: true });
  if (identity.isSymbolicLink() || !identity.isFile() || identity.nlink !== 1n ||
      identity.dev.toString() !== staged.receiptIdentity.dev || identity.ino.toString() !== staged.receiptIdentity.ino) {
    throw new BridgeError('INVALID_RECEIPT', 'Private receipt file identity changed');
  }
  // Validate receipt file
  const receiptStat = await fsp.lstat(authorizedReceiptPath).catch(() => undefined);
  if (!receiptStat || receiptStat.isSymbolicLink() || !receiptStat.isFile()) {
    throw new BridgeError('INVALID_RECEIPT', 'Receipt file is missing or not a regular file');
  }
  if (receiptStat.size > 1024 * 1024) {
    throw new BridgeError('RECEIPT_LIMIT_EXCEEDED', 'Receipt file exceeds 1MiB');
  }

  // Validate offset
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > receiptStat.size) {
    throw new BridgeError('INVALID_RECEIPT_OFFSET', `Invalid receipt offset: ${offset}`);
  }

  if (receiptStat.size === 0) {
    const emptyBuf = Buffer.alloc(0);
    const sha256 = crypto.createHash('sha256').update(emptyBuf).digest('hex');
    return {
      offset: 0,
      nextOffset: 0,
      sha256,
      guardedFinish: false,
      decisionCount: 0,
      deniedCount: 0,
      deniedReadCount: 0,
    };
  }

  const handle = await fsp.open(authorizedReceiptPath, 'r');
  let fullBuffer: Buffer;
  try {
    const stat = await handle.stat({ bigint: true });
    if (stat.dev !== identity.dev || stat.ino !== identity.ino || stat.size > 1048576n) throw new BridgeError('INVALID_RECEIPT', 'Private receipt changed before reading');
    const buffer = Buffer.alloc(Number(stat.size) + 1);
    let length = 0;
    while (length < buffer.length) { const part = await handle.read(buffer, length, buffer.length - length, length); if (!part.bytesRead) break; length += part.bytesRead; }
    fullBuffer = buffer.subarray(0, length);
  } finally { await handle.close(); }
  if (fullBuffer.length !== receiptStat.size) {
    throw new BridgeError('INVALID_RECEIPT', 'Receipt file size changed during read');
  }

  if (offset > 0 && fullBuffer[offset - 1] !== 0x0A) {
    throw new BridgeError('INVALID_RECEIPT_OFFSET', `Offset ${offset} is not at a line boundary`);
  }

  const windowBuffer = fullBuffer.subarray(offset);
  const sha256 = crypto.createHash('sha256').update(windowBuffer).digest('hex');

  if (windowBuffer.length === 0) {
    return {
      offset,
      nextOffset: receiptStat.size,
      sha256,
      guardedFinish: false,
      decisionCount: 0,
      deniedCount: 0,
      deniedReadCount: 0,
    };
  }

  const windowText = windowBuffer.toString('utf8');
  if (!windowText.endsWith('\n')) {
    throw new BridgeError('INVALID_RECEIPT', 'Receipt window does not terminate with newline');
  }

  const lines = windowText.split('\n').slice(0, -1);
  let decisionCount = 0;
  let deniedCount = 0;
  let deniedReadCount = 0;
  let guardedFinish = false;

  for (const line of lines) {
    const parsed = validateExecutionPolicyReceiptLine(line, staged);
    const denied = parsed.decision === 'deny';
    const deniedRead = denied && (parsed.toolName === 'read_file' || parsed.toolName === 'view_file');
    // A non-read denial from this read-only execution is relevant even without a matching conversation.
    if (conversationId !== undefined && parsed.conversationId !== conversationId &&
        !(options?.includeUnboundNonReadDenials && staged.policy.mode === 'read-only' && denied && !deniedRead)) {
      continue;
    }

    decisionCount++;
    if (denied) {
      deniedCount++;
      if (deniedRead) deniedReadCount++;
    } else if (parsed.toolName === 'finish') {
      guardedFinish = true;
    }
  }

  return {
    offset,
    nextOffset: receiptStat.size,
    sha256,
    guardedFinish,
    decisionCount,
    deniedCount,
    deniedReadCount,
  };
}

const EDIT_MISMATCHES = new Set<EditMismatch>(['none', 'line-endings', 'whitespace', 'unicode', 'unknown']);

export function validateExecutionPolicyReceiptLine(
  line: string,
  staged: StagedExecutionPolicy
): {
  executionId: string;
  policySha256: string;
  conversationId: string | null;
  toolName: string;
  decision: 'allow' | 'deny';
  edit?: ReceiptEdit;
} {
  let parsed: any;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new BridgeError('INVALID_RECEIPT', 'Malformed JSON line in receipt');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BridgeError('INVALID_RECEIPT', 'Invalid receipt line structure');
  }
  const keys = Object.keys(parsed).sort().join(',');
  const hasEdit = keys === 'conversationId,decision,edit,executionId,policySha256,toolName';
  if ((!hasEdit && keys !== 'conversationId,decision,executionId,policySha256,toolName') ||
      (parsed.conversationId !== null && (typeof parsed.conversationId !== 'string' || parsed.conversationId.length > 128)) ||
      typeof parsed.toolName !== 'string' || parsed.toolName.length > 128) {
    throw new BridgeError('INVALID_RECEIPT', 'Invalid receipt line structure');
  }
  if (parsed.executionId !== staged.executionId) {
    throw new BridgeError('INVALID_RECEIPT', `executionId mismatch in receipt line: expected ${staged.executionId}, got ${String(parsed.executionId)}`);
  }
  if (parsed.policySha256 !== staged.policy.sha256) {
    throw new BridgeError('INVALID_RECEIPT', `policySha256 mismatch in receipt line: expected ${staged.policy.sha256}, got ${String(parsed.policySha256)}`);
  }
  if (parsed.decision !== 'allow' && parsed.decision !== 'deny') {
    throw new BridgeError('INVALID_RECEIPT', `Invalid decision value in receipt line: ${String(parsed.decision)}`);
  }
  if (hasEdit) {
    const edit = parsed.edit;
    if (parsed.toolName !== 'edit_file' || parsed.decision !== 'allow' ||
        !edit || typeof edit !== 'object' || Array.isArray(edit) ||
        Object.keys(edit).sort().join(',') !== 'mismatch,pathSha256,targetBytes,targetLines,targetSha256' ||
        typeof edit.pathSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(edit.pathSha256) ||
        typeof edit.targetSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(edit.targetSha256) ||
        !Number.isSafeInteger(edit.targetBytes) || edit.targetBytes < 0 ||
        !Number.isSafeInteger(edit.targetLines) || edit.targetLines < 0 ||
        !EDIT_MISMATCHES.has(edit.mismatch)) {
      throw new BridgeError('INVALID_RECEIPT', 'Invalid receipt edit telemetry');
    }
  }
  return parsed;
}

export function readReceiptEditsSync(
  staged: StagedExecutionPolicy,
  offset: number,
  conversationId: string | undefined
): { nextOffset: number; edits: ReceiptEdit[] } {
  const parsedStaged = stagedExecutionPolicySchema.safeParse(staged);
  if (!parsedStaged.success) {
    throw new BridgeError('INVALID_RECEIPT', `Invalid staged execution policy metadata: ${parsedStaged.error.message}`);
  }
  let fd: number;
  try {
    fd = openSync(staged.receiptPath, 'r');
  } catch {
    throw new BridgeError('INVALID_RECEIPT', 'Receipt file is missing or unreadable');
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n ||
        stat.dev.toString() !== staged.receiptIdentity.dev ||
        stat.ino.toString() !== staged.receiptIdentity.ino ||
        stat.size > 1048576n) {
      throw new BridgeError('INVALID_RECEIPT', 'Private receipt file identity or size check failed');
    }
    const size = Number(stat.size);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > size) {
      throw new BridgeError('INVALID_RECEIPT', `Invalid receipt offset: ${offset}`);
    }
    if (offset > 0) {
      const prev = Buffer.alloc(1);
      if (readSync(fd, prev, 0, 1, offset - 1) !== 1 || prev[0] !== 0x0A) {
        throw new BridgeError('INVALID_RECEIPT', `Offset ${offset} is not at a line boundary`);
      }
    }
    if (offset === size) return { nextOffset: offset, edits: [] };
    const buffer = Buffer.alloc(size - offset);
    let length = 0;
    while (length < buffer.length) {
      const bytesRead = readSync(fd, buffer, length, buffer.length - length, offset + length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const windowBuffer = buffer.subarray(0, length);
    const lastNewline = windowBuffer.lastIndexOf(0x0A);
    if (lastNewline < 0) return { nextOffset: offset, edits: [] };
    const consumed = windowBuffer.subarray(0, lastNewline + 1);
    const lines = consumed.toString('utf8').split('\n').slice(0, -1);
    const edits: ReceiptEdit[] = [];
    for (const line of lines) {
      const parsed = validateExecutionPolicyReceiptLine(line, staged);
      if ((conversationId === undefined || parsed.conversationId === conversationId) && parsed.edit) {
        edits.push({ ...parsed.edit });
      }
    }
    return { nextOffset: offset + lastNewline + 1, edits };
  } catch (error) {
    if (error instanceof BridgeError && error.code === 'INVALID_RECEIPT') throw error;
    throw new BridgeError('INVALID_RECEIPT', error instanceof Error ? error.message : String(error));
  } finally {
    closeSync(fd);
  }
}


export async function discardExecutionPolicy(staged: StagedExecutionPolicy, stateDirectory: string): Promise<void> {
  stagedExecutionPolicySchema.parse(staged);
  await assertNoLinkAncestry(stateDirectory, 'stateDirectory');
  const resolvedState = path.resolve(stateDirectory);
  const state = await fsp.realpath(resolvedState);
  const expected = path.join(state, 'execution-receipts', staged.executionId + '.jsonl');
  if (!pathsEqual(expected, staged.receiptPath)) throw new BridgeError('INVALID_RECEIPT', 'Private receipt cleanup boundary mismatch');
  const authorizedReceiptPath = path.join(resolvedState, 'execution-receipts', staged.executionId + '.jsonl');
  await assertNoLinkAncestry(authorizedReceiptPath, 'receiptPath');
  let canonicalActual: string | undefined;
  try { canonicalActual = await fsp.realpath(authorizedReceiptPath); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (canonicalActual && !pathsEqual(canonicalActual, expected)) {
    throw new BridgeError('INVALID_RECEIPT', 'Private receipt cleanup canonical mismatch');
  }
  let identity;
  try { identity = await fsp.lstat(authorizedReceiptPath, { bigint: true }); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  if (!identity.isFile() || identity.isSymbolicLink() || identity.nlink !== 1n || identity.dev.toString() !== staged.receiptIdentity.dev || identity.ino.toString() !== staged.receiptIdentity.ino) throw new BridgeError('INVALID_RECEIPT', 'Refusing to delete a replaced private receipt');
  if (!canonicalActual) throw new BridgeError('INVALID_RECEIPT', 'Cannot verify the canonical identity of an existing receipt');
  await fsp.unlink(authorizedReceiptPath);
  await removeMcpConfigWitness(stateDirectory, staged.executionId);
}

/**
 * Removes only the 4 managed execution-policy helper files from .agents/ so a resumed turn
 * can stage a fresh per-turn receipt while preserving the previous turn's receipt immutably.
 */
export async function removeStagedExecutionPolicyHelpers(copyDirectory: string): Promise<void> {
  await assertNoLinkAncestry(copyDirectory, 'copyDirectory');
  const canonicalCopy = await fsp.realpath(copyDirectory);
  const expectedAgentsDir = path.join(canonicalCopy, '.agents');
  for (const managedPath of EXECUTION_POLICY_PATHS) {
    const fullPath = path.join(copyDirectory, managedPath);
    const stat = await fsp.lstat(fullPath).catch(err => {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    });
    if (!stat) continue;
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', `Refusing to replace non-regular managed helper: ${managedPath}`);
    }
    const parentReal = await fsp.realpath(path.dirname(fullPath));
    if (!pathsEqual(parentReal, expectedAgentsDir)) {
      throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', `Managed helper parent escaped copy: ${managedPath}`);
    }
    await fsp.unlink(fullPath);
  }
}
