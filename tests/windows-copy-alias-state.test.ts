import assert from 'node:assert/strict';
import fs, { type PathLike } from 'node:fs';
import { mkdtemp, mkdir, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { StateStore } from '../src/state-store.js';
import { BridgeError } from '../src/types.js';
import { recoverWindowsCopyAliases, WindowsCopyAliasError, WindowsCopyAliases, withWindowsCopyAlias } from '../src/windows-copy-alias.js';
import { parseSubstList, runWindowsAliasCommand, substLetters, windowsSubst, type WindowsSubst } from '../src/windows-subst.js';

const owner = { pid: 123, start: '3000', session: '0:0xa' };
const dead = { ...owner, pid: 456, start: '2000' };
const currentBoot = '10:1000';
const copy = 'C:\\Temp\\black-gravity-copy-abc';
const foreign = 'C:\\Other';
const recordId = 'b79360dc-b0ab-4a9e-8211-6f0635d49613';

async function fixture(run: (state: string, maps: Map<string, string>, system: WindowsSubst) => Promise<void>) {
  const state = await mkdtemp(path.join(await realpath(os.tmpdir()), 'black-gravity-alias-state-'));
  const maps = new Map<string, string>();
  const system: WindowsSubst = {
    async temporaryRoot() { return 'C:\\Temp'; },
    async canonicalCopy(directory) { return directory; },
    async boot() { return currentBoot; },
    async previousBoot() { return false; },
    async owner() { return owner; },
    async ownerExitProven(value) { return value.pid === dead.pid && value.start === dead.start; },
    async list() { return new Map(maps); },
    async driveExists(letter) { return maps.has(letter); },
    async identity(directory) {
      return directory === copy || maps.get(directory.slice(0, 2)) === copy ? '1:101' : '1:102';
    },
    async create(letter, target) {
      if (maps.has(letter)) return false;
      maps.set(letter, target);
      return true;
    },
    async remove(letter) { maps.delete(letter); },
  };
  try { await run(state, maps, system); }
  finally { await rm(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}

async function entries(state: string) {
  const directory = path.join(state, 'windows-copy-aliases');
  return Promise.all((await readdir(directory)).map(async name => JSON.parse(await readFile(path.join(directory, name), 'utf8'))));
}

async function seed(state: string, fields: Record<string, unknown> = {}) {
  const directory = path.join(state, 'windows-copy-aliases');
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, `${recordId}.json`), JSON.stringify({
    version: 4, boot: currentBoot, id: recordId, letter: 'Z:', copy,
    identity: '1:101', owner: dead, phase: 'intent', incidents: [], ...fields,
  }));
}

test('non-Windows alias entry explicitly refuses and recovery does not touch state', { skip: process.platform === 'win32' }, async () => {
  await fixture(async state => {
    await assert.rejects(withWindowsCopyAlias(state, copy, () => assert.fail('alias callback ran')), { code: 'WINDOWS_COPY_ALIAS_UNAVAILABLE' });
    assert.deepEqual(await recoverWindowsCopyAliases(state), []);
    assert.deepEqual(await readdir(state), []);
  });
});

test('the console listing must be lossless ASCII, unique, and fully recognized', () => {
  assert.deepEqual([...parseSubstList(Buffer.from(`Z:\\: => ${copy}\r\n`))], [['Z:', copy]]);
  assert.throws(() => parseSubstList(Buffer.from([0x80])), { code: 'WINDOWS_COPY_ALIAS_LIST_UNVERIFIED' });
  assert.throws(() => parseSubstList(Buffer.from('plain output')), { code: 'WINDOWS_COPY_ALIAS_LIST_UNVERIFIED' });
  assert.throws(() => parseSubstList(Buffer.from(`Z:\\: => ${copy}\r\nz:\\: => ${foreign}\r\n`)), { code: 'WINDOWS_COPY_ALIAS_LIST_UNVERIFIED' });
  assert.deepEqual([...parseSubstList(Buffer.from(`P:\\: => C:\\João\\work\r\nY:\\: => C:\\Jo?o\\work\r\nZ:\\: => ${copy}`))],
    [['P:', null], ['Y:', null], ['Z:', copy]]);
});

test('non-ASCII and noncanonical copies are refused, and abort precedes mutation', async () => {
  await fixture(async (state, maps, system) => {
    const aliases = new WindowsCopyAliases(state, system);
    const use = () => assert.fail('alias callback ran');
    await assert.rejects(aliases.withAlias(`${copy}é`, use), { code: 'WINDOWS_COPY_ALIAS_ENCODING' });
    await assert.rejects(aliases.withAlias('C:\\other\\black-gravity-copy-abc', use), { code: 'WINDOWS_COPY_ALIAS_UNSAFE_COPY' });
    const abort = AbortSignal.abort(new Error('already aborted'));
    await assert.rejects(aliases.withAlias(copy, use, abort), /already aborted/);
    assert.deepEqual(await readdir(state), []);
    assert.equal(maps.size, 0);
  });
});

test('each collision is journaled before trying the next letter, with a finite attempt limit', async () => {
  await fixture(async (state, maps, system) => {
    const calls: string[] = [];
    system.create = async letter => {
      const records = await entries(state);
      assert.equal(records.filter(record => record.phase === 'intent').length, 1);
      assert.equal(records.find(record => record.phase === 'intent').letter, letter);
      calls.push(letter);
      maps.set(letter, foreign);
      return false;
    };
    await assert.rejects(new WindowsCopyAliases(state, system).withAlias(copy, () => assert.fail('used a foreign alias')),
      { code: 'WINDOWS_COPY_ALIAS_NO_FREE_LETTER' });
    assert.deepEqual(calls, substLetters);
    assert.deepEqual([...maps.values()], substLetters.map(() => foreign));
    assert.ok((await entries(state)).every(record => record.phase === 'not-created'));
  });
});

test('an uncertain creation never hands out the letter or guesses that it can remove it', async () => {
  await fixture(async (state, maps, system) => {
    system.create = async (letter, target) => {
      maps.set(letter, target);
      throw new Error('command completion could not be observed');
    };
    await assert.rejects(new WindowsCopyAliases(state, system).withAlias(copy, () => assert.fail('unconfirmed alias was used')),
      (error: unknown) => error instanceof WindowsCopyAliasError && error.receipt.cleanup === 'inconclusive');
    assert.equal(maps.get('Z:'), copy);
  });
});

test('an active journal excludes its reserved letter even if it is not currently mapped', async () => {
  await fixture(async (state, maps, system) => {
    await seed(state, { owner, copy: `${copy}-other`, phase: 'confirmed' });
    const aliases = new WindowsCopyAliases(state, system);
    const { receipt } = await aliases.withAlias(copy, root => assert.equal(root, 'Y:\\'));
    assert.equal(receipt.phase, 'closed');
    assert.equal(maps.size, 0);
    assert.equal((await entries(state)).find(record => record.id === recordId)?.phase, 'confirmed');
  });
});

test('owner exit, matching logon, and matching copy identity are all required for recovery', async () => {
  for (const variant of ['live', 'ambiguous-pid-reuse', 'different-logon', 'absent', 'matching', 'different-identity'] as const) {
    await fixture(async (state, maps, system) => {
      const recordedOwner = variant === 'live' ? owner : variant === 'ambiguous-pid-reuse' ? { ...dead, start: '1999' }
        : variant === 'different-logon' ? { ...dead, session: '0:0xb' } : dead;
      await seed(state, { owner: recordedOwner });
      if (variant !== 'absent') maps.set('Z:', copy);
      maps.set('Y:', foreign);
      if (variant === 'different-identity') system.identity = async () => '1:999';
      let removals = 0;
      system.remove = async letter => {
        const [record] = await entries(state);
        assert.equal(record.phase, 'removal-started');
        assert.ok(record.removalStarted);
        assert.equal(letter, 'Z:');
        removals++;
        maps.delete(letter);
      };
      const [result] = await new WindowsCopyAliases(state, system).recover();
      assert.equal(removals, variant === 'matching' ? 1 : 0, variant);
      assert.equal(result?.phase, variant === 'matching' || variant === 'absent' ? 'closed'
        : variant === 'different-identity' ? 'divergent' : 'intent', variant);
      assert.equal(result?.recovery, variant === 'different-logon' ? 'unobservable' : undefined, variant);
      assert.equal(maps.get('Y:'), foreign);
    });
  }
});

test('a journaled removal is observed only, and its incident survives closing the record', async () => {
  for (const target of [undefined, copy, foreign, 'unreadable', 'undecodable']) {
    await fixture(async (state, maps, system) => {
      await seed(state, { phase: 'removal-started', removalStarted: '2026-12-10T00:00:00.000Z' });
      if (target) maps.set('Z:', target);
      const list = system.list;
      if (target === 'unreadable') system.list = async () => { throw new Error('listing unreadable'); };
      if (target === 'undecodable') system.list = async () => new Map([['Z:', null]]);
      let removals = 0;
      system.remove = async () => { removals++; };
      const aliases = new WindowsCopyAliases(state, system);
      const [first] = await aliases.recover();
      const expected = target === foreign || target === 'undecodable' ? 'divergent' : 'inconclusive';
      assert.equal(first?.cleanup, target ? expected : 'absent');
      system.list = list;
      if (target) {
        const [present] = await aliases.recover();
        assert.equal(present?.phase, expected);
        assert.equal(maps.get('Z:'), target);
      }
      maps.delete('Z:');
      const [resolved] = await aliases.recover();
      assert.equal(resolved?.phase, 'closed');
      assert.deepEqual(resolved?.incidents, first?.incidents);
      const [onDisk] = await entries(state);
      assert.deepEqual(onDisk.incidents, first?.incidents);
      assert.equal(removals, 0);
    });
  }
});

test('malformed journals do not authorize removal', async () => {
  await fixture(async (state, maps, system) => {
    await seed(state, { letter: 'C:' });
    maps.set('C:', foreign);
    system.remove = async () => assert.fail('an invalid record authorized removal');
    await assert.rejects(new WindowsCopyAliases(state, system).recover(), { code: 'WINDOWS_COPY_ALIAS_STATE_INVALID' });
    assert.equal(maps.get('C:'), foreign);
  });
});

test('journals using a logon SID or an ambiguous high LUID word are rejected before probing drives', async () => {
  for (const fields of [
    { version: 1, boot: undefined, owner: { ...dead, session: '1000:0-10' } },
    { version: 2, owner: { ...dead, session: '0-10' } },
    { version: 3, owner: { ...dead, session: '10:0xa' } },
  ]) {
    await fixture(async (state, maps, system) => {
      await seed(state, fields);
      maps.set('Z:', copy);
      system.list = async () => assert.fail('an obsolete journal reached the DOS namespace');
      await assert.rejects(new WindowsCopyAliases(state, system).recover(), { code: 'WINDOWS_COPY_ALIAS_STATE_INVALID' });
      assert.equal(maps.get('Z:'), copy);
    });
  }
});

test('a junction above the configured state is allowed with or without an alias journal', async () => {
  await fixture(async (root, maps, system) => {
    const physical = path.join(root, 'physical');
    const link = path.join(root, 'redirected');
    await mkdir(path.join(physical, 'state'), { recursive: true });
    await symlink(physical, link, 'junction');
    const state = path.join(link, 'state');
    const aliases = new WindowsCopyAliases(state, system);
    assert.deepEqual(await aliases.recover(), []);
    await seed(state);
    maps.set('Z:', copy);
    assert.equal((await aliases.recover())[0]?.phase, 'closed');
    assert.equal(maps.has('Z:'), false);
  });
});

test('a proven previous boot closes the journal without looking at the current drive namespace', async () => {
  await fixture(async (state, maps, system) => {
    let current = dead;
    let boot = '10:1000';
    system.owner = async () => current;
    system.boot = async () => boot;
    system.previousBoot = async (recorded, observed) => recorded === '10:1000' && observed === '20:2000';
    system.remove = async () => { throw new Error('removal did not happen'); };
    const aliases = new WindowsCopyAliases(state, system);
    const { receipt } = await aliases.withAlias(copy, () => {});
    assert.equal(receipt.phase, 'divergent');
    current = owner;
    boot = '20:2000';
    maps.set('Z:', foreign);
    system.list = async () => assert.fail('current DOS namespace was queried for an earlier boot');
    system.ownerExitProven = async () => assert.fail('the current PID table was queried for an earlier boot');
    const [closed] = await aliases.recover();
    assert.equal(closed?.phase, 'closed');
    assert.deepEqual(closed?.incidents, receipt.incidents);
    assert.equal((await entries(state))[0]?.phase, 'closed');
    system.canonicalCopy = async () => { throw Object.assign(new Error('copy gone'), { code: 'ENOENT' }); };
    await aliases.recover();
    assert.deepEqual((await entries(state))[0]?.incidents, receipt.incidents);
    assert.equal(maps.get('Z:'), foreign);
  });
});

test('a different boot without proof remains observable in diagnostics only', async () => {
  await fixture(async (state, maps, system) => {
    await seed(state, { boot: '1:2' });
    maps.set('Z:', foreign);
    system.list = async () => assert.fail('queried an unverified namespace');
    system.ownerExitProven = async () => assert.fail('compared a PID across unverified boots');
    const [result] = await new WindowsCopyAliases(state, system).recover();
    assert.equal(result?.phase, 'intent');
    assert.equal(result?.recovery, 'unobservable');
    assert.equal(maps.get('Z:'), foreign);
  });
});

test('a subst refusal on an apparently free letter advances to the next one', async () => {
  await fixture(async (state, maps, system) => {
    const create = system.create;
    system.create = async (letter, target) => letter === 'Z:' ? false : create(letter, target);
    const { receipt } = await new WindowsCopyAliases(state, system).withAlias(copy, root => assert.equal(root, 'Y:\\'));
    assert.equal(receipt.cleanup, 'absent');
    assert.equal((await entries(state)).find(entry => entry.letter === 'Z:')?.phase, 'not-created');
    assert.equal(maps.size, 0);
  });
});

test('an undecodable foreign mapping does not block an ASCII copy or become a free letter', async () => {
  await fixture(async (state, _maps, system) => {
    const list = system.list;
    system.list = async () => new Map<string, string | null>([['Z:', null], ...await list()]);
    const { receipt } = await new WindowsCopyAliases(state, system).withAlias(copy, root => assert.equal(root, 'Y:\\'));
    assert.equal(receipt.cleanup, 'absent');
    assert.equal((await system.list()).get('Z:'), null);
  });
});

test('a pre-removal query failure leaves retryable work for maintenance by the live owner', async () => {
  await fixture(async (state, maps, system) => {
    const list = system.list;
    const { receipt, value } = await new WindowsCopyAliases(state, system).withAlias(copy, () => {
      system.list = async () => { throw new Error('temporarily unreadable listing'); };
      return 42;
    });
    assert.equal(value, 42);
    assert.equal(receipt.cleanup, 'pending');
    assert.equal(receipt.phase, 'confirmed');
    assert.equal((await entries(state))[0]?.removalStarted, undefined);
    system.list = list;
    system.ownerExitProven = async () => assert.fail('checked exit instead of resuming owned cleanup');
    const [recovered] = await new WindowsCopyAliases(state, system).recover();
    assert.equal(recovered?.cleanup, 'absent');
    assert.equal(maps.has(receipt.letter), false);
  });
});

test('cleanup retries a transient generic state lock denial', async t => {
  await fixture(async (state, maps, system) => {
    let denied = false;
    const acquire = StateStore.prototype.acquire;
    const { receipt, value } = await new WindowsCopyAliases(state, system).withAlias(copy, () => {
      t.mock.method(StateStore.prototype, 'acquire', function (this: StateStore, name: string) {
        if (!denied) {
          denied = true;
          throw new BridgeError('STATE_BUSY', 'forced Windows lock delete-pending');
        }
        return acquire.call(this, name);
      });
      return 42;
    });
    assert.equal(denied, true);
    assert.equal(value, 42);
    assert.equal(receipt.cleanup, 'absent');
    assert.equal(maps.size, 0);
  });
});

test('the callback result survives an exhausted cleanup lock and maintenance resumes the owned cleanup', async t => {
  await fixture(async (state, maps, system) => {
    const aliases = new WindowsCopyAliases(state, system);
    let calls = 0;
    let blocked = false;
    const acquire = StateStore.prototype.acquire;
    t.mock.method(StateStore.prototype, 'acquire', function (this: StateStore, name: string) {
      if (blocked) throw new BridgeError('STATE_BUSY', 'forced cleanup lock contention');
      return acquire.call(this, name);
    });
    const { receipt, value } = await aliases.withAlias(copy, () => {
      blocked = true;
      t.mock.method(performance, 'now', () => ++calls * 31000);
      return 42;
    });
    assert.equal(value, 42);
    assert.equal(receipt.cleanup, 'pending');
    assert.equal(maps.get(receipt.letter), copy);
    assert.equal((await entries(state))[0]?.removalStarted, undefined);
    blocked = false;
    t.mock.restoreAll();
    const [recovered] = await new WindowsCopyAliases(state, system).recover();
    assert.equal(recovered?.cleanup, 'absent');
    assert.equal(maps.size, 0);
  });
});

test('a dangling alias to a deleted copy can be removed and clean terminal journals can then be pruned', async () => {
  await fixture(async (state, maps, system) => {
    const missing = Object.assign(new Error('directory gone'), { code: 'ENOENT' });
    const aliases = new WindowsCopyAliases(state, system);
    const { receipt } = await aliases.withAlias(copy, () => {
      system.identity = async () => { throw missing; };
      system.canonicalCopy = async () => { throw missing; };
    });
    assert.equal(receipt.cleanup, 'absent');
    assert.equal(maps.size, 0);
    await aliases.recover();
    assert.deepEqual(await entries(state), []);
  });
});

test('a new TEMP does not prevent confirming absence in the recorded logon', async () => {
  await fixture(async (state, _maps, system) => {
    await seed(state, { version: 3 });
    system.temporaryRoot = async () => 'C:\\OtherTemp';
    let removals = 0;
    system.create = async () => assert.fail('recovery issued creation');
    system.remove = async () => { removals++; };
    assert.equal((await new WindowsCopyAliases(state, system).recover())[0]?.phase, 'closed');
    assert.equal(removals, 0);
  });
});

test('sharing a logon SID does not authorize recovery in a different authentication session', async () => {
  await fixture(async (state, maps, system) => {
    // The elevated token sees an empty DOS namespace even though the normal token's mapping persists.
    const normalMappings = new Map([['Z:', copy]]);
    const sharedLogonSid = 'S-1-5-5-0-10';
    const token = (luid: string) => windowsSubst(async (name, args) => {
      if (name === 'klist.exe') {
        assert.deepEqual(args, ['tickets']);
        return output(`Current LogonId is ${luid}`);
      }
      if (name === 'whoami.exe') return output(sharedLogonSid);
      return output(owner.start);
    });
    await seed(state, { owner: { ...await token('0:0x123').owner(), pid: dead.pid } });
    system.owner = () => token('0:0x456').owner();
    let pidProbes = 0, driveQueries = 0;
    system.ownerExitProven = async () => { pidProbes++; return true; };
    system.list = async () => { driveQueries++; return new Map(maps); };
    assert.equal(maps.has('Z:'), false);
    const [result] = await new WindowsCopyAliases(state, system).recover();
    assert.equal(result?.recovery, 'unobservable');
    assert.equal((await entries(state))[0]?.phase, 'intent');
    assert.equal(normalMappings.get('Z:'), copy);
    assert.equal(pidProbes, 0);
    assert.equal(driveQueries, 0);
  });
});

function output(stdout: string) {
  return { stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) };
}

async function assertProbeFailure(result: Promise<unknown>, code: string, fields: Record<string, unknown>) {
  await assert.rejects(result, (error: unknown) => {
    assert.ok(error instanceof BridgeError);
    assert.equal(error.code, code);
    const reason = (error as BridgeError & { reason?: Record<string, unknown> }).reason;
    assert.ok(reason, error.message);
    for (const [key, value] of Object.entries(fields)) assert.equal(reason[key], value, error.message);
    return true;
  });
}

test('the authentication probe normalizes the English header and synthetic labels and high words', async () => {
  for (const [header, expected] of [
    ['Current LogonId is 0:0x123', '0:0x123'],
    ['Synthetic translated label: 10:0x0005 (session)', 'a:0x5'],
    ['0x0000000A:0x05 synthetic translated label', 'a:0x5'],
    ['Synthetic: 4294967295:0xFFFFFFFF', 'ffffffff:0xffffffff'],
    ['Synthetic signed high word: -1:0x5', 'ffffffff:0x5'],
  ] as const) {
    const system = windowsSubst(async name => output(name === 'klist.exe' ? header : owner.start));
    assert.equal((await system.owner()).session, expected);
  }
});

test('the authentication probe rejects missing, ambiguous, and out-of-range values and LocalSystem', async () => {
  for (const header of ['Current LogonId is unknown', 'Current LogonId is 0:0x123 and 0:0x456',
    'Current LogonId is 4294967296:0x1', 'Current LogonId is 0:0x100000000', 'Current LogonId is 0:0x03E7']) {
    const system = windowsSubst(async () => output(header));
    await assertProbeFailure(system.owner(), 'WINDOWS_COPY_ALIAS_OWNER_UNVERIFIED', {
      executable: 'klist.exe', probe: 'authentication-id', kind: header.endsWith('03E7') ? 'local-system' : 'invalid-output',
    });
  }
});

test('the klist command drains a large tail after its bounded header and reads EOF on stdin', async () => {
  const result = await runWindowsAliasCommand(process.execPath, ['-e', `
    process.stdin.on('end', () => {
      process.stdout.write('\\r\\nCurrent Logon');
      process.stdout.write('Id is 0:0x123\\r\\n');
      process.stdout.write('0:0x456 ' + 'x'.repeat(128 * 1024));
    });
    process.stdin.resume();
  `], 'klist');
  assert.equal(result.stdout.toString().trim(), 'Current LogonId is 0:0x123');
  const system = windowsSubst(async name => name === 'klist.exe' ? result : output(owner.start));
  assert.equal((await system.owner()).session, '0:0x123');
  const oversized = windowsSubst(() => runWindowsAliasCommand(process.execPath,
    ['-e', "process.stdout.write('x'.repeat(2048))"], 'klist'));
  await assertProbeFailure(oversized.owner(), 'WINDOWS_COPY_ALIAS_OWNER_UNVERIFIED', { kind: 'output-limit' });
});

test('PowerShell and subst launch with stdin closed and keep their complete bounded stdout', async () => {
  for (const kind of ['powershell', 'subst'] as const) {
    const result = await runWindowsAliasCommand(process.execPath, ['-e', `
      process.stdin.on('end', () => process.stdout.write('first\\nsecond\\n'));
      process.stdin.resume();
    `], kind);
    assert.equal(result.stdout.toString(), 'first\nsecond\n');
  }
});

test('a failing klist exit after a valid header preserves its code and only safe stderr', async () => {
  const script = `
    process.stdout.write('Current LogonId is 0:0x123\\n');
    process.stderr.write('Access is denied: C:\\\\private folder\\\\secret.txt; TOKEN=private-value\\n');
    process.exitCode = 7;
  `;
  const system = windowsSubst(() => runWindowsAliasCommand(process.execPath, ['-e', script], 'klist'));
  await assertProbeFailure(system.owner(), 'WINDOWS_COPY_ALIAS_OWNER_UNVERIFIED', {
    executable: 'klist.exe', probe: 'authentication-id', kind: 'exit', exitCode: 7, stderr: 'Access is denied',
  });
});

test('failure to spawn klist is visible and recovery does not touch letters', async () => {
  await fixture(async (state, maps, system) => {
    await seed(state);
    maps.set('Z:', copy);
    system.owner = windowsSubst(() => runWindowsAliasCommand(path.join(state, 'missing-klist.exe'), [], 'klist')).owner;
    let lists = 0, removals = 0;
    system.list = async () => { lists++; return maps; };
    system.remove = async () => { removals++; };
    await assertProbeFailure(new WindowsCopyAliases(state, system).recover(), 'WINDOWS_COPY_ALIAS_OWNER_UNVERIFIED', {
      executable: 'klist.exe', probe: 'authentication-id', kind: 'spawn', errorCode: 'ENOENT',
    });
    assert.equal(lists, 0);
    assert.equal(removals, 0);
    assert.equal((await entries(state))[0]?.phase, 'intent');
  });
});

test('stderr from a subst listing is not evidence of an empty drive namespace', async () => {
  const system = windowsSubst(async () => ({ stdout: Buffer.alloc(0), stderr: Buffer.from('listing failed') }));
  await assert.rejects(system.list(), { code: 'WINDOWS_COPY_ALIAS_LIST_UNVERIFIED' });
});

test('a failed boot or owner probe is an error without touching a recorded mapping', async () => {
  for (const probe of ['current-boot', 'previous-boot', 'owner']) {
    await fixture(async (state, maps, system) => {
      await seed(state, probe === 'previous-boot' ? { boot: '1:2' } : {});
      maps.set('Z:', copy);
      let removals = 0;
      system.remove = async () => { removals++; };
      if (probe === 'current-boot') system.boot = async () => undefined;
      if (probe === 'previous-boot') system.previousBoot = async () => { throw new BridgeError('WINDOWS_COPY_ALIAS_BOOT_UNVERIFIED', 'forced event query failure'); };
      if (probe === 'owner') system.owner = async () => { throw new BridgeError('WINDOWS_COPY_ALIAS_OWNER_UNVERIFIED', 'forced owner query failure'); };
      await assert.rejects(new WindowsCopyAliases(state, system).recover(),
        probe === 'previous-boot'
          ? { code: 'WINDOWS_COPY_ALIAS_BOOT_UNVERIFIED', message: /forced event query failure \(alias record [a-f0-9-]+\)/ }
          : { code: probe === 'owner' ? 'WINDOWS_COPY_ALIAS_OWNER_UNVERIFIED' : 'WINDOWS_COPY_ALIAS_BOOT_UNVERIFIED' });
      assert.equal(removals, 0);
      assert.equal(maps.get('Z:'), copy);
      assert.equal((await entries(state))[0]?.phase, 'intent');
    });
  }
});

test('missing earlier boot evidence does not prevent recovery of a current boot alias', async () => {
  await fixture(async (state, maps, system) => {
    await seed(state, { boot: '1:2', copy: `${copy}-previous` });
    const directory = path.join(state, 'windows-copy-aliases');
    const olderFile = path.join(directory, `${recordId}.json`);
    const older = await readFile(olderFile, 'utf8');
    const currentId = '0ac750e4-bff2-4c14-94fc-5d7af2503d69';
    await writeFile(path.join(directory, `${currentId}.json`), JSON.stringify({
      ...JSON.parse(older), id: currentId, boot: currentBoot, letter: 'Y:', copy,
    }));
    maps.set('Z:', foreign);
    maps.set('Y:', copy);
    system.previousBoot = windowsSubst(async () => ({
      stdout: Buffer.alloc(0), stderr: Buffer.from('NoMatchingEventsFound'),
    })).previousBoot;
    const removals: string[] = [];
    system.remove = async letter => {
      removals.push(letter);
      maps.delete(letter);
    };
    let message = '';
    let reason: unknown;
    await assert.rejects(new WindowsCopyAliases(state, system).recover(), (error: unknown) => {
      assert.ok(error instanceof BridgeError);
      assert.equal(error.code, 'WINDOWS_COPY_ALIAS_BOOT_UNVERIFIED');
      message = error.message;
      reason = 'reason' in error ? error.reason : undefined;
      return true;
    });
    assert.deepEqual(removals, ['Y:']);
    assert.equal(maps.get('Z:'), foreign);
    assert.equal(await readFile(olderFile, 'utf8'), older);
    assert.equal((await entries(state)).find(record => record.id === currentId)?.phase, 'closed');
    assert.ok(message.includes(recordId) && message.includes('NoMatchingEventsFound'), message);
    assert.ok(!message.includes(state), message);
    assert.deepEqual(reason, {
      executable: 'powershell.exe', probe: 'previous-boot', kind: 'stderr', exitCode: 0, stderr: 'NoMatchingEventsFound', recordId,
    });
  });
});

test('boot proof checks the exact kernel event and reports missing events and query failures', async () => {
  let result = '10:1000';
  const system = windowsSubst(async (name, args) => {
    assert.ok(name.endsWith('powershell.exe'));
    assert.match(args.join(' '), /Provider\[@Name="Microsoft-Windows-Kernel-General"\] and EventID=12 and EventRecordID=10/);
    if (result === 'error') throw new Error('forced System event log access failure');
    return output(result);
  });
  assert.equal(await system.previousBoot('10:1000', '11:500'), true, 'event order must not depend on a wall clock adjustment');
  result = '10:999';
  assert.equal(await system.previousBoot('10:1000', '11:500'), false);
  result = '';
  await assertProbeFailure(system.previousBoot('10:1000', '11:500'), 'WINDOWS_COPY_ALIAS_BOOT_UNVERIFIED',
    { probe: 'previous-boot', kind: 'invalid-output' });
  result = 'error';
  await assertProbeFailure(system.previousBoot('10:1000', '11:500'), 'WINDOWS_COPY_ALIAS_BOOT_UNVERIFIED',
    { executable: 'powershell.exe', probe: 'previous-boot', kind: 'spawn' });
  assert.equal(await windowsSubst(async () => output('11:500')).boot(), '11:500');
  const missing = windowsSubst(() => runWindowsAliasCommand(process.execPath, ['-e',
    "process.stderr.write('NoMatchingEventsFound,Microsoft.PowerShell.Commands.GetWinEventCommand'); process.exitCode = 1;"], 'powershell'));
  await assertProbeFailure(missing.boot(), 'WINDOWS_COPY_ALIAS_BOOT_UNVERIFIED', {
    executable: 'powershell.exe', probe: 'current-boot', kind: 'exit', exitCode: 1, stderr: 'NoMatchingEventsFound',
  });
});

test('owner start is journaled as raw FILETIME and distinguishes PID reuse within one millisecond', async () => {
  await fixture(async (state, _maps, system) => {
    const start = '133801632000000000';
    const pid = process.pid === dead.pid ? dead.pid + 1 : dead.pid;
    const adapter = windowsSubst(async (name, args) => {
      if (name === 'klist.exe') return output('Current LogonId is 0:0xa');
      const script = args.join(' ');
      if (script.includes('Where-Object')) {
        assert.ok(script.includes(`(Get-Process -Id ${pid}).StartTime.ToFileTimeUtc()`));
        return output('133801632000000003\r\n0');
      }
      assert.ok(script.includes(`(Get-Process -Id ${process.pid}).StartTime.ToFileTimeUtc()`));
      return output(start);
    }, () => false);
    system.owner = adapter.owner;
    const aliases = new WindowsCopyAliases(state, system);
    await aliases.withAlias(copy, async () => {
      const [record] = await entries(state);
      assert.equal(record.owner.start, start);
      assert.equal(await adapter.ownerExitProven({ ...owner, pid, start }), true);
      assert.equal(await adapter.ownerExitProven({ ...owner, pid, start: '133801632000000003' }), false);
    });
  });
});

test('owner exit proof rejects denied access or a running subst and accepts a later creation time', async () => {
  let result = 'denied';
  let absent = false;
  const system = windowsSubst(async (_name, args) => {
    assert.match(args.join(' '), /ProcessName -eq 'subst'/);
    if (result === 'denied') throw Object.assign(new Error('Access is denied'), { code: 'EPERM' });
    return output(result);
  }, () => absent);
  assert.equal(await system.ownerExitProven(dead), false);
  result = '3000\r\n1';
  assert.equal(await system.ownerExitProven(dead), false);
  result = '3000\r\n0';
  assert.equal(await system.ownerExitProven(dead), true);
  result = '2000\r\n0';
  assert.equal(await system.ownerExitProven(dead), false);
  absent = true;
  result = '1';
  assert.equal(await system.ownerExitProven(dead), false);
  result = '0';
  assert.equal(await system.ownerExitProven(dead), true);
});

test('a failed owner exit probe reports a sanitized reason without proving exit', async t => {
  const write = t.mock.method(process.stderr, 'write');
  const pid = process.pid === dead.pid ? dead.pid + 1 : dead.pid;
  const system = windowsSubst(async () => ({
    stdout: Buffer.alloc(0), stderr: Buffer.from(String.raw`Access is denied: C:\private\owner.txt`),
  }), () => false);
  let exited: boolean;
  try { exited = await system.ownerExitProven({ ...dead, pid }); }
  finally { write.mock.restore(); }
  assert.equal(exited, false);
  assert.equal(write.mock.callCount(), 1);
  const diagnostic = String(write.mock.calls[0]?.arguments[0]);
  assert.match(diagnostic, /WINDOWS_COPY_ALIAS_OWNER_UNVERIFIED: .*"probe":"owner-exit".*"stderr":"Access is denied"/);
  assert.doesNotMatch(diagnostic, /private/);
});

test('an unreadable replacement is a retained divergence before either removal check or after deletion', async () => {
  for (const when of ['initial', 'final', 'after'] as const) {
    await fixture(async (state, maps, system) => {
      const identity = system.identity;
      let used: string | undefined;
      let removals = 0;
      system.list = async () => new Map([...maps].map(([letter, target]) => [letter, target === foreign ? null : target]));
      system.identity = async directory => {
        const id = await identity(directory);
        if (when === 'final' && used && directory === `${used}\\`) maps.set(used, foreign);
        return id;
      };
      system.remove = async letter => {
        removals++;
        maps.set(letter, foreign);
      };
      const aliases = new WindowsCopyAliases(state, system);
      const { receipt } = await aliases.withAlias(copy, root => {
        used = root.slice(0, 2);
        if (when === 'initial') maps.set(used, foreign);
      });
      assert.equal(receipt.cleanup, 'divergent', when);
      system.ownerExitProven = async () => true;
      assert.equal((await aliases.recover())[0]?.phase, 'divergent');
      assert.equal(maps.get(receipt.letter), foreign);
      maps.delete(receipt.letter);
      const [closed] = await aliases.recover();
      assert.equal(closed?.phase, 'closed');
      assert.deepEqual(closed?.incidents, receipt.incidents);
      assert.equal(closed?.incidents.length, 1);
      assert.equal(removals, when === 'after' ? 1 : 0);
    });
  }
});

test('a quarantined live owner remains untouched even when its drive is absent', async () => {
  await fixture(async (state, maps, system) => {
    await seed(state, { owner, phase: 'divergent',
      incidents: [{ kind: 'divergent', reason: 'target-changed', at: '2026-12-10T00:00:00.000Z' }] });
    assert.equal(maps.has('Z:'), false);
    let lists = 0;
    system.list = async () => { lists++; return new Map(); };
    const [result] = await new WindowsCopyAliases(state, system).recover();
    assert.equal(result?.phase, 'divergent');
    assert.equal((await entries(state))[0]?.phase, 'divergent');
    assert.equal(lists, 0);
  });
});

test('one denied removal journal write triggers a fresh check before publishing or removing', async t => {
  const renameSync = fs.renameSync;
  for (const replaced of [false, true]) {
    try {
      await fixture(async (state, maps, system) => {
        const steps: string[] = [];
        let rejectOnce = true;
        let active = false;
        let letter: string | undefined;
        t.mock.method(fs, 'renameSync', (from: PathLike, to: PathLike) => {
          if (active && String(to).endsWith('.json') && JSON.parse(fs.readFileSync(from, 'utf8')).phase === 'removal-started') {
            steps.push('publish');
            if (rejectOnce) {
              rejectOnce = false;
              if (replaced && letter) maps.set(letter, foreign);
              throw Object.assign(new Error('forced transient rename denial'), { code: 'EPERM' });
            }
          }
          renameSync(from, to);
        });
        syncBuiltinESMExports();
        system.list = async () => {
          if (active) steps.push('list');
          return maps;
        };
        // The foreign target can resolve to the same directory, so the exact listed path matters.
        system.identity = async () => '1:101';
        system.remove = async current => {
          steps.push(`remove:${(await entries(state))[0]?.phase}`);
          maps.delete(current);
        };
        const { receipt } = await new WindowsCopyAliases(state, system).withAlias(copy, root => {
          letter = root.slice(0, 2);
          active = true;
        });
        assert.deepEqual(steps, replaced ? ['list', 'list', 'publish', 'list']
          : ['list', 'list', 'publish', 'list', 'publish', 'remove:removal-started', 'list']);
        assert.equal(receipt.cleanup, replaced ? 'divergent' : 'absent');
        assert.equal(maps.get(receipt.letter), replaced ? foreign : undefined);
      });
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  }
});

test('cleanup preserves the result after a write failure and reopens the durable removal attempt without repeating it', async t => {
  const renameSync = fs.renameSync;
  let writeError: string | undefined;
  let failedWrites = 0;
  t.mock.method(fs, 'renameSync', (from: PathLike, to: PathLike) => {
    if (writeError && String(to).endsWith('.json')) {
      failedWrites++;
      throw Object.assign(new Error('forced journal write failure'), { code: writeError });
    }
    renameSync(from, to);
  });
  syncBuiltinESMExports();
  try {
    for (const firstWriteFails of [true, false]) {
      await fixture(async (state, maps, system) => {
        let removals = 0;
        system.remove = async letter => {
          removals++;
          if (firstWriteFails) maps.delete(letter);
          writeError = 'EIO';
        };
        const aliases = new WindowsCopyAliases(state, system);
        const { receipt, value } = await aliases.withAlias(copy, () => {
          failedWrites = 0;
          writeError = firstWriteFails ? 'EPERM' : undefined;
          return 42;
        });
        assert.equal(value, 42);
        assert.equal(receipt.cleanup, 'pending');
        assert.equal(receipt.cleanupError, 'WINDOWS_COPY_ALIAS_CLEANUP_UNVERIFIED');
        assert.equal(failedWrites, firstWriteFails ? 3 : 1);
        assert.equal(removals, firstWriteFails ? 0 : 1);
        writeError = undefined;
        if (firstWriteFails) {
          await assert.rejects(aliases.recover(), { code: 'EIO' });
          writeError = undefined;
        }
        assert.equal((await entries(state))[0]?.phase, 'removal-started');
        assert.equal((await aliases.recover())[0]?.cleanup, firstWriteFails ? 'absent' : 'inconclusive');
        assert.equal(removals, 1);
      });
    }
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
