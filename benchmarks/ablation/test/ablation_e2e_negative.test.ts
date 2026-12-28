import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadRunConfig } from '../config.js';
import { ledgerPath, readRows, shardDir } from '../ledger.js';
import { parseCellKey, writePlan } from '../plan.js';
import { runWorker } from '../session.js';
import { summarizeRun } from '../summarize.js';
import type { VerdictRow } from '../types.js';
import { verifyLedger } from '../verifyLedger.js';

const repo = join(import.meta.dirname, '../../..');
const SCENARIOS = ['approved-unchecked', 'double-submit', 'wrong-record', 'duplicate-final', 'stream-cut'] as const;
/** Which task each scenario breaks (stream-cut breaks all). */
const BREAKS: Record<string, string[]> = { 'approved-unchecked': ['form-onboarding'], 'double-submit': ['form-onboarding'], 'wrong-record': ['contact-edit'], 'duplicate-final': ['contact-edit'], 'stream-cut': ['form-onboarding', 'contact-edit', 'order-lookup'] };

test('real browser: the negative cases are judged failures by end state, in a ref arm and in a batch arm', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-abl-e2e-neg-'));
  const models = ['scripted', ...SCENARIOS.map(s => `scripted:${s}`)];
  writePlan(join(dir, 'run'), { study: 'e2e-neg', release: 'fixture-1', benchmark: 'fixture', tasks: [{ id: 'form-onboarding' }, { id: 'contact-edit' }, { id: 'order-lookup' }], arms: ['L0', 'L2'], reps: 1, models, seed: 'neg' });
  writeFileSync(join(dir, 'run.json'), JSON.stringify({
    executor: 'browser', adapter: 'fixture', prices: join(repo, 'benchmarks', 'ablation', 'prices', 'scripted-test.json'), retry: { maxRetries: 2, backoffMs: [10] },
    providers: Object.fromEntries(models.map(model => [model, { kind: 'scripted', ...(model === 'scripted' ? {} : { scenario: model.split(':')[1] }) }]))
  }));
  const report = await runWorker(join(dir, 'run'), loadRunConfig(join(dir, 'run.json')), { worker: 0, workers: 1 });
  assert.equal(report.sealed, 36);
  const verdicts = readRows<VerdictRow>(ledgerPath(shardDir(join(dir, 'run'), 0), 'verdicts')).rows;
  assert.equal(verdicts.length, 36);
  for (const verdict of verdicts) {
    const cell = parseCellKey(verdict.cell);
    const scenario = cell.model.split(':')[1];
    const broken = Boolean(scenario && BREAKS[scenario].includes(cell.task_id));
    assert.equal(verdict.success, !broken, `${cell.model} ${cell.arm} ${cell.task_id}: ${verdict.reason}`);
    assert.equal(verdict.verifiable, true);
  }
  const reasons = (model: string, task: string) => verdicts.filter(v => parseCellKey(v.cell).model === model && parseCellKey(v.cell).task_id === task).map(v => v.reason).join(' | ');
  assert.match(reasons('scripted:approved-unchecked', 'form-onboarding'), /field\.confirm/);
  assert.match(reasons('scripted:double-submit', 'form-onboarding'), /submission\.exactly_once/);
  assert.match(reasons('scripted:wrong-record', 'contact-edit'), /target\.only_allowed_change.*others\.unchanged/);
  assert.match(reasons('scripted:duplicate-final', 'contact-edit'), /write\.exactly_once/);
  assert.match(reasons('scripted:stream-cut', 'order-lookup'), /answer\.match/);
  // Decision 4: a cut run never completes the protocol; its business outcome is whatever the end state shows. The L2
  // form attempt submitted everything in its first batch before the cut: business success, protocol failure, conflict.
  for (const v of verdicts.filter(v => parseCellKey(v.cell).model === 'scripted:stream-cut')) {
    const c = parseCellKey(v.cell);
    assert.equal(v.protocol, 'not_completed', `${c.arm} ${c.task_id}`);
    if (c.task_id === 'order-lookup') assert.equal(v.business, 'failure', 'no final answer');
    if (c.task_id === 'form-onboarding' && c.arm === 'L2') assert.deepEqual([v.business, v.success, Boolean(v.conflict)], ['success', false, true]);
  }

  const summary = summarizeRun(join(dir, 'run'));
  for (const g of summary.groups.filter(g => g.model === 'scripted:stream-cut')) {
    assert.equal(g.strict_success, 0);
    assert.ok((g.cost.states.usage_missing ?? 0) >= 3, 'cut replies are requests without usage, and they are counted');
    assert.ok(g.coverage.usage_received < g.requests);
    assert.match(g.unit_cost.withheld ?? '', /diagnostic/, 'requests without a known cost: no unit cost anywhere in the run');
    assert.ok(Object.keys(g.cost.known_by_currency).length > 0, 'the known subtotal is still reported');
  }
  assert.equal(summary.gate.formal, false);
  assert.match(summary.gate.reasons.join(), /without a known cost \(usage_missing\)/);
  assert.deepEqual(verifyLedger(join(dir, 'run'), 'publishable').problems, []);
});
