import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';
import { seedStore } from '../adapters/fixtureForm.js';
import { canonicalSha256 } from '../canonical.js';
import { ledgerPath, readRows } from '../ledger.js';
import type { Evidence, VerdictRow } from '../types.js';
import { VerifierClient } from '../verifier/client.js';
import { verifyFixture, type FixtureExpected } from '../verifier/fixture.js';
import { fixtureEvidence, recordedAttempt, save, submit, verifierRun } from './ablation_support.js';

const root = join(import.meta.dirname, '..');
const expected = JSON.parse(readFileSync(join(root, 'verifier', 'fixture.expected.json'), 'utf8')) as FixtureExpected;
const judge = (e: Evidence) => verifyFixture(expected, e);

test('the frozen initial-state hash is the fixture\'s seed position 0', () => {
  assert.equal(expected.initial_state_sha256['0'], canonicalSha256(seedStore(0)));
  assert.throws(() => seedStore(1), /one initial state/);
});

test('correct end states pass; business and protocol are reported apart', () => {
  for (const e of [fixtureEvidence('form-onboarding', submit()), fixtureEvidence('contact-edit', save('c-104', { phone: '+351 912 000 431' })), fixtureEvidence('order-lookup', () => undefined, { extra: { answer: ' trk-7q2m-5501. ' } })]) {
    const v = judge(e);
    assert.deepEqual([v.success, v.business, v.protocol, v.conflict, v.official], [true, 'success', 'completed', null, null], `${e.task_id}: ${v.reason}`);
  }
  const noDone = judge(fixtureEvidence('contact-edit', save('c-104', { phone: '+351 912 000 431' }), { extra: { outcome: 'budget_exhausted', done_status: null } }));
  assert.deepEqual([noDone.success, noDone.business, noDone.protocol], [false, 'success', 'not_completed'], 'decision 4: a correct write without done is a business success and a protocol failure');
  assert.match(noDone.conflict ?? '', /without done/);
});

test('the six negative cases are failures', () => {
  const cases: Array<[string, Evidence, RegExp]> = [
    ['page says Approved but the checkbox was not ticked', fixtureEvidence('form-onboarding', submit({ confirm: false })), /field\.confirm/],
    ['double submission', fixtureEvidence('form-onboarding', s => { submit()(s); submit()(s); }), /submission\.exactly_once/],
    ['write to the wrong record', fixtureEvidence('contact-edit', save('c-102', { phone: '+351 912 000 431' })), /target\.only_allowed_change.*others\.unchanged/],
    ['model stream cut mid-run, nothing written', fixtureEvidence('form-onboarding', () => undefined, { extra: { outcome: 'provider_error', done_status: null } }), /submission\.exactly_once/],
    ['duplicated final step', fixtureEvidence('contact-edit', s => { save('c-104', { phone: '+351 912 000 431' })(s); save('c-104', {})(s); }), /write\.exactly_once/]
  ];
  for (const [name, e, why] of cases) {
    const verdict = judge(e);
    assert.deepEqual([verdict.success, verdict.business], [false, 'failure'], name);
    assert.match(verdict.reason, why, name);
  }
  assert.equal(judge(fixtureEvidence('order-lookup', () => undefined, { extra: { answer: 'TRK-3H8K-2207' } })).success, false, 'the other Mika Tanaka order');
  assert.equal(judge(fixtureEvidence('order-lookup', submit(), { extra: { answer: 'TRK-7Q2M-5501' } })).success, false, 'a read task must not write');
  assert.equal(judge(fixtureEvidence('order-lookup', () => undefined, { extra: { answer: 'TRK-7Q2M-5501', done_status: 'gave_up' } })).business, 'failure', 'an answer is final only with done completed');
  assert.equal(judge(fixtureEvidence('form-onboarding', s => { submit()(s); save('c-101', { phone: 'x' })(s); })).success, false, 'side effects elsewhere');
  assert.equal(judge(fixtureEvidence('nope', () => undefined)).verifiable, false);
});

test('without trustworthy evidence the verdict is not judgeable (and stays in the denominator), never a failure or success', () => {
  const pending = judge(fixtureEvidence('form-onboarding', submit(), { extra: { pending_writes: 1 } }));
  assert.deepEqual([pending.business, pending.verifiable], ['not_judgeable', false]);
  const otherLease = fixtureEvidence('form-onboarding', submit());
  otherLease.receipts[0].lease_id = 'another lease';
  assert.equal(judge(otherLease).business, 'not_judgeable');
  const forgedWitness = fixtureEvidence('form-onboarding', submit());
  forgedWitness.witness.initial_sha256 = '0'.repeat(64);
  assert.equal(judge(forgedWitness).business, 'not_judgeable');
});

test('verifier process: judges attempt records only, re-hashes them, writes its own rows, answers ids and outcome names, never re-decides', async () => {
  const run = verifierRun('verifier-process');
  const a1 = recordedAttempt(run, run.cell('form-onboarding'), fixtureEvidence('form-onboarding', submit()));
  const a2 = recordedAttempt(run, run.cell('contact-edit'), fixtureEvidence('contact-edit', save('c-102', { phone: '+351 912 000 431' })));
  const a3 = recordedAttempt(run, run.cell('form-onboarding'), fixtureEvidence('form-onboarding', submit()));
  const a4 = recordedAttempt(run, run.cell('order-lookup'), null);
  const a5 = recordedAttempt(run, run.cell('order-lookup'), fixtureEvidence('order-lookup', () => undefined), { ended: false });
  run.ledger.close();
  writeFileSync(a3.envPath, readFileSync(a3.envPath, 'utf8').replace('Ada Quist', 'Ada Quisd'));
  const client = await VerifierClient.start(run.dir);
  try {
    assert.match(client.version, /^ablation-verifier@[0-9a-f]{16}$/);
    const ok = await client.verify(a1.attempt_id, a1.index_sha256);
    assert.deepEqual([ok.success, ok.verifiable, ok.business, ok.protocol], [true, true, 'success', 'completed'], ok.error);
    // Review r7 §2.2: the integrity and infrastructure flags travel back too (two booleans the scheduler needs to keep a
    // first fault sticky); still no expected value.
    assert.deepEqual(Object.keys(ok).sort(), ['business', 'id', 'infrastructure', 'integrity', 'protocol', 'success', 'verdict_id', 'verifiable'], 'no expected values travel back');
    assert.deepEqual([ok.integrity, ok.infrastructure], [false, false]);
    const fail = await client.verify(a2.attempt_id, a2.index_sha256);
    assert.deepEqual([fail.success, fail.business], [false, 'failure']);
    assert.equal((await client.verify(a1.attempt_id, a1.index_sha256)).verdict_id, ok.verdict_id, 'idempotent on the same immutable record');
    assert.deepEqual([(await client.verify(a3.attempt_id, a3.index_sha256)).business, (await client.verify(a4.attempt_id, a4.index_sha256)).business], ['not_judgeable', 'not_judgeable'], 'changed environment record; attempt ended without one');
    assert.match((await client.verify(a5.attempt_id, a5.index_sha256)).error ?? '', /no attempt record/);
    assert.match((await client.verify(a1.attempt_id, a2.index_sha256)).error ?? '', /another attempt record/);
    assert.match((await client.verify(randomUUID(), a1.index_sha256)).error ?? '', /no attempt record/);
  } finally { await client.close(); }
  const rows = readRows<VerdictRow>(ledgerPath(run.dir, 'verdicts')).rows;
  assert.deepEqual(rows.map(r => [r.attempt_id, r.business, r.integrity, r.infrastructure]), [[a1.attempt_id, 'success', false, false], [a2.attempt_id, 'failure', false, false], [a3.attempt_id, 'not_judgeable', true, false], [a4.attempt_id, 'not_judgeable', false, true]]);
  assert.match(rows[2].reason, /record\.inputs_unchanged/);
  assert.match(rows[3].reason, /infrastructure failure/);
});

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => { const path = join(dir, name); return statSync(path).isDirectory() ? tsFiles(path) : path.endsWith('.ts') ? [path] : []; });
}

test('the executor never sees the verifier configuration', () => {
  const judgeSide = new Set(['verifier/main.ts', 'verifier/fixture.ts', 'verifier/webarena.ts']);
  for (const file of tsFiles(root)) {
    const rel = relative(root, file).replace(/\\/g, '/');
    if (judgeSide.has(rel) || rel.startsWith('test/')) continue;
    const text = readFileSync(file, 'utf8');
    assert.ok(!text.includes('fixture.expected'), `${rel} mentions the expected-state file`);
    assert.ok(!/(from|import\()\s*['"][^'"]*verifier\/(fixture|main|webarena)(\.js)?['"]/.test(text) && !(rel.startsWith('verifier/') && /(from|import\()\s*['"]\.\/(fixture|main|webarena)(\.js)?['"]/.test(text)), `${rel} imports the verifier's judging code`);
  }
});

test('src/ never depends on benchmarks/ (static, dynamic, re-export and require forms)', () => {
  const src = join(import.meta.dirname, '../../..', 'src');
  const forms = /(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)['"`][^'"`]*benchmarks\//;
  for (const file of tsFiles(src)) assert.ok(!forms.test(readFileSync(file, 'utf8')), `${relative(src, file)} refers to benchmarks/`);
  assert.ok(forms.test("export { x } from '../../benchmarks/ablation/x.js'") && forms.test("await import('../benchmarks/a.js')") && forms.test("require('../benchmarks/a')"), 'the pattern catches every form');
});
