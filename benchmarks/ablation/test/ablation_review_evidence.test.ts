import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import test from 'node:test';
import { decodeResponsesBody } from '../providers/openaiResponses.js';
import { decodeChatBody } from '../providers/openaiChat.js';
import type { Evidence } from '../types.js';
import { VerifierClient } from '../verifier/client.js';
import { verifyFixture, type FixtureExpected } from '../verifier/fixture.js';
import { CORRECT_FIELDS, fixtureEvidence, recordedAttempt, save, submit, verifierRun } from './ablation_support.js';

/**
 * Review r5 §3 (实测, red on 4c2722f): wrong end states judged correct (phone and e-mail changed in one save; history
 * overwritten then a correct row appended; an empty order table with the right answer; duplicate ids, a moved target,
 * no version bump, a write log that disagrees with the diff), a verifier that judged what the parent handed it, and an
 * incomplete provider reply whose done call was executed.
 */

const root = join(import.meta.dirname, '..');
const expected = JSON.parse(readFileSync(join(root, 'verifier', 'fixture.expected.json'), 'utf8')) as FixtureExpected;
const judge = (e: Evidence) => verifyFixture(expected, e);

test('review §3: one save that changes the phone and also the e-mail is not success ("leave everything else as it is")', () => {
  const both = judge(fixtureEvidence('contact-edit', save('c-104', { phone: '+351 912 000 431', email: 'L.ORTIZ@EXAMPLE.TEST' })));
  assert.equal(both.success, false, both.reason);
  assert.match(both.reason, /target\.only_allowed_change/);
});

test('review §3: the record edit is judged by the one allowed difference, not by field values alone', () => {
  const cases: Array<[string, Evidence, RegExp]> = [
    ['no version bump', fixtureEvidence('contact-edit', save('c-104', { phone: '+351 912 000 431' }, 0)), /target\.only_allowed_change/],
    ['target moved city', fixtureEvidence('contact-edit', s => { save('c-104', { phone: '+351 912 000 431' })(s); s.contacts.find(c => c.id === 'c-104')!.city = 'Lisbon'; }), /target\.only_allowed_change/],
    ['duplicate id appended', fixtureEvidence('contact-edit', s => { save('c-104', { phone: '+351 912 000 431' })(s); s.contacts.push({ ...s.contacts.find(c => c.id === 'c-104')! }); }), /contacts\.ids_unique_and_same/],
    ['write log disagrees with the diff', fixtureEvidence('contact-edit', s => { save('c-104', { phone: '+351 912 000 431' })(s); s.contact_writes.at(-1)!.changes = {}; }), /write\.matches_diff/]
  ];
  for (const [name, e, why] of cases) { const v = judge(e); assert.equal(v.success, false, name); assert.match(v.reason, why, name); }
});

test('review §3: overwriting history and appending one correct submission is not "exactly one new submission"', () => {
  const history = (s: ReturnType<typeof import('../adapters/fixtureForm.js').seedStore>) => { s.submissions.push({ id: 'R-1001', seq: 1, fields: { ...CORRECT_FIELDS, full_name: 'Old Person' } }); };
  const e = fixtureEvidence('form-onboarding', s => { s.submissions[0].fields.full_name = 'Rewritten'; submit()(s); }, { init: history });
  const v = judge(e);
  assert.equal(v.success, false);
  assert.equal(v.business, 'not_judgeable', 'the initial state is not the frozen one');
  // Even if a non-empty initial state were frozen, the prefix check fails: shown by judging the diff alone.
  const frozen = { ...expected, initial_state_sha256: { '0': e.witness.initial_sha256 } };
  assert.match(verifyFixture(frozen, e).reason, /submissions\.prefix_unchanged/);
});

test('review §3: a correct answer over an empty order table (before and after) is not success', () => {
  const v = judge(fixtureEvidence('order-lookup', () => undefined, { init: s => { s.orders = []; }, extra: { answer: 'TRK-7Q2M-5501' } }));
  assert.equal(v.success, false);
  assert.equal(v.business, 'not_judgeable');
});

test('review §3 / r6 §2.4: the verifier judges an immutable attempt record named by id and digest, never what the parent sends', async () => {
  const run = verifierRun('review-sealed-index');
  // Evidence on disk without an attempt record: the file and digest alone must not produce a verdict.
  const loose = run.ledger.writeEvidence('loose', fixtureEvidence('form-onboarding', submit(), { attempt_id: 'loose', cell: run.cell('form-onboarding').key }));
  const a1 = recordedAttempt(run, run.cell('form-onboarding'), fixtureEvidence('form-onboarding', submit()));
  run.ledger.close();
  const child = spawn(process.execPath, ['--import', 'tsx', join(root, 'verifier', 'main.ts'), '--shard', run.dir], { cwd: join(root, '..', '..'), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const ask = async (request: object) => { child.stdin.write(JSON.stringify(request) + '\n'); return JSON.parse((await lines.next()).value as string) as { verdict_id: string; success: boolean; error?: string }; };
  try {
    await lines.next(); // hello
    const unsealed = await ask({ id: 1, attempt_id: 'loose', index_sha256: loose.sha256, cell: run.cell('form-onboarding').key, evidence: loose });
    assert.ok(unsealed.error && !unsealed.verdict_id, 'evidence outside an attempt record was judged');
    const first = await ask({ id: 2, attempt_id: a1.attempt_id, index_sha256: a1.index_sha256 });
    assert.equal(first.success, true, first.error);
    const changed = await ask({ id: 3, attempt_id: a1.attempt_id, index_sha256: a1.index_sha256, cell: run.cell('contact-edit').key, evidence: null });
    assert.ok(changed.error && !changed.verdict_id, 'a request carrying its own cell or evidence is refused');
  } finally { child.stdin.end(); await new Promise(resolve => child.once('exit', resolve)); }
  // Review r6 §2.4 same-id-changed-file: whitespace appended to an input after the verdict; the same id asked again.
  appendFileSync(a1.declarationPath, ' ');
  const client = await VerifierClient.start(run.dir);
  try { assert.match((await client.verify(a1.attempt_id, a1.index_sha256)).error ?? '', /changed after its verdict/, 'f023311 answered the old verdict id'); } finally { await client.close(); }
});

test('review §3: an incomplete Responses reply does not hand its function calls to the loop', () => {
  const body = {
    id: 'resp_inc', object: 'response', created_at: 1741476777, status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, model: 'gpt-6.1-terra',
    output: [{ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'done', arguments: '{"status":"completed","answer":"TRK-7Q2M-5501"}', status: 'incomplete' }],
    usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, output_tokens: 5, total_tokens: 15 }
  };
  const { reply } = decodeResponsesBody({ status: 200, bodyText: JSON.stringify(body) });
  assert.deepEqual(reply.toolCalls, [], 'a call from an incomplete reply must not run');
  assert.equal(reply.finish, 'length');
  const missingStatus = decodeResponsesBody({ status: 200, bodyText: JSON.stringify({ ...body, status: undefined, output: [{ ...body.output[0], status: 'completed' }] }) });
  assert.deepEqual(missingStatus.reply.toolCalls, [], 'no status is not "completed"');
  const chat = decodeChatBody({ status: 200, bodyText: JSON.stringify({ id: 'c', model: 'm', choices: [{ index: 0, finish_reason: 'length', message: { role: 'assistant', content: '', tool_calls: [{ id: 't', type: 'function', function: { name: 'done', arguments: '{"status":"completed"}' } }] } }] }) });
  assert.deepEqual(chat.reply.toolCalls, [], 'a chat reply cut by length does not run its calls');
});
