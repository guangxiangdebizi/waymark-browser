import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { withCallSignal } from '../src/core/callSignal.js';
import { SharedWork } from '../src/core/sharedWork.js';
import { WaymarkError } from '../src/errors.js';

const holder = (taskId: string) => ({ taskId, taskName: taskId, what: 'Save' });

test('a cancelled task leaves the queue while the owner keeps its turn', async () => {
  const shared = new SharedWork(), caller = new AbortController();
  const release = await shared.turn('draft', holder('A'), 0);
  assert.ok(typeof release === 'function');
  const waiting = withCallSignal(caller.signal, () => shared.turn('draft', holder('B'), 1000));
  const timeout = new WaymarkError('TIMEOUT', 'Call deadline passed.');
  caller.abort(timeout);
  try {
    await assert.rejects(Promise.race([waiting, setImmediate()]), error => error === timeout);
    const busy = await shared.turn('draft', holder('C'), 0);
    assert.ok(typeof busy !== 'function' && busy.taskName === 'A');
  } finally { release(); }
  const next = await shared.turn('draft', holder('C'), 0);
  assert.ok(typeof next === 'function');
  next();
});

test('cancellation as a turn becomes available cannot strand it', async () => {
  const shared = new SharedWork(), caller = new AbortController();
  const release = await shared.turn('draft', holder('A'), 0);
  assert.ok(typeof release === 'function');
  const request = () => withCallSignal(caller.signal, () => shared.turn('draft', holder('B'), 1000));
  const waiting = request();
  release();
  caller.abort();
  await assert.rejects(waiting, { code: 'USER_ABORTED' });
  await assert.rejects(request(), { code: 'USER_ABORTED' });
  assert.equal(getEventListeners(caller.signal, 'abort').length, 0);
  const next = await shared.turn('draft', holder('C'), 0);
  assert.ok(typeof next === 'function');
  next();
});

test('a queue timeout only reports the holder and cancellation after admission does not release it', async () => {
  const shared = new SharedWork(), caller = new AbortController();
  const first = await shared.turn('draft', holder('A'), 0);
  assert.ok(typeof first === 'function');
  const request = (ms: number) => withCallSignal(caller.signal, () => shared.turn('draft', holder('B'), ms));
  const busy = await request(1);
  assert.ok(typeof busy !== 'function' && busy.taskName === 'A');
  assert.equal(getEventListeners(caller.signal, 'abort').length, 0);
  const waiting = request(1000);
  first();
  const second = await waiting;
  assert.ok(typeof second === 'function');
  assert.equal(getEventListeners(caller.signal, 'abort').length, 0);
  caller.abort();
  first();
  const stillBusy = await shared.turn('draft', holder('C'), 0);
  assert.ok(typeof stillBusy !== 'function' && stillBusy.taskName === 'B');
  second();
});
