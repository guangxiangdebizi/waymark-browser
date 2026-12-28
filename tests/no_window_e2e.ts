import assert from 'node:assert/strict';
import { join } from 'node:path';
import { paintAtRest, FINE } from './fixtures/windowPaint.js';
import { endAll, PRELOAD, root, watch } from './fixtures/desktopStart.js';
import { servePages, sleep, startElectronApp, until } from './fixtures/electronApp.js';

// #338: work gives the same with a window on the desktop and without one. The same steps run in two apps, one start with
// its window behind and one with none, and what the page and the caller saw has to be equal. Then the window is called, and
// closed again. A page at rest is looked at each time: a window that Chromium takes for hidden never shows it to anybody.
// Run: npm run build && node scripts/run-e2e.mjs no_window
const work = `<title>Work</title><style>body{margin:0;font:16px sans-serif}button,input,a{margin:20px;padding:10px 20px}#far{margin-top:2400px}</style>
<input id="name"><button id="go">Go</button><a id="next" href="/next" target="_blank">Next</a><button id="ask">Ask</button>
<a id="file" download="list.csv" href="data:text/csv,a,b">File</a><button id="far">Far below</button>
<script>
  const log = window.log_ = []; let frames = 0; const tick = () => { frames++; requestAnimationFrame(tick); }; requestAnimationFrame(tick);
  window.frames_ = () => frames;
  // Where in the window and on the screen a click lands: the offset between the two is the place of the page in its window.
  for (const id of ['go', 'far']) document.getElementById(id).addEventListener('click', e => log.push([id, e.isTrusted, e.screenX - e.clientX, e.screenY - e.clientY, scrollY > 0]));
  document.getElementById('ask').onclick = () => { log.push(['ask', confirm('Really?')]); };
  for (const type of ['resize', 'blur', 'focus']) addEventListener(type, () => log.push([type]));
  addEventListener('visibilitychange', () => log.push([document.visibilityState]));
  window.facts = () => ({ inner: [innerWidth, innerHeight], outer: [outerWidth, outerHeight], at: [screenX, screenY], dpr: devicePixelRatio, screen: [screen.width, screen.height, screen.availWidth, screen.availHeight],
    visible: document.visibilityState, focus: document.hasFocus(), pointer: matchMedia('(pointer: fine)').matches, hover: matchMedia('(hover: hover)').matches });
</script>`;
const post = '<title>Post</title><form onsubmit="event.preventDefault(); document.title = \'Sent\'"><textarea name="text">Hello</textarea><button name="go" value="1">Publish</button></form>';
const site = await servePages({ '/work': work, '/next': '<title>Next</title><p>Here</p>', '/post': post });

type Facts = { inner: number[]; outer: number[]; visible: string };
type App = Awaited<ReturnType<typeof startElectronApp>>;

const atRest = (app: App) => paintAtRest(app, site);

/**
 * A question to the person and a guide are windows of their own over the main one. Without that they do not stand on the
 * bare desktop; a question waits, is answered anywhere else, and is there when the window comes.
 */
async function overTheWindow(app: App, screen: ReturnType<typeof watch>, show: () => Promise<unknown>): Promise<void> {
  assert.equal((await app.post('/api/safety', { mode: 'review-writes', confirmTimeoutMs: 60_000 })).ok, true);
  const tab = await app.call('tabs', { action: 'new', url: `${site.url}/post` }), page = await app.page(url => url === `${site.url}/post`);
  await app.post('/api/tabs/activate', { id: tab.id });
  await until('the window', () => screen.sees());
  screen.person('close');
  await until('the window to go', () => !screen.sees());
  await app.call('act', { page: tab.id, kind: 'guide', selector: 'button', shape: 'box', value: 'Here' });
  const publish = app.tryCall('act', { page: tab.id, kind: 'click', selector: 'button' });
  await until('the question', async () => (await (await fetch(`${app.base}/api/safety/pending`)).json() as { pending: unknown[] }).pending.length === 1);
  await sleep(1200);
  assert.equal(screen.over(), false, 'nothing stands on the desktop without the window');
  await show();
  await until('what belongs to the window', () => screen.over());
  const pill = await app.page(url => url.includes('confirm-pill.html'));
  await until('the question in it', async () => /Publish/.test(await pill.locator('#pill-card').innerText().catch(() => '')));
  screen.person('close');
  await until('it to go along', () => !screen.over() && !screen.sees());
  await show();
  await until('it to be back', () => screen.over());
  await pill.locator('#btn-allow').click();
  const { ok, value } = await publish;
  assert.ok(ok, JSON.stringify(value));
  await page.waitForFunction(() => document.title === 'Sent');
}
const testMinimised = process.platform === 'win32' && process.env.TEST_EXCLUSIVE_DESKTOP === '1';
process.env.WAYMARK_ELECTRON_ARGS = `${process.env.WAYMARK_ELECTRON_ARGS ?? ''} -r ${PRELOAD}${testMinimised ? ' --test-minimised-owner' : ''}`;
async function run(way: 'behind' | 'none') {
  const seen = join(root, `${way}.jsonl`), screen = watch(seen), app = await startElectronApp({ env: { WAYMARK_START_WINDOW: way, TEST_SEEN: seen } });
  try {
    // The side panel opens and closes with the tab in front, which would change the size of the pages in between.
    const shell = await app.shell();
    await shell.evaluate(() => (window as any).agentShell.setPanel(false));
    const open = async (path: string) => {
      const tab = await app.call('tabs', { action: 'new', url: site.url + path }), page = await app.page(url => url === site.url + path);
      return { id: tab.id as number, page, facts: await page.evaluate(() => (window as any).facts()) as Facts };
    };
    const one = await open('/work'), act = async (more: object) => await app.call('act', { page: one.id, kind: 'click', ...more });
    await act({ selector: '#go' });
    await act({ selector: '#far' });
    const { dialogsHandled } = await act({ selector: '#ask', onDialog: 'accept' });
    await app.call('act', { page: one.id, kind: 'fill', selector: '#name', value: 'Müller' });
    const { downloads } = await act({ selector: '#file' });
    const { opened } = await act({ selector: '#next' });
    const from = await one.page.evaluate(() => (window as any).frames_() as number);
    await sleep(2000);
    const rate = (await one.page.evaluate(() => (window as any).frames_() as number) - from) / 2;
    assert.ok(rate > 25, `${way}: ${rate} frames a second in a tab that is worked in`);
    const shot = await app.call('screenshot', { page: one.id }), two = await open('/work?two');
    assert.ok(shot.bytes > 2000, `${way}: the picture shows something (${shot.bytes} bytes)`);
    for (const { inner, outer } of [one.facts, two.facts]) assert.ok(outer[0] >= inner[0] && outer[1] > inner[1], `${way}: a window is no smaller than its page: ${outer} around ${inner}`);
    const got = {
      facts: [one.facts, two.facts, await one.page.evaluate(() => (window as any).facts())], log: await one.page.evaluate(() => (window as any).log_ as unknown[][]),
      name: await one.page.inputValue('#name'), dialog: dialogsHandled.map(({ type, message, answer }: Record<string, string>) => [type, message, answer]),
      downloads: downloads.map(({ filename, name }: Record<string, string>) => filename ?? name), opened: opened.map(({ title }: { title: string }) => title), shot: [shot.width, shot.height]
    };
    assert.deepEqual(await atRest(app), FINE, way);
    await shell.evaluate(() => (window as any).agentShell.setPanel(false));
    assert.equal(screen.sees(), way === 'behind' || process.platform !== 'win32');
    if (way === 'behind' && testMinimised) {
      screen.person('minimize');
      await until('minimise and transfer the taskbar button', () => screen.windows().includes('minimize') && screen.last()?.taskbar === false);
      assert.deepEqual(await atRest(app), FINE, 'minimised');
    }
    if (way === 'none') {
      // The person asks for it: the page keeps its size, and the tab they choose is where the window says it is.
      const before = got.log.length;
      const show = async () => await (await fetch(`${app.base}/api/window/show`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-waymark-local-settings': '1' }, body: '{}' })).json();
      assert.deepEqual(await show(), { ok: true, window: true });
      await sleep(500);
      assert.deepEqual((await one.page.evaluate(() => (window as any).log_ as unknown[][])).slice(before), [], 'a page notices nothing');
      await app.post('/api/tabs/activate', { id: one.id });
      const inner = await until('the tab in front', async () => (await shell.evaluate(() => (window as any).agentShell.list()) as Array<{ url: string; active: boolean }>).some(tab => tab.active && tab.url.endsWith('/work')) && (await one.page.evaluate(() => (window as any).facts()) as Facts).inner);
      const room = await shell.evaluate(() => { const at = document.querySelector('#pagezone')!.getBoundingClientRect(); return [at.width, at.height]; });
      assert.ok(inner[0] <= room[0] && inner[0] > room[0] - 40 && inner[1] <= room[1] && inner[1] > room[1] - 90, `the page (${inner}) fills its place in the window (${room})`);
      assert.deepEqual(await atRest(app), FINE, 'called');
      if (process.platform === 'win32') {
        screen.person('close');
        await until('the window to go', () => !screen.sees());
        assert.deepEqual(await atRest(app), FINE, 'closed again');
        await overTheWindow(app, screen, show);
      }
    }
    return got;
  } finally { await app.stop(); }
}

try {
  const shown = await run('behind'), none = await run('none');
  assert.deepEqual(none, shown);
  console.log(JSON.stringify(none));
  console.log('NO WINDOW E2E PASS');
} finally { site.server.closeAllConnections(); site.server.close(); await endAll(); }
