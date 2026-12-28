import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { RunConfig } from '../config.js';
import { ledgerPath, readRows, shardDir } from '../ledger.js';
import { writePlan } from '../plan.js';
import { runWorker } from '../session.js';
import { summarizeRun } from '../summarize.js';
import { verifyLedger } from '../verifyLedger.js';

/**
 * Review r7 §4 wired into a run: with isolation "process" the executor (agent loop, and the browser when the executor
 * is "browser") runs in a child process with a minimal environment and talks to the session only through the framed
 * channel; the session keeps the scheduler, claims, clock, meter, environment and verifier. The run is publishable and
 * formal like an in-process run, and the manifest records where the executor ran.
 */

const prices = join(import.meta.dirname, '..', 'prices', 'scripted-test.json');

for (const executor of ['sim', 'browser'] as const) {
  test(`review r7 §4: a whole run with the executor in a child process (${executor}) seals, verifies and is formal`, { timeout: 300_000 }, async () => {
    const runDir = join(mkdtempSync(join(tmpdir(), `wm-abl-r7-isolated-${executor}-`)), 'run');
    const tasks = executor === 'sim' ? [{ id: 'contact-edit' }, { id: 'order-lookup' }, { id: 'form-onboarding' }] : [{ id: 'contact-edit' }];
    writePlan(runDir, { study: 'r7-isolation', release: 'fixture-1', benchmark: 'fixture', tasks, arms: executor === 'sim' ? ['L0'] : ['L2'], reps: 1, models: ['scripted'], seed: `isolated-${executor}` });
    const config = { executor, adapter: 'fixture', providers: { scripted: { kind: 'scripted' } }, prices, isolation: { launcher: 'process' } } as unknown as RunConfig;
    const report = await runWorker(runDir, config, { worker: 0, workers: 1 });
    assert.deepEqual([report.sealed, report.quarantined], [tasks.length, 0]);
    assert.deepEqual(verifyLedger(runDir, 'publishable').problems, []);
    const summary = summarizeRun(runDir);
    assert.deepEqual([summary.gate.formal, summary.groups.reduce((n, g) => n + g.strict_success, 0)], [true, tasks.length], JSON.stringify(summary.gate));
    const [manifest] = readRows<{ settings: { isolation: string } }>(join(shardDir(runDir, 0), 'manifests.jsonl')).rows;
    assert.equal(manifest.settings.isolation, 'process');
    const requests = readRows<{ phase: string }>(ledgerPath(shardDir(runDir, 0), 'requests')).rows;
    assert.ok(requests.some(r => r.phase === 'completed'), 'the coordinator metered the model requests');
  });
}
