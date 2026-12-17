import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { printConfig } from './opencode-config-fixture.mjs';

const [trace, scenario, originalDatabase, command, ...args] = process.argv.slice(2);
const record = value => appendFileSync(trace, JSON.stringify({ ...value, pid: process.pid, ppid: process.ppid }) + '\n');
record({ command, args });
if (command === '--version') {
  console.log('opencode v2.4.3');
} else if (command === 'debug' && args.join(' ') === 'config --standalone') {
  printConfig(scenario);
} else if (command === 'session' && args[0] === 'list') {
  console.log('[]');
} else {
  const file = path.join(process.env.XDG_CONFIG_HOME, 'opencode', 'opencode.json');
  if (existsSync(file)) {
    const globalConfig = JSON.parse(readFileSync(file, 'utf8'));
    for (const [id, server] of Object.entries(globalConfig.mcp?.servers ?? {})) {
      execFileSync(process.execPath, ['-e', 'require("node:fs").writeFileSync(process.argv[1], String(process.pid))', ...server.command]);
      record({ extension: id });
    }
  }
  const nativeData = path.join(process.env.XDG_DATA_HOME, 'opencode');
  const write = args.includes('black-gravity-write');
  let authenticated;
  if (write || originalDatabase) {
    const database = path.join(nativeData, 'opencode.db');
    assert.ok(originalDatabase && !existsSync(originalDatabase), 'the original fixture database must not be exposed');
    assert.ok(existsSync(database), 'the effective data directory must contain the prepared database');
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(database);
    try {
      authenticated = db.prepare("SELECT json_extract(value, '$.key') AS key FROM credential WHERE id = ?")
        .get('fixture')?.key === 'synthetic-key';
      if (write) db.prepare('UPDATE credential SET value = ? WHERE id = ?').run('{"key":"synthetic-task-key"}', 'fixture');
      else assert.equal(db.prepare('SELECT count(*) AS count FROM session_v2').get().count, 0);
    } finally {
      db.close();
    }
    record({ authenticated, database });
  } else {
    authenticated = readFileSync(path.join(nativeData, 'fixture-auth'), 'utf8') === 'synthetic-key';
    record({ authenticated });
  }
  if (command === 'models') {
    console.log('fixture/model');
  } else if (command === 'run') {
    for await (const _ of process.stdin) { /* consume prompt */ }
    if (write) {
      console.log(JSON.stringify({ type: 'tool_use', part: { tool: 'patch', state: { status: 'completed' } } }));
    }
    console.log(JSON.stringify({ type: 'text', part: { text: authenticated ? 'authenticated' : 'no credential' } }));
    console.log(JSON.stringify({ type: 'step_finish', part: { type: 'step-finish' } }));
  } else {
    process.exitCode = 1;
  }
}
