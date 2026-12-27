import assert from 'node:assert/strict';
import { readlinkSync, realpathSync, renameSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { BwrapMountHistory, verifyBwrapMounts, type MountTrust } from '../src/bwrap-mount-trust.js';
import { detectBubblewrap } from '../src/linux-executor.js';
import { directMountEntry, directMountLayout } from './bwrap-mount-fixture.js';

const linux = { skip: process.platform !== 'linux' };
const cgroupFilesystems = ['cgroup', 'cgroup2'];
const opaqueForms = [
  { filesystem: 'cgroup2', root: '/..' },
  { filesystem: 'cgroup2', root: '/../name' },
  { filesystem: 'tmpfs', root: '/source//deleted' },
  { filesystem: 'tmpfs', root: '/', source: '' },
];

type MountRow = {
  id: string;
  parent: string;
  device: string;
  root: string;
  point: string;
  filesystem: string;
  source: string;
  backing?: string;
};
type Target = 'candidate' | 'exclusion';
type Refusal = 'unknown' | 'unknown-exclusions';
type Layouts = { marked: readonly MountRow[]; control: readonly MountRow[] };
type VerifyLayout = (rows: readonly MountRow[]) => MountTrust['kind'];

const mountPath = (name: string) => name.replace(/[\\ \t\n]/g, character =>
  '\\' + character.charCodeAt(0).toString(8).padStart(3, '0'));
const mount = (point: string, fields: Partial<Omit<MountRow, 'point'>> = {}): MountRow => ({
  id: '2', parent: '1', device: '0:2', root: '/', point, filesystem: 'tmpfs', source: 'fixture', ...fields,
});
const mountLine = ({ id, parent, device, root, point, filesystem, source }: MountRow) =>
  `${id} ${parent} ${device} ${root} ${mountPath(point)} rw - ${filesystem} ${source} rw\n`;
const ordinary = (row: MountRow): MountRow => ({ ...row, root: '/', source: 'fixture' });
const formLabel = ({ filesystem, root, source }: MountRow) =>
  `${filesystem} root ${JSON.stringify(root)}, source ${JSON.stringify(source)}`;

function evidence(rows: readonly MountRow[], encode = mountLine) {
  const layout = directMountLayout() + rows.map(encode).join('');
  // Rows list parents and lower layers before the mounts visible above them.
  const visibleFirst = [...rows].reverse();
  return {
    readMountInfo: () => layout,
    inspectMountEntry: (name: string) => {
      const row = visibleFirst.find(({ point }) => name === point || name.startsWith(point + '/'));
      if (!row) return directMountEntry(name);
      const backing = row.backing === undefined ? name : path.join(row.backing, path.relative(row.point, name));
      return { ...directMountEntry(backing, row.id), device: row.device };
    },
  };
}

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bwrap-opaque-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = async (name: string) => {
    const result = path.resolve(root, name);
    await mkdir(result, { recursive: true });
    return result;
  };
  const file = async (name: string, mode = 0o600) => {
    const result = path.resolve(root, name);
    await dir(path.dirname(result));
    await writeFile(result, '', { mode });
    return result;
  };
  const link = async (name: string, target: string) => {
    const result = path.resolve(root, name);
    await dir(path.dirname(result));
    await symlink(target, result);
    return result;
  };
  const candidate = await file('exec/bin/bwrap', 0o700);
  const exclusion = await dir('work/state/excluded');
  const unrelated = await dir('unrelated');
  const targetDirectories = { candidate: path.dirname(candidate), exclusion };
  // A candidate-only check returns 'unknown' even if the inventory cannot be parsed.
  const verify = (rows: readonly MountRow[], options: {
    target?: Target; history?: BwrapMountHistory; encode?: typeof mountLine; paths?: readonly string[];
  } = {}) => verifyBwrapMounts(options.paths ?? [candidate], options.target === 'candidate' ? [] : [exclusion], {
    ...evidence(rows, options.encode), history: options.history,
  }).kind;
  return { root, dir, file, link, candidate, exclusion, unrelated, targetDirectories, verify };
}

function assertRefused(verify: VerifyLayout, { marked, control }: Layouts, expected: Refusal, label: string) {
  assert.equal(verify(control), 'verified', `${label} (ordinary control)`);
  assert.equal(verify(marked), expected, label);
}

function assertOpaqueForms(verify: VerifyLayout, expected: Refusal, point: string,
  layouts: (row: MountRow, plain: MountRow) => Layouts) {
  for (const form of opaqueForms) {
    const row = mount(point, form);
    assertRefused(verify, layouts(row, ordinary(row)), expected, formLabel(row));
  }
}

function assertInvalidRoots(verify: VerifyLayout, point: string, filesystems: readonly string[],
  roots: readonly string[]) {
  for (const filesystem of filesystems) {
    for (const root of roots) {
      const row = mount(point, { filesystem, root });
      assertRefused(verify, { marked: [row], control: [ordinary(row)] }, 'unknown-exclusions', formLabel(row));
    }
  }
}

for (const filesystem of cgroupFilesystems) {
  for (const root of ['/..', '/../../..', '/../name', '/../../a/b', String.raw`/../with\040space`]) {
    const row = mount('', { filesystem, root });
    const label = formLabel(row);
    test(`opaque regression: unrelated cgroup namespace mount (${label}) is verifiable`, linux, async t => {
      const { unrelated, verify } = await fixture(t);
      assert.equal(verify([{ ...row, point: unrelated }]), 'verified', label);
    });
  }
}

for (const filesystem of ['tmpfs', 'ext4', 'overlay']) {
  for (const [root, entry] of [
    ['/source//deleted', 'directory'],
    ['/source//deleted', 'file'],
    ['/deleted//deleted', 'directory'],
    ['/deleted/child//deleted', 'directory'],
    [String.raw`/x\040(deleted)//deleted`, 'directory'],
  ] as const) {
    const row = mount('', { filesystem, root });
    const label = `${formLabel(row)} at ${entry}`;
    test(`opaque regression: unrelated deleted mount (${label}) is verifiable`, linux, async t => {
      const { file, unrelated, verify } = await fixture(t);
      const point = entry === 'file' ? await file('unrelated/mounted-file') : unrelated;
      assert.equal(verify([{ ...row, point }]), 'verified', label);
    });
  }
}

for (const [filesystem, root] of [
  ['tmpfs', '/'],
  ['ext4', '/sub'],
  ['nsfs', 'mnt:[4026532572]'],
  ['cgroup2', '/../name'],
  ['tmpfs', '/source//deleted'],
] as const) {
  const row = mount('', { filesystem, root, source: '' });
  const label = formLabel(row);
  test(`opaque regression: unrelated empty-source mount (${label}) is verifiable`, linux, async t => {
    const { unrelated, verify } = await fixture(t);
    assert.equal(verify([{ ...row, point: unrelated }]), 'verified', label);
  });
}

test('opaque regression: all three unrelated forms allow Bubblewrap probes', linux, async t => {
  const { candidate, exclusion, dir, file } = await fixture(t);
  const rows = [
    mount(await dir('unrelated/cgroup'), { filesystem: 'cgroup2', root: '/../name' }),
    mount(await file('unrelated/deleted'), { id: '3', device: '0:3', root: '/source//deleted' }),
    mount(await dir('unrelated/empty-source'), { id: '4', device: '0:4', source: '' }),
  ];
  let probes = 0;
  const { available, code } = detectBubblewrap({
    bwrapPath: candidate, untrustedDirectories: [exclusion], ...evidence(rows),
    runner: () => { probes++; return { status: 0, signal: null }; },
  });
  assert.deepEqual({ available, code, probes }, { available: true, code: undefined, probes: 3 });
});

for (const form of opaqueForms) {
  const lower = mount('', form);
  const label = formLabel(lower);
  test(`opaque regression: a direct mount stacked over an unrelated opaque mount (${label}) is verifiable`, linux, async t => {
    const { unrelated, verify } = await fixture(t);
    const top = mount(unrelated, { id: '3', parent: '2', device: '0:3', filesystem: 'ext4' });
    assert.equal(verify([{ ...lower, point: unrelated }, top]), 'verified', label);
  });
}

test('opaque regression: a verified exclusion mount becoming opaque latches a history conflict', linux, async t => {
  const { dir, exclusion, verify } = await fixture(t);
  const anchor = mount(await dir('state-volume'));
  const backing = await dir('state-volume/state-source');
  const bind = mount(exclusion, { id: '3', root: '/state-source', backing });
  const history = new BwrapMountHistory();
  assert.equal(verify([anchor, bind], { history }), 'verified');
  assert.equal(verify([anchor, { ...bind, root: '/state-source//deleted' }], { history }), 'unknown-exclusions');
  assert.equal(history.conflicted, true);
  assert.equal(verify([anchor, bind], { history }), 'unknown-exclusions');
});

test('opaque preservation: malformed cgroup namespace roots refuse the inventory', linux, async t => {
  const { unrelated, verify } = await fixture(t);
  assertInvalidRoots(verify, unrelated, cgroupFilesystems, [
    '/../', '/a/..', '/../a/../b', '/..//a', '/.././a', '/../a/', '/../a//deleted', '/a//deleted',
    String.raw`/\056\056/a`, String.raw`/..\057a`,
    String.raw`/../a/\056\056/b`, String.raw`/../\057`, String.raw`/../a\000`,
  ]);
});

test('opaque preservation: cgroup namespace roots are refused on other filesystems', linux, async t => {
  const { unrelated, verify } = await fixture(t);
  assertInvalidRoots(verify, unrelated, ['ext4', 'tmpfs', 'overlay', 'nsfs'], ['/..', '/../../..', '/../name']);
});

test('opaque preservation: malformed or unsupported deleted roots refuse the inventory', linux, async t => {
  const { unrelated, verify } = await fixture(t);
  assertInvalidRoots(verify, unrelated, ['tmpfs'], [
    '//deleted', '///deleted', '/x//y', '/x//deleted/y', '/x//y//deleted', '/x/../y//deleted',
    'x//deleted', '/x//deleted/', String.raw`/x/\057deleted`,
    String.raw`/x/\056\056/y//deleted`, String.raw`/x\057//deleted`, String.raw`/x\000//deleted`,
  ]);
  assertInvalidRoots(verify, unrelated, ['nsfs', ...cgroupFilesystems], ['/x//deleted']);
});

test('opaque preservation: a missing source field or empty filesystem type refuses the inventory', linux, async t => {
  const { unrelated, verify } = await fixture(t);
  const row = mount(unrelated);
  const cases = [
    ['missing source field', (line: string) => line.replace(' - tmpfs fixture rw', ' - tmpfs rw')],
    ['empty filesystem type', (line: string) => line.replace(' - tmpfs fixture rw', ' -  fixture rw')],
  ] as const;
  for (const [label, corrupt] of cases) {
    assert.equal(verify([row]), 'verified', `${label} (ordinary control)`);
    assert.equal(verify([row], { encode: entry => corrupt(mountLine(entry)) }), 'unknown-exclusions', label);
  }
});

test('opaque preservation: legitimate root names remain verifiable even as attachment parents', linux, async t => {
  const { unrelated, targetDirectories, verify } = await fixture(t);
  const child = mount(targetDirectories.candidate, { id: '3', parent: '2', device: '0:3', filesystem: 'ext4' });
  const cases = [
    ['tmpfs', '/deleted'],
    ['tmpfs', String.raw`/x\040(deleted)`],
    ['tmpfs', '/x/deleted'],
    ['tmpfs', '/..x'],
    ['cgroup2', '/..x'],
  ] as const;
  for (const [filesystem, root] of cases) {
    const row = mount(unrelated, { filesystem, root });
    const parent = { ...row, point: path.dirname(child.point) };
    assert.equal(verify([ordinary(row)]), 'verified', `${formLabel(row)} (unrelated control)`);
    assert.equal(verify([row]), 'verified', `${formLabel(row)} (unrelated)`);
    assert.equal(verify([ordinary(parent), child]), 'verified', `${formLabel(row)} (attachment control)`);
    assert.equal(verify([parent, child]), 'verified', `${formLabel(row)} (attachment parent)`);
  }
});

for (const target of ['candidate', 'exclusion'] as const) {
  const expected = target === 'candidate' ? 'unknown' : 'unknown-exclusions';
  const directoryName = target === 'candidate' ? 'the candidate directory' : 'the exclusion';
  for (const placement of ['direct', 'ancestor'] as const) {
    const description = placement === 'direct' ? `directly covers ${directoryName}` : `covers an ancestor of the ${target}`;
    test(`opaque refusal: an opaque mount ${description}`, linux, async t => {
      const { unrelated, targetDirectories, verify } = await fixture(t);
      const directory = targetDirectories[target];
      const point = placement === 'direct' ? directory : path.dirname(directory);
      assertOpaqueForms(rows => verify(rows, { target }), expected, point, (row, plain) => ({
        marked: [row],
        control: [plain.filesystem === 'cgroup2' ? { ...plain, point: unrelated } : plain],
      }));
    });
  }

  test(`opaque refusal: the ${target} mount is attached to an opaque ancestor`, linux, async t => {
    const mounts = await fixture(t);
    const child = mount(path.dirname(mounts[target]), { id: '3', parent: '2', device: '0:3', filesystem: 'ext4' });
    assertOpaqueForms(rows => mounts.verify(rows, { target }), expected, path.dirname(child.point), (row, plain) => ({
      marked: [row, child],
      control: [plain, child],
    }));
  });

  test(`opaque refusal: a direct mount hides an opaque layer at an ancestor of the ${target}`, linux, async t => {
    const { unrelated, targetDirectories, verify } = await fixture(t);
    const point = path.dirname(targetDirectories[target]);
    const top = mount(point, { id: '3', parent: '2', device: '0:3', filesystem: 'ext4' });
    assertOpaqueForms(rows => verify(rows, { target }), expected, point, (row, plain) => ({
      marked: [row, top],
      control: [{ ...plain, point: unrelated }, { ...top, parent: '1' }],
    }));
  });

  test(`opaque refusal: identical deleted layers cannot support the ${target} mount`, linux, async t => {
    const mounts = await fixture(t);
    const point = path.dirname(path.dirname(mounts[target]));
    const lower = mount(point, { root: '/source//deleted' });
    const upper = { ...lower, id: '3', parent: lower.id };
    const child = mount(path.dirname(mounts[target]), { id: '4', parent: upper.id, device: '0:4', filesystem: 'ext4' });
    assertRefused(rows => mounts.verify(rows, { target }), {
      marked: [lower, upper, child],
      control: [ordinary(lower), ordinary(upper), child],
    }, expected, 'matching mount metadata on both ancestor layers');
  });
}

for (const entry of ['directory', 'file'] as const) {
  test(`opaque refusal: an opaque mount covers a ${entry} inside the exclusion`, linux, async t => {
    const { dir, file, exclusion, unrelated, verify } = await fixture(t);
    const create = entry === 'directory' ? dir : file;
    const point = await create(path.join(exclusion, 'nested'));
    const outside = await create(path.join(unrelated, 'nested'));
    assertOpaqueForms(verify, 'unknown-exclusions', point, (row, plain) => ({
      marked: [row],
      control: [entry === 'file' || plain.filesystem === 'cgroup2' ? { ...plain, point: outside } : plain],
    }));
  });
}

test('opaque refusal: an attachment on the exclusion device cannot be proved unrelated', linux, async t => {
  const { dir, exclusion, unrelated, verify } = await fixture(t);
  const volume = mount(path.dirname(exclusion), { filesystem: 'ext4' });
  const parent = mount(unrelated, { id: '3', filesystem: volume.filesystem, device: volume.device, root: '/state//deleted' });
  const child = mount(await dir('unrelated/child'), { id: '4', parent: parent.id, device: '0:4' });
  await dir('unrelated/excluded');
  await dir('work/state/child');
  assertRefused(verify, {
    marked: [volume, parent, child],
    // A second view of the same root must preserve the exclusion's identity.
    control: [volume, { ...ordinary(parent), backing: volume.point }, child],
  }, 'unknown-exclusions', 'unrelated attachment on the exclusion device');
});

test('opaque refusal: a replacement at the deleted name cannot prove the candidate origin', linux, async t => {
  const { root, file, targetDirectories, verify } = await fixture(t);
  const volume = mount(root, { filesystem: 'ext4' });
  const backing = path.dirname(await file('source/deleted/bwrap'));
  const bind = mount(targetDirectories.candidate, {
    id: '3', parent: volume.id, device: volume.device, filesystem: volume.filesystem,
    root: '/source//deleted', backing,
  });
  assertRefused(rows => verify(rows, { target: 'candidate' }), {
    marked: [volume, bind],
    control: [volume, { ...bind, root: '/source/deleted' }],
  }, 'unknown', 'deleted origin and replacement at /source/deleted');
});

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function directDirectoryLink({ link, candidate }: Fixture, point: string) {
  const directory = await link(path.join(point, 'link'), path.dirname(candidate));
  return path.join(directory, 'bwrap');
}

async function intermediateDirectoryLink({ root, link, candidate }: Fixture, point: string, relative = false) {
  const plain = path.join(root, 'plain');
  const target = path.dirname(candidate);
  const inside = await link(path.join(point, 'link'), relative ? path.relative(point, target) : target);
  const outside = await link(path.join(plain, 'dir'), relative ? path.relative(plain, inside) : inside);
  return path.join(outside, 'bwrap');
}

async function twoLinksInsideMount({ link, candidate }: Fixture, point: string) {
  const first = path.join(point, 'first');
  const second = path.join(first, 'second');
  const next = await link(path.join(second, 'bwrap'), candidate);
  const location = await link(path.join(point, 'bwrap'), next);
  return { location, intermediateDirectories: [first, second] };
}

const linkShapes: readonly [string, (mounts: Fixture, point: string) => Promise<string>][] = [
  ['direct directory link', directDirectoryLink],
  ['intermediate directory link', intermediateDirectoryLink],
  ['intermediate file link', async ({ link, candidate }, point) => {
    const inside = await link(path.join(point, 'bwrap'), candidate);
    return link('plain/bwrap', inside);
  }],
  ['relative directory links', (mounts, point) => intermediateDirectoryLink(mounts, point, true)],
  ['two links in sequence', async (mounts, point) => (await twoLinksInsideMount(mounts, point)).location],
];

function nestedLinkMounts(point: string, source = 'fixture') {
  const parent = mount(path.dirname(point), { source });
  return [parent, mount(point, { id: '3', parent: parent.id, device: '0:3', filesystem: 'ext4' })];
}

function ordinaryLinkMounts(point: string, unrelated?: string) {
  const rows = [mount(point)];
  if (unrelated) rows.push(mount(unrelated, { id: '3', device: '0:3', source: '' }));
  return rows;
}

// The upper mount hides the lower one; only the parent chain still reaches it.
function stackedLinkMounts(point: string) {
  const lower = mount(point, { source: '' });
  return [lower, mount(point, { id: '3', parent: lower.id, device: '0:3', filesystem: 'ext4' })];
}

const linkedMountForms: readonly [
  string, (mounts: Fixture, point: string) => MountRow[], ((rows: readonly MountRow[]) => MountRow[])?,
][] = [
  ['an empty-source mount', (_, point) => [mount(point, { source: '' })]],
  ['a deleted bind on the exclusion filesystem', ({ exclusion }, point) => {
    const volume = mount(path.dirname(exclusion), { filesystem: 'ext4' });
    const bind = mount(point, {
      id: '3', device: volume.device, filesystem: volume.filesystem, root: '/source//deleted',
    });
    return [volume, bind];
  }],
  ['a cgroup2 mount with root /..', (_, point) => [mount(point, { filesystem: 'cgroup2', root: '/..' })]],
  ['an ordinary child of a marked mount', (_, point) => nestedLinkMounts(point, '')],
  ['an ordinary mount stacked over a marked mount', (_, point) => stackedLinkMounts(point),
    rows => rows.map(ordinary)],
];

function assertLinkedCandidateControls({ candidate, verify }: Fixture, rows: readonly MountRow[], location: string) {
  assert.equal(realpathSync(location), candidate);
  assert.equal(verify(rows, { paths: [] }), 'verified', 'exclusions alone');
  assert.equal(verify(rows), 'verified', 'resolved executable alone');
}

for (const [shape, createLocation] of linkShapes) {
  for (const [form, createRows, createControl] of linkedMountForms) {
    test(`opaque refusal: ${shape} crosses ${form}`, linux, async t => {
      const mounts = await fixture(t);
      const point = await mounts.dir('links/mounted');
      const location = await createLocation(mounts, point);
      const rows = createRows(mounts, point);
      assertLinkedCandidateControls(mounts, rows, location);
      if (createControl) assert.equal(mounts.verify(createControl(rows), { paths: [location] }), 'verified', 'ordinary stack');
      assert.equal(mounts.verify(rows, { paths: [location] }), 'unknown');
    });
  }

  for (const marked of [false, true]) {
    const label = marked ? 'with an unrelated marked mount' : 'in an unmarked table';
    test(`opaque preservation: ${shape} crosses an ordinary mount ${label}`, linux, async t => {
      const mounts = await fixture(t);
      const point = await mounts.dir('links/mounted');
      const location = await createLocation(mounts, point);
      const rows = ordinaryLinkMounts(point, marked ? mounts.unrelated : undefined);
      assert.equal(realpathSync(location), mounts.candidate);
      assert.equal(mounts.verify(rows, { paths: [location] }), 'verified');
    });
  }
}

for (const entry of ['file', 'directory'] as const) {
  for (const [form, rowsAt] of [
    ['an empty-source mount', (point: string) => [mount(point, { source: '' })]],
    ['a deleted-root mount', (point: string) => [mount(point, { root: '/source//deleted' })]],
    ['an ordinary mount stacked over a marked mount', stackedLinkMounts],
  ] as const) {
    test(`opaque refusal: a ${entry} link is the mount point for ${form}`, linux, async t => {
      const mounts = await fixture(t);
      const { candidate, link, unrelated, verify } = mounts;
      const target = entry === 'file' ? candidate : path.dirname(candidate);
      const point = await link('links/mounted', target);
      const location = entry === 'file' ? point : path.join(point, path.basename(candidate));
      const marked = rowsAt(point);
      assertLinkedCandidateControls(mounts, marked, location);
      assertRefused(rows => verify(rows, { paths: [location] }), {
        marked,
        control: [...marked.map(ordinary), mount(unrelated, { id: '4', device: '0:4', source: '' })],
      }, 'unknown', form);
    });
  }
}

test('opaque preservation: a direct link in an ordinary child of an ordinary mount is verified', linux, async t => {
  const mounts = await fixture(t);
  const point = await mounts.dir('links/mounted');
  const location = await directDirectoryLink(mounts, point);
  const rows = nestedLinkMounts(point);
  assertLinkedCandidateControls(mounts, rows, location);
  assert.equal(mounts.verify(rows, { paths: [location] }), 'verified');
});

test('opaque preservation: a candidate without links is verified with an unrelated marked mount', linux, async t => {
  const { unrelated, verify } = await fixture(t);
  assert.equal(verify([mount(unrelated, { source: '' })]), 'verified');
});

async function fileLinkChain({ candidate, link }: Fixture, length: number) {
  let target = candidate;
  for (let index = 1; index <= length; index++) {
    target = await link(`plain/link-${index}`, target);
  }
  return target;
}

async function swapFileLinkDuringWalk({ candidate, exclusion, link, unrelated }: Fixture, target: string) {
  const intermediate = await link('links/intermediate/bwrap', candidate);
  const location = await link('plain/bwrap', intermediate);
  const replacement = await link('links/replacement', target);
  const mountEvidence = evidence([mount(unrelated, { source: '' })]);
  const verify = (inspectMountEntry = mountEvidence.inspectMountEntry) =>
    verifyBwrapMounts([location], [exclusion], { ...mountEvidence, inspectMountEntry }).kind;
  assert.equal(realpathSync(location), candidate);
  assert.equal(verify(), 'verified', 'stable link');

  // The initial resolution precedes candidate inspection; only the walk visits this directory.
  const walkDirectory = path.dirname(intermediate);
  const inspected: string[] = [];
  const result = verify(name => {
    if (name === candidate || name === walkDirectory) inspected.push(name);
    if (name === walkDirectory) renameSync(replacement, intermediate);
    return mountEvidence.inspectMountEntry(name);
  });
  assert.deepEqual(inspected, [candidate, walkDirectory]);
  assert.equal(readlinkSync(intermediate), target);
  return { location, result, verify };
}

test('opaque refusal: a file link changes destination during the candidate walk', linux, async t => {
  const mounts = await fixture(t);
  const destination = await mounts.file('exec/bin/alternate-bwrap', 0o700);
  const { location, result, verify } = await swapFileLinkDuringWalk(mounts, destination);
  assert.equal(result, 'unknown');
  assert.equal(realpathSync(location), destination);
  assert.equal(verify(), 'verified', 'new destination on its own');
});

test('opaque refusal: a file link change exceeds the candidate walk link limit', linux, async t => {
  for (const [length, expected] of [[40, 'verified'], [41, 'unknown']] as const) {
    const mounts = await fixture(t);
    // The entered and intermediate links count toward the total.
    const target = await fileLinkChain(mounts, length - 2);
    const { result } = await swapFileLinkDuringWalk(mounts, target);
    assert.equal(result, expected, `${length} links`);
  }
});

test('opaque refusal: a file link change walks through a non-directory', linux, async t => {
  const mounts = await fixture(t);
  const target = `${mounts.candidate}/../${path.basename(mounts.candidate)}`;
  const { result } = await swapFileLinkDuringWalk(mounts, target);
  assert.equal(result, 'unknown');
});

for (const marked of [false, true]) {
  const label = marked ? 'with an unrelated marked mount' : 'in an unmarked table';
  test(`opaque preservation: a link cycle is refused ${label}`, linux, async t => {
    const { root, link, unrelated, verify } = await fixture(t);
    const location = path.join(root, 'plain/bwrap');
    const next = await link('plain/next', location);
    await link(location, next);
    const rows = marked ? [mount(unrelated, { source: '' })] : [];
    assert.throws(() => realpathSync(location), { code: 'ELOOP' });
    assert.equal(verify(rows, { paths: [location] }), 'unknown');
  });

  test(`opaque preservation: the candidate walk ${marked ? 'runs' : 'is skipped'} ${label}`, linux, async t => {
    const mounts = await fixture(t);
    const point = await mounts.dir('links/mounted');
    const { location, intermediateDirectories } = await twoLinksInsideMount(mounts, point);
    const mountEvidence = evidence(ordinaryLinkMounts(point, marked ? mounts.unrelated : undefined));
    const inspected: string[] = [];
    const result = verifyBwrapMounts([location], [mounts.exclusion], {
      ...mountEvidence,
      inspectMountEntry: name => {
        inspected.push(name);
        return mountEvidence.inspectMountEntry(name);
      },
    });
    assert.equal(result.kind, 'verified');
    for (const directory of intermediateDirectories) {
      assert.equal(inspected.filter(name => name === directory).length, marked ? 1 : 0, directory);
    }
  });
}

test('opaque preservation: a later excluded location takes precedence over a failed walk', linux, async t => {
  const { candidate, exclusion, file, link, unrelated, verify } = await fixture(t);
  const location = await link(path.join(unrelated, 'bwrap'), candidate);
  const excluded = await file(path.join(exclusion, 'bwrap'), 0o700);
  const rows = [mount(unrelated, { source: '' })];
  assert.equal(verify(rows, { paths: [location] }), 'unknown');
  assert.equal(verify(rows, { paths: [location, excluded] }), 'excluded');
});

test('opaque preservation: a location crossing a marked mount still ends inside the exclusion', linux, async t => {
  const { exclusion, file, link, unrelated, verify } = await fixture(t);
  const excluded = await file(path.join(exclusion, 'bwrap'), 0o700);
  const location = await link(path.join(unrelated, 'bwrap'), excluded);
  assert.equal(verify([mount(unrelated, { source: '' })], { paths: [location] }), 'excluded');
});

for (const [length, expected] of [[40, 'verified'], [41, 'unknown']] as const) {
  test(`opaque preservation: a chain of ${length} links returns ${expected} with an unrelated marked mount`, linux, async t => {
    const mounts = await fixture(t);
    const { candidate, unrelated, verify } = mounts;
    const location = await fileLinkChain(mounts, length);
    if (expected === 'verified') assert.equal(realpathSync(location), candidate);
    else assert.throws(() => realpathSync(location), { code: 'ELOOP' });
    assert.equal(verify([mount(unrelated, { source: '' })], { paths: [location] }), expected);
  });
}
