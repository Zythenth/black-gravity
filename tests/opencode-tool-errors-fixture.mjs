import { appendFileSync, readFileSync } from 'node:fs';

const [journal, , ...args] = process.argv.slice(2);

if (args[0] !== 'run') {
  await import('./opencode-effort-fixture.mjs');
} else {
  appendFileSync(journal, JSON.stringify({
    argv: args, cwd: process.cwd(), pid: process.pid, passwordPresent: Boolean(process.env.OPENCODE_PASSWORD),
  }) + '\n');
  for await (const _ of process.stdin) {}

  const runCount = readFileSync(journal, 'utf8').trim().split('\n').filter(line => JSON.parse(line).argv[0] === 'run').length;
  const sessionID = 'ses_effortFixture';
  const messageID = `msg_${runCount}`;
  const event = (type, partType, extra = {}) => console.log(JSON.stringify({
    type, sessionID, part: { sessionID, messageID, type: partType, ...extra },
  }));

  event('step_start', 'step-start');
  event('tool_use', 'tool', {
    tool: 'read',
    callID: 'call_read',
    state: {
      status: 'error',
      input: { path: 'soma-2.txt' },
      error: 'File not found: soma-2.txt\n\nDid you mean one of these?\nsoma.txt',
    },
  });
  event('text', 'text', { text: 'Fixture reply' });
  event('step_finish', 'step-finish');
}
