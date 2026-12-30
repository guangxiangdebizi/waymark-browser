import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FixtureAdapter } from '../adapters/fixtureForm.js';
import type { AttemptRow } from '../attempts.js';
import { loadRunConfig } from '../config.js';
import { ledgerPath, readRows, shardDir, ShardLedger } from '../ledger.js';
import { LibraryView } from '../library.js';
import { ProviderMeter, type RequestRow } from '../meter.js';
import { cellsForWorker, loadPlan, writePlan } from '../plan.js';
import { loadPriceTable } from '../prices.js';
import { SimAttemptRunner } from '../runners.js';
import { ShardScheduler } from '../scheduler.js';
import { runWorker } from '../session.js';
import { summarizeRun } from '../summarize.js';
import { VerifierClient } from '../verifier/client.js';
import { verifyLedger } from '../verifyLedger.js';
import { freezeTestRun } from './ablation_support.js';

const repo = join(import.meta.dirname, '../../..');
const pricesPath = join(repo, 'benchmarks', 'ablation', 'prices', 'scripted-test.json');

function setup(name: string, crash?: object) {
  const dir = mkdtempSync(join(tmpdir(), `wm-abl-${name}-`));
  writePlan(join(dir, 'run'), { study: 'resume-test', release: 'fixture-1', benchmark: 'fixture', tasks: [{ id: 'form-onboarding' }, { id: 'contact-edit' }, { id: 'order-lookup' }], arms: ['L0', 'L2'], reps: 1, models: ['scripted'], seed: name });
  const config = { executor: 'sim', adapter: 'fixture', providers: { scripted: { kind: 'scripted' } }, prices: pricesPath };
  writeFileSync(join(dir, 'run.json'), JSON.stringify(config));
  writeFileSync(join(dir, 'crash.json'), JSON.stringify({ ...config, test_hooks: { crash } }));
  return { runDir: join(dir, 'run'), config: join(dir, 'run.json'), crashConfig: join(dir, 'crash.json') };
}

const attempts = (runDir: string) => readRows<AttemptRow>(ledgerPath(shardDir(runDir, 0), 'attempts')).rows;
const requests = (runDir: string) => readRows<RequestRow>(ledgerPath(shardDir(runDir, 0), 'requests')).rows;

test('a forced kill mid-attempt is quarantined on resume; no cell is lost or counted twice; its cost stays on the cell', async () => {
  const { runDir, config, crashConfig } = setup('kill', { point: 'tool.done', cell_order: 2, attempt: 1 });
  const child = spawnSync(process.execPath, ['--import', 'tsx', join(repo, 'benchmarks', 'ablation', 'run.ts'), 'run', '--run', runDir, '--config', crashConfig], { cwd: repo, encoding: 'utf8', timeout: 120_000, windowsHide: true });
  assert.notEqual(child.status, 0, `the run must have been killed: ${child.stdout}${child.stderr}`);
  const { cells } = loadPlan(runDir);
  const killedCell = cells[2].key;
  const before = attempts(runDir);
  assert.deepEqual(before.filter(r => r.type === 'cell_sealed').map(r => (r as { cell: string }).cell), [cells[0].key, cells[1].key]);
  const orphan = before.find(r => r.type === 'attempt_started' && r.cell === killedCell)!;
  assert.ok(!before.some(r => r.type === 'attempt_ended' && r.attempt_id === (orphan as { attempt_id: string }).attempt_id));
  const orphanRequests = requests(runDir).filter(r => r.attempt_id === (orphan as { attempt_id: string }).attempt_id);
  assert.equal(orphanRequests.filter(r => r.phase === 'sent').length, 2, 'the killed attempt had already paid for two requests');

  const report = await runWorker(runDir, loadRunConfig(config), { worker: 0, workers: 1 });
  assert.deepEqual([report.quarantined, report.sealed, report.skipped], [1, 4, 2]);
  const after = attempts(runDir);
  const sealedRows = after.filter((r): r is Extract<AttemptRow, { type: 'cell_sealed' }> => r.type === 'cell_sealed');
  assert.equal(sealedRows.length, cells.length);
  assert.equal(new Set(sealedRows.map(r => r.cell)).size, cells.length, 'every cell sealed exactly once');
  const quarantine = after.find(r => r.type === 'attempt_quarantined') as Extract<AttemptRow, { type: 'attempt_quarantined' }>;
  assert.deepEqual([quarantine.attempt_id, quarantine.cell, quarantine.counted_as], [(orphan as { attempt_id: string }).attempt_id, killedCell, 'failure']);
  const killedSeal = sealedRows.find(r => r.cell === killedCell)!;
  assert.notEqual(killedSeal.attempt_id, quarantine.attempt_id, 'a fresh attempt decided the cell');
  assert.equal(killedSeal.attempts, 2);

  const summary = summarizeRun(runDir);
  const allRequests = requests(runDir);
  const totalNano = allRequests.reduce((sum, r) => sum + (r.phase === 'completed' && r.cost_nano ? BigInt(r.cost_nano) : 0n), 0n);
  const summed = summary.groups.reduce((sum, g) => sum + BigInt((g.cost.known_by_currency.XTS ?? '0.000000000').replace('.', '')), 0n);
  assert.equal(summed, totalNano, 'every priced request is in the totals, the killed attempt included');
  assert.equal(summary.groups.reduce((n, g) => n + g.requests, 0), allRequests.filter(r => r.phase === 'sent').length);
  assert.equal(summary.groups.reduce((n, g) => n + g.strict_success, 0), cells.length);
  assert.deepEqual([summary.gate.formal, summary.gate.reasons], [true, []], 'the killed attempt\'s requests were completed and priced: the run is publishable');
  assert.equal(summary.groups.reduce((n, g) => n + g.sealed, 0), cells.length);
  assert.equal(summary.groups.reduce((n, g) => n + g.attempts.quarantined, 0), 1);
  assert.ok(summary.labels.some(l => l.startsWith('SYNTHETIC USAGE')) && summary.labels.some(l => l.startsWith('SELF-TEST EXECUTOR')));
  // The command line says the same, with priced requests in the run (it used to stop on their integers).
  const said = spawnSync(process.execPath, ['--import', 'tsx', join(repo, 'benchmarks', 'ablation', 'run.ts'), 'verify-ledger', '--run', runDir, '--publishable'], { cwd: repo, encoding: 'utf8', timeout: 120_000, windowsHide: true });
  assert.equal(said.status, 0, said.stderr);
  assert.deepEqual([JSON.parse(said.stdout).ok, JSON.parse(said.stdout).problems], [true, []]);
  const ledgerReport = verifyLedger(runDir);
  assert.deepEqual(ledgerReport.problems, []);
  assert.equal(ledgerReport.counts.plan.sealed, cells.length);

  const again = await runWorker(runDir, loadRunConfig(config), { worker: 0, workers: 1 });
  assert.deepEqual([again.attempts, again.sealed, again.skipped], [0, 0, cells.length], 'a sealed cell is never claimed again');
});

test('an attempt that ended but was never judged is verified on resume, not run again', async () => {
  const { runDir } = setup('unjudged');
  const { cells } = loadPlan(runDir);
  const runId = freezeTestRun(runDir, 1).run_id;
  const dir = shardDir(runDir, 0);
  const adapter = new FixtureAdapter({ journalPath: join(dir, 'env', 'journal.jsonl'), recordDir: join(dir, 'env') });
  await adapter.start();
  try {
    const deps = (ledger: ShardLedger) => ({ meter: new ProviderMeter(ledger, loadPriceTable(pricesPath)), ledger, library: new LibraryView(), providerFor: () => { throw new Error('unused'); }, agent: { limits: { maxTurns: 1, maxToolCalls: 1, maxMicroActions: 1, timeBudgetMs: 1000 }, retry: { maxRetries: 0, backoffMs: [0] }, sampling: {} } });
    const first = new ShardLedger(dir);
    const brokenVerifier = { version: 'x', verify: async () => { throw new Error('verifier killed'); } } as unknown as VerifierClient;
    await assert.rejects(new ShardScheduler(first, new SimAttemptRunner(deps(first)), brokenVerifier, adapter, { worker: 0, sessionId: 's1', epoch: 1, runId, timeBudgetMs: 1000, maxAttemptsPerCell: 3 }).run(cellsForWorker(cells, 1, 0)), /verifier killed/);
    first.close();
    assert.equal(attempts(runDir).filter(r => r.type === 'attempt_ended').length, 1);
    const second = new ShardLedger(dir);
    const verifier = await VerifierClient.start(dir);
    try {
      const report = await new ShardScheduler(second, new SimAttemptRunner(deps(second)), verifier, adapter, { worker: 0, sessionId: 's2', epoch: 1, runId, timeBudgetMs: 1000, maxAttemptsPerCell: 3 }).run(cellsForWorker(cells, 1, 0).slice(0, 1));
      assert.deepEqual([report.reverified, report.attempts, report.sealed], [1, 0, 1]);
    } finally { await verifier.close(); second.close(); }
  } finally { await adapter.stop(); }
});
