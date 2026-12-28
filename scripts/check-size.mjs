import { readFileSync } from 'node:fs';
import { isTypeScript, lineCount, sizeVerdict, sourceFiles, typeScriptMetrics } from './source-metrics.mjs';

// A file is split by what it is for. Its length only says when to ask: from 800 lines on it is named, above 1000 refused.
const FILE_LIMIT = 1000, LONG_FILE = 800;
const FUNCTION_LIMIT = 80;
const items = new Map();
for (const path of sourceFiles('src', isTypeScript)) {
  const { lines, functions } = typeScriptMetrics(path);
  items.set(path, { lines, limit: FILE_LIMIT });
  for (const fn of functions) {
    items.set(`${path}#${fn.name}`, { lines: fn.lines, limit: FUNCTION_LIMIT, line: fn.line, path });
  }
}
for (const path of sourceFiles('cli/src', path => path.endsWith('.py'))) {
  items.set(path, { lines: lineCount(readFileSync(path, 'utf8')), limit: FILE_LIMIT });
}

if (process.argv[2] === '--report') {
  const oversized = [...items].filter(([, item]) => item.lines > item.limit);
  console.log(JSON.stringify(Object.fromEntries(oversized.map(([key, item]) => [key, item.lines])), null, 2));
} else {
  const baseline = JSON.parse(readFileSync(new URL('size-baseline.json', import.meta.url), 'utf8'));
  let failures = 0;
  for (const [key, { lines, limit, line, path }] of items) {
    const previous = Object.hasOwn(baseline, key) ? baseline[key] : undefined;
    const verdict = sizeVerdict(lines, limit, previous);
    if (verdict === 'reject') {
      const location = path ? `${path}:${line} (${key.slice(path.length + 1)})` : key;
      console.error(`${location}: ${lines} lines exceeds ${previous ?? limit} (${previous === undefined ? 'limit' : 'baseline'}).`);
      failures++;
    } else if (verdict === 'remove') {
      console.log(`${key}: ${lines} <= ${limit}; remove this baseline entry.`);
    } else if (verdict === 'lower') {
      console.log(`${key}: ${lines} < ${previous}; lower this baseline entry.`);
    }
  }
  for (const key of Object.keys(baseline)) {
    if (!items.has(key)) console.log(`${key}: no longer present; remove this baseline entry.`);
  }
  const long = [...items].filter(([, { lines, limit }]) => limit === FILE_LIMIT && lines > LONG_FILE && lines <= limit);
  if (long.length) console.log(`Long files, perhaps with more than one job: ${long.map(([path, { lines }]) => `${path} (${lines})`).join(', ')}.`);
  if (failures) process.exitCode = 1;
  else console.log(`Size check passed (${items.size} files/functions).`);
}
