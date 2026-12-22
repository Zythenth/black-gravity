import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { BwrapMountHistory, verifyBwrapMounts } from '../src/bwrap-mount-trust.js';
import { detectBubblewrap } from '../src/linux-executor.js';
import { directMountEntry, directMountLayout } from './bwrap-mount-fixture.js';

const linux = { skip: process.platform !== 'linux' };
const base = directMountLayout();
const namespaceRoot = 'mnt:[4026532572]';
const namespaceRoots = [namespaceRoot, '/'];

const mountPath = (name: string) => name.replace(/[\\ \t\n]/g, character =>
  '\\' + character.charCodeAt(0).toString(8).padStart(3, '0'));
const nsfs = (point: string, root: string, id = '2', parent = '1') =>
  `${id} ${parent} 0:5 ${root} ${mountPath(point)} rw - nsfs nsfs rw\n`;
const nsfsEntry = (name: string, id = '2') => ({ ...directMountEntry(name, id), device: '0:5' });
const below = (point: string, name: string) => {
  const resolved = path.resolve(name);
  return resolved === point || resolved.startsWith(point + '/');
};
const inspectNsfs = (point: string) => (name: string) =>
  below(point, name) ? nsfsEntry(name) : directMountEntry(name);

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bwrap-nsfs-')));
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
  const candidate = await file('exec/bin/bwrap', 0o700);
  const exclusion = await dir('work/state/excluded');
  const unrelated = await dir('unrelated');
  const evidence = (layout: string, inspectMountEntry = directMountEntry) => ({
    readMountInfo: () => layout, inspectMountEntry,
  });
  const verify = (layout: string, inspectMountEntry = directMountEntry, history?: BwrapMountHistory) =>
    verifyBwrapMounts([candidate], [exclusion], { ...evidence(layout, inspectMountEntry), history }).kind;
  const verifyNamespace = (point: string, root: string) => verify(base + nsfs(point, root), inspectNsfs(point));
  const detect = (layout: string, inspectMountEntry = directMountEntry) => {
    let probes = 0;
    const { available, code } = detectBubblewrap({
      bwrapPath: candidate, untrustedDirectories: [exclusion], ...evidence(layout, inspectMountEntry),
      runner: () => { probes++; return { status: 0, signal: null }; },
    });
    return { available, code, probes };
  };
  return { dir, file, candidate, exclusion, unrelated, verify, verifyNamespace, detect };
}

function assertRefused(check: (root: string) => string, control: (root: string) => string,
  expected: 'unknown' | 'unknown-exclusions') {
  for (const root of namespaceRoots) assert.equal(control(root), 'verified', root);
  assert.deepEqual(namespaceRoots.map(root => ({ root, kind: check(root) })),
    namespaceRoots.map(root => ({ root, kind: expected })));
}

for (const namespace of ['mnt', 'net']) {
  test(`nsfs regression: an unrelated ${namespace} namespace mount leaves the inventory verifiable`, linux, async t => {
    const { file, verifyNamespace } = await fixture(t);
    assert.equal(verifyNamespace(await file(`unrelated/${namespace}`), `${namespace}:[4026532572]`), 'verified');
  });
}

test('nsfs regression: several unrelated namespace mounts allow Bubblewrap probes', linux, async t => {
  const { file, detect } = await fixture(t);
  const mounts = [
    { id: '2', point: await file('unrelated/lxd.mnt'), root: namespaceRoot },
    { id: '3', point: await file('unrelated/shmounts'), root: 'mnt:[4026532583]' },
    { id: '4', point: await file('unrelated/mntns'), root: namespaceRoot },
    { id: '5', point: await file('unrelated/children'), root: 'pid_for_children:[4026532590]' },
  ];
  const layout = base + mounts.map(({ id, point, root }) => nsfs(point, root, id)).join('');
  const result = detect(layout, name => {
    const mount = mounts.find(({ point }) => point === name);
    return mount ? nsfsEntry(name, mount.id) : directMountEntry(name);
  });
  assert.deepEqual(result, { available: true, code: undefined, probes: 3 });
});

test('nsfs preservation: other filesystems refuse a namespace identifier as root', linux, async t => {
  const { unrelated, verify } = await fixture(t);
  for (const filesystem of ['ext4', 'tmpfs', 'proc']) {
    const layout = (root: string) => base + nsfs(unrelated, root).replace(' - nsfs nsfs ', ` - ${filesystem} fixture `);
    assert.equal(verify(layout('/')), 'verified', filesystem);
    assert.equal(verify(layout(namespaceRoot)), 'unknown-exclusions', filesystem);
  }
});

test('nsfs preservation: malformed namespace identifiers refuse the inventory', linux, async t => {
  const { unrelated, verifyNamespace } = await fixture(t);
  assert.equal(verifyNamespace(unrelated, '/'), 'verified');
  for (const root of [
    'mnt:[]', 'mnt:[0]', 'mnt:[0123]', 'mnt:[-123]', 'mnt:[+123]', 'mnt:[0x123]', 'mnt:123',
    'mnt:[123', 'mnt:[123]tail', 'prefix-mnt:[123]', 'MNT:[123]', ':[123]', 'mn t:[123]',
    String.raw`mnt:\133123\135`, String.raw`mn\164:[123]`, 'mnt:[123]/extra', String.raw`mnt:[123]\012`,
  ]) {
    assert.equal(verifyNamespace(unrelated, root), 'unknown-exclusions', JSON.stringify(root));
  }
});

test('nsfs preservation: an unrelated namespace mount can have a slash root', linux, async t => {
  const { file, verifyNamespace } = await fixture(t);
  assert.equal(verifyNamespace(await file('unrelated/legacy'), '/'), 'verified');
});

test('nsfs preservation: a truncated mount row refuses the inventory', linux, async t => {
  const { unrelated, verify } = await fixture(t);
  const row = nsfs(unrelated, '/');
  assert.equal(verify(base + row), 'verified');
  assert.equal(verify(base + row.replace(/ rw\n$/, '\n')), 'unknown-exclusions');
});

test('nsfs preservation: duplicate mount IDs refuse the inventory', linux, async t => {
  const { dir, unrelated, verify } = await fixture(t);
  const layout = base + nsfs(unrelated, '/');
  const second = await dir('second');
  assert.equal(verify(layout + nsfs(second, '/', '3')), 'verified');
  assert.equal(verify(layout + nsfs(second, '/', '2')), 'unknown-exclusions');
});

test('nsfs preservation: a two-mount parent cycle refuses the inventory', linux, async t => {
  const { dir, unrelated, verify } = await fixture(t);
  const child = await dir('unrelated/child');
  const childRow = nsfs(child, '/', '3', '2');
  const inspectParent = inspectNsfs(unrelated);
  const inspect = (name: string) => below(child, name) ? nsfsEntry(name, '3') : inspectParent(name);
  assert.equal(verify(base + nsfs(unrelated, '/') + childRow, inspect), 'verified');
  assert.equal(verify(base + nsfs(unrelated, '/', '2', '3') + childRow, inspect), 'unknown-exclusions');
});

test('nsfs preservation: a changed exclusion directory is refused', linux, async t => {
  const { dir, exclusion, unrelated, verify } = await fixture(t);
  const layout = base + nsfs(unrelated, '/');
  const history = new BwrapMountHistory();
  const replacement = await dir('replacement');
  assert.equal(verify(layout, directMountEntry, history), 'verified');
  assert.equal(verify(layout, name => directMountEntry(name === exclusion ? replacement : name), history), 'unknown-exclusions');
  assert.equal(history.conflicted, true);
});

test('nsfs preservation: a mount history contradiction stays refused after the view returns', linux, async t => {
  const { unrelated, verify } = await fixture(t);
  const layout = base + nsfs(unrelated, '/');
  const changed = layout.replace(' - ext4 fixture ', ' - ext4 replacement ');
  const history = new BwrapMountHistory();
  assert.equal(verify(layout, directMountEntry, history), 'verified');
  assert.equal(verify(changed), 'verified');
  assert.equal(verify(changed, directMountEntry, history), 'unknown-exclusions');
  assert.equal(history.conflicted, true);
  assert.equal(verify(layout, directMountEntry, history), 'unknown-exclusions');
});

for (const target of ['candidate', 'exclusion'] as const) {
  const expected = target === 'candidate' ? 'unknown' : 'unknown-exclusions';

  test(`nsfs refusal: the ${target} is on a namespace filesystem`, linux, async t => {
    const mounts = await fixture(t);
    assertRefused(root => mounts.verifyNamespace(path.dirname(mounts[target]), root),
      root => mounts.verifyNamespace(mounts.unrelated, root), expected);
  });

  test(`nsfs refusal: ${target} ancestor covered by nsfs`, linux, async t => {
    const mounts = await fixture(t);
    const ancestor = path.dirname(path.dirname(mounts[target]));
    assertRefused(root => mounts.verifyNamespace(ancestor, root),
      root => mounts.verifyNamespace(mounts.unrelated, root), expected);
  });

  test(`nsfs refusal: nsfs layer hidden under a direct mount at an ancestor of the ${target}`, linux, async t => {
    const mounts = await fixture(t);
    const ancestor = path.dirname(path.dirname(mounts[target]));
    const check = (root: string, point: string, parent: string) => {
      const inspect = inspectNsfs(point);
      return mounts.verify(
        base + nsfs(point, root) + `3 ${parent} 0:3 / ${mountPath(ancestor)} rw - ext4 fixture rw\n`,
        name => below(ancestor, name) ? { ...directMountEntry(name, '3'), device: '0:3' } : inspect(name));
    };
    assertRefused(root => check(root, ancestor, '2'), root => check(root, mounts.unrelated, '1'), expected);
  });

  async function fileStack(t: TestContext) {
    const { candidate, exclusion, file, unrelated, verify } = await fixture(t);
    const point = target === 'candidate' ? candidate : await file(path.join(exclusion, 'nested'));
    const backing = await file('backing', target === 'candidate' ? 0o700 : 0o600);
    const namespace = await file(path.join(unrelated, 'mnt'));
    const bind = (id: string, parent: string) =>
      `${id} ${parent} 0:1 ${mountPath(backing)} ${mountPath(point)} rw - ext4 fixture rw\n`;
    const layout = base + nsfs(namespace, namespaceRoot, '4');
    const top = bind('3', '2');
    const inspect = (name: string) => {
      if (name === point) return directMountEntry(backing, '3');
      if (name === namespace) return nsfsEntry(name, '4');
      return directMountEntry(name);
    };
    return (root?: string) => {
      const bottom = root === undefined ? bind('2', '1') : nsfs(point, root);
      return verify(layout + bottom + top, inspect);
    };
  }

  const fileAt = target === 'candidate' ? 'the candidate file' : 'a file inside an exclusion';
  test(`nsfs regression: ${fileAt} is accepted when mounted twice at one point`, linux, async t => {
    const verifyStack = await fileStack(t);
    assert.equal(verifyStack(), 'verified');
  });

  test(`nsfs refusal: ${fileAt} is mounted over an nsfs layer`, linux, async t => {
    const verifyStack = await fileStack(t);
    assertRefused(verifyStack, () => verifyStack(), expected);
  });
}

test('nsfs refusal: a namespace mount is directly over an exclusion', linux, async t => {
  const { exclusion, unrelated, verifyNamespace, detect } = await fixture(t);
  for (const root of namespaceRoots) {
    assert.equal(verifyNamespace(unrelated, root), 'verified', root);
    assert.deepEqual(detect(base + nsfs(exclusion, root), inspectNsfs(exclusion)),
      { available: false, code: 'LINUX_BWRAP_EXCLUSIONS_UNVERIFIED', probes: 0 }, root);
  }
});

for (const entry of ['file', 'directory'] as const) {
  test(`nsfs refusal: a namespace mount on a ${entry} inside an exclusion`, linux, async t => {
    const { dir, file, exclusion, unrelated, verifyNamespace } = await fixture(t);
    const create = entry === 'file' ? file : dir;
    const descendant = await create(path.join(exclusion, 'nested'));
    const control = await create(path.join(unrelated, 'nested'));
    assertRefused(root => verifyNamespace(descendant, root), root => verifyNamespace(control, root), 'unknown-exclusions');
  });
}
