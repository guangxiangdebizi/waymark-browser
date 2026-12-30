import assert from 'node:assert/strict';
import { appendFileSync, cpSync, existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ARMS } from '../arms.js';
import type { AttemptRow } from '../attempts.js';
import { loadRunConfig } from '../config.js';
import { ledgerPath, readRows, shardDir } from '../ledger.js';
import { readSnapshot } from '../dataset.js';
import { checkCapture, libraryFromRun, type CaptureFile } from '../libraryFreeze.js';
import { parseCellKey, writePlan } from '../plan.js';
import { runWorker } from '../session.js';
import { summarizeRun } from '../summarize.js';
import { verifyLedger, verifySnapshot } from '../verifyLedger.js';

const repo = join(import.meta.dirname, '../../..');
const prices = join(repo, 'benchmarks', 'ablation', 'prices', 'scripted-test.json');
const TASKS = [{ id: 'form-onboarding' }, { id: 'contact-edit' }, { id: 'order-lookup' }];

test('scripted provider, real browser: all nine arms complete the fixture tasks and are judged by the same verifier', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-abl-e2e-arms-'));
  // 1. Capture the replay library from verified L2 attempts, then freeze it before the main run.
  writePlan(join(dir, 'capture'), { study: 'e2e', release: 'fixture-1', benchmark: 'fixture', tasks: TASKS, arms: ['L2'], reps: 1, models: ['scripted'], seed: 'capture' });
  writeFileSync(join(dir, 'capture.json'), JSON.stringify({ executor: 'browser', adapter: 'fixture', providers: { scripted: { kind: 'scripted' } }, prices, capture: true }));
  const captured = await runWorker(join(dir, 'capture'), loadRunConfig(join(dir, 'capture.json')), { worker: 0, workers: 1 });
  assert.equal(captured.sealed, 3);
  // Review r6 §1: the library is frozen through the gate that re-verifies the source run and every capture.
  const { library, checks } = libraryFromRun(join(dir, 'capture'), join(dir, 'library.json'));
  assert.deepEqual(checks.map(c => c.reason), [null, null, null]);
  assert.equal(library.file.entries.length, 3);
  assert.ok(library.file.entries.every(e => e.sources.length === 1 && e.sources[0].source_root && e.sources[0].index_sha256 && e.validity === 'connectivity-only'));
  const ds = verifySnapshot(readSnapshot(join(dir, 'capture')), 'publishable');
  const capture = readdirSync(join(dir, 'capture', 'captures')).flatMap(file => readRows<CaptureFile>(join(dir, 'capture', 'captures', file)).rows)[0];
  assert.equal(checkCapture(ds, capture), null);
  assert.match(String(checkCapture(ds, { ...capture, actions: [...capture.actions, capture.actions[0]] })), /not the calls in the ledger/);
  assert.match(String(checkCapture(ds, { ...capture, index_sha256: '0'.repeat(64) })), /another attempt record/);
  assert.match(String(checkCapture(ds, { ...capture, verdict_id: 'v-unknown' })), /not in the verified dataset/);
  // A source run that no longer verifies as publishable freezes nothing.
  cpSync(join(dir, 'capture'), join(dir, 'capture-bad'), { recursive: true });
  const actions = ledgerPath(shardDir(join(dir, 'capture-bad'), 0), 'actions');
  appendFileSync(actions, JSON.stringify({ type: 'call', action_id: 'forged', attempt_id: capture.attempt_id, cell: capture.cell }) + '\n');
  assert.throws(() => libraryFromRun(join(dir, 'capture-bad'), join(dir, 'library-bad.json')), /does not verify as publishable/);
  assert.equal(existsSync(join(dir, 'library-bad.json')), false);

  // 2. The main run: every arm, every task, one rep.
  writePlan(join(dir, 'run'), { study: 'e2e', release: 'fixture-1', benchmark: 'fixture', tasks: TASKS, arms: ARMS.map(arm => arm.id), reps: 1, models: ['scripted'], seed: 'e2e-arms' });
  writeFileSync(join(dir, 'run.json'), JSON.stringify({ executor: 'browser', adapter: 'fixture', providers: { scripted: { kind: 'scripted' } }, prices, library: library.path }));
  const report = await runWorker(join(dir, 'run'), loadRunConfig(join(dir, 'run.json')), { worker: 0, workers: 1 });
  assert.deepEqual([report.sealed, report.attempts, report.quarantined], [27, 27, 0]);
  const sealed = readRows<AttemptRow>(ledgerPath(shardDir(join(dir, 'run'), 0), 'attempts')).rows.filter(r => r.type === 'cell_sealed');
  assert.deepEqual(sealed.filter(r => !(r as { success: boolean }).success).map(r => (r as { cell: string }).cell), [], 'every cell verified as a success');

  const ledger = verifyLedger(join(dir, 'run'));
  assert.deepEqual(ledger.problems, []);
  const summary = summarizeRun(join(dir, 'run'));
  const byArm = new Map(summary.groups.map(g => [g.arm, g]));
  for (const arm of ARMS) {
    const g = byArm.get(arm.id)!;
    assert.deepEqual([g.sealed, g.strict_success, g.business_success, g.verifiable, g.conflicts], [3, 3, 3, 3, 0], arm.id);
    assert.equal(g.micro_actions, 10, `${arm.id}: the same work (10 browser actions) in every arm`);
    assert.deepEqual([g.coverage.usage_received, g.coverage.usage_valid, g.coverage.events_priced, g.coverage.events_allocated, g.cost.gaps], [g.requests, g.requests, g.coverage.events, g.coverage.events, 0], `${arm.id}: every request has usage, every billing event a price and a cell`);
    if (arm.replay) assert.deepEqual([g.unit_cost.strict, /never shown to transfer/.test(g.unit_cost.withheld ?? '')], [{}, true], 'scripts of the very tasks they are run on give no formal figure (issue #147)');
    else assert.match(g.unit_cost.strict.XTS, /^\d+\.\d{9}$/, `${arm.id}: a formal unit cost`);
    if (arm.observation === 'full-ax') assert.ok(g.reachability.observations > 0 && g.reachability.not_comparable === 0, 'R saw every ref L0 could act on');
    assert.equal(g.dom.frames_uncovered, 0);
    assert.equal(g.dom.attributes_ref, 0, `${arm.id}: neither snapshots nor direct targets write into the page (runtime #103)`);
  }
  // The same work, step by step: per task, every arm dispatched the same sequence of atomic actions (review r5 §7).
  const attempts = readRows<{ type: string; attempt_id: string; cell: string }>(ledgerPath(shardDir(join(dir, 'run'), 0), 'attempts')).rows.filter(r => r.type === 'attempt_started');
  const cellOf = new Map(attempts.map(a => [a.attempt_id, parseCellKey(a.cell)]));
  const kinds = new Map<string, string[]>();
  for (const row of readRows<{ type: string; phase: string; attempt_id: string; kind: string }>(ledgerPath(shardDir(join(dir, 'run'), 0), 'actions')).rows) {
    if (row.type !== 'atomic' || row.phase !== 'dispatch') continue;
    const c = cellOf.get(row.attempt_id)!, key = `${c.task_id}|${c.arm}`;
    kinds.set(key, [...(kinds.get(key) ?? []), row.kind]);
  }
  for (const task of TASKS) {
    const sequences = new Set(ARMS.map(arm => (kinds.get(`${task.id}|${arm.id}`) ?? []).join(',')));
    assert.equal(sequences.size, 1, `${task.id}: arms dispatched different actions: ${[...sequences].join(' / ')}`);
  }
  assert.equal(byArm.get('L2')!.tool_calls < byArm.get('D')!.tool_calls, true, 'a batch is one tool call for several actions');
  for (const arm of ARMS) assert.equal(byArm.get(arm.id)!.refused_calls, 0, `${arm.id}: no refused calls on the correct path`);
  assert.ok(summary.labels.some(l => l.startsWith('SYNTHETIC USAGE')));
  assert.ok(summary.labels.some(l => l.startsWith('L3 CONNECTIVITY ONLY')));
  assert.deepEqual([summary.gate.formal, summary.gate.reasons], [true, []]);
  const manifest = readRows<Record<string, any>>(join(shardDir(join(dir, 'run'), 0), 'manifests.jsonl')).rows[0];
  assert.equal(manifest.library.sha256, library.sha256);
  assert.match(String(manifest.engine.version), /\/\d+\./, 'the browser product and version are recorded');
  assert.equal(Object.keys(manifest.arms).length, 9);
  assert.equal(new Set(Object.values(manifest.arms).map((a: any) => a.prompt_sha256)).size, 1);
});
