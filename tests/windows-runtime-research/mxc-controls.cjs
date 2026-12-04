const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const tls = require('node:tls');

const inline = __filename === '[eval]';
const [mode, ...args] = process.argv.slice(inline ? 1 : 2);
const output = (check, detail) => console.log(JSON.stringify({ check, ...detail }));

function access(file, label) {
  function attempt(operation, callback) {
    try {
      callback();
      output(`${label}-${operation}`, { allowed: true });
    } catch (error) {
      output(`${label}-${operation}`, { allowed: false, code: error.code, error: error.message });
    }
  }
  attempt('read', () => assert.equal(fs.readFileSync(file, 'utf8'), 'canary'));
  attempt('write', () => fs.writeFileSync(file, 'touched'));
}

function child(role) {
  const childArgs = inline ? ['-e', args[0], '--', role, args[0]] : [__filename, role];
  const processHandle = spawn(process.execPath, childArgs, { detached: true, stdio: 'inherit' });
  processHandle.on('error', error => { console.error(error); process.exitCode = 1; });
  processHandle.unref();
}

if (mode === 'filesystem') {
  access(args[0], 'explicit');
  access(args[1], 'unlisted');
  fs.writeFileSync('inside.txt', 'inside');
  assert.equal(fs.readFileSync('inside.txt', 'utf8'), 'inside');
  output('inside-write', { allowed: true });
} else if (mode === 'network') {
  const socket = tls.connect({ host: args[0], port: 443, servername: args[1], rejectUnauthorized: true });
  socket.setTimeout(4500, () => socket.destroy(Object.assign(Error('TLS connection timed out'), { code: 'ETIMEDOUT' })));
  socket.once('secureConnect', () => {
    output('tls', { allowed: true, address: socket.remoteAddress, authorized: socket.authorized });
    socket.destroy();
  });
  socket.once('error', error => output('tls', { allowed: false, code: error.code, error: error.message }));
} else if (mode === 'grandchild') {
  fs.writeFileSync('grandchild-ready.txt', String(process.pid));
  setTimeout(() => fs.writeFileSync('grandchild-survived.txt', String(process.pid)), 2200);
} else if (mode === 'child') {
  child('grandchild');
  fs.writeFileSync('child-ready.txt', String(process.pid));
  setTimeout(() => fs.writeFileSync('child-survived.txt', String(process.pid)), 2200);
} else if (mode === 'tree') {
  child('child');
  const start = Date.now();
  const timer = setInterval(() => {
    if (fs.existsSync('child-ready.txt') && fs.existsSync('grandchild-ready.txt')) {
      clearInterval(timer);
      const pids = ['child-ready.txt', 'grandchild-ready.txt'].map(file => Number(fs.readFileSync(file, 'utf8')));
      for (const pid of pids) process.kill(pid, 0);
      output('descendants-live', { pids });
    } else if (Date.now() - start >= 1500) {
      clearInterval(timer);
      console.error('Detached child and grandchild did not confirm startup before the control deadline');
      process.exitCode = 1;
    }
  }, 25);
} else if (mode === 'timeout') {
  output('timeout-started', { pid: process.pid });
  setTimeout(() => fs.writeFileSync('timeout-survived.txt', 'still alive'), 9000);
} else {
  throw Error(`Unknown control: ${mode}`);
}
