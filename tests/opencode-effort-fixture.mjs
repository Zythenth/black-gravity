import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { printConfig } from './opencode-config-fixture.mjs';

const [journal, scenario, ...args] = process.argv.slice(2);
const password = process.env.OPENCODE_PASSWORD;
const sessionId = 'ses_effortFixture';
const providerID = 'openai';
const modelID = 'gpt-6.2-sol';
const entry = (id = modelID, variants = ['low', 'medium', 'high', 'xhigh', 'max'].map(id => ({ id }))) =>
  ({ providerID, id, name: id, variants });
const exportLimit = 1_048_576;
const largeExport = scenario?.startsWith('large-');
const rawExportScenario = scenario?.startsWith('raw-');
const limitExportScenario = scenario?.startsWith('limit-');
const totalBoundary = ['large-under-limit-by-one', 'large-at-limit-no-final-break', 'large-at-limit-crlf'].includes(scenario);
const multipleSteps = largeExport || [
  'small-mismatch-missing-message',
  'export-deadline', 'cancelled-run', 'unverified-run',
  'missing-step-message-id', 'conflicting-run-session-id', 'invalid-step-session-id',
].includes(scenario);
const turnMessageIds = runCount => [1, 2, 3].map(step => `msg_${runCount}_${step}`);

function turnEvents(ids) {
  const stepSessionId = scenario === 'invalid-step-session-id' ? '' : sessionId;
  const event = (type, part, eventSessionId = sessionId) =>
    console.log(JSON.stringify({ type, sessionID: eventSessionId, part }));
  for (const [index, messageID] of ids.entries()) {
    const part = { sessionID: stepSessionId, messageID };
    event('step_start', { ...part, type: 'step-start' });
    if (index === 0) {
      event('text', { ...part, type: 'text', text: 'Fixture reply' },
        scenario === 'conflicting-run-session-id' ? 'ses_other' : sessionId);
    }
    event('step_finish', {
      ...part, type: 'step-finish',
      messageID: scenario === 'missing-step-message-id' && index === 1 ? undefined : messageID,
    });
  }
}

function padText(parts, padding) {
  assert.ok(padding >= 0);
  const perPart = Math.floor(padding / parts.length);
  const remainder = padding % parts.length;
  for (const [index, part] of parts.entries()) {
    part.text += 'x'.repeat(perPart + Number(index < remainder));
  }
}

function turnExport(ids) {
  const requested = { id: modelID, providerID, variant: 'high' };
  const assistant = (id, text) => ({
    id, type: 'assistant', model: { ...requested }, time: { created: 1, completed: 2 },
    content: [
      { type: 'reasoning', text: 'Reviewed the fixture.' },
      { type: 'tool', tool: 'read', state: { status: 'completed', input: { filePath: 'tracked.txt' }, output: 'fixture\n' } },
      { type: 'text', text },
    ],
    finish: 'stop',
  });
  const boundary = totalBoundary || ['large-at-limit', 'large-over-limit-by-one'].includes(scenario);
  const historyText = 'Observed a fixture line. '.repeat(boundary ? 60 : 120);
  const history = Array.from({ length: largeExport ? 400 : 0 }, (_, index) => assistant(`msg_history_${index}`, historyText));
  const turn = ids.map(id => assistant(id, 'Fixture reply'));
  const middle = turn[1];

  const earlyMismatch = scenario === 'large-variant-mismatch-early';
  const lateMismatch = scenario === 'large-variant-mismatch-late';
  if (earlyMismatch || lateMismatch || scenario === 'large-mismatch-then-cut') middle.model.variant = 'low';
  if (scenario === 'large-model-mismatch') middle.model.id = 'other';
  if (scenario === 'large-provider-mismatch') middle.model.providerID = 'openai-compatible';
  if (scenario === 'large-missing-variant') delete middle.model.variant;
  if (scenario === 'large-history-mismatch') history.at(-1).model.variant = 'low';
  if (scenario === 'large-missing-message') turn.splice(1, 1);
  if (scenario?.endsWith('-mismatch-missing-message')) {
    middle.model.variant = 'low';
    turn.pop();
  }
  if (scenario === 'large-escaped-content') {
    const imitation = { ...middle, model: { ...requested, variant: 'low' } };
    turn[0].content[0].text = `Quoted "reasoning" \\ {[]} 🧪\n${JSON.stringify(imitation, null, 2)}`;
  }
  if (scenario === 'large-oversized-message') {
    middle.content.push(...history.map(() => ({ type: 'reasoning', text: historyText })));
    assert.ok(JSON.stringify(middle, null, 2).length > exportLimit);
  }

  let position = history.length;
  if (scenario === 'large-turn-start' || earlyMismatch || scenario === 'large-mismatch-then-cut') position = 0;
  if (scenario === 'large-turn-middle' || scenario === 'large-escaped-content') position = Math.floor(history.length / 2);
  const document = {
    info: { id: sessionId, model: requested },
    messages: [...history.slice(0, position), ...turn, ...history.slice(position)],
  };
  if (scenario === 'large-other-array') {
    document.messages = history;
    document.otherMessages = turn;
  }
  if (scenario === 'large-duplicate-message') document.messages.push(middle);
  if (scenario === 'large-oversized-envelope') {
    document.info.notes = history.map(() => historyText);
    assert.ok(JSON.stringify(document.info, null, 2).length > exportLimit);
  }

  if (boundary) history[0].content[0].text += ' 🧪';
  const finalBreak = scenario === 'large-at-limit-no-final-break' ? '' : '\n';
  const serialize = () => JSON.stringify(document, null, 2) + finalBreak;
  let output = serialize();
  if (boundary) {
    const target = exportLimit + Number(scenario === 'large-over-limit-by-one') - Number(scenario === 'large-under-limit-by-one');
    padText(history.map(message => message.content[2]), target - output.length);
    output = serialize();
    assert.equal(output.length, target);
    if (scenario === 'large-at-limit-no-final-break') assert.ok(output.includes('\n') && !output.endsWith('\n'));
    if (scenario === 'large-at-limit-crlf') {
      const lines = output.split('\n');
      assert.ok(lines.length > 2);
      output = lines.join('\r\n');
      assert.equal(output.length, target + lines.length - 1);
      assert.equal(output.replaceAll('\r\n', '\n').length, target);
    }
  }
  if (scenario === 'large-cut-json' || scenario === 'large-mismatch-then-cut') output = output.slice(0, -2);
  if (scenario === 'large-trailing-text') output += 'fixture-only trailing output\n';
  if (largeExport && !boundary) assert.ok(output.length > exportLimit);
  assert.ok(output.split('\n').every(line => line.length <= exportLimit));
  if (earlyMismatch || lateMismatch) {
    const variantOffset = output.indexOf('"variant": "low"');
    assert.ok(variantOffset >= 0);
    assert.equal(variantOffset > exportLimit, lateMismatch);
  }
  return output;
}

function rawExport(turn) {
  const info = `"info":{"id":"${sessionId}"}`;
  const message = JSON.stringify(turn);
  const document = `{${info},"messages":[${message}]}`;
  switch (scenario) {
    case 'raw-duplicate-messages':
    case 'raw-escaped-duplicate-messages':
    case 'raw-escaped-messages-first': {
      const escapedFirst = scenario === 'raw-escaped-messages-first';
      const escaped = escapedFirst || scenario === 'raw-escaped-duplicate-messages';
      const plainKey = '"messages":';
      const escapedKey = String.raw`"m\u0065ssages":`;
      const key = escaped ? escapedKey : plainKey;
      const output = escapedFirst
        ? `{${escapedKey}[],${plainKey}[${message}],${info}}\n`
        : `{${info},${plainKey}[],${key}[${message}]}\n`;
      assert.equal(output.split(plainKey).length - 1, escaped ? 1 : 2);
      if (escaped) assert.equal(output.split(escapedKey).length - 1, 1);
      if (escapedFirst) assert.ok(output.indexOf(escapedKey) < output.indexOf(plainKey));
      return output;
    }
    case 'raw-latched-duplicate-messages':
      return `{${info},"messages":[${message}]
,"messages":[]
}\n`;
    case 'raw-trailing-open-string':
      return `${document}\n"abc`;
    case 'raw-stderr-only':
    case 'raw-exit-code-only':
      return `${document}\n`;
    case 'raw-nested-messages':
      return `{"info":{"id":"${sessionId}","messages":[${message}]}}\n`;
    case 'raw-null-messages':
      return `{${info},"messages":null}\n`;
    case 'raw-numeric-message':
      return `{${info},"messages":[0]}\n`;
    case 'raw-missing-message-comma':
      return `{${info},"messages":[${message} {"id":"msg_old","type":"assistant"}]}\n`;
    case 'raw-two-documents':
      return `${document}\n{${info}}\n`;
    case 'raw-line-break-in-string':
      return `{${info},"messages":[${message}],"note":"first\nsecond"}\n`;
    default:
      assert.fail('Unexpected raw export scenario');
  }
}

function limitedExport(turn) {
  const [, measure, boundary] = scenario.split('-');
  const target = exportLimit + Number(boundary === 'above') - Number(boundary === 'below');
  const singleLine = measure === 'line';
  const parts = Array.from({ length: 4 }, () => ({ type: 'text', text: '🧪' }));
  const history = { ...turn, id: 'msg_history', content: parts };
  const messages = [turn];
  if (singleLine) {
    messages.unshift(...parts.map((part, index) => ({ ...history, id: `${history.id}_${index}`, content: [part] })));
  } else if (measure === 'history') {
    messages.unshift(history);
  }
  const info = { id: sessionId, ...(measure === 'envelope' ? { content: parts } : {}) };
  const indent = singleLine ? undefined : 2;
  const separator = singleLine ? '' : '\n';
  const serialize = () => {
    const header = `{"info":${JSON.stringify(info, null, indent)},"messages":[${separator}`;
    const document = objects => `${header}${objects.join(`,${separator}`)}${separator}]}`;
    const objects = messages.map(message => JSON.stringify(message, null, indent));
    return {
      body: document(objects),
      envelopeLength: document(objects.map((_, index) => String(index))).length + 1,
      messageLengths: objects.map(object => object.length),
    };
  };
  const size = ({ body, envelopeLength, messageLengths }) => {
    if (singleLine) return body.length;
    return measure === 'history' ? messageLengths[0] : envelopeLength;
  };
  padText(parts, target - size(serialize()));
  const measured = serialize();
  assert.equal(size(measured), target);
  if (measure !== 'envelope') assert.ok(measured.envelopeLength <= exportLimit);
  const otherMessages = measure === 'history' ? measured.messageLengths.slice(1) : measured.messageLengths;
  assert.ok(otherMessages.every(length => length <= exportLimit));
  const lineEnding = boundary === 'crlf' ? '\r\n' : '\n';
  const output = measured.body + lineEnding;
  if (singleLine) assert.equal(output.indexOf('\n'), target + lineEnding.length - 1);
  else assert.ok(output.split('\n').every(line => line.length <= exportLimit));
  return output;
}

function writeExport(output) {
  return new Promise((resolve, reject) => {
    process.stdout.write(output, error => error ? reject(error) : resolve());
  });
}

function recordLaunch() {
  appendFileSync(journal, JSON.stringify({
    argv: args, cwd: process.cwd(), pid: process.pid, passwordPresent: Boolean(password),
  }) + '\n');
}

// A fixture assertion must fail the launch check even when verification is expected to be unavailable.
const checkedExport = args[0] === 'session' && args[1] === 'export' &&
  (rawExportScenario || limitExportScenario || largeExport);
if (!checkedExport) recordLaunch();

switch (args[0]) {
  case '--version':
    console.log('opencode v2.4.3');
    break;
  case 'debug':
    printConfig(scenario);
    break;
  case 'models':
    console.log(`${providerID}/${modelID}`);
    break;
  case 'serve': {
    assert.deepEqual(args.slice(1), ['--hostname', '127.0.0.1', '--port', '0']);
    assert.match(password ?? '', /^[a-f0-9]{64}$/);
    assert.ok(Object.keys(process.env).every(name => !/_proxy$/i.test(name)));
    let queries = 0;
    const server = createServer((req, res) => {
      const location = new URL(req.url, 'http://127.0.0.1').searchParams.get('location[directory]');
      if (req.headers.authorization !== `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` ||
          !location || !path.isAbsolute(location) || !existsSync(location) || location === process.cwd()) {
        res.writeHead(403).end();
        return;
      }
      if (process.env.XDG_DATA_HOME?.startsWith('/run/black-gravity-opencode/')) {
        assert.equal(readFileSync(path.join(location, 'tracked.txt'), 'utf8'), 'fixture\n');
        assert.throws(() => writeFileSync(path.join(location, 'catalog-write.txt'), ''), { code: 'EROFS' });
        assert.equal(existsSync(path.resolve(path.dirname(journal), '../state/catalog-private.txt')), false);
      }
      queries += 1;
      const otherProvider = { ...entry(modelID), providerID: 'openai-compatible' };
      let catalog = [entry(), { ...entry('@cf/meta/llama-3.1-8b-instruct'), providerID: 'cloudflare-workers-ai' }, otherProvider];
      if (scenario === 'partial' && queries === 1) catalog = [];
      if (scenario === 'partial' && queries === 2) catalog = [entry(), entry('other')].map(item => ({ ...item, variants: [] }));
      if (scenario === 'missing') catalog = [entry(modelID, [{ id: 'High' }]), otherProvider];
      if (scenario === 'missing-model') catalog = [otherProvider];
      if (scenario === 'ambiguous') catalog.push(entry());
      if (scenario === 'duplicate-variant') catalog = [entry(modelID, [{ id: 'high' }, { id: 'high' }])];
      if (scenario === 'malformed') catalog.push({ ...entry('other'), variants: ['high'] });
      if (scenario === 'bad-variant-id') catalog.push(entry('other', [{ id: 'high#low' }]));
      const directory = scenario === 'wrong-location' ? process.cwd() : location.split(path.sep).join('/');
      const body = JSON.stringify(scenario === 'legacy-catalog' ? catalog : { location: { directory }, data: catalog });
      res.end(scenario === 'invalid-json' ? body + '\nfixture-only trailing output' : body);
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      console.log(`server listening on http://${scenario === 'bad-listener' ? 'localhost' : '127.0.0.1'}:${port}`);
    });
    break;
  }
  case 'api': {
    assert.equal(args[1], 'model.list');
    assert.equal(args[2], '--param');
    const key = 'location[directory]=';
    assert.ok(args[3].startsWith(key));
    assert.equal(args[4], '--server');
    assert.match(args[5], /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(Object.keys(process.env).every(name => !/_proxy$/i.test(name)));
    if (scenario === 'blocked-client') await delay(12_000);
    const url = new URL(args[5]);
    url.searchParams.set('location[directory]', args[3].slice(key.length));
    const response = await fetch(url, {
      headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` },
    });
    assert.equal(response.status, 200);
    console.log(await response.text());
    break;
  }
  case 'session':
    assert.equal(password, undefined);
    if (args[1] === 'list') {
      console.log(JSON.stringify([{ id: sessionId, directory: process.cwd() }]));
      break;
    }
    assert.deepEqual(args.slice(1), ['export', sessionId, '--standalone', '--sanitize']);
    if (scenario === 'export-warning') {
      console.error('export unavailable');
      process.exitCode = 1;
      break;
    }
    const runCount = readFileSync(journal, 'utf8').trim().split('\n').filter(line => JSON.parse(line).argv[0] === 'run').length;
    if (multipleSteps) {
      const output = turnExport(turnMessageIds(runCount));
      if (checkedExport) recordLaunch();
      await writeExport(output);
      break;
    }
    const currentId = `msg_${runCount}`;
    const requested = { id: modelID, providerID, variant: 'high' };
    const assistant = {
      type: 'assistant',
      model: { ...requested, ...(scenario === 'mismatch' ? { variant: 'low' } : {}),
        ...(scenario === 'bad-observed-variant' ? { variant: 'high#low' } : {}),
        ...(scenario === 'model-switch' ? { id: 'other' } : {}) },
      time: { created: 1, completed: 2 },
      content: [{ type: 'text', text: 'Fixture reply' }],
      finish: 'stop',
    };
    if (checkedExport) {
      const turn = { id: currentId, ...assistant };
      const output = rawExportScenario ? rawExport(turn) : limitedExport(turn);
      recordLaunch();
      await writeExport(output);
      if (scenario === 'raw-stderr-only') console.error('export warning');
      if (scenario === 'raw-exit-code-only') process.exitCode = 1;
      break;
    }
    const user = { type: 'user', model: requested, time: { created: 0 }, content: [{ type: 'text', text: 'Inspect the copy' }] };
    console.log(JSON.stringify({
      info: { id: scenario === 'wrong-session' ? 'ses_other' : sessionId, model: requested },
      messages: [
        { id: 'msg_old', ...assistant, model: requested },
        { id: scenario === 'user-echo' ? currentId : 'msg_user', ...user },
        ...(scenario === 'malformed-export' ? [{ info: { id: currentId }, parts: [] }]
          : ['echo-only', 'user-echo'].includes(scenario) ? [] : [{ id: currentId, ...assistant }]),
      ],
    }));
    break;
  case 'run': {
    assert.equal(password, undefined);
    for await (const _ of process.stdin) { /* consume the prompt */ }
    if (scenario === 'modify-copy') writeFileSync('README.md', 'modified by the fixture\n');
    const runCount = readFileSync(journal, 'utf8').trim().split('\n').filter(line => JSON.parse(line).argv[0] === 'run').length;
    if (multipleSteps) {
      turnEvents(turnMessageIds(runCount));
      break;
    }
    const event = (type, partType, extra = {}) => console.log(JSON.stringify({
      type, sessionID: sessionId, part: { sessionID: sessionId, messageID: `msg_${runCount}`, type: partType, ...extra },
    }));
    if (scenario === 'run-warning') {
      console.error('Variant unavailable');
      break;
    }
    event('step_start', 'step-start');
    event('text', 'text', { text: 'Fixture reply' });
    event('step_finish', 'step-finish');
    break;
  }
  default:
    assert.fail('Unexpected fixture command');
}
