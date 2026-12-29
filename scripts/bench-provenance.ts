// node --import tsx scripts/bench-provenance.ts [events] [tabs]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { AuditEvent } from '../src/audit/AuditLog.js';
import { sessionDetail } from '../src/insights/Provenance.js';

const count = Number(process.argv[2] ?? 1000), tabs = Number(process.argv[3] ?? 10);
const events: AuditEvent[] = Array.from({ length: count }, (_, i) => ({
  id: String(i), sequence: i, run: 'test', pageId: 1 + i % tabs, session: 'work',
  timestamp: new Date(Date.UTC(2025, 0, 1) + i * 1000).toISOString(),
  action: i < tabs ? 'tabs.new' : 'click', status: 'success',
  after: { url: 'https://example.test/' + i, title: 'Fixture' }
}));

const read = () => sessionDetail(events, 'n:unknown:work')!;
read();
const times: number[] = [], cpuTimes: number[] = [];
let sha256: string | undefined;
for (let i = 0; i < 9; i++) {
  const cpu = process.cpuUsage(), start = performance.now();
  const result = read();
  times.push(performance.now() - start);
  const { user, system } = process.cpuUsage(cpu);
  cpuTimes.push((user + system) / 1000);
  assert.equal(result.tabs.length, tabs);
  assert.equal(result.timeline.length, count);
  const digest = createHash('sha256').update(JSON.stringify(result)).digest('hex');
  sha256 ??= digest;
  assert.equal(digest, sha256);
}
const median = (samples: number[]) => samples.sort((a, b) => a - b)[4];
console.log(JSON.stringify({ count, tabs, medianMs: median(times), medianCpuMs: median(cpuTimes), peakKiB: process.resourceUsage().maxRSS, sha256 }));
