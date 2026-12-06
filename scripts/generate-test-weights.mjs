import { readFileSync, readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const WINDOWS_PACKAGE_TASK = 'test:package';
const platforms = ['linux', 'win32'];
const suffix = '.test.js';

export function builtTestFiles() {
  return readdirSync('dist/tests').filter(name => name.endsWith(suffix)).sort();
}

// Input: ["medianMs", observationsPerMedian], then [stem, linuxMs, win32Ms]
// rows and one [test:package, win32Ms] row. Array rows keep duplicate keys
// visible after JSON.parse. One rounded median millisecond is one weight unit.
// Reproduce the canonical JSON after building: node scripts/generate-test-weights.mjs
export function generateTestWeights(input, files) {
  const rows = JSON.parse(input);
  const header = rows?.[0];
  if (!Array.isArray(rows) || !Array.isArray(header) || header.length !== 2 ||
      header[0] !== 'medianMs' || !Number.isSafeInteger(header[1]) || header[1] <= 0) {
    throw new Error('Invalid timing header: expected medianMs and a positive observation count');
  }

  const stems = files.map(file => file.slice(0, -suffix.length)).sort();
  const expected = new Set([...stems, WINDOWS_PACKAGE_TASK]);
  const timings = new Map();
  for (const row of rows.slice(1)) {
    if (!Array.isArray(row) || typeof row[0] !== 'string') throw new Error('Invalid timing row');
    const [name, ...durations] = row;
    if (!expected.has(name)) throw new Error(`Unknown timing key: ${JSON.stringify(name)}`);
    if (timings.has(name)) throw new Error(`Duplicate timing key: ${name}`);
    const count = name === WINDOWS_PACKAGE_TASK ? 1 : platforms.length;
    if (durations.length !== count || durations.some(ms => !Number.isSafeInteger(ms) || ms <= 0)) {
      throw new Error(`Invalid durations for ${name}: expected ${count} positive integer millisecond values`);
    }
    timings.set(name, durations);
  }

  const missing = [...expected].filter(name => !timings.has(name));
  if (missing.length) throw new Error(`Missing durations for: ${missing.join(', ')}`);

  // Stable platform and stem order, independent of discovery and timing row order.
  return Object.fromEntries(platforms.map((platform, column) => {
    const entries = stems.map(stem => [stem, timings.get(stem)[column]]);
    if (platform === 'win32') entries.push([WINDOWS_PACKAGE_TASK, timings.get(WINDOWS_PACKAGE_TASK)[0]]);
    if (!Number.isSafeInteger(entries.reduce((total, [, weight]) => total + weight, 0))) {
      throw new Error(`Total ${platform} weight exceeds the safe integer range`);
    }
    return [platform, Object.fromEntries(entries)];
  }));
}

export function loadTestWeights(files) {
  return generateTestWeights(readFileSync(new URL('./test-timings.json', import.meta.url), 'utf8'), files);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(loadTestWeights(builtTestFiles()), null, 2));
}
