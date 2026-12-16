import test from 'node:test';
import assert from 'node:assert/strict';
import { InputActor } from '../src/browser/InputActor.js';
import { InputLanes, usesClipboard } from '../src/browser/InputMutex.js';

const hold = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test('input lanes: shell tabs type at once, one tab stays in order, focus and clipboard users share one lane', async () => {
  const lanes = new InputLanes();
  const own = { ownTab: true, shared: false }, clip = { ownTab: true, shared: true }, focus = { ownTab: false, shared: true };
  let running = 0, peak = 0;
  const step = (log: string[], tag: string) => async () => { running++; peak = Math.max(peak, running); log.push(`${tag}+`); await hold(30); log.push(`${tag}-`); running--; };

  const parallel: string[] = [];
  const started = performance.now();
  await Promise.all([1, 2, 3, 4].map(id => lanes.run(id, own, step(parallel, `t${id}`))));
  assert.equal(peak, 4, 'four shell tabs ran together');
  assert.ok(performance.now() - started < 100);

  const sameTab: string[] = [];
  peak = 0;
  await Promise.all([lanes.run(7, own, step(sameTab, 'a')), lanes.run(7, own, step(sameTab, 'b'))]);
  assert.deepEqual(sameTab, ['a+', 'a-', 'b+', 'b-']);

  const shared: string[] = [];
  peak = 0;
  await Promise.all([lanes.run(1, clip, step(shared, 'paste1')), lanes.run(2, clip, step(shared, 'paste2')), lanes.run(3, focus, step(shared, 'ext'))]);
  assert.equal(peak, 1, 'clipboard and focus-taking acts never overlap');

  const mixed: string[] = [];
  await Promise.all([lanes.run(5, own, step(mixed, 'fill')), lanes.run(5, clip, step(mixed, 'paste'))]);
  assert.deepEqual(mixed, ['fill+', 'fill-', 'paste+', 'paste-'], 'a paste waits for a fill in its own tab');
});

test('input lanes: a caller who gave up leaves the queue, and its act never runs', async () => {
  const lanes = new InputLanes(), caller = new AbortController();
  const clip = { ownTab: true, shared: true };
  let ran = false;
  const first = lanes.run(1, clip, () => hold(60));
  const gone = lanes.run(2, clip, async () => { ran = true; }, { signal: caller.signal });
  caller.abort();
  await assert.rejects(gone, /aborted/);
  await first;
  await lanes.run(2, clip, async () => undefined); // neither lane is left held
  assert.equal(ran, false);
});

test('input lanes: copy and paste take the shared lane, by act or by key', () => {
  for (const kind of ['copy', 'paste']) assert.ok(usesClipboard({ kind }), kind);
  for (const key of ['Control+C', 'ControlOrMeta+v', 'Meta+X', 'Control+KeyV', 'Control+Shift+V', 'ControlLeft+c', 'Control+Insert', 'Shift+Insert', 'Shift+Delete']) assert.ok(usesClipboard({ kind: 'press', key }), key);
  for (const key of ['Enter', 'C', 'v', 'Control+A', 'Shift+C', 'Alt+V', 'Delete', 'Insert', 'Control+Home', undefined]) assert.ok(!usesClipboard({ kind: 'press', key }), key);
  assert.ok(!usesClipboard({ kind: 'fill', key: 'Control+C' }));
});

test('pointer: a move that is answered late does not hold up the next one, and the press comes after them all', async () => {
  const events: string[] = [];
  const answer = (name: string, ms: number) => async () => { events.push(name); await hold(ms); };
  const page = { mouse: { move: answer('move', 1000), down: answer('down', 0), up: answer('up', 0) }, waitForTimeout: () => hold(1) };
  const started = performance.now();
  await new InputActor({ minSteps: 5, maxSteps: 5, minDelayMs: 1, maxDelayMs: 1 }).invoke({ page: page as any, x: 50, y: 60 });
  assert.ok(performance.now() - started < 1000, 'six moves of 1 s each did not take 6 s');
  assert.deepEqual(events, [...Array<string>(6).fill('move'), 'down', 'up']);
  const broken = { mouse: { move: async () => { throw new Error('page closed'); } }, waitForTimeout: () => hold(1) };
  await assert.rejects(new InputActor({ minSteps: 2, maxSteps: 2, minDelayMs: 0, maxDelayMs: 0 }).move({ page: broken as any, x: 1, y: 1 }), /page closed/);
});
