import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { validateRunConfig } from '../config.js';
import { runControls } from '../controls.js';
import { readRows } from '../ledger.js';
import { writePlan } from '../plan.js';
import { runWorker } from '../session.js';
import { summarizeRun } from '../summarize.js';

/**
 * Review r6 §1.4 / §7.2: background controls are keyed by attempt, timeline, kind and policy; each runs from its own
 * lease of the attempt's initial state on the attempt's own timeline; a second run adds nothing; rows appended after the
 * controls seal never reach a formal summary.
 */

const prices = join(import.meta.dirname, '..', 'prices', 'scripted-test.json');

test('real browser: three background controls per recorded attempt, on its timeline, resumable and sealed', async () => {
  const runDir = join(mkdtempSync(join(tmpdir(), 'wm-abl-controls-')), 'run');
  writePlan(runDir, { study: 'controls', release: 'fixture-1', benchmark: 'fixture', tasks: [{ id: 'form-onboarding' }, { id: 'contact-edit' }, { id: 'order-lookup' }], arms: ['L0'], reps: 1, models: ['scripted'], seed: 'c' });
  const config = validateRunConfig({ executor: 'browser', providers: { scripted: { kind: 'scripted' } }, prices });
  await runWorker(runDir, config, { worker: 0, workers: 1 });
  const rows = await runControls(runDir, config);
  assert.equal(rows, 9, 'three attempts x three kinds');
  const controls = readRows<Record<string, any>>(join(runDir, 'controls.jsonl')).rows;
  const attempts = [...new Set(controls.map(r => r.attempt_id))];
  assert.equal(attempts.length, 3);
  for (const attempt of attempts) {
    const get = (kind: string) => controls.find(r => r.attempt_id === attempt && r.kind === kind)!;
    assert.deepEqual(['no-action', 'snapshot-only', 'scripted-human'].map(k => get(k).timeline_sha256 === get('no-action').timeline_sha256), [true, true, true], 'one timeline per attempt');
    assert.equal(get('no-action').attributes_ref, 0);
    assert.deepEqual([get('snapshot-only').attributes_ref, get('snapshot-only').attributes_all], [0, 0], 'observing alone writes nothing into the page (runtime #103)');
    assert.equal(get('scripted-human').attributes_ref, 0);
    assert.equal(get('scripted-human').comparable, true, get('scripted-human').not_comparable);
    assert.equal(get('scripted-human').final_sha256, get('scripted-human').attempt_final_sha256, 'the human control reached the attempt\'s end state');
    assert.equal(get('scripted-human').target_offsets.length, get('scripted-human').actual_offsets.length);
    for (const kind of ['no-action', 'snapshot-only', 'scripted-human']) assert.deepEqual(get(kind).frames_uncovered, []);
  }
  const summary = summarizeRun(runDir);
  assert.deepEqual([summary.gate.formal, summary.controls.length], [true, 9]);
  assert.equal(await runControls(runDir, config), 0, 'a second run adds nothing: every key is done');
  assert.equal(readRows(join(runDir, 'controls.jsonl')).rows.length, 9);
  appendFileSync(join(runDir, 'controls.jsonl'), JSON.stringify({ ...controls[0], attributes_all: 9999 }) + '\n');
  const tampered = summarizeRun(runDir);
  assert.equal(tampered.gate.formal, false, 'a control row after the seal blocks the formal summary');
  assert.ok(!tampered.controls.some(c => c.attributes_all === 9999));
});
