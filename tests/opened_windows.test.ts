import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { after, before } from 'node:test';
import { perceptionHarness, type PerceptionHarness } from './fixtures/perception.js';

// #182: a new tab exists only once its site has answered. The browser says at the click that one is coming, so a slow
// site, or a busy machine, does not make an action forget the tab it opened.
let h: PerceptionHarness, base = '';
const server = createServer((req, res) => {
  const send = (body: string) => { res.setHeader('content-type', 'text/html'); res.end(`<!doctype html>${body}`); };
  if (req.url!.startsWith('/slow')) { setTimeout(() => send(`<title>${req.url}</title>`), 900); return; }
  send(`<title>List</title><a id="link" href="/slow${req.url}" target="_blank">Open</a>
    <button id="two">Two</button><button id="none">None</button><button id="app">App</button>
    <button id="web" onclick="window.open('/ready')">Web</button><script>
    app.onclick = () => window.open('wmtest-none-1://window');
    two.onclick = () => { window.open('/slow/one'); window.open('/slow/two'); };
  </script>`);
});
before(async () => {
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  h = await perceptionHarness({}, config => { config.browser.settleMs = 250; });
});
after(async () => { await h.close(); server.closeAllConnections(); server.close(); });

const open = async (path: string) => (await h.runtime.tabs('new', undefined, base + path) as { id: number }).id;
const click = async (page: number, selector: string) => {
  const { opened = [] } = await h.runtime.act({ page, kind: 'click', selector } as never) as unknown as { opened?: Array<{ url: string }> };
  return opened.map(tab => new URL(tab.url).pathname).sort();
};

test('#182: a tab whose site answers slowly is reported, to the page that opened it', { timeout: 60_000 }, async () => {
  const pages = [await open('/a'), await open('/b'), await open('/c')];
  assert.deepEqual(await Promise.all(pages.map(page => click(page, '#link'))), [['/slow/a'], ['/slow/b'], ['/slow/c']]);
});

test('#182: a window that the browser blocks, and a click that opens none, are not waited for', { timeout: 60_000 }, async () => {
  const page = await open('/d');
  // One click may open one window. The second is announced as well and then blocked.
  const first = performance.now();
  assert.deepEqual(await click(page, '#two'), ['/slow/one']);
  const both = performance.now() - first, second = performance.now();
  assert.deepEqual(await click(page, '#none'), []);
  const none = performance.now() - second;
  assert.ok(both < 3000 && none < 2500, `${Math.round(both)} ms and ${Math.round(none)} ms`);
});

test('#518: the target a window for an app leaves behind is not waited for by later windows', { timeout: 60_000 }, async t => {
  const page = await open('/e'), took: number[] = [];
  const timed = async (selector: string, paths: string[]) => {
    const start = performance.now();
    assert.deepEqual(await click(page, selector), paths);
    return Math.round(performance.now() - start);
  };
  const plain = await timed('#none', []);
  await click(page, '#app');
  const popup = await timed('#web', ['/ready']);
  for (let i = 0; i < 2; i++) took.push(await timed('#link', ['/slow/e']));
  t.diagnostic(`ordinary ${plain} ms, window.open ${popup} ms, 900 ms site ${took} ms`);
  // A local popup must not spend the three-second window budget waiting for an app.
  assert.ok(popup - plain < 1500, `window.open added ${popup - plain} ms`);
  assert.ok(Math.min(...took) < 2800, `${took} ms, with a site that answers after 900`);
});
