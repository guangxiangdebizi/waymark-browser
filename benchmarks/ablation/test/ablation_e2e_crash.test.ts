import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AttemptRow } from '../attempts.js';
import { loadRunConfig } from '../config.js';
import { ledgerPath, readRows, shardDir } from '../ledger.js';
import type { RequestRow } from '../meter.js';
import { loadPlan, writePlan } from '../plan.js';
import { runWorker } from '../session.js';
import { summarizeRun } from '../summarize.js';
import { verifyLedger } from '../verifyLedger.js';

const repo = join(import.meta.dirname, '../../..');

test('real browser: the run process is killed mid-attempt after it submitted; resume quarantines, re-runs from a reset and counts the cell once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-abl-e2e-crash-'));
  const runDir = join(dir, 'run');
  writePlan(runDir, { study: 'e2e-crash', release: 'fixture-1', benchmark: 'fixture', tasks: [{ id: 'form-onboarding' }, { id: 'contact-edit' }], arms: ['L2'], reps: 1, models: ['scripted'], seed: 'crash' });
  const config = { executor: 'browser', adapter: 'fixture', providers: { scripted: { kind: 'scripted' } }, prices: join(repo, 'benchmarks', 'ablation', 'prices', 'scripted-test.json') };
  const { cells } = loadPlan(runDir);
  const formCell = cells.find(cell => cell.coords.task_id === 'form-onboarding')!;
  // The L2 form attempt submits in its first tool call (one batch); the kill comes right after it.
  writeFileSync(join(dir, 'crash.json'), JSON.stringify({ ...config, test_hooks: { crash: { point: 'tool.done', cell_order: formCell.order, attempt: 1 } } }));
  writeFileSync(join(dir, 'run.json'), JSON.stringify(config));
  const child = spawnSync(process.execPath, ['--import', 'tsx', join(repo, 'benchmarks', 'ablation', 'run.ts'), 'run', '--run', runDir, '--config', join(dir, 'crash.json')], { cwd: repo, encoding: 'utf8', timeout: 300_000, windowsHide: true });
  assert.notEqual(child.status, 0, `killed: ${child.stdout}${child.stderr}`);
  const before = readRows<AttemptRow>(ledgerPath(shardDir(runDir, 0), 'attempts')).rows;
  const killed = before.find((r): r is Extract<AttemptRow, { type: 'attempt_started' }> => r.type === 'attempt_started' && r.cell === formCell.key)!;
  assert.ok(!before.some(r => r.type === 'attempt_ended' && r.attempt_id === killed.attempt_id));
  assert.ok(readRows<{ attempt_id: string; tool: string }>(ledgerPath(shardDir(runDir, 0), 'actions')).rows.some(r => r.attempt_id === killed.attempt_id && r.tool === 'batch'), 'the killed attempt had sent its batch');
  // Review r5 §7: an action row does not prove the server committed; the environment's own receipt journal does.
  const receipts = () => readRows<{ type: string; attempt_id: string; status: string; path: string }>(join(shardDir(runDir, 0), 'env', 'journal.jsonl')).rows.filter(r => r.type === 'receipt');
  assert.deepEqual(receipts().filter(r => r.attempt_id === killed.attempt_id).map(r => [r.status, r.path]), [['committed', '/api/onboarding']], 'the server committed the killed attempt\'s submission');

  const report = await runWorker(runDir, loadRunConfig(join(dir, 'run.json')), { worker: 0, workers: 1 });
  assert.equal(report.quarantined, 1);
  const after = readRows<AttemptRow>(ledgerPath(shardDir(runDir, 0), 'attempts')).rows;
  const seals = after.filter((r): r is Extract<AttemptRow, { type: 'cell_sealed' }> => r.type === 'cell_sealed');
  assert.equal(seals.length, cells.length);
  assert.equal(new Set(seals.map(s => s.cell)).size, cells.length);
  const formSeal = seals.find(s => s.cell === formCell.key)!;
  assert.deepEqual([formSeal.success, formSeal.attempts], [true, 2], 'the fresh attempt started from a reset store: exactly one submission');
  assert.notEqual(formSeal.attempt_id, killed.attempt_id);
  assert.deepEqual(receipts().filter(r => r.attempt_id === formSeal.attempt_id).map(r => r.status), ['committed'], 'the fresh attempt wrote once, into a reset store');
  const summary = summarizeRun(runDir);
  const requests = readRows<RequestRow>(ledgerPath(shardDir(runDir, 0), 'requests')).rows;
  assert.equal(summary.groups[0].requests, requests.filter(r => r.phase === 'sent').length, 'the killed attempt\'s requests are counted');
  assert.ok(requests.some(r => r.attempt_id === killed.attempt_id));
  assert.deepEqual([summary.groups[0].sealed, summary.groups[0].strict_success, summary.groups[0].attempts.quarantined], [cells.length, cells.length, 1]);
  assert.deepEqual(verifyLedger(runDir, 'publishable').problems, []);
});
