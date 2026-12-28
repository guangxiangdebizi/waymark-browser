// Run against built trees, e.g. node --import tsx benchmarks/infra/summary.ts ../base 100
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Instance } from '../concurrency/instance.js';
import { seedLedger } from '../concurrency/ledger.js';

const app = resolve(process.argv[2] ?? '.'), mib = Number(process.argv[3] ?? 100);
assert.ok(Number.isSafeInteger(mib) && mib > 0 && mib <= 1024);
const dir = mkdtempSync(join(tmpdir(), 'wm-summary-'));
let server: Instance | undefined;
try {
  const bytes = await seedLedger(join(dir, 'audit'), join(dir, 'tasks'), mib);
  server = await Instance.start({ app, engine: 'server', dir, headless: true });
  const { main, base } = server;
  // Start with a settled heap. Measure the server alone, excluding fixture creation and the driver.
  await main.send('HeapProfiler.collectGarbage');
  const sample = '({ cpu: process.cpuUsage(), peak: process.resourceUsage().maxRSS, rss: process.memoryUsage.rss() })';
  const before = await main.eval(sample);
  const started = performance.now();
  let firstMs = 0, polls = 0, savedTokens = 0;
  do {
    if (polls) await sleep(50);
    const response = await fetch(base + '/api/summary', { signal: AbortSignal.timeout(60_000) });
    assert.equal(response.status, 200);
    savedTokens = (await response.json()).savedTokens;
    if (!polls++) firstMs = performance.now() - started;
  } while (!savedTokens && performance.now() - started < 60_000);
  const readyMs = performance.now() - started;
  const after = await main.eval(sample);
  assert.ok(savedTokens > 0, 'No savings estimate from seeded ledger');
  const cpuMs = (after.cpu.user + after.cpu.system - before.cpu.user - before.cpu.system) / 1000;
  console.log(JSON.stringify({ bytes, savedTokens, polls, firstMs, readyMs, cpuMs,
    initialRssMiB: before.rss / 2 ** 20, initialPeakMiB: before.peak / 1024, peakMiB: after.peak / 1024 }));
} finally {
  server?.stop();
  if (server && !server.exit) await new Promise(done => server!.child.once('exit', done));
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
