import assert from 'node:assert/strict';
import { servePages, sleep, startElectronApp, until } from './fixtures/electronApp.js';

// Issue #172 in the real app: a tab an agent opened renders its list while the person looks at another tab. The page is
// built like a shop's search page: a skeleton that moves, an answer that comes after a while, then an
// IntersectionObserver that asks for the cards and one card for each animation frame.
// Run: npm run build && xvfb-run -a npm run test:painting   (extra Electron flags via WAYMARK_ELECTRON_ARGS)
const CARDS = 40;
const ANSWER_MS = 3000;
const search = `<title>Search</title><p id="skeleton">0</p><ul id="list"></ul><div id="more" style="height:10px"></div><script>
  window.frames_ = 0; window.shown = [];
  const list = document.querySelector('#list');
  const move = () => { document.querySelector('#skeleton').textContent = ++window.frames_; requestAnimationFrame(move); };
  requestAnimationFrame(move);
  const card = () => {
    if (list.children.length === ${CARDS}) { window.shown.push(performance.now() - window.answered); return; }
    list.append(Object.assign(document.createElement('li'), { textContent: 'Product ' + (list.children.length + 1) }));
    requestAnimationFrame(card);
  };
  setTimeout(() => {
    window.answered = performance.now();
    new IntersectionObserver((entries, seen) => { if (entries.some(entry => entry.isIntersecting)) { seen.disconnect(); requestAnimationFrame(card); } })
      .observe(document.querySelector('#more'));
  }, ${ANSWER_MS});
</script>`;
const fixture = await servePages({ '/article': '<title>Article</title><p>The person reads this.</p>', '/search': search });
const other = fixture.url.replace('127.0.0.1', 'localhost');
const app = await startElectronApp();
try {
  const shell = await app.shell();
  const active = async () => (await shell.evaluate(() => (window as any).agentShell.list()) as Array<{ url: string; active: boolean }>).find(tab => tab.active)!.url;
  /** Looks through DevTools, not through a tool: a call on the tab would be another use of it. */
  const rendered = async (what: string, url: string) => {
    const page = await app.page(value => value === url);
    const took = await until(`the list, ${what}`, () => page.evaluate(() => (window as any).shown[0] as number | undefined), 40_000);
    assert.ok(took < 5000, `${what}: ${CARDS} cards took ${Math.round(took)} ms after the answer`);
    assert.equal(await page.locator('#list li').count(), CARDS);
    return `${what}: ${Math.round(took)} ms`;
  };

  // The person's own tab, with nothing on it that moves.
  await shell.evaluate((url: string) => (window as any).agentShell.newTab(url), `${fixture.url}/article`);
  await app.page(url => url.endsWith('/article'));
  await until('the article in front', async () => (await active()).endsWith('/article'));
  const lines: string[] = [];

  const tab = await app.call('tabs', { action: 'new', url: `${fixture.url}/search?q=one` });
  assert.equal(tab.active, false);
  lines.push(await rendered('opened in the background', `${fixture.url}/search?q=one`));
  await app.call('navigate', { page: tab.id, url: `${fixture.url}/search?q=two` });
  lines.push(await rendered('navigated in the background', `${fixture.url}/search?q=two`));
  await app.call('navigate', { page: tab.id, url: `${other}/search?q=three` });
  lines.push(await rendered('on another site', `${other}/search?q=three`));
  assert.ok((await active()).endsWith('/article'), 'the person still has their tab');

  await shell.evaluate(() => (window as any).agentShell.openConsole('settings'));
  await until('Settings in front', async () => (await active()).includes('#/settings'));
  const [first, second] = await Promise.all(['four', 'five'].map(q => app.call('tabs', { action: 'new', url: `${fixture.url}/search?q=${q}` })));
  assert.deepEqual([first.active, second.active], [false, false]);
  lines.push(...await Promise.all([rendered('under Settings', `${fixture.url}/search?q=four`), rendered('a second job beside it', `${fixture.url}/search?q=five`)]));
  assert.ok((await active()).includes('#/settings'), 'the person still has Settings');
  assert.match((await app.call('read', { page: first.id })).text, new RegExp(`Product ${CARDS}`));

  // A tab nobody asked an agent for is an ordinary background tab.
  await shell.evaluate(async (url: string) => {
    const bridge = (window as any).agentShell, before = (await bridge.list()).find((item: any) => item.active).id;
    await bridge.newTab(url); await bridge.activate(before, true);
  }, `${fixture.url}/search?own`);
  const own = await app.page(url => url.endsWith('/search?own'));
  for (const id of [tab.id, first.id, second.id]) await app.call('tabs', { action: 'close', page: id });
  await sleep(4000);
  const from = await own.evaluate(() => (window as any).frames_ as number);
  await sleep(2000);
  const rate = (await own.evaluate(() => (window as any).frames_ as number) - from) / 2;
  assert.ok(rate < 20, `the person's own background tab still rests: ${rate} frames a second`);
  console.log([...lines, `the person's own background tab: ${rate} frames a second`].join('\n'));
  console.log('BACKGROUND PAINTING E2E PASS');
} finally {
  await app.stop();
  fixture.server.closeAllConnections();
  fixture.server.close();
}
