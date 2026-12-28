import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadRunConfig } from '../config.js';
import { writePlan } from '../plan.js';
import { ESTIMATE_KEY } from '../present.js';
import { runWorker } from '../session.js';
import { summarizeRun, summaryMarkdown, wilson } from '../summarize.js';

const root = join(import.meta.dirname, '..');

test('the summary code path has no chars/4 and no estimate fields', () => {
  for (const file of ['summarize.ts', 'prices.ts', 'verifyLedger.ts', 'meter.ts', 'costs.ts']) {
    const text = readFileSync(join(root, file), 'utf8');
    assert.ok(!/\/\s*4\b/.test(text), `${file}: division by 4`);
    assert.ok(!/chars?\s*\/|CHARS_PER_TOKEN|charsPerToken|tokensSaved|estTok/i.test(text), `${file}: character-based token figures`);
    assert.ok(!/[Ee]stimat/.test(text), `${file}: mentions estimates`);
  }
});

test('Wilson 95% intervals', () => {
  const close = (a: number, b: number) => Math.abs(a - b) < 1e-4;
  const half = wilson(5, 10)!;
  assert.ok(close(half.wilson95[0], 0.2366) && close(half.wilson95[1], 0.7634), JSON.stringify(half));
  const none = wilson(0, 10)!;
  assert.ok(close(none.wilson95[0], 0) && close(none.wilson95[1], 0.2775), JSON.stringify(none));
  assert.equal(wilson(0, 0), null);
});

test('summary from a self-test run: counts trace to rows, no estimate keys', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-abl-summary-'));
  writePlan(join(dir, 'run'), { study: 's', release: 'fixture-1', benchmark: 'fixture', tasks: [{ id: 'order-lookup' }], arms: ['L0'], reps: 2, models: ['scripted'], seed: 'sum' });
  writeFileSync(join(dir, 'run.json'), JSON.stringify({ executor: 'sim', adapter: 'fixture', providers: { scripted: { kind: 'scripted' } }, prices: join(root, 'prices', 'scripted-test.json') }));
  await runWorker(join(dir, 'run'), loadRunConfig(join(dir, 'run.json')), { worker: 0, workers: 1 });
  const summary = summarizeRun(join(dir, 'run'));
  const [g] = summary.groups;
  assert.deepEqual([g.planned, g.started, g.sealed, g.verifiable, g.strict_success, g.requests, g.turns, g.coverage.usage_received], [2, 2, 2, 2, 2, 4, 4, 4]);
  assert.equal(g.tool_calls, 2, 'the order lookup writes nothing; the self-test executor records its done call (one per attempt)');
  assert.match(g.unit_cost.strict.XTS, /^\d+\.\d{9}$/);
  assert.equal(summary.gate.formal, true);
  const keys: string[] = [];
  JSON.stringify(summary, (key, value) => { keys.push(key); return value; });
  assert.deepEqual(keys.filter(key => ESTIMATE_KEY.test(key)), []);
  assert.match(summaryMarkdown(summary), /\| scripted \| L0 \| 2 \| 2 \| 2 \| 0 \| 0 \| 2 \| 2 \| 2 \| 0 \|/);
});
