import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import electron from 'electron';
import { chromium, type Page } from 'playwright-core';

/**
 * Issue #15 on the real desktop app (scripts/test-electron-isolated.mjs tests/persona_electron_e2e.ts). Profile `fresh`
 * (new, geo JP) must show its Persona everywhere: the top page, a cross-site iframe (another port, another site), a
 * dedicated, a shared and a service worker, a window.open popup, and the requests the sites receive; its Chrome version is Electron's own.
 * Profile `legacy` (seeded with browsing data before Waymark started) must keep the host's identity, without
 * Electron in its user agent.
 */
const base = process.env.WAYMARK_URL;
const userData = process.env.WAYMARK_TEST_PROFILE;
assert(base && userData && new URL(base).port !== '9510');
const engineChrome = spawnSync(electron as unknown as string, ['-e', 'process.stdout.write(process.versions.chrome)'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8' }).stdout.trim();
assert.match(engineChrome, /^\d+\.\d+\.\d+\.\d+$/);

const COLLECT = `async function collect() {
  const data = typeof navigator.userAgentData === 'object' ? navigator.userAgentData : null;
  const high = data ? await data.getHighEntropyValues(['platform', 'fullVersionList']) : null;
  return { ua: navigator.userAgent, platform: navigator.platform, cores: navigator.hardwareConcurrency, language: navigator.language,
    languages: [...navigator.languages], tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
    dpr: typeof devicePixelRatio === 'number' ? devicePixelRatio : null, screenWidth: typeof screen === 'object' ? screen.width : null,
    dprQuery: typeof matchMedia === 'function' ? matchMedia('(resolution: ' + devicePixelRatio + 'dppx)').matches : null,
    uaPlatform: high && high.platform, fullVersionList: high && high.fullVersionList, brands: data ? data.brands.map(b => b.brand) : [] };
}`;
type Values = { ua: string; platform: string; cores: number; language: string; languages: string[]; tz: string; dpr: number | null; screenWidth: number | null; dprQuery: boolean | null; uaPlatform: string | null; fullVersionList: Array<{ brand: string; version: string }> | null; brands: string[] };
type Seen = { site: string; path: string; acceptLanguage?: string; chPlatform?: string; ua?: string };
const seen: Seen[] = [];
const html = (res: ServerResponse, body: string, type = 'text/html') => { res.setHeader('content-type', `${type}; charset=utf-8`); res.end(body); };
const note = (site: string, req: IncomingMessage) => seen.push({ site, path: req.url ?? '', acceptLanguage: req.headers['accept-language'], chPlatform: req.headers['sec-ch-ua-platform'] as string | undefined, ua: req.headers['user-agent'] });

const siteB = createServer((req, res) => {
  note('b', req);
  html(res, `<script>${COLLECT}
addEventListener('message', async e => { if (e.data === 'collect') parent.postMessage({ frame: await collect() }, '*'); });</script>frame`);
});
await new Promise<void>(done => siteB.listen(0, '127.0.0.1', done));
const frameOrigin = `http://localhost:${(siteB.address() as { port: number }).port}`;
const siteA = createServer((req, res) => {
  note('a', req);
  const path = new URL(req.url ?? '/', 'http://x').pathname;
  if (path === '/worker.js') { html(res, `${COLLECT}\nonmessage = async () => postMessage(await collect());`, 'text/javascript'); return; }
  // Both kinds of worker that belong to no tab (#416).
  if (path === '/shared.js') { html(res, `${COLLECT}\nonconnect = ({ ports: [port] }) => { port.onmessage = async () => port.postMessage(await collect()); };`, 'text/javascript'); return; }
  if (path === '/service.js') { html(res, `${COLLECT}\noninstall = () => skipWaiting(); onactivate = event => event.waitUntil(clients.claim());\nonmessage = event => event.waitUntil(collect().then(value => event.source.postMessage(value)));`, 'text/javascript'); return; }
  if (path === '/popup') { html(res, `<script>${COLLECT}</script>popup`); return; }
  html(res, `<script>${COLLECT}
const worker = new Worker('/worker.js');
window.fromWorker = () => new Promise(r => { worker.onmessage = e => r(e.data); worker.postMessage(1); });
window.fromShared = () => new Promise(r => { const { port } = new SharedWorker('/shared.js'); port.onmessage = e => r(e.data); port.postMessage(1); });
window.fromService = async () => { await navigator.serviceWorker.register('/service.js'); const { active } = await navigator.serviceWorker.ready; return await new Promise(r => { navigator.serviceWorker.onmessage = e => r(e.data); active.postMessage(1); }); };
window.fromFrame = () => new Promise(r => { addEventListener('message', e => { if (e.data && e.data.frame) r(e.data.frame); }); document.querySelector('iframe').contentWindow.postMessage('collect', '*'); });
</script><iframe src="${frameOrigin}/frame${new URL(req.url ?? '/', 'http://x').search}"></iframe>`);
});
await new Promise<void>(done => siteA.listen(0, '127.0.0.1', done));
const origin = `http://127.0.0.1:${(siteA.address() as { port: number }).port}`;

const [port] = readFileSync(join(userData, 'DevToolsActivePort'), 'utf8').split(/\r?\n/);
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
const client = new Client({ name: 'persona-e2e', version: '1.0' });
await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
async function call(name: string, args: Record<string, unknown>) {
  const response = await client.callTool({ name, arguments: args });
  const [{ text }] = response.content as Array<{ text: string }>;
  assert(!response.isError, text);
  return JSON.parse(text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n[END_UNTRUSTED')));
}
async function profileInfo(name: string) {
  const response = await fetch(`${base}/api/profiles?profile=${name}`);
  assert(response.ok);
  return await response.json() as { identity: Record<string, unknown>; geoAlignment: string; persona?: Record<string, unknown> };
}
async function pageAt(url: string): Promise<Page> {
  const deadline = Date.now() + 20000;
  for (;;) {
    const page = browser.contexts().flatMap(context => context.pages()).find(item => item.url() === url);
    if (page) return page;
    assert(Date.now() < deadline, `no page at ${url}`);
    await sleep(100);
  }
}
async function everywhere(profile: string): Promise<Record<'top' | 'iframe' | 'worker' | 'shared worker' | 'service worker', Values>> {
  const url = `${origin}/top?p=${profile}`;
  await call('tabs', { action: 'new', url, profile });
  const page = await pageAt(url);
  await page.waitForLoadState('load');
  const iframe = await (async () => {
    for (let i = 0; i < 50; i++) {
      const value = await Promise.race([page.evaluate('fromFrame()'), sleep(300).then(() => undefined)]);
      if (value) return value as Values;
    }
    throw new Error('the cross-site iframe did not answer');
  })();
  return { top: await page.evaluate('collect()') as Values, iframe, worker: await page.evaluate('fromWorker()') as Values,
    'shared worker': await page.evaluate('fromShared()') as Values, 'service worker': await page.evaluate('fromService()') as Values };
}
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));

try {
  const before = await profileInfo('legacy');
  assert.equal(before.identity.applied, false);
  assert.equal(before.identity.reason, 'not-launched');

  // A fresh profile: its Persona in every context, bound to the engine's Chrome version.
  const fresh = await everywhere('fresh');
  const freshDir = join(userData, 'profiles', 'fresh');
  const persona = json(join(freshDir, 'persona.json'));
  assert.deepEqual({ mode: json(join(freshDir, 'persona-mode.json')).mode, reason: json(join(freshDir, 'persona-mode.json')).reason }, { mode: 'persona', reason: 'fresh-profile' });
  assert.equal(persona.geo.timezone, 'Asia/Tokyo');
  const ua = persona.userAgent.replace(/Chrome\/[\d.]+/, `Chrome/${engineChrome.split('.')[0]}.0.0.0`);
  for (const [where, value] of Object.entries(fresh)) {
    assert.equal(value.ua, ua, `${where} userAgent`);
    assert.equal(value.platform, persona.platform, `${where} platform`);
    assert.equal(value.cores, persona.hardwareConcurrency, `${where} hardwareConcurrency`);
    assert.equal(value.language, persona.geo.languages[0], `${where} language`);
    assert.deepEqual(value.languages, persona.geo.languages, `${where} languages`);
    assert.equal(value.tz, persona.geo.timezone, `${where} time zone`);
    assert.equal(value.uaPlatform, persona.os, `${where} UA-CH platform`);
    assert.equal(value.fullVersionList?.find(item => item.brand === 'Google Chrome')?.version, engineChrome, `${where} UA-CH full version`);
    if (!where.endsWith('worker')) {
      assert.equal(value.dpr, persona.screen.dpr, `${where} devicePixelRatio`);
      assert.equal(value.screenWidth, persona.screen.width, `${where} screen.width`);
      assert.equal(value.dprQuery, true, `${where} resolution media query`);
    }
  }
  for (const site of ['a', 'b']) {
    const request = seen.find(item => item.site === site && item.path.includes('p=fresh'));
    assert(request, `request of site ${site}`);
    assert.equal(request.acceptLanguage, persona.geo.acceptLanguage, `site ${site} Accept-Language`);
    assert.equal(request.chPlatform, `"${persona.os}"`, `site ${site} Sec-CH-UA-Platform`);
    assert.equal(request.ua, ua, `site ${site} User-Agent`);
  }
  const top = await pageAt(`${origin}/top?p=fresh`);
  // Pictures leave the tab the screen of its Persona (#178): the tool's, an area through Playwright, a session that comes and goes.
  await top.evaluate(`(() => { window.screens = new Set(); const t = () => { screens.add([screen.width, screen.height, devicePixelRatio].join('x')); setTimeout(t, 1); }; t(); })()`);
  const freshTab = `url:${origin}/top?p=fresh`;
  for (const options of [{}, { maxWidth: 400 }, { fullPage: true }, { format: 'jpeg' }]) assert((await call('screenshot', { page: freshTab, ...options })).path, `a picture with ${JSON.stringify(options)}`);
  await sleep(300);
  assert.equal(await top.evaluate(`[...screens].join(' ')`), [persona.screen.width, persona.screen.height, persona.screen.dpr].join('x'), 'the screen during and after pictures');
  await top.evaluate(`window.open('${origin}/popup?p=fresh')`);
  const popup = await pageAt(`${origin}/popup?p=fresh`);
  await popup.waitForLoadState('load');
  const opened = await popup.evaluate('collect()') as Values;
  assert.deepEqual([opened.platform, opened.tz, opened.dpr, opened.ua], [persona.platform, persona.geo.timezone, persona.screen.dpr, ua], 'window.open popup');
  // The two share a process, and the first of them held the place for it (#416).
  await top.goto(`${frameOrigin}/away`);
  await sleep(300);
  assert.equal((await popup.evaluate('collect()') as Values).tz, persona.geo.timezone, 'the popup after its opener went to another site');

  // Listing it changes nothing on disk and tells what the tabs really got.
  const bytes = readFileSync(join(freshDir, 'persona.json'));
  const listed = await profileInfo('fresh');
  assert(readFileSync(join(freshDir, 'persona.json')).equals(bytes), 'the profiles listing must not write persona.json');
  assert.equal(listed.identity.mode, 'persona');
  assert.equal(listed.identity.applied, true);
  assert.equal(listed.identity.engine, 'electron');
  assert.equal(listed.identity.engineChrome, engineChrome);
  assert.equal(listed.geoAlignment, 'explicit');

  // A profile that browsed before: the host's identity, cleaned of Electron.
  const shell = browser.contexts().flatMap(context => context.pages()).find(page => page.url().includes('agent-shell=1'));
  assert(shell, 'the shell window');
  const host = await shell.evaluate(`(${COLLECT.replace('async function collect', 'async function')})()`) as Values;
  // The window's own page prints the full version; sites get the reduced form (#144).
  host.ua = host.ua.replace(/Chrome\/(\d+)[\d.]+/, 'Chrome/$1.0.0.0');
  const legacy = await everywhere('legacy');
  const legacyDir = join(userData, 'profiles', 'legacy');
  assert.deepEqual({ mode: json(join(legacyDir, 'persona-mode.json')).mode, reason: json(join(legacyDir, 'persona-mode.json')).reason }, { mode: 'host', reason: 'legacy-identity' });
  const hostPlatform = process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux';
  for (const [where, value] of Object.entries(legacy)) {
    assert.equal(value.ua, host.ua, `${where} userAgent`);
    assert.doesNotMatch(value.ua, /Electron|waymark/i, `${where} userAgent names no embedder`);
    assert.equal(value.platform, host.platform, `${where} platform`);
    assert.equal(value.cores, host.cores, `${where} hardwareConcurrency`);
    assert.deepEqual(value.languages, host.languages, `${where} languages`);
    assert.equal(value.tz, host.tz, `${where} time zone`);
    assert.equal(value.uaPlatform, hostPlatform, `${where} UA-CH platform`);
    assert(value.brands.includes('Google Chrome') && !value.brands.some(brand => /electron/i.test(brand)), `${where} brands ${value.brands}`);
    if (!where.endsWith('worker')) {
      assert.equal(value.dpr, host.dpr, `${where} devicePixelRatio`);
      assert.equal(value.screenWidth, host.screenWidth, `${where} screen.width`);
    }
  }
  for (const site of ['a', 'b']) {
    const request = seen.find(item => item.site === site && item.path.includes('p=legacy'));
    assert(request, `request of site ${site}`);
    assert.equal(request.chPlatform, `"${hostPlatform}"`, `site ${site} Sec-CH-UA-Platform`);
    assert.equal(request.ua, host.ua, `site ${site} User-Agent`);
    assert.notEqual(request.acceptLanguage, persona.geo.acceptLanguage);
  }
  const after = await profileInfo('legacy');
  assert.deepEqual([after.identity.mode, after.identity.reason, after.identity.applied, after.persona], ['host', 'legacy-identity', true, undefined]);
  console.log(`PERSONA ELECTRON E2E PASS: fresh=${persona.os}/${persona.geo.timezone}/dpr ${persona.screen.dpr}/Chrome ${engineChrome} in top, cross-site iframe, all three kinds of worker, popup and headers; legacy=host ${host.platform}/${host.tz}/dpr ${host.dpr}`);
} finally {
  await client.close().catch(() => undefined);
  await browser.close().catch(() => undefined);
  siteA.close();
  siteB.close();
}
