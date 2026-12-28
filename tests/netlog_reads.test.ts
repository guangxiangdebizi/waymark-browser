import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { readRows } from '../src/audit/netlog/read.js';
import type { ReadsRow } from '../src/audit/netlog/rows.js';
import { installed, netRuntime, until } from './fixtures/netRuntime.js';

// #196: listening changes nothing a page can see; layer 2 does, and is refused where someone may be signed in.
const PAGE = `<!doctype html><title>look</title><button>b</button><script src="/collect.js"></script>`;
const COLLECT = `
new Worker('/worker.js').onmessage = e => { window.worker = e.data; };
let runtime = false; Object.defineProperty(Error, 'prepareStackTrace', { configurable: true, value() { runtime = true; return ''; } }); console.debug(new Error('probe')); delete Error.prepareStackTrace;
const gl = document.createElement('canvas').getContext('webgl');
gl && gl.getParameter(gl.VENDOR); gl && gl.getParameter(gl.RENDERER);
const c2 = document.createElement('canvas').getContext('2d'); for (let i = 0; i < 40; i++) c2.measureText('mmm' + i);
document.addEventListener('mousemove', () => {}); document.addEventListener('keydown', () => {});
const natives = [Navigator.prototype, Screen.prototype, CanvasRenderingContext2D.prototype, EventTarget.prototype, Document.prototype].flatMap(p => Object.entries(Object.getOwnPropertyDescriptors(p)).filter(([, d]) => [d.get, d.value].some(f => typeof f === 'function' && !/\\[native code\\]/.test(Function.prototype.toString.call(f)) || typeof f === 'function' && !new RegExp('^function (get )?' + '[A-Za-z$_]').test(Function.prototype.toString.call(f)))).map(([name]) => name));
window.look = { ua: navigator.userAgent, langs: navigator.languages.join(), cores: navigator.hardwareConcurrency, memory: navigator.deviceMemory, webdriver: navigator.webdriver, screen: [screen.width, screen.height, screen.colorDepth, devicePixelRatio, outerWidth, outerHeight].join(), tz: Intl.DateTimeFormat().resolvedOptions().timeZone, runtime, natives, globals: Object.getOwnPropertyNames(window).filter(name => /^_|cdc|wm|waymark/i.test(name)).join() };`;
const WORKER = `postMessage({ ua: navigator.userAgent, cores: navigator.hardwareConcurrency })`;

test('switching the record off or on changes nothing a page can read; recording reads is for anonymous profiles (#196)', { timeout: 120_000, skip: !installed.length }, async t => {
  const site = createServer((req, res) => { res.setHeader('content-type', req.url!.endsWith('.js') ? 'text/javascript' : 'text/html'); res.end(req.url === '/collect.js' ? COLLECT : req.url === '/worker.js' ? WORKER : PAGE); });
  await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
  t.after(() => { site.closeAllConnections(); site.close(); });
  const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`, looks: any[] = [];
  let on!: Awaited<ReturnType<typeof netRuntime>>;
  for (const enabled of [false, true]) {
    const waymark = await netRuntime(t, config => { config.netlog = { enabled }; config.browser.persona = 'off'; });
    const page = waymark.runtime.livePage(await waymark.open(`${url}first`))!;
    // The first script of a new window can run before the window has a size.
    await page.waitForFunction('outerWidth > 0');
    await page.goto(url);
    await page.waitForFunction('window.look && window.worker');
    looks.push(await page.evaluate('({ ...look, worker })'));
    await waymark.log.store.flush();
    assert.equal((await readRows(waymark.log.root)).length > 0, enabled, enabled ? 'recorded' : 'nothing is written when it is off');
    if (enabled) on = waymark;
  }
  assert.deepEqual(looks[1], looks[0]);
  assert.deepEqual([looks[1].runtime, looks[1].natives], [false, []], 'no Runtime.enable and no replaced function');

  await assert.rejects(on.runtime.record({ action: 'keep', profile: 'person', reads: true }), /not anonymous.*refused.*Nothing was changed/s);
  await assert.rejects(on.runtime.record({ action: 'keep', profile: 'default', reads: true }), /not anonymous/);
  assert.equal(on.log.rules.readsOf('person'), false);

  await on.runtime.record({ action: 'keep', profile: 'anon', reads: true });
  const id = await on.open(url), page = on.runtime.livePage(id)!;
  await page.waitForFunction('window.look && window.worker');
  const seen = await page.evaluate('({ ...look, worker })') as any;
  assert.deepEqual([seen.ua, seen.screen, seen.worker], [looks[1].ua, looks[1].screen, looks[1].worker], 'the values are the browser\'s own');
  assert.equal(seen.globals, looks[1].globals, 'and nothing is left lying about');
  const reads = await until(async () => {
    await on.log.store.flush();
    const rows = (await readRows(on.log.root)).filter((row): row is ReadsRow => row.k === 'r'), all = rows.flatMap(row => row.reads);
    return all.some(read => read.what === 'WorkerNavigator.userAgent') && all.some(read => read.what === 'Navigator.userAgent') && all;
  });
  const times = (what: string) => reads.filter(read => read.what === what && /\/collect\.js$/.test(read.by)).reduce((sum, read) => sum + read.n, 0);
  assert.deepEqual([times('CanvasRenderingContext2D.measureText'), times('WebGLRenderingContext.getParameter'), times('listen mousemove'), times('Navigator.webdriver')], [40, 2, 1, 1]);
  const report = await on.runtime.record({ action: 'site', url }) as { reads: Array<{ by: string; read: Record<string, number>; listens: string[] }> };
  assert.deepEqual(report.reads.find(item => item.by.endsWith('/collect.js'))!.listens, ['keydown', 'mousemove']);

  await on.runtime.record({ action: 'keep', profile: 'anon', reads: false });
  await on.runtime.navigateAction(id, 'url', url);
  await page.waitForFunction('window.look && window.worker');
  assert.deepEqual((await page.evaluate('look') as any).natives, [], 'off again with the next document');
});
