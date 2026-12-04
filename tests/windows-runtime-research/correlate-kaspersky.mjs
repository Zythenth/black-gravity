import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const [reportPath, eventsPath] = process.argv.slice(2);
assert.ok(reportPath && eventsPath && process.argv.length === 4,
  'Usage: node correlate-kaspersky.mjs <report.json> <kaspersky-blocks.json>');
const readJson = async file => JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
const report = await readJson(reportPath);
const events = await readJson(eventsPath);
assert.ok(Array.isArray(report.rows) && Array.isArray(events), 'Expected a kit report and an array of Kaspersky block records');
for (const event of events) {
  assert.ok(typeof event?.utc === 'string' && event.utc.endsWith('Z') && Number.isFinite(Date.parse(event.utc)) &&
    typeof event.detection === 'string' && event.detection.trim() && typeof event.path === 'string' && event.path.trim(),
  'Each block must have a UTC ISO timestamp, detection and path from the Kaspersky report');
}

const normalized = value => path.win32.normalize(value).toLowerCase();
function within(file, directory) {
  const base = normalized(directory).replace(/\\$/, '');
  return normalized(file).startsWith(`${base}\\`);
}

function spawnEperm(value) {
  if (typeof value === 'string') return /\bspawn(?:Sync)?\b[^\r\n]*\bEPERM\b/i.test(value);
  if (!value || typeof value !== 'object') return false;
  if (value.code === 'EPERM' && /^spawn(?:Sync)?(?:\s|$)/i.test(value.syscall ?? '')) return true;
  return Object.values(value).some(spawnEperm);
}

for (const row of report.rows) {
  if (!spawnEperm(row)) continue;
  const concurrent = events.filter(event => {
    const utc = Date.parse(event.utc);
    return utc >= Date.parse(row.started) - 1000 && utc <= Date.parse(row.finished) + 1000;
  });
  const matching = concurrent.filter(event => [row.work, row.taskAlias].some(directory => directory && within(event.path, directory)));
  row.antivirus = {
    classification: matching.length ? 'antivirus-interference'
      : concurrent.length ? 'possible-antivirus-interference-time-only' : 'no-matching-kaspersky-block',
    blocks: (matching.length ? matching : concurrent).map(({ utc, detection }) => ({ utc, detection })),
  };
}
const output = path.join(path.dirname(reportPath), 'report.kaspersky.json');
await writeFile(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
console.log(output);
