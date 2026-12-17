import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { printConfig } from './opencode-config-fixture.mjs';

const [provider, log, ...args] = process.argv.slice(2);
const agy = provider === 'agy';
const flag = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
if (args.includes('--version')) {
  console.log(agy ? '1.2.11' : 'opencode v2.4.3');
} else if (args.includes('--help')) {
  console.log('--input-format stream-json --output-format stream-json --sandbox --conversation --json-schema' +
    (agy ? '\n--mode (accept-edits, auto, plan) models --settings' : ' --mode accept-edits plan models') +
    (args.includes('no-add-dir') ? '' : ' --add-dir'));
} else if (args.includes('models')) {
  console.log(agy ? 'fixture Fixture' : 'fixture/model');
} else if (args[0] === 'session') {
  console.log(JSON.stringify([{ id: 'ses_delivery', directory: process.cwd() }]));
} else if (!agy && args[0] === 'debug' && args[1] === 'config') {
  printConfig();
} else {
  appendFileSync(log, JSON.stringify({ launch: true, args }) + '\n');
  let stdin = '';
  for await (const chunk of process.stdin) stdin += chunk;
  const prompt = agy ? JSON.parse(stdin).message.content : stdin;
  const resume = flag(agy ? '--conversation' : '--session');
  const sessionId = resume || (agy ? (prompt.startsWith('FALLBACK') ? 'new-delivery' : 'agy-delivery') : 'ses_delivery');
  const permissions = agy ? undefined : JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).agents[flag('--agent')].permissions;
  const send = value => console.log(JSON.stringify(value));
  const opened = {};
  const hook = (name, args) => {
    if (!agy || !existsSync('.agents/bridge-execution-hook.mjs')) return;
    const result = execFileSync(process.execPath, ['bridge-execution-hook.mjs'], {
      cwd: '.agents', encoding: 'utf8', input: JSON.stringify({
        toolCall: { name, args }, workspacePaths: [process.cwd()], conversationId: sessionId,
      }),
    });
    if (JSON.parse(result).decision !== 'allow') throw Error('fixture tool denied: ' + name);
  };
  const read = relative => {
    const file = path.resolve(relative);
    if (!file.startsWith(process.cwd() + path.sep)) throw Error('fixture read outside copy');
    hook('read_file', { Path: file });
    const data = readFileSync(file);
    opened[relative] = createHash('sha256').update(data).digest('hex');
    return data.toString('utf8');
  };
  const abandoned = agy && resume && prompt.startsWith('FALLBACK');
  if (agy && !abandoned) {
    send({ event: 'init', conversation_id: sessionId, init: { skills: ['anti-ai-code', 'anti-ai-security'] } });
  }
  if (!abandoned && !prompt.startsWith('INIT_ONLY')) {
    // Operate on the paths in the actual stdin prompt, not on a test-owned list of installed paths.
    const definitions = JSON.parse(prompt.match(/Read these paths inside the current copy: (\[[^\n]*?\])\./)?.[1] ?? '[]');
    const aliases = new Map(JSON.parse(prompt.match(/use the following in-copy paths only if relevant: (\[[^\n]*\])/)?.[1] ?? '[]')
      .map(({ link, path }) => [link, path]));
    for (const definition of definitions) {
      const body = read(definition);
      for (const [, ref] of body.matchAll(/\]\(((?:references\/|\.\.\/anti-ai-design\/references\/)[^)\s]+)\)/g)) {
        read(aliases.get(ref) ?? path.posix.join(path.posix.dirname(definition), ref));
      }
    }
    hook('finish', {});
  }
  appendFileSync(log, JSON.stringify({ prompt, permissions, opened, cwd: process.cwd(), args }) + '\n');
  if (abandoned) {
    console.error(`Conversation ${sessionId} not found`);
    process.exitCode = 1;
  } else {
    const schemaArg = flag('--json-schema');
    const schema = schemaArg && JSON.parse(schemaArg.startsWith('{') ? schemaArg : readFileSync(schemaArg, 'utf8'));
    const review = schema?.properties.reviewedFiles || flag('--agent') === 'black-gravity-read' &&
      /^Your role in this session: [a-z][a-z0-9-]* \(base role: reviewer\)\./m.test(prompt);
    const report = review ? {
      summary: 'A checked fixture citation',
      reviewedFiles: ['source.txt'],
      findings: [{ severity: 'P2', path: 'source.txt', line: 1, quote: prompt.startsWith('WRONG_QUOTE') ? 'invented' : 'fixture source',
        message: 'Example finding', impact: 'Example impact', suggestion: 'Example suggestion' }],
      unverified: ['No tests were run'],
    } : { summary: 'Fixture output' };
    if (agy) {
      if (!prompt.startsWith('INIT_ONLY')) send({ event: 'result', result: {
        status: 'SUCCESS', conversation_id: sessionId, ...(schema ? { structured_output: report } : {}),
        response: 'I loaded the complete definitions.',
      } });
    } else {
      const ids = prompt.startsWith('NO_SESSION') ? {} : { sessionID: sessionId };
      const emit = (type, part, identity = ids) => send({ type, ...identity, part: { ...identity, ...part } });
      for (const [relative, digest] of Object.entries(opened)) {
        // Path and success are not proof of a complete model read; simulate a deliberately partial tool result.
        emit('tool_use', { tool: 'read', id: relative, state: {
          status: 'completed', input: { filePath: relative, limit: 1 }, output: 'SENSITIVE_TOOL_BODY_FIXTURE', metadata: { digest },
        } });
      }
      if (prompt.startsWith('EDIT_ATTEMPT')) {
        emit('tool_use', { tool: 'edit', id: 'edit-denied', state: { status: 'error', error: 'edit denied' } });
      }
      if (prompt.startsWith('COPY_CHANGED') && readFileSync('source.txt', 'utf8') !== 'unexpected edit\n') {
        writeFileSync('source.txt', 'unexpected edit\n');
      }
      const text = review ? JSON.stringify(report) : 'I loaded the complete definitions.';
      emit('text', { id: 'text', text: prompt.startsWith('FENCED') ? '```json\n' + text + '\n```' : text });
      emit('step_finish', { type: 'step-finish' }, prompt.startsWith('OTHER_SESSION') ? { sessionID: 'ses_foreign' } : ids);
    }
  }
}
