// node --expose-gc --import tsx scripts/bench-snapshot-storage.ts
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AuditLog } from '../src/audit/AuditLog.js';

const directory = mkdtempSync(resolve('.snapshot-bench-'));
const audit = new AuditLog(directory);
const count = 64, controls = 1000;
function save(id: string) {
  const items = Array.from({ length: controls }, (_, i) => {
    const ref = 'e' + i, name = 'Item ' + i;
    return { ref, name, role: 'button', line: '[ref=' + ref + '] button "' + name + '"', snapshotId: id };
  });
  return audit.saveSnapshot({
    id, pageId: 1, url: 'https://example.test/', title: 'Fixture',
    text: items.map(r => r.line).join('\n'), refs: Object.fromEntries(items.map(r => [r.ref, r]))
  });
}

try {
  const expected = JSON.stringify(save('warmup'));
  await audit.flush();
  global.gc?.();
  const before = process.memoryUsage().heapUsed, cpu = process.cpuUsage(), start = performance.now();
  for (let i = 0; i < count; i++) save('snapshot-' + i);
  const enqueueMs = performance.now() - start;
  await audit.flush();
  const flushMs = performance.now() - start, { user, system } = process.cpuUsage(cpu);
  const peakKiB = process.resourceUsage().maxRSS, heapDelta = process.memoryUsage().heapUsed - before;
  let bytes = 0;
  for (let i = 0; i < count; i++) {
    const raw = readFileSync(join(directory, 'snapshots', 'snapshot-' + i + '.json'));
    bytes += raw.length;
    assert.equal(JSON.stringify(JSON.parse(raw.toString())), expected.replaceAll('warmup', 'snapshot-' + i));
  }
  console.log(JSON.stringify({ count, controls, bytes, enqueueMs, flushMs, cpuMs: (user + system) / 1000, peakKiB, heapDelta }));
} finally { await audit.flush(); rmSync(directory, { recursive: true, force: true }); }
