import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { validateRunConfig } from '../config.js';
import { ledgerPath, readRows, shardDir } from '../ledger.js';
import { freezeLibrary, loadLibrary, type FrozenLibrary, type LibraryFile } from '../library.js';
import { libraryFromRun, validateTransfer } from '../libraryFreeze.js';
import { parseCellKey, writePlan } from '../plan.js';
import { runWorker } from '../session.js';
import { summarizeRun } from '../summarize.js';
import type { ArmId, VerdictRow } from '../types.js';
import { verifyLedger } from '../verifyLedger.js';

/**
 * Issue #147, L3 from learning to a figure that may count, with the scripted provider in a real browser on the fixture:
 * three verified L2 attempts per family are the sources, one ordinary L3 run on instances with other values is the
 * proof, the verifier is the same throughout, and the library that comes out is used on yet other values. A family
 * whose steps depend on something read from the page teaches nothing, and a script that only repeats a source's value
 * is found out by the same check.
 */

const prices = join(import.meta.dirname, '..', 'prices', 'scripted-test.json');
const dir = mkdtempSync(join(tmpdir(), 'wm-abl-e2e-transfer-'));

async function run(name: string, tasks: string[], arms: ArmId[], library?: FrozenLibrary, extra: object = {}): Promise<string> {
  const path = join(dir, name);
  writePlan(path, { study: name, release: 'fixture-1', benchmark: 'fixture', tasks: tasks.map(id => ({ id })), arms, reps: 1, models: ['scripted'], seed: name });
  const report = await runWorker(path, validateRunConfig({ executor: 'browser', adapter: 'fixture', providers: { scripted: { kind: 'scripted' } }, prices, ...extra, ...(library ? { library: library.path } : {}) } as never), { worker: 0, workers: 1 });
  assert.equal(report.sealed, tasks.length * arms.length);
  assert.deepEqual(verifyLedger(path, 'publishable').problems, []);
  return path;
}
const verdicts = (path: string) => new Map(readRows<VerdictRow>(ledgerPath(shardDir(path, 0), 'verdicts')).rows.map(v => { const c = parseCellKey(v.cell); return [`${c.task_id} ${c.arm}`, v]; }));

test('real browser: learned on three instances, proven on a fourth, counted on a fifth; what does not transfer is found out', { timeout: 1_200_000 }, async () => {
  const sources = await run('learn', ['onboarding', 'contact-phone', 'order-tracking'].flatMap(f => [1, 2, 3].map(i => `${f}-${i}`)), ['L2'], undefined, { capture: true });
  const { library: candidates, checks } = libraryFromRun(sources, join(dir, 'candidates.json'));
  assert.deepEqual(checks.filter(c => !c.ok), []);
  assert.deepEqual(candidates.file.entries.map(e => [e.name, e.validity, e.inputs, e.sources.map(s => s.task_id).sort()]).sort(), [
    ['contact-phone', 'connectivity-only', ['city', 'name', 'phone'], ['contact-phone-1', 'contact-phone-2', 'contact-phone-3']],
    ['onboarding', 'connectivity-only', ['department', 'email', 'full_name', 'start_date'], ['onboarding-1', 'onboarding-2', 'onboarding-3']]
  ]);
  assert.deepEqual(candidates.file.refused.map(r => r.family), ['order-tracking']);
  assert.match(candidates.file.refused[0].reason, /differs between the sources in a way their inputs do not explain/, 'the order number is read from the page, no task text has it');

  // The proof: an L3 run with the candidates on instances whose values no source had; two people there share a name.
  const heldOut = await run('hold-out', ['onboarding-4', 'contact-phone-4', 'contact-phone-2'], ['L3'], candidates);
  const library = validateTransfer(candidates.path, heldOut, join(dir, 'library.json'));
  const entry = (l: FrozenLibrary, name: string) => l.file.entries.find(e => e.name === name)!;
  assert.deepEqual([library.file.validity, library.file.candidates_sha256], ['held-out-transfer', candidates.sha256]);
  const evidence = entry(library, 'contact-phone').transfer.map(t => [t.task_id, t.result]).sort();
  assert.deepEqual(evidence, [['contact-phone-2', 'not_tried'], ['contact-phone-4', 'transferred']], 'an instance the script was learned on proves nothing');
  const proof = entry(library, 'contact-phone').transfer.find(t => t.result === 'transferred')!, judged = verdicts(heldOut).get('contact-phone-4 L3')!;
  assert.deepEqual([proof.attempt_id, proof.verdict_id, proof.index_sha256, proof.verifier_version], [judged.attempt_id, judged.verdict_id, judged.index_sha256, judged.verifier_version]);
  assert.ok(entry(library, 'contact-phone').sources.every(s => s.verifier_version === judged.verifier_version), 'judged by the verifier that judged the sources');
  assert.throws(() => validateTransfer(candidates.path, sources, join(dir, 'no.json')), /used library none, not these candidates/);
  assert.throws(() => validateTransfer(library.path, heldOut, join(dir, 'no.json')), /was tried already/);

  // Used on other values again, by an executor in its own process, which is sent the scripts and nothing about them:
  // the arm's figures may count, and say what they stand on.
  const main = await run('main', ['onboarding-5', 'contact-phone-5'], ['L2', 'L3'], library, { isolation: { launcher: 'process' } }), summary = summarizeRun(main);
  assert.ok([...verdicts(main).values()].every(v => v.success));
  const calls = readRows<{ type: string; cell: string; tool: string; args: { action?: string }; ok: boolean; dispatched_atomic: number }>(ledgerPath(shardDir(main, 0), 'actions')).rows.filter(r => r.type === 'call' && parseCellKey(r.cell).arm === 'L3' && r.dispatched_atomic > 0);
  assert.deepEqual(calls.map(r => [r.tool, r.args.action, r.ok]), [['replay', 'run', true], ['replay', 'run', true]], 'the scripts did all of it');
  assert.ok(summary.labels.some(l => l.startsWith('L3 HELD-OUT TRANSFER')), summary.labels.join('\n'));
  const l3 = summary.groups.find(g => g.arm === 'L3')!;
  assert.deepEqual([summary.gate.formal, l3.replay_gap, l3.unit_cost.withheld], [true, null, null]);
  assert.match(l3.unit_cost.strict.XTS, /^\d+\.\d{9}$/);

  // A script that types a source's number whatever it is asked: right on that source, wrong anywhere else.
  const file = JSON.parse(readFileSync(candidates.path, 'utf8')) as LibraryFile, good = file.entries.find(e => e.name === 'contact-phone')!;
  const frozenValue = freezeLibrary([{ ...good, inputs: ['city', 'name'], steps: good.steps.map(s => (s.value === '{{phone}}' ? { ...s, value: '+49 40 700 1101' } : s)), description: good.description.replace('{{phone}}', '+49 30 700 4404') }], join(dir, 'frozen-value.json'));
  const wrong = await run('wrong', ['contact-phone-4'], ['L2', 'L3'], frozenValue);
  assert.deepEqual([verdicts(wrong).get('contact-phone-4 L3')!.business, verdicts(wrong).get('contact-phone-4 L2')!.business], ['failure', 'success']);
  const withheld = summarizeRun(wrong).groups;
  assert.match(withheld.find(g => g.arm === 'L3')!.unit_cost.withheld!, /never shown to transfer/, 'until it is proven, the arm has no formal figure');
  assert.equal(withheld.find(g => g.arm === 'L2')!.unit_cost.withheld, null, 'the other arm of the same run keeps its own');
  const failed = validateTransfer(frozenValue.path, wrong, join(dir, 'failed.json'));
  assert.deepEqual([failed.file.validity, failed.file.entries[0].validity, loadLibrary(failed.path).file.entries[0].transfer.map(t => t.result)], ['no-scripts', 'transfer-failed', ['failed']]);
  assert.match(failed.file.entries[0].transfer[0].reason!, /end state is not the task's: failed: field\.phone/);
});
