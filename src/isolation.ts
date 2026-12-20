import { checkDiskSpace } from './disk-space.js';
import { createHash, randomUUID } from 'node:crypto';
import { git, type HostGitOptions } from './host-git.js';
import { isUtf8 } from 'node:buffer';
import { constants, createReadStream, lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync, type BigIntStats } from 'node:fs';
import { link, lstat, mkdir, mkdtemp, open, opendir, readdir, readFile, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { makeOwnedTempDirectory, removeTempDirectoryOwner } from './temporary-directories.js';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { providedSkillBytes, stageProvidedSkills, verifyProvidedSkills, type ProvidedSkill, type StagedSkill } from './skills.js';
import { BridgeError } from './types.js';
import { checkIntegratedText, decodeUtf16, renderLines, replaceInsideRoot, type LfConversion } from './line-endings.js';
import { stageExecutionPolicy, handoffExecutionPolicyWithProvenMcpConfig, verifyExecutionPolicy, discardExecutionPolicy, isDisplayableProjectPath, EXECUTION_POLICY_PATHS, MAX_DIAGNOSTIC_SCOPE_PATHS, type ProjectSelectorScope, type StagedExecutionPolicy } from './execution-policy.js';
import type { ResolvedAgentPolicy, McpCatalogEntry } from './agent-policy.js';
import { DEFAULT_PROJECT_LIMITS, assertSecretExclusionsUsable, type ProjectLimits } from './config.js';
import {
  detectSecretContent,
  isKnownCredentialFile,
  matchProjectRelativeGlob,
  preflightProjectFiles,
  type BlockedPath,
  type PreflightRecord,
  type SecretPreflightResult,
  type SecretScanState,
} from './secret-preflight.js';
import { normalizeSecretExceptionsPolicy } from './hardening-policy.js';
import { containsCredential } from './subprocess.js';
import { PROCESS_CONTAINMENT_LEVELS, type ProcessContainment } from './execution-contract.js';
import { hasOwnedPrefix } from './state-migration.js';
import {
  assertNoLinkAncestryAsync,
  assertLegacyWorkspaceMoved,
  canonicalWorkspacePaths,
  emptyDirectoryContents,
  ensureFixedWorkspaceLpacPermissions,
  invalidateWorkspaceOccupant,
  isOwnedWorkspacePath,
  readWorkspaceMetadata,
  verifyPreparedScopeAgainstOriginal,
  writeWorkspaceMetadata,
} from './workspace-paths.js';
import {
  AGENT_GUARD_PATHS,
  assertNoProtectedPatchPaths,
  buildAgentGuardFiles,
  isAgentConfigPath,
  isProtectedPatchPath,
} from './agent-config.js';

export type { BlockedPath } from './secret-preflight.js';
export { assertNoProtectedPatchPaths, isAgentConfigPath, isProtectedPatchPath };

export interface ExecutionPolicyRequest { policy: ResolvedAgentPolicy; catalog: McpCatalogEntry[]; stateDirectory: string; executionId: string; readOnlyRoots?: readonly string[] }

// Copied by in-memory project handoffs, deliberately not part of the persisted project or checkpoint format.
const initialSelectorScope = Symbol('initialSelectorScope');

export interface ProjectCopy {
  [initialSelectorScope]?: ProjectSelectorScope;
  executionPolicy?: StagedExecutionPolicy;
  executionStateDirectory?: string;
  workspaceStateDirectory?: string;
  lineageId?: string;
  archivedAt?: string;
  archiveSha256?: string;
  providedSkills?: readonly StagedSkill[];
  sourceDirectory: string;
  copyDirectory: string;
  gitDirectory: string;
  baseline: Map<string, string>;
  includedFiles: string[];
  blockedFiles?: BlockedPath[];
  modelProofFailure?: string;
  openCodeWriteIdentity?: OpenCodeWriteIdentity;
}

export interface OpenCodeWriteIdentity {
  copy: string;
  baseline: string;
  commit: string;
}

export interface FixedWorkspaceOptions {
  stateDirectory: string;
  lineageId: string;
  taskId: string;
  checkBeforeInvalidate?: () => void;
  prepareBeforePublish?: (project: ProjectCopy) => Promise<void>;
  checkBeforePublish?: () => void;
  onPrepared?: (metrics: { preparationMs: number; scopeSha256: string }) => void;
}

export interface ChangePreview {
  files: Array<{ status: string; path: string }>;
  fileSummaries: Array<{ status: string; path: string; insertions: number | null; deletions: number | null; binary: boolean }>;
  summary: { filesChanged: number; added: number; modified: number; deleted: number; insertions: number; deletions: number; binaryFiles: number };
  patch: string;
  sha256: string;
  sourceDirectory: string;
  copyDirectory: string;
  encodingWarnings?: string[];
}

export const FENCE_MARKER_NAME = 'CLEANUP_UNVERIFIED';

export function getFenceMarkerPath(project: { gitDirectory: string }): string {
  return path.join(project.gitDirectory, FENCE_MARKER_NAME);
}

export async function checkFenceMarker(project: { gitDirectory: string }): Promise<void> {
  const markerPath = getFenceMarkerPath(project);
  let exists = false;
  try {
    await lstat(markerPath);
    exists = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      exists = false;
    } else {
      throw new BridgeError('GIT_CLEANUP_UNVERIFIED', 'Failed to inspect cleanup fence marker: ' + ((err as Error).message || String(err)));
    }
  }
  if (exists) {
    throw new BridgeError('GIT_CLEANUP_UNVERIFIED', 'Project copy is fenced due to unverified Git cleanup');
  }
}

export async function writeFenceMarker(project: { gitDirectory: string }): Promise<void> {
  const markerPath = getFenceMarkerPath(project);
  try {
    await writeFile(markerPath, JSON.stringify({ code: 'GIT_CLEANUP_UNVERIFIED', version: 1 }) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  } catch (err) {
    throw new BridgeError('GIT_CLEANUP_UNVERIFIED', 'Failed to persist cleanup fence marker: ' + ((err as Error).message || String(err)));
  }
}

// Lists the files rewritten from CRLF to LF for a CLI run and the task that launched it. It lives with the copy, outside
// the CLI's reach, and is written before the first conversion, so a crash at any point still leaves the exact list to restore.
const LINE_ENDINGS_MARKER_NAME = 'LINE_ENDINGS_CONVERTED';

export interface LineEndingConversions { taskId: string; files: LfConversion[]; existingBefore: string[] }

export async function writeLineEndingConversions(project: ProjectCopy, conversions: LineEndingConversions): Promise<void> {
  const files = conversions.files.map(file => ({ path: validRelative(file.path), sha256: file.sha256 }));
  await writeFile(path.join(project.gitDirectory, LINE_ENDINGS_MARKER_NAME),
    JSON.stringify({ version: 1, taskId: conversions.taskId, files, existingBefore: conversions.existingBefore }) + '\n',
    { encoding: 'utf8', flag: 'wx', mode: 0o600, flush: true });
}

export async function readLineEndingConversionsMarker(project: { gitDirectory: string }): Promise<LineEndingConversions | undefined> {
  const marker = path.join(project.gitDirectory, LINE_ENDINGS_MARKER_NAME);
  let text: string;
  try {
    const info = await lstat(marker);
    if (!info.isFile() || info.isSymbolicLink()) throw new BridgeError('LINE_ENDINGS_UNRESTORED', 'The line ending conversion record is not a regular file');
    text = await readFile(marker, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  let record: { taskId?: unknown; files?: unknown; existingBefore?: unknown } | undefined;
  try { record = JSON.parse(text) as typeof record; } catch { record = undefined; }
  const files = record?.files as Array<{ path?: unknown; sha256?: unknown }> | undefined;
  const existingBefore = record?.existingBefore;
  if (typeof record?.taskId !== 'string' || !Array.isArray(files) || !Array.isArray(existingBefore) || existingBefore.some(item => typeof item !== 'string') ||
      files.some(file => typeof file?.path !== 'string' || typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256))) {
    throw new BridgeError('LINE_ENDINGS_UNRESTORED', 'The line ending conversion record is unreadable; discard this copy');
  }
  return { taskId: record.taskId, files: files.map(file => ({ path: validRelative(file.path as string), sha256: file.sha256 as string })),
    existingBefore: existingBefore as string[] };
}

export async function readLineEndingConversions(project: Pick<ProjectCopy, 'copyDirectory' | 'gitDirectory'>): Promise<LineEndingConversions | undefined> {
  await assertManagedCopyPresent(project);
  return readLineEndingConversionsMarker(project);
}

export async function assertLineEndingsRestored(project: Pick<ProjectCopy, 'copyDirectory' | 'gitDirectory'>): Promise<void> {
  if (await readLineEndingConversions(project)) {
    throw new BridgeError('LINE_ENDINGS_UNRESTORED', 'Files converted to LF for the CLI have not regained their original line endings; this happens once its processes are confirmed to have ended');
  }
}

export async function clearLineEndingConversions(project: { gitDirectory: string }): Promise<void> {
  await rm(path.join(project.gitDirectory, LINE_ENDINGS_MARKER_NAME), { force: true });
}

export const PROCESS_CLEANUP_MARKER_NAME = 'PROCESS_CLEANUP_UNVERIFIED';

const ownedProcessContainerDirectorySchema = z.object({
  directory: z.string().min(1).max(32767),
  dev: z.string().regex(/^-?\d{1,30}$/), ino: z.string().regex(/^-?\d{1,30}$/), birthtimeNs: z.string().regex(/^-?\d{1,30}$/),
}).strict();
const processContainerStorageSchema = z.object({
  scratch: ownedProcessContainerDirectorySchema, log: ownedProcessContainerDirectorySchema,
  exitConfirmed: z.literal(true).optional(),
}).strict();
export type ProcessContainerStorage = z.infer<typeof processContainerStorageSchema>;

function parseProcessContainerStorage(value: unknown): ProcessContainerStorage {
  const storage = processContainerStorageSchema.safeParse(value);
  if (!storage.success) throw new BridgeError('PROCESS_CLEANUP_UNVERIFIED', 'The ProcessContainer cleanup record is unreadable');
  return storage.data;
}

export interface ProcessCleanupMarkerEntry {
  launchId: string;
  taskId: string;
  provider: string;
  pid?: number;
  spawnedAt: string;
  containment?: ProcessContainment;
  start?: string;
  processContainerStorage?: ProcessContainerStorage;
}

export interface ProcessCleanupMarker {
  version: 1;
  entries: ProcessCleanupMarkerEntry[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function writeProcessCleanupMarkerSync(project: { gitDirectory: string }, marker: ProcessCleanupMarker): void {
  const target = path.join(project.gitDirectory, PROCESS_CLEANUP_MARKER_NAME);
  const temporary = path.join(project.gitDirectory, `${PROCESS_CLEANUP_MARKER_NAME}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, JSON.stringify(marker) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600, flush: true });
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function readProcessCleanupMarkerSync(project: { gitDirectory: string }): ProcessCleanupMarker | undefined {
  const markerPath = path.join(project.gitDirectory, PROCESS_CLEANUP_MARKER_NAME);
  let info;
  try {
    info = lstatSync(markerPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') {
      throw new BridgeError('UNSAFE_PROJECT_PATH', 'A managed project cleanup path is not a directory');
    }
    throw new BridgeError('PROCESS_CLEANUP_UNVERIFIED', 'The unverified process cleanup record is unreadable; discard this copy');
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new BridgeError('PROCESS_CLEANUP_UNVERIFIED', 'The unverified process cleanup record is not a regular file; discard this copy');
  }
  let raw: string;
  try {
    raw = readFileSync(markerPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new BridgeError('PROCESS_CLEANUP_UNVERIFIED', 'The unverified process cleanup record is unreadable; discard this copy');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BridgeError('PROCESS_CLEANUP_UNVERIFIED', 'The unverified process cleanup record is unreadable; discard this copy');
  }
  if (!isPlainObject(parsed) || parsed.version !== 1 || !Array.isArray(parsed.entries)) {
    throw new BridgeError('PROCESS_CLEANUP_UNVERIFIED', 'The unverified process cleanup record is unreadable; discard this copy');
  }
  const entries: ProcessCleanupMarkerEntry[] = [];
  for (const item of parsed.entries) {
    if (
      !isPlainObject(item) ||
      typeof item.launchId !== 'string' || !item.launchId ||
      typeof item.taskId !== 'string' || !item.taskId ||
      typeof item.provider !== 'string' || !item.provider ||
      typeof item.spawnedAt !== 'string' || !Number.isFinite(Date.parse(item.spawnedAt)) ||
      (item.pid !== undefined && (typeof item.pid !== 'number' || !Number.isInteger(item.pid) || item.pid <= 0)) ||
      (item.containment !== undefined && (typeof item.containment !== 'string' || !(PROCESS_CONTAINMENT_LEVELS as readonly string[]).includes(item.containment))) ||
      (item.start !== undefined && (typeof item.start !== 'string' || item.start.length < 1 || item.start.length > 64))
    ) {
      throw new BridgeError('PROCESS_CLEANUP_UNVERIFIED', 'The unverified process cleanup record is unreadable; discard this copy');
    }
    let processContainerStorage: ProcessContainerStorage | undefined;
    if (item.provider === 'windows-processcontainer') {
      processContainerStorage = parseProcessContainerStorage(item.processContainerStorage);
    }
    entries.push({
      launchId: item.launchId,
      taskId: item.taskId,
      provider: item.provider,
      ...(typeof item.pid === 'number' ? { pid: item.pid } : {}),
      spawnedAt: item.spawnedAt,
      ...(item.containment !== undefined ? { containment: item.containment as ProcessContainment } : {}),
      ...(item.start !== undefined ? { start: item.start } : {}),
      ...(processContainerStorage ? { processContainerStorage } : {}),
    });
  }
  return { version: 1, entries };
}

export function upsertProcessCleanupMarkerEntrySync(project: { gitDirectory: string }, entry: ProcessCleanupMarkerEntry): void {
  const existing = readProcessCleanupMarkerSync(project);
  const normalized: ProcessCleanupMarkerEntry = {
    launchId: entry.launchId,
    taskId: entry.taskId,
    provider: entry.provider,
    ...(typeof entry.pid === 'number' && Number.isInteger(entry.pid) && entry.pid > 0 ? { pid: entry.pid } : {}),
    spawnedAt: entry.spawnedAt,
    ...(entry.containment !== undefined ? { containment: entry.containment } : {}),
    ...(typeof entry.start === 'string' && entry.start.length >= 1 && entry.start.length <= 64 ? { start: entry.start } : {}),
    ...(entry.provider === 'windows-processcontainer' ? { processContainerStorage: parseProcessContainerStorage(entry.processContainerStorage) } : {}),
  };
  const entries = existing ? [...existing.entries] : [];
  const index = entries.findIndex(item => item.launchId === normalized.launchId);
  if (index >= 0) entries[index] = normalized;
  else entries.push(normalized);
  writeProcessCleanupMarkerSync(project, { version: 1, entries });
}

export function removeProcessCleanupMarkerEntriesSync(project: { gitDirectory: string }, launchIds: readonly string[]): void {
  const existing = readProcessCleanupMarkerSync(project);
  if (!existing) return;
  const ids = new Set(launchIds);
  const remaining = existing.entries.filter(entry => !ids.has(entry.launchId));
  if (remaining.length === 0) {
    rmSync(path.join(project.gitDirectory, PROCESS_CLEANUP_MARKER_NAME), { force: true });
    return;
  }
  if (remaining.length === existing.entries.length) return;
  writeProcessCleanupMarkerSync(project, { version: 1, entries: remaining });
}

export function removeProcessCleanupMarkerEntrySync(project: { gitDirectory: string }, launchId: string): void {
  removeProcessCleanupMarkerEntriesSync(project, [launchId]);
}

const COPY_MISSING_MESSAGE =
  'The isolated copy of this task no longer exists; a restart or a temporary-directory cleanup may have removed it. The bridge does not recreate it and never runs in the original project. Discard the task and start a new one.';
const BASELINE_MISSING_MESSAGE =
  "The private baseline of this task's isolated copy no longer exists; a restart or a temporary-directory cleanup may have removed it. The bridge does not recreate it and never runs in the original project. Discard the task and start a new one.";

export class ManagedCopyMissingError extends BridgeError {
  constructor(message: string, public readonly missingEntry: 'copy' | 'baseline' | 'baseline-head') {
    super('COPY_MISSING', message);
  }
}

async function lstatManagedEntry(target: string, kind: 'dir' | 'file', missingMessage: string, missingEntry: ManagedCopyMissingError['missingEntry']): Promise<void> {
  let info;
  try {
    info = await lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new ManagedCopyMissingError(missingMessage, missingEntry);
    }
    throw error;
  }
  const validType = kind === 'dir' ? info.isDirectory() : info.isFile();
  if (info.isSymbolicLink() || !validType) {
    throw new BridgeError('UNSAFE_PROJECT_PATH', 'Refusing a replaced copy directory');
  }
}

export async function assertManagedCopyPresent(project: Pick<ProjectCopy, 'copyDirectory' | 'gitDirectory'>): Promise<void> {
  await lstatManagedEntry(project.copyDirectory, 'dir', COPY_MISSING_MESSAGE, 'copy');
  await lstatManagedEntry(project.gitDirectory, 'dir', BASELINE_MISSING_MESSAGE, 'baseline');
  await lstatManagedEntry(path.join(project.gitDirectory, 'HEAD'), 'file', BASELINE_MISSING_MESSAGE, 'baseline-head');
}

export async function verifyManagedCopy(project: ProjectCopy): Promise<void> {
  await assertManagedCopyPresent(project);
  await checkFenceMarker(project);
  await verifyProvidedSkills(project.copyDirectory, project.providedSkills ?? []);
  if (project.executionPolicy) {
    if (!project.executionStateDirectory) throw new BridgeError('INVALID_AGENT_POLICY', 'Execution policy state binding is missing');
    await verifyExecutionPolicy(project.copyDirectory, project.executionPolicy, project.executionStateDirectory);
  }
}

function managedAuxiliarySet(project: ProjectCopy): Set<string> {
  const paths = new Set<string>(
    (project.providedSkills ?? []).flatMap(skill => skill.files.map(file => validRelative(file.path)))
  );
  if (project.executionPolicy) {
    for (const file of EXECUTION_POLICY_PATHS) paths.add(file);
  } else {
    for (const file of AGENT_GUARD_PATHS) paths.add(file);
  }
  return paths;
}

function managedExclusions(project: ProjectCopy): string[] {
  return [...managedAuxiliarySet(project)].map(file => ':(exclude,literal)' + file);
}

async function projectExecutionPolicyInputs(project: ProjectCopy, limits: ProjectLimits) {
  const { eligible, records } = await inspectCopyFiles(project, limits, false);
  const selectors = project[initialSelectorScope];
  const admitted = new Set(project.includedFiles.filter(file => project.baseline.has(file)));
  const hints: Array<{ path: string; dev: string; ino: string; ctimeNs: string }> = [];
  let bytes = 0;
  for (const file of eligible) {
    const stat = await lstat(await checkedPath(project.copyDirectory, file, true), { bigint: true });
    bytes += Number(stat.size);
    const record = records.get(file)!;
    // Only original, still-matching project entries may supply examples, never snapshot-only additions.
    if (hints.length < 3 && admitted.has(file) && record.sha256 === project.baseline.get(file) &&
        (process.platform === 'linux' || !file.includes('/')) &&
        isDisplayableProjectPath(file) && !isProtectedPatchPath(file) && !isKnownCredentialFile(file) &&
        stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n && stat.ino !== 0n &&
        Number(stat.ino) === record.ino && Number(stat.dev) === record.dev && Number(stat.size) === record.size &&
        Number(stat.mtimeNs / 1_000_000n) === Math.trunc(record.mtimeMs) && !containsCredential(file)) {
      hints.push({ path: file, dev: stat.dev.toString(), ino: stat.ino.toString(), ctimeNs: stat.ctimeNs.toString() });
    }
  }
  return {
    skillFiles: (project.providedSkills ?? []).flatMap(skill => skill.files.map(file => file.path)),
    projectPaths: selectors !== undefined || admitted.size ? {
      selectors,
      admitted: selectors === undefined && admitted.size <= MAX_DIAGNOSTIC_SCOPE_PATHS ? [...admitted] : undefined,
      hints,
    } : undefined,
    remaining: { ...limits, maxCopyFiles: limits.maxCopyFiles - eligible.length, maxCopyBytes: limits.maxCopyBytes - bytes },
  };
}

export async function stageProjectExecutionPolicy(project: ProjectCopy, request: ExecutionPolicyRequest, limits: ProjectLimits): Promise<void> {
  if (project.executionPolicy) throw new BridgeError('INVALID_AGENT_POLICY', 'The copy already has an execution policy');
  const { remaining, ...inputs } = await projectExecutionPolicyInputs(project, limits);
  project.executionPolicy = await stageExecutionPolicy(project.copyDirectory, { ...request, ...inputs }, remaining);
  project.executionStateDirectory = request.stateDirectory;
}

export async function handoffProjectExecutionPolicyWithProvenMcpConfig(project: ProjectCopy, request: ExecutionPolicyRequest, limits: ProjectLimits): Promise<void> {
  if (!project.executionPolicy || !project.executionStateDirectory) {
    throw new BridgeError('EXECUTION_POLICY_VERIFICATION_FAILED', 'Existing execution policy binding is required for proven MCP config handoff');
  }
  const { remaining, ...inputs } = await projectExecutionPolicyInputs(project, limits);
  project.executionPolicy = await handoffExecutionPolicyWithProvenMcpConfig(
    project.copyDirectory,
    { ...request, ...inputs },
    remaining,
    project.executionPolicy,
    project.executionStateDirectory,
  );
  project.executionStateDirectory = request.stateDirectory;
}

export async function discardProjectCopy(project: ProjectCopy): Promise<void> {
  await checkFenceMarker(project);
  const targets: Array<[string, 'copy' | 'baseline']> = [
    [project.copyDirectory, 'copy'],
    [project.gitDirectory, 'baseline'],
  ];
  let ownedWorkspaceDir: string | undefined;
  if (project.workspaceStateDirectory) {
    const canonicalState = await realpath(project.workspaceStateDirectory);
    for (const [directory, kind] of targets) {
      const absolute = path.resolve(directory);
      if (!isOwnedWorkspacePath(absolute, kind, [canonicalState], project.sourceDirectory)) {
        throw new BridgeError('UNSAFE_PROJECT_PATH', 'Refusing to delete a directory outside bridge temporary storage');
      }
      await assertNoLinkAncestryAsync(absolute, canonicalState);
      const info = await lstat(absolute).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      });
      if (info && (!info.isDirectory() || info.isSymbolicLink())) {
        throw new BridgeError('UNSAFE_PROJECT_PATH', 'Refusing to delete a replaced copy directory');
      }
    }
    ownedWorkspaceDir = path.dirname(path.resolve(project.copyDirectory));
  } else {
    const root = await realpath(os.tmpdir());
    for (const [directory, kind] of targets) {
      const absolute = path.resolve(directory!);
      if (path.relative(root, await realpath(path.dirname(absolute))) !== '' || !hasOwnedPrefix(path.basename(absolute), kind)) {
        throw new BridgeError('UNSAFE_PROJECT_PATH', 'Refusing to delete a directory outside bridge temporary storage');
      }
      const info = await lstat(absolute).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      });
      if (info && (!info.isDirectory() || info.isSymbolicLink())) throw new BridgeError('UNSAFE_PROJECT_PATH', 'Refusing to delete a replaced copy directory');
    }
  }
  for (const [directory] of targets) {
    await rm(path.resolve(directory!), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    if (!ownedWorkspaceDir) removeTempDirectoryOwner(directory);
  }
  if (ownedWorkspaceDir) {
    await rm(path.join(ownedWorkspaceDir, 'workspace.json'), { force: true }).catch(() => {});
    const remaining = await readdir(ownedWorkspaceDir).catch(() => []);
    if (remaining.length === 0) {
      await rm(ownedWorkspaceDir, { recursive: true, force: true }).catch(() => {});
    }
  }
  if (project.executionPolicy) {
    if (!project.executionStateDirectory) throw new BridgeError('INVALID_AGENT_POLICY', 'Private execution storage binding is missing');
    await discardExecutionPolicy(project.executionPolicy, project.executionStateDirectory);
  }
}

export { git } from './host-git.js';

export async function managedGit(
  project: ProjectCopy,
  cwd: string,
  args: string[],
  input?: Buffer,
  allowedCodes = [0],
  options?: HostGitOptions
): Promise<Buffer> {
  await checkFenceMarker(project);
  const excludedRoots = [
    project.sourceDirectory,
    project.copyDirectory,
    ...(options?.excludedRoots ?? []),
  ];
  try {
    return await git(cwd, args, input, allowedCodes, {
      ...options,
      excludedRoots,
    });
  } catch (error) {
    if (error instanceof BridgeError && error.code === 'GIT_CLEANUP_UNVERIFIED') {
      await writeFenceMarker(project);
    }
    throw error;
  }
}

export function copyGit(project: ProjectCopy, args: string[], input?: Buffer, allowedCodes = [0], options?: HostGitOptions): Promise<Buffer> {
  return managedGit(project, project.copyDirectory, args, input, allowedCodes, options);
}

function splitNull(bytes: Buffer): string[] {
  return bytes.toString('utf8').split('\0').filter(Boolean);
}

const WINDOWS_DEVICE_REGEX = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;

export function validRelative(input: string): string {
  if (typeof input !== 'string' || !input || input.includes('\0')) {
    throw new BridgeError('INVALID_INCLUDE_PATH', 'Path must be a non-empty string without NUL');
  }
  let norm = input.replaceAll('\\', '/');
  if (norm.startsWith('/') || /^[A-Za-z]:/.test(norm) || norm.startsWith('//')) {
    throw new BridgeError('INVALID_INCLUDE_PATH', 'Path must be relative: ' + input);
  }
  if (norm.endsWith('/')) {
    norm = norm.slice(0, -1);
  }
  const parts = norm.split('/');
  if (parts.some(p => !p || p === '.' || p === '..')) {
    throw new BridgeError('INVALID_INCLUDE_PATH', 'Path must not contain traversal or empty segments: ' + input);
  }

  // Exact .git is rejected everywhere
  if (parts.some(p => p === '.git')) {
    throw new BridgeError('INVALID_INCLUDE_PATH', 'Path must not contain .git: ' + input);
  }

  // Windows-specific path validations
  if (process.platform === 'win32') {
    if (input.includes(':')) {
      throw new BridgeError('INVALID_INCLUDE_PATH', 'Windows Alternate Data Streams (colons) are forbidden: ' + input);
    }
    for (const part of parts) {
      if (WINDOWS_DEVICE_REGEX.test(part)) {
        throw new BridgeError('INVALID_INCLUDE_PATH', 'Windows reserved device names are forbidden: ' + input);
      }
      if (part.toLowerCase() === '.git' || /^git~\d+$/i.test(part)) {
        throw new BridgeError('INVALID_INCLUDE_PATH', 'Windows .git aliases are forbidden: ' + input);
      }
    }
  }

  return parts.join('/');
}

export async function checkedPath(root: string, relative: string, mustExist: boolean): Promise<string> {
  const parts = validRelative(relative).split('/');
  let current = root;
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]!);
    let info;
    try { info = await lstat(current); }
    catch (error) {
      if (!mustExist && (error as NodeJS.ErrnoException).code === 'ENOENT') break;
      throw error;
    }
    if (info.isSymbolicLink() || (index < parts.length - 1 && !info.isDirectory()) ||
        (index === parts.length - 1 && mustExist && !info.isFile())) {
      throw new BridgeError('UNSAFE_PROJECT_PATH', 'Project copy cannot use links or non-regular files: ' + relative);
    }
  }
  return current;
}

async function sha256File(file: string): Promise<string> {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}

export async function validateProjectRoot(sourceDirectory: string): Promise<void> {
  let top: string;
  try { top = (await git(sourceDirectory, ['rev-parse', '--show-toplevel'])).toString('utf8').trim(); }
  catch { throw new BridgeError('ISOLATION_REQUIRES_GIT', 'Isolated copies require a Git repository'); }
  if (path.relative(await realpath(top), await realpath(sourceDirectory)) !== '') {
    throw new BridgeError('INVALID_WORKING_DIRECTORY', 'workingDirectory must be the Git repository root');
  }
}

export async function enumerateGitCandidates(sourceDirectory: string): Promise<string[]> {
  await validateProjectRoot(sourceDirectory);
  const candidates = [...new Set(splitNull(await git(sourceDirectory, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'])))];
  if (!candidates.length) return [];
  const ignored = new Set(splitNull(await git(sourceDirectory,
    ['check-ignore', '--no-index', '--stdin', '-z'], Buffer.from(candidates.join('\0') + '\0'), [0, 1])));
  return candidates.filter(file => {
    if (ignored.has(file)) return false;
    if (isAgentConfigPath(file)) return false;
    const parts = file.split('/');
    if (parts.some(p => p === '.git')) return false;
    if (process.platform === 'win32' && parts.some(p => p.toLowerCase() === '.git' || /^git~\d+$/i.test(p))) return false;
    return true;
  }).sort();
}

export async function listProjectFiles(sourceDirectory: string, limits: ProjectLimits = DEFAULT_PROJECT_LIMITS, blockedCollector?: BlockedPath[]): Promise<string[]> {
  const unignored = await enumerateGitCandidates(sourceDirectory);
  if (!unignored.length) return [];
  const preflight = await preflightProjectFiles(sourceDirectory, unignored, limits);
  if (blockedCollector) {
    blockedCollector.push(...preflight.blocked);
  }
  return preflight.eligible.sort();
}

export interface WritableHandle {
  write(buffer: Uint8Array, offset?: number, length?: number, position?: number | null): Promise<{ bytesWritten: number }>;
}

export async function writeAll(handle: WritableHandle, buffer: Buffer): Promise<void> {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, null);
    if (bytesWritten <= 0) {
      throw new BridgeError('COPY_WRITE_FAILED', 'Zero progress while writing file');
    }
    offset += bytesWritten;
  }
}

export async function copyVerifiedFile(
  source: string,
  target: string,
  relative: string,
  record: PreflightRecord | undefined,
  budget: { remainingBytes: number },
  errorCode: 'SOURCE_CHANGED' | 'CONTEXT_CHANGED',
  sourceRoot?: string
): Promise<string> {
  if (!record) {
    throw new BridgeError(errorCode, (errorCode === 'SOURCE_CHANGED' ? 'Source changed during copy: ' : 'Context changed during copy: ') + relative);
  }

  const root = sourceRoot ?? path.resolve(source, ...validRelative(relative).split('/').map(() => '..'));
  const srcHandle = await open(source, 'r');
  let dstHandle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const fstat = await srcHandle.stat();
    await checkedPath(root, relative, true);
    const currentLstat = await lstat(source);
    if (currentLstat.isSymbolicLink() || !currentLstat.isFile() || !fstat.isFile()) {
      throw new BridgeError('UNSAFE_PROJECT_PATH', 'Project copy cannot use links or non-regular files: ' + relative);
    }
    if (currentLstat.ino !== fstat.ino || currentLstat.dev !== fstat.dev || currentLstat.size !== fstat.size) {
      throw new BridgeError('UNSAFE_PROJECT_PATH', 'Project copy detected file replacement: ' + relative);
    }

    if (fstat.size > budget.remainingBytes) {
      throw new BridgeError('COPY_LIMIT_EXCEEDED', errorCode === 'SOURCE_CHANGED' ? 'Source grew beyond the copy byte limit during copying' : 'Context copy exceeds configured limits');
    }

    if (
      fstat.size !== record.size ||
      (record.ino !== 0 && fstat.ino !== record.ino) ||
      (record.dev !== 0 && fstat.dev !== record.dev)
    ) {
      throw new BridgeError(errorCode, (errorCode === 'SOURCE_CHANGED' ? 'Source changed during copy: ' : 'Context changed during copy: ') + relative);
    }

    await mkdir(path.dirname(target), { recursive: true });
    dstHandle = await open(target, 'w', fstat.mode);

    const CHUNK_SIZE = 64 * 1024;
    const buf = Buffer.allocUnsafe(CHUNK_SIZE);
    const hash = createHash('sha256');
    let copiedBytes = 0;

    for (;;) {
      const { bytesRead } = await srcHandle.read(buf, 0, CHUNK_SIZE, null);
      if (bytesRead === 0) break;
      copiedBytes += bytesRead;
      if (copiedBytes > budget.remainingBytes) {
        throw new BridgeError('COPY_LIMIT_EXCEEDED', errorCode === 'SOURCE_CHANGED' ? 'Source grew beyond the copy byte limit during copying' : 'Context copy exceeds configured limits');
      }
      const slice = buf.subarray(0, bytesRead);
      hash.update(slice);
      await writeAll(dstHandle, slice);
    }

    const sha256 = hash.digest('hex');
    if (sha256 !== record.sha256 || copiedBytes !== record.size) {
      throw new BridgeError(errorCode, (errorCode === 'SOURCE_CHANGED' ? 'Source changed during copy: ' : 'Context changed during copy: ') + relative);
    }

    const finalStat = await srcHandle.stat();
    await checkedPath(root, relative, true);
    const finalPath = await lstat(source);
    if (finalPath.isSymbolicLink() || !finalPath.isFile() || finalPath.ino !== fstat.ino || finalPath.dev !== fstat.dev ||
        finalPath.size !== fstat.size || finalStat.size !== fstat.size || finalStat.mtimeMs !== fstat.mtimeMs ||
        finalStat.ctimeMs !== fstat.ctimeMs || finalPath.mtimeMs !== fstat.mtimeMs) {
      throw new BridgeError(errorCode, 'File changed during verified copy: ' + relative);
    }
    budget.remainingBytes -= copiedBytes;
    return sha256;
  } finally {
    if (dstHandle) {
      await dstHandle.close().catch(() => {});
    }
    await srcHandle.close().catch(() => {});
  }
}

let prepareWaitHook: ((point: 'after-created', info: { project: ProjectCopy; taskId?: string }) => Promise<void> | undefined) | undefined;

export function setPrepareWaitHookForTesting(hook: typeof prepareWaitHook): void {
  prepareWaitHook = hook;
}

export async function createProjectCopy(
  sourceDirectory: string,
  includePaths?: string[],
  onCreated?: (project: ProjectCopy) => void,
  limits: ProjectLimits = DEFAULT_PROJECT_LIMITS,
  skills: readonly ProvidedSkill[] = [],
  execution?: ExecutionPolicyRequest,
  workspace?: FixedWorkspaceOptions,
): Promise<ProjectCopy> {
  const fixedWorkspace = workspace ? canonicalWorkspacePaths(workspace.stateDirectory, sourceDirectory) : undefined;
  const destinations = fixedWorkspace ? [fixedWorkspace.copyDirectory, fixedWorkspace.gitDirectory] : [os.tmpdir()];
  const skillBytes = providedSkillBytes(skills);
  checkDiskSpace(destinations, 3 * limits.maxCopyBytes + skillBytes, limits.minimumFreeBytes);
  const prepareStartMs = performance.now();
  const unignored = await enumerateGitCandidates(sourceDirectory);

  let candidatesToScan: string[];
  const wanted = includePaths === undefined ? undefined : includePaths.map(validRelative);
  if (wanted) {
    if (!wanted.length) throw new BridgeError('INVALID_INCLUDE_PATH', 'includePaths cannot be empty');
    for (const item of wanted) {
      if (isAgentConfigPath(item)) {
        throw new BridgeError('INVALID_INCLUDE_PATH', 'Agent configuration from the repository is never copied: ' + item);
      }
    }
    if (!unignored.length) throw new BridgeError('ISOLATION_EMPTY', 'No eligible project files to copy');
    for (const item of wanted) {
      if (!unignored.some(file => file === item || file.startsWith(item + '/'))) {
        throw new BridgeError('INVALID_INCLUDE_PATH', 'No eligible file matches: ' + item);
      }
    }
    candidatesToScan = unignored.filter(file => wanted.some(item => file === item || file.startsWith(item + '/')));
  } else {
    if (!unignored.length) throw new BridgeError('ISOLATION_EMPTY', 'No eligible project files to copy');
    candidatesToScan = unignored;
  }

  if (!candidatesToScan.length) throw new BridgeError('ISOLATION_EMPTY', 'No eligible project files to copy');
  if (candidatesToScan.length > limits.maxCopyFiles) {
    throw new BridgeError('COPY_LIMIT_EXCEEDED', `Copy has ${candidatesToScan.length} files; limit is ${limits.maxCopyFiles}. Narrow includePaths.`);
  }

  // Preflight only the selected candidates
  const preflight = await preflightProjectFiles(sourceDirectory, candidatesToScan, limits);
  const selected = preflight.eligible;

  let selectors: ProjectSelectorScope | undefined = 'all';
  if (wanted) {
    const exact = new Set(selected);
    const files: string[] = [];
    const directories: string[] = [];
    const retain = wanted.length <= MAX_DIAGNOSTIC_SCOPE_PATHS;
    for (const item of wanted) {
      const isFile = exact.has(item);
      if (!isFile && !selected.some(file => file.startsWith(item + '/'))) {
        throw new BridgeError('INVALID_INCLUDE_PATH', 'No eligible file matches: ' + item);
      }
      if (retain) (isFile ? files : directories).push(item);
    }
    selectors = retain ? { files, directories } : undefined;
  }

  if (!selected.length) throw new BridgeError('ISOLATION_EMPTY', 'No eligible project files to copy');
  if (selected.length > limits.maxCopyFiles) {
    throw new BridgeError('COPY_LIMIT_EXCEEDED', `Copy has ${selected.length} files; limit is ${limits.maxCopyFiles}. Narrow includePaths.`);
  }

  let totalBytes = 0;
  for (const relative of selected) {
    totalBytes += (await lstat(await checkedPath(sourceDirectory, relative, true))).size;
    if (totalBytes > limits.maxCopyBytes) throw new BridgeError('COPY_LIMIT_EXCEEDED', `Copy exceeds ${limits.maxCopyBytes} bytes. Narrow includePaths.`);
  }

  checkDiskSpace(destinations, 3 * totalBytes + skillBytes, limits.minimumFreeBytes);
  let copyDirectory: string;
  let gitDirectory: string;
  let existingCopy: Awaited<ReturnType<typeof lstat>> | undefined;
  if (fixedWorkspace) {
    assertLegacyWorkspaceMoved(fixedWorkspace);
    await assertNoLinkAncestryAsync(fixedWorkspace.copyDirectory, fixedWorkspace.stateDirectory);
    await assertNoLinkAncestryAsync(fixedWorkspace.gitDirectory, fixedWorkspace.stateDirectory);
    const existingGit = await lstat(fixedWorkspace.gitDirectory).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    });
    if (existingGit) {
      if (!existingGit.isDirectory() || existingGit.isSymbolicLink()) {
        throw new BridgeError('UNSAFE_PROJECT_PATH', 'Workspace baseline directory was replaced or linked');
      }
      await checkFenceMarker(fixedWorkspace);
      const cleanupMarker = readProcessCleanupMarkerSync(fixedWorkspace);
      if (cleanupMarker && cleanupMarker.entries.length > 0) {
        throw new BridgeError('PROCESS_CLEANUP_UNVERIFIED', 'Cannot clean workspace while an unverified process cleanup marker is present');
      }
      if (await readLineEndingConversionsMarker(fixedWorkspace)) {
        throw new BridgeError('LINE_ENDINGS_UNRESTORED', 'Cannot clean workspace while line endings remain unrestored');
      }
    }
    existingCopy = await lstat(fixedWorkspace.copyDirectory).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    });
    if (existingCopy) {
      if (!existingCopy.isDirectory() || existingCopy.isSymbolicLink()) {
        throw new BridgeError('UNSAFE_PROJECT_PATH', 'Workspace copy directory was replaced or linked');
      }
      await ensureFixedWorkspaceLpacPermissions(fixedWorkspace, sourceDirectory);
    }
    // Validate existing metadata before any destructive step; corrupted metadata fails closed before mutating bytes.
    readWorkspaceMetadata(fixedWorkspace.metadataPath);
    copyDirectory = fixedWorkspace.copyDirectory;
    gitDirectory = fixedWorkspace.gitDirectory;
  } else {
    ({ copyDirectory, gitDirectory } = makeTemporaryProjectDirectories());
  }
  const baseline = new Map<string, string>();
  const project: ProjectCopy = {
    [initialSelectorScope]: selectors,
    sourceDirectory,
    copyDirectory,
    gitDirectory,
    ...(fixedWorkspace ? { workspaceStateDirectory: fixedWorkspace.stateDirectory, lineageId: workspace!.lineageId } : {}),
    baseline,
    includedFiles: selected,
    blockedFiles: preflight.blocked,
  };
  let workspaceInvalidated = false;
  if (fixedWorkspace) workspace?.checkBeforeInvalidate?.();
  try {
    if (fixedWorkspace) {
      // Atomically fence the previous occupant before the first destructive filesystem mutation.
      invalidateWorkspaceOccupant(fixedWorkspace, sourceDirectory, 'prepare');
      workspaceInvalidated = true;
      await emptyDirectoryContents(fixedWorkspace.copyDirectory, fixedWorkspace.stateDirectory);
      await emptyDirectoryContents(fixedWorkspace.gitDirectory, fixedWorkspace.stateDirectory);
      if (!existingCopy) {
        await ensureFixedWorkspaceLpacPermissions(fixedWorkspace, sourceDirectory);
      }
    }
    onCreated?.(project);
    const wait = prepareWaitHook?.('after-created', { project, taskId: workspace?.taskId });
    if (wait) await wait;
    const budget = { remainingBytes: limits.maxCopyBytes };
    for (const relative of selected) {
      const source = await checkedPath(sourceDirectory, relative, true);
      const target = path.join(copyDirectory, ...relative.split('/'));
      const record = preflight.records.get(relative);
      const hash = await copyVerifiedFile(source, target, relative, record, budget, 'SOURCE_CHANGED', sourceDirectory);
      baseline.set(relative, hash);
    }
    totalBytes = limits.maxCopyBytes - budget.remainingBytes;
    const staged = await stageProvidedSkills(copyDirectory, skills, { ...limits, maxCopyFiles: limits.maxCopyFiles - selected.length, maxCopyBytes: limits.maxCopyBytes - totalBytes });
    if (staged.length) project.providedSkills = staged;
    await verifyProvidedSkills(copyDirectory, staged);
    await copyGit(project, ['-c', 'init.templateDir=', 'init', '--bare', '--quiet', gitDirectory]);
    await treatFilesAsBytes(gitDirectory);
    if (execution) {
      initializingProjects.add(project);
      try {
        await stageProjectExecutionPolicy(project, execution, limits);
      } finally {
        initializingProjects.delete(project);
      }
    }
    await verifyManagedCopy(project);
    const { scopeSha256 } = await verifyPreparedScopeAgainstOriginal(copyDirectory, baseline, managedAuxiliarySet(project));
    const scope = ['--git-dir=' + gitDirectory, '--work-tree=' + copyDirectory];
    await copyGit(project, [...scope, 'add', '-A', '-f', '--', '.', ...managedExclusions(project)]);
    await copyGit(project, [...scope,
      '-c', 'user.name=Bridge Snapshot',
      '-c', 'user.email=bridge@invalid.local',
      'commit', '--quiet', '--allow-empty', '-m', 'baseline',
    ]);
    const preparationMs = Math.round((performance.now() - prepareStartMs) * 1000) / 1000;
    if (fixedWorkspace && workspace) {
      if (workspace.prepareBeforePublish) await workspace.prepareBeforePublish(project);
      const existingMeta = readWorkspaceMetadata(fixedWorkspace.metadataPath);
      // Check for termination after the last await and before publishing.
      workspace.checkBeforePublish?.();
      writeWorkspaceMetadata(fixedWorkspace.metadataPath, {
        version: 1,
        sourceDirectory,
        rootKey: fixedWorkspace.rootKey,
        currentTaskId: workspace.taskId,
        currentLineageId: workspace.lineageId,
        updatedAt: new Date().toISOString(),
        lastPreparedDurationMs: preparationMs,
        ...(existingMeta?.windowsLpac ? { windowsLpac: existingMeta.windowsLpac } : {}),
      });
      workspace.onPrepared?.({ preparationMs, scopeSha256 });
    }
    return project;
  } catch (error) {
    if (error instanceof BridgeError && error.code === 'GIT_CLEANUP_UNVERIFIED') {
      throw error;
    }
    if (fixedWorkspace) {
      const strictCleanup = workspace?.prepareBeforePublish !== undefined;
      if (strictCleanup && !workspaceInvalidated) throw error;
      const cleanupFailures: unknown[] = [];
      const recordCleanupFailure = (failure: unknown) => { cleanupFailures.push(failure); };
      await emptyDirectoryContents(fixedWorkspace.copyDirectory, fixedWorkspace.stateDirectory).catch(recordCleanupFailure);
      await emptyDirectoryContents(fixedWorkspace.gitDirectory, fixedWorkspace.stateDirectory).catch(recordCleanupFailure);
      if (project.executionPolicy && project.executionStateDirectory) {
        await discardExecutionPolicy(project.executionPolicy, project.executionStateDirectory).catch(recordCleanupFailure);
      }
      try {
        invalidateWorkspaceOccupant(fixedWorkspace, sourceDirectory, 'prepare');
      } catch (failure) {
        if (!strictCleanup) throw failure;
        recordCleanupFailure(failure);
      }
      if (strictCleanup && cleanupFailures.length) {
        const details = [error, ...cleanupFailures].map(failure => failure instanceof BridgeError
          ? `${failure.code}: ${failure.message}`
          : failure instanceof Error ? failure.message : String(failure));
        throw new BridgeError('EXECUTION_POLICY_CLEANUP_FAILED', `Could not clean up the unpublished preparation: ${details.join('; ')}`);
      }
    } else {
      await discardProjectCopy(project);
    }
    throw error;
  }
}

// The baseline, the patch and its application work on the bytes of each file: info/attributes outranks the project's
// .gitattributes, so no line ending, encoding or $Id$ keyword is converted on the way in or out (core.autocrlf stays off
// without system and global configuration). Git may refuse a working-tree-encoding set to false, hence the unspecified state.
async function treatFilesAsBytes(gitDirectory: string): Promise<void> {
  await mkdir(path.join(gitDirectory, 'info'), { recursive: true });
  await writeFile(path.join(gitDirectory, 'info', 'attributes'), '* -text !working-tree-encoding -ident\n', { flag: 'wx', mode: 0o600 });
}

// A changed file goes into the patch as text or as binary the way Git diffs it: as text when its diff attribute is set, as
// binary when it is unset (as with binary), and otherwise as binary only with a NUL byte in its first 8000 bytes. A patch
// that is not UTF-8 cannot be previewed, so text files that are not UTF-8 are refused before a CLI run, which would
// otherwise be lost once it edited one of them.
export async function assertTextIsUtf8(project: ProjectCopy, files: readonly string[]): Promise<void> {
  const nulByFile = new Map<string, boolean>();
  for (const relative of files) {
    const bytes = await readFile(await checkedPath(project.copyDirectory, relative, true));
    if (!isUtf8(bytes)) nulByFile.set(relative, bytes.subarray(0, 8000).includes(0));
  }
  if (!nulByFile.size) return;
  const scope = ['--git-dir=' + project.gitDirectory, '--work-tree=' + project.copyDirectory];
  const output = (await copyGit(project, [...scope, 'check-attr', '-z', '--stdin', 'diff'],
    Buffer.from([...nulByFile.keys()].join('\0') + '\0'))).toString('utf8').split('\0');
  const refused: string[] = [];
  for (let index = 0; index + 2 < output.length; index += 3) {
    const relative = output[index]!, value = output[index + 2]!, nul = nulByFile.get(relative)!;
    let text = value === 'set' || !nul;
    // check-attr prints a diff driver literally named "set" or "unset" like the set and unset states, and with such a
    // driver Git goes by the NUL byte; where the two readings disagree, Git's own diff of the file decides. The ./ prefix
    // keeps a file named "-" from being read as standard input.
    if (value === 'set' ? nul : value === 'unset' && !nul) {
      const numstat = await copyGit(project, [...scope, 'diff', '--no-index', '--no-ext-diff', '--no-textconv', '--numstat', '-z', '--',
        '/dev/null', './' + relative], undefined, [0, 1]);
      text = !numstat.toString('utf8').startsWith('-\t');
    }
    if (text) refused.push(relative);
  }
  if (!refused.length) return;
  const listed = refused.slice(0, 20).join(', ') + (refused.length > 20 ? ' and ' + (refused.length - 20) + ' more' : '');
  throw new BridgeError('UNSUPPORTED_TEXT_ENCODING', 'The CLI was not started: these text files are not UTF-8, so a change to ' +
    'any of them could not be previewed: ' + listed + '. Mark them as binary in .gitattributes (for example "' + refused[0] +
    ' binary"), leave them out with includePaths, or convert them to UTF-8, then start the task again.');
}

function ensurePatchUtf8RoundTrip(bytes: Buffer): string {
  const patchText = bytes.toString('utf8');
  if (!Buffer.from(patchText, 'utf8').equals(bytes)) {
    throw new BridgeError(
      'UNSUPPORTED_PATCH_ENCODING',
      'Patch contains non-UTF-8 content that cannot safely round-trip. Declare non-UTF-8 files as binary in .gitattributes.'
    );
  }
  return patchText;
}

const initializingProjects = new WeakSet<ProjectCopy>();

export interface BaselineBlob {
  path: string;
  sha256: string;
  mode: number;
  bytes: Buffer;
}

interface InspectedBaseline {
  pinnedCommit: string;
  objectFormat: string;
  pinnedTree: string;
  paths: Set<string>;
  blocked: BlockedPath[];
  baselineBlobs?: BaselineBlob[];
}

async function readBaselineHeadInfo(project: ProjectCopy): Promise<{ objectFormat: 'sha1' | 'sha256'; pinnedCommit: string; pinnedTree: string }> {
  const revRaw = (await copyGit(project, ['--git-dir=' + project.gitDirectory, 'rev-parse', '--show-object-format', 'HEAD^{commit}', 'HEAD^{tree}'])).toString('utf8');
  const lines = revRaw.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  if (lines.length !== 3) {
    throw new BridgeError('GIT_OPERATION_FAILED', 'Unexpected output from git rev-parse');
  }
  const [objectFormat, pinnedCommit, pinnedTree] = lines as [string, string, string];
  if (objectFormat !== 'sha1' && objectFormat !== 'sha256') {
    throw new BridgeError('GIT_OPERATION_FAILED', 'Unsupported Git object format: ' + objectFormat);
  }
  const hashPattern = objectFormat === 'sha256' ? /^[0-9a-f]{64}$/ : /^[0-9a-f]{40}$/;
  if (!hashPattern.test(pinnedCommit) || !hashPattern.test(pinnedTree)) {
    throw new BridgeError('GIT_OPERATION_FAILED', 'Invalid commit or tree object identifier');
  }
  return { objectFormat, pinnedCommit, pinnedTree };
}

export async function inspectOpenCodeWriteIdentity(project: ProjectCopy): Promise<OpenCodeWriteIdentity> {
  await assertNoLinkAncestryAsync(project.copyDirectory, project.workspaceStateDirectory);
  await assertNoLinkAncestryAsync(project.gitDirectory, project.workspaceStateDirectory);
  await verifyManagedCopy(project);
  // The bridge's work tree uses the private bare baseline explicitly. Never
  // probe or resolve a .git entry introduced in the delegated directory.
  const gitEntry = await lstat(path.join(project.copyDirectory, '.git')).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  });
  if (gitEntry) throw new BridgeError('UNSAFE_PROJECT_PATH', 'Unexpected Git metadata in the isolated copy');
  if (!project.executionPolicy) {
    for (const entry of AGENT_GUARD_PATHS) {
      await assertNoLinkAncestryAsync(path.join(project.copyDirectory, entry), project.copyDirectory);
      await lstatManagedEntry(path.join(project.copyDirectory, entry), 'file', 'A managed file in the isolated copy is missing', 'copy');
    }
  }
  const copy = await lstat(project.copyDirectory, { bigint: true });
  const baseline = await lstat(project.gitDirectory, { bigint: true });
  if (!copy.isDirectory() || !baseline.isDirectory()) {
    throw new BridgeError('UNSAFE_PROJECT_PATH', 'Refusing a replaced copy or baseline directory');
  }
  const { pinnedCommit } = await readBaselineHeadInfo(project);
  return { copy: `${copy.dev}:${copy.ino}`, baseline: `${baseline.dev}:${baseline.ino}`, commit: pinnedCommit };
}

async function inspectPrivateBaseline(
  project: ProjectCopy,
  limits: ProjectLimits,
  auxPaths: ReadonlySet<string>,
  options?: { captureBaselineBlobs?: boolean },
): Promise<InspectedBaseline> {
  assertSecretExclusionsUsable(limits);
  const exclusions = (limits.secretExclusions ?? []).filter(Boolean);
  const exceptionsPolicy = normalizeSecretExceptionsPolicy(limits.secretExceptions, 'secretExceptions');
  const namePatterns = exceptionsPolicy.namePatterns;
  const paths = new Set<string>();
  const blockedByPath = new Map<string, BlockedPath>();

  const evaluatePathPolicy = (relPath: string): boolean => {
    if (exclusions.some(pattern => matchProjectRelativeGlob(pattern, relPath))) {
      blockedByPath.set(relPath, { path: relPath, reason: 'SECRET_EXCLUSION' });
      return true;
    }
    const isNameExcepted = namePatterns.some(pattern => matchProjectRelativeGlob(pattern, relPath));
    if (!isNameExcepted && isKnownCredentialFile(relPath)) {
      blockedByPath.set(relPath, { path: relPath, reason: 'SECRET_FILE' });
      return true;
    }
    return false;
  };

  for (const rawBasePath of project.baseline.keys()) {
    const relPath = validRelative(rawBasePath);
    if (auxPaths.has(relPath)) continue;
    paths.add(relPath);
    evaluatePathPolicy(relPath);
  }

  const baselineBlobs: BaselineBlob[] | undefined = options?.captureBaselineBlobs ? [] : undefined;

  if (initializingProjects.has(project)) {
    const objectFormat = (await copyGit(project, ['--git-dir=' + project.gitDirectory, 'rev-parse', '--show-object-format'])).toString('utf8').trim();
    if (!['sha1', 'sha256'].includes(objectFormat)) {
      throw new BridgeError('GIT_OPERATION_FAILED', 'Unsupported Git object format: ' + objectFormat);
    }
    return {
      pinnedCommit: '',
      objectFormat,
      pinnedTree: '',
      paths,
      blocked: [...blockedByPath.values()],
      ...(baselineBlobs ? { baselineBlobs } : {}),
    };
  }

  const { objectFormat, pinnedCommit, pinnedTree } = await readBaselineHeadInfo(project);
  const hashPattern = objectFormat === 'sha256' ? /^[0-9a-f]{64}$/ : /^[0-9a-f]{40}$/;

  const lsTreeRaw = await copyGit(project, ['--git-dir=' + project.gitDirectory, 'ls-tree', '-r', '-l', '-z', pinnedCommit]);
  let baselineFileCount = 0;
  let baselineByteCount = 0;
  let offset = 0;
  const entriesToScan: Array<{ path: string; oid: string; size: number; mode: number; isAux: boolean }> = [];

  while (offset < lsTreeRaw.length) {
    const nextNull = lsTreeRaw.indexOf(0, offset);
    if (nextNull === -1) throw new BridgeError('GIT_OPERATION_FAILED', 'Unterminated ls-tree record');
    const entryBuf = lsTreeRaw.subarray(offset, nextNull);
    offset = nextNull + 1;
    if (entryBuf.length === 0) continue;

    const tabIdx = entryBuf.indexOf(0x09);
    if (tabIdx === -1) {
      throw new BridgeError('GIT_OPERATION_FAILED', 'Invalid ls-tree output format');
    }

    const meta = entryBuf.subarray(0, tabIdx).toString('utf8').trim();
    const rawRelPath = entryBuf.subarray(tabIdx + 1).toString('utf8');

    const parts = meta.split(/\s+/);
    if (parts.length < 4) {
      throw new BridgeError('GIT_OPERATION_FAILED', 'Invalid ls-tree metadata: ' + meta);
    }
    const mode = parts[0]!;
    const type = parts[1]!;
    const oid = parts[2]!;
    const sizeStr = parts[3]!;

    if (mode !== '100644' && mode !== '100755') {
      throw new BridgeError('UNSAFE_PROJECT_PATH', 'Baseline contains non-regular file or link: ' + rawRelPath);
    }
    if (type !== 'blob') {
      throw new BridgeError('UNSAFE_PROJECT_PATH', 'Baseline entry is not a blob: ' + rawRelPath);
    }
    if (!hashPattern.test(oid)) {
      throw new BridgeError('GIT_OPERATION_FAILED', 'Invalid blob object identifier in baseline ls-tree');
    }

    const relPath = validRelative(rawRelPath);
    const size = Number(sizeStr);
    if (!/^\d+$/.test(sizeStr) || !Number.isSafeInteger(size) || size < 0) {
      throw new BridgeError('GIT_OPERATION_FAILED', 'Invalid blob size in baseline ls-tree');
    }

    baselineFileCount++;
    baselineByteCount += size;

    if (baselineFileCount > limits.maxCopyFiles || baselineByteCount > limits.maxCopyBytes) {
      throw new BridgeError('COPY_LIMIT_EXCEEDED', 'Baseline tree exceeds copy limits');
    }

    const parsedMode = mode === '100755' ? 0o755 : 0o644;
    if (auxPaths.has(relPath)) {
      entriesToScan.push({ path: relPath, oid, size, mode: parsedMode, isAux: true });
      continue;
    }
    paths.add(relPath);
    if (!evaluatePathPolicy(relPath)) {
      entriesToScan.push({ path: relPath, oid, size, mode: parsedMode, isAux: false });
    }
  }

  if (entriesToScan.length > 0) {
    const batchInput = Buffer.from(entriesToScan.map(entry => entry.oid + '\n').join(''), 'utf8');
    const maxOutputBytes = limits.maxCopyBytes + Math.max(65536, entriesToScan.length * 256);
    const CHUNK_OVERLAP = 4 * 1024;
    const SCAN_WINDOW_LIMIT = 64 * 1024;
    let entryIndex = 0;
    let parseMode: 'header' | 'body' | 'newline' = 'header';
    let headerBuf = Buffer.alloc(0);
    let remainingInBlob = 0;
    let prevOverlap = Buffer.alloc(0);
    let scanState: SecretScanState = {};
    let blobHasSecret = false;
    let blobChunks: Buffer[] = [];
    let blobHash: ReturnType<typeof createHash> | undefined;

    await copyGit(
      project,
      ['--git-dir=' + project.gitDirectory, 'cat-file', '--batch'],
      batchInput,
      [0],
      {
        maxOutputBytes,
        onStdoutChunk: (chunk: Buffer) => {
          let chunkOffset = 0;
          while (chunkOffset < chunk.length) {
            if (entryIndex >= entriesToScan.length) {
              throw new BridgeError('GIT_OPERATION_FAILED', 'Unexpected extra output from git cat-file --batch');
            }
            const currentEntry = entriesToScan[entryIndex]!;
            if (parseMode === 'header') {
              const nlIdx = chunk.indexOf(0x0a, chunkOffset);
              if (nlIdx === -1) {
                const tail = chunk.subarray(chunkOffset);
                headerBuf = headerBuf.length > 0 ? Buffer.concat([headerBuf, tail]) : Buffer.from(tail);
                if (headerBuf.length > 256) {
                  throw new BridgeError('GIT_OPERATION_FAILED', 'Oversized header from git cat-file --batch');
                }
                chunkOffset = chunk.length;
                continue;
              }
              const lineSlice = chunk.subarray(chunkOffset, nlIdx);
              const headerLine = (headerBuf.length > 0 ? Buffer.concat([headerBuf, lineSlice]) : lineSlice).toString('utf8');
              headerBuf = Buffer.alloc(0);
              chunkOffset = nlIdx + 1;
              if (headerLine !== `${currentEntry.oid} blob ${currentEntry.size}`) {
                throw new BridgeError('GIT_OPERATION_FAILED', 'Unexpected blob header from git cat-file --batch');
              }
              remainingInBlob = currentEntry.size;
              prevOverlap = Buffer.alloc(0);
              scanState = {};
              blobHasSecret = false;
              blobChunks = [];
              blobHash = baselineBlobs && !currentEntry.isAux ? createHash('sha256') : undefined;
              parseMode = remainingInBlob === 0 ? 'newline' : 'body';
              continue;
            }
            if (parseMode === 'body') {
              const take = Math.min(remainingInBlob, chunk.length - chunkOffset, SCAN_WINDOW_LIMIT);
              const slice = chunk.subarray(chunkOffset, chunkOffset + take);
              chunkOffset += take;
              remainingInBlob -= take;
              if (blobHash) {
                blobChunks.push(slice);
                blobHash.update(slice);
              }
              if (!blobHasSecret) {
                const window = prevOverlap.length > 0 ? Buffer.concat([prevOverlap, slice]) : slice;
                if (detectSecretContent(currentEntry.path, window, scanState)) {
                  blobHasSecret = true;
                  blobChunks = [];
                  blobHash = undefined;
                } else {
                  const takeOverlap = Math.min(window.length, CHUNK_OVERLAP);
                  prevOverlap = Buffer.from(window.subarray(window.length - takeOverlap));
                }
              }
              if (remainingInBlob === 0) {
                parseMode = 'newline';
              }
              continue;
            }
            if (chunk[chunkOffset] !== 0x0a) {
              throw new BridgeError('GIT_OPERATION_FAILED', 'Missing trailing newline in git cat-file --batch output');
            }
            chunkOffset += 1;
            if (blobHasSecret) {
              blockedByPath.set(currentEntry.path, { path: currentEntry.path, reason: 'SECRET_CONTENT' });
            } else if (blobHash && baselineBlobs) {
              const bytes = blobChunks.length === 0 ? Buffer.alloc(0)
                : blobChunks.length === 1 ? Buffer.from(blobChunks[0]!)
                : Buffer.concat(blobChunks);
              if (bytes.length !== currentEntry.size) {
                throw new BridgeError('CHECKPOINT_INVALID', 'Baseline blob size mismatch: ' + currentEntry.path);
              }
              baselineBlobs.push({
                path: currentEntry.path,
                sha256: blobHash.digest('hex'),
                mode: currentEntry.mode,
                bytes,
              });
            }
            blobChunks = [];
            blobHash = undefined;
            entryIndex += 1;
            parseMode = 'header';
          }
        },
      }
    );

    if (entryIndex !== entriesToScan.length || parseMode !== 'header' || headerBuf.length !== 0) {
      throw new BridgeError('GIT_OPERATION_FAILED', 'Incomplete output from git cat-file --batch');
    }
  }

  baselineBlobs?.sort((a, b) => a.path.localeCompare(b.path));

  return {
    pinnedCommit,
    objectFormat,
    pinnedTree,
    paths,
    blocked: [...blockedByPath.values()],
    ...(baselineBlobs ? { baselineBlobs } : {}),
  };
}

interface InspectedCopyResult extends SecretPreflightResult {
  baselineCommit: string;
  baselineObjectFormat: string;
  baselineTree: string;
  baselinePaths: Set<string>;
  baselineBlobs?: BaselineBlob[];
}

async function inspectCopyFiles(
  project: ProjectCopy,
  limits: ProjectLimits,
  rejectGenerated: boolean,
  options?: { captureBaselineBlobs?: boolean; baselineBlockedAsContextChanged?: boolean },
): Promise<InspectedCopyResult> {
  await assertLineEndingsRestored(project);
  await verifyManagedCopy(project);
  const managed = new Map((project.providedSkills ?? []).flatMap(skill => skill.files.map(file => [validRelative(file.path), file] as const)));
  const auxPaths = managedAuxiliarySet(project);
  const baseline = await inspectPrivateBaseline(project, limits, auxPaths, options);
  const scope = ['--git-dir=' + project.gitDirectory, '--work-tree=' + project.copyDirectory];
  const gitCandidates = splitNull(await copyGit(project, [...scope, 'ls-files', '--cached', '--others', '--exclude-standard', '-z']));
  const candidates = [...new Set([...gitCandidates, ...baseline.paths])].sort();
  const ignored = new Set<string>();
  if (candidates.length) {
    const input = Buffer.from(candidates.join('\0') + '\0');
    for (const file of splitNull(await copyGit(project, [...scope, 'check-ignore', '--no-index', '--stdin', '-z'], input, [0, 1]))) ignored.add(file);
    for (const file of splitNull(await managedGit(project, project.sourceDirectory, ['check-ignore', '--no-index', '--stdin', '-z'], input, [0, 1]))) ignored.add(file);
  }
  for (const file of ignored) {
    if (baseline.paths.has(file) && !auxPaths.has(file)) throw new BridgeError('CONTEXT_CHANGED', 'Baseline file became ignored: ' + file);
  }
  for (const blocked of baseline.blocked) {
    if (rejectGenerated && !options?.baselineBlockedAsContextChanged) {
      throw new BridgeError('BLOCKED_FILE_DETECTED', 'Security policy rejected baseline file (' + blocked.reason + '): ' + blocked.path);
    }
    throw new BridgeError('CONTEXT_CHANGED', 'Baseline file became blocked or unsafe: ' + blocked.path);
  }
  const selected = candidates.filter(file => !auxPaths.has(file) && !ignored.has(file));
  const result = await preflightProjectFiles(project.copyDirectory, selected, limits);
  for (const blocked of result.blocked) {
    const isBaseline = baseline.paths.has(blocked.path);
    if (rejectGenerated && (!isBaseline || !options?.baselineBlockedAsContextChanged)) {
      throw new BridgeError('BLOCKED_FILE_DETECTED',
        'Security policy rejected ' + (isBaseline ? 'baseline' : 'generated') + ' file (' + blocked.reason + '): ' + blocked.path);
    }
    if (isBaseline) throw new BridgeError('CONTEXT_CHANGED', 'Baseline file became blocked or unsafe: ' + blocked.path);
  }
  // Auxiliary payloads are pinned independently by their supplied manifest.
  for (const [relative, expected] of managed) {
    const file = await checkedPath(project.copyDirectory, relative, true);
    const stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || await sha256File(file) !== expected.sha256) {
      throw new BridgeError('PROVIDED_SKILL_CHANGED', 'Provided skill file changed: ' + relative);
    }
    result.records.set(relative, { path: relative, size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino, dev: stat.dev, sha256: expected.sha256 });
  }
  let bytes = 0;
  for (const record of result.records.values()) bytes += record.size;
  if (result.records.size > limits.maxCopyFiles || bytes > limits.maxCopyBytes) throw new BridgeError('COPY_LIMIT_EXCEEDED', 'Copy snapshot exceeds configured limits');
  result.eligible = [...result.records.keys()].sort();
  await verifyManagedCopy(project);
  return {
    ...result,
    baselineCommit: baseline.pinnedCommit,
    baselineObjectFormat: baseline.objectFormat,
    baselineTree: baseline.pinnedTree,
    baselinePaths: baseline.paths,
    ...(baseline.baselineBlobs ? { baselineBlobs: baseline.baselineBlobs } : {}),
  };
}

function sameRecords(a: Map<string, PreflightRecord>, b: Map<string, PreflightRecord>): boolean {
  return a.size === b.size && [...a].every(([file, record]) => {
    const current = b.get(file);
    return current?.sha256 === record.sha256 && current.size === record.size &&
      current.ino === record.ino && current.dev === record.dev && current.mtimeMs === record.mtimeMs;
  });
}

async function removeVerifiedWorktree(project: ProjectCopy, directory: string, identity: { ino: number; dev: number }): Promise<void> {
  const parent = await realpath(project.gitDirectory);
  const info = await lstat(directory);
  const actual = await realpath(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || path.dirname(actual) !== parent ||
      !path.basename(actual).startsWith('verified-worktree-') || info.ino !== identity.ino || info.dev !== identity.dev) {
    throw new BridgeError('GIT_CLEANUP_UNVERIFIED', 'Verified worktree ownership changed');
  }
  await rm(actual, { recursive: true, force: true });
}

function computeTreeSha256(checked: Pick<InspectedCopyResult, 'eligible' | 'records'>): string {
  const digest = createHash('sha256');
  for (const relative of checked.eligible) {
    digest.update(relative + '\0' + checked.records.get(relative)!.sha256 + '\0');
  }
  return digest.digest('hex');
}

async function previewFromCheckedCopy(
  project: ProjectCopy,
  limits: ProjectLimits,
  checked: InspectedCopyResult,
  options?: { baselineBlockedAsContextChanged?: boolean },
): Promise<ChangePreview> {
  const auxPaths = managedAuxiliarySet(project);
  const exclusions = managedExclusions(project);
  const diffPathspec = ['--', '.', ...exclusions];
  const worktree = await mkdtemp(path.join(project.gitDirectory, 'verified-worktree-'));
  const identity = await lstat(worktree);
  const scope = ['--git-dir=' + project.gitDirectory, '--work-tree=' + worktree];
  const snapshotGit = (args: string[]) => managedGit(project, worktree, [...scope, ...args]);
  try {
    const budget = { remainingBytes: limits.maxCopyBytes };
    for (const relative of checked.eligible) {
      if (auxPaths.has(relative)) continue;
      const source = await checkedPath(project.copyDirectory, relative, true);
      const target = path.join(worktree, ...validRelative(relative).split('/'));
      await copyVerifiedFile(source, target, relative, checked.records.get(relative), budget, 'CONTEXT_CHANGED', project.copyDirectory);
    }
    // Git reads only this owned snapshot after every copied byte matched its scanned digest.
    await snapshotGit(['read-tree', checked.baselineCommit]);
    await snapshotGit(['add', '-A', '--', '.', ...exclusions]);
    const current = await inspectCopyFiles(project, limits, true, options);
    if (!sameRecords(checked.records, current.records) || checked.baselineCommit !== current.baselineCommit || checked.baselineTree !== current.baselineTree) {
      throw new BridgeError('CONTEXT_CHANGED', 'Copy changed while preparing its patch');
    }
    const names = splitNull(await snapshotGit(['diff', '--cached', '--no-ext-diff', '--no-textconv', '--name-status', '--no-renames', '-z', checked.baselineCommit, ...diffPathspec]));
    if (names.length / 2 > limits.maxChangedFiles) throw new BridgeError('CHANGE_LIMIT_EXCEEDED', 'Changed file limit exceeded');
    const files: ChangePreview['files'] = [];
    for (let index = 0; index < names.length; index += 2) {
      const status = names[index]!;
      const relative = validRelative(names[index + 1] || '');
      if (!['A', 'M', 'D'].includes(status)) throw new BridgeError('UNSAFE_PROJECT_PATH', 'Unsupported file change: ' + relative);
      if (status !== 'D' && !checked.records.has(relative)) throw new BridgeError('CONTEXT_CHANGED', 'Unverified staged file: ' + relative);
      if (status === 'D' && !checked.baselinePaths.has(relative)) throw new BridgeError('CONTEXT_CHANGED', 'Unverified baseline deletion: ' + relative);
      files.push({ status, path: relative });
    }
    // Refused with AGENT_CONFIG_IN_PATCH here, so integrateProjectCopy (which previews first) never touches .agents, .git or OpenCode configuration in the original.
    assertNoProtectedPatchPaths(files);
    const stats = new Map(splitNull(await snapshotGit(['diff', '--cached', '--no-ext-diff', '--no-textconv', '--numstat', '--no-renames', '-z', checked.baselineCommit, ...diffPathspec])).map(line => {
      const [added, removed, ...relative] = line.split('\t');
      return [relative.join('\t'), { insertions: added === '-' ? null : Number(added), deletions: removed === '-' ? null : Number(removed), binary: added === '-' }];
    }));
    const fileSummaries = files.map(file => {
      const stat = stats.get(file.path);
      if (!stat) throw new BridgeError('GIT_OPERATION_FAILED', 'Missing diff statistics for: ' + file.path);
      return { ...file, ...stat };
    });
    // A new UTF-16 file, such as output redirected by Windows PowerShell 5.1, has NUL bytes and reaches the patch as binary.
    const encodingWarnings: string[] = [];
    for (const file of fileSummaries) {
      if (file.status !== 'A' || !file.binary) continue;
      const utf16 = decodeUtf16(await readFile(path.join(worktree, ...file.path.split('/'))));
      if (utf16) encodingWarnings.push(file.path + ': new ' + utf16.encoding + ' text file, carried as binary in the patch; ' +
        'convert it to UTF-8 unless it must stay UTF-16');
    }
    const summary = { filesChanged: files.length, added: files.filter(file => file.status === 'A').length,
      modified: files.filter(file => file.status === 'M').length, deleted: files.filter(file => file.status === 'D').length,
      insertions: fileSummaries.reduce((total, file) => total + (file.insertions ?? 0), 0),
      deletions: fileSummaries.reduce((total, file) => total + (file.deletions ?? 0), 0), binaryFiles: fileSummaries.filter(file => file.binary).length };
    const bytes = await snapshotGit(['diff', '--cached', '--no-ext-diff', '--no-textconv', '--binary', '--no-renames', checked.baselineCommit, ...diffPathspec]);
    const patch = ensurePatchUtf8RoundTrip(bytes);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    try { await snapshotGit(['read-tree', checked.baselineCommit]); }
    catch { await writeFenceMarker(project); throw new BridgeError('GIT_CLEANUP_UNVERIFIED', 'Could not restore private index after patch preparation'); }
    const finalHead = (await copyGit(project, ['--git-dir=' + project.gitDirectory, 'rev-parse', '--verify', 'HEAD^{commit}'])).toString('utf8').trim();
    if (finalHead !== checked.baselineCommit) {
      throw new BridgeError('CONTEXT_CHANGED', 'Copy changed while preparing its patch');
    }
    return { files, fileSummaries, summary, patch, sha256,
      sourceDirectory: project.sourceDirectory, copyDirectory: project.copyDirectory, ...(encodingWarnings.length ? { encodingWarnings } : {}) };
  } catch (error) {
    try { await snapshotGit(['read-tree', checked.baselineCommit]); }
    catch { await writeFenceMarker(project); throw new BridgeError('GIT_CLEANUP_UNVERIFIED', 'Could not restore private index after patch preparation failed'); }
    throw error;
  } finally {
    try { await removeVerifiedWorktree(project, worktree, identity); }
    catch { await writeFenceMarker(project); throw new BridgeError('GIT_CLEANUP_UNVERIFIED', 'Could not remove verified worktree; copy quarantined'); }
  }
}

export async function previewProjectCopy(project: ProjectCopy, limits: ProjectLimits = DEFAULT_PROJECT_LIMITS): Promise<ChangePreview> {
  const checked = await inspectCopyFiles(project, limits, true);
  return previewFromCheckedCopy(project, limits, checked);
}

export function ancestorDirectories(paths: Iterable<string>): Set<string> {
  const dirs = new Set<string>();
  for (const filePath of paths) {
    let idx = filePath.indexOf('/');
    while (idx !== -1) {
      dirs.add(filePath.slice(0, idx));
      idx = filePath.indexOf('/', idx + 1);
    }
  }
  return dirs;
}

export async function captureArchivePreviewAndBaseline(
  project: ProjectCopy,
  limits: ProjectLimits = DEFAULT_PROJECT_LIMITS,
  options?: { baselineBlockedAsContextChanged?: boolean },
): Promise<{
  preview: ChangePreview;
  treeSha256: string;
  baselineBlobs: BaselineBlob[];
}> {
  const checked = await inspectCopyFiles(project, limits, true, {
    captureBaselineBlobs: true,
    baselineBlockedAsContextChanged: options?.baselineBlockedAsContextChanged,
  });
  const treeSha256 = computeTreeSha256(checked);
  const baselineBlobs = checked.baselineBlobs ?? [];
  const auxPaths = managedAuxiliarySet(project);

  const baselineByPath = new Map(baselineBlobs.map(entry => [entry.path, entry]));
  const nonAuxRecords: Array<[string, PreflightRecord]> = [];
  for (const [relative, record] of checked.records) {
    if (!auxPaths.has(relative)) nonAuxRecords.push([relative, record]);
  }

  let unchanged = nonAuxRecords.length === baselineByPath.size;
  if (unchanged) {
    for (const [relative, record] of nonAuxRecords) {
      const baselineEntry = baselineByPath.get(relative);
      if (!baselineEntry || baselineEntry.sha256 !== record.sha256) {
        unchanged = false;
        break;
      }
    }
  }
  if (unchanged && process.platform !== 'win32') {
    for (const [relative] of nonAuxRecords) {
      let st;
      try {
        st = await lstat(await checkedPath(project.copyDirectory, relative, true));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new BridgeError('CONTEXT_CHANGED', 'Copy changed during archive capture: ' + relative);
        }
        throw error;
      }
      const baselineEntry = baselineByPath.get(relative)!;
      if (((st.mode & 0o100) !== 0) !== (baselineEntry.mode === 0o755)) {
        unchanged = false;
        break;
      }
    }
  }

  if (unchanged) {
    await verifyManagedCopy(project);
    const expectedNonAux = new Map(nonAuxRecords);
    const expectedDirs = ancestorDirectories([...expectedNonAux.keys(), ...auxPaths]);
    const seenNonAux = new Set<string>();
    const walkVerify = async (dir: string, prefix: string): Promise<boolean> => {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) {
          if (expectedDirs.has(relative) || expectedNonAux.has(relative) || auxPaths.has(relative)) {
            throw new BridgeError('CONTEXT_CHANGED', 'Copy changed during archive capture (unsafe entry): ' + relative);
          }
          return false;
        }
        if (entry.isDirectory()) {
          if (!expectedDirs.has(relative)) return false;
          if (!await walkVerify(full, relative)) return false;
          continue;
        }
        if (auxPaths.has(relative)) continue;
        const expected = expectedNonAux.get(relative);
        if (!expected) return false;
        seenNonAux.add(relative);
        const st = await lstat(full);
        if (
          st.isSymbolicLink() ||
          !st.isFile() ||
          st.size !== expected.size ||
          (expected.ino !== 0 && st.ino !== expected.ino) ||
          (expected.dev !== 0 && st.dev !== expected.dev) ||
          st.mtimeMs !== expected.mtimeMs
        ) {
          throw new BridgeError('CONTEXT_CHANGED', 'Copy changed during archive capture: ' + relative);
        }
        if (process.platform !== 'win32') {
          const baselineEntry = baselineByPath.get(relative)!;
          if (((st.mode & 0o100) !== 0) !== (baselineEntry.mode === 0o755)) {
            throw new BridgeError('CONTEXT_CHANGED', 'Copy mode changed during archive capture: ' + relative);
          }
        }
        const actualSha = await sha256File(full);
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
          throw new BridgeError('CONTEXT_CHANGED', 'Copy changed during archive capture: ' + relative);
        }
      }
      return true;
    };
    let cleanWalk: boolean;
    try {
      cleanWalk = await walkVerify(project.copyDirectory, '');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new BridgeError('CONTEXT_CHANGED', 'Copy changed during archive capture');
      }
      throw error;
    }
    if (cleanWalk) {
      if (seenNonAux.size !== expectedNonAux.size) {
        throw new BridgeError('CONTEXT_CHANGED', 'Copy changed during archive capture (missing file)');
      }
      const head = await readBaselineHeadInfo(project);
      if (head.pinnedCommit !== checked.baselineCommit || head.pinnedTree !== checked.baselineTree) {
        throw new BridgeError('CONTEXT_CHANGED', 'Copy baseline changed during archive capture');
      }
      return {
        preview: {
          files: [],
          fileSummaries: [],
          summary: { filesChanged: 0, added: 0, modified: 0, deleted: 0, insertions: 0, deletions: 0, binaryFiles: 0 },
          patch: '',
          sha256: createHash('sha256').update('').digest('hex'),
          sourceDirectory: project.sourceDirectory,
          copyDirectory: project.copyDirectory,
        },
        treeSha256,
        baselineBlobs,
      };
    }
  }

  const preview = await previewFromCheckedCopy(project, limits, checked, options);
  return { preview, treeSha256, baselineBlobs };
}

function readOnlyEntryIdentity(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.mode}:${stat.nlink}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

export async function snapshotReadOnlyCopy(
  project: ProjectCopy, baseline: ReadonlyMap<string, string>, limits: ProjectLimits, before?: ReadonlyMap<string, string>,
): Promise<Map<string, string>> {
  try {
    await verifyManagedCopy(project);
    const expected = new Map(baseline);
    for (const skill of project.providedSkills ?? []) {
      for (const file of skill.files) expected.set(file.path, file.sha256);
    }
    // Only the fixed guard is installed outside the copy's payload budget.
    const fixedGuardBytes = new Map<string, bigint>();
    if (project.executionPolicy) {
      for (const file of project.executionPolicy.files) expected.set(file.path, file.sha256);
    } else {
      for (const file of buildAgentGuardFiles(project.copyDirectory, await realpath(project.copyDirectory), 'read-only')) {
        expected.set(file.path, createHash('sha256').update(file.content, 'utf8').digest('hex'));
        fixedGuardBytes.set(file.path, BigInt(Buffer.byteLength(file.content, 'utf8')));
      }
    }
    const expectedDirs = ancestorDirectories(expected.keys());
    const snapshot = new Map<string, string>();
    let remainingBytes = BigInt(limits.maxCopyBytes);
    if (expected.size - fixedGuardBytes.size > limits.maxCopyFiles) throw new BridgeError('COPY_LIMIT_EXCEEDED', 'Read-only copy exceeds configured file limit');
    const changed = (relative: string) => new BridgeError('READ_ONLY_VIOLATION', 'Read-only task changed the copy: ' + (relative || '.'));
    async function visit(full: string, relative: string): Promise<void> {
      const stat = await lstat(full, { bigint: true });
      const identity = readOnlyEntryIdentity(stat);
      const matchesBefore = !before || identity === before.get(relative);
      if (stat.isDirectory() && (!relative || expectedDirs.has(relative))) {
        for await (const { name } of await opendir(full)) {
          await visit(path.join(full, name), relative ? `${relative}/${name}` : name);
        }
      } else {
        const expectedSha = expected.get(relative);
        if (!stat.isFile() || stat.nlink !== 1n || !expectedSha || !matchesBefore) throw changed(relative);
        const guardSize = fixedGuardBytes.get(relative);
        if (guardSize !== undefined) {
          if (stat.size !== guardSize) throw changed(relative);
        } else {
          remainingBytes -= stat.size;
          if (remainingBytes < 0n) throw new BridgeError('COPY_LIMIT_EXCEEDED', 'Read-only copy exceeds configured byte limit');
        }
        await checkedPath(project.copyDirectory, relative, true);
        const handle = await open(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        try {
          if (readOnlyEntryIdentity(await handle.stat({ bigint: true })) !== identity) throw changed(relative);
          const hash = createHash('sha256');
          if (stat.size > 0n) {
            for await (const chunk of handle.createReadStream({ autoClose: false, start: 0, end: Number(stat.size) - 1 })) hash.update(chunk);
          }
          if (hash.digest('hex') !== expectedSha) throw changed(relative);
        } finally { await handle.close(); }
      }
      if (!matchesBefore || readOnlyEntryIdentity(await lstat(full, { bigint: true })) !== identity) throw changed(relative);
      snapshot.set(relative, identity);
    }
    await visit(project.copyDirectory, '');
    for (const relative of expected.keys()) {
      if (!snapshot.has(relative)) throw new BridgeError('READ_ONLY_VIOLATION', 'Read-only task deleted: ' + relative);
    }
    return snapshot;
  } catch (error) {
    const code = error instanceof BridgeError ? error.code : (error as NodeJS.ErrnoException)?.code;
    if (before && (code === 'ENOENT' || code === 'COPY_MISSING' || code === 'UNSAFE_PROJECT_PATH')) {
      throw new BridgeError('READ_ONLY_VIOLATION', 'Read-only task removed or replaced part of the copy');
    }
    if (error instanceof BridgeError) throw error;
    throw new BridgeError('READ_ONLY_COPY_UNVERIFIED', 'Could not verify the read-only copy' + (code ? ` (${code})` : ''));
  }
}

export async function verifyReadOnlyCopy(
  project: ProjectCopy, baseline: ReadonlyMap<string, string> = project.baseline,
  before?: ReadonlyMap<string, string>, limits: ProjectLimits = DEFAULT_PROJECT_LIMITS,
): Promise<void> {
  await snapshotReadOnlyCopy(project, baseline, limits, before);
}

export function extractFilePatch(preview: ChangePreview, file: string): string {
  const index = preview.files.findIndex(change => change.path === file);
  if (index < 0) return '';
  // Both outputs come from the same Git diff and preserve its file order.
  // Match section boundaries rather than decoding Git's quoted path syntax.
  const boundaries = [...preview.patch.matchAll(/^diff --git /gm)].map(match => match.index);
  if (boundaries.length !== preview.files.length) {
    throw new BridgeError('GIT_OPERATION_FAILED', 'Patch sections do not match the verified file list');
  }
  return preview.patch.slice(boundaries[index], boundaries[index + 1] ?? preview.patch.length);
}

export async function readProjectPatch(
  project: ProjectCopy, relative: string, limits: ProjectLimits = DEFAULT_PROJECT_LIMITS, expectedSha256?: string
): Promise<string> {
  // A hash-bound selection must match a path already validated by the preview.
  const file = expectedSha256 === undefined ? validRelative(relative) : relative.replaceAll('\\', '/');
  const preview = await previewProjectCopy(project, limits);
  if (expectedSha256 !== undefined && preview.sha256 !== expectedSha256) throw new BridgeError('REVIEW_CHANGED', 'The patch changed; preview again before reading');
  if (expectedSha256 !== undefined && !preview.files.some(change => change.path === file)) {
    throw new BridgeError('INVALID_PATCH_PATH', 'Select a changed path from the preview');
  }
  return extractFilePatch(preview, file);
}

// Every eligible file the CLI may edit, including files added by earlier runs, without the bridge's managed files.
export async function editableCopyFiles(project: ProjectCopy, limits: ProjectLimits): Promise<string[]> {
  const checked = await inspectCopyFiles(project, limits, false);
  const auxPaths = managedAuxiliarySet(project);
  return checked.eligible.filter(file => !auxPaths.has(file));
}

export async function snapshotCopyFiles(project: ProjectCopy, limits: ProjectLimits): Promise<Map<string, string>> {
  const checked = await inspectCopyFiles(project, limits, false);
  return new Map(checked.eligible.map(file => [file, checked.records.get(file)!.sha256]));
}

function makeTemporaryProjectDirectories(): Pick<ProjectCopy, 'copyDirectory' | 'gitDirectory'> {
  const temp = realpathSync(os.tmpdir());
  const copyDirectory = makeOwnedTempDirectory(path.join(temp, 'black-gravity-copy-'));
  try {
    return { copyDirectory, gitDirectory: makeOwnedTempDirectory(path.join(temp, 'black-gravity-baseline-')) };
  } catch (error) {
    rmSync(copyDirectory, { recursive: true, force: true });
    removeTempDirectoryOwner(copyDirectory);
    throw error;
  }
}

export async function forkProjectCopy(project: ProjectCopy, limits: ProjectLimits): Promise<ProjectCopy> {
  const preflight = await inspectCopyFiles(project, limits, false);
  const auxPaths = managedAuxiliarySet(project);
  const { copyDirectory, gitDirectory } = makeTemporaryProjectDirectories();
  const fork: ProjectCopy = {
    ...project,
    executionPolicy: undefined,
    executionStateDirectory: undefined,
    copyDirectory,
    gitDirectory,
    baseline: new Map(project.baseline),
    includedFiles: [],
    blockedFiles: preflight.blocked,
  };
  try {
    const tempBaselineDir = makeOwnedTempDirectory(path.join(os.tmpdir(), 'black-gravity-worktree-'));
    try {
      const budget = { remainingBytes: limits.maxCopyBytes };
      for (const relative of preflight.eligible) {
        let source: string;
        try { source = await checkedPath(project.copyDirectory, relative, true); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }

        if (fork.includedFiles.length >= limits.maxCopyFiles) {
          throw new BridgeError('COPY_LIMIT_EXCEEDED', 'Context copy exceeds configured limits');
        }

        const target = path.join(copyDirectory, ...validRelative(relative).split('/'));
        const record = preflight.records.get(relative);
        await copyVerifiedFile(source, target, relative, record, budget, 'CONTEXT_CHANGED', project.copyDirectory);
        if (!auxPaths.has(relative)) {
          fork.includedFiles.push(relative);
        }
      }

      const pinnedCommit = preflight.baselineCommit;
      const objectFormat = preflight.baselineObjectFormat;
      const pinnedTree = preflight.baselineTree;

      // 3. Restore pinned commit into owned private temporary baseline worktree
      await copyGit(project, [
        '--git-dir=' + project.gitDirectory,
        '--work-tree=' + tempBaselineDir,
        'restore',
        '--source=' + pinnedCommit,
        '--worktree',
        '--',
        '.'
      ]);

      // 4. Initialize fork private bare repo with same object format (inherits supported ref-format from env)
      await copyGit(fork, [
        '-c', 'init.templateDir=',
        'init',
        '--bare',
        '--object-format=' + objectFormat,
        '--quiet',
        gitDirectory
      ]);
      await treatFilesAsBytes(gitDirectory);

      // 5. Stage private baseline worktree and commit with fixed identity
      const forkBaselineScope = ['--git-dir=' + gitDirectory, '--work-tree=' + tempBaselineDir];
      await copyGit(fork, [...forkBaselineScope, 'add', '-A', '-f', '--', '.']);
      await copyGit(fork, [
        ...forkBaselineScope,
        '-c', 'user.name=Bridge Snapshot',
        '-c', 'user.email=bridge@invalid.local',
        'commit', '--quiet', '--allow-empty', '-m', 'baseline'
      ]);

      // 6. Prove its tree equals pinned source tree
      const forkTree = (await copyGit(fork, ['--git-dir=' + gitDirectory, 'rev-parse', '--verify', 'HEAD^{tree}'])).toString('utf8').trim();
      if (forkTree !== pinnedTree) {
        throw new BridgeError('GIT_OPERATION_FAILED', `Fork baseline tree (${forkTree}) does not match source pinned tree (${pinnedTree})`);
      }

      // 7. Read baseline tree into fork worktree index
      await copyGit(fork, ['--git-dir=' + gitDirectory, '--work-tree=' + copyDirectory, 'read-tree', 'HEAD']);
      await fingerprintProjectCopy(fork, limits);
      const finalHead = (await copyGit(project, ['--git-dir=' + project.gitDirectory, 'rev-parse', '--verify', 'HEAD^{commit}'])).toString('utf8').trim();
      if (finalHead !== pinnedCommit) throw new BridgeError('CONTEXT_CHANGED', 'Source baseline HEAD changed during fork');
      return fork;
    } finally {
      const root = await realpath(os.tmpdir());
      const info = await lstat(tempBaselineDir);
      const absolute = await realpath(tempBaselineDir);
      if (info.isSymbolicLink() || !info.isDirectory() || path.relative(root, path.dirname(absolute)) !== '' || !path.basename(absolute).startsWith('black-gravity-worktree-')) {
        throw new BridgeError('UNSAFE_PROJECT_PATH', 'Private baseline worktree was replaced or escaped temporary storage');
      }
      await rm(absolute, { recursive: true, force: true });
      removeTempDirectoryOwner(absolute);
    }
  } catch (error) {
    await discardProjectCopy(fork);
    throw error;
  }
}

export async function fingerprintProjectCopy(project: ProjectCopy, limits: ProjectLimits = DEFAULT_PROJECT_LIMITS): Promise<string> {
  const checked = await inspectCopyFiles(project, limits, false);
  return computeTreeSha256(checked);
}

interface FileImage { bytes: Buffer; mode: number }

async function readIfPresent(file: string): Promise<Buffer | undefined> {
  try { return await readFile(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

// checkedPath stops at the first missing component; an addition below it goes to the full path once the ancestors are checked.
async function sourcePath(project: ProjectCopy, relative: string): Promise<string> {
  await checkedPath(project.sourceDirectory, relative, false);
  return path.join(project.sourceDirectory, ...relative.split('/'));
}

// The original's permissions stay; only a mode change written in the file's patch sets or clears its executable bits.
function integratedMode(original: number, filePatch: string): number {
  const changed = /^new mode (\d+)$/m.exec(filePatch)?.[1];
  if (changed === undefined) return original;
  return changed === '100755' ? original | ((original & 0o444) >> 2) : original & ~0o111;
}

// A line that changed only its ending counts as changed when its ending is part of the line and as unchanged when it is not.
async function lineEndingOnlyChanges(project: ProjectCopy, area: string, before: string, after: string): Promise<boolean> {
  const directory = path.join(area, 'lines');
  await mkdir(directory, { recursive: true });
  const rendered = [renderLines(before), renderLines(after)];
  const numstat = async (key: 'withEndings' | 'withoutEndings') => {
    await writeFile(path.join(directory, 'before'), rendered[0]![key]);
    await writeFile(path.join(directory, 'after'), rendered[1]![key]);
    return (await managedGit(project, directory, ['--git-dir=' + project.gitDirectory, 'diff', '--no-index', '--no-ext-diff', '--no-textconv',
      '--numstat', '--minimal', '--', 'before', 'after'], undefined, [0, 1])).toString('utf8').split('\t', 2).join('\t');
  };
  return await numstat('withEndings') !== await numstat('withoutEndings');
}

// Applies the patch to copies of the affected originals in a private area, with no line ending conversion, and checks each
// result against the original it would replace. Nothing in the original is touched here.
async function applyInPrivateArea(project: ProjectCopy, preview: ChangePreview, before: ReadonlyMap<string, FileImage | undefined>):
Promise<{ after: Map<string, FileImage>; restoredByteOrderMarks: string[] }> {
  const area = await mkdtemp(path.join(project.gitDirectory, 'verified-worktree-'));
  const identity = await lstat(area);
  try {
    const worktree = path.join(area, 'after');
    await mkdir(worktree);
    for (const [relative, original] of before) {
      if (!original) continue;
      const target = path.join(worktree, ...relative.split('/'));
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, original.bytes, { flag: 'wx' });
    }
    await managedGit(project, worktree, ['-c', 'core.autocrlf=false', '--git-dir=' + project.gitDirectory, '--work-tree=' + worktree,
      'apply', '--binary', '--whitespace=nowarn', '-'], Buffer.from(preview.patch, 'utf8'), [0]);
    const after = new Map<string, FileImage>();
    const restoredByteOrderMarks: string[] = [];
    const problems: string[] = [];
    for (const file of preview.files) {
      if (file.status === 'D') continue;
      const target = path.join(worktree, ...file.path.split('/'));
      const stat = await lstat(target);
      const original = before.get(file.path);
      if (!original) {
        after.set(file.path, { bytes: await readFile(target), mode: stat.mode });
        continue;
      }
      const checked = checkIntegratedText(original.bytes, await readFile(target));
      if (checked.bomRestored) {
        restoredByteOrderMarks.push(file.path);
        await writeFile(target, checked.content);
      }
      const problem = checked.problem ?? (checked.lines && await lineEndingOnlyChanges(project, area, ...checked.lines)
        ? 'line endings changed on lines that were not edited' : undefined);
      if (problem) problems.push(file.path + ': ' + problem);
      after.set(file.path, { bytes: checked.content, mode: integratedMode(original.mode, extractFilePatch(preview, file.path)) });
    }
    if (problems.length) {
      throw new BridgeError('LINE_ENDINGS_CHANGED', 'Integration refused and the original was not changed: ' + problems.join('; ') +
        '. Restore the line endings and BOM of these files in the copy, for example by resuming the task, and preview again, ' +
        'or apply the reviewed patch yourself without line ending conversion.');
    }
    return { after, restoredByteOrderMarks };
  } finally {
    try { await removeVerifiedWorktree(project, area, identity); }
    catch { await writeFenceMarker(project); throw new BridgeError('GIT_CLEANUP_UNVERIFIED', 'Could not remove the integration area; copy quarantined'); }
  }
}

// Each file is replaced atomically once it still holds its pre-image. A deleted file is only moved aside in its folder while
// files are written, so undoing the deletion puts back the same file with its own permissions. If a write fails, every file
// already written that still holds what was written gets its pre-image back before the error is reported.
async function writeIntegration(project: ProjectCopy, files: ChangePreview['files'], before: ReadonlyMap<string, FileImage | undefined>,
  after: ReadonlyMap<string, FileImage>): Promise<string[]> {
  const root = await realpath(project.sourceDirectory);
  const written: ChangePreview['files'] = [];
  const movedAside = new Map<string, string>();
  const relativeToSource = (file: string) => path.relative(project.sourceDirectory, file).split(path.sep).join('/');
  try {
    for (const file of files) {
      const target = await sourcePath(project, file.path);
      const original = before.get(file.path);
      const current = await readIfPresent(target);
      if (original ? !current?.equals(original.bytes) : current !== undefined) {
        throw new BridgeError('SOURCE_CHANGED', 'Source changed during integration: ' + file.path);
      }
      if (file.status === 'D') {
        const aside = path.join(path.dirname(target), '.' + randomUUID() + '.deleted');
        await rename(target, aside);
        movedAside.set(file.path, aside);
      } else {
        await mkdir(path.dirname(target), { recursive: true });
        await replaceInsideRoot(root, target, after.get(file.path)!.bytes, after.get(file.path)!.mode);
      }
      written.push(file);
    }
  } catch (error) {
    if (!written.length && error instanceof BridgeError) throw error;
    const unrestored: string[] = [];
    for (const file of written.reverse()) {
      const aside = movedAside.get(file.path);
      try {
        const target = await sourcePath(project, file.path);
        if (aside) {
          // link refuses a path that exists, so a file created there meanwhile is never replaced; the moved-aside file then stays.
          if (!await link(aside, target).then(() => true, () => false)) { unrestored.push(file.path + ' (kept as ' + relativeToSource(aside) + ')'); continue; }
          await unlink(aside).catch(() => { unrestored.push(relativeToSource(aside) + ' (a second name of ' + file.path + ')'); });
          continue;
        }
        if (!(await readIfPresent(target))?.equals(after.get(file.path)!.bytes)) { unrestored.push(file.path); continue; }
        const original = before.get(file.path);
        if (original) await replaceInsideRoot(root, target, original.bytes, original.mode);
        else await unlink(target);
      } catch { unrestored.push(aside ? file.path + ' (kept as ' + relativeToSource(aside) + ')' : file.path); }
    }
    const cause = error instanceof BridgeError ? error.code : (error as NodeJS.ErrnoException).code ?? 'write error';
    throw new BridgeError('INTEGRATION_FAILED', 'Integration stopped before it finished (' + cause + '); ' + (unrestored.length
      ? 'these files could not get their previous bytes back: ' + unrestored.join(', ')
      : 'the files already written got their previous bytes back, so the original is as it was'));
  }
  // Every file is written, so the integration is complete; a moved-aside file that cannot be removed is reported, not undone.
  const leftovers: string[] = [];
  for (const aside of movedAside.values()) await unlink(aside).catch(() => { leftovers.push(relativeToSource(aside)); });
  return leftovers;
}

// The original changes only after the whole patch was applied and checked elsewhere. A crash of this process while files
// are being written is not recovered here.
export async function integrateProjectCopy(project: ProjectCopy, expectedSha256: string, limits: ProjectLimits = DEFAULT_PROJECT_LIMITS):
Promise<ChangePreview & { restoredByteOrderMarks?: string[]; leftoverFiles?: string[] }> {
  const preview = await previewProjectCopy(project, limits);
  if (!preview.files.length) throw new BridgeError('NO_CHANGES', 'The isolated copy has no changes');
  if (preview.sha256 !== expectedSha256) throw new BridgeError('REVIEW_CHANGED', 'The copy changed after review; preview it again');
  const before = new Map<string, FileImage | undefined>();
  for (const file of preview.files) {
    const source = await sourcePath(project, file.path);
    const expected = project.baseline.get(file.path);
    if (expected) {
      const bytes = await readFile(source).catch(() => undefined);
      if (!bytes || createHash('sha256').update(bytes).digest('hex') !== expected) throw new BridgeError('SOURCE_CHANGED', 'Source changed since copy: ' + file.path);
      before.set(file.path, { bytes, mode: (await lstat(source)).mode });
    } else {
      try { await lstat(source); throw new BridgeError('SOURCE_CHANGED', 'Source already has: ' + file.path); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      before.set(file.path, undefined);
    }
  }
  const { after, restoredByteOrderMarks } = await applyInPrivateArea(project, preview, before);
  const leftoverFiles = await writeIntegration(project, preview.files, before, after);
  return { ...preview, ...(restoredByteOrderMarks.length ? { restoredByteOrderMarks } : {}), ...(leftoverFiles.length ? { leftoverFiles } : {}) };
}
