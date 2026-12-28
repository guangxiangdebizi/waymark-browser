import assert from 'node:assert/strict';
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FixtureAdapter } from '../adapters/fixtureForm.js';
import type { EnvironmentRecord } from '../adapters/types.js';
import type { RunConfig } from '../config.js';
import { loadPublished, readSnapshot } from '../dataset.js';
import { ledgerPath, readRows, shardDir } from '../ledger.js';
import { writePlan, type PlanConfig } from '../plan.js';
import { runWorker } from '../session.js';
import { summarizeDataset, summarizeRun, writeSummary } from '../summarize.js';
import { VerifierClient } from '../verifier/client.js';
import { verifySnapshot } from '../verifyLedger.js';
import { fixtureEvidence, recordedAttempt, save, verifierRun } from './ablation_support.js';

/**
 * Review r7 §2.2 (两阶段证据：终票不能抹掉第一次故障): a fault in the first verdict is not washed away by a later
 * success; the environment journal is checked whole (partition, order, one clean release); asking the verifier again
 * re-hashes every input the first verdict read; a verified dataset cannot be changed after the check; a published
 * snapshot is read back only under the root the caller expects. Every test was red on d437292.
 */

const prices = join(import.meta.dirname, '..', 'prices', 'scripted-test.json');
const config = { executor: 'sim', adapter: 'fixture', providers: { scripted: { kind: 'scripted' } }, prices } as unknown as RunConfig;

function plan(name: string, extra: Partial<PlanConfig> = {}) {
  const runDir = join(mkdtempSync(join(tmpdir(), `wm-abl-r7-evidence-${name}-`)), 'run');
  writePlan(runDir, { study: 'r7-evidence', release: 'fixture-1', benchmark: 'fixture', tasks: [{ id: 'contact-edit' }], arms: ['L0'], reps: 1, models: ['scripted'], seed: name, ...extra });
  return runDir;
}

const attemptRows = (runDir: string) => readRows<{ type: string; attempt_id?: string }>(ledgerPath(shardDir(runDir, 0), 'attempts')).rows;
const journalPath = (runDir: string) => join(shardDir(runDir, 0), 'env', 'journal.jsonl');

test('review r7 §2.2 first-integrity-only: a first verdict whose evidence did not hold is not washed away by a re-run', async () => {
  const runDir = plan('first-integrity');
  const original = FixtureAdapter.prototype.writeRecord;
  let records = 0;
  FixtureAdapter.prototype.writeRecord = function (this: FixtureAdapter, id: string, record: EnvironmentRecord) {
    if (records++ > 0) return original.call(this, id, record);
    const copy = structuredClone(record), c = copy.receipts.find(x => x.status === 'committed')!;
    c.effect = { ...c.effect!, version: 880 } as never; // only the first environment record; the journal is untouched
    return original.call(this, id, copy);
  };
  try { await runWorker(runDir, config, { worker: 0, workers: 1 }); } finally { FixtureAdapter.prototype.writeRecord = original; }
  const started = attemptRows(runDir).filter(r => r.type === 'attempt_started').length;
  const summary = summarizeRun(runDir);
  assert.equal(started, 1, 'd437292: a second attempt was run (and committed a second write) after the integrity failure');
  assert.equal(summary.gate.formal, false, 'd437292: formal=true, unit cost 0.002071800 XTS');
  assert.equal(summary.groups[0].strict_success, 0);
  assert.equal(summary.groups[0].sealed_integrity, 1);
});

test('review r7 §2.2 journal-extra: a committed receipt row appended to the journal after the seal is not formal', async () => {
  const runDir = plan('journal-extra');
  await runWorker(runDir, config, { worker: 0, workers: 1 });
  assert.equal(summarizeRun(runDir).gate.formal, true);
  const receipt = readRows<{ type: string; status?: string; seq: number }>(journalPath(runDir)).rows.find(r => r.type === 'receipt' && r.status === 'committed')!;
  appendFileSync(journalPath(runDir), JSON.stringify({ ...receipt, seq: receipt.seq + 1 }) + '\n');
  const summary = summarizeRun(runDir);
  assert.equal(summary.gate.formal, false, 'd437292: formal with a second commit of the lease in the journal');
  assert.match(summary.ledger_problems.join('\n'), /journal/);
});

test('review r7 §2.2 dirty-release: a lease released unclean blocks the formal table', async () => {
  const runDir = plan('dirty-release');
  await runWorker(runDir, config, { worker: 0, workers: 1 });
  const text = readFileSync(journalPath(runDir), 'utf8');
  writeFileSync(journalPath(runDir), text.replace(/("type":"released"[^\n]*"clean":)true/, '$1false'));
  const summary = summarizeRun(runDir);
  assert.equal(summary.gate.formal, false, 'd437292: formal with release.clean=false');
  assert.match(summary.ledger_problems.join('\n'), /released unclean|journal/);
});

test('review r7 §2.2 same-id-changed-journal: asking again after the indexed journal bytes changed is refused', async () => {
  const run = verifierRun('changed-journal');
  const { attempt_id, index_sha256 } = recordedAttempt(run, run.cell('contact-edit'), fixtureEvidence('contact-edit', save('c-104', { phone: '+351 912 000 431' })));
  run.ledger.close();
  const verifier = await VerifierClient.start(run.dir);
  try {
    const first = await verifier.verify(attempt_id, index_sha256);
    assert.equal(first.success, true, JSON.stringify(first));
    const path = join(run.dir, 'env', 'journal.jsonl');
    writeFileSync(path, readFileSync(path, 'utf8').replace('"reason":"test"', '"reason":"tesT"'));
    const again = await verifier.verify(attempt_id, index_sha256);
    assert.ok(again.error && !again.verdict_id, `d437292: the old success was returned again (${JSON.stringify(again)})`);
  } finally { await verifier.close(); }
});

test('review r7 §2.2 mutable-verified: a verified dataset cannot be changed between the check and the tables', async () => {
  const runDir = plan('mutable');
  await runWorker(runDir, config, { worker: 0, workers: 1 });
  const ds = verifySnapshot(readSnapshot(runDir), 'publishable');
  const dispatch = ds.shards[0].actions.find(r => r.type === 'atomic' && r.phase === 'dispatch')!;
  let changed = true;
  try { (ds.shards[0].actions as Array<Record<string, unknown>>).push({ ...dispatch, seq: 99 }); } catch { changed = false; }
  assert.equal(changed, false, 'd437292: the returned dataset accepted a new dispatch row');
  assert.deepEqual([summarizeDataset(ds).gate.formal, summarizeDataset(ds).groups[0].micro_actions], [true, 1]);
});

test('review r7 §2.2 published-wrong-root: a published snapshot is read back only under the root the caller expects', async () => {
  const a = plan('root-a'), b = plan('root-b');
  await runWorker(a, config, { worker: 0, workers: 1 });
  await runWorker(b, config, { worker: 0, workers: 1 });
  const pa = writeSummary(a).published!, pb = writeSummary(b).published!;
  const rootA = pa.split(/[\\/]/).at(-1)!;
  rmSync(join(pa, 'index.json')); rmSync(join(pa, 'files'), { recursive: true });
  cpSync(join(pb, 'index.json'), join(pa, 'index.json')); cpSync(join(pb, 'files'), join(pa, 'files'), { recursive: true });
  assert.throws(() => (loadPublished as (dir: string, root?: string) => unknown)(pa, rootA), /root/, 'd437292: B\'s package was read back as A\'s');
});
