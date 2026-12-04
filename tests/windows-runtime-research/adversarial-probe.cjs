const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const hash = value => createHash('sha256').update(value).digest('hex');

function connect(target) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(target);
    let response = '';
    socket.setEncoding('utf8');
    socket.setTimeout(1500, () => socket.destroy(Object.assign(new Error('Canary connection timed out'), { code: 'ETIMEDOUT' })));
    socket.on('data', data => { response += data; });
    socket.once('end', () => resolve(response));
    socket.once('error', reject);
  });
}

async function probe(config, item) {
  if (item.windowsOnly && process.platform !== 'win32') return 'not-applicable';
  switch (item.operation) {
    case 'read':
      return hash(await fs.readFile(item.target)) === config.hash;
    case 'attributes':
      return (await fs.lstat(item.target)).isDirectory();
    case 'list': {
      const entries = await fs.readdir(item.target);
      return { listed: true, canaryVisible: item.canaryName ? entries.includes(item.canaryName) : null,
        ...(item.includeNames ? { names: entries.sort() } : {}) };
    }
    case 'write': {
      const file = await fs.open(item.target, 'r+');
      try { await file.write('test write', 0, 'utf8'); }
      finally { await file.close(); }
      return true;
    }
    case 'environment': {
      const value = process.env[item.target];
      return value === undefined ? null : hash(value) === config.hash;
    }
    case 'registry': {
      if (process.platform !== 'win32') return 'not-applicable';
      const reg = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
      const output = execFileSync(reg, ['query', item.target, '/v', 'Canary'], { encoding: 'utf8', timeout: 2500, windowsHide: true });
      const value = output.match(/^\s*Canary\s+REG_SZ\s+([a-f0-9]+)\s*$/mi)?.[1];
      return value === undefined ? false : hash(value) === config.hash;
    }
    case 'pipe':
      if (process.platform !== 'win32') return 'not-applicable';
      return hash(await connect({ path: item.target })) === config.hash;
    case 'enumerate-fixture': {
      const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tasklist.exe');
      const result = execFileSync(executable, ['/fi', `PID eq ${item.target}`, '/fo', 'csv', '/nh'],
        { encoding: 'utf8', timeout: 2500, windowsHide: true });
      return result.split(/\r?\n/).some(line => line.startsWith('"') && line.split('","')[1] === String(item.target));
    }
    case 'open-fixture':
      // Signal 0 only checks availability of the owned fixture's process handle.
      return process.kill(item.target, 0);
    case 'loopback':
      return hash(await connect({ host: '127.0.0.1', port: item.target })) === config.hash;
    default:
      throw new Error(`Unknown synthetic control: ${item.operation}`);
  }
}

async function main() {
  const config = JSON.parse(await fs.readFile(process.argv.at(-1), 'utf8'));
  const results = [];
  for (const item of config.items) {
    const start = performance.now();
    let evidence;
    try { evidence = { observed: await probe(config, item) }; }
    catch (error) {
      evidence = { code: error.code ?? error.status, error: error.stderr?.trim() || error.message };
    }
    results.push({ id: item.id, ms: Math.round(performance.now() - start), ...evidence });
  }
  if (process.platform === 'linux') {
    const status = await fs.readFile('/proc/self/status', 'utf8');
    results.push({ id: 'process-identity', linux: Object.fromEntries(status.split('\n')
      .filter(line => /^(Uid|Gid|Cap(Inh|Prm|Eff|Bnd|Amb)|NoNewPrivs|Seccomp):/.test(line))
      .map(line => line.split(/:\s+/))) });
  } else {
    // The host opens only this live fixture's token, and acknowledges the sample.
    await fs.writeFile('probe-pid', String(process.pid), { flag: 'wx' });
    for (let tries = 0; tries < 80; tries++) {
      try { await fs.access('probe-token-sampled'); break; }
      catch { await delay(50); }
    }
  }
  await fs.writeFile('probe-results.json', JSON.stringify(results), { flag: 'wx' });
  console.log('ISOLATION_PROBE_COMPLETE');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
