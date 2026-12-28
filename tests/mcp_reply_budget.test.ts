import assert from 'node:assert/strict';
import test from 'node:test';
import { fitText, KeptReplies, type LeftOutField } from '../src/mcp/replyBudget.js';

test('fitting an array of objects does bounded serialization work per input character', t => {
  const rows = Array.from({ length: 256 }, (_, n) => ({ n, text: 'a"b\n行'.repeat(6) }));
  const input = { rows }, chars = JSON.stringify(input).length;
  const kept = new KeptReplies(), encode = t.mock.method(JSON, 'stringify');
  const cut = kept.fit(input, 2_000, 'me') as typeof input & { leftOut: LeftOutField[] };
  const work = encode.mock.calls.reduce((sum, call) => sum + (call.result?.length ?? 0), 0);
  encode.mock.restore();
  assert.ok(work < 12 * chars, `serialized ${work} characters to shorten ${chars}`);
  assert.ok(JSON.stringify(cut).length <= 2_000);
  const [left] = cut.leftOut;
  assert.deepEqual([left.field, left.listed, left.total], ['rows', cut.rows.length, rows.length]);
  const tail = kept.rest(left.rest, 'me', chars);
  assert.deepEqual([...cut.rows, ...tail.items as typeof rows], rows);
});

test('one dominant row still shortens its own field, keeping the other rows', () => {
  const items = [{ text: 'a' }, { text: 'big'.repeat(5000) }, { text: 'b' }];
  const kept = new KeptReplies();
  const cut = kept.fit({ items }, 2_000, 'me') as { items: typeof items; leftOut: LeftOutField[] };
  const [left] = cut.leftOut;
  assert.equal(left.field, 'items.1.text');
  assert.deepEqual(cut.items.map(item => item.text.length), [1, left.listed, 1]);
  assert.equal(cut.items[1].text + kept.rest(left.rest, 'me', 20_000).text, items[1].text);
});

test('escaped text has the same boundary for nextOffset and rest', () => {
  const text = 'a\n"\\行'.repeat(2000), kept = new KeptReplies();
  const page = fitText({ text, offset: 100, nextOffset: 100 + text.length }, 2000);
  const cut = kept.cut({ text, leftOut: [] as LeftOutField[] }, 'text', text.length, 'me', 2000);
  assert.equal(cut.text, page.text);
  assert.ok(JSON.stringify(cut.text).length <= 2000);
  assert.equal(page.nextOffset, page.offset + page.text.length);
  assert.equal(cut.text + kept.rest(cut.leftOut[0].rest, 'me', text.length).text, text);
});

test('unlimited replies do not need a serialized copy to check the budget', t => {
  const value = { text: 'x'.repeat(10_000) }, kept = new KeptReplies();
  const encode = t.mock.method(JSON, 'stringify');
  assert.equal(kept.fit(value, Infinity, 'me'), value);
  assert.equal(fitText(value, Infinity), value);
  assert.equal(encode.mock.callCount(), 0);
});
