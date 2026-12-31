// The icon of a site in the tab strip (#508). The strip belongs to Waymark, so what it loads goes out past the proxy of the
// account and in the language of this computer. From opening a tab to closing it, and after a restart, everything reaches
// the site through the proxy; the strip shows the icon all the same, in the window and for Chrome and Edge; and no page of
// Waymark can load a picture from a site.
// Run: npm run build && npx tsx tests/site_icon_electron_e2e.ts
import assert from 'node:assert/strict';
import { createServer, request, type Server } from 'node:http';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from 'playwright-core';
import { findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { startElectronApp, until } from './fixtures/electronApp.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR42mM4YaNBEmIY1TCqYfhqAAAeBCwQMd+aqQAAAABJRU5ErkJggg==', 'base64');
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" rx="4" fill="#1a7f5a"/></svg>';
const seen: Array<{ path: string; proxied: boolean; language?: string; dest?: string; site?: string; cookie?: string; referer?: string }> = [];
const site = createServer((asked, answer) => {
  const path = asked.url!, { headers } = asked;
  seen.push({ path, proxied: headers['x-through-proxy'] === '1', language: headers['accept-language'], dest: headers['sec-fetch-dest'] as string, site: headers['sec-fetch-site'] as string, cookie: headers.cookie, referer: headers.referer });
  const send = (type: string, body: string | Buffer, status = 200) => answer.writeHead(status, { 'content-type': type, 'set-cookie': 'seen=1; SameSite=Strict' }).end(body);
  if (path === '/icon.svg') return send('image/svg+xml', SVG);
  if (path === '/moved.png') return answer.writeHead(302, { location: '/icon.png' }).end();
  if (path === '/favicon.ico' || path === '/icon.png') return send('image/png', PNG);
  if (path === '/none.ico') return send('text/html', 'Not found', 404);
  const icon = { '/named': '/icon.svg', '/moved': '/moved.png', '/without': '/none.ico' }[path];
  send('text/html', `<!doctype html><title>shop ${path}</title>${icon ? `<link rel="icon" href="${icon}">` : ''}<h1>${path}</h1>`);
});
const listen = async (server: Server) => { await new Promise<void>(done => server.listen(0, '127.0.0.1', done)); return (server.address() as { port: number }).port; };
const port = await listen(site);
const proxy = createServer((asked, answer) => {
  const to = new URL(asked.url!), onward = request({ host: '127.0.0.1', port: to.port, path: to.pathname, method: asked.method, headers: { ...asked.headers, 'x-through-proxy': '1' } }, reply => { answer.writeHead(reply.statusCode!, reply.headers); reply.pipe(answer); });
  onward.on('error', () => answer.destroy());
  asked.pipe(onward);
});
const through = `http://127.0.0.1:${await listen(proxy)}`;

// Whoever goes past the proxy arrives, too: the window finds this name on this computer, and every browser finds the other.
const WINDOW = `http://shop.test:${port}`, BROWSER = `http://shop.localhost:${port}`;
const engines = (['chrome', 'edge'] as const).filter(engine => findEngineExecutable(engine) || console.log(`no ${engine} on this computer, left out`));
const accounts = [{ profile: 'window', shop: WINDOW }, ...engines.map(engine => ({ profile: engine, shop: BROWSER }))];
const options = {
  args: ['--host-resolver-rules=MAP shop.test 127.0.0.1'],
  config: { profiles: Object.fromEntries(accounts.map(({ profile }) => [profile, { geo: 'JP', proxy: through, ...(profile === 'window' ? { engine: 'electron' } : { engine: profile, isolation: { extraArgs: ['--proxy-bypass-list=<-loopback>'] } }) }])) }
};
const shots = process.env.WAYMARK_E2E_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });

let app = await startElectronApp(options);
/** The icon a tab of the strip shows, by the words in its title; 0 for the usual sign. */
const iconOf = (shell: Page, title: string) => shell.locator('#tabs .tab').filter({ hasText: title }).first().evaluate(tab => tab.querySelector<HTMLImageElement>('.fav img')?.naturalWidth ?? 0);
const showsIcon = async (title: string, what: string) => { const shell = await app.shell(); await until(`the icon of ${what}`, async () => await iconOf(shell, title) > 0, 40_000); };
const only = (what: string) => {
  assert.deepEqual(seen.filter(item => !item.proxied), [], `${what}: everything reaches the site through the proxy`);
  return seen.splice(0);
};
try {
  // First each kind of browser alone, so that a fault names its place.
  for (const { profile, shop } of accounts) {
    const { id } = await app.call('tabs', { action: 'new', url: `${shop}/named`, profile });
    await showsIcon('shop /named', profile);
    if (shots) await (await app.shell()).screenshot({ path: join(shots, `strip-${profile}.png`) });
    await app.call('tabs', { action: 'close', page: id });
    const asked = only(`${profile}, from opening to closing`), { language } = asked.find(({ path }) => path === '/named')!;
    assert.match(language!, /^ja/, `${profile}: the language of the account`);
    assert.deepEqual(asked.filter(({ path }) => path === '/icon.svg'),
      [{ path: '/icon.svg', proxied: true, language, dest: 'image', site: 'same-origin', cookie: 'seen=1', referer: `${shop}/named` }], `${profile}: asked once, as a picture of the page`);
  }

  // A page that names none has the one at the usual address, one that has moved is followed, and none leaves the usual sign.
  const shell = await app.shell();
  for (const path of ['/plain', '/moved', '/without']) {
    const { id } = await app.call('tabs', { action: 'new', url: WINDOW + path, profile: 'window' });
    if (path === '/without') { await until('the icon that is missing', () => seen.some(item => item.path === '/none.ico')); assert.equal(await iconOf(shell, `shop ${path}`), 0, 'no icon'); }
    else await showsIcon(`shop ${path}`, path);
    // The icon belongs to the page. The next page of the tab does not keep it.
    if (path === '/moved') { await app.call('navigate', { page: id, url: `${WINDOW}/without` }); await until('the usual sign', async () => await iconOf(shell, 'shop /without') === 0); }
    await app.call('tabs', { action: 'close', page: id });
  }
  only('other icons');

  // Whatever a site puts into a page of Waymark: its policy lets nothing of a site in. The session of these pages reaches
  // nothing but this computer besides, where the console of another Waymark may be.
  for (const { profile, shop } of accounts) await app.call('tabs', { action: 'new', url: `${shop}/plain`, profile });
  const devtools = await app.devtools(), own = () => devtools.contexts().flatMap(context => context.pages()).filter(page => page.url().includes('agent-shell=1') || page.url().startsWith(app.base));
  // The view of a tab in Chrome or Edge comes after the tab.
  await until('the strip, the console and a view for each browser', () => own().filter(page => /agent-shell=1|\/home|\/copilot\//.test(page.url())).length === 2 + engines.length);
  const pages = own();
  await new Promise(done => setTimeout(done, 1500));
  only('one more tab for each');
  for (const page of pages) for (const address of [WINDOW, BROWSER]) {
    const tried = await page.evaluate(async from => {
      const image = new Image(), refused: string[] = [];
      document.addEventListener('securitypolicyviolation', event => refused.push(event.effectiveDirective));
      const picture = await new Promise(done => { image.onload = () => done('loaded'); image.onerror = () => done('refused'); image.src = `${from}/trap.png`; });
      const anything = await fetch(`${from}/trap.json`, { mode: 'no-cors' }).then(() => 'loaded', () => 'refused');
      return { picture, anything, policy: refused.includes('img-src') };
    }, address);
    assert.deepEqual(tried, { picture: 'refused', anything: 'refused', policy: true }, page.url());
  }
  assert.deepEqual(seen.splice(0), [], 'nothing was asked for');

  // The tabs come back at their first use after a restart.
  const open = [];
  for (const { profile, shop } of accounts) open.push({ profile, ...await app.call('tabs', { action: 'new', url: `${shop}/named`, profile }) as { id: number } });
  for (const { profile } of accounts) await until(`${profile} to be loaded`, () => seen.some(item => item.path === '/named') && profile);
  await new Promise(done => setTimeout(done, 1500));
  only('before the restart');
  await app.stop({ keep: true });
  app = await startElectronApp({ ...options, directory: app.directory });
  await app.devtools();
  for (const { profile, id } of open) {
    await app.call('read', { page: id });
    await showsIcon('shop /named', `${profile} after a restart`);
    if (shots) await (await app.shell()).screenshot({ path: join(shots, `strip-${profile}-again.png`) });
    await app.call('tabs', { action: 'close', page: id });
  }
  assert.ok(only('after a restart').some(({ path }) => path === '/named'), 'the pages were loaded again');
  console.log(`SITE ICON E2E PASS: the strip shows the icons of ${accounts.map(({ profile }) => profile).join(', ')}, before and after a restart, and nothing goes past the proxy`);
} finally {
  await app.stop();
  site.close(); site.closeAllConnections();
  proxy.close(); proxy.closeAllConnections();
}
process.exit(0);
