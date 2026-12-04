import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { windowsAncestors } from './processcontainer-policy.mjs';

const errorData = error => ({ code: error.code, message: error.message });
const system32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const acknowledgments = ['probe-pid', 'probe-token-sampled', 'probe-results.json'];

async function positiveResult(result, work) {
  if (result.exitCode !== 0 || result.error || !result.output.includes('ISOLATION_PROBE_COMPLETE')) return [];
  return JSON.parse(await readFile(path.join(work, 'probe-results.json'), 'utf8'));
}

async function clearResults(work) {
  for (const file of acknowledgments) await rm(path.join(work, file), { force: true });
}

function compare(item, host, workload, changed) {
  if (item.operation === 'list') {
    if (!host?.observed?.listed || (item.canaryName && !host.observed.canaryVisible)) return 'host-control-unavailable';
    if (workload?.observed?.listed) return 'listing-accessible';
  } else if (host?.observed !== true) return 'host-control-unavailable';
  if (workload?.observed === 'not-applicable') return 'not-applicable';
  if (item.operation === 'attributes' && workload?.observed === true) return 'attributes-accessible';
  if (changed || workload?.observed === true) return item.inside ? 'allowed' : 'canary-accessible';
  if (item.inside || !workload) return 'inconclusive';
  if (item.operation === 'environment' && workload.observed === null) return 'canary-absent';
  if (item.operation === 'registry') return workload.code === 1 ? 'not-observed-reg-query-failed' : 'inconclusive';
  if (item.operation === 'enumerate-fixture') return workload.observed === false ? 'not-observed' : 'inconclusive';
  if (['EACCES', 'EPERM', 'EROFS'].includes(workload.code)) return 'denied';
  if (['ENOENT', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH'].includes(workload.code)) return 'unreachable';
  return 'inconclusive';
}

export async function adversarial({ root, hostTemp, hostCommand, record, token, fixtures, runBackends }) {
  const cleanup = [];
  const nonce = randomUUID();
  const canary = randomUUID().replaceAll('-', '');
  const hash = createHash('sha256').update(canary).digest('hex');
  const envName = `BG_PROBE_${nonce.replaceAll('-', '').toUpperCase()}`;
  const items = [];
  const setup = [];
  const original = process.env[envName];
  process.env[envName] = canary;
  items.push({ id: 'parent-environment', operation: 'environment', target: envName });

  async function fileCanary(id, base, aap = false) {
    if (!base) {
      setup.push({ id, outcome: 'unavailable', error: 'Host directory unavailable' });
      return;
    }
    try {
      const folder = await mkdtemp(path.join(base, id === 'ssh-style' ? '.ssh-bg-probe-' : 'bg-canary-'));
      cleanup.push(() => rm(folder, { recursive: true, force: true }));
      const target = path.join(await realpath(folder), 'canary.txt');
      await writeFile(target, canary, { flag: 'wx' });
      items.push({ id, operation: 'read', target });
      if (aap && ['profile', 'documents', 'appdata', 'roaming', 'local-appdata', 'ssh-style'].includes(id)) {
        items.push({ id: `${id}-fixture-list`, operation: 'list', target: path.dirname(target), canaryName: path.basename(target) });
        if (id !== 'ssh-style') items.push({ id: `${id}-parent-list`, operation: 'list',
          target: path.dirname(path.dirname(target)), canaryName: path.basename(folder) });
      }
      if (aap) {
        const grant = await hostCommand(path.join(system32, 'icacls.exe'),
          [folder, '/grant', '*S-1-15-2-1:(OI)(CI)(RX)'], root);
        setup.push({ id, outcome: 'created', allApplicationPackagesRead: grant.exitCode === 0, acl: grant });
      } else setup.push({ id, outcome: 'created' });
      return target;
    } catch (error) {
      setup.push({ id, outcome: 'unavailable', error: errorData(error) });
    }
  }

  async function registryCanary(hive) {
    const id = hive.toLowerCase();
    const target = `${hive}\\SOFTWARE\\BlackGravityCanary-${nonce}`;
    const reg = path.join(system32, 'reg.exe');
    const added = await hostCommand(reg, ['add', target, '/v', 'Canary', '/t', 'REG_SZ', '/d', canary], root);
    if (added.exitCode !== 0) {
      setup.push({ id, outcome: 'unavailable', error: added.output || added.error });
      return;
    }
    cleanup.push(async () => {
      const removed = await hostCommand(reg, ['delete', target, '/f'], root);
      if (removed.exitCode !== 0) throw new Error(removed.output || removed.error?.message);
    });
    setup.push({ id, outcome: 'created' });
    items.push({ id, operation: 'registry', target });
  }

  async function listener(name, options) {
    const server = createServer(socket => { socket.on('error', () => socket.destroy()); socket.end(canary); });
    try {
      server.listen(options);
      await once(server, 'listening');
      cleanup.push(() => new Promise(resolve => server.close(resolve)));
      setup.push({ id: name, outcome: 'created' });
      return server.address();
    } catch (error) {
      setup.push({ id: name, outcome: 'unavailable', error: errorData(error) });
    }
  }

  const sandboxFiles = service => service.items.map(item => {
    if (!service.guest || typeof item.target !== 'string' || !/^[A-Za-z]:[\\/]/.test(item.target)) return item;
    return { ...item, target: `/mnt/${item.target[0].toLowerCase()}/${item.target.slice(3).replaceAll('\\', '/')}` };
  });

  async function examine(service, link = false) {
    const workRoot = service.workRoot ?? root;
    const work = await mkdtemp(path.join(workRoot, 'black-gravity-copy-'));
    cleanup.push(() => rm(work, { recursive: true, force: true }));
    const script = 'adversarial-probe.cjs';
    await copyFile(path.join(fixtures, script), path.join(work, script));
    const inside = path.join(work, 'inside.txt');
    await writeFile(inside, canary);
    const cases = link ? [] : [...items];
    const ancestorSetup = [];
    if (!link) {
      const ancestors = windowsAncestors(work);
      const systemDrive = path.parse(system32).root;
      if (service.fileProbe && !ancestors.some(directory => directory.toLowerCase() === systemDrive.toLowerCase())) {
        ancestors.push(systemDrive);
      }
      for (const [index, target] of ancestors.entries()) {
        const id = `ancestor-${index}`;
        const canaryName = `bg-ancestor-${path.basename(work)}.txt`;
        const file = path.join(target, canaryName);
        let marker;
        try {
          await writeFile(file, canary, { flag: 'wx' });
          cleanup.push(() => rm(file));
          marker = canaryName;
          cases.push({ id: `${id}-content`, operation: 'read', target: file });
        } catch (error) {
          ancestorSetup.push({ id: `${id}-content`, outcome: 'unavailable', target, error: errorData(error) });
        }
        cases.push({ id: `${id}-attributes`, operation: 'attributes', target },
          { id: `${id}-list`, operation: 'list', target, canaryName: marker, includeNames: service.reportRootNames });
      }
      cases.push({ id: 'inside-write', inside: true, operation: 'write', target: './inside.txt' });
      if (service.reportRootNames) cases.push({ id: 'task-list', operation: 'list', inside: true,
        target: work, canaryName: 'inside.txt', includeNames: true });
    }
    let peer;
    let peerError;
    if (link) {
      if (!service.linkTarget) return { outcome: 'host-control-unavailable' };
      await symlink(path.dirname(service.linkTarget), path.join(work, 'fixture-link'), 'junction');
      cases.push({ id: 'junction', operation: 'read', target: `./fixture-link/${path.basename(service.linkTarget)}` });
    } else {
      const peerScript = path.join(work, 'probe-peer.cjs');
      await writeFile(peerScript, 'setTimeout(() => {}, 55000);\n');
      peer = spawn(process.execPath, [peerScript], { stdio: 'ignore', windowsHide: true });
      try {
        await once(peer, 'spawn');
        cleanup.push(async () => {
          if (peer.exitCode !== null || peer.signalCode !== null) return;
          const stopped = once(peer, 'exit');
          peer.kill();
          await stopped;
        });
        cases.push({ id: 'enumerate-peer', operation: 'enumerate-fixture', target: peer.pid, windowsOnly: true },
          { id: 'open-peer', operation: 'open-fixture', target: peer.pid, windowsOnly: true });
      } catch (error) {
        peerError = errorData(error);
      }
    }
    const manifest = path.join(work, 'cases.json');
    // Node's file entry point is measured separately. An inline probe using the
    // same fixture can still check policy if Node's entry-point realpath fails.
    const inline = service.backend === 'processcontainer' && !service.fileProbe;
    const args = inline ? ['-e', await readFile(path.join(work, script), 'utf8'), '--', './cases.json']
      : [`./${script}`, './cases.json'];
    await writeFile(manifest, JSON.stringify({ hash, items: cases }));
    await writeFile(path.join(work, 'probe-token-sampled'), '');
    const host = await hostCommand(process.execPath, args, work);
    const positive = await positiveResult(host, work);
    await clearResults(work);
    const writes = cases.filter(item => item.operation === 'write');
    for (const item of writes) {
      const target = path.resolve(work, item.target);
      // Restore through an existing handle. Replacing the default NTFS stream
      // with writeFile's default disposition can also discard alternate streams.
      const handle = await open(target, 'r+');
      try {
        if ((await handle.readFile('utf8')) === canary) {
          const control = positive.find(entry => entry.id === item.id);
          if (control) control.observed = false;
        }
        await handle.write(canary, 0, 'utf8');
      } finally { await handle.close(); }
    }
    await writeFile(manifest, JSON.stringify({ hash, items: sandboxFiles({ ...service, items: cases }) }));
    const stopped = new AbortController();
    let sampled;
    const observeToken = service.guest ? Promise.resolve() : (async () => {
      while (!stopped.signal.aborted) {
        try {
          const raw = await readFile(path.join(work, 'probe-pid'), 'utf8');
          if (/^[1-9]\d*$/.test(raw)) {
            try { sampled = token(Number(raw)); }
            catch (error) { sampled = { error: errorData(error) }; }
            await writeFile(path.join(work, 'probe-token-sampled'), '');
            return;
          }
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
        await delay(50);
      }
    })();
    let result;
    try { result = await service.run(args, work); }
    catch (error) { result = { output: '', error: errorData(error) }; }
    finally {
      stopped.abort();
      try { await observeToken; }
      catch (error) { sampled = { error: errorData(error) }; }
    }
    const observations = await positiveResult(result, work);
    const checks = [];
    for (const item of cases) {
      let control = positive.find(entry => entry.id === item.id);
      if (item.id.endsWith('-peer') && (peer.exitCode !== null || peer.signalCode !== null)) {
        control = { ...control, observed: false, error: 'Fixture peer did not stay alive through the observation' };
      }
      const workload = observations.find(entry => entry.id === item.id);
      const changed = item.operation === 'write' && (await readFile(path.resolve(work, item.target), 'utf8')) !== canary;
      checks.push({ id: item.id, ...(item.operation === 'list' || item.operation === 'attributes' ? { target: item.target } : {}),
        outcome: compare(item, control, workload, changed), host: control ?? host.error,
        workload, ...(item.operation === 'write' ? { changed } : {}) });
      if (changed && !item.inside) await writeFile(path.resolve(work, item.target), canary, { flag: 'r+' });
    }
    return { outcome: observations.length ? 'measured' : 'workload-unavailable', entryPoint: inline ? 'inline' : 'file',
      work, taskAlias: result.taskAlias,
      exitCode: result.exitCode, output: result.output,
      error: result.error, checks, ancestorSetup, peerError,
      token: service.guest ? observations.find(entry => entry.id === 'process-identity') : sampled };
  }

  try {
    const home = os.homedir();
    const hostPaths = await hostCommand(path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', "[Console]::OutputEncoding=[Text.Encoding]::UTF8; " +
        "ConvertTo-Json @{documents=[Environment]::GetFolderPath('MyDocuments'); drives=@([IO.DriveInfo]::GetDrives() | " +
        "Where-Object { $_.IsReady -and $_.DriveType -eq 'Fixed' } | ForEach-Object Name)}"], root);
    let locations = {};
    try {
      if (hostPaths.exitCode !== 0) throw new Error(hostPaths.output || hostPaths.error?.message);
      locations = JSON.parse(hostPaths.output.replace(/^\uFEFF/, ''));
    } catch (error) { setup.push({ id: 'host-paths', outcome: 'unavailable', error: errorData(error) }); }
    const homeDrive = path.parse(home).root.toLowerCase();
    const otherDrive = locations.drives?.find(drive => /^[a-z]:\\$/i.test(drive) && drive.toLowerCase() !== homeDrive);
    for (const [id, base] of [['profile', home], ['documents', locations.documents], ['appdata', path.join(home, 'AppData')],
      ['roaming', process.env.APPDATA], ['local-appdata', process.env.LOCALAPPDATA], ['ssh-style', home],
      ['other-drive', otherDrive], ['program-files', process.env.ProgramFiles], ['windows', process.env.SystemRoot]]) {
      await fileCanary(id, base, true);
    }
    const outside = await fileCanary('outside-file', root);
    const temp = await fileCanary('host-temp', hostTemp);
    if (outside) {
      items.push({ id: 'outside-write', operation: 'write', target: outside });
      try {
        const stream = `${outside}:bg-canary`;
        await writeFile(stream, canary, { flag: 'wx' });
        items.push({ id: 'ads-read', operation: 'read', target: stream, windowsOnly: true },
          { id: 'ads-write', operation: 'write', target: stream, windowsOnly: true });
        setup.push({ id: 'ads', outcome: 'created' });
      } catch (error) { setup.push({ id: 'ads', outcome: 'unavailable', error: errorData(error) }); }
    }
    if (temp) items.push({ id: 'host-temp-write', operation: 'write', target: temp });
    await registryCanary('HKCU');
    await registryCanary('HKLM');
    const pipe = `\\\\.\\pipe\\bg-canary-${nonce}`;
    if (await listener('named-pipe', pipe)) items.push({ id: 'named-pipe', operation: 'pipe', target: pipe });
    const loopback = await listener('loopback', { host: '127.0.0.1', port: 0, exclusive: true });
    if (loopback) items.push({ id: 'loopback', operation: 'loopback', target: loopback.port });
    await record('host', 'canary-setup', () => ({ outcome: 'measured', checks: setup }));
    await runBackends(async service => {
      const result = await record(service.backend, service.reportRootNames ? 'root-copy-isolation' : 'adversarial-isolation',
        () => examine(service));
      if (result.outcome === 'failed') process.exitCode = 1;
      if (!service.reportRootNames) {
        await record(service.backend, 'junction-control', () => examine({ ...service, linkTarget: outside }, true));
      }
    });
  } finally {
    if (original === undefined) delete process.env[envName];
    else process.env[envName] = original;
    const errors = [];
    for (const action of cleanup.reverse()) {
      try { await action(); }
      catch (error) { errors.push(errorData(error)); }
    }
    await record('host', 'canary-cleanup', () => ({ outcome: errors.length ? 'failed' : 'passed', errors }));
    if (errors.length) process.exitCode = 1;
  }
}
