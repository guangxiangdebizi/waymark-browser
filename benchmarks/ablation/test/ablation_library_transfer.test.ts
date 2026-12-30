import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FIXTURE_FAMILIES, FIXTURE_INSTANCES } from '../adapters/fixtureInstances.js';
import { armById } from '../arms.js';
import { freezeLibrary, libraryRecord, LibraryView, loadLibrary, stepsFromCapture, type ScriptEntry, type TransferCheck } from '../library.js';
import { induce, type InducedFrom } from '../libraryInduce.js';
import { scriptFor } from '../providers/scriptedPolicy.js';
import { replayGap } from '../replayAdmission.js';
import { instanceOf } from '../taskInstances.js';
import { executeTool } from '../toolExec.js';
import { call, execContext, payload, recorder, recordingBackend } from './ablation_support.js';

/**
 * Issue #147, without a browser: what is learned from several instances and what is refused, how a script takes values,
 * what an entry may claim, and which cells of a replay arm may count. The runs themselves are in
 * ablation_e2e_transfer.test.ts.
 */

const contact = FIXTURE_FAMILIES.find(f => f.family === 'contact-phone')!;
const source = (i: number, change: (steps: InducedFrom['steps'][number][], v: Readonly<Record<string, string>>) => void = () => undefined): InducedFrom => {
  const v = contact.instances[i], steps: InducedFrom['steps'][number][] = [
    { kind: 'click', role: 'link', name: `Edit ${v.name}, ${v.city}`, expect: { url: '/edit' } },
    { kind: 'fill', role: 'textbox', name: 'Phone', value: v.phone },
    { kind: 'click', role: 'button', name: 'Save changes', expect: { text: 'Saved', timeoutMs: 3000 } }
  ];
  change(steps, v);
  return { intent: FIXTURE_INSTANCES.find(t => t.id === `contact-phone-${i + 1}`)!.intent, inputs: v, steps };
};
const three = (change?: Parameters<typeof source>[1]) => [0, 1, 2].map(i => source(i, change));
const refusal = (sources: InducedFrom[]) => { const got = induce(sources); assert.ok('reason' in got, JSON.stringify(got)); return got.reason; };

test('learning: what differs between three instances becomes an input only when the task text explains it', () => {
  const got = induce(three());
  assert.ok(!('reason' in got), JSON.stringify(got));
  assert.deepEqual(got.inputs, ['city', 'name', 'phone']);
  assert.deepEqual(got.steps, [
    { kind: 'click', role: 'link', name: 'Edit {{name}}, {{city}}', expect: { url: '/edit' } },
    { kind: 'fill', role: 'textbox', name: 'Phone', value: '{{phone}}' },
    { kind: 'click', role: 'button', name: 'Save changes', expect: { text: 'Saved', timeoutMs: 3000 } }
  ]);
  assert.equal(got.description, contact.intent);
});

test('learning refuses: too few sources, another shape, an unexplained difference, inputs nobody can tell apart or no step uses', () => {
  assert.match(refusal(three().slice(0, 2)), /2 verified source\(s\), 3 are needed/);
  assert.match(refusal([source(0), source(1), source(2, s => { s.push({ kind: 'press', key: 'Escape' }); })]), /do not take the same steps \(3, 3, 4 of them\)/);
  assert.match(refusal([source(0), source(1), source(2, s => { s[1] = { kind: 'type', role: 'textbox', name: 'Phone', value: '+351 21 700 3303' }; })]), /step 1: kind differs/);
  assert.match(refusal([source(0), source(1), source(2, s => { delete (s[2] as Record<string, unknown>).expect; })]), /step 2: the sources give different fields/);
  assert.match(refusal(three((s, v) => { s[0] = { kind: 'click', role: 'link', name: `Details for order SO-${v.phone.slice(-4)}` }; })), /step 0: name differs between the sources in a way their inputs do not explain/);
  assert.match(refusal(three((s, v) => { s[0] = { kind: 'click', selector: `a[aria-label="Edit ${v.name}, ${v.city}"]` }; })), /a selector that differs/);
  assert.match(refusal(three((s, v) => { s[0] = { kind: 'click', role: 'link', name: `Edit ${v.name}` }; })), /no step uses the input\(s\) city/, 'it would hit the wrong one of two people with the same name');
  const twice = three(); twice[1] = { ...twice[1], inputs: { ...twice[1].inputs, city: 'Hamburg' } };
  assert.match(refusal(twice), /input city has the same value in two sources/);
  const inside = three(); inside[0] = { ...inside[0], inputs: { ...inside[0].inputs, city: 'Weber' } };
  assert.match(refusal(inside), /input city is part of another input's value/);
  assert.match(refusal([source(0), source(1), { ...source(2), intent: 'Do something else' }]), /task texts differ in more than their inputs/);
  // A number the sources do not share is a difference too, however small.
  assert.match(refusal([source(0), source(1), source(2, s => { s[0] = { ...s[0], nth: 1 }; })]), /different fields/);
});

test('a captured address of the attempt\'s own entry is kept as a path; a value that looks like an input is not learned', () => {
  const row = { attempt_id: 'a', cell: 'c', task_id: 't', intent: 'i', origins: ['http://127.0.0.1:5001'], actions: [{ tool: 'navigate', args: { url: 'http://127.0.0.1:5001/f/books' }, ok: true }, { tool: 'act', args: { kind: 'click', role: 'link', name: 'Hot', expect: { url: 'http://127.0.0.1:5001/f/books/hot' } }, ok: true }] };
  assert.deepEqual(stepsFromCapture(row).steps, [{ kind: 'navigate', url: '/f/books' }, { kind: 'click', role: 'link', name: 'Hot', expect: { url: '/f/books/hot' } }]);
  assert.match(stepsFromCapture({ ...row, actions: [{ tool: 'act', args: { kind: 'fill', role: 'textbox', name: 'Bio', value: 'I am {{name}}' }, ok: true }] }).reason!, /looks like an input/);
});

const learned = induce(three()) as Exclude<ReturnType<typeof induce>, { reason: string }>;
const at = (task: string) => ({ run: 'r', cell: `s/r/fixture/${task}/0/0/m/L2`, benchmark: 'fixture', task_id: task, attempt_id: `a-${task}`, verdict_id: `v-${task}` });
const tried = (result: TransferCheck['result'], task = 'contact-phone-4'): TransferCheck => ({ ...at(task), result, reason: result === 'transferred' ? null : 'because' });
const entry = (patch: Partial<ScriptEntry> = {}): ScriptEntry => ({ name: 'contact-phone', family: 'contact-phone', ...learned, sources: [1, 2, 3].map(i => at(`contact-phone-${i}`)), validity: 'connectivity-only', transfer: [], ...patch });
const file = () => join(mkdtempSync(join(tmpdir(), 'wm-abl-library-')), 'library.json');

test('an entry claims what its evidence says, in both directions; a library is as good as its weakest usable script', () => {
  assert.throws(() => freezeLibrary([entry({ validity: 'held-out-transfer' })], file()), /says held-out-transfer; its evidence \(0 transferred, 0 failed, 3 input\(s\)\) says connectivity-only/);
  assert.throws(() => freezeLibrary([entry({ validity: 'held-out-transfer', transfer: [tried('transferred'), tried('failed', 'contact-phone-5')] })], file()), /says transfer-failed/, 'one failure is enough');
  assert.throws(() => freezeLibrary([entry({ inputs: ['name', 'city'] })], file()), /use phone undeclared input/);
  assert.throws(() => freezeLibrary([entry({ inputs: ['name', 'city', 'phone', 'email'] })], file()), /leave email unused/);
  const own: ScriptEntry = { name: 'task-a', family: null, description: 'Do a', inputs: [], steps: [{ kind: 'click', role: 'button', name: 'Go' }], sources: [at('form-onboarding')], validity: 'connectivity-only', transfer: [] };
  const good = entry({ validity: 'held-out-transfer', transfer: [tried('transferred'), tried('not_tried', 'contact-phone-2')] }), bad = entry({ name: 'worse', validity: 'transfer-failed', transfer: [tried('failed')] });
  const validity = (...entries: ScriptEntry[]) => freezeLibrary(entries, file()).file.validity;
  assert.deepEqual([validity(good), validity(good, bad), validity(good, own), validity(bad), validity()], ['held-out-transfer', 'held-out-transfer', 'connectivity-only', 'no-scripts', 'no-scripts']);

  const frozen = freezeLibrary([good, bad], file()), text = readFileSync(frozen.path, 'utf8');
  assert.deepEqual(LibraryView.of(loadLibrary(frozen.path)).list().map(s => s.name), ['contact-phone'], 'a script that failed on held-out values is never offered');
  assert.deepEqual(libraryRecord(frozen), { sha256: frozen.sha256, path: frozen.path, validity: 'held-out-transfer', scripts: { 'contact-phone': 'held-out-transfer', worse: 'transfer-failed' }, learned_on: [1, 2, 3, 4].map(i => `fixture/contact-phone-${i}`) });
  const forged = join(mkdtempSync(join(tmpdir(), 'wm-abl-library-')), 'forged.json');
  writeFileSync(forged, text.replace('"validity": "transfer-failed"', '"validity": "connectivity-only"'));
  assert.throws(() => loadLibrary(forged), /its evidence .* says transfer-failed/);
  writeFileSync(forged, text.replace('wm-ablation-library/2', 'wm-ablation-library/1'));
  assert.throws(() => loadLibrary(forged), /freeze it again/);
});

test('replay with values: the model gives one for each input, they go into the steps as they are, and never into the ledger summary', async () => {
  const rec = recorder(), library = LibraryView.of(freezeLibrary([entry()], file()));
  const run = (params?: unknown) => executeTool(execContext(armById('L3'), recordingBackend(rec), { library }), call('replay', { action: 'run', name: 'contact-phone', ...(params === undefined ? {} : { params }) }));
  const list = payload<{ scripts: Array<Record<string, unknown>> }>((await executeTool(execContext(armById('L3'), recordingBackend(rec), { library }), call('replay', { action: 'list' }))).content);
  assert.deepEqual(list.scripts, [{ name: 'contact-phone', description: contact.intent, inputs: ['city', 'name', 'phone'], steps: 3 }]);
  for (const [params, why] of [[undefined, /params lacks city, name, phone/], [{ city: 'Berlin', name: 'Lena Ortiz' }, /params lacks phone/], [{ city: 'Berlin', name: 'Lena Ortiz', phone: '1', note: 'x' }, /note is no input of it/], [{ city: 1 }, /a string for each input/], ['x', /a string for each input/]] as const) {
    const out = await run(params);
    assert.deepEqual([out.ok, out.refused, out.dispatched, out.errorCode], [false, true, 0, 'USAGE']);
    assert.match(out.content, why);
  }
  assert.equal(rec.acts.length, 0, 'a refused run reaches nothing');
  const out = await run({ city: 'Berlin', name: 'Lena Ortiz', phone: '{{city}}$&' });
  assert.deepEqual([out.ok, out.dispatched], [true, 3], out.content);
  assert.deepEqual(rec.acts.map(a => a.name ?? a.value), ['Edit Lena Ortiz, Berlin', 'Phone', 'Save changes']);
  assert.equal(rec.acts[1].value, '{{city}}$&', 'a value is data: it is not read for inputs or patterns again');
  assert.deepEqual(out.argsSummary, { action: 'run', script: 'contact-phone', params: ['city', 'name', 'phone'] });
});

test('the scripted reader takes the inputs from the task text by the description, as a model has to', () => {
  const scripts = [{ name: 'other', description: 'Do a' }, { name: 'contact-phone', description: contact.intent }];
  for (const [i, values] of contact.instances.entries()) assert.deepEqual(scriptFor(scripts, FIXTURE_INSTANCES.find(t => t.id === `contact-phone-${i + 1}`)!.intent), { name: 'contact-phone', params: { ...values } });
  assert.deepEqual(scriptFor(scripts, 'Do a'), { name: 'other' });
  assert.equal(scriptFor(scripts, 'Do b'), undefined);
});

test('instances: the benchmark\'s own templates, by text and not by number; the pilot templates have values to hold out', () => {
  assert.equal(instanceOf('fixture', 'form-onboarding'), null);
  assert.deepEqual(instanceOf('fixture', 'contact-phone-4'), { family: 'contact-phone', inputs: contact.instances[3] });
  const bios = [399, 400, 401, 402, 403].map(id => instanceOf('webarena', String(id))!);
  assert.deepEqual([new Set(bios.map(b => b.family)).size, new Set(bios.map(b => b.inputs.content)).size], [1, 5]);
  assert.notEqual(instanceOf('webarena', '595')!.family, bios[0].family);
});

test('which replay cells may count: transfer shown, not learned on this task, and never on the benchmark being measured', () => {
  const l3 = (library: object | null, task_id = 'contact-phone-5', benchmark = 'fixture') => replayGap({ library }, { benchmark, task_id, arm: 'L3' });
  const shown = { validity: 'held-out-transfer', learned_on: ['fixture/contact-phone-1', 'fixture/contact-phone-4'] };
  assert.equal(l3(shown), null);
  assert.equal(replayGap({ library: null }, { benchmark: 'fixture', task_id: 'x', arm: 'L2' }), null, 'only a replay arm is asked');
  assert.match(l3(null)!, /does not say/);
  assert.match(l3({ ...shown, validity: 'connectivity-only' })!, /never shown to transfer/);
  assert.match(l3(shown, 'contact-phone-4')!, /this very task/);
  assert.equal(l3(shown, '399', 'webarena'), null, 'learned on the study\'s own site, measured on the benchmark');
  assert.match(l3({ validity: 'held-out-transfer', learned_on: ['webarena/400'] }, '399', 'webarena')!, /learned on tasks of webarena/);
  assert.equal(l3({ validity: 'no-scripts', learned_on: [] }, '399', 'webarena'), null);
});
