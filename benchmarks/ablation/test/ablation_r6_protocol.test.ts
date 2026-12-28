import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ATOMIC_SCHEMA, KINDS } from '../actionRules.js';
import { armById } from '../arms.js';
import { canonicalJson, sha256 } from '../canonical.js';
import { libraryFromRun } from '../libraryFreeze.js';
import { PROTOCOL } from '../protocol.js';
import { executeTool } from '../toolExec.js';
import { call, execContext, recorder, recordingBackend, type FakePage } from './ablation_support.js';

/**
 * Review r6 §3 (the L2 definition frozen in the protocol) and §1 leftovers (delta / conditional-read opportunities in
 * every arm, L0 wording). Red on f023311: no l2 section, no opportunity fields, "Compact snapshot each step".
 */

test('review r6 §3: the protocol freezes what L2 is: harness-serial executor, explicit feedback only, zero pacing, the atomic schema digest', () => {
  const l2 = (PROTOCOL as unknown as { l2?: Record<string, unknown> }).l2;
  assert.ok(l2, 'the protocol has no l2 section');
  assert.deepEqual(
    [l2.batch_executor, l2.feedback, l2.changes_backend, l2.pacing, l2.batch_max, l2.atomic_schema_sha],
    ['harness-serial-v2', 'explicit-only', 'runtime-default', 'zero', 25, sha256(canonicalJson(ATOMIC_SCHEMA))]
  );
  assert.match(String(l2.definition), /harness-orchestrated/);
  assert.match(String(l2.product_native), /#153.*#154/);
  // A change of one step rule changes the digest (and so the protocol hash a resume is checked against).
  const changed = { ...ATOMIC_SCHEMA, kinds: { ...KINDS, press: { ...KINDS.press, target: 'required' } } };
  assert.notEqual(sha256(canonicalJson(changed)), l2.atomic_schema_sha);
  assert.ok(!JSON.stringify(PROTOCOL).includes('waymark-default'), 'the runtime default pacing is not part of this protocol');
});

test('review r6 §1: L0 is described as snapshot-on-request, not as a forced re-capture after each step', () => {
  const l0 = armById('L0').description;
  assert.doesNotMatch(l0, /each step|every step|after each/i);
  assert.match(l0, /asks/);
});

test('review r6 §1: every snapshot and read records whether a delta / conditional read could have hit, and why an asked one fell back', async () => {
  const page: FakePage = { document: 'doc-1', pages: 0, downloads: 0, replaced: new Set() };
  // L0 never asks: the rows still say when a delta would have hit.
  const l0 = execContext(armById('L0'), recordingBackend(recorder(), { page }));
  const pick = (o: Awaited<ReturnType<typeof executeTool>>['observation']) => o && [o.mode, o.eligible, o.would_mode, o.fallback_reason];
  assert.deepEqual(pick((await executeTool(l0, call('snapshot', {}))).observation), ['full', false, 'full', null]);
  assert.deepEqual(pick((await executeTool(l0, call('snapshot', {}))).observation), ['full', true, 'unchanged', null]);
  page.document = 'doc-2';
  assert.deepEqual(pick((await executeTool(l0, call('snapshot', {}))).observation), ['full', false, 'full', null]);
  // L1 asks; the fake runtime always answers in full, so each asked one says why it did not hit.
  const page1: FakePage = { document: 'doc-1', pages: 0, downloads: 0, replaced: new Set() };
  const l1 = execContext(armById('L1'), recordingBackend(recorder(), { page: page1 }));
  assert.deepEqual(pick((await executeTool(l1, call('snapshot', { since: 'last' }))).observation), ['full', false, 'full', 'no_previous']);
  assert.deepEqual(pick((await executeTool(l1, call('snapshot', { since: 'last' }))).observation), ['full', true, 'unchanged', 'runtime_full']);
  page1.document = 'doc-2';
  assert.deepEqual(pick((await executeTool(l1, call('snapshot', { since: 'last' }))).observation), ['full', false, 'full', 'document_changed']);
  assert.deepEqual(pick((await executeTool(l1, call('read', { ifNoneMatch: 'last' }))).observation), ['full', false, 'full', 'no_previous']);
  assert.deepEqual(pick((await executeTool(l1, call('read', { ifNoneMatch: 'last', offset: 10 }))).observation), ['full', false, 'full', 'other_range']);
});

test('review r6 §1: a library is frozen only from a source run that verifies as publishable now (a capture file alone freezes nothing)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-abl-r6-lib-'));
  mkdirSync(join(dir, 'captures'));
  writeFileSync(join(dir, 'captures', 'w0.jsonl'), JSON.stringify({ attempt_id: 'a-forged', cell: 'c-forged', verdict_id: 'v-unknown', task_id: 'form-onboarding', intent: 'Do it', actions: [{ tool: 'act', args: { kind: 'click', role: 'button', name: 'Submit for approval' }, ok: true }] }) + '\n');
  assert.throws(() => libraryFromRun(dir, join(dir, 'lib.json')), /does not verify as publishable/);
  assert.equal(existsSync(join(dir, 'lib.json')), false);
});
