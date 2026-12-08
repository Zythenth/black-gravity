import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { execFileSync, execSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const option = name => args.find(arg => arg.startsWith(name + '='))?.slice(name.length + 1);
const agy15 = args.includes('agy-1.5');
const projectFlag = !args.includes('no-project-flag') && (agy15 || args.includes('with-project-flag'));
if (args.includes('--version')) { console.log(option('version') ?? (agy15 ? '1.5.0' : '1.2.11')); process.exit(0); }
if (args.includes('--help')) {
  console.log(['--input-format stream-json', '--output-format stream-json', '--model', '--conversation', '--sandbox', '--add-dir',
    ...(args.includes('no-new-project-flag') ? [] : ['--new-project']), ...(projectFlag ? ['--project <name>'] : []),
    ...(args.includes('no-settings') ? [] : ['--settings']),
    '--json-schema', '--mode (accept-edits, plan)', 'models'].join('\n'));
  process.exit(0);
}
if (args.includes('models')) {
  if (args.includes('auth')) { console.error('authentication required'); process.exit(1); }
  console.log('mock-pro\tMock Pro\nmock-flash\tMock Flash');
  process.exit(0);
}

if (!args.includes('--sandbox')) { console.error('sandbox flag required'); process.exit(2); }

let selectedProject;
if (agy15 || projectFlag || option('projects-dir')) {
  const name = args.includes('--project') ? args[args.indexOf('--project') + 1] : option('--project');
  const directory = option('projects-dir');
  const projects = directory && existsSync(directory) ? readdirSync(directory).filter(file => file.endsWith('.json')).flatMap(file => {
    try { return [JSON.parse(readFileSync(path.join(directory, file), 'utf8'))]; }
    catch { return []; }
  }) : [];
  selectedProject = args.includes('--new-project') ? path.basename(process.cwd())
    : projects.find(project => name && project?.name === name)?.name ?? 'default-cli-project';
}
const spawnLog = option('spawn-log');
if (spawnLog) appendFileSync(spawnLog, JSON.stringify({ args, cwd: process.cwd(), selectedProject }) + '\n');
const registration = option('write-project-registry');
if (args.includes('--new-project') && registration && registration !== 'missing') {
  const directory = option('projects-dir');
  mkdirSync(directory, { recursive: true });
  const register = name => {
    const id = randomUUID();
    const folder = registration === 'wrong-folder' ? path.dirname(process.cwd()) : process.cwd();
    const canonicalUri = pathToFileURL(folder).href;
    const folderUri = process.platform === 'win32' && registration === 'windows-drive-uri'
      ? canonicalUri.replace(/^file:\/\/\/(?=[A-Za-z]:\/)/, 'file://') : canonicalUri;
    const record = { id, name, projectResources: { resources: [{ folderUri }] } };
    const temp = path.join(path.dirname(directory), `${id}.tmp`);
    writeFileSync(temp, JSON.stringify(record), { flag: 'wx' });
    renameSync(temp, path.join(directory, `${id}.json`));
  };
  register(registration === 'wrong-name' ? 'Unexpected Project' : selectedProject);
}
const barrier = option('barrier-dir');
if (barrier) {
  mkdirSync(barrier, { recursive: true });
  const count = readdirSync(barrier).filter(name => name.endsWith('.started')).length;
  writeFileSync(path.join(barrier, `${process.pid}.started`), '');
  const release = path.join(barrier, 'release');
  if (args.includes('barrier-release')) writeFileSync(release, '');
  if (count < Number(option('barrier-count') ?? 1)) {
    const deadline = Date.now() + 30000;
    while (!existsSync(release)) {
      if (Date.now() > deadline) throw new Error('Fixture barrier timed out');
      await new Promise(resolve => setTimeout(resolve, 15));
    }
  }
}

let input = '';
for await (const chunk of process.stdin) input += chunk;
const prompt = JSON.parse(input.trim()).message.content;
const scenario = prompt.split(':')[0];
const conversationId = args.includes('--conversation') ? args[args.indexOf('--conversation') + 1] : 'mock-conversation';
if (args.includes('missing-conversation') && args.includes('--conversation')) {
  console.error(`Error: conversation ${conversationId} not found`);
  process.exit(1);
}
const schema = args.includes('--json-schema') ? JSON.parse(args[args.indexOf('--json-schema') + 1]) : undefined;
const writtenFile = 'BLACK_GRAVITY_TEST.md';
const writtenText = 'Antigravity MCP bridge test successful.';
const reviewWrittenFile = schema?.properties.reviewedFiles && existsSync(writtenFile);
const reviewPath = reviewWrittenFile ? writtenFile : 'source.txt';
const report = schema?.properties.reviewedFiles ? {
  summary: 'Fixture review', reviewedFiles: [reviewPath], findings: [{ severity: 'P2', path: reviewPath, line: 1,
    quote: scenario === 'fabricated-review' ? 'invented source' : reviewWrittenFile ? writtenText : 'source',
    message: 'Fixture finding', impact: 'Fixture impact', suggestion: 'Fixture suggestion' }], unverified: [],
} : schema ? { summary: 'Fixture plan', steps: [{ description: 'Inspect source', files: ['source.txt'], verification: 'Check requested behavior' }], unverified: ['Runtime not tested'] } : undefined;
if (scenario === 'comparison' && report?.findings && args[args.indexOf('--model') + 1] === 'mock-flash') {
  report.findings[0].severity = 'P3';
  report.findings[0].message = 'Flash interpretation';
}
const send = obj => process.stdout.write(JSON.stringify(obj) + '\n');
const result = (status = 'SUCCESS', extra = {}) => send({ event: 'result', result: { conversation_id: conversationId, status,
  response: prompt, usage: { input_tokens: args.includes('--conversation') ? 2 : 1, output_tokens: args.includes('--conversation') ? 4 : 2,
    total_tokens: args.includes('--conversation') ? 6 : 3, thinking_tokens: 0, cache_read_tokens: 0 },
  ...(report ? { structured_output: report } : {}), ...(status === 'ERROR' ? { error: 'mock failure' } : {}), ...extra } });
const finishReadOnly = () => {
  if (!args.includes('--settings') || !existsSync('.agents/bridge-execution-hook.mjs')) return;
  const decision = execFileSync(process.execPath, ['bridge-execution-hook.mjs'], {
    cwd: '.agents', encoding: 'utf8', input: JSON.stringify({
      toolCall: { name: 'finish', args: {} }, workspacePaths: [process.cwd()], conversationId,
    }),
  });
  if (JSON.parse(decision).decision !== 'allow') throw Error('fixture tool denied: finish');
};
send({ event: 'init', conversation_id: conversationId, init: { cwd: process.cwd(), model: args[args.indexOf('--model') + 1], args, ...(scenario === 'init-skills' ? { skills: ['anti-ai-code', 'anti-ai-security'] } : {}) } });
if (['oversized-stream', 'oversized-stream-late-key', 'oversized-stream-plain'].includes(scenario)) {
  const padding = 'x'.repeat(2_000_001);
  process.stdout.write(padding);
  process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'ERROR', response: 'injected-tail' } }) + '\n');
  const keyStart = '-----BEGIN ' + 'PRIVATE KEY-----';
  process.stderr.write('safe before: Olá 🌍\n');
  process.stderr.write(keyStart + '\nprivate-before-limit-fixture\n-----END ' + 'PRIVATE KEY-----\n');
  const oversized = scenario === 'oversized-stream-late-key' ? padding + keyStart
    : scenario === 'oversized-stream-plain' ? padding : keyStart + padding;
  process.stderr.write(oversized + '\n');
  process.stderr.write('rejected-tail\nprivate-body-fixture\n-----END ' + 'PRIVATE KEY-----\n');
  process.stderr.write('safe diagnostic\n');
  result('SUCCESS', { response: 'valid result' });
  await Promise.all([new Promise(resolve => process.stdout.write('', resolve)), new Promise(resolve => process.stderr.write('', resolve))]);
  process.exit(0);
}
if (scenario === 'resolve-command') {
  const executable = path.join(process.env.SystemRoot, 'System32', 'where.exe');
  const commandLine = '"' + executable + '" bridge-environment-fixture';
  const resolved = spawnSync(executable, ['bridge-environment-fixture'],
    { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  if (resolved.error) {
    console.error(resolved.error.message);
    process.exit(3);
  }
  const exitCode = resolved.status === 1 ? 42 : resolved.status;
  send({ event: 'step_update', step_update: { step_type: 'tool', state: 'DONE', tool_name: 'run_command',
    tool_info: { parameters: { CommandLine: commandLine }, output: JSON.stringify({ exitCode, source: resolved.stdout.trim(), pathExt: process.env.PATHEXT }) } } });
  result(exitCode === 0 ? 'SUCCESS' : 'ERROR');
  process.exit(exitCode === 0 ? 0 : 1);
}
const nativeTest = prompt.match(/<bridge-test-command>(.*?)<\/bridge-test-command>/s);
if (nativeTest && args.includes('denied-admin-result')) {
  const request = JSON.parse(nativeTest[1]);
  send({ event: 'step_update', step_update: { step_index: 0, state: 'DONE', step_type: 'tool', tool_name: 'run_command',
    tool_info: { parameters: { CommandLine: request.commandLine }, error: { type: 'TOOL_ERROR', message: 'context canceled' } } } });
  result('SUCCESS', { response: '', denied_actions: [{ action: 'escalate_admin', display_name: 'Bash' }] });
  process.exit(0);
}
if (nativeTest && args.includes('sandbox-acl')) {
  const request = JSON.parse(nativeTest[1]);
  send({ event: 'step_update', step_update: { step_index: 0, state: 'DONE', step_type: 'tool', tool_name: 'run_command',
    tool_info: { parameters: { CommandLine: request.commandLine }, output: 'Error: granting access to C:: Access is denied.' } } });
  result();
  process.exit(0);
}
if (nativeTest && args.includes('bypass-then-acl')) {
  const request = JSON.parse(nativeTest[1]);
  send({ event: 'step_update', step_update: { step_index: 0, state: 'DONE', step_type: 'tool', tool_name: 'run_command',
    tool_info: { parameters: { CommandLine: request.commandLine, BypassSandbox: true }, output: '' } } });
  send({ event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'run_command',
    tool_info: { parameters: { CommandLine: request.commandLine }, output: 'Error: granting access to C:: Access is denied.' } } });
}
if (nativeTest && !args.includes('no-test-events')) {
  const request = JSON.parse(nativeTest[1]);
  for (let index = 0; index < request.maxAttempts; index++) {
    const output = execSync(request.commandLine, { cwd: process.cwd(), encoding: 'utf8', windowsHide: true,
      shell: process.platform === 'win32' ? 'powershell.exe' : '/bin/sh' });
    send({ event: 'step_update', step_update: { step_index: index + (args.includes('bypass-then-acl') ? 2 : 0), state: 'DONE', step_type: 'tool', tool_name: 'run_command',
      tool_info: { name: 'run_command', parameters: { CommandLine: request.commandLine }, output } } });
    const encoded = output.trim().split('\n').at(-1).split(':').at(-1);
    if (JSON.parse(Buffer.from(encoded, 'base64').toString()).exitCode === 0) break;
    if (request.maxAttempts > 1) writeFileSync('source.txt', 'fixed');
  }
}

if (scenario === 'crash') process.exit(7);
if (scenario === 'timeout' || scenario === 'cancel' || scenario === 'slow') {
  await new Promise(resolve => setTimeout(resolve, scenario === 'slow' ? 300 : 3000));
}
if (scenario === 'stderr') console.error('mock diagnostic');
if (scenario === 'malformed') process.stdout.write('not-json\n');
if (scenario === 'split') {
  const bytes = Buffer.from(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', state: 'ACTIVE', text_delta: 'Olá' } }) + '\n');
  const accent = bytes.indexOf(Buffer.from('á'));
  process.stdout.write(bytes.subarray(0, accent + 1));
  await new Promise(resolve => setTimeout(resolve, 10));
  process.stdout.write(bytes.subarray(accent + 1));
  send({ event: 'step_update', step_update: { step_type: 'tool', state: 'ACTIVE', tool_name: 'write_to_file' } });
  send({ event: 'step_update', step_update: { step_type: 'tool', state: 'DONE', tool_name: 'write_to_file' } });
}
if (scenario === 'skills-read') {
  const response = JSON.stringify({ skill: readFileSync('.agents/skills/presentations/SKILL.md', 'utf8'),
    reference: readFileSync('.agents/skills/presentations/references/guide.md', 'utf8') });
  finishReadOnly();
  result('SUCCESS', { response });
  process.exit(0);
}
if (scenario === 'skills-tamper') writeFileSync('.agents/skills/presentations/SKILL.md', 'changed by fixture');
if (scenario === 'write') writeFileSync(path.join(process.cwd(), writtenFile), writtenText);
if (scenario === 'write-many') {
  writeFileSync(path.join(process.cwd(), 'one.txt'), 'one');
  writeFileSync(path.join(process.cwd(), 'two.txt'), 'two');
}
if (scenario === 'failure') { result('ERROR'); process.exit(1); }
finishReadOnly();
result();
