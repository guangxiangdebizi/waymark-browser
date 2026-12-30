import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AttemptRow } from '../attempts.js';
import { loadRunConfig } from '../config.js';
import { FAULT_POINTS, type FaultPoint } from '../faults.js';
import { ledgerPath, readRows, shardDir } from '../ledger.js';
import { loadPlan, writePlan } from '../plan.js';
import { runWorker } from '../session.js';
import { summarizeRun } from '../summarize.js';
import { verifyLedger } from '../verifyLedger.js';

/**
 * Review r5 §9.1 item 3: inject a fault at every crash point (the process kills itself without cleanup), resume twice,
 * and require: every plan cell sealed exactly once, the ledger publishable, the killed attempt handled by the rule for
 * that point (quarantined, re-judged or just sealed), costs of every row in the totals, and a second resume that adds no
 * request, attempt, verdict, seal or success. The self-test executor writes the fixture through its HTTP API, so every
 * point (including the atomic action and the committed business write) is reached.
 */

const repo = join(import.meta.dirname, '../../..');
const prices = join(repo, 'benchmarks', 'ablation', 'prices', 'scripted-test.json');

/** What a crash at this point leaves for the resume to do with the killed attempt. */
const EXPECTED: Record<FaultPoint, 'quarantine' | 'reverify' | 'seal' | 'nothing'> = {
  'attempt.started': 'quarantine', 'env.restored': 'quarantine', 'request.sent': 'quarantine', 'request.completed': 'quarantine', 'atomic.dispatched': 'quarantine', 'tool.done': 'quarantine',
  'env.accepted': 'quarantine', 'env.committed': 'quarantine', 'env.sealed': 'quarantine', 'env.released': 'quarantine', 'evidence.written': 'quarantine',
  'attempt.ended': 'reverify', 'index.committed': 'reverify', 'verdict.written': 'seal', 'cell.sealed': 'nothing'
};

function rowCounts(runDir: string) {
  const dir = shardDir(runDir, 0);
  const attempts = readRows<AttemptRow>(ledgerPath(dir, 'attempts')).rows;
  return {
    requests: readRows(ledgerPath(dir, 'requests')).rows.length, actions: readRows(ledgerPath(dir, 'actions')).rows.length, verdicts: readRows(ledgerPath(dir, 'verdicts')).rows.length,
    started: attempts.filter(r => r.type === 'attempt_started').length, sealed: attempts.filter(r => r.type === 'cell_sealed').length, evidence: readdirSync(join(dir, 'evidence')).length
  };
}

function killedRun(point: FaultPoint) {
  const dir = mkdtempSync(join(tmpdir(), `wm-abl-fault-${point.replace('.', '-')}-`)), runDir = join(dir, 'run');
  writePlan(runDir, { study: 'faults', release: 'fixture-1', benchmark: 'fixture', tasks: [{ id: 'form-onboarding' }, { id: 'contact-edit' }], arms: ['L0'], reps: 1, models: ['scripted'], seed: `fault-${point}` });
  const target = loadPlan(runDir).cells.find(cell => cell.coords.task_id === 'form-onboarding')!;
  const config = { executor: 'sim', adapter: 'fixture', providers: { scripted: { kind: 'scripted' } }, prices };
  writeFileSync(join(dir, 'run.json'), JSON.stringify(config));
  writeFileSync(join(dir, 'crash.json'), JSON.stringify({ ...config, test_hooks: { crash: { point, cell_order: target.order, attempt: 1 } } }));
  const child = spawn(process.execPath, ['--import', 'tsx', join(repo, 'benchmarks', 'ablation', 'run.ts'), 'run', '--run', runDir, '--config', join(dir, 'crash.json')], { cwd: repo, windowsHide: true, stdio: 'ignore' });
  const exited = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)));
  return { point, runDir, config: join(dir, 'run.json'), target: target.key, exited };
}

test('every crash point: resume seals each cell once with its costs; a second resume adds nothing', { timeout: 600_000 }, async () => {
  const runs = FAULT_POINTS.map(killedRun);
  for (const run of runs) {
    const code = await run.exited;
    assert.notEqual(code, 0, `${run.point}: the run was not killed`);
    const before = readRows<AttemptRow>(ledgerPath(shardDir(run.runDir, 0), 'attempts')).rows;
    assert.ok(before.some(r => r.type === 'attempt_started' && r.cell === run.target), `${run.point}: the target attempt started`);

    const first = await runWorker(run.runDir, loadRunConfig(run.config), { worker: 0, workers: 1 });
    const expected = EXPECTED[run.point];
    assert.equal(first.quarantined, expected === 'quarantine' ? 1 : 0, `${run.point}: quarantined`);
    assert.equal(first.reverified, expected === 'reverify' ? 1 : 0, `${run.point}: re-judged`);
    const ledger = verifyLedger(run.runDir, 'publishable');
    assert.deepEqual(ledger.problems, [], `${run.point}: publishable after one resume`);
    const summary = summarizeRun(run.runDir);
    const sealed = summary.groups.reduce((n, g) => n + g.sealed, 0), strict = summary.groups.reduce((n, g) => n + g.strict_success, 0);
    assert.deepEqual([sealed, strict], [2, 2], `${run.point}: both cells sealed once, both strict successes`);
    if (run.point === 'request.sent') {
      assert.equal(summary.gate.formal, false, 'a request sent without a completed row has an unknown cost: no unit cost');
      assert.match(summary.gate.reasons.join(), /unknown/);
    } else assert.deepEqual([summary.gate.formal, summary.gate.reasons], [true, []], `${run.point}: formal`);
    const counts = rowCounts(run.runDir);

    const second = await runWorker(run.runDir, loadRunConfig(run.config), { worker: 0, workers: 1 });
    assert.deepEqual([second.attempts, second.sealed, second.quarantined, second.reverified], [0, 0, 0, 0], `${run.point}: the second resume does nothing`);
    assert.deepEqual(rowCounts(run.runDir), counts, `${run.point}: no new request, action, verdict, attempt, seal or evidence`);
    const again = summarizeRun(run.runDir);
    assert.deepEqual(again.groups.map(g => [g.strict_success, g.requests, g.cost.known_by_currency]), summary.groups.map(g => [g.strict_success, g.requests, g.cost.known_by_currency]), `${run.point}: same successes and costs`);
  }
});
