import assert from 'node:assert/strict';
import test from 'node:test';
import { scrollPage } from '../src/browser/actions/scrollAction.js';
import { perceptionHarness } from './fixtures/perception.js';

test('#180 a scroller inside an open shadow root keeps its wheel and reports its progress', async t => {
  const h = await perceptionHarness({ '/': `<body style="height:3000px">
    <div id="host" style="width:240px;height:130px"></div>
    <script>host.attachShadow({mode:'open'}).innerHTML =
      '<section><div id="list" style="overflow:auto;height:130px"><p style="height:3000px">items</p></div></section>'</script>` });
  t.after(() => h.close());
  const { page } = await h.open('/');
  const move = ({ x, y }: { x: number; y: number }) => page.mouse.move(x, y);
  for (const target of [{ locator: page.locator('#host') }, { query: { selector: '#host' } }]) {
    const result = await scrollPage(page, { x: 0, y: 360 }, target, 3000, move);
    assert.equal(result.scrolled?.dy, 360);
    assert.equal(await page.evaluate(() => window.scrollY), 0);
  }
  const gone = page.locator('#host');
  gone.evaluateHandle = async () => { throw new Error('Target detached'); };
  await assert.rejects(scrollPage(page, { x: 0, y: 100 }, { locator: gone }, 3000, move), { code: 'TARGET_DRIFT' });
});
