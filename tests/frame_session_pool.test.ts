import assert from 'node:assert/strict';
import test from 'node:test';
import { FrameSessionPool, WorldScriptError } from '../src/browser/protocol/FrameSessionPool.js';
import { FakePage, type FakeFrame } from './helpers/FakeCdpPort.js';

const poolOf = (page: FakePage, lingerMs?: number) => new FrameSessionPool<FakePage, FakeFrame>(page.open, lingerMs);
const documentOf = (page: FakePage) => { page.run = (_script, frame) => frame.document.id; };
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test('#105: thirty probes of one document cost one session, one world and one command each', async () => {
  const page = new FakePage(), pool = poolOf(page);
  for (let i = 0; i < 30; i++) assert.deepEqual(await pool.evaluate(page, page.mainFrame(), `probe ${i}`), { value: `probe ${i}` });
  assert.equal(page.attached, 1);
  assert.equal(page.count('Page.createIsolatedWorld'), 1);
  assert.equal(page.count('Runtime.evaluate'), 31, 'the world is named once, then every probe is one command');
  assert.deepEqual([...new Set(page.calls.map(call => call.method))].sort(), ['Page.createIsolatedWorld', 'Page.getFrameTree', 'Runtime.evaluate'], 'no domain is enabled');
});

test('#105: probes that start together share the session and the world', async () => {
  const page = new FakePage(), pool = poolOf(page);
  const answers = await Promise.all(Array.from({ length: 60 }, (_, i) => pool.evaluate(page, page.mainFrame(), `p${i}`)));
  assert.deepEqual(answers.map(answer => answer?.value), Array.from({ length: 60 }, (_, i) => `p${i}`));
  assert.deepEqual([page.attached, page.count('Page.createIsolatedWorld')], [1, 1]);
});

test('#105: a navigation gives the frame a new world on the same session', async () => {
  const page = new FakePage(), pool = poolOf(page);
  documentOf(page);
  const before = await pool.evaluate(page, page.mainFrame(), 'id');
  page.navigate(page.mainFrame(), 'https://a.test/next');
  const after = await pool.evaluate(page, page.mainFrame(), 'id');
  assert.notDeepEqual(after, before);
  assert.deepEqual([page.attached, page.count('Page.createIsolatedWorld')], [1, 2]);
});

test('#105: preparing a snapshot reuses a live session without attaching to an unused tab', async () => {
  const page = new FakePage(), pool = poolOf(page);
  await pool.prepareMainFrame(page);
  assert.equal(page.attached, 0);
  await pool.evaluate(page, page.mainFrame(), 'first');
  page.navigate(page.mainFrame(), 'https://a.test/next');
  await Promise.all([pool.prepareMainFrame(page), pool.prepareMainFrame(page)]);
  assert.equal(page.count('Page.createIsolatedWorld'), 2);
  await pool.evaluate(page, page.mainFrame(), 'second');
  assert.deepEqual([page.attached, page.count('Page.createIsolatedWorld')], [1, 2]);
  pool.drop(page);
  await pool.prepareMainFrame(page);
  assert.equal(page.attached, 1);
});

test('#105: a navigation nobody has reported yet is noticed, and the probe runs in the new document', async () => {
  const page = new FakePage(), pool = poolOf(page);
  documentOf(page);
  await pool.evaluate(page, page.mainFrame(), 'id');
  page.navigate(page.mainFrame(), 'https://a.test/next', { silent: true });
  assert.deepEqual(await pool.evaluate(page, page.mainFrame(), 'id'), { value: page.mainFrame().document.id });
});

test('#105: a new process that uses the same context number again is not taken for the old world', async () => {
  const page = new FakePage(), pool = poolOf(page), ran: string[] = [];
  page.run = (script, frame) => { ran.push(`${frame.document.id}:${script}`); return frame.document.id; };
  await pool.evaluate(page, page.mainFrame(), 'one'); // context 1
  page.navigate(page.mainFrame(), 'https://b.test/', { restart: true, silent: true }); // its main world is context 1 now
  assert.deepEqual(await pool.evaluate(page, page.mainFrame(), 'two'), { value: page.mainFrame().document.id });
  assert.deepEqual(ran, ['1:one', `${page.mainFrame().document.id}:two`], 'nothing ran in the page\'s own world');
});

test('#105: a context that is destroyed while a probe is out is asked again once, and only once', async () => {
  const page = new FakePage(), pool = poolOf(page);
  await pool.evaluate(page, page.mainFrame(), 'warm');
  let broken = 1;
  page.before = method => { if (method === 'Runtime.evaluate' && broken-- > 0) throw new Error('Execution context was destroyed.'); };
  assert.deepEqual(await pool.evaluate(page, page.mainFrame(), 'again'), { value: 'again' });
  broken = Number.POSITIVE_INFINITY;
  assert.equal(await pool.evaluate(page, page.mainFrame(), 'never'), undefined);
});

test('#105: a script that throws is reported and not run a second time', async () => {
  const page = new FakePage(), pool = poolOf(page);
  let runs = 0;
  page.run = () => { runs++; throw new SyntaxError('not a selector'); };
  await assert.rejects(pool.evaluate(page, page.mainFrame(), 'bad'), (error: unknown) => error instanceof WorldScriptError && /not a selector/.test(error.message));
  assert.equal(runs, 1);
});

test('#105: a frame in another process has its own session, which goes when the frame does', async () => {
  const page = new FakePage(), pool = poolOf(page), child = page.addFrame('child', 'https://pay.test/', { outOfProcess: true });
  documentOf(page);
  assert.deepEqual(await pool.evaluate(page, child, 'id'), { value: child.document.id });
  await pool.evaluate(page, page.mainFrame(), 'id');
  assert.deepEqual([page.attached, page.sessions.size], [2, 2]);
  page.detach(child);
  await tick();
  assert.equal(page.sessions.size, 1);
  assert.equal(await pool.evaluate(page, child, 'id'), undefined);
  assert.deepEqual(await pool.evaluate(page, page.mainFrame(), 'id'), { value: page.mainFrame().document.id });
});

test('#105: a frame that moves into a process of its own is found there', async () => {
  const page = new FakePage(), pool = poolOf(page), child = page.addFrame('child', 'https://a.test/in');
  documentOf(page);
  assert.deepEqual(await pool.evaluate(page, child, 'id'), { value: child.document.id });
  child.outOfProcess = true;
  page.navigate(child, 'https://pay.test/', { silent: true });
  assert.deepEqual(await pool.evaluate(page, child, 'id'), { value: child.document.id });
});

test('#105: frames with the same address and name are told apart by their order; a page in motion gives no answer', async () => {
  const page = new FakePage(), pool = poolOf(page);
  const [first, second] = ['x', 'y'].map(id => page.addFrame(id, 'about:blank'));
  documentOf(page);
  assert.deepEqual([await pool.evaluate(page, first, 'id'), await pool.evaluate(page, second, 'id')], [{ value: first.document.id }, { value: second.document.id }]);
  const third = page.addFrame('z', 'about:blank'), frames = page.frames;
  page.frames = () => frames.call(page).filter(frame => frame !== second); // Playwright has not heard of one of them yet
  assert.equal(await pool.evaluate(page, third, 'id'), undefined);
});

test('#105: a session lingers for the next step and leaves the tab when none comes; closing the page ends it at once', async () => {
  const page = new FakePage(), pool = poolOf(page, 5);
  await pool.evaluate(page, page.mainFrame(), 'a');
  assert.equal(page.sessions.size, 1);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(page.sessions.size, 0);
  await pool.evaluate(page, page.mainFrame(), 'b');
  assert.equal(page.attached, 2);
  page.emit('close');
  await tick();
  assert.equal(page.sessions.size, 0);
});

test('#105: a browser without DevTools sessions gives no world, and is asked again next time', async () => {
  const page = new FakePage();
  let asked = 0;
  const pool = new FrameSessionPool<FakePage, FakeFrame>(async () => { asked++; throw new Error('CDP session is only available in Chromium'); });
  assert.equal(await pool.evaluate(page, page.mainFrame(), 'x'), undefined);
  assert.equal(await pool.evaluate(page, page.mainFrame(), 'x'), undefined);
  assert.ok(asked >= 2);
});
