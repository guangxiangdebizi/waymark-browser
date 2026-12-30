import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { AttemptRow } from '../attempts.js';
import { loadRunConfig } from '../config.js';
import type { FaultPoint } from '../faults.js';
import { ledgerPath, readRows, shardDir } from '../ledger.js';
import { runWorker } from '../session.js';
import { summarizeRun } from '../summarize.js';
import { verifyLedger } from '../verifyLedger.js';
import { engineFaults, engineImages, running, testSites, webarenaPlan } from './ablation_webarena_support.js';

/**
 * Kill/resume with real copies (the fixture's version of this is ablation_faults.test.ts): the session dies without any
 * cleanup while its containers, and at one point its frozen copies and their image, are still there. The next session
 * must find them by the lease ids of the dead session's journal, remove them before anything starts, seal the cell
 * once, and a further session must do nothing.
 */

const repo = join(import.meta.dirname, '../../..');

/** left: containers and lease images a session killed here leaves behind; then what the resume does with the attempt. */
const POINTS: Array<{ point: FaultPoint; left: [containers: number, images: number]; then: 'quarantine' | 'reverify'; official?: boolean }> = [
  { point: 'env.restored', left: [1, 0], then: 'quarantine' },
  { point: 'env.accepted', left: [1, 0], then: 'quarantine' },
  { point: 'env.committed', left: [1, 0], then: 'quarantine' },
  { point: 'env.sealed', left: [2, 1], then: 'quarantine', official: true },
  { point: 'env.released', left: [0, 0], then: 'quarantine' },
  { point: 'attempt.ended', left: [0, 0], then: 'reverify' }
];

test('a session killed with copies running: the next one removes them, seals the cell once, and a third adds nothing', { timeout: 900_000 }, async () => {
  const s = await testSites('faults');
  // The frozen copy is made and refused before the evaluator starts: it exists at env.sealed without a browser.
  engineFaults(s.root, { drift_frozen: true });
  for (const { point, left, then, official } of POINTS) {
    const run = webarenaPlan(join(s.dir, point), ['399'], ['L0'], point), config = s.config({ webarena: { ...(s.config().webarena as object), official: official ? 'recorded' : 'off' } } as never);
    const resume = join(s.dir, `${point}.json`), crash = join(s.dir, `${point}.crash.json`);
    writeFileSync(resume, JSON.stringify(config));
    writeFileSync(crash, JSON.stringify({ ...config, test_hooks: { crash: { point, cell_order: 0, attempt: 1 } } }));
    const child = spawn(process.execPath, ['--import', 'tsx', join(repo, 'benchmarks', 'ablation', 'run.ts'), 'run', '--run', run, '--config', crash], { cwd: repo, windowsHide: true, stdio: 'ignore' });
    assert.notEqual(await new Promise(resolve => child.once('exit', resolve)), 0, `${point}: the run was killed`);
    assert.deepEqual([running(s.root).length, engineImages(s.root).length - 1], left, `${point}: left behind`);

    const first = await runWorker(run, loadRunConfig(resume), { worker: 0, workers: 1 });
    assert.deepEqual([first.quarantined, first.reverified, first.sealed], [then === 'quarantine' ? 1 : 0, then === 'reverify' ? 1 : 0, 1], point);
    assert.deepEqual([running(s.root).length, engineImages(s.root).length], [0, 1], `${point}: everything of both sessions is removed`);
    assert.deepEqual(verifyLedger(run, 'publishable').problems, [], point);
    const summary = summarizeRun(run);
    assert.deepEqual([summary.groups.reduce((n, g) => n + g.sealed, 0), summary.groups.reduce((n, g) => n + g.strict_success, 0)], [1, 1], point);

    const rows = () => readRows<AttemptRow>(ledgerPath(shardDir(run, 0), 'attempts')).rows.length, before = rows();
    const second = await runWorker(run, loadRunConfig(resume), { worker: 0, workers: 1 });
    assert.deepEqual([second.attempts, second.sealed, second.quarantined, second.reverified, rows() - before], [0, 0, 0, 0, 0], `${point}: the third session does nothing`);
  }
});
