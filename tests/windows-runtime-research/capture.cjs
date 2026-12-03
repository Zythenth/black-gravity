const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

module.exports = () => {
  console.log('CAPTURE_BEGIN');
  const code = "process.stdin.once('data', data => { process.stdout.write(data); process.stderr.write('child stderr'); });";
  const child = spawnSync(process.execPath, ['-e', code], { input: 'child stdout', encoding: 'utf8' });
  if (child.error) throw child.error;
  assert.equal(child.status, 0, JSON.stringify(child));
  assert.equal(child.stdout, 'child stdout');
  assert.equal(child.stderr, 'child stderr');
  console.log('CAPTURE_OK');
};

if (require.main === module) module.exports();
