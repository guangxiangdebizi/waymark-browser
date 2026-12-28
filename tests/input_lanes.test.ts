import test from 'node:test';
import assert from 'node:assert/strict';
import { InputActor } from '../src/browser/InputActor.js';
import { InputLanes, newTurn } from '../src/browser/InputMutex.js';
import { usesSystemClipboard } from '../src/browser/input/systemClipboard.js';

const hold = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const focus = async () => true;

test('input lanes: tabs work at once, one tab stays in order, and each shared thing has a lane of its own', async () => {
  const lanes = new InputLanes();
  let running = 0, peak = 0;
  const step = (log: string[], tag: string) => async () => { running++; peak = Math.max(peak, running); log.push(`${tag}+`); await hold(30); log.push(`${tag}-`); running--; };

  const parallel: string[] = [];
  const started = performance.now();
  await Promise.all([1, 2, 3, 4].map(id => lanes.run(id, {}, step(parallel, `t${id}`))));
  assert.equal(peak, 4, 'four tabs ran together');
  assert.ok(performance.now() - started < 100);

  const sameTab: string[] = [];
  peak = 0;
  await Promise.all([lanes.run(7, {}, step(sameTab, 'a')), lanes.run(7, {}, step(sameTab, 'b'))]);
  assert.deepEqual(sameTab, ['a+', 'a-', 'b+', 'b-']);

  for (const needs of [{ clipboard: true }, { focus }]) {
    peak = 0;
    await Promise.all([1, 2, 3].map(id => lanes.run(id, needs, step([], `t${id}`))));
    assert.equal(peak, 1, `users of the ${Object.keys(needs)[0]} never overlap`);
  }
  peak = 0;
  await Promise.all([lanes.run(1, { clipboard: true }, step([], 'paste')), lanes.run(2, { focus }, step([], 'firefox')), lanes.run(3, {}, step([], 'chrome'))]);
  assert.equal(peak, 3, 'the clipboard, the window focus and a plain tab do not wait for each other');

  const mixed: string[] = [];
  await Promise.all([lanes.run(5, {}, step(mixed, 'fill')), lanes.run(5, { clipboard: true }, step(mixed, 'paste'))]);
  assert.deepEqual(mixed, ['fill+', 'fill-', 'paste+', 'paste-'], 'a paste waits for a fill in its own tab');
});

test('input lanes: whoever queues for the focus does not keep the clipboard from others meanwhile', async () => {
  const lanes = new InputLanes(), log: string[] = [];
  const typing = lanes.run(1, { focus }, async () => { await hold(80); log.push('typed'); });
  await hold(5);
  const both = lanes.run(2, { focus, clipboard: true }, async () => { log.push('pasted with focus'); });
  await hold(5);
  await lanes.run(3, { clipboard: true }, async () => { log.push('pasted'); });
  await Promise.all([typing, both]);
  assert.deepEqual(log, ['pasted', 'typed', 'pasted with focus']);
});

test('input lanes: a shared lane is first come, first served', async () => {
  const lanes = new InputLanes(), order: number[] = [];
  await Promise.all([4, 2, 9, 1, 7].map(id => lanes.run(id, { clipboard: true }, async () => { await hold(3); order.push(id); })));
  assert.deepEqual(order, [4, 2, 9, 1, 7]);
});

test('input lanes: any mix of needs, aborts and failures ends, and leaves every lane free', async () => {
  const lanes = new InputLanes(), users = { focus: 0, clipboard: 0 }, tabs = new Map<number, number>();
  const jobs = Array.from({ length: 300 }, (_, i) => {
    const id = i * 7 % 6, needs = { clipboard: i % 3 === 0, focus: async () => i % 4 === 0 }, caller = new AbortController();
    if (i % 11 === 0) setTimeout(() => caller.abort(), i % 5);
    return lanes.run(id, needs, async () => {
      tabs.set(id, (tabs.get(id) ?? 0) + 1);
      if (i % 3 === 0) users.clipboard++;
      if (i % 4 === 0) users.focus++;
      assert.ok(tabs.get(id) === 1 && users.clipboard <= 1 && users.focus <= 1, 'one user at a time');
      await hold(i % 2);
      tabs.set(id, 0);
      if (i % 3 === 0) users.clipboard--;
      if (i % 4 === 0) users.focus--;
      if (i % 13 === 0) throw new Error('act failed');
    }, { signal: caller.signal });
  });
  const ended = await Promise.race([Promise.allSettled(jobs), new Promise<undefined>(resolve => setTimeout(resolve, 10_000).unref())]);
  assert.ok(ended, 'no deadlock');
  assert.ok(ended.some(item => item.status === 'rejected' && /act failed/.test(item.reason.message)));
  assert.ok(ended.some(item => item.status === 'rejected' && /aborted/.test(item.reason.message)));
  const turn = newTurn();
  await lanes.run(1, { focus, clipboard: true }, async () => undefined, { turn });
  assert.deepEqual(turn, { lanes: ['tab', 'focus', 'clipboard'], waitedMs: {} });
});

test('input lanes: a caller who gave up leaves the queue, and its act never runs', async () => {
  const lanes = new InputLanes(), caller = new AbortController(), turn = newTurn();
  const clip = { clipboard: true };
  let ran = false;
  const first = lanes.run(1, clip, () => hold(60));
  const gone = lanes.run(2, clip, async () => { ran = true; }, { signal: caller.signal, turn });
  const late = lanes.run(4, clip, async () => { ran = true; }, { acquireTimeoutMs: 20 });
  const next = lanes.run(3, clip, async () => 'pasted');
  await hold(10);
  caller.abort();
  await assert.rejects(gone, /aborted/);
  await assert.rejects(late, /not acquired within 20 ms/);
  assert.deepEqual(turn.lanes, ['tab']);
  assert.ok(turn.waitedMs.clipboard! > 0, 'what it waited for is known although it never got it');
  await first;
  assert.equal(await next, 'pasted', 'the one behind them gets its turn');
  await lanes.run(2, clip, async () => undefined); // neither lane is left held
  assert.equal(ran, false);
});

test('input lanes: an act that throws gives its lanes back', async () => {
  const lanes = new InputLanes(), all = { focus, clipboard: true };
  const failed = lanes.run(1, all, async () => { await hold(5); throw new Error('stale ref'); });
  const next = lanes.run(1, all, async () => 'done');
  await assert.rejects(failed, /stale ref/);
  assert.equal(await next, 'done');
  await assert.rejects(lanes.run(1, { focus: async () => { throw new Error('page is gone'); } }, async () => undefined), /page is gone/);
  assert.equal(await lanes.run(1, all, async () => 'done'), 'done');
});

test('input lanes: a turn says what was waited for and how long', async () => {
  const lanes = new InputLanes(), free = newTurn(), waited = newTurn();
  await Promise.all([
    lanes.run(1, { focus }, () => hold(50), { turn: free }),
    lanes.run(2, { focus }, async () => undefined, { turn: waited })
  ]);
  assert.deepEqual(free, { lanes: ['tab', 'focus'], waitedMs: {} });
  assert.deepEqual(waited.lanes, ['tab', 'focus']);
  assert.deepEqual(Object.keys(waited.waitedMs), ['focus']);
  assert.ok(waited.waitedMs.focus! >= 40 && waited.waitedMs.focus! < 1000);
});

test('system clipboard: keys always use it, copy and paste only through a provider that shares it', () => {
  const virtual = 'action.clipboard.virtual', system = 'action.clipboard.system';
  for (const provider of [virtual, system]) {
    for (const key of ['Control+C', 'ControlOrMeta+v', 'Meta+X', 'Control+KeyV', 'Control+Shift+V', 'ControlLeft+c', 'Control+Insert', 'Shift+Insert', 'Shift+Delete', 'Ctrl+C', 'cmd+v', 'command+x', 'ctrl+Insert']) assert.ok(usesSystemClipboard({ kind: 'press', key }, provider), key);
    for (const key of ['Enter', 'C', 'v', '+', 'Control+A', 'Shift+C', 'Alt+V', 'Delete', 'Insert', 'Control+Home', undefined]) assert.ok(!usesSystemClipboard({ kind: 'press', key }, provider), key);
    for (const kind of ['fill', 'type', 'click', 'drag', 'tap']) assert.ok(!usesSystemClipboard({ kind, key: 'Control+C', value: 'x' }, provider), kind);
    assert.ok(!usesSystemClipboard({ kind: 'paste', value: 'inserted at a selector' }, provider));
  }
  for (const act of [{ kind: 'copy', ref: 'e1' }, { kind: 'paste', ref: 'e1' }, { kind: 'paste' }, { kind: 'paste', ref: 'e1', value: 'x' }]) {
    assert.ok(usesSystemClipboard(act, system), JSON.stringify(act));
    assert.ok(usesSystemClipboard(act, 'plugin.clipboard'), 'a provider nobody knows may share it');
    assert.ok(!usesSystemClipboard(act, virtual), JSON.stringify(act));
  }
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
