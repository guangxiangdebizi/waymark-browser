import assert from 'node:assert/strict';
import test from 'node:test';
import { FrameSessionPool } from '../src/browser/protocol/FrameSessionPool.js';
import { FakePage, type FakeFrame } from './helpers/FakeCdpPort.js';

test('#105 a lone CDP match cannot identify one of two matching frames during a process change', async () => {
  const page = new FakePage();
  const one = page.addFrame('one', 'about:blank');
  const two = page.addFrame('two', 'about:blank', { outOfProcess: true });
  page.run = (_, frame) => frame.id;
  const pool = new FrameSessionPool<FakePage, FakeFrame>(async (p, f) => {
    if (f === two) throw new Error('Target is changing processes');
    return page.open(p, f);
  });
  assert.equal(await pool.evaluate(page, two, 'id'), undefined);
  assert.equal(page.count('Runtime.evaluate'), 0);
  two.outOfProcess = false;
  assert.deepEqual(await pool.evaluate(page, two, 'id'), { value: two.id });
  assert.deepEqual(await pool.evaluate(page, one, 'id'), { value: one.id });
  pool.drop(page);
});
