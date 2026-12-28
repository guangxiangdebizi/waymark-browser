import test from 'node:test';
import assert from 'node:assert/strict';
import { readGesture, inputCounts } from '../src/core/manualInput.js';
import { scheduled } from '../src/browser/input/ReplayExecutor.js';

const contact = ['pointerdown','pointermove','pointerup'].map((type, seq) => ({
  type, seq, t: 200 + 20 * seq, rx: .3, ry: .4, pressure: .5, buttons: seq < 2 ? 1 : 0, pointerId: 1, pointerType: 'touch'
}));
const batch = (samples: unknown[]) => readGesture({kind:'human.raw', count:samples.length, samples});

test('manual input: incomplete, reordered, mixed or malformed streams cannot dispatch', () => {
  const [a,b,c] = contact;
  for (const samples of [[a], [b,c], [a,c], [a,b], [b,a,c], [a,{...b,t:199},c],
      [a,{...b,rx:NaN},c], [a,{...b,pointerId:9},c], [a,{...b,type:'pointercancel'},c]]) {
    assert.equal(batch(samples), undefined);
  }
  assert.equal(readGesture({kind:'click'}), undefined);
  assert.equal(readGesture({kind:'human.raw', count:4, samples:contact}), undefined);
  assert.deepEqual(batch(contact),contact);
});

test('manual input: deadlines do not accumulate dispatch latency', async () => {
  let clock = 815;
  const times: number[] = [];
  await scheduled(batch(contact)!, async () => { times.push(clock); clock += 6; }, () => clock, async ms => { clock += ms; });
  assert.deepEqual(times, [815,835,855]);
});

test('manual input: require key release, store counts only', () => {
  const key = {type:'keydown', key:'q', code:'KeyQ', isComposing:false, t:12, seq:0};
  assert.equal(batch([key]), undefined);
  assert.deepEqual(inputCounts(batch([key,{...key, type:'keyup', seq:1,t:72}])!), {samples:2, characters:1});
});
