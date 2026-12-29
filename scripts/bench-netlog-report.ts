// Run each workload in a fresh process with node --import tsx scripts/bench-netlog-report.ts visits|bodies.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { siteReport } from '../src/audit/netlog/analyze.js';
import type { NetRow } from '../src/audit/netlog/rows.js';

const scenario = process.argv[2];
if (scenario !== 'visits' && scenario !== 'bodies') throw new Error('Choose visits or bodies');
const root = mkdtempSync(join(tmpdir(), 'waymark-report-'));
try {
  const visits = scenario === 'visits' ? 400 : 1, requests = scenario === 'visits' ? 10_000 : 2048;
  const rows: NetRow[] = [];
  for (let i = 0; i < visits; i++) {
    rows.push({ k: 'v', profile: 'anon', id: String(i), at: i, url: 'https://site.test/', device: { userAgent: 'Test Browser', generation: i % 32 } });
  }
  const size = 32 * 1024, packed = gzipSync(JSON.stringify({ text: 'a '.repeat(size / 2 - 6) }).padEnd(size));
  if (scenario === 'bodies') {
    mkdirSync(join(root, '20260101'));
    writeFileSync(join(root, '20260101', '000000-1-1.pack'), Buffer.concat(Array(requests).fill(packed)));
  }
  for (let i = 0; i < requests; i++) {
    const body = scenario === 'visits' ? undefined : { seg: '20260101/000000-1-1', at: i * packed.length, len: packed.length, size, text: true };
    rows.push({ k: 'x', profile: 'anon', id: 'x' + i, visit: String(i % visits), at: visits + i,
      url: 'https://site.test/items/' + i, type: 'Fetch', method: 'POST', from: 'page', sent: { 'X-App': 'Test Browser' }, body });
  }

  const cpu = process.cpuUsage(), start = performance.now();
  const report = await siteReport(root, 'site.test', rows);
  const elapsedMs = Math.round(performance.now() - start), peakKiB = process.resourceUsage().maxRSS;
  const { user, system } = process.cpuUsage(cpu), cpuMs = Math.round((user + system) / 1000);
  assert.equal(report.receivers[0].times, requests);
  assert.equal(report.shown.reduce((sum, item) => sum + item.times, 0), requests);
  if (scenario === 'bodies') assert.deepEqual(report.receivers[0].fields, ['text']);
  const sha256 = createHash('sha256').update(JSON.stringify(report)).digest('hex');
  console.log(JSON.stringify({ scenario, visits, requests, elapsedMs, cpuMs, peakKiB, sha256 }));
} finally {
  rmSync(root, { recursive: true, force: true });
}
