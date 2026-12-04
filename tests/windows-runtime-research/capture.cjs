const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

module.exports = () => {
  console.log('CAPTURE_BEGIN');
  const child = spawnSync(process.execPath, [path.join(__dirname, 'capture-child.cjs')], {
    input: 'child stdout', encoding: 'utf8',
  });
  if (child.error) throw child.error;
  assert.equal(child.status, 0, JSON.stringify(child));
  assert.equal(child.stdout, 'child stdout');
  assert.equal(child.stderr, 'child stderr');
  console.log('CAPTURE_OK');
};

if (require.main === module) module.exports();
