import assert from 'node:assert/strict';
import test from 'node:test';
import { SessionPerceptionCache } from '../src/browser/perception/snapshotDiff.js';

const url = 'https://example.test/', one = '[ref=e1] button "Submit"', two = '[ref=e2] button "Cancel"';
function capture(id: string, rows = [one, two], pageId = 1) {
  const text = ['Page: Form', 'URL: ' + url, 'Snapshot: ' + id, ...rows].join('\n');
  return { id, pageId, url, title: 'Form', text, hash: 'same', refs: {} };
}

test('identical captures share comparison text but keep separate ids, latest text and continuations', () => {
  const cache = new SessionPerceptionCache();
  for (let n = 1; n <= 128; n++) {
    const saved = capture(String(n));
    const result = cache.diffSnapshot('agent', 1, saved, { text: saved.text, document: 'doc' }, n % 2 ? undefined : 'last');
    assert.equal(result.mode, n % 2 ? 'full' : 'unchanged');
    if (result.mode === 'full' && n > 1) {
      assert.equal(result.before?.text, capture(String(n - 1)).text);
      assert.equal(result.replaces, String(n - 1));
    }
    cache.keepParts('agent', 1, saved, { head: [saved.id], parts: [] });
  }
  const entries = [...cache['byId'].values()];
  assert.equal(entries.length, 128);
  assert.equal(new Set(entries.map(entry => entry.lines)).size, 1);
  assert.equal(cache.partsOf('agent', 1, '104'), undefined);
  for (let n = 105; n <= 128; n++) {
    const kept = cache.partsOf('agent', 1, String(n))!;
    assert.equal(kept.saved.text, capture(String(n)).text);
    assert.deepEqual(kept.parts.head, [String(n)]);
  }
  const next = capture('129');
  const byId = cache.diffSnapshot('agent', 1, next, { text: next.text, document: 'doc' }, '2');
  assert.equal(byId.mode, 'unchanged');
  assert.equal(byId.basisSnapshotId, '2');
  const now = capture('130');
  assert.equal(cache.diffSnapshot('agent', 1, now, { text: now.text, document: 'doc' }, '2').mode, 'full');
});

test('a reorder is not a reusable baseline even when the incremental reply is unchanged', () => {
  const cache = new SessionPerceptionCache();
  const take = (id: string, rows: string[], since?: string) => {
    const saved = capture(id, rows);
    return cache.diffSnapshot('a', 1, saved, { text: saved.text, document: 'doc' }, since);
  };
  take('a', [one, two]);
  assert.equal(take('b', [two, one], 'last').mode, 'unchanged');
  assert.equal(take('c', [two, one], 'b').mode, 'unchanged');
  const gone = take('d', [], 'c');
  assert.equal(gone.mode, 'delta');
  assert.deepEqual(gone.removedRefs, ['e2', 'e1']);
  assert.deepEqual(gone.delta.removed, [two, one]);
  assert.equal(gone.savedChars, Math.max(0, capture('d', []).text.length - [two, one].join('\n').length));
  assert.deepEqual(take('e', [], 'a').delta?.removed, [one, two]);
  take('f', [one, two]);
  const edit = take('g', [one + '!', two, 'Snapshot: body', '']);
  assert.equal(edit.mode, 'full');
  assert.deepEqual(edit.fresh, ['Snapshot: body', one + '!']);
  assert.equal(edit.linesShown, 7);
  assert.equal(edit.fullLines, 7);
});

test('a matching hash never substitutes for the page, session, URL, document or live text', () => {
  const cache = new SessionPerceptionCache();
  const a = capture('a'), b = capture('b');
  cache.diffSnapshot('agent', 1, a, { document: 'doc', text: a.text });
  const current = { document: 'doc', text: b.text };
  assert.equal(cache.diffSnapshot('other', 1, b, current, 'a').mode, 'full');
  assert.equal(cache.diffSnapshot('agent', 2, { ...b, pageId: 2 }, current, 'a').mode, 'full');
  assert.equal(cache.diffSnapshot('agent', 1, { ...b, url: url + 'x' }, current, 'a').mode, 'full');
  assert.equal(cache.diffSnapshot('agent', 1, b, { ...current, document: 'new' }, 'a').mode, 'full');
  const changed = capture('c', [one, two + ' changed']);
  const delta = cache.diffSnapshot('agent', 1, changed, { document: 'doc', text: changed.text }, 'a');
  assert.equal(delta.mode, 'delta');
  assert.deepEqual(delta.delta.changed, [two + ' changed']);
  cache.forgetPage(1);
  assert.equal(cache.diffSnapshot('agent', 1, b, current, 'a').mode, 'full');
  assert.equal(cache.diffSnapshot('agent', 2, { ...a, pageId: 2 }, { document: 'doc', text: a.text }, 'last').mode, 'unchanged');
});
