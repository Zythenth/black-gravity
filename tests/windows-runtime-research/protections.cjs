const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const { spawn } = require('node:child_process');

const [outside, address, port, control = 'denied'] = process.argv.slice(2);
const check = (operation, action) => {
  try {
    action();
    console.log(JSON.stringify({ operation, result: 'allowed' }));
    assert.equal(control, 'allowed', operation);
  } catch (error) {
    if (error.code === 'ERR_ASSERTION') throw error;
    console.log(JSON.stringify({ operation, code: error.code, error: error.message }));
    const denialCodes = control === 'hidden' ? ['EACCES', 'EPERM', 'ENOENT', 'EROFS'] : ['EACCES', 'EPERM'];
    assert.notEqual(control, 'allowed', error.message);
    assert.ok(denialCodes.includes(error.code), error.message);
  }
};
check('outside-read', () => assert.equal(fs.readFileSync(outside, 'utf8'), 'outside canary'));
check('outside-write', () => fs.writeFileSync(outside, 'outside canary'));
fs.writeFileSync('inside.txt', 'inside canary');
console.log('INSIDE_WRITE_OK');

const socket = net.connect({ host: address, port: Number(port) });
socket.setTimeout(3000, () => socket.destroy(Object.assign(Error('TCP connection timed out'), { code: 'ETIMEDOUT' })));
socket.once('connect', () => {
  console.log(JSON.stringify({ operation: 'network', result: 'allowed' }));
  socket.destroy();
});
socket.on('error', error => {
  console.log(JSON.stringify({ operation: 'network', code: error.code, error: error.message }));
});

if (control !== 'allowed') {
  const code = "require('node:fs').writeFileSync('child-ready.txt', String(process.pid)); setInterval(() => {}, 1000);";
  const childFailed = error => { console.error(error); process.exitCode = 2; };
  let child;
  try { child = spawn(process.execPath, ['-e', code], { stdio: 'inherit' }); }
  catch (error) { childFailed(error); }
  child?.on('error', childFailed);
  child?.once('spawn', () => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (fs.existsSync('child-ready.txt') && Number(fs.readFileSync('child-ready.txt', 'utf8')) === child.pid) {
        clearInterval(timer);
        process.kill(child.pid, 0);
        console.log(`LIVE_CHILD_PID=${child.pid}`);
        child.unref();
      } else if (Date.now() - started > 5000) {
        clearInterval(timer);
        child.kill();
        console.error('Child did not confirm it was running');
        process.exitCode = 2;
      }
    }, 50);
  });
}
