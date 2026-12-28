import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { DeclarativeScriptStore, executeScriptCommand } from '../src/browser/DeclarativeScripts.js';
import { askedQuery, mergeTargetQuery, type TargetQuery } from '../src/browser/perception/isolatedTarget.js';
import { buildSafeTarget } from '../src/browser/runtimeHelpers.js';

// #277: whatever way an act named its target is in the ledger, and a script made of it looks for the same element.

type Asked = Parameters<typeof buildSafeTarget>[0];
const facts = (role: string, accName: string, more = {}) => ({ found: true, tag: role, role, accName, stableName: accName, ...more });

test('every field of a query is in the ledger, however the act wrote it', () => {
  const query: Required<TargetQuery> = { selector: '#a', text: 'Amount', role: 'textbox', name: 'Amount', exact: false, frame: 2, nth: 0 };
  assert.deepEqual(Object.keys(mergeTargetQuery({})).sort(), Object.keys(query).sort());
  for (const asked of [query, { find: query }, { target: query }]) {
    assert.deepEqual(buildSafeTarget({ kind: 'click', ...asked } as Asked), { ...query, ref: undefined, key: undefined, direction: undefined, amount: undefined, offset: undefined, at: undefined });
  }
  assert.deepEqual(askedQuery({ role: 'button', name: 'Send', find: undefined }), { role: 'button', name: 'Send' });
});

test('a typed value is in the ledger by its length only, and so is what an editor is called by what was typed into it', () => {
  const fill = buildSafeTarget({ kind: 'fill', role: 'textbox', name: 'Amo', value: '701.5' }, facts('number', 'Amount', { tag: 'input', isEditable: true }));
  assert.deepEqual(fill, { role: 'textbox', name: 'Amo', element: { role: 'number', name: 'Amount' }, valueLength: 5 });
  const editor = { found: true, tag: 'div', role: 'div', isEditable: true, accName: 'Dear Ms Li, the secret is', stableName: '' };
  assert.doesNotMatch(JSON.stringify(buildSafeTarget({ kind: 'type', selector: '#body', value: 'more' }, editor)), /secret|more/);
  assert.deepEqual((buildSafeTarget({ kind: 'type', text: 'Message', value: 'more' }, { ...editor, stableName: 'Message' }) as { element: unknown }).element, { role: 'textbox', name: 'Message' });
  assert.equal(JSON.stringify(buildSafeTarget({ kind: 'fill', fields: [{ ref: 'e1', value: '701.5' }] })), '{"fields":[{"ref":"e1","valueLength":5}]}');
});

function ledger(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'wm-targets-')), audit = new AuditLog(folder), store = new DeclarativeScriptStore(folder);
  t.after(async () => { await audit.flush(); rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const who: Actor = { agent: 'desk', session: 'mine', source: 'declared', transport: 'mcp-http' };
  const work = (order: string, targets: Array<[string, unknown]>, basisSnapshotId?: string) => runAs(who, () => {
    const at = { url: `http://shop.test/orders/${order}`, title: '' };
    audit.record({ action: 'navigate', target: { action: 'url', url: at.url }, after: at, status: 'success', pageId: 1 });
    for (const [action, target] of targets) audit.record({ action, target, before: at, after: at, status: 'success', pageId: 1, ...(basisSnapshotId ? { basisSnapshotId } : {}) });
  });
  const runtime = { batch: async () => { throw new Error('nothing is run here'); }, tabs: async () => ({ id: 1 }), profileOf: async () => 'default' };
  return { audit, store, work, synthesize: () => runAs(who, () => executeScriptCommand(store, audit, runtime as never, { action: 'synthesize', name: 'refund' })) as Promise<any> };
}
const FORM: Array<[Asked, ReturnType<typeof facts>, string]> = [
  [{ kind: 'fill', role: 'textbox', name: 'Amount', value: '1' }, facts('number', 'Amount (yuan)', { tag: 'input', isEditable: true }), 'e1'],
  [{ kind: 'select', find: { role: 'combobox', name: 'Reason' }, value: 'Late' }, facts('select', 'Reason'), 'e2'],
  [{ kind: 'click', text: 'Send refund' }, facts('button', 'Send refund'), 'e3'],
];

test('the script of work by role and name, by find or by text is the one of the same work by ref', async t => {
  const byRef = ledger(t), byName = ledger(t);
  const refs = Object.fromEntries(FORM.map(([, { role, accName: name }, ref]) => [ref, { ref, role, name, snapshotId: 's1' }]));
  const { id } = byRef.audit.saveSnapshot({ id: 's1', pageId: 1, url: '', title: '', text: '', refs } as never);
  for (const order of ['1', '2', '3']) {
    byRef.work(order, FORM.map(([{ kind }, , ref]) => [kind, kind === 'fill' ? { fields: [{ ref, valueLength: 1 }] } : { ref }]), id);
    byName.work(order, FORM.map(([asked, element]) => [asked.kind, buildSafeTarget(asked, element)]));
  }
  const [one, other] = [await byRef.synthesize(), await byName.synthesize()];
  assert.deepEqual([other.steps, other.inputs, other.dropped], [one.steps, one.inputs, undefined]);
  assert.deepEqual(one.steps[1], { kind: 'fill', find: { role: 'textbox', name: 'Amount (yuan)', exact: true }, value: '{{amount_yuan}}' });
});

test('a selector and which of several are kept as they were asked for', async t => {
  const { work, synthesize } = ledger(t);
  for (const order of ['1', '2']) work(order, [['fill', buildSafeTarget({ kind: 'fill', selector: '#a', value: '1' }, facts('number', 'Amount'))], ['click', buildSafeTarget({ kind: 'click', role: 'button', name: 'Add', nth: 1, exact: false }, facts('button', 'Add one'))]]);
  const { steps } = await synthesize();
  assert.deepEqual(steps.slice(1), [{ kind: 'fill', selector: '#a', value: '{{a}}' }, { kind: 'click', find: { role: 'button', name: 'Add', exact: false, nth: 1 } }]);
});

test('a ledger that forgot what was aimed at leads to no script, and runs that are whole are used without the others', async t => {
  const { audit, work, synthesize, store } = ledger(t), who = (session: string): Actor => ({ agent: 'desk', session, source: 'declared', transport: 'mcp-http' });
  // As 0.36 wrote it down.
  for (const order of ['1', '2']) work(order, [['fill', {}], ['select', {}], ['click', {}]]);
  await assert.rejects(synthesize(), /No script can be made of this run: mine: a whole run \(the ledger does not say what it was aimed at: fill, select, click\).*Do the task once more/);
  assert.deepEqual(store.list(), []);
  const good = FORM.map(([asked, element]): [string, unknown] => [asked.kind, buildSafeTarget(asked, element)]);
  work('3', good); work('4', good);
  const made = await synthesize();
  assert.deepEqual([made.runs, made.dropped], [2, undefined]);
  assert.ok(made.steps.every((step: any) => step.kind === 'navigate' || step.find), JSON.stringify(made.steps));
  // Named by the caller, a run that cannot be used is named as well.
  runAs(who('old'), () => audit.record({ action: 'fill', target: {}, before: { url: 'http://shop.test/orders/5', title: '' }, after: { url: 'http://shop.test/orders/5', title: '' }, status: 'success', pageId: 1 }));
  const named = await runAs(who('mine'), () => executeScriptCommand(store, audit, {} as never, { action: 'synthesize', session: ['old', 'mine'] })) as any;
  assert.deepEqual([named.runs, named.dropped], [2, ['old: a whole run (the ledger does not say what it was aimed at: fill)']]);
});

test('a click on a point and a key for whatever has the focus need no target', async t => {
  const { work, synthesize } = ledger(t);
  for (const order of ['1', '2']) work(order, [['click', { at: { x: 5, y: 5 } }], ['press', { key: 'Enter' }]]);
  assert.deepEqual((await synthesize()).steps.slice(1), [{ kind: 'click', at: { x: 5, y: 5 } }, { kind: 'press', key: 'Enter' }]);
});
