// Tabs that a page of the desktop window opens by itself (#479). The new tab is the one Chromium made: its first request
// carries the cookies and the origin of a page that asked, not of a person who typed the address, the opener is there, and
// the persona is in place in the first document. In a computer's profile and in a phone's.
// Run: npm run build && npx tsx tests/opened_tabs_electron_e2e.ts
import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { Page } from 'playwright-core';
import { startElectronApp, until } from './fixtures/electronApp.js';

interface Asked { method: string; path: string; headers: IncomingHttpHeaders; body: string }
const asked: Asked[] = [];
const SEES = `({ zone: Intl.DateTimeFormat().resolvedOptions().timeZone, platform: navigator.platform, cores: navigator.hardwareConcurrency, languages: navigator.languages.join(),
  ua: navigator.userAgent, wide: screen.width, network: navigator.connection && navigator.connection.type, opener: !!window.opener })`;
const serve = async (page: (path: string) => string): Promise<{ server: Server; port: number }> => {
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', part => { body += part; });
    request.on('end', () => {
      const path = request.url ?? '/';
      if (path !== '/favicon.ico') asked.push({ method: request.method ?? 'GET', path, headers: request.headers, body });
      response.setHeader('content-type', 'text/html; charset=utf-8');
      if (path === '/sign-in') response.setHeader('set-cookie', ['strict=1; SameSite=Strict', 'lax=1; SameSite=Lax', 'free=1; SameSite=None; Secure']);
      response.end(`<!doctype html><title>${path}</title><script>window.first = ${SEES};</script>${page(path)}`);
    });
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return { server, port: (server.address() as { port: number }).port };
};
// Two names of this computer are two sites. The person is signed in at `bank`, and `other` is somebody else's.
const bank = await serve(path => path === '/answer' ? '<script>if (opener) opener.postMessage("signed in", "*"); close();</script>' : path);
const BANK = `http://localhost:${bank.port}`;
const other = await serve(() => `<body><form method="post" action="${BANK}/pay" target="_blank"><input type="hidden" name="to" value="other"><button id="send">Send</button></form>
  <p><a id="link" href="${BANK}/link" target="_blank">New tab</a> <a id="plain" href="${BANK}/plain">Same tab</a></p>
  <script>window.told = []; addEventListener('message', e => told.push(e.data));</script>`);
const OTHER = `http://127.0.0.1:${other.port}`;

const app = await startElectronApp({ config: { profiles: { japan: { geo: 'JP' }, phone: { geo: 'JP', cookies: { anonymous: true }, device: { form: 'phone', model: 'Pixel 7' } } } } });
const tabs = async () => { const { mine, otherAgents, user } = await app.call('tabs', { action: 'list' }); return [...mine, ...otherAgents, ...user] as Array<{ id: number; url: string; profile?: string }>; };
const cookies = (request: Asked) => (request.headers.cookie ?? '').split('; ').map(item => item.split('=')[0]).filter(Boolean).sort().join();
let round = 0;
try {
  await app.devtools();
  for (const profile of ['default', 'japan', 'phone']) {
    const mark = `?${profile}-${++round}`;
    await app.call('tabs', { action: 'new', url: `${BANK}/sign-in`, profile });
    const { id } = await app.call('tabs', { action: 'new', url: `${OTHER}/${mark}`, profile });
    const page = await app.page(url => url === `${OTHER}/${mark}`), own = await page.evaluate(SEES) as Record<string, unknown>;
    asked.length = 0;
    /** What the new tab's first request and first document looked like. */
    const opens = async (path: string, how: () => Promise<unknown>): Promise<{ request: Asked; tab: Page; first: Record<string, unknown> }> => {
      const before = new Set((await app.devtools()).contexts().flatMap(context => context.pages()));
      await how();
      const tab = await until(`${path} in ${profile}`, async () => (await app.devtools()).contexts().flatMap(context => context.pages()).find(item => !before.has(item) && item.url() === BANK + path));
      await tab.waitForLoadState('load');
      const requests = asked.splice(0).filter(item => item.path === path);
      assert.equal(requests.length, 1, `${path} in ${profile} is asked for once`);
      return { request: requests[0], tab, first: await tab.evaluate('first') as Record<string, unknown> };
    };
    const right = (what: string, { request, first }: Awaited<ReturnType<typeof opens>>, held: string) => {
      assert.equal(cookies(request), held, `${what} in ${profile}: cookies`);
      assert.equal(request.headers['sec-fetch-site'], 'cross-site', `${what} in ${profile}: Sec-Fetch-Site`);
      assert.equal(request.headers.referer, `${OTHER}/`, `${what} in ${profile}: Referer`);
      assert.equal(request.headers['user-agent'], own.ua, `${what} in ${profile}: User-Agent`);
      assert.equal(String(request.headers['accept-language']).split(/[,;]/)[0], String(own.languages).split(',')[0], `${what} in ${profile}: Accept-Language`);
      assert.deepEqual({ ...first, opener: false }, { ...own, opener: false }, `${what} in ${profile}: the first document has the persona of the page that opened it`);
    };

    const form = await opens('/pay', () => page.evaluate('document.forms[0].submit()'));
    right('a form that submits itself', form, 'free');
    assert.deepEqual([form.request.method, form.request.headers.origin, form.request.body], ['POST', OTHER, 'to=other']);
    assert.equal(form.first.opener, false, 'target=_blank gives no opener');
    const link = await opens('/link', () => page.evaluate('document.querySelector("#link").click()'));
    right('a link', link, 'free,lax');
    const script = await opens('/script', () => page.evaluate(`window.open('${BANK}/script') !== null`));
    right('window.open', script, 'free,lax');
    assert.equal(script.first.opener, true, 'window.open gives the new page its opener');

    // The ways of a person's hand: the wheel button, and Ctrl with a click, on a link and on the button of the form.
    const mouse = { ctrl: { modifiers: ['ControlOrMeta' as const] }, wheel: { button: 'middle' as const } };
    for (const [name, how] of Object.entries(mouse)) {
      const clicked = await opens('/plain', () => page.click('#plain', how));
      right(`a link with ${name}`, clicked, 'free,lax');
      await clicked.tab.close();
    }
    const sent = await opens('/pay', () => page.click('#send', mouse.ctrl));
    right('the form with ctrl', sent, 'free');
    assert.deepEqual([sent.request.method, sent.request.headers.origin, sent.request.body], ['POST', OTHER, 'to=other']);
    await sent.tab.close();

    // A page inside the opener's reach, before and after it has a document, and while the opener keeps the renderer busy.
    const blob = `URL.createObjectURL(new Blob(['<script>window.first = ' + ${JSON.stringify(SEES)} + '</' + 'script>'], { type: 'text/html' }))`;
    const alone = new Set((await app.devtools()).contexts().flatMap(context => context.pages()));
    await page.evaluate(`void window.open(${blob}, '_blank', 'noopener')`);
    const apart = await until('the blob on its own', async () => (await app.devtools()).contexts().flatMap(context => context.pages()).find(item => !alone.has(item) && item.url().startsWith('blob:')));
    assert.deepEqual(await until('its document', () => apart.evaluate('window.first')), { ...own, opener: false }, `a blob on its own in ${profile}`);
    await apart.close();
    for (const code of [`(() => { const tab = window.open(''), seen = tab.eval(${JSON.stringify(SEES)}); tab.close(); return seen; })()`,
      `new Promise(done => { const tab = window.open(${blob}); for (const start = Date.now(); Date.now() - start < 200;); setTimeout(() => { done(tab.first); tab.close(); }, 1000); })`]) {
      const seen = await page.evaluate(code) as Record<string, unknown>;
      assert.deepEqual({ ...seen, opener: false }, { ...own, opener: false }, `what the opener finds in its tab in ${profile}`);
    }

    // A page that opens itself once more is of the site: it keeps every cookie.
    const again = await opens('/again', () => link.tab.evaluate(`window.open('/again')`));
    assert.equal(cookies(again.request), 'free,lax,strict', 'a page of the site itself');

    // Everything of them is a tab of this profile, and they close in the window as well as by themselves.
    const listed = (await tabs()).filter(tab => tab.url.startsWith(BANK) && !tab.url.endsWith('/sign-in'));
    assert.deepEqual(listed.filter(tab => (tab.profile ?? 'default') === profile).map(tab => new URL(tab.url).pathname).sort(), ['/again', '/link', '/pay', '/script']);
    for (const tab of listed) await app.call('tabs', { action: 'close', page: tab.id });
    await page.evaluate(`void window.open('${BANK}/answer')`);
    await until('the answer of a window that closes itself', () => page.evaluate('told.includes("signed in")'));
    await until('it is gone', async () => !(await tabs()).some(tab => tab.url.endsWith('/answer')));
    // The page that opened a tab may go; the tab stays.
    const kept = await opens('/kept', () => page.evaluate(`void window.open('${BANK}/kept')`));
    await app.call('tabs', { action: 'close', page: id });
    assert.equal(kept.tab.isClosed(), false);
    assert.equal(await kept.tab.evaluate('1 + 1'), 2, 'a tab outlives the one that opened it');
    await app.call('tabs', { action: 'close', page: (await tabs()).find(tab => tab.url.endsWith('/kept'))!.id });
    console.log(`${profile}: a form, a link and window.open ask as the page that opened them, with the persona from the first document on`);
  }
  assert.deepEqual(app.ledgerFile(event => ['persona.apply_failed', 'persona.detached'].includes(event.action)).map(event => [event.action, event.detail]), [], 'the persona went on every tab');
  console.log('OPENED TABS ELECTRON E2E PASS');
} catch (error) { console.error(error); console.error(app.log().slice(-3000)); process.exitCode = 1; }
finally { bank.server.closeAllConnections(); bank.server.close(); other.server.closeAllConnections(); other.server.close(); await app.stop(); }
