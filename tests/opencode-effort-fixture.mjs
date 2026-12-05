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
appendFileSync(journal, JSON.stringify({
  argv: args, cwd: process.cwd(), pid: process.pid, passwordPresent: Boolean(password),
}) + '\n');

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
