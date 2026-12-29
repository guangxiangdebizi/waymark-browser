// Run in a fresh process at each revision with node --import tsx scripts/bench-page-search.ts.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { searchLines } from '../src/browser/perception/searchLines.js';

const block = 'ordinary line of text\r\n'.repeat(4999) + 'Order number 42\r\n';
const text = block.repeat(100);
const bytes = Buffer.byteLength(text);
const start = performance.now(), cpu = process.cpuUsage();
const result = await searchLines(text, { pattern: 'order', context: 2, limit: 50 });
const elapsedMs = performance.now() - start, { user, system } = process.cpuUsage(cpu);
const peakKiB = process.resourceUsage().maxRSS;

assert.equal(result.total, 100);
assert.equal(result.matches.length, 250);
assert.equal(result.truncated, true);
const sha256 = createHash('sha256').update(JSON.stringify(result)).digest('hex');
console.log(JSON.stringify({ bytes, elapsedMs, cpuMs: (user + system) / 1000, peakKiB, sha256 }));
