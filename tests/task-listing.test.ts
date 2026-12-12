import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { lstat, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createProjectCopy, discardProjectCopy, type ProjectCopy } from '../src/isolation.js';
import { outputSchemas, successOutputSchemas, testEvidenceSchema } from '../src/output-schemas.js';
import { readBootId } from '../src/process-tree.js';
import { StateStore } from '../src/state-store.js';
import type { TaskRecord, TestEvidence } from '../src/types.js';

const maxLineBytes = 262_144;
const createdAt = '2025-01-01T12:00:00.000Z';
const hash = 'a'.repeat(64);
const taskId = (index: number) => `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`;
const ids = (tasks: Array<{ taskId: string }>) => tasks.map(task => task.taskId);
const cursorFor = (key: unknown) => Buffer.from(JSON.stringify(key)).toString('base64url');

interface RpcMessage {
  id?: string | number;
  error?: { code?: number; message: string };
  result?: { isError?: boolean; structuredContent?: unknown; content?: Array<{ text?: string }> };
}

function readListing({ line, message }: { line: string; message: RpcMessage }) {
  const lineBytes = Buffer.byteLength(line, 'utf8');
  assert.ok(lineBytes + 1 <= maxLineBytes, `Listing used ${lineBytes + 1} bytes including the newline`);
  assert.equal(message.result?.isError, undefined, 'Expected a successful black_gravity_tasks result');
  const structured = message.result?.structuredContent;
  assert.ok(outputSchemas.black_gravity_tasks.safeParse(structured).success, 'Listing does not match the output schema');
  const text = message.result?.content?.[0]?.text;
  assert.ok(text === JSON.stringify(structured), 'Listing text does not match structuredContent');
  assert.deepEqual(JSON.parse(text!), structured);
  return { listing: successOutputSchemas.black_gravity_tasks.parse(structured), lineBytes };
}

function spawnStdio(serverPath: string, env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [serverPath], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-8000); });
  child.on('error', error => { stderr += error.message; });
  child.stdin.on('error', error => { stderr += error.message; });
  let nextId = 1;
  async function request(method: string, params: Record<string, unknown>, id: string | number = nextId++) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    for (;;) {
      const { value: line, done } = await lines.next();
      assert.ok(!done, `Server closed before replying to ${method}: ${stderr}`);
      const message = JSON.parse(line) as RpcMessage;
      if (message.id === id) return { line, message };
    }
  }
  return { async stop() {
    if (!child.killed && child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }, async connect() {
    const initialized = await request('initialize', {
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'task-list-test', version: '1' },
    });
    assert.ok(initialized.message.result, initialized.line);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const call = (name: string, args?: Record<string, unknown>, id?: string | number) =>
      request('tools/call', { name, arguments: args }, id);
    return { call, async list(args?: Record<string, unknown>, id?: string | number) {
      return readListing(await call('black_gravity_tasks', args, id)).listing;
    } };
  } };
}

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'black-gravity-task-list-test-')));
  const state = path.join(root, 'state');
  const source = path.join(root, 'source');
  const store = new StateStore(state);
  let copy: ProjectCopy | undefined;
  let stopServer: (() => Promise<void>) | undefined;
  t.after(async () => {
    await stopServer?.();
    if (copy) await discardProjectCopy(copy);
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const file = (id: string) => path.join(state, `${id}.json`);
  function save(record: Partial<TaskRecord> & Pick<TaskRecord, 'taskId'>, project?: ProjectCopy) {
    const options = { workingDirectory: project?.sourceDirectory ?? source, prompt: 'Persisted fixture prompt' };
    store.save({ record: { ...options, status: 'completed', createdAt, ...record },
      options, project, ownerPid: 2_147_483_646, cursor: 0, events: [] });
  }
  async function snapshotBytes() {
    const files = (await readdir(state, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile());
    const entries = await Promise.all(files.map(async entry => {
      const absolute = path.join(entry.parentPath, entry.name);
      return [path.relative(state, absolute), createHash('sha256').update(await readFile(absolute)).digest('hex')] as const;
    }));
    return Object.fromEntries(entries);
  }
  return { file, save, snapshotBytes, async makeCopy() {
    execFileSync('git', ['init', '--quiet', source]);
    await writeFile(path.join(source, 'source.txt'), 'source\n');
    copy = await createProjectCopy(source);
    return copy;
  }, async connect() {
    const server = spawnStdio(fileURLToPath(new URL('../src/index.js', import.meta.url)), {
      ...process.env, HOME: root, USERPROFILE: root, AGY_PATH: process.execPath,
      BRIDGE_STATE_DIRECTORY: state, BRIDGE_TEST_EXECUTOR: 'agy', BRIDGE_TOOL_PROFILE: 'full', COPY_RETENTION_HOURS: '87600',
    });
    stopServer = server.stop;
    return server.connect();
  } };
}

function oldEvidence(cwd: string): TestEvidence[] {
  const temp = { TEMP: null, TMP: null };
  return Array.from({ length: 20 }, (_, index) => ({
    command: `node check-${index}.js`, exitCode: 0, sha256: hash, treeSha256: hash, beforeTreeSha256: hash,
    recordedAt: createdAt, output: 'long stdout: 🧪 "fixture" \\ output\n'.repeat(500),
    source: 'windows-executor', sandbox: 'windows-processcontainer', testTaskId: taskId(1),
    processContainer: {
      policy: {
        version: '1.0.0', containerId: 'b'.repeat(32), containment: 'processcontainer',
        lifecycle: { destroyOnExit: true, preservePolicy: false },
        process: { commandLine: 'node check.js', cwd, env: ['PATH'], timeout: 30 },
        filesystem: { readwritePaths: [cwd], readonlyPaths: [], deniedPaths: [] },
        network: { egress: { default: 'deny' }, ingress: { default: 'deny', hostLoopback: 'deny' } },
        ui: { disable: false, clipboard: 'none', injection: false },
        processContainer: { leastPrivilege: false, capabilities: [] },
      },
      policySha256: hash, mxcVersion: '1.1.0', executableSha256: hash,
      node: { path: process.execPath, version: process.version }, tier: 'base-container',
      temp: { policy: { TEMP: cwd, TMP: cwd }, delivered: temp, observed: { ...temp, tmpdir: cwd } },
      workloadCommandLine: 'node check.js',
    },
  }));
}

test('stdio pages list a large old test lineage once and keep old snapshots readable and byte-identical', { timeout: 120_000 }, async t => {
  const { file, save, makeCopy, connect, snapshotBytes } = await fixture(t);
  const project = await makeCopy();
  const includedFiles = Array.from({ length: 1500 }, (_, index) => `dir-${index}/${'f'.repeat(213)}.txt`);
  assert.ok(JSON.stringify(includedFiles).length > 330_000);
  const tests = oldEvidence(project.copyDirectory);
  const taskIds = Array.from({ length: 12 }, (_, index) => taskId(index + 1));
  for (const [index, id] of taskIds.entries()) {
    save({ taskId: id, parentTaskId: taskIds[index - 1], copyDirectory: project.copyDirectory, mode: 'write',
      includedFiles, tests, ...(index === 0 ? { deliveryMode: 'messages' } : {}) }, project);
  }
  const badId = taskId(90);
  await writeFile(file(badId), '{broken');
  const before = await snapshotBytes();
  const client = await connect();
  const seen: string[] = [];
  let cursor: string | undefined;
  for (let index = 0; index < 3; index++) {
    const page = await client.list({ limit: 4, cursor });
    assert.equal(page.page.totalTasks, taskIds.length);
    assert.equal(page.page.quarantinedTotal, 1);
    assert.deepEqual(page.quarantinedTasks, [{ taskId: badId, reason: 'invalid-snapshot' }]);
    assert.equal(page.tasks.length, 4);
    seen.push(...ids(page.tasks));
    for (const row of page.tasks) {
      assert.ok(!('prompt' in row || 'includedFiles' in row || 'tests' in row || 'listingTruncated' in row));
      if (row.deliveryMode === 'messages') assert.ok(!('includedFileCount' in row || 'testCount' in row));
      else {
        assert.equal(row.includedFileCount, includedFiles.length);
        assert.equal(row.testCount, 20);
        assert.deepEqual(row.lastTest, { command: 'node check-19.js', exitCode: 0, sha256: hash,
          recordedAt: createdAt, source: 'windows-executor', testTaskId: taskId(1), sandbox: 'windows-processcontainer' });
      }
    }
    cursor = page.page.nextCursor ?? undefined;
    assert.equal(cursor === undefined, index === 2);
  }
  assert.deepEqual(seen, [...taskIds].reverse());
  const id = taskIds.at(-1)!;
  const status = await client.call('black_gravity_status', { taskId: id });
  const preview = await client.call('black_gravity_preview', { taskId: id, includePatch: false });
  const result = await client.call('black_gravity_result', { taskId: id, includeResult: false });
  assert.equal(successOutputSchemas.black_gravity_status.parse(status.message.result?.structuredContent).task.tests?.[19]?.output, tests[19]?.output);
  assert.equal(successOutputSchemas.black_gravity_preview.parse(preview.message.result?.structuredContent).tests[19]?.stale, true);
  assert.equal(successOutputSchemas.black_gravity_result.parse(result.message.result?.structuredContent).includedFileCount, includedFiles.length);
  assert.deepEqual(await snapshotBytes(), before);

  const childId = taskId(13);
  const { processContainer: _receipt, ...lastTest } = tests.at(-1)!;
  save({ taskId: childId, parentTaskId: id, tests: [{ ...lastTest, output: '', outputOmitted: true,
    outputSha256: createHash('sha256').update(lastTest.output).digest('hex'), inheritedFrom: id }] }, project);
  const row = (await client.list({ limit: 1 })).tasks[0]!;
  assert.ok('includedFileCount' in row);
  assert.equal(row.includedFileCount, project.includedFiles.length);
  const childResult = await client.call('black_gravity_result', { taskId: childId, includeResult: false });
  assert.equal(successOutputSchemas.black_gravity_result.parse(childResult.message.result?.structuredContent).includedFileCount, row.includedFileCount);
});

test('stdio byte budget stops before an oversized task, then advances with a stub and bounded quarantines', { timeout: 120_000 }, async t => {
  const { file, save, connect } = await fixture(t);
  save({ taskId: taskId(3) });
  save({ taskId: taskId(2), result: { response: '🧪"\\\u0001'.repeat(12_000) } });
  save({ taskId: taskId(1) });
  const quarantines = Array.from({ length: 1800 }, (_, index) => ({ taskId: taskId(100 + index), reason: 'invalid-snapshot' }));
  const quarantineJson = JSON.stringify(quarantines);
  assert.ok(Buffer.byteLength(quarantineJson) + Buffer.byteLength(JSON.stringify(quarantineJson)) > maxLineBytes);
  for (const entry of quarantines) writeFileSync(file(entry.taskId), '{broken');
  const client = await connect();
  // Quotes take two UTF-8 bytes each in the serialized request ID, plus the enclosing quotes.
  const requestId = '"'.repeat(511);
  const first = await client.list({}, requestId);
  assert.deepEqual(ids(first.tasks), [taskId(3)]);
  assert.ok(first.page.nextCursor);
  assert.equal(first.page.quarantinedTotal, quarantines.length);
  assert.ok(first.quarantinedTasks.length > 0 && first.quarantinedTasks.length < quarantines.length);
  assert.deepEqual(first.quarantinedTasks, quarantines.slice(0, first.quarantinedTasks.length));
  const second = await client.list({ limit: 1, cursor: first.page.nextCursor }, requestId);
  assert.deepEqual(second.tasks, [{ taskId: taskId(2), createdAt, status: 'completed', listingTruncated: true }]);
  assert.ok(second.page.nextCursor && second.page.nextCursor !== first.page.nextCursor);
  const third = await client.list({ cursor: second.page.nextCursor }, requestId);
  assert.deepEqual(ids(third.tasks), [taskId(1)]);
  assert.equal(third.page.nextCursor, null);
  assert.equal(third.page.totalTasks, 3);
});

test('stdio charges both UTF-8 page copies and the actual serialized request ID at the byte boundary', { timeout: 120_000 }, async t => {
  const { save, connect } = await fixture(t);
  save({ taskId: taskId(1), result: { response: '' } });
  const client = await connect();
  const baseline = await client.call('black_gravity_tasks', {}, 'x');
  assert.equal(baseline.message.result?.isError, undefined);
  assert.ok(successOutputSchemas.black_gravity_tasks.safeParse(baseline.message.result?.structuredContent).success);
  // Each emoji adds eight bytes across both copies; ASCII adds two. The request ID accounts for an odd byte.
  const available = maxLineBytes - Buffer.byteLength(baseline.line, 'utf8') - 1;
  const fittingId = 'x'.repeat(1 + available % 2);
  const response = '🧪'.repeat(Math.floor(available / 8)) + 'x'.repeat(Math.floor((available % 8) / 2));
  save({ taskId: taskId(1), result: { response } });
  const { listing, lineBytes } = readListing(await client.call('black_gravity_tasks', {}, fittingId));
  assert.equal(lineBytes + 1, maxLineBytes);
  assert.ok(listing.tasks[0] && 'result' in listing.tasks[0]);
  assert.deepEqual(listing.tasks[0].result, { response });
  const overCap = await client.list({}, fittingId + 'x');
  assert.deepEqual(overCap.tasks, [{ taskId: taskId(1), createdAt, status: 'completed', listingTruncated: true }]);
  assert.equal(overCap.page.nextCursor, null);
});

test('stdio keys survive new tasks, evicted snapshots and an absent cursor position', { timeout: 120_000 }, async t => {
  const { file, save, connect } = await fixture(t);
  save({ taskId: taskId(1), createdAt: '2025-01-01T11:59:59.900Z' });
  save({ taskId: taskId(2), createdAt: '2025-01-01T12:00:00Z' });
  save({ taskId: taskId(3), createdAt: '2025-01-01T12:00:00.0Z' });
  save({ taskId: taskId(4), createdAt: '2025-01-01T12:00:01Z' });
  save({ taskId: taskId(6), createdAt: '2025-01-01T11:59:59.950Z' });
  const client = await connect();
  const first = await client.list({ limit: 2 });
  assert.deepEqual(ids(first.tasks), [taskId(4), taskId(3)]);
  assert.ok(first.page.nextCursor);
  // The shared directory changes between calls, including eviction of the cursor's own record.
  save({ taskId: taskId(5), createdAt: '2025-01-01T12:00:02Z' });
  await rm(file(taskId(3)));
  await rm(file(taskId(6)));
  const second = await client.list({ limit: 1, cursor: first.page.nextCursor });
  assert.deepEqual(ids(second.tasks), [taskId(2)]);
  assert.ok(second.page.nextCursor);
  assert.equal(second.page.totalTasks, 4);
  const third = await client.list({ cursor: second.page.nextCursor });
  assert.deepEqual(ids(third.tasks), [taskId(1)]);
  assert.equal(third.page.nextCursor, null);
  assert.deepEqual(ids((await client.list({})).tasks), [taskId(5), taskId(4), taskId(2), taskId(1)]);
  assert.deepEqual(ids((await client.list({ cursor: cursorFor({ v: 1, createdAt, taskId: taskId(99) }) })).tasks),
    [taskId(2), taskId(1)]);
  const empty = await client.list({ cursor: cursorFor({ v: 1, createdAt: '2025-01-01T11:59:00.000Z', taskId: taskId(99) }) });
  assert.deepEqual(empty.tasks, []);
  assert.equal(empty.page.nextCursor, null);
  assert.equal(empty.page.totalTasks, 4);
});

test('stdio refuses invalid cursor, limit and request ID without changing state; limit defaults to 20', { timeout: 120_000 }, async t => {
  const { save, connect, snapshotBytes } = await fixture(t);
  for (let index = 1; index <= 21; index++) save({ taskId: taskId(index) });
  const client = await connect();
  const before = await snapshotBytes();
  const omitted = (await client.call('black_gravity_tasks')).message;
  assert.ok(omitted.result?.isError === true || omitted.error, 'Omitted arguments must be refused');
  const first = await client.list({});
  assert.equal(first.page.limit, 20);
  assert.deepEqual(ids(first.tasks), Array.from({ length: 20 }, (_, index) => taskId(21 - index)));
  assert.ok(first.page.nextCursor);
  assert.deepEqual(ids((await client.list({ cursor: first.page.nextCursor })).tasks), [taskId(1)]);
  assert.equal((await client.list({ limit: 50 })).tasks.length, 21);
  const key = { v: 1, createdAt, taskId: taskId(3) };
  for (const cursor of ['', '!!', 'bm90IGpzb24', cursorFor({ ...key, v: 2 }), cursorFor({ ...key, createdAt: 1 }),
    cursorFor({ ...key, taskId: 'bad' }), cursorFor({ ...key, createdAt: '2025-02-30T12:00:00.000Z' }),
    cursorFor({ ...key, unexpected: true }), first.page.nextCursor + '=', 'a'.repeat(513)]) {
    const { message } = await client.call('black_gravity_tasks', { cursor });
    assert.equal(message.result?.isError, true);
    assert.deepEqual(message.result?.structuredContent, { error: { code: 'INVALID_CURSOR',
      message: 'Use page.nextCursor from black_gravity_tasks or omit cursor to start a new listing.' } });
  }
  for (const limit of [0, 51, 1.5]) {
    const { message } = await client.call('black_gravity_tasks', { limit });
    assert.ok(message.result?.isError === true || message.error);
    assert.match(message.result?.content?.[0]?.text ?? message.error?.message ?? '', /limit/i);
  }
  const longId = 'é'.repeat(512);
  const { message } = await client.call('black_gravity_tasks', {}, longId);
  assert.equal(message.result?.isError, true);
  assert.deepEqual(message.result?.structuredContent, { error: { code: 'REQUEST_ID_TOO_LONG',
    message: 'Use a JSON-RPC request id whose JSON serialization is at most 1024 UTF-8 bytes.' } });
  assert.deepEqual(await snapshotBytes(), before);
});

test('stdio listing recovers interrupted tasks only after validating the cursor', { timeout: 120_000 }, async t => {
  const currentBoot = process.platform === 'linux' ? readBootId() : undefined;
  if (!currentBoot) {
    t.skip('A Linux boot ID is required to model a proven-dead owner');
    return;
  }
  const { connect, file } = await fixture(t);
  const client = await connect();
  const id = taskId(1);
  const otherBoot = currentBoot === taskId(2) ? taskId(3) : taskId(2);
  const options = { prompt: 'Interrupted fixture', workingDirectory: path.dirname(file(id)) };
  const snapshot = JSON.stringify({ version: 1, redacted: true, cursor: 0, events: [],
    ownerPid: 2_147_483_646, ownerStart: `${otherBoot}:1`, options,
    record: { ...options, taskId: id, createdAt, status: 'running' } });
  await writeFile(file(id), snapshot);
  const invalid = await client.call('black_gravity_tasks', { cursor: '!!' });
  assert.equal(invalid.message.result?.isError, true);
  assert.equal(await readFile(file(id), 'utf8'), snapshot);
  const [recovered] = (await client.list({})).tasks;
  assert.equal(recovered?.status, 'failed');
  assert.ok(recovered && 'error' in recovered);
  assert.equal(recovered.error?.code, 'SERVER_RESTARTED');
});

test('listing and evidence output schemas enforce their strict projections and summary consistency', () => {
  const schema = outputSchemas.black_gravity_tasks;
  const base = { taskId: taskId(1), status: 'completed', createdAt };
  const lastTest = { command: 'node check.js', exitCode: 0, sha256: hash, recordedAt: createdAt, source: 'agy-tool' };
  const row = { ...base, workingDirectory: 'project', includedFileCount: 2, testCount: 1, lastTest };
  const page = { tasks: [row, { ...base, deliveryMode: 'messages', workingDirectory: 'project' }, { ...base, listingTruncated: true }],
    page: { limit: 20, nextCursor: null, totalTasks: 3, quarantinedTotal: 0 }, quarantinedTasks: [] };
  assert.equal(schema.safeParse(page).success, true);
  for (const bad of [
    { ...page, quarantinedTasks: undefined },
    { ...page, page: { ...page.page, nextCursor: undefined } },
    { ...page, page: { ...page.page, limit: 51 } },
    { ...page, tasks: [{ ...row, includedFiles: [] }] },
    { ...page, tasks: [{ ...row, lastTest: { ...lastTest, output: 'hidden' } }] },
    { ...page, tasks: [{ ...row, lastTest: { ...lastTest, processContainer: {} } }] },
    { ...page, tasks: [{ ...base, listingTruncated: true, prompt: 'hidden' }] },
    { ...page, tasks: [{ ...row, deliveryMode: 'messages' }] },
  ]) assert.equal(schema.safeParse(bad).success, false);

  const full = { ...lastTest, output: 'original' };
  const summary = { ...full, output: '', outputSha256: hash, outputOmitted: true, inheritedFrom: taskId(1) };
  assert.equal(testEvidenceSchema.safeParse(full).success, true);
  assert.equal(testEvidenceSchema.safeParse(summary).success, true);
  for (const bad of [{ ...summary, output: 'not omitted' }, { ...summary, outputSha256: undefined },
    { ...summary, outputSha256: 'not a digest' }, { ...summary, outputOmitted: false }]) {
    assert.equal(testEvidenceSchema.safeParse(bad).success, false);
    assert.equal(successOutputSchemas.black_gravity_preview.shape.tests.element.safeParse({ ...bad, stale: false }).success, false);
  }
  assert.equal(successOutputSchemas.black_gravity_preview.shape.tests.element.safeParse({ ...summary, stale: false }).success, true);
});

async function taskSnapshotDigests(directory: string) {
  const uuid = successOutputSchemas.black_gravity_status.shape.task.shape.taskId;
  const snapshots = new Map<string, string>();
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const id = entry.name.slice(0, -5);
    if (!entry.isFile() || !entry.name.endsWith('.json') || id !== id.toLowerCase() || !uuid.safeParse(id).success) continue;
    snapshots.set(id, createHash('sha256').update(await readFile(path.join(directory, entry.name))).digest('hex'));
  }
  return snapshots;
}

test('real-state proof walks every page of a copied state directory', { timeout: 120_000 }, async t => {
  const serverPath = process.env.BLACK_GRAVITY_LISTING_PROOF_SERVER;
  const stateDirectory = process.env.BLACK_GRAVITY_LISTING_PROOF_STATE;
  const reportPath = process.env.BLACK_GRAVITY_LISTING_PROOF_REPORT;
  if (!serverPath || !stateDirectory || !reportPath) {
    t.skip('Set BLACK_GRAVITY_LISTING_PROOF_SERVER, BLACK_GRAVITY_LISTING_PROOF_STATE and BLACK_GRAVITY_LISTING_PROOF_REPORT');
    return;
  }
  assert.ok([serverPath, stateDirectory, reportPath].every(value => path.isAbsolute(value)), 'Listing proof paths must be absolute');
  const reportFile = path.join(await realpath(path.dirname(reportPath)), path.basename(reportPath));
  const relativeReport = path.relative(await realpath(stateDirectory), reportFile);
  assert.ok(path.isAbsolute(relativeReport) || relativeReport.startsWith(`..${path.sep}`), 'Write the report outside the copied state directory');
  assert.notEqual(path.relative(await realpath(serverPath), reportFile), '', 'The report must not overwrite the server bundle');
  const reportEntry = await lstat(reportFile).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  assert.ok(!reportEntry || (reportEntry.isFile() && reportEntry.nlink === 1), 'An existing report must be a regular file without aliases');

  const onDisk = await taskSnapshotDigests(stateDirectory);
  const serverSha256 = createHash('sha256').update(await readFile(serverPath)).digest('hex');
  const pages: Array<{ pageNumber: number; lineBytes: number; lineBytesWithNewline: number; taskCount: number; stubCount: number;
    quarantinedCount: number; totalTasks: number; quarantinedTotal: number; lastPage: boolean }> = [];
  const listedIds: string[] = [];
  const listed = new Set<string>(), duplicates = new Set<string>(), quarantined = new Set<string>();
  const beyondFirstPageStatus: Array<{ taskId: string; success: boolean; status?: string; errorCode?: number | string | null }> = [];
  const startedAt = new Date().toISOString();
  const server = spawnStdio(serverPath, { ...process.env, BRIDGE_STATE_DIRECTORY: stateDirectory });
  t.after(server.stop);
  try {
    const client = await server.connect();
    let cursor: string | null = null;
    do {
      assert.ok(pages.length < 200, 'Listing exceeded 200 pages');
      const { listing, lineBytes } = readListing(await client.call('black_gravity_tasks', cursor === null ? {} : { cursor }));
      cursor = listing.page.nextCursor;
      pages.push({
        pageNumber: pages.length + 1, lineBytes, lineBytesWithNewline: lineBytes + 1,
        taskCount: listing.tasks.length, stubCount: listing.tasks.filter(task => 'listingTruncated' in task).length,
        quarantinedCount: listing.quarantinedTasks.length, totalTasks: listing.page.totalTasks,
        quarantinedTotal: listing.page.quarantinedTotal, lastPage: cursor === null,
      });
      for (const id of ids(listing.tasks)) {
        listedIds.push(id);
        if (listed.has(id)) duplicates.add(id);
        listed.add(id);
      }
      for (const entry of listing.quarantinedTasks) quarantined.add(entry.taskId);
    } while (cursor !== null);

    const firstPageCount = pages[0]!.taskCount;
    const laterIds = new Set(listedIds.slice(firstPageCount));
    for (const id of listedIds.slice(0, firstPageCount)) laterIds.delete(id);
    for (const id of [...laterIds].slice(0, 3)) {
      const { message } = await client.call('black_gravity_status', { taskId: id });
      const structured = message.result?.structuredContent;
      const status = successOutputSchemas.black_gravity_status.safeParse(structured);
      if (!message.error && !message.result?.isError && status.success && status.data.task.taskId === id) {
        beyondFirstPageStatus.push({ taskId: id, success: true, status: status.data.task.status });
      } else {
        const error = structured as { error?: { code?: string } } | undefined;
        beyondFirstPageStatus.push({ taskId: id, success: false, errorCode: error?.error?.code ?? message.error?.code ?? null });
      }
    }
  } finally {
    await server.stop();
  }

  const after = await taskSnapshotDigests(stateDirectory);
  const finishedAt = new Date().toISOString();
  const missing = [...onDisk.keys()].filter(id => !listed.has(id) && !quarantined.has(id));
  const extra = [...listed].filter(id => !onDisk.has(id));
  const changedFiles = [...onDisk.keys()].filter(id => after.has(id) && after.get(id) !== onDisk.get(id)).map(id => `${id}.json`);
  const totals = {
    pages: pages.length, listed: listedIds.length, distinctListed: listed.size, totalTasks: pages[0]!.totalTasks,
    quarantined: quarantined.size, quarantinedTotal: pages[0]!.quarantinedTotal,
    stubs: pages.reduce((sum, page) => sum + page.stubCount, 0),
  };
  await writeFile(reportFile, JSON.stringify({
    serverPath, serverSha256, stateDirectory, startedAt, finishedAt, onDisk: onDisk.size, pages, totals,
    listedIds, duplicates: [...duplicates], missing, extra, quarantined: [...quarantined], beyondFirstPageStatus, changedFiles,
  }, null, 2) + '\n', { flag: reportEntry ? 'w' : 'wx', mode: 0o600 });
  assert.deepEqual([...duplicates], []);
  assert.deepEqual(missing, []);
  assert.deepEqual(extra, []);
  assert.deepEqual([...new Set(pages.map(page => page.totalTasks))], [listed.size]);
  assert.ok(beyondFirstPageStatus.every(entry => entry.success), 'A task found beyond the first page failed its status check');
  assert.deepEqual(new Set(after.keys()), new Set(onDisk.keys()), 'Top-level task snapshot filenames changed');
});
