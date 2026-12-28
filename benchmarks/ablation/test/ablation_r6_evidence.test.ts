import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FixtureAdapter } from '../adapters/fixtureForm.js';
import type { EnvironmentRecord } from '../adapters/types.js';
import type { RunConfig } from '../config.js';
import { readSnapshot } from '../dataset.js';
import { ledgerPath, readRows, shardDir, ShardLedger } from '../ledger.js';
import { expandPlan, writePlan, type PlanConfig } from '../plan.js';
import { runWorker } from '../session.js';
import { summarizeDataset, summarizeRun } from '../summarize.js';
import type { VerdictRow } from '../types.js';
import { verifyLedger, verifySnapshot } from '../verifyLedger.js';

/**
 * Review r6 §2.4 (封存索引和正式汇总): each injected single fault gets its own test and must end as "not formal". The
 * faults are injected where the review injected them: while the run writes its rows (wrong-end, wrong-witness,
 * phantom-session, lost-atomic-result, an infrastructure failure), or into a finished run directory (changed-plan,
 * control-after-seal, read-after-check). f023311 reported formal=true for every one of them (see the commit message).
 */

const prices = join(import.meta.dirname, '..', 'prices', 'scripted-test.json');
const config = { executor: 'sim', adapter: 'fixture', providers: { scripted: { kind: 'scripted' } }, prices } as unknown as RunConfig;

function plan(name: string, extra: Partial<PlanConfig> = {}) {
  const runDir = join(mkdtempSync(join(tmpdir(), `wm-abl-r6-evidence-${name}-`)), 'run');
  writePlan(runDir, { study: 'r6-evidence', release: 'fixture-1', benchmark: 'fixture', tasks: [{ id: 'contact-edit' }], arms: ['L0'], reps: 1, models: ['scripted'], seed: name, ...extra });
  return runDir;
}

/** Runs with a write-time fault: patch(target) replaces a prototype method for the duration of the run. */
async function runWith<T extends object, K extends keyof T>(runDir: string, target: T, key: K, wrap: (original: T[K]) => T[K]) {
  const original = target[key];
  target[key] = wrap(original);
  try { await runWorker(runDir, config, { worker: 0, workers: 1 }); } finally { target[key] = original; }
}

const verdicts = (runDir: string) => readRows<VerdictRow>(ledgerPath(shardDir(runDir, 0), 'verdicts')).rows;
function assertNotFormal(runDir: string, why: RegExp) {
  const summary = summarizeRun(runDir);
  assert.equal(summary.gate.formal, false, `formal despite the fault: ${JSON.stringify(summary.gate)}`);
  assert.equal(summary.groups.reduce((n, g) => n + g.strict_success, 0), 0, 'the faulty attempt was counted as a strict success');
  assert.match([...summary.gate.reasons, ...summary.ledger_problems, ...verdicts(runDir).map(v => v.reason)].join('\n'), why);
}

const writeRow = (match: (file: string, row: Record<string, unknown>) => boolean, change: (row: Record<string, unknown>) => Record<string, unknown> | null) =>
  (original: ShardLedger['write']): ShardLedger['write'] => function (this: ShardLedger, file, row, durable) {
    const r = row as Record<string, unknown>;
    if (!match(file, r)) return original.call(this, file, row, durable);
    const next = change(r);
    if (next) original.call(this, file, next, durable);
  };

test('review r6 §2.4 wrong-end: an end row that contradicts the rows (provider_error, done in the rows) is not judgeable, not formal', async () => {
  const runDir = plan('wrong-end');
  // The writer's fault changes the end row itself (so the attempt record carries it too).
  await runWith(runDir, ShardLedger.prototype, 'write', writeRow((file, r) => file === 'attempts' && r.type === 'attempt_ended', r => Object.assign(r, { outcome: 'provider_error', done_status: null, stop_reason: 'provider:http' })));
  assert.ok(verdicts(runDir).every(v => v.integrity && /termination\.matches_rows/.test(v.reason)), JSON.stringify(verdicts(runDir).map(v => v.reason)));
  assertNotFormal(runDir, /termination\.matches_rows/);
});

test('review r6 §2.4 wrong-end (row only): an end row in attempts.jsonl that differs from the attempt record is not formal', async () => {
  const runDir = plan('wrong-end-row');
  await runWith(runDir, ShardLedger.prototype, 'write', writeRow((file, r) => file === 'attempts' && r.type === 'attempt_ended', r => ({ ...r, outcome: 'provider_error', done_status: null, stop_reason: 'provider:http' })));
  assertNotFormal2(runDir, /start\/end rows differ from attempts\.jsonl/);
});

test('review r6 §2.4 wrong-end (answer): a declared answer that is not the done call\'s answer is not judgeable', async () => {
  const runDir = plan('wrong-answer', { tasks: [{ id: 'order-lookup' }] });
  await runWith(runDir, ShardLedger.prototype, 'writeEvidence', original => function (this: ShardLedger, id, evidence) { return original.call(this, id, { ...evidence, answer: 'TRK-0000-0000' }); });
  assertNotFormal(runDir, /termination\.matches_rows/);
});

for (const [name, mutate, why] of [
  ['wrong object', (r: EnvironmentRecord) => { const c = r.receipts.find(x => x.status === 'committed')!; c.effect = { ...c.effect!, contact_id: 'c-102' } as never; }, /receipts\.object|env\.journal/],
  ['version 880', (r: EnvironmentRecord) => { const c = r.receipts.find(x => x.status === 'committed')!; c.effect = { ...c.effect!, version: 880 } as never; }, /receipts\.object|object_and_versions/],
  ['arrival in 2099', (r: EnvironmentRecord) => { r.receipts.find(x => x.status === 'committed')!.accepted_at = '2099-01-01T00:00:00.000Z'; }, /receipts\.times/],
  ['wrong task version', (r: EnvironmentRecord) => { r.witness.task_version = '0'.repeat(64); }, /env\.task_version/],
  ['receipt of another lease', (r: EnvironmentRecord) => { r.receipts[0].lease_id = 'another'; }, /receipts\.this_lease|env\.journal/]
] as const) {
  test(`review r6 §2.4 wrong-witness (${name}): a receipt or witness that is not this attempt's is not judgeable, not formal`, async () => {
    const runDir = plan(`witness-${name.replace(/\W+/g, '-')}`);
    await runWith(runDir, FixtureAdapter.prototype, 'writeRecord', original => function (this: FixtureAdapter, id, record) { const copy = structuredClone(record); mutate(copy); return original.call(this, id, copy); });
    assertNotFormal(runDir, why);
  });
}

test('review r6 §2.4 wrong-witness (browser leftovers): a self-test attempt claiming a browser witness with 9 cookies is not judgeable', async () => {
  const runDir = plan('witness-browser');
  await runWith(runDir, ShardLedger.prototype, 'writeEvidence', original => function (this: ShardLedger, id, evidence) { return original.call(this, id, { ...evidence, browser_witness: { cookies: 9, local_storage: 0, session_storage: 0, indexed_db: 0, cache_storage: 0 } }); });
  assertNotFormal(runDir, /browser\.clean/);
});

test('review r6 §2.4 phantom-session: an attempt of a session with no manifest or lock record is not formal', async () => {
  const runDir = plan('phantom');
  await runWith(runDir, ShardLedger.prototype, 'write', writeRow((file, r) => file === 'attempts' && r.type === 'attempt_started', r => ({ ...r, session_id: 'phantom-session' })));
  const summary = summarizeRun(runDir);
  assert.equal(summary.gate.formal, false);
  assert.match(summary.ledger_problems.join('\n'), /names session phantom-session/);
});

test('review r6 §2.4 lost-atomic-result: a dispatch without its one terminal row is not judgeable and not formal', async () => {
  const runDir = plan('lost-result');
  let dropped = 0;
  await runWith(runDir, ShardLedger.prototype, 'write', writeRow((file, r) => file === 'actions' && r.type === 'atomic' && r.phase === 'result' && dropped === 0, () => { dropped++; return null; }));
  assert.equal(dropped, 1);
  assert.match(verdicts(runDir)[0].reason, /dispatch\.one_terminal_state/, 'the attempt that lost its result row is not judgeable');
  assertNotFormal2(runDir, /one terminal state per dispatch/);
});

test('review r6 §2.4 infrastructure failure: a harness error is not a model failure; it stays in the denominator and blocks a formal table', async () => {
  const runDir = plan('infra');
  await runWith(runDir, FixtureAdapter.prototype, 'lease', original => async function (this: FixtureAdapter, request) { const lease = await original.call(this, request); const prepare = lease.prepare.bind(lease); lease.prepare = async () => { await prepare(); throw new Error('environment setup failed'); }; return lease; });
  const summary = summarizeRun(runDir);
  const [g] = summary.groups;
  assert.deepEqual([g.planned, g.sealed, g.not_judgeable, g.business_success, g.sealed_infrastructure, g.requests], [1, 1, 1, 0, 1, 0], 'no request was sent; the cell is sealed not judgeable as an infrastructure failure');
  assert.equal(summary.gate.formal, false);
  assert.ok(verdicts(runDir).every(v => v.infrastructure && !v.integrity));
});

test('review r6 §2.4 changed-plan: two self-consistent plans swapped after sealing are refused', async () => {
  const runDir = plan('changed-plan', { arms: ['L0', 'L2'] });
  await runWorker(runDir, config, { worker: 0, workers: 1 });
  assert.equal(summarizeRun(runDir).gate.formal, true);
  const other: PlanConfig = { ...JSON.parse(readFileSync(join(runDir, 'plan.json'), 'utf8')).config, seed: 'another seed' };
  const text = expandPlan(other).map(cell => JSON.stringify(cell)).join('\n') + '\n';
  const { createHash } = await import('node:crypto');
  writeFileSync(join(runDir, 'plan.jsonl'), text);
  writeFileSync(join(runDir, 'plan.json'), JSON.stringify({ schema: 'wm-ablation-plan/1', config: other, count: expandPlan(other).length, cells_sha256: createHash('sha256').update(text).digest('hex') }, null, 2) + '\n');
  assertNotFormal2(runDir, /not the files the run record froze/);
});

function assertNotFormal2(runDir: string, why: RegExp) {
  const summary = summarizeRun(runDir);
  assert.equal(summary.gate.formal, false);
  assert.match(summary.ledger_problems.join('\n'), why);
}

test('review r6 §2.4 control-after-seal: a control row appended after the controls seal never reaches a formal table', async () => {
  const runDir = plan('control-after-seal');
  await runWorker(runDir, config, { worker: 0, workers: 1 });
  const attempt = readRows<{ type: string; attempt_id: string; cell: string }>(ledgerPath(shardDir(runDir, 0), 'attempts')).rows.find(r => r.type === 'attempt_started')!;
  appendFileSync(join(runDir, 'controls.jsonl'), JSON.stringify({ attempt_id: attempt.attempt_id, cell: attempt.cell, kind: 'no-action', comparable: true, attributes_all: 9999 }) + '\n');
  const summary = summarizeRun(runDir);
  assert.equal(summary.gate.formal, false);
  assert.ok(!summary.controls.some(c => c.attributes_all === 9999), 'the unsealed control reached the summary');
});

test('review r6 §2.4 read-after-check: a row appended between the check and the tables cannot reach them (one snapshot)', async () => {
  const runDir = plan('read-after-check');
  await runWorker(runDir, config, { worker: 0, workers: 1 });
  const snap = readSnapshot(runDir);
  const actions = ledgerPath(shardDir(runDir, 0), 'actions');
  const dispatch = readRows<Record<string, unknown>>(actions).rows.find(r => r.type === 'atomic' && r.phase === 'dispatch')!;
  appendFileSync(actions, JSON.stringify({ ...dispatch, seq: 99 }) + '\n');
  const checked = summarizeDataset(verifySnapshot(snap, 'publishable'));
  assert.deepEqual([checked.gate.formal, checked.groups[0].micro_actions], [true, 1], 'f023311: formal, and 1 step became 2');
  const fresh = summarizeRun(runDir);
  assert.deepEqual([fresh.gate.formal, fresh.groups[0].micro_actions], [false, 1], 'a new snapshot sees the row, refuses it, and does not count it');
});

test('review r6 §2.4: attempt ids are unique run-wide (an attempt cannot appear in two shards)', async () => {
  const runDir = plan('global-ids', { tasks: [{ id: 'contact-edit' }, { id: 'order-lookup' }] });
  await runWorker(runDir, config, { worker: 0, workers: 2 });
  await runWorker(runDir, config, { worker: 1, workers: 2 });
  const snap = readSnapshot(runDir);
  assert.deepEqual(verifySnapshot(snap, 'publishable').problems, []);
  for (const [rel, bytes] of [...snap.files]) if (rel === 'shards/w0/attempts.jsonl') snap.files.set('shards/w1/attempts.jsonl', Buffer.concat([snap.files.get('shards/w1/attempts.jsonl')!, bytes]));
  assert.match(verifySnapshot(snap, 'publishable').problems.join('\n'), /also started in w0/);
  assert.deepEqual(verifyLedger(runDir, 'publishable').problems, [], 'the snapshot change did not touch the run directory');
});
