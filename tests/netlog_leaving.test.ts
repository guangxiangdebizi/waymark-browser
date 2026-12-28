import assert from 'node:assert/strict';
import test from 'node:test';
import { LeavingWatch } from '../src/browser/netlog/leaving.js';

// #417: on a busy computer a fixed 3 ms was over before the browser had announced what the page sent last.
test('a closing tab is held for as long as the browser needs to answer, and not beyond the limit (#417)', async t => {
  let clock = 0;
  t.mock.method(performance, 'now', () => clock);
  const held = async (answersAfter: number) => {
    const said: string[] = [];
    const watch = new LeavingWatch(async (method, params: any) => {
      if (method === 'Fetch.enable') clock += answersAfter;
      if (method === 'Runtime.evaluate') said.push(params.expression);
      return { executionContextId: 1 } as never;
    }, () => undefined);
    await watch.closing('page', 'frame');
    watch.forget('page');
    return Number(/ - t < (\d+)\)/.exec(said[0])![1]);
  };
  assert.deepEqual([await held(1), await held(40), await held(200)], [3, 80, 250]);
});
