import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import path from 'node:path';

type Mount = { id: string; parent: string; device: string; root: string; point: string; filesystem: string; source: string; opaque?: true };
type Identity = { device: string; inode: string; directory: boolean };
type Entry = Identity & { mountId: string };
export type BwrapMountEntry = Entry;
type Origin = { mount: Mount; anchor: string; coordinate: string; chain: readonly Mount[]; lineage: readonly string[] };
type Exclusion = { origin: string; denied: Map<string, string> };
type RootView = { mountId: string; directory?: string };
export type MountTrust = { kind: 'verified'; witness: string } | { kind: 'excluded' | 'unknown' | 'unknown-exclusions' };

// A contradictory observation cannot be undone by a later view or by a
// task disappearing from the current inventory. Absence of evidence, in
// contrast, refuses only that check.
export class BwrapMountHistory {
  private readonly exclusions = new Map<string, Exclusion>();
  private readonly mounts = new Map<string, string>();
  private readonly views = new Map<string, RootView>();
  private conflict = false;

  keys(): Iterable<string> { return this.exclusions.keys(); }
  get size(): number { return this.exclusions.size; }
  get conflicted(): boolean { return this.conflict; }

  deniedFor(name: string): ReadonlyMap<string, string> | undefined { return this.exclusions.get(name)?.denied; }

  remember(name: string, origin: string, denied: ReadonlyMap<string, string>): void {
    const prior = this.exclusions.get(name);
    if (!prior) this.exclusions.set(name, { origin, denied: new Map(denied) });
    else {
      if (prior.origin !== origin) this.conflict = true;
      for (const [identity, device] of denied) prior.denied.set(identity, device);
    }
  }

  rememberMount(mount: Mount): void {
    const info = JSON.stringify(mount);
    const previous = this.mounts.get(mount.id);
    if (previous === undefined) this.mounts.set(mount.id, info);
    else if (previous !== info) this.conflict = true;
  }

  conflictsWithMountTable(current: ReadonlyMap<string, Mount>): boolean {
    for (const [id, entry] of this.mounts) if (JSON.stringify(current.get(id)) !== entry) return true;
    return false;
  }

  contradict(): void { this.conflict = true; }

  checkDirectory(name: string, entry: Identity): void {
    const previous = this.views.get(name)?.directory;
    if (previous !== undefined && (!entry.directory || previous !== object(entry))) this.conflict = true;
  }

  checkView(name: string, view: RootView, learn = false): void {
    const previous = this.views.get(name);
    if (previous && (previous.mountId !== view.mountId ||
        (previous.directory !== undefined && view.directory !== undefined && previous.directory !== view.directory))) {
      this.conflict = true;
    } else if (learn && (!previous || previous.directory === undefined)) this.views.set(name, view);
  }

  merge(other: BwrapMountHistory): void {
    this.conflict ||= other.conflicted;
    if (this === other) return;
    for (const [name, proof] of other.exclusions) this.remember(name, proof.origin, proof.denied);
    for (const [id, info] of other.mounts) {
      const previous = this.mounts.get(id);
      if (previous === undefined) this.mounts.set(id, info);
      else if (previous !== info) this.conflict = true;
    }
    for (const [name, view] of other.views) this.checkView(name, view, true);
  }

  *denied(): Iterable<string> {
    for (const proof of this.exclusions.values()) yield* proof.denied.keys();
  }
}

export interface BwrapMountEvidence {
  readMountInfo?: () => string;
  inspectMountEntry?: (canonical: string) => BwrapMountEntry;
}

const directFilesystems = new Set(['ext2', 'ext3', 'ext4', 'xfs', 'btrfs', 'tmpfs', 'ramfs']);
const contains = (root: string, target: string) => root === '/' || target === root || target.startsWith(root + '/');
const isName = (value: string) => path.posix.isAbsolute(value) && path.posix.resolve(value) === value && !value.includes('\0');
const object = (entry: Identity): string => `${entry.device}:${entry.inode}`;
const sameObject = (a: Entry, b: Entry): boolean => object(a) === object(b) && a.directory === b.directory;
const absent = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';
const unproved = (): never => { throw new Error('mount origin could not be verified'); };

function parseMounts(raw: string): Map<string, Mount> {
  const mounts = new Map<string, Mount>();
  for (const line of raw.trimEnd().split('\n')) {
    const fields = line.split(' ');
    const [id, parent, device, encodedRoot, encodedPoint] = fields;
    const separator = fields.indexOf('-', 6);
    if (!id || !parent || !device || !encodedRoot || !encodedPoint || !fields[5] ||
        separator < 6 || fields.length !== separator + 4 ||
        !/^\d+$/.test(id) || !/^\d+$/.test(parent) || !/^\d+:\d+$/.test(device) || mounts.has(id)) return unproved();
    const decode = (input: string) => input.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(parseInt(code, 8)));
    const root = decode(encodedRoot), point = decode(encodedPoint);
    const filesystem = fields[separator + 1], source = fields[separator + 2];
    if (!isName(point) || !filesystem || source === undefined) return unproved();
    let opaque = source === '';
    // nsfs prints a namespace identifier instead of an escaped path.
    if (!isName(root) && !(filesystem === 'nsfs' && /^[a-z]+(?:_[a-z]+)*:\[[1-9][0-9]*\]$/.test(encodedRoot))) {
      // /.. leaves the cgroup namespace root. //deleted marks an unlinked entry
      // whose name may be reused; path.posix.join turns /x//deleted into /x/deleted.
      let encodedName: string;
      if (filesystem === 'cgroup' || filesystem === 'cgroup2') {
        const prefix = /^(?:\/\.\.(?=\/|$))+/.exec(encodedRoot)?.[0];
        if (!prefix) return unproved();
        encodedName = encodedRoot.slice(prefix.length);
      } else if (filesystem !== 'nsfs' && encodedRoot.endsWith('//deleted')) {
        encodedName = encodedRoot.slice(0, -'//deleted'.length);
        if (!encodedName) return unproved();
      } else return unproved();
      if (encodedName) {
        const name = decode(encodedName);
        if (name === '/' || !isName(name)) return unproved();
      }
      opaque = true;
    }
    const mount: Mount = { id, parent, device, root, point, filesystem, source };
    if (opaque) mount.opaque = true;
    mounts.set(id, mount);
  }
  for (const mount of mounts.values()) {
    const seen = new Set<string>();
    let parent: Mount | undefined = mount;
    while (parent) {
      if (seen.has(parent.id)) return unproved();
      seen.add(parent.id);
      const next: Mount | undefined = mounts.get(parent.parent);
      if (!next && parent.point !== '/') return unproved();
      parent = next;
    }
  }
  return mounts;
}

function deviceNumber(device: bigint): string {
  const major = ((device >> 8n) & 0xfffn) | ((device >> 32n) & 0xfffff000n);
  const minor = (device & 0xffn) | ((device >> 12n) & 0xffffff00n);
  return `${major}:${minor}`;
}

function inspectEntry(name: string, observe?: (entry: Identity) => void): Entry {
  // Linux's O_PATH (asm-generic/fcntl.h on these ABIs) is not exposed by Node.
  // A metadata-only fd cannot open a device or block on a FIFO if the name
  // changed since realpath. O_NOFOLLOW leaves any new symlink identifiable.
  if (process.arch !== 'x64' && process.arch !== 'arm64') return unproved();
  const fd = openSync(name, 0o10000000 | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd, { bigint: true });
    const identity = { device: deviceNumber(stat.dev), inode: String(stat.ino), directory: stat.isDirectory() };
    observe?.(identity);
    if (!identity.directory && (!stat.isFile() || stat.nlink !== 1n)) return unproved();
    const info = readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8');
    const mount = /^mnt_id:\s*([0-9]+)$/m.exec(info)?.[1];
    if (!mount) return unproved();
    return { ...identity, mountId: mount };
  } finally { closeSync(fd); }
}

// Only kernel mount metadata, known exclusion names, selected candidate
// names, and their relevant ancestors or projected roots are consulted.
export function verifyBwrapMounts(
  paths: readonly string[], exclusions: readonly string[],
  options: BwrapMountEvidence & { history?: BwrapMountHistory } = {},
): MountTrust {
  const readMountInfo = options.readMountInfo ?? (() => readFileSync('/proc/self/mountinfo', 'utf8'));
  const history = options.history ?? new BwrapMountHistory();
  const roots = new Set([...exclusions, ...history.keys()]);
  const unknownExclusions = { kind: 'unknown-exclusions' } as const;
  const unknown = { kind: 'unknown' } as const;
  if (history.conflicted) return unknownExclusions;
  try {
    const raw = readMountInfo();
    const mounts = parseMounts(raw);
    if (history.conflictsWithMountTable(mounts)) {
      if (readMountInfo() === raw) history.contradict();
      return unknownExclusions;
    }
    const views = new Map<string, RootView>();
    const inspected = new Map<string, Entry>();
    const entryAt = (canonical: string, observe?: (identity: Identity) => void): Entry => {
      let entry = inspected.get(canonical);
      if (options.inspectMountEntry || entry) {
        entry ??= options.inspectMountEntry!(canonical);
        observe?.(entry);
      } else entry = inspectEntry(canonical, observe);
      if (mounts.get(entry.mountId)?.device !== entry.device) return unproved();
      inspected.set(canonical, entry);
      return entry;
    };
    // The graph supplies possible views, not proof that their backing
    // origins are interchangeable.
    const layersAt = (mount: Mount): Mount[] => {
      const stack = [mount];
      for (let parent = mounts.get(mount.parent); parent?.point === mount.point; parent = mounts.get(parent.parent)) {
        stack.push(parent);
      }
      return stack;
    };
    const requireEquivalent = ([top, ...layers]: readonly Mount[]): void => {
      if (!top || top.opaque || layers.some(layer => layer.opaque || layer.device !== top.device || layer.root !== top.root ||
          layer.filesystem !== top.filesystem || layer.source !== top.source)) return unproved();
    };
    const boundaryAt = (mount: Mount): Entry => {
      const boundary = entryAt(mount.point);
      if (boundary.mountId !== mount.id) return unproved();
      return boundary;
    };
    const relativeComponents = (name: string, mount: Mount, boundary: Entry): string[] => {
      // Match the visible boundary by object and mount ID, not by spelling.
      const components: string[] = [];
      for (;; name = path.posix.dirname(name)) {
        const item = entryAt(name);
        if (item.mountId !== mount.id || (components.length > 0 && !item.directory)) return unproved();
        if (sameObject(item, boundary)) return components;
        if (name === '/') return unproved();
        components.unshift(path.posix.basename(name));
      }
    };
    const topology = new Map<string, readonly Mount[]>();
    const verified = new Map<string, readonly Mount[]>();
    function visible(mount: Mount, strict = true): readonly Mount[] {
      const cache = strict ? verified : topology;
      const known = cache.get(mount.id);
      if (known) return known;
      const stack = layersAt(mount);
      if ([...mounts.values()].some(other => other.point === mount.point && !stack.includes(other))) return unproved();
      if (strict) requireEquivalent(stack);
      boundaryAt(mount);
      if (mount.point !== '/') verifiedParent(stack, strict);
      cache.set(mount.id, stack);
      return stack;
    }
    function verifiedParent(stack: readonly Mount[], strict: boolean): { name: string; entry: Entry; layers: readonly Mount[] } {
      const bottom = stack.at(-1)!;
      const name = path.posix.dirname(bottom.point);
      const entry = entryAt(name);
      const observed = mounts.get(entry.mountId)!;
      if (!entry.directory || !layersAt(observed).some(layer => layer.id === bottom.parent)) return unproved();
      const layers = visible(observed, strict);
      relativeComponents(name, observed, boundaryAt(observed));
      return { name, entry, layers };
    }
    const origin = (canonical: string, entry: Entry, missing: string[] = []): Origin => {
      const mount = mounts.get(entry.mountId)!;
      if (mount.opaque || !directFilesystems.has(mount.filesystem)) return unproved();
      const chain = visible(mount);
      const boundary = boundaryAt(mount);
      const components = relativeComponents(canonical, mount, boundary);
      const coordinate = path.posix.join(mount.root, ...components, ...missing);
      const anchorObjects = new Set<string>();
      let lineage: string[] | undefined;
      for (const anchor of mounts.values()) {
        if (anchor.opaque || anchor.root !== '/' || anchor.device !== mount.device ||
            anchor.filesystem !== mount.filesystem || anchor.source !== mount.source) continue;
        try {
          const anchorEntry = entryAt(anchor.point);
          if (anchorEntry.mountId !== anchor.id || !anchorEntry.directory) continue;
          visible(anchor);
          anchorObjects.add(object(anchorEntry));
          const originRoot = path.posix.join(anchor.point, mount.root);
          const visibleRoot = entryAt(originRoot);
          if (visibleRoot.mountId !== anchor.id || !sameObject(visibleRoot, boundary)) continue;
          const projection = path.posix.join(originRoot, ...components);
          if (entryAt(projection).mountId !== anchor.id || !sameObject(entryAt(projection), entry)) continue;
          const ids: string[] = [];
          for (let name = projection;; name = path.posix.dirname(name)) {
            // A hidden parent or a symlink in the projected origin is not
            // interchangeable with an ancestor on the originating filesystem.
            if (lstatSync(name).isSymbolicLink()) return unproved();
            const item = entryAt(name);
            if (item.mountId !== anchor.id || (name !== projection && !item.directory)) return unproved();
            ids.push(object(item));
            if (sameObject(item, anchorEntry)) break;
            if (name === '/') return unproved();
          }
          if (missing.length) {
            const expectedAbsent = path.posix.join(projection, missing[0]!);
            try { lstatSync(expectedAbsent); return unproved(); }
            catch (error) { if (!absent(error)) throw error; }
          }
          if (lineage && lineage.join() !== ids.join()) return unproved();
          lineage = ids;
        } catch (error) {
          if (!absent(error)) throw error;
        }
      }
      if (anchorObjects.size !== 1 || !lineage) return unproved();
      return { mount, anchor: [...anchorObjects][0]!, coordinate, chain, lineage };
    };
    const fingerprint = ({ mount, anchor, coordinate, chain }: Origin) => JSON.stringify([mount, anchor, coordinate, chain]);

    const proveRoot = (root: string): { origin: Origin; directory?: Entry } => {
      if (!isName(root)) return unproved();
      const missing: string[] = [];
      let closest = root;
      let canonical: string;
      for (;;) {
        try { canonical = realpathSync(closest); break; }
        catch (error) {
          if (!absent(error) || closest === '/') throw error;
          // An existing symlink with an absent destination is not an absent
          // directory, and must not permit another candidate or a fallback.
          try { lstatSync(closest); return unproved(); }
          catch (failed) { if (!absent(failed)) throw failed; }
          missing.unshift(path.posix.basename(closest));
          closest = path.posix.dirname(closest);
        }
      }
      // A root descriptor can contradict frozen identity before fdinfo or
      // origin verification succeeds. An absent root has no such observation.
      const entry = entryAt(canonical, missing.length ? undefined : identity => history.checkDirectory(root, identity));
      // entryAt correlated this descriptor's mount ID with the table. Compare
      // it now without learning a new view: a later snapshot may be unreadable.
      if (!missing.length) history.checkView(root, { mountId: entry.mountId });
      if (!entry.directory) return unproved();
      const directory = missing.length ? undefined : entry;
      views.set(root, { mountId: entry.mountId, directory: directory && object(directory) });
      return { origin: origin(canonical, entry, missing), directory };
    };

    const observations = new BwrapMountHistory();
    let incomplete = false;
    const nested = [...mounts.values()].filter(mount => mount.point !== '/');
    for (const root of roots) {
      try {
        const proof = proveRoot(root);
        const fingerprints = [fingerprint(proof.origin)];
        const verifiedMounts = [...proof.origin.chain];
        // Descendant discovery must start with every object previously denied
        // for this root, including objects no longer named by its current view.
        const denied = new Map(history.deniedFor(root));
        if (proof.directory) denied.set(object(proof.directory), proof.directory.device);
        const devices = new Set([proof.origin.mount.device, ...denied.values()]);
        const accepted = new Set<string>();
        let grown = true;
        while (grown) {
          grown = false;
          for (const item of nested) {
            if (accepted.has(item.id)) continue;
            // Prove the external attachment independently of the backing
            // layers at the child point. A negative based on disjoint
            // identities is valid only for every possible parent layer.
            const { name: itemParentName, entry: nearest, layers } = verifiedParent(layersAt(item), false);
            const lexical = contains(root, item.point);
            if (!lexical && !layers.some(layer => devices.has(layer.device))) continue;
            // If a parent view can intersect the current/frozen closure,
            // all of its layers and its own ancestors need strict proof.
            visible(mounts.get(nearest.mountId)!);
            const inside = lexical || (denied.size > 0 &&
              origin(itemParentName, nearest).lineage.some(id => denied.has(id)));
            if (!inside) continue;
            const effective = entryAt(item.point);
            if (effective.mountId !== item.id) {
              if (!visible(mounts.get(effective.mountId)!).some(layer => layer.id === item.id)) return unproved();
              continue;
            }
            const itemOrigin = origin(item.point, effective);
            accepted.add(item.id);
            grown = true;
            fingerprints.push(JSON.stringify([fingerprint(itemOrigin), object(effective)]));
            verifiedMounts.push(...itemOrigin.chain);
            denied.set(object(effective), effective.device);
            devices.add(item.device);
          }
        }
        observations.remember(root, JSON.stringify(fingerprints.sort()), denied);
        observations.checkView(root, views.get(root)!, true);
        for (const mount of verifiedMounts) observations.rememberMount(mount);
      } catch { incomplete = true; }
    }
    if (readMountInfo() !== raw) return roots.size ? unknownExclusions : unknown;
    for (const [name, current] of views) history.checkView(name, current);
    history.merge(observations);
    if (history.conflicted || incomplete) return unknownExclusions;

    const denied = new Set(history.denied());
    const witnessed: string[] = [];
    const hasOpaqueMount = [...mounts.values()].some(mount => mount.opaque);
    const checkWalk = (location: string, real: string): void => {
      const requireUnmarked = (start: Mount | undefined): void => {
        for (let mount = start; mount; mount = mounts.get(mount.parent)) {
          if (mount.opaque) return unproved();
        }
      };
      const components = location.split('/').reverse();
      let name = '/';
      let links = 0;
      for (;;) {
        const entry = entryAt(name);
        requireUnmarked(mounts.get(entry.mountId));
        if (!components.length) break;
        if (!entry.directory) return unproved();
        const component = components.pop()!;
        if (!component || component === '.') continue;
        if (component === '..') {
          name = path.posix.dirname(name);
          continue;
        }
        const next = path.posix.join(name, component);
        if (lstatSync(next).isSymbolicLink()) {
          if (++links > 40) return unproved();
          for (const mount of mounts.values()) {
            if (mount.point === next) requireUnmarked(mount);
          }
          // Follow one link at a time so intermediate mounts are checked.
          const target = readlinkSync(next);
          if (path.posix.isAbsolute(target)) name = '/';
          components.push(...target.split('/').reverse());
        } else name = next;
      }
      if (name !== real) return unproved();
    };
    let walkFailed = false;
    for (const location of paths) {
      try {
        if (!isName(location)) return unknown;
        // Check the entered and resolved ancestry. Each can bear a different
        // mount or directory identity even when both reach the same file.
        const real = realpathSync(location);
        if ([location, real].some(name => [...roots].some(root => contains(root, name)))) return { kind: 'excluded' };
        const proof = origin(real, entryAt(real));
        if (proof.lineage.some(id => denied.has(id))) return { kind: 'excluded' };
        for (let name = path.posix.dirname(location);; name = path.posix.dirname(name)) {
          if (denied.has(object(entryAt(realpathSync(name))))) return { kind: 'excluded' };
          if (name === '/') break;
        }
        if (hasOpaqueMount && !walkFailed) {
          try { checkWalk(location, real); }
          catch { walkFailed = true; }
        }
        witnessed.push(JSON.stringify([location, real, fingerprint(proof), proof.lineage]));
      } catch { return unknown; }
    }
    // A later location may still be excluded.
    if (walkFailed) return unknown;
    return readMountInfo() === raw ? { kind: 'verified', witness: witnessed.join('\n') } : roots.size ? unknownExclusions : unknown;

  } catch { return roots.size ? unknownExclusions : unknown; }
}
