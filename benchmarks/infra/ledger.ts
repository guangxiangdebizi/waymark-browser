// Run each comparison in a fresh process, from a checkout of the version being measured:
// node --expose-gc --import tsx benchmarks/infra/ledger.ts [MiB] [limit]
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuditLog } from '../../src/audit/AuditLog.js';

const mib = Number(process.argv[2] ?? 100), limit = Number(process.argv[3] ?? 2000);
assert.ok(Number.isSafeInteger(mib) && mib > 0 && Number.isSafeInteger(limit) && limit > 1000);
const dir = mkdtempSync(join(tmpdir(), 'waymark-ledger-'));
try {
  // Make one 1 KiB line per event without building the whole fixture in memory.
  const rows = mib * 1024;
  const line = (sequence: number) => {
    const id = '00000000-0000-4000-a000-' + String(sequence).padStart(12, '0');
    const event = { id, sequence, timestamp: '2020-01-01T00:00:00.000Z', action: 'read', status: 'success', session: 'bench', detail: '' };
    event.detail = 'x'.repeat(1023 - JSON.stringify(event).length);
    return JSON.stringify(event) + '\n';
  };
  for (let i = 0; i < rows; i += 256) {
    appendFileSync(join(dir, 'events.jsonl'), Array.from({ length: 256 }, (_, j) => line(i + j + 1)).join(''));
  }
  const log = new AuditLog(dir);
  global.gc?.();
  const start = process.memoryUsage();
  let peakHeap = start.heapUsed, peakRss = start.rss;
  const sample = () => {
    const { heapUsed, rss } = process.memoryUsage();
    peakHeap = Math.max(peakHeap, heapUsed);
    peakRss = Math.max(peakRss, rss);
  };
  const timer = setInterval(sample, 5).unref();
  const cpu = process.cpuUsage(), t0 = performance.now();
  const entries = await log.latest(limit, event => event.action === 'read');
  const ms = performance.now() - t0, { user, system } = process.cpuUsage(cpu);
  clearInterval(timer);
  sample();
  assert.equal(entries.length, Math.min(rows, limit));
  entries.forEach((event, i) => assert.equal(event.sequence, rows - i));
  console.log(JSON.stringify({
    node: process.version, mib, rows, limit, ms, cpuMs: (user + system) / 1000,
    sampledHeapGrowthMiB: (peakHeap - start.heapUsed) / 2 ** 20, sampledRssGrowthMiB: (peakRss - start.rss) / 2 ** 20,
  }));
} finally { rmSync(dir, { recursive: true, force: true }); }
