import assert from 'node:assert/strict';
import test from 'node:test';
import type { AuditEvent } from '../src/audit/AuditLog.js';
import type { BatchResult, BatchStep } from '../src/browser/Batch.js';
import type { RefInfo, SnapshotResult } from '../src/core/options.js';
import { alignPair, lineUp } from '../src/browser/scripts/align.js';
import { induce } from '../src/browser/scripts/induce.js';
import { bindInputs, inputsOf, otherScreen, stateAfter, verdictOf } from '../src/browser/scripts/replay.js';
import { textTemplate, urlCheck, urlTemplate, writeUrl, type Varying } from '../src/browser/scripts/template.js';
import { shownChoice, splitRepeats, traceRun, type LedgerPort, type TracedRun, type TracedStep } from '../src/browser/scripts/trace.js';

// #147: the rules of induction, without a browser. tests/script_induction.test.ts runs them against a site.

const shape = (texts: string[]) => textTemplate(texts)?.map(part => typeof part === 'string' ? part : part.values);
test('texts of the same form keep what they share', () => {
  assert.deepEqual(shape(['Order 1001', 'Order 1002']), ['Order ', ['1001', '1002']]);
  assert.deepEqual(shape(['Edit Alice Chen', 'Edit Bob Li']), ['Edit ', ['Alice Chen', 'Bob Li']]);
  assert.deepEqual(shape(['Edit Alice Chen now', 'Edit Bob now']), ['Edit ', ['Alice Chen', 'Bob'], ' now']);
  assert.deepEqual(shape(['查看订单1001详情', '查看订单88详情']), ['查看订单', ['1001', '88'], '详情']);
  assert.deepEqual(shape(['Save', 'Save']), ['Save']);
  assert.equal(shape(['Save', 'Cancel']), undefined);
  assert.equal(shape(['A - 1', 'B - 2']), undefined, 'a dash is not something in common');
  assert.equal(textTemplate(['Order 1', 'Order 2'])!.map(part => typeof part === 'string' ? '' : part.hint).join(''), 'order');
});

test('addresses of the same form keep the path they share and the keys that all have', () => {
  const name = (part: Varying) => part.hint;
  const form = urlTemplate(['http://a.test/shop/orders/17?tab=open&utm=x', 'http://a.test/shop/orders/a%20b?tab=open'])!;
  assert.equal(writeUrl(form, name), 'http://a.test/shop/orders/{{orders}}?tab=open');
  assert.equal(form.loose, false);
  assert.equal(writeUrl(urlTemplate(['http://a.test/s?q=one', 'http://a.test/s?q=two'])!, name), 'http://a.test/s?q={{q}}');
  assert.equal(writeUrl(urlTemplate(['http://a.test/#/orders/1', 'http://a.test/#/orders/2'])!, name), 'http://a.test/#/orders/{{orders}}');
  // The ledger has masked it: nobody can repeat what it was.
  assert.equal(writeUrl(urlTemplate(['http://a.test/s?token=***'])!, name), 'http://a.test/s?token={{token}}');
  assert.equal(urlTemplate(['http://a.test/x', 'http://b.test/x']), undefined);
  assert.equal(urlTemplate(['http://a.test/', 'http://a.test/orders']), undefined);
  assert.equal(urlTemplate(['http://a.test/login', 'http://a.test/orders'])!.loose, true);
  const check = urlCheck(form, () => undefined), regex = new RegExp(check.slice(1, -1));
  assert.ok(regex.test('http://a.test/shop/orders/99?tab=closed') && !regex.test('http://a.test/shop/orders/99/edit') && !regex.test('http://a.test/shop/login'));
});

const click = (name: string, role = 'button', at = 0): TracedStep => ({ kind: 'click', at, takesValue: false, rest: {}, target: { role, name }, control: role });
const fill = (name: string, at = 0): TracedStep => ({ kind: 'fill', at, takesValue: true, rest: {}, target: { role: 'textbox', name }, control: 'text' });
const go = (url: string, at = 0): TracedStep => ({ kind: 'navigate', url, at, takesValue: false, rest: {} });
const run = (session: string, ...steps: TracedStep[]): TracedRun => ({ session, steps: steps.map((step, at) => ({ ...step, at })), events: steps.map((_, i) => ({ id: `${session}${i}`, action: 'click', status: 'success', timestamp: '', session, sequence: i }) as AuditEvent) });
const none: LedgerPort = { read: async () => [], storedSnapshot: () => undefined };
const words = (line: ReturnType<typeof lineUp>) => line.columns.map(column => { const step = column.steps.find(Boolean)!; return `${step.kind} ${step.target?.name ?? step.url}${column.everywhere ? '' : '?'}`; });

test('steps are matched by what was done to what, not by their place', () => {
  const a = [go('http://a.test/'), click('Menu'), fill('Name'), click('Save')], b = [click('Close banner'), go('http://a.test/'), fill('Name'), fill('Name'), click('Save')];
  const { match } = alignPair(a, b);
  assert.deepEqual([match[0], match[1], match[3]], [1, -1, 4]);
  assert.ok([2, 3].includes(match[2]), 'either try of the field');
  assert.deepEqual(alignPair([click('Save')], [click('Cancel')]).match, [-1], 'two commands are never the same step');
  assert.deepEqual(alignPair([click('Alice', 'link')], [click('Bob', 'link')]).match, [0], 'which link it was may be what the run was about');
});

test('fields in another order are the same fields, one that a run left out may be left out, and a second try counts once', () => {
  const line = lineUp([run('a', fill('Name'), fill('City'), click('Save')), run('b', fill('City'), fill('Name'), fill('Note'), click('Save')), run('c', fill('City'), fill('Name'), fill('City'), click('Save'))]);
  assert.deepEqual([...words(line)].sort(), ['click Save', 'fill City', 'fill Name', 'fill Note?'].sort());
  assert.equal(words(line).at(-1), 'click Save');
});

test('what varies together is one input, and steps in only some runs are named as left out', () => {
  const made = induce([run('a', go('http://a.test/orders'), click('Order 7', 'link'), go('http://a.test/orders/7/edit'), click('Save')), run('b', go('http://a.test/orders'), click('Help'), click('Order 12', 'link'), go('http://a.test/orders/12/edit'), click('Save'))], none);
  assert.deepEqual(made.inputs.map(input => input.name), ['order']);
  assert.deepEqual(made.steps.map(step => step.find?.name ?? step.url), ['http://a.test/orders', 'Order {{order}}', 'http://a.test/orders/{{order}}/edit', 'Save']);
  assert.deepEqual(made.dropped, ['b: click button "Help" (not in every run)']);
  assert.equal(made.end, undefined, 'nothing in these runs shows success');
  assert.throws(() => induce([run('a', click('Save')), run('b', click('Delete'))], none), /no step in common/);
  const long = (session: string) => run(session, ...Array.from({ length: 26 }, (_, i) => click(`Step number ${String.fromCharCode(65 + i)}`)));
  assert.equal(induce([long('a'), long('b')], none).steps.length, 26, 'a script holds as many steps as the task has (#220)');
});

const event = (action: string, over: Partial<AuditEvent>): AuditEvent => ({ id: Math.random().toString(36), sequence: 1, timestamp: '', session: 's', status: 'success', pageId: 1, action, ...over });
const snapshots = new Map<string, SnapshotResult>();
const ref = (name: string, role: string, name_: string, state = ''): RefInfo => ({ ref: name, role, name: name_, snapshotId: '', line: `[ref=${name}] ${role} ${JSON.stringify(name_)}${state}` });
const ledger: LedgerPort = { read: async () => [], storedSnapshot: id => snapshots.get(id) };
const place = { url: 'http://a.test/form', title: 'Form' };

test('an element is named by the role that a query asks for, and by its number among twins', () => {
  snapshots.set('s1', { id: 's1', pageId: 1, ...place, text: '', hash: '', refs: { e1: ref('e1', 'a', 'Details'), e2: ref('e2', 'button', 'Edit'), e3: ref('e3', 'button', 'Edit'), e4: ref('e4', 'select', 'Plan', ' selected="Free" options=["Free","Team"]'), e5: ref('e5', 'password', 'Password', ' filled'), e6: ref('e6', 'clickable', 'Show more') } });
  snapshots.set('s2', { ...snapshots.get('s1')!, id: 's2', refs: { ...snapshots.get('s1')!.refs, e4: ref('e4', 'select', 'Plan', ' selected="Team" options=["Free","Team"]') } });
  const on = (id: string) => ({ target: { ref: id }, basisSnapshotId: 's1', before: place, after: place });
  const traced = traceRun('s', [event('click', on('e1')), event('click', on('e3')), event('select', { ...on('e4'), target: { ref: 'e4', valueLength: 4 } }), event('fill', { ...on('e5'), target: { fields: [{ ref: 'e5', valueLength: 9 }] } }), event('click', on('e6')), event('click', on('e9')), event('snapshot', { basisSnapshotId: 's2', after: place })], ledger);
  assert.deepEqual(traced.steps.map(step => step.target), [{ role: 'link', name: 'Details' }, { role: 'button', name: 'Edit', nth: 1 }, { role: 'combobox', name: 'Plan' }, { role: 'textbox', name: 'Password' }, { text: 'Show more' }, undefined]);
  assert.equal(traced.steps[2].constant, 'Team', 'what a later snapshot shows of the choice');
  assert.match(traced.steps[5].unusable!, /no snapshot that names/);
  const made = induce([traced], ledger);
  assert.deepEqual(made.inputs, [{ name: 'password', kind: 'secret', required: true, label: 'Password' }]);
  assert.equal(shownChoice('[ref=e1] checkbox "I am checked" unchecked'), 'false');
  assert.equal(shownChoice('[ref=e1] text "Name" filled'), undefined);
});

test('one session that did a task twice holds two runs, and what failed is no run', () => {
  const visit = (n: number, done = true) => [event('navigate', { target: { action: 'url', url: `http://a.test/orders/${n}` }, after: { url: `http://a.test/orders/${n}`, title: '' } }), event('click', { target: { find: { role: 'button', name: done ? 'Send' : 'Menu' } }, before: { url: `http://a.test/orders/${n}`, title: '' }, after: { url: `http://a.test/orders/${n}`, title: '' } })];
  assert.equal(splitRepeats('s', [...visit(1), ...visit(2)], ledger).length, 2);
  assert.equal(splitRepeats('s', [...visit(1, false), ...visit(1), ...visit(2)], ledger).length, 2);
  assert.equal(splitRepeats('s', visit(1), ledger).length, 1);
});

const script = { name: 'x', inputs: [{ name: 'id', kind: 'text' as const, required: true }, { name: 'note', kind: 'text' as const, required: false }], end: { url: '/^http:\\/\\/a\\.test\\/o\\/{{id}}$/' },
  steps: [{ kind: 'navigate', url: 'http://a.test/o/{{id}}' }, { kind: 'fill', selector: '#n', value: '{{note}}' }, { kind: 'click', text: 'Open {{id}} {{other}}' }] as BatchStep[] };
test('values are put where they belong, once, in the form the place needs', () => {
  const bound = bindInputs(script, { id: 'a/b {{note}}$&' });
  assert.equal(bound.steps[0].url, `http://a.test/o/${encodeURIComponent('a/b {{note}}$&')}`);
  assert.deepEqual(bound.from, [0, 2], 'the step of an input that was left out is left out');
  assert.equal(bound.steps[1].text, 'Open a/b {{note}}$& {{other}}', 'a value is not read again, and other braces are text');
  const check = new RegExp(bound.end!.url!.slice(1, -1));
  assert.ok(check.test(bound.steps[0].url!) && !check.test('http://a.test/o/a'));
  assert.deepEqual(inputsOf([{ kind: 'select', selector: '#k', value: '{{kind}}' }, { kind: 'fill', selector: '#n', value: '{{姓名}}' }]), [{ name: 'kind', kind: 'choice', required: true }, { name: '姓名', kind: 'text', required: true }]);
});

const result = (step: Partial<BatchResult['steps'][number]>, elapsedMs = 100): BatchResult => ({ ok: false, batchId: 'b', completed: 0, total: 1, elapsedMs, tokensSavedEst: 0, pauses: { sampledMs: 0, sleptMs: 0 }, steps: [{ step: 0, kind: 'click', ok: false, ...step }] });
test('only the page can make a script suspect; a person, a limit or the connection cannot', () => {
  for (const code of ['TARGET_NOT_FOUND', 'AMBIGUOUS_TARGET']) assert.equal(verdictOf(result({ code }), undefined, 30_000), 'diverged', code);
  assert.equal(verdictOf(result({ outcome: 'failed' }), undefined, 30_000), 'diverged');
  assert.equal(verdictOf(result({ code: 'TIMEOUT' }), undefined, 30_000), 'diverged');
  for (const code of ['PAUSED', 'HUMAN_TAKEOVER', 'CONFIRM_DENIED', 'CONNECTION_LOST', 'NAVIGATION_FAILED', 'ACCESS_DENIED']) assert.equal(verdictOf(result({ code }), undefined, 30_000), 'interrupted', code);
  assert.equal(verdictOf(result({ code: 'TIMEOUT' }, 30_000), undefined, 30_000), 'interrupted');
  assert.equal(verdictOf(result({ code: 'TIMEOUT', dispatched: 'unknown' }), undefined, 30_000), 'interrupted');
  assert.equal(verdictOf(result({ challenge: { status: 'human_required' } as never }), undefined, 30_000), 'interrupted');
  assert.deepEqual((['unknown', 'draft', 'validated', 'suspect'] as const).map(state => [stateAfter(state, 'interrupted'), stateAfter(state, 'diverged'), stateAfter(state, 'reached'), stateAfter(state, 'carried_out')]), [
    ['unknown', 'suspect', 'validated', 'unknown'], ['draft', 'suspect', 'validated', 'draft'], ['validated', 'suspect', 'validated', 'validated'], ['suspect', 'suspect', 'validated', 'draft']
  ]);
  assert.equal(otherScreen({ width: 1280, height: 720, pointer: 'fine' }, { width: 1200, height: 700, pointer: 'fine' }), undefined);
  assert.match(otherScreen({ width: 1280, height: 720, pointer: 'fine' }, { width: 390, height: 844, pointer: 'coarse' })!, /390x844 with a coarse pointer/);
});
