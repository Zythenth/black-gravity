import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, opendirSync,
  readSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { isGeminiConfigSegment } from './agent-config.js';
import type { CliAdapter } from './cli-adapter.js';
import { computeProjectId } from './project-memory.js';
import { BridgeError } from './types.js';
import { assertNoLinkAncestrySync, copyIdentity, legacyWorkspaceCopyPath, type CanonicalWorkspacePaths } from './workspace-paths.js';

export function validAgyProjectName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && value === value.trim() &&
    !/[\\/\p{Cc}]/u.test(value) && value !== '.' && value !== '..';
}

export function selectableAgyProjectName(value: unknown): value is string {
  return validAgyProjectName(value) && !value.startsWith('-') && value.toLowerCase() !== 'default-cli-project';
}

export const agyProjectBindingSchema = z.object({
  id: z.string().refine(validAgyProjectName),
  name: z.string().refine(selectableAgyProjectName),
  folderUri: z.string().min(1).max(32768),
  automatic: z.literal(true).optional(),
}).strict();
export type AgyProjectBinding = z.infer<typeof agyProjectBindingSchema>;

function parseAgyVersion(version: string | undefined) {
  const match = version?.trim().match(/^(?:\S+\s+(?:version\s+)?)?v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\w.-]+))?(?:\+[\w.-]+)?$/i);
  if (!match) return undefined;
  const [major, minor, patch] = match.slice(1, 4).map(Number);
  if (![major, minor, patch].every(Number.isSafeInteger)) return undefined;
  return { managed: major! > 1 || (major === 1 && (minor! > 5 ||
    (minor === 5 && (patch! > 0 || !match[4])))) };
}

export function isManagedAgyProjectContract(cli: CliAdapter, hasExistingBinding: boolean, hasConfiguredProject: boolean): boolean {
  if (hasExistingBinding || hasConfiguredProject || cli.supportsProjectFlag()) return true;
  const version = cli.getDiscovery()?.version;
  return parseAgyVersion(version)?.managed ?? Boolean(version?.trim());
}

export function supportsManagedAgyProjects(cli: CliAdapter): boolean {
  return cli.supportsProjectFlag() && parseAgyVersion(cli.getDiscovery()?.version)?.managed === true;
}

type JsonObject = Record<string, unknown>;
interface RegistryRecord { id: string; name: string | undefined; raw: JsonObject; file: string }
const isObject = (value: unknown): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value);
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const unverified = (message: string) => new BridgeError('AGY_PROJECT_UNVERIFIED', message);
const replaced = () => new BridgeError('AGY_PROJECT_REPLACED', 'The pinned Antigravity project identity or folder has changed.');
const unsupportedSettings = () => new BridgeError('AGY_PROJECT_SETTINGS_UNSUPPORTED',
  'The Antigravity project must contain exactly one local folder and no custom settings, permissions, grants, or extra fields.');

class MetadataReadError extends Error {
  constructor(readonly rule: 'unsafe-file' | 'file-size-limit' | 'file-changed' | 'duplicate-json-key' | 'invalid-json') {
    super(rule);
  }
}

function assertUniqueJsonKeys(text: string): void {
  const stack: (Set<string> | null)[] = [];
  // Consume strings as single tokens; the final JSON.parse checks syntax.
  for (const token of text.matchAll(/("[^"\\]*(?:\\[\s\S][^"\\]*)*")\s*(:)?|[{}\[\]]/g)) {
    if (token[0] === '{') stack.push(new Set());
    else if (token[0] === '[') stack.push(null);
    else if (token[0] === '}' || token[0] === ']') stack.pop();
    else if (token[1] && token[2]) {
      const keys = stack.at(-1);
      if (!keys) continue;
      const key: string = JSON.parse(token[1]);
      if (keys.has(key)) throw new MetadataReadError('duplicate-json-key');
      keys.add(key);
    }
  }
}

function readBoundedJson(file: string, limit: number): unknown {
  const before = lstatSync(file);
  if (!before.isFile() || before.nlink !== 1 || before.size < 2) throw new MetadataReadError('unsafe-file');
  if (before.size > limit) throw new MetadataReadError('file-size-limit');
  const flags = process.platform === 'win32' ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const fd = openSync(file, flags);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino ||
        opened.size !== before.size) throw new MetadataReadError('file-changed');
    const bytes = Buffer.alloc(opened.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    const after = lstatSync(file);
    if (size !== opened.size || !after.isFile() || after.nlink !== 1 || after.ino !== opened.ino ||
        after.dev !== opened.dev || after.size !== opened.size || after.mtimeMs !== before.mtimeMs ||
        after.ctimeMs !== before.ctimeMs) throw new MetadataReadError('file-changed');
    try {
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, size));
      assertUniqueJsonKeys(text);
      return JSON.parse(text);
    } catch (error) {
      if (error instanceof MetadataReadError) throw error;
      throw new MetadataReadError('invalid-json');
    }
  } finally {
    closeSync(fd);
  }
}

function safeRegistryBasename(file: string): boolean {
  return file.length > 0 && file.length <= 256 && !/[^A-Za-z0-9._ -]/.test(file);
}

function registryDiagnostic(rule: string, file?: string): string {
  const basename = file && safeRegistryBasename(file) ? ` (${file})` : '';
  return `Antigravity project registry refused: ${rule}${basename}.`;
}

class RegistryRefusal extends BridgeError {
  constructor(rule: string, file?: string, context?: BridgeError) {
    const diagnostic = registryDiagnostic(rule, file);
    super(context?.code ?? 'AGY_PROJECT_UNVERIFIED', context ? `${context.message} ${diagnostic}` : diagnostic);
  }
}

export function inspectAgyProjectsRegistry(directory: string, forCreation = false): RegistryRecord[] {
  // Inspect the registry and its config ancestors before opening any metadata.
  const parent = path.dirname(directory);
  try {
    assertNoLinkAncestrySync(directory, path.dirname(parent));
  } catch (error) {
    throw new RegistryRefusal(error instanceof BridgeError && error.code === 'UNSAFE_PROJECT_PATH'
      ? 'unsafe-registry-ancestry' : 'unreadable-registry');
  }
  let names: string[];
  try {
    if (!lstatSync(directory).isDirectory()) throw new RegistryRefusal('unsafe-registry-directory');
    names = readdirSync(directory);
  } catch (error) {
    if (isMissing(error)) return [];
    if (error instanceof RegistryRefusal) throw error;
    throw new RegistryRefusal('unreadable-registry');
  }
  const entries = names.filter(name => /\.json$/i.test(name));
  if (forCreation && entries.length !== names.length) {
    throw new RegistryRefusal('unexpected-registry-entry', names.find(name => !/\.json$/i.test(name) && safeRegistryBasename(name)));
  }
  const maxFiles = 1000;
  if (entries.length > maxFiles) {
    throw new RegistryRefusal('registry-file-limit', entries.find((file, index) => index >= maxFiles && safeRegistryBasename(file)));
  }
  const ids = new Set<string>();
  return entries.map(file => {
    let raw: unknown;
    try {
      raw = readBoundedJson(path.join(directory, file), 1024 * 1024);
    } catch (error) {
      throw new RegistryRefusal(error instanceof MetadataReadError ? error.rule : 'unreadable-file', file);
    }
    if (!isObject(raw) || !validAgyProjectName(raw.id)) throw new RegistryRefusal('invalid-project-id', file);
    if (file !== `${raw.id}.json`) throw new RegistryRefusal('filename-id-mismatch', file);
    const idKey = raw.id.toLowerCase();
    if (ids.has(idKey)) throw new RegistryRefusal('duplicate-project-id', file);
    if (forCreation) {
      const project = raw.projectResources;
      if (!isObject(project) || (Object.keys(project).length !== 0 &&
          (Object.keys(project).length !== 1 || !Array.isArray(project.resources) ||
            !project.resources.every((resource: unknown) => {
              if (!isObject(resource)) return false;
              const uri = Object.hasOwn(resource, 'gitFolder') ? gitResourceFolderUri(resource) : resource.folderUri;
              return typeof uri === 'string' && referencesResolvableFolder(uri);
            })))) throw new RegistryRefusal('unrecognized-project-resources', file);
    }
    ids.add(idKey);
    // App records with unselectable names still occupy their ID and any folders they reference.
    return { id: raw.id, name: validAgyProjectName(raw.name) ? raw.name : undefined, raw, file };
  });
}

export function assertNoCopyProjectConfig(copyDirectory: string, allowMissing = false): void {
  try {
    let stat;
    try { stat = lstatSync(copyDirectory); }
    catch (error) { if (allowMissing && isMissing(error)) return; throw error; }
    if (!stat.isDirectory()) throw new Error('Unsafe copy directory');
    const maxEntries = 25_000;
    const maxDepth = 128;
    let visited = 0;
    const pending = [{ directory: copyDirectory, depth: 0 }];
    while (pending.length) {
      const { directory, depth } = pending.pop()!;
      const handle = opendirSync(directory);
      try {
        for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
          if (++visited > maxEntries || depth + 1 > maxDepth) {
            throw unverified('The fixed copy exceeds the project configuration scan limits.');
          }
          if (isGeminiConfigSegment(entry.name)) {
            throw new BridgeError('AGENT_CONFIG_IN_COPY', 'The isolated copy contains protected .gemini configuration.');
          }
          if (entry.isDirectory()) pending.push({ directory: path.join(directory, entry.name), depth: depth + 1 });
        }
      } finally {
        handle.closeSync();
      }
    }
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw unverified('Could not inspect the fixed copy for protected project configuration.');
  }
}

function localFolderPath(value: unknown): string | undefined {
  // Check the original spelling too: URL normalizes localhost and empty query/fragment delimiters.
  if (typeof value !== 'string' || value.length > 32768 || /[?#\\\s\p{Cc}]/u.test(value)) return undefined;
  const windows = process.platform === 'win32';
  if (!/^file:\/\/\/(?!\/)/i.test(value) && !(windows && /^file:\/\/[A-Za-z]:\//i.test(value))) return undefined;
  try {
    const uri = new URL(value);
    if (uri.hostname !== '') return undefined;
    const folder = fileURLToPath(uri);
    if (!path.isAbsolute(folder) || folder.includes('\0')) return undefined;
    // URL normalization can expose a second leading slash; Windows must stay drive-rooted.
    if (windows ? /^[A-Za-z]:[\\/]/.test(folder) : !folder.startsWith('//')) return folder;
  } catch { /* not an absolute local file URI */ }
  return undefined;
}

function canonicalFolder(folder: string): string {
  // Admission can precede creation of the fixed copy. Resolve any existing prefix (including aliases).
  const suffix: string[] = [];
  for (let current = path.resolve(folder); ; current = path.dirname(current)) {
    try {
      return copyIdentity(path.join(realpathSync.native(current), ...suffix.reverse()));
    } catch (error) {
      if (!isMissing(error) || current === path.dirname(current)) throw error;
      suffix.push(path.basename(current));
    }
  }
}

function referencesResolvableFolder(folderUri: string): boolean {
  try {
    const uri = new URL(folderUri);
    if (uri.protocol !== 'file:') return false;
    if (uri.hostname && uri.hostname.toLowerCase() !== 'localhost') return uri.pathname.startsWith('/');
    canonicalFolder(fileURLToPath(uri));
    return true;
  } catch { return false; }
}

// Discovery counts Git-folder references, but managed selection only admits direct folders.
function gitResourceFolderUri(resource: JsonObject): string | undefined {
  const git = resource.gitFolder;
  if (Object.keys(resource).length === 1 && isObject(git) && Object.keys(git).length === 2 &&
      typeof git.defaultBranch === 'string' && git.defaultBranch.trim() && typeof git.folderUri === 'string') {
    return git.folderUri;
  }
  return undefined;
}

function referencesCopy(record: RegistryRecord, expected: string): boolean {
  const project = record.raw.projectResources;
  if (!isObject(project) || !Array.isArray(project.resources)) return false;
  return project.resources.some((resource: unknown) => {
    if (!isObject(resource)) return false;
    const folderUri = typeof resource.folderUri === 'string' ? resource.folderUri : gitResourceFolderUri(resource);
    if (folderUri === undefined) return false;
    try {
      const uri = new URL(folderUri);
      if (uri.protocol !== 'file:' || (uri.hostname !== '' && uri.hostname.toLowerCase() !== 'localhost')) return false;
      // Count aliases the CLI may resolve, even when that URI spelling would not be accepted on the target.
      const folder = fileURLToPath(uri);
      return copyIdentity(folder) === expected || canonicalFolder(folder) === expected;
    }
    catch { return false; } // An unusable unrelated folder is not a verified alias.
  });
}

export function validateManagedProjectRecord(record: RegistryRecord, expected: string, sourceDirectory: string, pinned?: AgyProjectBinding): AgyProjectBinding {
  if (!selectableAgyProjectName(record.name)) {
    throw new RegistryRefusal('unselectable-project-name', record.file,
      pinned ? replaced() : unverified('The Antigravity project name is not selectable.'));
  }
  for (const [key, value] of Object.entries(record.raw)) {
    if (key === 'id' || key === 'name' || key === 'projectResources') continue;
    if (!['settings', 'permissions', 'grants', 'permissionGrants'].includes(key)) {
      throw new RegistryRefusal('unexpected-project-field', record.file, unsupportedSettings());
    }
    if (!(Array.isArray(value) ? value.length === 0 : isObject(value) && Object.keys(value).length === 0)) {
      throw new RegistryRefusal('unsupported-project-settings', record.file, unsupportedSettings());
    }
  }
  const project = record.raw.projectResources;
  if (!isObject(project) || Object.keys(project).length !== 1 || !Array.isArray(project.resources) || project.resources.length !== 1) {
    throw new RegistryRefusal('expected-single-project-resource', record.file, unsupportedSettings());
  }
  const resource: unknown = project.resources[0];
  if (!isObject(resource) || Object.keys(resource).length !== 1 || !Object.hasOwn(resource, 'folderUri')) {
    throw new RegistryRefusal('expected-direct-folder-resource', record.file, unsupportedSettings());
  }
  if (pinned && resource.folderUri !== pinned.folderUri) {
    throw new RegistryRefusal('pinned-project-folder-uri-changed', record.file, replaced());
  }
  const folder = localFolderPath(resource.folderUri);
  if (!folder) throw new RegistryRefusal('invalid-project-folder-uri', record.file, unsupportedSettings());
  let canonical: string;
  try { canonical = canonicalFolder(folder); }
  catch {
    throw new RegistryRefusal('unresolvable-project-folder', record.file,
      pinned ? replaced() : unverified('The Antigravity project folder cannot be resolved.'));
  }
  const relative = path.relative(copyIdentity(sourceDirectory), canonical);
  const insideSource = !relative || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  if (canonical !== expected || insideSource) {
    throw new RegistryRefusal(insideSource ? 'project-folder-in-source' : 'project-folder-mismatch', record.file,
      pinned ? replaced() : unverified('The Antigravity project must point exclusively to the fixed copy, not the source repository.'));
  }
  return { id: record.id, name: record.name, folderUri: resource.folderUri as string,
    ...(pinned?.automatic ? { automatic: true as const } : {}) };
}

export class AgyProjectStore {
  private readonly directory: string;
  private readonly file: string;

  constructor(stateDirectory: string, sourceDirectory: string) {
    this.directory = path.join(stateDirectory, 'agy-projects');
    this.file = path.join(this.directory, `${computeProjectId(copyIdentity(sourceDirectory))}.json`);
  }

  read(): AgyProjectBinding | undefined {
    try {
      assertNoLinkAncestrySync(this.file);
      return agyProjectBindingSchema.parse(readBoundedJson(this.file, 64 * 1024));
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw unverified('The private Antigravity project binding is unsafe or unreadable.');
    }
  }

  persist(binding: AgyProjectBinding, previous?: AgyProjectBinding): void {
    const current = this.read();
    if (current && sameBinding(current, binding)) return;
    if (current ? !previous || !sameBinding(current, previous) : previous) throw replaced();
    const temp = `${this.file}.${randomUUID()}.tmp`;
    try {
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      writeFileSync(temp, JSON.stringify(binding) + '\n', { flag: 'wx', mode: 0o600, flush: true });
      renameSync(temp, this.file);
    } finally {
      rmSync(temp, { force: true });
    }
  }
}

function sameBinding(a: AgyProjectBinding, b: AgyProjectBinding): boolean {
  return sameProject(a, b) && a.automatic === b.automatic;
}

function sameProject(a: AgyProjectBinding, b: AgyProjectBinding): boolean {
  return a.id === b.id && a.name === b.name && a.folderUri === b.folderUri;
}

interface ProjectCheck {
  registryDirectory: string;
  workspace: CanonicalWorkspacePaths;
  sourceDirectory: string;
  configuredName?: string;
  binding?: AgyProjectBinding;
  copyConfigCheck?: 'if-present' | 'skip';
}

function registrationGuide({ workspace, sourceDirectory }: ProjectCheck, name?: string): string {
  return `In interactive agy, use /projects to register ${name ? `project "${name}"` : 'a project with a unique name'} pointing exclusively to "${workspace.copyDirectory}" (no extra folders or custom settings), then set BRIDGE_AGY_PROJECTS to map "${sourceDirectory}" to that exact project name.`;
}

function creationRequired(check: ProjectCheck, reason: string): BridgeError {
  return new BridgeError('AGY_PROJECT_REQUIRED', `${reason} ${registrationGuide(check)}`);
}

function checkCopy({ workspace, copyConfigCheck }: ProjectCheck): void {
  const { copyDirectory, stateDirectory } = workspace;
  try { assertNoLinkAncestrySync(copyDirectory, stateDirectory); }
  catch { throw unverified('The fixed copy path has unsafe ancestry.'); }
  if (copyConfigCheck !== 'skip') assertNoCopyProjectConfig(copyDirectory, copyConfigCheck === 'if-present');
  const legacy = legacyWorkspaceCopyPath(copyDirectory);
  if (copyConfigCheck === 'if-present') {
    try { assertNoLinkAncestrySync(legacy, stateDirectory); }
    catch { throw unverified('The legacy fixed copy path has unsafe ancestry.'); }
    assertNoCopyProjectConfig(legacy, true);
  }
}

function legacyPinMatches(old: AgyProjectBinding, current: AgyProjectBinding, workspace: CanonicalWorkspacePaths): boolean {
  if (old.automatic || current.automatic || old.id !== current.id || old.name !== current.name) return false;
  const from = localFolderPath(old.folderUri);
  const to = localFolderPath(current.folderUri);
  return from !== undefined && to !== undefined &&
    copyIdentity(from) === copyIdentity(legacyWorkspaceCopyPath(workspace.copyDirectory)) &&
    copyIdentity(to) === copyIdentity(workspace.copyDirectory);
}

function verifyProject(check: ProjectCheck, records?: RegistryRecord[]): AgyProjectBinding {
  const { workspace, sourceDirectory, configuredName, binding } = check;
  const expected = copyIdentity(workspace.copyDirectory);
  if (binding && configuredName !== undefined && binding.name !== configuredName) throw replaced();
  const targetName = (binding?.name ?? configuredName)!;
  records ??= binding?.automatic && configuredName === undefined
    ? creationRegistry(check) : inspectAgyProjectsRegistry(check.registryDirectory);
  const targetKey = targetName.toLowerCase();
  const names = records.filter(record => record.name?.toLowerCase() === targetKey);
  const ambiguous = (rule: string, offender: RegistryRecord) => new RegistryRefusal(rule, offender.file,
    new BridgeError('AGY_PROJECT_AMBIGUOUS', 'Antigravity project selection is ambiguous by name, ID, or fixed copy.'));
  const record = binding ? records.find(candidate => candidate.id === binding.id)
    : names.find(candidate => candidate.name === targetName) ?? names[0];
  if (names.length > 1) throw ambiguous('project-name-conflict', names.find(candidate => candidate !== record)!);
  const idConflict = records.find(candidate => candidate !== record && candidate.id.toLowerCase() === targetKey);
  if (idConflict) throw ambiguous('project-id-conflict', idConflict);
  if (!record) {
    const changedId = names[0] ?? (binding && records.find(candidate => candidate.id.toLowerCase() === binding.id.toLowerCase()));
    if (changedId) throw new RegistryRefusal('pinned-project-id-changed', changedId.file, replaced());
    const folderConflict = records.find(candidate => referencesCopy(candidate, expected));
    if (folderConflict) throw binding ? new RegistryRefusal('fixed-copy-conflict', folderConflict.file, replaced())
      : ambiguous('fixed-copy-conflict', folderConflict);
    throw new BridgeError('AGY_PROJECT_MISSING', `${binding ? 'The pinned Antigravity project is missing. A replacement cannot continue this binding. ' : ''}${registrationGuide(check, targetName)}`);
  }
  if (record.name !== targetName) throw binding ? new RegistryRefusal('pinned-project-name-changed', record.file, replaced())
    : ambiguous('project-name-mismatch', record);
  const resource = record.raw.projectResources;
  const entry: unknown = isObject(resource) && Array.isArray(resource.resources) ? resource.resources[0] : undefined;
  const folder = isObject(entry) ? entry.folderUri : undefined;
  const legacy = copyIdentity(legacyWorkspaceCopyPath(workspace.copyDirectory));
  const resolved = localFolderPath(folder);
  if (resolved && copyIdentity(resolved) === legacy) {
    throw new RegistryRefusal('legacy-project-folder', record.file,
      new BridgeError(binding ? 'AGY_PROJECT_REPLACED' : 'AGY_PROJECT_UNVERIFIED',
        `The Antigravity project still points at the old fixed copy. Use interactive agy /projects to move the existing project to "${workspace.copyDirectory}" without changing its identity.`));
  }
  const upgrading = binding && typeof folder === 'string' && legacyPinMatches(binding, { ...binding, folderUri: folder }, workspace);
  const verified = validateManagedProjectRecord(record, expected, sourceDirectory, upgrading ? undefined : binding);
  const folderConflict = records.find(candidate => candidate !== record && referencesCopy(candidate, expected));
  if (folderConflict) throw ambiguous('fixed-copy-conflict', folderConflict);
  return verified;
}

export type AgyProjectLaunch = { mode: 'reuse'; name: string } | { mode: 'create' };

type ProjectPlan =
  | { mode: 'reuse'; binding: AgyProjectBinding; previous?: AgyProjectBinding }
  | { mode: 'create'; name: string; priorIds: ReadonlySet<string>; previous?: AgyProjectBinding };

function creationRegistry(check: ProjectCheck): RegistryRecord[] {
  try { return inspectAgyProjectsRegistry(check.registryDirectory, true); }
  catch (error) {
    if (error instanceof RegistryRefusal) throw creationRequired(check, error.message);
    throw error;
  }
}

function creationConflictRule(record: RegistryRecord, nameKey: string, expected: string, legacy: string): string | undefined {
  if (record.name?.toLowerCase() === nameKey) return 'project-name-conflict';
  if (record.id.toLowerCase() === nameKey) return 'project-id-conflict';
  if (referencesCopy(record, expected)) return 'fixed-copy-conflict';
  if (referencesCopy(record, legacy)) return 'legacy-copy-conflict';
  return undefined;
}

export function planAgyProjectLaunch(options: ProjectCheck & {
  cli: CliAdapter;
  store: AgyProjectStore;
  invalidConfiguration?: boolean;
  continuation: boolean;
}): ProjectPlan | undefined {
  const persisted = options.store.read();
  if (!isManagedAgyProjectContract(options.cli, !!(persisted ?? options.binding), options.configuredName !== undefined)) return undefined;
  if (options.invalidConfiguration) {
    throw new BridgeError('INVALID_CONFIGURATION', 'BRIDGE_AGY_PROJECTS is invalid. See configurationIssues in black_gravity_health.');
  }
  if (!supportsManagedAgyProjects(options.cli)) {
    throw new BridgeError('AGY_CAPABILITY_UNAVAILABLE', 'Managed Antigravity projects require agy 1.5.0 or later with --project support.');
  }
  if (options.continuation && !options.binding) throw unverified('This continuation has no verified Antigravity project binding; start a new task.');
  if (!options.continuation && persisted?.automatic && options.configuredName !== undefined) {
    checkCopy(options);
    const records = inspectAgyProjectsRegistry(options.registryDirectory);
    // A same-name override can replace a deleted automatic project, not a changed
    // project still present under its old ID. Pin the admission choice until spawn.
    const keepOldPin = persisted.name === options.configuredName &&
      records.some(record => record.id.toLowerCase() === persisted.id.toLowerCase());
    const binding = keepOldPin ? persisted : options.binding;
    if (binding && options.binding && !sameProject(binding, options.binding)) throw replaced();
    const { id, name, folderUri } = verifyProject({ ...options, binding }, records);
    return { mode: 'reuse', binding: { id, name, folderUri }, previous: persisted };
  }
  if (options.binding && persisted && !sameProject(options.binding, persisted) &&
      !legacyPinMatches(options.binding, persisted, options.workspace) &&
      !(!options.continuation && legacyPinMatches(persisted, options.binding, options.workspace))) throw replaced();
  checkCopy(options);
  const binding = options.binding && persisted && sameProject(options.binding, persisted)
    ? persisted : options.binding ?? persisted;
  const auto = !options.continuation && options.configuredName === undefined;
  if (binding || options.configuredName !== undefined) {
    try {
      const verified = verifyProject({ ...options, binding });
      return { mode: 'reuse', binding: verified, previous: persisted };
    } catch (error) {
      if (!auto || options.binding || !binding?.automatic ||
          !(error instanceof BridgeError && error.code === 'AGY_PROJECT_MISSING')) throw error;
    }
  }
  if (!options.cli.supportsNewProjectFlag()) throw creationRequired(options, 'Installed agy does not advertise --new-project.');
  const records = creationRegistry(options);
  const name = path.basename(options.workspace.copyDirectory);
  const nameKey = name.toLowerCase();
  const expected = copyIdentity(options.workspace.copyDirectory);
  const legacy = copyIdentity(legacyWorkspaceCopyPath(options.workspace.copyDirectory));
  for (const record of records) {
    const rule = creationConflictRule(record, nameKey, expected, legacy);
    if (rule) throw creationRequired(options,
      `An existing Antigravity project conflicts with the fixed copy or its project name. ${registryDiagnostic(rule, record.file)}`);
  }
  if (persisted) {
    const oldRecord = records.find(record => record.id.toLowerCase() === persisted.id.toLowerCase());
    if (oldRecord) throw new RegistryRefusal('pinned-project-id-still-present', oldRecord.file, replaced());
  }
  return { mode: 'create', name, priorIds: new Set(records.map(record => record.id.toLowerCase())), previous: persisted };
}

export function verifyAgyProjectCreation(
  check: ProjectCheck, plan: Extract<ProjectPlan, { mode: 'create' }>, allowPending: boolean,
): AgyProjectBinding | undefined {
  const records = creationRegistry(check);
  const expected = copyIdentity(check.workspace.copyDirectory);
  const legacy = copyIdentity(legacyWorkspaceCopyPath(check.workspace.copyDirectory));
  const nameKey = plan.name.toLowerCase();
  const candidates = records.flatMap(record => {
    const rule = creationConflictRule(record, nameKey, expected, legacy);
    return rule ? [{ record, rule }] : [];
  });
  const invalidRegistration = (rule: string, file?: string) => creationRequired(check,
    `agy did not register one new, uniquely named project for the fixed copy. ${registryDiagnostic(rule, file)}`);
  const [first, second] = candidates;
  if (!first) {
    const unexpected = records.find(record => !plan.priorIds.has(record.id.toLowerCase()));
    if (unexpected) throw invalidRegistration('unexpected-new-project-record', unexpected.file);
    if (allowPending) return undefined;
    throw invalidRegistration('missing-new-project-record');
  }
  const reusedId = (record: RegistryRecord) => plan.priorIds.has(record.id.toLowerCase()) ||
    record.id.toLowerCase() === plan.previous?.id.toLowerCase();
  if (second) {
    const offender = candidates.find(({ record }) => record.name !== plan.name || reusedId(record)) ?? second;
    throw invalidRegistration(offender.rule, offender.record.file);
  }
  const { record } = first;
  if (record.name !== plan.name) throw invalidRegistration('new-project-name-mismatch', record.file);
  if (reusedId(record)) throw invalidRegistration('new-project-reused-id', record.file);
  try {
    checkCopy(check);
    const binding = validateManagedProjectRecord(record, expected, check.sourceDirectory);
    if (copyIdentity(localFolderPath(binding.folderUri)!) !== expected) {
      throw new RegistryRefusal('noncanonical-project-folder', record.file);
    }
    return { ...binding, automatic: true };
  } catch (error) {
    if (error instanceof BridgeError && error.code === 'AGENT_CONFIG_IN_COPY') throw error;
    const reason = 'The project registered by agy does not have the required canonical folder and clean settings.';
    throw creationRequired(check, error instanceof RegistryRefusal ? `${reason} ${error.message}` : reason);
  }
}

export function verifyAgyProjectPostLaunch(options: ProjectCheck & { store: AgyProjectStore; binding: AgyProjectBinding }): void {
  const current = options.store.read();
  if (!current || !sameProject(current, options.binding)) throw replaced();
  checkCopy(options);
  const verified = verifyProject({ ...options, binding: current });
  if (!sameProject(verified, options.binding)) {
    throw new RegistryRefusal('pinned-project-folder-uri-changed', `${verified.id}.json`, replaced());
  }
}
