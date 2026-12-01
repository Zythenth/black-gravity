import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, lstat, mkdir, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { verifyCraftSnapshot, type VerifiedCraftSnapshot } from './craft-snapshot.js';
import { BUNDLED_CRAFT_MANIFEST_SHA256 } from './craft-pin.js';
import type { ProvidedSkill, StagedSkill } from './skills.js';
import { BridgeError } from './types.js';
import { assertAntiAiCraftDirectoryUsable } from './config.js';

export const PERMANENT_SKILLS = ['anti-ai-code', 'anti-ai-security'];
export const MAX_CATALOG_BYTES = 8 * 1024;
const TEXT_MEDIA_TYPES = new Set(['text/markdown', 'text/yaml', 'text/plain', 'application/json', 'application/x-ndjson']);
const DESIGN_REFERENCES = ['information-architecture.md', 'design-tokens.md'].map(file => ({
  link: `../anti-ai-design/references/${file}`,
  source: `skills/anti-ai-design/references/${file}`,
  target: `references/anti-ai-design/${file}`,
}));

export const craftSelectionSchema = z.object({
  revision: z.string().regex(/^[a-f0-9]{40}$/),
  manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
  root: z.string().min(1).max(4000),
  permanent: z.array(z.string()).max(8),
  catalog: z.array(z.object({ name: z.string(), description: z.string(), skillFile: z.string() }).strict()).max(16),
}).strict();
export type CraftSelection = z.infer<typeof craftSelectionSchema>;

const skillEvidence = z.array(z.object({ name: z.string().max(64), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).max(2);
export const legacyCraftLoadSchema = z.object({
  delivered: skillEvidence,
  initListing: z.enum(['listed', 'not-exposed', 'not-observed']),
  listed: z.array(z.string().max(128)).max(64).optional(),
}).strict();
export const craftLoadSchema = legacyCraftLoadSchema.extend({
  prepared: skillEvidence,
  delivery: z.object({
    transport: z.enum(['agy-stream-json-stdin', 'opencode-run-stdin']),
    sessionId: z.string().min(1).max(128),
  }).strict().optional(),
  observedLoad: z.literal('not-observed'),
});
export type CraftLoad = z.infer<typeof craftLoadSchema>;

export interface PreparedCraft {
  selection: CraftSelection;
  permanent: ProvidedSkill[];
}

// The bundle (plugin/server.mjs) and the compiled sources (dist/src) sit at different depths from the shipped snapshot.
function bundledSnapshot(): string | undefined {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return [path.join(here, 'anti-ai-craft'), path.join(here, '..', '..', 'plugin', 'anti-ai-craft')]
    .find(candidate => existsSync(path.join(candidate, 'manifest.json')));
}

async function realDirectory(target: string): Promise<'real' | 'missing' | 'other'> {
  try {
    const stat = await lstat(target);
    return stat.isDirectory() && !stat.isSymbolicLink() ? 'real' : 'other';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
}

// Each revision gets its own private copy, promoted atomically, so sessions keep reading the snapshot they started with after an upgrade.
async function cachedSnapshot(source: VerifiedCraftSnapshot, stateDirectory: string): Promise<VerifiedCraftSnapshot> {
  const parent = path.join(stateDirectory, 'anti-ai-craft');
  const target = path.join(parent, `${source.manifest.revision}-${source.manifestSha256.slice(0, 16)}`);
  // A link here would make the private copy follow files outside the state directory, so it is refused, never followed or removed.
  const targetStatus = await realDirectory(target);
  if (await realDirectory(parent) === 'other' || targetStatus === 'other') {
    throw new BridgeError('CRAFT_SNAPSHOT_INVALID', 'The private Anti-AI Craft cache is redirected; remove it and retry');
  }
  if (targetStatus === 'real') {
    try {
      const cached = await verifyCraftSnapshot(target);
      if (cached.manifestSha256 === source.manifestSha256) return cached;
    } catch { /* rebuilt below */ }
    await rm(target, { recursive: true, force: true });
  }
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const temporary = path.join(parent, `.tmp-${randomUUID()}`);
  try {
    await cp(source.root, temporary, { recursive: true, errorOnExist: true, force: false });
    const copied = await verifyCraftSnapshot(temporary);
    if (copied.manifestSha256 !== source.manifestSha256) throw new BridgeError('CRAFT_SNAPSHOT_INVALID', 'Cached manifest differs from the installed snapshot');
    try {
      await rename(temporary, target);
    } catch (error) {
      // Another server promoted the same revision first; its copy must verify as well.
      if (!existsSync(target)) throw error;
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  return verifyCraftSnapshot(target);
}

function frontmatterDescription(content: string): string {
  const header = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)?.[1] ?? '';
  const value = /^description:\s*(.+)$/m.exec(header)?.[1]?.trim() ?? '';
  return value.replace(/^["']|["']$/g, '');
}

function permanentInputs(snapshot: VerifiedCraftSnapshot, name: string, definition: string, includeDesignAliases: boolean) {
  const prefix = `skills/${name}/`;
  const files = snapshot.manifest.files.filter(file => file.path.startsWith(prefix) && TEXT_MEDIA_TYPES.has(file.mediaType))
    .map(file => ({ source: file.path, target: file.path.slice(prefix.length), sha256: file.sha256 }));
  const paths = new Set(files.map(file => file.target));
  if (!paths.has('SKILL.md')) throw new BridgeError('CRAFT_REQUIRED', `Anti-AI Craft definition is missing for ${name}`);
  if (name === 'anti-ai-code' && DESIGN_REFERENCES.some(reference => paths.has(reference.target))) {
    throw new BridgeError('CRAFT_REQUIRED', 'Anti-AI Craft override uses a reserved conditional design reference path');
  }
  // The shipped definitions use plain inline paths. Refuse forms we cannot resolve,
  // rather than claiming that an override's referenced inputs are accessible.
  const unsupported = () => new BridgeError('CRAFT_REQUIRED',
    `Cannot verify a linked Anti-AI Craft input in ${name}; use plain inline links to staged text files`);
  if (/\]\[|^[ \t]*\[[^\]\r\n]+\]:|<(?:a|img)\b|<(?:https?:|file:|\/)/im.test(definition)) throw unsupported();
  const relevantDesign = new Set<typeof DESIGN_REFERENCES[number]>();
  for (const [, destination] of definition.matchAll(/\]\(([^)]*)\)/g)) {
    const link = /^([^\s<>()%\\?#]*)(?:#[^\s<>()%\\?#]+)?$/.exec(destination!);
    if (!link || !link[0]) throw unsupported();
    const target = link[1]!.replace(/^\.\//, '');
    if (!link[1] || paths.has(target)) continue; // A same-file fragment is covered by the complete definition read.
    const design = name === 'anti-ai-code' && DESIGN_REFERENCES.find(reference => reference.link === link[1]);
    if (!design) throw unsupported();
    relevantDesign.add(design);
  }
  for (const design of relevantDesign) {
    const entry = snapshot.manifest.files.find(file => file.path === design.source && TEXT_MEDIA_TYPES.has(file.mediaType));
    if (!entry) throw unsupported();
    if (includeDesignAliases) files.push({ ...design, sha256: entry.sha256 });
  }
  return files;
}

async function permanentBundle(snapshot: VerifiedCraftSnapshot, name: string): Promise<ProvidedSkill> {
  const prefix = `skills/${name}/`;
  const read = (relative: string) => readFile(path.join(snapshot.root, ...relative.split('/')), 'utf8');
  const content = await read(prefix + 'SKILL.md');
  const resources = permanentInputs(snapshot, name, content, true).filter(file => file.target !== 'SKILL.md');
  return { name, content, resources: await Promise.all(resources.map(async file => ({ path: file.target, content: await read(file.source) }))) };
}

export function craftReferenceAliases(codeResources: readonly string[]) {
  return DESIGN_REFERENCES.filter(({ target }) => codeResources.includes(target))
    .map(({ link, target }) => ({ link, path: `.agents/skills/anti-ai-code/${target}` }));
}

function boundedCatalog(entries: CraftSelection['catalog']): CraftSelection['catalog'] {
  // Names and paths are always kept; descriptions shrink until the catalog fits its prompt budget.
  for (let limit = 600; limit >= 0; limit -= 100) {
    const catalog = entries.map(entry => ({ ...entry, description: entry.description.length > limit ? entry.description.slice(0, limit).trimEnd() + '…' : entry.description }));
    if (Buffer.byteLength(JSON.stringify(catalog), 'utf8') <= MAX_CATALOG_BYTES) return catalog;
  }
  throw new BridgeError('CRAFT_SNAPSHOT_INVALID', 'Skill catalog does not fit its prompt budget');
}

function assertPermanentSkills(snapshot: VerifiedCraftSnapshot): void {
  const missing = PERMANENT_SKILLS.filter(name => !snapshot.manifest.skills.includes(name));
  if (missing.length) throw new BridgeError('CRAFT_SNAPSHOT_INVALID', 'Permanent skills are missing: ' + missing.join(', '));
}

export async function verifyBundledCraft(root: string, expected: string = BUNDLED_CRAFT_MANIFEST_SHA256): Promise<VerifiedCraftSnapshot> {
  const snapshot = await verifyCraftSnapshot(root);
  if (snapshot.manifestSha256 !== expected) {
    throw new BridgeError('CRAFT_SNAPSHOT_INVALID', 'The bundled Anti-AI Craft manifest digest does not match this release; reinstall this bridge version');
  }
  return snapshot;
}

export type CraftStatus = {
  enabled: true;
  source: 'bundled' | 'override';
  ready: boolean;
  revision?: string;
  version?: string;
  manifestSha256?: string;
  expectedManifestSha256?: string;
  files?: number;
  totalBytes?: number;
  skills?: string[];
  permanent?: string[];
  optOutRejected?: true;
  migration?: string;
  error?: { code: string; message: string };
};

export const CRAFT_REQUIRED_MESSAGE =
  'This session has no Anti-AI Craft snapshot; start a new task so anti-ai-code and anti-ai-security load in its own session';

const CRAFT_OPT_OUT_MIGRATION =
  'BRIDGE_ANTI_AI_CRAFT=off is no longer supported; anti-ai-code and anti-ai-security are required in every implementer and reviewer session. Remove the variable.';

const CRAFT_STATUS_MESSAGES: Record<string, string> = {
  CRAFT_SNAPSHOT_MISSING: 'The Anti-AI Craft snapshot is missing; reinstall this bridge version or fix BRIDGE_ANTI_AI_CRAFT_DIRECTORY',
  CRAFT_SNAPSHOT_INVALID: 'The Anti-AI Craft snapshot failed verification; reinstall this bridge version or fix BRIDGE_ANTI_AI_CRAFT_DIRECTORY',
  INVALID_CONFIGURATION: 'BRIDGE_ANTI_AI_CRAFT_DIRECTORY is invalid. See configurationIssues in black_gravity_health.',
};

export async function craftStatus(config: {
  antiAiCraftDirectory?: string;
  antiAiCraftDirectoryInvalid?: boolean;
  antiAiCraftOptOutRequested?: boolean;
}): Promise<CraftStatus> {
  const isOverride = config.antiAiCraftDirectory !== undefined || Boolean(config.antiAiCraftDirectoryInvalid);
  const source: 'bundled' | 'override' = isOverride ? 'override' : 'bundled';
  const expected = isOverride ? undefined : { expectedManifestSha256: BUNDLED_CRAFT_MANIFEST_SHA256 };
  const optOutFields = config.antiAiCraftOptOutRequested
    ? { optOutRejected: true as const, migration: CRAFT_OPT_OUT_MIGRATION }
    : {};
  try {
    assertAntiAiCraftDirectoryUsable(config);
    const root = config.antiAiCraftDirectory ?? bundledSnapshot();
    if (!root) throw new BridgeError('CRAFT_SNAPSHOT_MISSING', 'The bundled Anti-AI Craft snapshot is missing; reinstall this bridge version');
    const snapshot = isOverride ? await verifyCraftSnapshot(root) : await verifyBundledCraft(root);
    assertPermanentSkills(snapshot);
    return {
      enabled: true,
      source,
      ready: true,
      revision: snapshot.manifest.revision,
      version: snapshot.manifest.version,
      manifestSha256: snapshot.manifestSha256,
      ...expected,
      files: snapshot.manifest.files.length,
      totalBytes: snapshot.totalBytes,
      skills: [...snapshot.manifest.skills],
      permanent: [...PERMANENT_SKILLS],
      ...optOutFields,
    };
  } catch (error) {
    const code = error instanceof BridgeError ? error.code : 'CRAFT_SNAPSHOT_INVALID';
    const message = CRAFT_STATUS_MESSAGES[code] ?? 'Anti-AI Craft snapshot verification failed';
    return { enabled: true, source, ready: false, ...expected, ...optOutFields, error: { code, message } };
  }
}

export async function prepareCraft(config: { antiAiCraftDirectory?: string; antiAiCraftDirectoryInvalid?: boolean; stateDirectory: string }): Promise<PreparedCraft> {
  assertAntiAiCraftDirectoryUsable(config);
  const source = config.antiAiCraftDirectory ?? bundledSnapshot();
  if (!source) throw new BridgeError('CRAFT_SNAPSHOT_MISSING', 'The bundled Anti-AI Craft snapshot is missing; reinstall this bridge version');
  const verified = config.antiAiCraftDirectory !== undefined ? await verifyCraftSnapshot(source) : await verifyBundledCraft(source);
  const snapshot = await cachedSnapshot(verified, config.stateDirectory);
  assertPermanentSkills(snapshot);
  const permanent = await Promise.all(PERMANENT_SKILLS.map(name => permanentBundle(snapshot, name)));
  const catalog = await Promise.all(snapshot.manifest.skills.filter(name => !PERMANENT_SKILLS.includes(name)).map(async name => {
    const skillFile = path.join(snapshot.root, 'skills', name, 'SKILL.md');
    return { name, description: frontmatterDescription(await readFile(skillFile, 'utf8')), skillFile };
  }));
  return { permanent, selection: { revision: snapshot.manifest.revision, manifestSha256: snapshot.manifestSha256, root: snapshot.root,
    permanent: [...PERMANENT_SKILLS], catalog: boundedCatalog(catalog) } };
}

export function assertPermanentDelivery(
  craft: CraftSelection | undefined,
  staged: readonly { name: string }[] | undefined,
): asserts craft is CraftSelection {
  if (!craft) {
    throw new BridgeError('CRAFT_REQUIRED', CRAFT_REQUIRED_MESSAGE);
  }
  const missingSelected = PERMANENT_SKILLS.filter(name => !craft.permanent.includes(name));
  if (missingSelected.length > 0) {
    throw new BridgeError('CRAFT_REQUIRED', `Anti-AI Craft permanent skill missing from session snapshot: ${missingSelected.join(', ')}`);
  }
  const stagedNames = new Set((staged ?? []).map(skill => skill.name.toLowerCase()));
  const missingStaged = PERMANENT_SKILLS.filter(name => !stagedNames.has(name));
  if (missingStaged.length > 0) {
    throw new BridgeError('CRAFT_REQUIRED', `Anti-AI Craft permanent skill is not staged in this session copy: ${missingStaged.join(', ')}`);
  }
}

// Resumes, handoffs and repairs must still read the exact snapshot the task started with.
export async function verifyCraftSelection(selection: CraftSelection | undefined, staged: readonly StagedSkill[], inCopyOnly: boolean): Promise<void> {
  assertPermanentDelivery(selection, staged);
  const status = await realDirectory(selection.root);
  if (status === 'missing') throw new BridgeError('CRAFT_SNAPSHOT_MISSING', 'The Anti-AI Craft snapshot this task started with is missing');
  if (status !== 'real') throw new BridgeError('CRAFT_SNAPSHOT_INVALID', 'The Anti-AI Craft snapshot this task started with is not a real directory');
  const snapshot = await verifyCraftSnapshot(selection.root);
  if (snapshot.manifestSha256 !== selection.manifestSha256 || snapshot.manifest.revision !== selection.revision) {
    throw new BridgeError('CRAFT_SNAPSHOT_INVALID', 'Anti-AI Craft snapshot does not match the selection revision or manifest digest');
  }
  for (const name of PERMANENT_SKILLS) {
    const prefix = `.agents/skills/${name}/`;
    const files = new Map(staged.find(skill => skill.name.toLowerCase() === name)!.files.map(file => [file.path, file.sha256]));
    const definition = await readFile(path.join(snapshot.root, 'skills', name, 'SKILL.md'), 'utf8');
    const hasAliases = name === 'anti-ai-code' && DESIGN_REFERENCES.some(({ target }) => files.has(prefix + target));
    if (permanentInputs(snapshot, name, definition, inCopyOnly || hasAliases)
        .some(file => files.get(prefix + file.target) !== file.sha256)) {
      throw new BridgeError('CRAFT_REQUIRED', `The staged Anti-AI Craft definition or references for ${name} are incomplete or do not match the pinned snapshot; start a new task`);
    }
  }
}

// Identical caller bundles are deduplicated; the same name with different content is a conflict, never a silent replacement.
export function mergePermanentSkills(permanent: readonly ProvidedSkill[], supplied: readonly ProvidedSkill[]): ProvidedSkill[] {
  const canonical = (skill: ProvidedSkill) => JSON.stringify([skill.content, [...skill.resources ?? []].map(file => [file.path, file.content]).sort()]);
  const merged = [...permanent];
  for (const skill of supplied) {
    const existing = merged.find(item => item.name.toLowerCase() === skill.name.toLowerCase());
    if (!existing) merged.push(skill);
    else if (canonical(existing) !== canonical(skill)) {
      throw new BridgeError('SKILL_CONFLICT', 'A supplied skill uses the name of a permanent Anti-AI Craft skill with different content: ' + skill.name);
    }
  }
  return merged;
}
