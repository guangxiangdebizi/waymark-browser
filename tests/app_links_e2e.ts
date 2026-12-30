// Links that need an app (#497): an agent's click names the scheme and starts no program, in Chrome, in Edge and in a tab of
// the desktop window, whether this computer has a program for the scheme or not. A person's own click starts it as before.
// Run: npm run build && npx tsx tests/app_links_e2e.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { sleep, startElectronApp, until } from './fixtures/electronApp.js';
import { removeDir } from './fixtures/removeDir.js';

const windows = process.platform === 'win32', dir = mkdtempSync(join(tmpdir(), 'waymark-app-links-'));
const NONE = `wmtest-none-${process.pid}`, OWN = `wmtest-own-${process.pid}`, KEY = `HKCU\\Software\\Classes\\${OWN}`;
/** A program for one of the two schemes, for this account of the computer and this test only. It writes down that it ran. */
const ran = join(dir, 'ran.txt'), program = join(dir, 'program.cjs');
const runs = () => existsSync(ran) ? readFileSync(ran, 'utf8').trim().split('\n') : [];
if (windows) {
  writeFileSync(program, `require('fs').appendFileSync(${JSON.stringify(ran)}, process.argv[2] + '\\n')`);
  const add = (key: string, ...value: string[]) => execFileSync('reg', ['add', key, ...value, '/f'], { stdio: 'ignore' });
  add(KEY, '/ve', '/d', 'URL:Waymark test'); add(KEY, '/v', 'URL Protocol', '/d', '');
  add(`${KEY}\\shell\\open\\command`, '/ve', '/d', `"${process.execPath}" "${program}" "%1"`);
}
const site = createServer((request, response) => {
  const [path, scheme] = request.url!.split('?');
  if (path === '/redirect') { response.writeHead(302, { location: `${scheme}://redirect` }).end(); return; }
  response.setHeader('content-type', 'text/html; charset=utf-8');
  response.end(path === '/jumps' ? `<title>Jumps</title><body><p>In the app</p><script>setTimeout(() => { location.href = '${scheme}://jump'; }, 300)</script>`
    : `<title>Shop</title><body><a id="link" href="${scheme}://link">In the app</a> <button id="script" onclick="location.href='${scheme}://script'">Script</button>
      <button id="late" onclick="setTimeout(() => { location.href='${scheme}://late'; }, 900)">Late</button> <a id="intent" href="intent://item#Intent;scheme=${scheme};end">Intent</a>
      <a id="tab" target="_blank" href="${scheme}://tab">New tab</a> <button id="window" onclick="window.open('${scheme}://window')">Window</button>
      <a id="redirect" href="/redirect?${scheme}">Redirect</a> <button id="frame" onclick="document.body.append(Object.assign(document.createElement('iframe'), { src: '${scheme}://frame' }))">Frame</button>
      <button id="plain" onclick="document.title = 'pressed ' + (window.times = (window.times || 0) + 1)">Plain</button> <a id="web" href="/other">Web</a>`);
});
await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;

const engines = ['default', ...(['chrome', 'edge'] as const).filter(engine => findEngineExecutable(engine))];
const app = await startElectronApp({ config: { profiles: { chrome: { engine: 'chrome' }, edge: { engine: 'edge' } }, capabilities: { pacing: 'action.pacing.off' } } });
try {
  for (const profile of engines) {
    for (const scheme of windows ? [NONE, OWN] : [NONE]) {
      const where = `${profile}, ${scheme === OWN ? 'with' : 'without'} a program`;
      const { id } = await app.call('tabs', { action: 'new', url: `${base}/?${scheme}`, profile });
      const click = (selector: string) => app.call('act', { page: id, kind: 'click', selector });
      let times = 0;
      for (const how of ['link', 'script', 'intent', 'tab', 'window', 'redirect', 'frame']) {
        const reply = await click(`#${how}`), what = `${how} in ${where}: ${JSON.stringify(reply)}`;
        assert.deepEqual([reply.ok, reply.outcome, reply.appLink?.scheme], [true, 'observed', how === 'intent' ? 'intent' : scheme], what);
        // Chrome has no way to be kept from its question behind a redirect or in a frame. The tab is then good for another site.
        if (scheme === OWN && profile !== 'default' && ['redirect', 'frame'].includes(how)) {
          assert.match(reply.appLink.note, /asks the person/, what);
          await app.call('navigate', { page: id, url: 'about:blank' });
          await app.call('navigate', { page: id, url: `${base}/?${scheme}` });
          times = 0;
        }
        const next = await click('#plain');
        assert.deepEqual([next.after.title, next.appLink], [`pressed ${++times}`, undefined], `the next click arrives after ${what}`);
      }
      assert.equal((await click('#late')).appLink, undefined, where);
      await sleep(1000);
      assert.equal((await app.call('snapshot', { page: id })).appLink?.scheme, scheme, `a late jump in ${where}`);
      await click('#web');
      // Told with the page when it jumps that early, and else with the next look.
      const opened = await app.call('navigate', { page: id, url: `${base}/jumps?${scheme}` });
      await sleep(600);
      const looked = await app.call('snapshot', { page: id });
      assert.equal((opened.appLink ?? looked.appLink)?.scheme, scheme, `a page that jumps by itself in ${where}`);
      await app.call('tabs', { action: 'close', page: id });
      assert.deepEqual(runs(), [], where);
      console.log(`${where}: named, nothing started`);
    }
  }
  if (windows) {
    // The same tab right after an agent's press: this input comes from no act, as a person's does.
    const url = `${base}/?${OWN}#person`, { id } = await app.call('tabs', { action: 'new', url });
    assert.equal((await app.call('act', { page: id, kind: 'click', selector: '#link' })).appLink?.scheme, OWN);
    const page = await app.page(address => address === url), box = (await page.locator('#link').boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await until('the program a person started', () => runs().length);
    assert.deepEqual(runs(), [`${OWN}://link/`]);
  }
  console.log(`APP LINKS E2E PASS: ${engines.join(', ')}`);
} finally {
  if (windows) execFileSync('reg', ['delete', KEY, '/f'], { stdio: 'ignore' });
  await app.stop();
  site.closeAllConnections();
  site.close();
  removeDir(dir);
}
process.exit(0);
