import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cut, CUT_TO, messagesOf, sizeOf, transcript } from '../src/assistant/context.js';
import type { Conversation, Entry } from '../src/assistant/parts.js';

/** What of a long conversation goes to the model. */

const text = (chars: number, word = '看了 the page. ') => word.repeat(Math.ceil(chars / word.length)).slice(0, chars);
function conversation(rounds: number, chars: (round: number) => number): Conversation {
  const entries: Entry[] = [{ kind: 'person', text: 'Watch these pages' }];
  for (let round = 0; round < rounds; round++) entries.push({ kind: 'answer', answer: { role: 'assistant', text: 'I look.', calls: [{ id: `c${round}`, name: 'read', input: { round } }] } },
    { kind: 'results', results: [{ id: `c${round}`, name: 'read', part: `p${round}`, text: text(chars(round)) }] }, ...round % 7 ? [] : [{ kind: 'person' as const, text: `Word ${round}` }]);
  return { entries, parts: [], plainBefore: 0, shortBefore: 0, weight: 1.1 } as unknown as Conversation;
}

test('what is cut is what has to go, the oldest first', () => {
  /** The same said plainly: one more result after the other, until the whole fits. */
  const plainly = (one: Conversation, context: number) => {
    const fits = () => sizeOf('system', [], messagesOf(one)) * one.weight <= context * CUT_TO;
    one.plainBefore = one.entries.length;
    for (let i = one.shortBefore; i < one.entries.length && !fits() && one.entries.slice(i + 1).some(({ kind }) => kind === 'results'); i++) one.shortBefore = i + 1;
    return fits();
  };
  for (const [rounds, context] of [[1, 500], [9, 8000], [30, 40_000], [30, 200_000], [40, 3000]]) {
    const make = () => conversation(rounds, round => 40 + round * 977 % 5000), one = make(), other = make();
    assert.equal(cut(one, 'system', [], context), plainly(other, context), `${rounds} in ${context}`);
    assert.equal(one.shortBefore, other.shortBefore, `${rounds} in ${context}`);
    assert.deepEqual(messagesOf(one), messagesOf(other), 'and the model is told the same');
  }
});

test('a conversation of a thousand steps is cut in a moment, and keeps no more of it than it needs', () => {
  const one = conversation(1000, () => 8000), before = JSON.stringify(one).length, began = performance.now();
  assert.ok(cut(one, 'system', [], 200_000));
  // About 30 ms. Weighing everything again for each result held the whole of Waymark for half a minute.
  assert.ok(performance.now() - began < 5000, `${Math.round(performance.now() - began)} ms`);
  assert.ok(JSON.stringify(one).length < before / 2, 'the file of it is written after every step');
  const [last] = (one.entries.findLast(({ kind }) => kind === 'results') as Extract<Entry, { kind: 'results' }>).results;
  assert.equal(last.text.length, 8000, 'the newest stay whole');
  assert.equal(transcript(one.entries, 1e9).match(/characters left out here/g)!.length, 1000, 'nothing is shortened twice');
});
