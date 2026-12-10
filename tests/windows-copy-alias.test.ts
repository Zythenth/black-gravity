import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { on, once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { recoverWindowsCopyAliases, withWindowsCopyAlias, WindowsCopyAliasError, WindowsCopyAliases } from '../src/windows-copy-alias.js';
import { windowsInstallationRoot } from '../src/windows-test-availability.js';
import { runWindowsAliasCommand, substLetters, windowsSubst } from '../src/windows-subst.js';

const windowsOnly = { skip: process.platform !== 'win32', timeout: 120000 };
const exec = promisify(execFile);

type Fixture = Awaited<ReturnType<typeof setup>>;

async function setup() {
  const temp = await realpath(os.tmpdir());
  const state = await mkdtemp(path.join(temp, 'black-gravity-alias-state-'));
  const targets: string[] = [];
  const system = windowsSubst();
  async function copy() {
    const target = await realpath(await mkdtemp(path.join(temp, 'black-gravity-copy-')));
    targets.push(target);
    return target;
  }
  async function clean() {
    try {
      for (const [letter, target] of await system.list()) {
        if (target !== null && targets.includes(target) && (await system.list()).get(letter) === target) await system.remove(letter);
      }
    } finally {
      for (const directory of [...targets, state]) {
        await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }
  }
  return { state, system, copy, clean };
}

async function fixture(run: (f: Fixture & { foreign: string; foreignLetter: string }) => Promise<void>) {
  const f = await setup();
  try {
    const foreign = await f.copy();
    let foreignLetter: string | undefined;
    const occupied = await f.system.list();
    for (const letter of [...substLetters].reverse()) {
      if (!occupied.has(letter) && !await f.system.driveExists(letter).catch(() => true) && await f.system.create(letter, foreign)) {
        foreignLetter = letter;
        break;
      }
    }
    assert.ok(foreignLetter, 'could not reserve a separate foreign drive for the test');
    await run({ ...f, foreign, foreignLetter });
    assert.equal((await f.system.list()).get(foreignLetter), foreign);
  } finally {
    await f.clean();
  }
}

async function records(state: string) {
  const directory = path.join(state, 'windows-copy-aliases');
  return Promise.all((await readdir(directory)).map(async name => JSON.parse(await readFile(path.join(directory, name), 'utf8'))));
}

test('Windows copy aliases resolve to their copies, overlap on distinct drives, and preserve a pre-existing alias', windowsOnly, async () => {
  await fixture(async f => {
    const first = await f.copy(), second = await f.copy();
    let release!: () => void;
    let arrived!: (aliasRoot: string) => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<string>(resolve => { arrived = resolve; });
    const run = withWindowsCopyAlias(f.state, first, async aliasRoot => {
      arrived(aliasRoot);
      await held;
      assert.equal(await f.system.identity(aliasRoot), await f.system.identity(first));
    });
    try {
      const firstRoot = await Promise.race([entered, run.then(() => assert.fail('first alias was not held'))]);
      const { receipt } = await withWindowsCopyAlias(f.state, second, async secondRoot => {
        assert.notEqual(firstRoot, secondRoot);
        assert.equal(await f.system.identity(secondRoot), await f.system.identity(second));
        const list = await f.system.list();
        assert.equal(list.get(firstRoot.slice(0, 2)), first);
        assert.equal(list.get(secondRoot.slice(0, 2)), second);
        assert.equal(list.get(f.foreignLetter), f.foreign);
        // Recovery in another manager does not clean a live bridge's alias.
        assert.ok((await recoverWindowsCopyAliases(f.state)).some(item => item.phase === 'confirmed'));
      });
      assert.equal(receipt.cleanup, 'absent');
      assert.equal(await f.system.driveExists(receipt.letter), false);
    } finally {
      release();
    }
    const { receipt } = await run;
    assert.equal(receipt.cleanup, 'absent');
    assert.equal(await f.system.driveExists(receipt.letter), false);
  });
});

test('Windows journals a refusal when another caller takes the letter before subst creation', windowsOnly, async () => {
  await fixture(async f => {
    const copy = await f.copy();
    let stolen: string | undefined;
    const { receipt } = await new WindowsCopyAliases(f.state, {
      ...f.system,
      async create(letter, target) {
        if (!stolen) {
          assert.equal((await records(f.state)).find(record => record.letter === letter)?.phase, 'intent');
          assert.equal(await f.system.create(letter, f.foreign), true);
          stolen = letter;
          const created = await f.system.create(letter, target);
          assert.equal(created, false);
          return created;
        }
        return f.system.create(letter, target);
      },
    }).withAlias(copy, aliasRoot => assert.notEqual(aliasRoot.slice(0, 2), stolen));
    assert.ok(stolen);
    assert.equal((await records(f.state)).find(record => record.letter === stolen)?.phase, 'not-created');
    assert.equal((await f.system.list()).get(stolen), f.foreign);
    assert.equal(receipt.cleanup, 'absent');
    assert.equal(await f.system.driveExists(receipt.letter), false);
  });
});

test('Windows refuses a target changed before confirmation and never removes it', windowsOnly, async () => {
  await fixture(async f => {
    const copy = await f.copy();
    let changed: string | undefined;
    let removals = 0;
    await assert.rejects(new WindowsCopyAliases(f.state, {
      ...f.system,
      async create(letter, target) {
        assert.equal(await f.system.create(letter, target), true);
        await f.system.remove(letter);
        assert.equal(await f.system.create(letter, f.foreign), true);
        changed = letter;
        return true;
      },
      async remove() { removals++; },
    }).withAlias(copy, () => assert.fail('an unconfirmed alias was handed out')),
    (error: unknown) => error instanceof WindowsCopyAliasError && error.receipt.cleanup === 'divergent');
    assert.ok(changed);
    assert.equal(removals, 0);
    assert.equal((await f.system.list()).get(changed), f.foreign);
  });
});

test('Windows cleans up on a callback failure and on cancellation after subst succeeds', windowsOnly, async () => {
  await fixture(async f => {
    for (const cancelled of [false, true]) {
      const copy = await f.copy();
      const abort = new AbortController();
      const error = new Error(cancelled ? 'cancelled during admission' : 'callback failure');
      let created: string | undefined;
      await assert.rejects(new WindowsCopyAliases(f.state, {
        ...f.system,
        async create(letter, target) {
          const result = await f.system.create(letter, target);
          if (result) {
            created = letter;
            if (cancelled) abort.abort(error);
          }
          return result;
        },
      }).withAlias(copy, () => {
        assert.equal(cancelled, false, 'cancelled execution received an alias');
        throw error;
      }, abort.signal), error);
      assert.ok(created);
      assert.equal((await records(f.state)).find(record => record.copy === copy)?.phase, 'closed');
      assert.equal((await f.system.list()).has(created), false);
    }
  });
});

const worker = `
const [aliasModule, substModule, state, copy, mode, foreign] = process.argv.slice(1);
const { WindowsCopyAliases } = await import(aliasModule);
const { windowsSubst } = await import(substModule);
const real = windowsSubst();
const report = info => new Promise((resolve, reject) => process.send(info, err => err ? reject(err) : resolve()));
async function pause(letter) {
  setInterval(() => {}, 1000);
  await report({ letter });
  await new Promise(() => {});
}
try {
  await new WindowsCopyAliases(state, {
    ...real,
    async create(letter, target) {
      if (mode === 'intent-absent') await pause(letter);
      const result = await real.create(letter, target);
      if (!result) return result;
      if (mode === 'intent-present') await pause(letter);
      if (mode === 'divergent') {
        await real.remove(letter);
        if (!await real.create(letter, foreign)) throw new Error('could not replace drive');
      }
      return result;
    },
    async remove(letter) {
      if (mode === 'removal-absent') await real.remove(letter);
      await pause(letter);
    },
  }).withAlias(copy, alias => mode === 'live' ? pause(alias.slice(0, 2)) : undefined);
} catch (error) {
  if (mode === 'divergent' && error.receipt?.phase === 'divergent') await pause(error.receipt.letter);
  await report({ error: error.message, code: error.code });
  process.exitCode = 1;
}
`;

async function interrupted(f: Fixture, copy: string, mode: string, foreign: string, observe?: (letter: string) => Promise<void>) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', worker,
    new URL('../src/windows-copy-alias.js', import.meta.url).href,
    new URL('../src/windows-subst.js', import.meta.url).href, f.state, copy, mode, foreign],
  { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true, shell: false });
  const closed = once(child, 'close');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const [message] = await Promise.race([
      once(child, 'message'),
      closed.then(([code, signal]) => assert.fail(`worker exited before the barrier: ${code} ${signal}`)),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('worker never reached the journal barrier')), 35000); }),
    ]);
    assert.match(message?.letter ?? '', /^[D-Z]:$/, JSON.stringify(message));
    const record = (await records(f.state)).find(entry => entry.letter === message.letter);
    assert.equal(record?.owner.pid, child.pid);
    await observe?.(message.letter);
    return record;
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  }
}

test('two Windows bridge processes in the same state keep separate reservations and leave the live owner alone', windowsOnly, async () => {
  await fixture(async f => {
    const first = await f.copy();
    const second = await f.copy();
    const prior = await interrupted(f, first, 'live', f.foreign, async letter => {
      assert.equal((await recoverWindowsCopyAliases(f.state))[0]?.phase, 'confirmed');
      const { receipt } = await withWindowsCopyAlias(f.state, second, async aliasRoot => {
        assert.notEqual(aliasRoot.slice(0, 2), letter);
        assert.equal(await f.system.identity(aliasRoot), await f.system.identity(second));
        assert.equal((await f.system.list()).get(letter), first);
      });
      assert.equal(receipt.cleanup, 'absent');
      assert.equal((await f.system.list()).get(letter), first);
    });
    const recovered = await recoverWindowsCopyAliases(f.state);
    assert.equal(recovered.find(item => item.id === prior.id)?.cleanup, 'absent');
    assert.equal(await f.system.driveExists(prior.letter), false);
  });
});

for (const mode of ['intent-absent', 'intent-present', 'removal-absent', 'removal-present', 'divergent'] as const) {
  test(`Windows restart reconciles a real ${mode} journal without repeating removals`, windowsOnly, async () => {
    await fixture(async f => {
      const copy = await f.copy();
      const prior = await interrupted(f, copy, mode, f.foreign);
      assert.equal(prior.phase, mode.startsWith('intent') ? 'intent' : mode === 'divergent' ? 'divergent' : 'removal-started');
      assert.equal((await f.system.list()).get(prior.letter), mode.endsWith('absent') ? undefined : mode === 'divergent' ? f.foreign : copy);
      const removals: string[] = [];
      const aliases = new WindowsCopyAliases(f.state, {
        ...f.system,
        async remove(letter) {
          removals.push(letter);
          await f.system.remove(letter);
        },
      });
      const [result] = await aliases.recover();
      assert.deepEqual(removals, mode === 'intent-present' ? [prior.letter] : []);
      const expected = mode === 'removal-present' ? 'inconclusive' : mode === 'divergent' ? 'divergent' : 'closed';
      assert.equal(result?.phase, expected);
      if (expected === 'closed') {
        assert.equal(await f.system.driveExists(prior.letter), false);
      } else {
        assert.equal((await aliases.recover())[0]?.phase, expected);
        assert.deepEqual(removals, []);
        assert.equal((await f.system.list()).get(prior.letter), mode === 'divergent' ? f.foreign : copy);
        await f.system.remove(prior.letter);
        const [closed] = await aliases.recover();
        assert.equal(closed?.phase, 'closed');
        assert.deepEqual(closed?.incidents, result?.incidents);
        assert.equal(closed?.incidents.length, 1);
        assert.deepEqual(removals, []);
      }
    });
  });
}

test('Windows uses the token AuthenticationId and reports residue when a definition is stacked before subst /D',
  { ...windowsOnly, skip: windowsOnly.skip || !process.env.CI }, async () => {
  await fixture(async f => {
    const root = await windowsInstallationRoot();
    assert.ok(root);
    const testExe = path.join(f.state, 'stack.exe');
    await exec(path.join(root, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'), [
      '/nologo', '/platform:x64', `/out:${testExe}`, path.resolve('tests/windows-copy-alias-stack.cs'),
    ], { timeout: 60000, windowsHide: true });
    // Both child processes inherit the runner's user and logon session.
    // With UAC disabled this does not exercise the elevated/filtered token distinction.
    const { stdout } = await exec(testExe, ['authentication-id'], { timeout: 10000, windowsHide: true });
    assert.equal((await f.system.owner()).session, stdout.trim());
    const copy = await f.copy();
    let stacked: string | undefined;
    let installed = false, removed = false;
    try {
      const { receipt } = await new WindowsCopyAliases(f.state, {
        ...f.system,
        async remove(letter) {
          stacked = letter;
          await exec(testExe, ['push', letter, f.foreign], { timeout: 10000, windowsHide: true });
          assert.equal((await f.system.list()).get(letter), f.foreign);
          installed = true;
          await f.system.remove(letter);
          removed = true;
        },
      }).withAlias(copy, () => {});
      assert.equal(receipt.cleanup, 'divergent');
      assert.equal(receipt.incidents[0]?.reason, 'removal-not-verified');
      assert.ok(installed && removed && stacked, 'the stack interleaving did not complete');
      assert.equal((await f.system.list()).get(stacked), copy, 'the original definition did not remain');
    } finally {
      if (stacked) {
        for (const target of [f.foreign, copy]) {
          // The test owns both targets. An exact removal may already have happened.
          await exec(testExe, ['remove-exact', stacked, target], { timeout: 10000, windowsHide: true }).catch(() => {});
        }
        assert.equal(await f.system.driveExists(stacked), false);
      }
    }
  });
});

test('Windows records a redefinition after /D and does not report it as successful cleanup', windowsOnly, async () => {
  await fixture(async f => {
    const copy = await f.copy();
    let removed = false, redefined = false;
    const { receipt } = await new WindowsCopyAliases(f.state, {
      ...f.system,
      async remove(letter) {
        await f.system.remove(letter);
        removed = true;
        assert.equal(await f.system.create(letter, f.foreign), true);
        redefined = true;
      },
    }).withAlias(copy, () => {});
    assert.ok(removed && redefined, 'the redefinition interleaving did not complete');
    assert.equal(receipt.cleanup, 'divergent');
    assert.equal(receipt.incidents[0]?.reason, 'removal-not-verified');
    assert.equal((await f.system.list()).get(receipt.letter), f.foreign);
  });
});

test('absence cannot attribute a removal when another caller swapped the mapping before /D', windowsOnly, async () => {
  await fixture(async f => {
    const copy = await f.copy();
    let removedOriginal = false, swapped = false, removedReplacement = false;
    const { receipt } = await new WindowsCopyAliases(f.state, {
      ...f.system,
      async remove(letter) {
        await f.system.remove(letter);
        removedOriginal = true;
        assert.equal(await f.system.create(letter, f.foreign), true);
        swapped = true;
        // The product's deletion by letter may remove this other definition.
        await f.system.remove(letter);
        removedReplacement = true;
      },
    }).withAlias(copy, () => {});
    assert.ok(removedOriginal && swapped && removedReplacement, 'the replacement interleaving did not complete');
    assert.equal(receipt.cleanup, 'absent');
    assert.equal(await f.system.driveExists(receipt.letter), false);
    assert.deepEqual(receipt.incidents, []);
  });
});

test('Windows health and explicit recovery distinguish pending aliases from probe failure', windowsOnly, async () => {
  await fixture(async f => {
    const physical = path.join(f.state, 'physical');
    const redirect = path.join(f.state, 'redirect');
    await mkdir(path.join(physical, 'state'), { recursive: true });
    await symlink(physical, redirect, 'junction');
    const state = path.join(redirect, 'state');
    const inherited = Object.fromEntries(Object.entries(process.env)
      .filter(([key]) => !/^(BRIDGE_|AGY_|NODE_OPTIONS$)/i.test(key))) as Record<string, string>;
    const env = { ...inherited, AGY_PATH: process.execPath, BRIDGE_STATE_DIRECTORY: state, BRIDGE_TOOL_PROFILE: 'full' };
    const entry = fileURLToPath(new URL('../src/index.js', import.meta.url));
    const recover = (preload: string[] = []) =>
      exec(process.execPath, [...preload, entry, '--recover-windows-executions'], { env, timeout: 30000 });
    async function health(code?: string, preload: string[] = []) {
      const client = new Client({ name: 'drive-alias-health', version: '1' });
      const transport = new StdioClientTransport({ command: process.execPath, args: [...preload, entry], env, stderr: 'pipe' });
      const stderr = transport.stderr;
      assert.ok(stderr instanceof Readable);
      const lines = createInterface({ input: stderr });
      async function waitForMaintenance(expected: string) {
        for await (const [line] of on(lines, 'line', { close: ['close'], signal: AbortSignal.timeout(30000) })) {
          if (String(line).includes(`(${expected})`)) return;
        }
        assert.fail(`Server closed before reporting ${expected}`);
      }
      try {
        await Promise.all([client.connect(transport), code && waitForMaintenance(code)]);
        const response = await client.callTool({ name: 'black_gravity_health', arguments: {} });
        assert.equal(response.isError, undefined, JSON.stringify(response));
        const content = response.structuredContent as { maintenanceIssues?: { operation: string; code: string }[] } | undefined;
        return content?.maintenanceIssues?.map(({ operation, code }) => ({ operation, code }));
      } finally {
        lines.close();
        await client.close();
      }
    }
    assert.deepEqual(await health(), []);
    await recover();

    const owner = await f.system.owner();
    const boot = await f.system.boot();
    assert.ok(boot);
    const id = 'c3ed514a-fdaa-4aff-a70c-15cde07c5432';
    const directory = path.join(state, 'windows-copy-aliases');
    const file = path.join(directory, `${id}.json`);
    await mkdir(directory);
    const journal = {
      version: 4, id, boot, owner, letter: f.foreignLetter, copy: await f.copy(), identity: '1:1', phase: 'divergent',
      incidents: [{ kind: 'divergent', reason: 'target-changed', at: new Date().toISOString() }],
    };
    await writeFile(file, JSON.stringify(journal));
    async function assertHealthIssue(code: string, preload?: string[]) {
      assert.deepEqual(await health(code, preload), [{ operation: 'windows-copy-alias-recovery', code }]);
    }
    await assertHealthIssue('WINDOWS_COPY_ALIAS_RECOVERY_PENDING');
    await assert.rejects(recover(), /Windows copy alias records remain unresolved/);

    const other = { ...journal, phase: 'intent', incidents: [],
      owner: { ...owner, session: owner.session === '0:0x20' ? '0:0x21' : '0:0x20' } };
    const encoded = JSON.stringify(other);
    await writeFile(file, encoded);
    await assertHealthIssue('WINDOWS_COPY_ALIAS_RECOVERY_PENDING');
    const recovered = await recover();
    assert.match(recovered.stderr, /cannot be inspected/);
    assert.equal(await readFile(file, 'utf8'), encoded);

    for (const [executable, diagnostic] of [
      ['powershell.exe', /WINDOWS_COPY_ALIAS_BOOT_UNVERIFIED/],
      ['klist.exe', /WINDOWS_COPY_ALIAS_OWNER_UNVERIFIED/],
    ] as const) {
      const probeDenied = `
        import fs from 'node:fs/promises';
        import { syncBuiltinESMExports } from 'node:module';
        import { win32 } from 'node:path';
        const lstat = fs.lstat;
        fs.lstat = async (file, ...options) => {
          if (win32.basename(String(file)).toLowerCase() === ${JSON.stringify(executable)}) {
            throw Object.assign(new Error('forced system probe access failure'), { code: 'EACCES' });
          }
          return lstat(file, ...options);
        };
        syncBuiltinESMExports();
      `;
      const preload = ['--import', `data:text/javascript;base64,${Buffer.from(probeDenied).toString('base64')}`];
      await assert.rejects(recover(preload), (error: unknown) => {
        const result = error as { code?: number; stderr?: string };
        assert.equal(result.code, 1, result.stderr ?? '');
        assert.match(result.stderr ?? '', diagnostic);
        assert.match(result.stderr ?? '', /"kind":"image-check","errorCode":"EACCES"/);
        return true;
      });
      await assertHealthIssue('WINDOWS_COPY_ALIAS_RECOVERY_FAILED', preload);
      assert.equal(await readFile(file, 'utf8'), encoded);
    }
  });
});

test('Windows verifies an earlier kernel boot when both events are retained', windowsOnly, async t => {
  const root = await windowsInstallationRoot();
  assert.ok(root);
  const powershell = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await runWindowsAliasCommand(powershell, ['-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; (Get-WinEvent -LogName System -MaxEvents 1).RecordId; Get-WinEvent -FilterHashtable @{LogName='System'; ProviderName='Microsoft-Windows-Kernel-General'; Id=12} -MaxEvents 2 | ForEach-Object { \"$($_.RecordId):$($_.TimeCreated.ToFileTimeUtc())\" }"],
  'powershell');
  const [latestSystemId, latest, earlier] = stdout.toString('utf8').trim().split(/\r?\n/);
  const system = windowsSubst();
  assert.ok(latest);
  assert.equal(await system.boot(), latest);
  assert.equal(await system.previousBoot(latest, latest), false);
  await t.test('an absent System record produces the original query diagnostic', async () => {
    const missingId = 2147483646n;
    assert.ok(latestSystemId);
    assert.ok(BigInt(latestSystemId) < missingId);
    // Supply a higher comparison ID so previousBoot must query the unused record.
    await assert.rejects(system.previousBoot(`${missingId}:1`, `${missingId + 1n}:1`),
      { code: 'WINDOWS_COPY_ALIAS_BOOT_UNVERIFIED', message: /\bNoMatchingEventsFound\b/ });
  });
  if (!earlier) return t.skip('System has only one retained kernel start event');
  assert.equal(await system.previousBoot(earlier, latest), true);
  const [recordId, time] = earlier.split(':');
  assert.ok(time);
  assert.equal(await system.previousBoot(`${recordId}:${BigInt(time) + 1n}`, latest), false);
});
