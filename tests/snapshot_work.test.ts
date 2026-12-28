import assert from 'node:assert/strict';
import test from 'node:test';
import { compareSnapshotLines } from '../src/browser/perception/snapshotDiff.js';
import { restOf, viewOf, type SnapshotParts } from '../src/browser/perception/snapshotView.js';

test('only the third-line capture id may differ on an unchanged snapshot', () => {
  const snapshot = (id: string, document = 'doc') => ({ document, text: 'Page: Orders\nURL: /\nSnapshot: ' + id + '\n[ref=e2] Pay\nSnapshot: actual text' });
  const old = snapshot('a'), current = snapshot('longer');
  assert.deepEqual(compareSnapshotLines(old, current), { added: [], changed: [], removed: [] });
  assert.deepEqual(compareSnapshotLines(old, snapshot('a', 'new doc')), { added: ['[ref=e2] Pay'], changed: [], removed: ['[ref=e2] Pay'] });
  const replacing = (from: string, to: string) => compareSnapshotLines(old, { ...current, text: current.text.replace(from, to) });
  assert.deepEqual(replacing('Orders', 'Totals').changed, ['Page: Totals']);
  assert.deepEqual(replacing('actual text', 'updated'), { added: ['Snapshot: updated'], changed: [], removed: ['Snapshot: actual text'] });
  assert.deepEqual(replacing('Snapshot: longer', 'Other').added, ['Other']);
});

test('duplicate occurrences match once and removals stay in their original order', () => {
  const page = (...body: string[]) => ({ document: 'doc', text: ['A', 'B', 'Snapshot: x', ...body].join('\n') });
  const old = page('heading', '[ref=e3] A', 'lost', 'heading', '[ref=e3] B', '[ref=e2] old');
  const current = page('[ref=e2] new', 'heading', '[ref=e3] C', 'first', 'second');
  assert.deepEqual(compareSnapshotLines(old, current), {
    added: ['first', 'second'], changed: ['[ref=e2] new', '[ref=e3] C'], removed: ['lost', 'heading', '[ref=e3] B']
  });
});

test('a viewport continuation keeps the original priorities, text order and missing counts', () => {
  const row = (ref: string, onScreen: boolean, dialog = false, fresh = false) => ({ ref, line: ref, stored: ref, role: 'button', onScreen, dialog, fresh });
  const parts: SnapshotParts = { head: ['Header'], parts: [
    { label: 'dialog', heading: ['Dialog'], lines: [row('e1', false, true), row('e2', true, true)] },
    { label: 'page', heading: ['Page'], lines: [row('e3', true), row('e4', false), row('e5', true, false, true), row('e6', false, false, true)] }
  ] };
  const first = viewOf('id', parts, { scope: 'viewport' });
  assert.deepEqual([...first.refs], ['e2', 'e5', 'e3']);
  assert.equal(first.text, 'Header\nDialog\ne2\nPage\ne3\ne5');
  assert.deepEqual(first.left, { total: 6, listed: 3, leftOut: '1 button in dialog; 2 button in page', rest: 'id@v3' });
  const next = viewOf('id', parts, { ...restOf(first.left!.rest), maxElements: 2 });
  assert.deepEqual([...next.refs], ['e1', 'e6']);
  assert.deepEqual(next.left, { total: 6, listed: 2, leftOut: '1 button in page', rest: 'id@v5' });
  const last = viewOf('id', parts, restOf(next.left!.rest));
  assert.deepEqual([...last.refs], ['e4']);
  assert.equal(last.left, undefined);
  assert.deepEqual([...viewOf('id', parts, { budget: 1 }).refs], ['e1'], 'a tiny budget still shows one line');
});

test('a viewport with no visible controls can resume at offset zero', () => {
  const parts: SnapshotParts = { head: ['Header'], parts: [
    { label: 'page', heading: ['Page'], lines: ['e1', 'e2'].map(ref => ({
      ref, line: ref, stored: ref, role: 'button', onScreen: false, dialog: false, fresh: ref === 'e2'
    })) }
  ] };
  const first = viewOf('id', parts, { scope: 'viewport' });
  assert.equal(first.refs.size, 0);
  assert.equal(first.left?.rest, 'id@v0');
  const next = viewOf('id', parts, { ...restOf(first.left!.rest), maxElements: 1 });
  assert.deepEqual([...next.refs], ['e2']);
  assert.equal(next.left?.rest, 'id@v1');
  const last = viewOf('id', parts, restOf(next.left!.rest));
  assert.deepEqual([...last.refs], ['e1']);
  assert.equal(last.left, undefined);
});
