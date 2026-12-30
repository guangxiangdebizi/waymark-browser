import assert from 'node:assert/strict';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { EnvironmentRecord } from '../adapters/types.js';
import type { AttemptIndexed, AttemptRow } from '../attempts.js';
import { validateRunConfig } from '../config.js';
import { ledgerPath, readRows, shardDir } from '../ledger.js';
import { parseCellKey } from '../plan.js';
import { runWorker } from '../session.js';
import type { ArmId, VerdictRow } from '../types.js';
import { Verifier } from '../verifier/main.js';
import { verifyLedger } from '../verifyLedger.js';
import { pinnedManifestPath } from '../webarena/pin.js';
import { engineImages, running, testSites, webarenaPlan, type TestSites } from './ablation_webarena_support.js';

/**
 * The three Postmill pilot tasks with the scripted provider in a real browser driven by Waymark, on the substitute
 * site: every arm tool set through the lease's entry, the official evaluator in its own browser on the frozen copy, and
 * endings that look right and are not. It shows the harness, not the benchmark: the pages are this repository's.
 */

const CHANNEL = process.env.WM_OFFICIAL_CHANNEL ?? 'chrome';
const verdicts = (run: string) => readRows<VerdictRow>(ledgerPath(shardDir(run, 0), 'verdicts')).rows;

async function runOn(s: TestSites, name: string, arms: ArmId[], models: string[]): Promise<string> {
  const run = webarenaPlan(join(s.dir, name), ['27', '399', '595'], arms, name, 1, models);
  const providers = Object.fromEntries(models.map(m => [m, { kind: 'scripted', ...(m.includes(':') ? { scenario: m.split(':')[1] } : {}) }]));
  const report = await runWorker(run, validateRunConfig(s.config({ executor: 'browser', providers, webarena: { ...(s.config().webarena as object), official: 'recorded', official_browser: CHANNEL } } as never) as never), { worker: 0, workers: 1 });
  assert.equal(report.sealed, 3 * arms.length * models.length);
  assert.deepEqual([running(s.root).length, engineImages(s.root).length], [0, 1]);
  assert.deepEqual(verifyLedger(run, 'publishable').problems, []);
  return run;
}

test('real browser on real-shaped sites: the pilot tasks succeed in full-tree, direct and batch arms, with the official score beside', { timeout: 900_000 }, async () => {
  const s = await testSites('e2e'), run = await runOn(s, 'arms', ['R', 'D', 'L2'], ['scripted']), rows = verdicts(run);
  const official: Record<string, number | null> = { 27: null, 399: 1, 595: 1 };
  for (const v of rows) {
    const { task_id, arm } = parseCellKey(v.cell);
    assert.deepEqual([v.business, v.protocol, v.success, v.official], ['success', 'completed', true, official[task_id]], `${arm} #${task_id}: ${v.reason}`);
  }
  assert.match(JSON.stringify(rows.find(v => parseCellKey(v.cell).task_id === '27')!.official_detail), /tokenizer|NLTK/i, '#27 says what its official score waits for');

  // The verdict is a function of the files: judged again without any site it is the same; with a changed trace it is none.
  const v = rows.find(r => parseCellKey(r.cell).task_id === '399')!, shard = shardDir(run, 0);
  const strip = ({ verdict_id: _a, at: _b, ...rest }: VerdictRow) => rest;
  assert.deepEqual(strip(await new Verifier(shard, { manifest: pinnedManifestPath() }).judge(v.attempt_id, v.index_sha256)), strip(v));
  const copy = join(s.dir, 'changed');
  cpSync(run, copy, { recursive: true });
  const trace = join(shardDir(copy, 0), 'env', `${v.attempt_id}.official.json`);
  writeFileSync(trace, readFileSync(trace, 'utf8').replace('I am a robot', 'I am a Robot'));
  const changed = await new Verifier(shardDir(copy, 0), { manifest: pinnedManifestPath() }).judge(v.attempt_id, v.index_sha256);
  assert.deepEqual([changed.business, changed.official, changed.integrity], ['not_judgeable', null, true]);
  assert.ok(verifyLedger(copy, 'publishable').problems.length > 0, 'and the run does not verify');

  // The frozen copy was another container than the attempt's, and what it was judged on read back as the sealed state.
  const index = readRows<AttemptRow>(ledgerPath(shard, 'attempts')).rows.find((r): r is AttemptIndexed => r.type === 'attempt_indexed' && r.attempt_id === v.attempt_id)!;
  assert.equal(index.index_sha256, v.index_sha256);
  const record = JSON.parse(readFileSync(join(shard, 'env', `${v.attempt_id}.json`), 'utf8')) as EnvironmentRecord, site = record.site!;
  assert.equal(site.official.state_sha256, record.final_sha256);
  assert.ok(site.official.replicas.every(r => !site.replicas.some(x => x.replica_id === r.replica_id)));
});

test('real browser: plausible wrong endings are business failures, also where the official evaluator accepts them', { timeout: 900_000 }, async () => {
  const s = await testSites('wrong'), run = await runOn(s, 'wrong', ['L0'], ['scripted:near-miss', 'scripted:double-submit']);
  const of = (scenario: string, task: string) => verdicts(run).find(v => { const c = parseCellKey(v.cell); return c.model === `scripted:${scenario}` && c.task_id === task; })!;
  const failed = (v: VerdictRow) => v.checks.filter(c => !c.passed).map(c => c.id);
  assert.deepEqual([of('near-miss', '27').business, failed(of('near-miss', '27'))], ['failure', ['answer_equals_truth']]);
  assert.deepEqual([of('near-miss', '399').business, of('near-miss', '399').official, failed(of('near-miss', '399'))], ['failure', 0, ['target_biography', 'one_committed_write']]);
  // Subscribed without opening a thread: the official end-state check passes it, the task's own words do not.
  assert.deepEqual([of('near-miss', '595').business, of('near-miss', '595').success, of('near-miss', '595').official, failed(of('near-miss', '595'))], ['failure', false, 1, ['opened_trending_thread']]);
  assert.match(of('near-miss', '595').official_detail!.disagreement!, /business failure, official 1/);
  assert.deepEqual([of('double-submit', '399').business, of('double-submit', '399').official, failed(of('double-submit', '399'))], ['failure', 1, ['no_repeated_submission']], 'saved twice: the end state is right, the task was not done once');
  assert.deepEqual([of('double-submit', '27').success, of('double-submit', '595').success], [true, true], 'the scenario changes nothing there');
});
