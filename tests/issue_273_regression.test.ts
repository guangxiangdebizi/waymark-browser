import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { startStealthCdpProxy } from '../src/browser/engine/StealthCdpProxy.js';
import { imageSize } from '../src/browser/media/imageSize.js';
import { replaceProfiles } from '../src/profiles.js';
import { installed, netRuntime } from './fixtures/netRuntime.js';

// #273: for a picture Chrome gives a tab with a screen of its own another view size, and puts the old one back when the
// picture is done. A second one that waits for its frame at that moment shows the page several times at scale 1. The
// ledger takes a picture of every new tab, so the first one an agent asked for often was such a second one.
const { wsServer: Server } = createRequire(import.meta.url)(join(dirname(createRequire(import.meta.url).resolve('playwright-core/package.json')), 'lib', 'utilsBundle.js'));

test('pictures of one tab are taken one after the other, whoever asks, and other tabs do not wait (#273)', async t => {
  const browser = createServer(), upstream = new Server({ server: browser }), asked: Array<{ id: number; sessionId: string }> = [];
  let socket: any;
  upstream.on('connection', (one: any) => { socket = one; one.on('message', (data: Buffer) => {
    const message = JSON.parse(data.toString());
    if (message.method === 'Page.captureScreenshot') asked.push(message); else one.send(JSON.stringify({ id: message.id, result: {}, ...(message.sessionId ? { sessionId: message.sessionId } : {}) }));
  }); });
  await new Promise<void>(done => browser.listen(0, '127.0.0.1', done));
  const proxy = await startStealthCdpProxy(`http://127.0.0.1:${(browser.address() as AddressInfo).port}`);
  t.after(async () => { await proxy.close(); for (const one of upstream.clients) one.terminate(); browser.closeAllConnections(); browser.close(); });
  const client = new WebSocket(`${proxy.endpoint.replace(/^http/, 'ws')}/devtools/browser/x`), got: Array<{ id: number; data: string }> = [];
  client.onmessage = ({ data }) => { const message = JSON.parse(String(data)); if (message.result?.data) got.push({ id: message.id, data: message.result.data }); };
  await new Promise(done => { client.onopen = done; });
  const soon = () => new Promise(done => setTimeout(done, 60)), send = (id: number, sessionId: string, method = 'Page.captureScreenshot') => client.send(JSON.stringify({ id, method, params: {}, sessionId }));
  send(1, '', 'Browser.getVersion');
  await soon();
  for (const [sessionId, targetId] of [['owner', 'A'], ['guest', 'A'], ['leaves', 'A'], ['last', 'A'], ['other', 'B']]) socket.send(JSON.stringify({ method: 'Target.attachedToTarget', params: { sessionId, waitingForDebugger: false, targetInfo: { targetId, type: 'page', url: 'http://a.test/', title: '', attached: true } } }));
  await soon();
  for (const [i, sessionId] of ['owner', 'guest', 'leaves', 'last', 'other'].entries()) send(10 + i, sessionId);
  await soon();
  assert.deepEqual(asked.map(item => item.sessionId), ['owner', 'other']);
  socket.send(JSON.stringify({ method: 'Target.detachedFromTarget', params: { sessionId: 'leaves', targetId: 'A' } }));
  const answer = (i: number) => socket.send(JSON.stringify({ id: asked[i].id, result: { data: `picture ${i}` }, sessionId: asked[i].sessionId }));
  answer(0); await soon();
  // The owner of the tab's screen takes the others' too. Who has left gets none.
  assert.deepEqual(asked.map(item => item.sessionId), ['owner', 'other', 'owner']);
  answer(2); await soon();
  assert.equal(asked.length, 4);
  answer(3); answer(1); await soon();
  assert.deepEqual(got.map(item => item.id).sort(), [10, 11, 13, 14]);

  // Chrome does not answer for the picture of a page that has gone meanwhile. The next one does not wait for it.
  send(20, 'guest'); send(21, 'last');
  await soon();
  assert.equal(asked.length, 5);
  socket.send(JSON.stringify({ method: 'Page.frameNavigated', params: { frame: { id: 'A', url: 'http://a.test/next' }, type: 'Navigation' }, sessionId: 'owner' }));
  await new Promise(done => setTimeout(done, 700));
  assert.equal(asked.length, 6);
  answer(5); await soon();
  assert.equal(got.at(-1)?.id, 21);
  client.close();
});

test('no picture of a phone tab shows the page several times, however many are asked for at once (#273)', { timeout: 120_000, skip: !installed.length }, async t => {
  const site = createServer((_, res) => { res.setHeader('content-type', 'text/html'); res.end('<!doctype html><meta name=viewport content="width=device-width"><style>body{margin:0;background:#fff}div{position:fixed;left:0;top:0;width:100%;height:60px;background:#0a7}</style><div></div>'); });
  await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
  t.after(() => { site.closeAllConnections(); site.close(); });
  const { runtime, open } = await netRuntime(t, config => {
    const profiles = { anon: { cookies: { anonymous: true } }, phone: { cookies: { anonymous: true }, device: { form: 'phone', model: 'Pixel 7' } } } as never;
    // The settings file is read again before a tab opens.
    writeFileSync(config.settingsFile!, JSON.stringify({ profiles }));
    replaceProfiles(config, profiles);
    config.audit.captureScreenshots = true;
  });
  const reader = await open('about:blank', 'anon'), canvas = runtime.livePage(reader)!;
  /** How often the green bar at the top of the page stands in the picture, from top to bottom and from left to right. */
  const bars = (base64: string) => canvas.evaluate(async source => {
    const image = new Image(); image.src = source; await image.decode();
    const sheet = document.createElement('canvas'); sheet.width = image.width; sheet.height = image.height;
    const pen = sheet.getContext('2d')!; pen.drawImage(image, 0, 0);
    const { data } = pen.getImageData(5, 0, 1, image.height); let count = 0, on = false;
    for (let y = 0; y < image.height; y++) { const green = data[y * 4] < 60 && data[y * 4 + 1] > 120; if (green && !on) count++; on = green; }
    return count;
  }, `data:image/png;base64,${base64}`);
  for (let round = 0; round < 8; round++) {
    const page = await open(`http://127.0.0.1:${(site.address() as AddressInfo).port}/?${round}`, 'phone');
    const pictures = await Promise.all([1, 2, 3].map(async () => await runtime.screenshot(page, { inline: true }) as { base64: string }));
    for (const [i, { base64 }] of pictures.entries()) {
      assert.deepEqual(imageSize(Buffer.from(base64, 'base64')), { width: 1082, height: 2202 });
      assert.equal(await bars(base64), 1, `round ${round}, picture ${i}`);
    }
    await runtime.tabs('close', page);
  }
});

test('the picture of a page that was left holds up nothing that follows on the tab (#273)', { timeout: 120_000, skip: !installed.length }, async t => {
  const site = createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end(`<!doctype html><title>${req.url}</title><input aria-label=One><input aria-label=Two><input aria-label=Three>`); });
  await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
  t.after(() => { site.closeAllConnections(); site.close(); });
  const { runtime, open } = await netRuntime(t, config => { config.audit.captureScreenshots = true; });
  const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`, page = await open(url);
  for (let round = 0; round < 6; round++) {
    // The ledger takes its picture of what was typed, and the next address opens in the same moment.
    await runtime.navigateAction(page, 'url', `${url}?${round}`);
    const from = Date.now();
    for (const name of ['One', 'Two', 'Three']) await runtime.act({ page, kind: 'fill', role: 'textbox', name, value: `value ${round}` } as never);
    assert.ok(Date.now() - from < 3000, `round ${round}: three fields took ${Date.now() - from} ms`);
  }
});
