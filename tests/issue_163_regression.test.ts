import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { scrollPage } from '../src/browser/actions/scrollAction.js';
import type { WaymarkError } from '../src/errors.js';
import { perceptionHarness, type PerceptionHarness } from './fixtures/perception.js';

// The page itself never scrolls: only a list inside it does, in the page, in a shadow root or in a frame.
const LIST = (height: number) => `<div id="list" style="height:400px;overflow:auto"><div style="height:${height}px">Rows</div></div>`;
const PAGES = {
  '/list': `<title>List</title><body style="margin:0;overflow:hidden">${LIST(9000)}</body>`,
  '/short': `<title>Short</title><body style="margin:0;overflow:hidden">${LIST(700)}</body>`,
  '/smooth': `<title>Smooth</title><body style="margin:0;overflow:hidden">${LIST(9000).replace('overflow:auto', 'overflow:auto;scroll-behavior:smooth')}</body>`,
  '/shadow': `<title>Shadow</title><body style="margin:0;overflow:hidden"><x-list></x-list><script>
    document.querySelector('x-list').attachShadow({ mode: 'open' }).innerHTML = ${JSON.stringify(LIST(9000))};</script></body>`,
  '/frame': '<title>Frame</title><body style="margin:0;overflow:hidden"><iframe src="OTHER_SITE/list" style="width:600px;height:420px;border:3px solid"></iframe></body>'
};
const reader = { agent: 'reader', source: 'declared', transport: 'mcp-http', session: 'reader' } as Actor;

let h: PerceptionHarness;
before(async () => { h = await perceptionHarness(PAGES); });
after(async () => { await h.close(); });

type Scrolled = { scrolled?: { dx: number; dy: number } };
const outcome = (work: Promise<unknown>) => work.then(result => (result as Scrolled).scrolled?.dy, (error: WaymarkError) => `${error.code}:${error.data?.reason}`);
async function scrolls(path: string, steps: number[]) {
  const { id } = await h.open(path);
  return await runAs(reader, async () => {
    await h.runtime.act({ page: id, kind: 'hover', at: { x: 200, y: 150 } }).catch(async (error: WaymarkError) => {
      if (error.code !== 'USAGE') throw error; // a point in a frame has no element to assess, but the pointer can be there
      await h.runtime.act({ page: id, kind: 'hover', ref: undefined, selector: '#list', frame: 1, offset: { x: 200, y: 150 } });
    });
    const results: unknown[] = [];
    for (const dy of steps) results.push(await outcome(h.runtime.act({ page: id, kind: 'scroll', dy })));
    return results;
  });
}

for (const path of ['/list', '/smooth', '/shadow', '/frame']) {
  test(`#163: ten scrolls of an inner container without a target are progress (${path})`, async () => {
    assert.deepEqual(await scrolls(path, Array.from({ length: 10 }, () => 300)), Array.from({ length: 10 }, () => 300));
  });
}

test('an untargeted wheel burst can look still before its final turn is painted', async t => {
  const { page } = await h.open('/short'), list = page.locator('#list');
  // Use the real scroller with a controlled clock and two wheel turns of 150 px.
  let clock = Date.now(), delay = 0, pending = 0, turns = 0;
  const apply = (dy: number) => list.evaluate((el, y) => { el.scrollTop += y; }, dy);
  t.mock.method(Date, 'now', () => clock);
  t.mock.method(page, 'viewportSize', () => ({ width: 1280, height: 720 }));
  t.mock.method(page.mouse, 'wheel', async (_x, y) => {
    if (++turns === 2 && delay) pending = y;
    else await apply(y);
  });
  t.mock.method(page, 'waitForTimeout', async ms => {
    clock += ms;
    if (pending && (delay -= ms) <= 0) { await apply(pending); pending = 0; }
  });
  const move = async (y: number, lag: number) => {
    const start = clock;
    turns = pending = 0;
    delay = lag;
    const result = await scrollPage(page, { x: 0, y }, { pointer: { x: 100, y: 100 } }, 3000, async () => {});
    assert.equal(turns, 2, 'no extra wheel input');
    return [result.scrolled?.dy, clock - start];
  };
  assert.deepEqual(await move(300, 150), [300, 200]);
  assert.deepEqual(await move(-300, 150), [-300, 200]);
  assert.deepEqual(await move(300, 0), [300, 50], 'a complete burst needs only one confirmation');
  assert.deepEqual(await move(-300, Infinity), [-150, 200], 'the page kept the second turn');
  assert.deepEqual(await move(300, 0), [150, 200], 'clamped at the end');
});

test('#163: a container at its end is still halted', async () => {
  assert.deepEqual(await scrolls('/short', [300, 300, 300, 300, 300, 300]), [300, 0, 0, 0, 0, 'LOOP_DETECTED:no_progress']);
});

test('#163: down and up again through a list is no cycle while its position moves on; going back and forth between two places is', async () => {
  assert.deepEqual(await scrolls('/list', [600, -300, 600, -300, 600, -300, 600, -300, 600, -300]), [600, -300, 600, -300, 600, -300, 600, -300, 600, -300]);
  assert.deepEqual(await scrolls('/list', [300, -300, 300, -300, 300, -300, 300]), [300, -300, 300, -300, 300, -300, 'LOOP_DETECTED:oscillation']);
});
