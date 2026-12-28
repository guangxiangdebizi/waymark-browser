import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { perceptionHarness, type PerceptionHarness } from './fixtures/perception.js';

// A menu without any ARIA that closes when the pointer moves elsewhere, something else is clicked, or the page scrolls or
// changes its size. Between two calls Waymark's own idle movement used to do all of that, so the item the agent had just
// been shown was gone ("any reading call closes the menu"). `moves` counts what the page noticed of idle movement.
const MENU = `<title>Folder</title><body style="margin:0;height:3000px"><h1>Folder</h1>${'<p>A line of text that is long enough to be read by somebody.</p>'.repeat(10)}
<div style="position:absolute;left:300px;top:100px">report.zip <button id="more">More</button><button id="rows">Rows</button></div>
<ul id="list"></ul>
<div id="menu" style="display:none;position:absolute;left:400px;top:130px;width:160px;background:#eee"><div style="cursor:pointer">Rename</div><div style="cursor:pointer" id="get">Download</div></div>
<script>
  window.moves = 0; window.closedBy = ''; window.took = 0;
  const shut = why => { if (menu.style.display !== 'none') { menu.style.display = 'none'; closedBy = why; } };
  more.onclick = () => { menu.style.display = 'block'; };
  get.onclick = () => { took++; shut('item'); };
  rows.onclick = () => { list.innerHTML = '<li><a href="#one">A row that came with the click</a></li>'; };
  // As menus do: the pointer may cross what lies between the button and an item, and has a moment for that.
  let away;
  addEventListener('mousemove', event => { moves++; clearTimeout(away); if (!event.target.closest('#menu, #more')) away = setTimeout(shut, 250, 'pointer elsewhere'); });
  addEventListener('mousedown', event => { if (!event.target.closest('#menu')) shut('click elsewhere'); });
  addEventListener('scroll', () => shut('scroll'));
  addEventListener('resize', () => shut('resize'));
  addEventListener('blur', () => shut('blur'));
</script></body>`;
const agent = { agent: 'codex', source: 'declared', transport: 'mcp-http', session: 'menu' } as Actor;
const as = <T>(work: () => Promise<unknown>) => runAs(agent, work) as Promise<T>;

let h: PerceptionHarness;
before(async () => {
  h = await perceptionHarness({ '/': MENU, '/around': '<title>Around</title><body style="margin:0"><iframe src="OTHER_SITE/" style="width:900px;height:600px;border:0"></iframe></body>' }, config => {
    config.capabilities.pacing = 'action.pacing.off';
    // As often as it goes: what a person would meet once in a while happens here within a second.
    config.browser.ambientMouse = { ...config.browser.ambientMouse, enabled: true, minPauseMs: 20, maxPauseMs: 60 };
    config.capabilities.idle = 'idle.drift';
  });
});
after(async () => { await h.close(); });

interface Seen { moves: number; closedBy: string; took: number }
const PAUSE_MS = 1500;
async function opened(path: string) {
  const tab = await h.open(path);
  if (path === '/around') await tab.page.frameLocator('iframe').locator('#more').waitFor();
  const seen = () => tab.page.frames().at(-1)!.evaluate(() => ({ moves, closedBy, took })) as Promise<Seen>;
  return { ...tab, seen, pause: () => tab.page.waitForTimeout(PAUSE_MS) };
}
const refNamed = (refs: Record<string, { name: string; ref: string }>, name: string) => Object.values(refs).find(item => item.name === name)!.ref;

for (const path of ['/', '/around']) {
  test(`a menu the agent opened is still there after it has thought and looked (${path === '/' ? 'page' : 'frame of another site'})`, async () => {
    const { id, seen, pause } = await opened(path);
    const { refs } = await as<{ refs: Record<string, { name: string; ref: string }> }>(() => h.runtime.snapshot(id));
    const { changes } = await as<{ changes: { added: string[] } }>(() => h.runtime.act({ page: id, kind: 'click', ref: refNamed(refs, 'More') }));
    const item = /\[ref=(e\d+)\][^\n]*Download/.exec(changes.added.join('\n'))![1];
    await pause();
    await as(() => h.runtime.snapshot(id));
    await pause();
    await as(() => h.runtime.read(id, undefined, undefined, { grep: 'Download' }));
    assert.equal((await seen()).closedBy, '');
    await as(() => h.runtime.act({ page: id, kind: 'click', ref: item }));
    assert.equal((await seen()).took, 1);
    const { moves: then } = await seen();
    await pause();
    assert.ok((await seen()).moves > then, 'with the menu gone, the pointer moves again');
  });
}

test('without a look before the click, nothing moves until somebody has looked, and then the menu is known', async () => {
  const { id, seen, pause } = await opened('/');
  await as(() => h.runtime.act({ page: id, kind: 'click', selector: '#more' }));
  await pause();
  await as(() => h.runtime.snapshot(id));
  await pause();
  assert.equal((await seen()).closedBy, '');
});

test('rows that a click puts into the page keep nobody from moving', async () => {
  const { id, seen, pause } = await opened('/');
  await as(() => h.runtime.snapshot(id));
  await as(() => h.runtime.act({ page: id, kind: 'click', selector: '#rows' }));
  await as(() => h.runtime.snapshot(id));
  const { moves: then } = await seen();
  await pause();
  assert.ok((await seen()).moves > then);
});

test('no way of looking at a page is noticed by it: snapshot, read, grep and every kind of screenshot', async () => {
  const { id, page } = await h.open('/');
  h.runtime.setAmbientMouseEnabled(false);
  await as(() => h.runtime.snapshot(id));
  await as(() => h.runtime.act({ page: id, kind: 'click', selector: '#more' }));
  await page.evaluate(() => {
    const noticed: string[] = (window as unknown as { noticed: string[] }).noticed = [];
    for (const type of ['blur', 'focus', 'focusin', 'focusout', 'resize', 'scroll', 'wheel', 'mousemove', 'mouseleave', 'pointerout', 'pointerdown', 'keydown']) addEventListener(type, () => noticed.push(type), true);
    document.addEventListener('visibilitychange', () => noticed.push('visibilitychange'));
  });
  const looks = {
    snapshot: () => h.runtime.snapshot(id), read: () => h.runtime.read(id), html: () => h.runtime.read(id, undefined, 'html'), grep: () => h.runtime.read(id, undefined, undefined, { grep: 'Download' }),
    screenshot: () => h.runtime.screenshot(id), 'small screenshot': () => h.runtime.screenshot(id, { maxWidth: 400 }), 'whole page': () => h.runtime.screenshot(id, { fullPage: true })
  };
  for (const [name, look] of Object.entries(looks)) {
    await as(look);
    await page.waitForTimeout(150);
    assert.deepEqual(await page.evaluate(() => (window as unknown as { noticed: string[] }).noticed.splice(0)), [], name);
  }
  assert.equal(await page.evaluate(() => (window as unknown as Seen).closedBy), '');
});
