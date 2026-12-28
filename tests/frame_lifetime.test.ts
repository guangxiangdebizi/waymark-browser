import assert from 'node:assert/strict';
import test from 'node:test';
import { FrameSessionPool } from '../src/browser/protocol/FrameSessionPool.js';
import { FakePage, type FakeFrame } from './helpers/FakeCdpPort.js';

for (const child of [false, true]) test(`#105 closing during ${child ? 'child' : 'page'} attach does not reopen a session`, async () => {
  const page = new FakePage(), frame = child ? page.addFrame('child', 'about:blank') : page.mainFrame();
  let detaches = 0;
  const pool = new FrameSessionPool<FakePage, FakeFrame>(async (p, f) => {
    const session = await page.open(p, f);
    const detach = session.detach.bind(session);
    session.detach = async () => { detaches++; await detach(); };
    return session;
  });
  const pending = pool.evaluate(page, frame, 'probe');
  page.emit('close');
  const result = await pending;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([result, page.sessions.size, detaches, page.attached], [undefined, 0, child ? 0 : 1, child ? 0 : 1]);
});
