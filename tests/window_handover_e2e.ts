import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { installerRestart } from '../src/app/installerRestart.js';
import { findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { Desktop, type Tab } from './fixtures/handover/desktop.js';
import { inTransit, restless, type Look } from './fixtures/handover/restless.js';
import { browsersOf, keepersOf, noChromium, site, sleep, slow, until } from './fixtures/handover/rig.js';

// #496: an update of the desktop app leaves the browsers it drives open, and its window has their tabs again. Real Electron
// and Chromium, one app after the other on the same data. Build first.
const live = { skip: noChromium, timeout: 300_000 }, PATIENCE = slow ? 3 : 1;
const PAGE = (path: string) => `<title>Page ${path}</title><textarea id="draft"></textarea><script>window.count = 0; setInterval(() => { window.count += 1; }, 20)</script>`;
const RECORD = 'engine-chromium/waymark-browser-handover.json';

/** What a person sees in the strip. A page of Waymark itself is opened anew. A tab of the window's own engine is in its place and loads when it is used, as after any restart. */
const seen = (tabs: Tab[]) => tabs.map(({ url, title, active, owner, profile, canGoBack }) => profile === 'own' ? { profile } : { url, title, owner, ...(url.includes('/home') ? {} : { canGoBack }), ...(profile ? { profile } : {}), ...(active ? { active } : {}) });

async function desktop(t: TestContext, settings: Record<string, any> = {}) {
  const app = await Desktop.create(t, { ...settings, taskSettings: { notifyWhenStuck: false }, browser: { engine: 'chromium', openHomeOnStartup: true, ambientMouse: { enabled: false }, ...settings.browser } });
  const { url, hits } = await site(t, PAGE);
  return { app, url, hits };
}
const nothingLeft = async (app: Desktop, ms = 12_000 * PATIENCE) => {
  await until('the browser is gone', () => !browsersOf(app.root).length, ms);
  await until('the keeper is gone', () => !keepersOf(app.root).length, 5000 * PATIENCE);
  assert.equal(existsSync(join(app.profile, RECORD)), false);
};

test('#496: an update keeps the browsers of the app, what is typed in them, and the tabs of the window in their order', live, async t => {
  const { app, url, hits } = await desktop(t, { profiles: { shop: { engine: 'chromium', persona: 'on', geo: 'JP', proxy: 'direct' }, own: { engine: 'electron', proxy: 'direct' }, far: { engine: 'chromium', persona: 'off', proxy: 'http://user:fixture@127.0.0.1:9' } } });
  await app.start();
  await app.connect();
  const open = async (path: string, profile?: string) => (await app.json('tabs', { action: 'new', url: url + path, ...(profile ? { profile } : {}) })).id as number;
  const first = await open('first'), shop = await open('shop', 'shop'), last = await open('last'), far = await open('far', 'far');
  // One that the person opened in the window's own engine, and the page of the console; then they put things in their order.
  await app.shell(`newTab('${url}own', 'own')`);
  await app.shell(`newTab('http://127.0.0.1:${app.port}/home#/tabs')`);
  const tab = (tabs: Tab[], end: string) => tabs.find(item => item.url.endsWith(end))!.id;
  await app.evaluate('history.pushState(1, "", "/first"); 1', { page: first });
  await until('the button that goes back knows it', async () => (await app.strip()).find(item => item.url.endsWith('/first'))?.canGoBack);
  await until('every tab has its title', async () => (await app.strip()).every(item => item.title && item.title !== item.url));
  let tabs = await app.strip();
  await app.shell(`move(${tab(tabs, '/last')}, ${tab(tabs, '/first')})`);
  await app.shell(`move(${tab(tabs, '/own')}, ${tab(tabs, '/home#/tabs')})`);
  await app.shell(`activate(${tab(tabs, '/shop')})`);
  tabs = await app.strip();
  assert.deepEqual(tabs.map(item => new URL(item.url).pathname), ['/home', '/last', '/first', '/shop', '/far', '/own', '/home']);
  for (const page of [first, shop, far]) await app.evaluate(`draft.value = "half a letter ${page}"; window.mark = "same document"; 1`, { page });
  const mine = async () => (await app.json('tabs', { action: 'list' })).mine.map(({ id, url, openedBy }: any) => ({ id, url, session: openedBy.session }));
  const before = await mine(), browsers = browsersOf(app.root).sort(), asked = hits.length;
  assert.equal(browsers.length, 3);

  const { handover } = await app.api('GET', '/api/restart');
  assert.deepEqual(handover.profiles.map(({ profile, engine, reason }: any) => [profile, engine, Boolean(reason)]).sort(), [['default', 'chromium', false], ['default', 'electron', true], ['far', 'chromium', false], ['shop', 'chromium', false]]);
  assert.deepEqual(handover.blockers, [], 'what is typed in a tab that stays open is no work in progress');

  // Twice: what came through one update is as good for the next.
  for (const round of [1, 2]) {
    const left = await app.leave();
    assert.deepEqual(left.handover.map(({ profile, engine, result }: any) => [profile, engine, result]).sort(), [['default', 'chromium', 'handed_over'], ['default', 'electron', 'restarted'], ['far', 'chromium', 'handed_over'], ['shop', 'chromium', 'handed_over']]);
    assert.equal(app.record(join(app.profile, 'engine-chromium')).version, 2);
    await app.start();
    assert.deepEqual(browsersOf(app.root).sort(), browsers, `round ${round}: the same browser processes`);
    assert.deepEqual((await app.api('GET', '/api/restart')).handover.last.browsers.filter(({ engine }: any) => engine === 'chromium').map(({ result }: any) => result), ['handed_over', 'handed_over', 'handed_over']);
    await until('the pages of Waymark are there', async () => (await app.strip()).every(item => item.title));
    assert.deepEqual(seen(await app.strip()), seen(tabs), `round ${round}: the strip`);
    assert.deepEqual(await mine(), before, 'the client goes on in its session, its tabs are its own');
    for (const page of [first, shop, far]) assert.deepEqual(await app.evaluate('[draft.value, window.mark]', { page }), [`half a letter ${page}`, 'same document']);
    assert.equal(await app.evaluate('Intl.DateTimeFormat().resolvedOptions().timeZone', { page: shop }), 'Asia/Tokyo');
    assert.equal(hits.length, asked, 'no page was loaded again');
    assert.ok(await app.picture(shop), 'the tab in front shows its page');
    await until('the keepers have ended', () => !keepersOf(app.root).length);
  }

  if (process.env.WAYMARK_E2E_SHOTS) await app.inWindow(async shell => { await shell.screenshot({ path: join(process.env.WAYMARK_E2E_SHOTS!, 'strip.png') }); });
  // The tabs in the window are the real ones: chosen by an agent, closed by the person.
  await app.call('tabs', { action: 'activate', page: last });
  assert.equal((await app.strip()).find(item => item.active)?.url, `${url}last`);
  await app.shell(`close(${tab(await app.strip(), '/first')})`);
  await until('the tab is closed in its browser', async () => !(await mine()).some(({ id }: any) => id === first));
  await app.json('tabs', { action: 'new', url: `${url}new` });
  assert.deepEqual((await app.strip()).map(({ url, profile }) => profile === 'own' ? 'own' : new URL(url).pathname), ['/home', '/last', '/shop', '/far', '/new', 'own', '/home']);
  await app.stop();
  await nothingLeft(app);
});

/** The app with a tab for each path, something typed in the first, and the page of Waymark beside them. */
async function withTabs(t: TestContext, paths: string[], settings: Record<string, any> = {}) {
  const lab = await desktop(t, settings), { app, url } = lab;
  await app.start();
  await app.connect();
  const ids: number[] = [];
  for (const path of paths) ids.push((await app.json('tabs', { action: 'new', url: url + path })).id);
  await app.evaluate('draft.value = "half a letter"; 1', { page: ids[0] });
  return { ...lab, ids };
}
/** As before #496: the tabs wait under their numbers, none is in the window, and each loads when it is used. */
async function cameBack({ app, url, ids }: { app: Desktop; url: string; ids: number[] }, paths: string[]) {
  assert.deepEqual((await app.strip()).map(tab => new URL(tab.url).pathname), ['/home']);
  assert.deepEqual(await app.evaluate('[location.href, draft.value]', { page: ids[0] }), [url + paths[0], '']);
  assert.deepEqual((await app.strip()).map(tab => tab.url).slice(1), [url + paths[0]], 'it is in the window again');
}

test('#496: the installer hands the browsers of the app to the version it has put there', live, async t => {
  const { app, ids, hits } = await withTabs(t, ['a', 'b']), tabs = seen(await app.strip()), [browser] = browsersOf(app.root), asked = hits.length;
  assert.deepEqual(await installerRestart(app.root, { returns: false }), { code: 11, count: 1 }, 'where nobody starts it again, the text would be lost');
  assert.deepEqual(await installerRestart(app.root), { code: 0 });
  const { deadline, createdAt } = app.record(join(app.profile, 'engine-chromium'));
  assert.ok(Date.parse(deadline) - Date.parse(createdAt) > 290_000, 'a first start from new files takes its time');
  await app.start();
  assert.deepEqual(browsersOf(app.root), [browser]);
  assert.equal(await app.evaluate('draft.value', { page: ids[0] }), 'half a letter');
  await until('the page of Waymark is there', async () => (await app.strip()).every(item => item.title));
  assert.deepEqual(seen(await app.strip()), tabs);
  assert.equal(hits.length, asked);
  await app.stop();
  await nothingLeft(app);
});

test('#496: a new version that does not start in time leaves no browser, and the tabs come back as before', live, async t => {
  const lab = await withTabs(t, ['a', 'b']), { app } = lab;
  assert.equal((await app.leave({ seconds: 2 })).handover.find(({ engine }: any) => engine === 'chromium').result, 'handed_over');
  await nothingLeft(app);
  await app.start();
  assert.match((await app.api('GET', '/api/restart')).handover.last.browsers.find(({ engine }: any) => engine === 'chromium').reason, /closed before this Waymark was ready/);
  await cameBack(lab, ['a', 'b']);
  await app.stop();
  await nothingLeft(app);
});

test('#496: a browser that does not fit any more is closed, and only its tabs leave the window', live, async t => {
  const { app, url, ids } = await withTabs(t, ['a', 'b'], { profiles: { shop: { engine: 'chromium', persona: 'off', proxy: 'direct' } } });
  const shop = (await app.json('tabs', { action: 'new', url: `${url}shop`, profile: 'shop' })).id;
  await app.evaluate('draft.value = "kept"; 1', { page: shop });
  await app.leave();
  const engine = join(app.profile, 'engine-chromium');
  writeFileSync(app.recordFile(engine), JSON.stringify({ ...app.record(engine), engineVersion: '99.0.0.1' }));
  await app.start();
  const { browsers } = (await app.api('GET', '/api/restart')).handover.last;
  assert.deepEqual(browsers.filter(({ engine }: any) => engine === 'chromium').map(({ profile, result }: any) => [profile, result]).sort(), [['default', 'restarted'], ['shop', 'handed_over']], JSON.stringify(browsers));
  assert.deepEqual((await app.strip()).map(tab => new URL(tab.url).pathname), ['/home', '/shop']);
  assert.equal(await app.evaluate('draft.value', { page: shop }), 'kept');
  assert.equal(await app.evaluate('location.href', { page: ids[1] }), `${url}b`);
  assert.deepEqual((await app.strip()).map(tab => new URL(tab.url).pathname), ['/home', '/shop', '/b']);
  await app.stop();
  await nothingLeft(app);
});

test('#496: whoever dies while the browser changes hands, it does not stay behind', { ...live, concurrency: 2 }, async t => {
  await Promise.all(([['off', '+100'], ['on', '+400'], ['on', 'before gone']] as const).map(([persona, step]) => t.test(`the app that leaves, ${step}, persona ${persona}`, async t => {
    const { app } = await desktop(t, { browser: { persona, geo: 'JP' } });
    app.dies = step;
    await app.start();
    await app.connect();
    await app.json('tabs', { action: 'new', url: 'about:blank' });
    assert.equal(browsersOf(app.root).length, 1);
    await app.leave({ seconds: 2, force: true }).catch(() => undefined);
    await app.running!.exited;
    await nothingLeft(app);
  })));
  await Promise.all(([['off', 'after claim'], ['on', 'after yield'], ['on', 'after release'], ['off', 'mirror']] as const).map(([persona, step]) => t.test(`the app that comes, ${step}, persona ${persona}`, async t => {
    const lab = await withTabs(t, ['a'], { browser: { persona, geo: 'JP' } }), { app } = lab;
    await app.leave();
    assert.equal(browsersOf(app.root).length, 1);
    app.dies = step;
    await assert.rejects(app.start(), /Waymark ended|not within|Not within/);
    await app.running!.exited;
    await nothingLeft(app);
    // The one after it starts as after any crash.
    if (step === 'mirror') { await app.start(); await app.connect(); await cameBack(lab, ['a']); await app.stop(); }
  })));
});

test('#496: a tab of Chromium stays there, also where its profile opens tabs in the window\'s own engine from now on', live, async t => {
  const { app, url, hits } = await desktop(t);
  await app.start();
  // A person's: tabs of agents wait after a restart, those of a person are put into the window at once.
  await app.shell(`newTab('${url}a')`);
  await until('the page', async () => (await app.strip()).at(-1)!.title === 'Page /a');
  const tabs = seen(await app.strip()), browsers = browsersOf(app.root), asked = hits.length;
  assert.equal(browsers.length, 1);
  await app.leave();
  await app.start({ engine: 'electron' });
  await until('the page of Waymark is there', async () => (await app.strip()).every(item => item.title));
  assert.deepEqual(seen(await app.strip()), tabs);
  assert.deepEqual([browsersOf(app.root), hits.length], [browsers, asked]);
  await app.stop();
  await nothingLeft(app);
});

test('#496: a site that never stands still sees the persona across the update, and never this computer', live, async t => {
  const { looks, moves, requests, url } = await restless(t), { app } = await desktop(t, { browser: { persona: 'on', geo: 'JP' } });
  await app.start();
  await app.connect();
  await app.call('tabs', { action: 'new', url });
  await until('the site is on its way', () => moves.length > 3);
  assert.equal((await app.leave({ force: true })).handover.find(({ engine }: any) => engine === 'chromium').result, 'handed_over');
  const left = Date.now();
  await sleep(2500);
  // Between the two nothing runs and nothing is asked for. A request that was sent before arrives a little later.
  assert.deepEqual([looks.filter(({ at }) => at > left), requests.filter(({ at }) => at > left + 150)], [[], []]);
  await app.start();
  await until('it goes on', () => moves.some(at => at > left) && looks.filter(({ at }) => at > left).length > 100);
  const persona = looks.find(({ who }) => who === 'page')!, after = looks.filter(({ at }) => at > left), moved = Math.min(...moves.filter(at => at > left));
  assert.deepEqual([persona.seen.zone, persona.seen.locale], ['Asia/Tokyo', 'ja-JP'], 'not this computer\'s');
  const same = ({ seen, header, screen }: Look) => JSON.stringify([seen, header, screen ?? persona.screen]) === JSON.stringify([persona.seen, persona.header, persona.screen]);
  // Until the page moves on: Chrome itself shows an old document the machine for a moment then, in ordinary running too (issue_142_identity.test.ts).
  if (!inTransit({ looks, moves }, after[0].at)) assert.deepEqual(after.filter(look => look.at <= moved && !same(look)), []);
  assert.deepEqual([...new Set(requests.filter(({ at, path }) => at > left && ['/', '/frame', '/worker.js'].includes(path)).map(({ header }) => JSON.stringify(header)))], [JSON.stringify(persona.header)]);
  await app.stop();
  await nothingLeft(app);
});

test('#496: from server mode to the app and back: the tabs are in the window by their numbers', { ...live, skip: live.skip || (findEngineExecutable('chrome') ? false : 'No Google Chrome on this host') }, async t => {
  const { app, url } = await desktop(t, { profiles: { shop: { engine: 'chrome', persona: 'off', proxy: 'direct' } }, browser: { openHomeOnStartup: false } });
  app.asServer = true;
  await app.start();
  await app.connect();
  const ids: number[] = [];
  for (const path of ['a', 'b']) ids.push((await app.json('tabs', { action: 'new', url: url + path, profile: 'shop' })).id);
  await app.evaluate('draft.value = "half a letter"; 1', { page: ids[0] });
  const browsers = browsersOf(app.root);
  for (const asServer of [false, true]) {
    await app.leave();
    app.asServer = asServer;
    await app.start();
    if (!asServer) assert.deepEqual((await app.strip()).map(tab => new URL(tab.url).pathname), ['/a', '/b']);
    assert.ok(browsersOf(app.root).every(pid => browsers.includes(pid)), 'the same browser');
    assert.equal(await app.evaluate('draft.value', { page: ids[0] }), 'half a letter');
  }
  app.asServer = false;
  await app.running!.proc.kill();
  await nothingLeft(app);
});
