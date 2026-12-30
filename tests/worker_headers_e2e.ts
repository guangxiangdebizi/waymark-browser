import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExternalEnginePool, findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { identityDir } from '../src/browser/persona/IdentityResolver.js';
import { loadOrCreatePersona, personaFile } from '../src/browser/persona/PersonaCatalog.js';
import type { AppConfig } from '../src/types.js';
import { sleep, startElectronApp } from './fixtures/electronApp.js';
import { removeDir } from './fixtures/removeDir.js';

/**
 * #316: a site compares the order of the headers of its own requests. A new account in a window of Chrome sends every
 * request as an ordinary Chrome of this computer does, the scripts of all kinds of worker included, and page, frame, workers
 * and headers name the same browser. An account that exists keeps the version of Windows its sites know. #502: the same for a
 * tab of the desktop window, for every kind of request, with the hints a site has asked for, and for the last report of a page
 * that leaves for another site.
 */
const executable = findEngineExecutable('chrome');
if (!executable) { console.log('WORKER HEADERS E2E SKIPPED: no Chrome on this computer'); process.exit(0); }
const HIGH = ['architecture', 'bitness', 'brands', 'formFactors', 'fullVersionList', 'mobile', 'model', 'platform', 'platformVersion', 'uaFullVersion', 'wow64'];
const SAY = `async function tell(who) { const hints = await navigator.userAgentData.getHighEntropyValues(${JSON.stringify(HIGH)});
  await fetch('/report?' + who, { method: 'POST', body: JSON.stringify({ agent: navigator.userAgent, hints }) }); }`;
const SCRIPTS: Record<string, string> = {
  '/dedicated.js': `${SAY}\nnew Worker('/nested.js'); tell('dedicated').then(() => postMessage(1));`,
  '/nested.js': `${SAY}\ntell('nested');`,
  '/shared.js': `${SAY}\nonconnect = ({ ports: [port] }) => tell('shared').then(() => port.postMessage(1));`,
  '/service.js': `${SAY}\noninstall = event => event.waitUntil(tell('service'));`
};
const PAGE = `<title>page</title><link rel="stylesheet" href="/style.css"><body><iframe src="/frame"></iframe><script>${SAY}
const now = () => JSON.stringify([new Date(0).toString(), Intl.DateTimeFormat().resolvedOptions(), new Intl.NumberFormat().resolvedOptions().locale, navigator.languages, navigator.hardwareConcurrency, navigator.userAgentData.brands]);
addEventListener('pagehide', () => navigator.sendBeacon('/left', JSON.stringify([then, now()]))); const then = now();
(async () => { await tell('page');
  await fetch('/json', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } }); new EventSource('/events').onerror = event => event.target.close();
  await new Promise(done => { const socket = new WebSocket('ws://' + location.host + '/socket'); socket.onerror = done; });
  await new Promise(done => { new Worker('/dedicated.js').onmessage = done; });
  await new Promise(done => { new SharedWorker('/shared.js').port.onmessage = done; });
  await navigator.serviceWorker.register('/service.js'); await navigator.serviceWorker.ready; await fetch('/done'); })();</script>`;
interface Said { agent: string; hints: Record<string, unknown> & { platformVersion: string } }
interface Look { orders: Record<string, string>; sent: Record<string, string>; said: Record<string, Said>; versions: string[]; agents: string[]; left?: [then: string, now: string]; leftVersion?: string }

/** What a server sees of one browser that opens the page. */
async function look(open: (url: string) => Promise<() => Promise<unknown>>): Promise<Look> {
  const seen: Look = { orders: {}, sent: {}, said: {}, versions: [], agents: [] };
  let finish!: () => void;
  const finished = new Promise<void>(done => { finish = done; });
  const server = createServer(async (request, response) => {
    const [path, who] = request.url!.split('?'), names = request.rawHeaders.filter((_, index) => !(index % 2)).map(name => name.toLowerCase());
    // The first answers ask for the version; a request that was under way by then does not name it.
    seen.orders[path] = names.filter(name => !/^sec-ch-ua-(platform-version|full-version-list)$/.test(name)).join(' ');
    // The first of each kind, with every name as it is written.
    seen.sent[path] ??= request.rawHeaders.filter((_, index) => !(index % 2)).join(' ');
    seen.agents.push(request.headers['user-agent']!);
    const version = request.headers['sec-ch-ua-platform-version'];
    if (version && path === '/left') seen.leftVersion = JSON.parse(String(version));
    else if (version) seen.versions.push(JSON.parse(String(version)));
    let body = '';
    for await (const chunk of request) body += chunk;
    if (path === '/report') seen.said[who] = JSON.parse(body);
    if (path === '/left') seen.left = JSON.parse(body);
    response.setHeader('accept-ch', 'Sec-CH-UA-Platform-Version, Sec-CH-UA-Full-Version-List');
    response.setHeader('content-type', SCRIPTS[path] ? 'text/javascript' : 'text/html');
    response.end(SCRIPTS[path] ?? (path === '/frame' ? `<script>${SAY}\ntell('frame');</script>` : path === '/' ? PAGE : ''));
    if (path === '/done') finish();
  });
  server.on('upgrade', (request, socket) => { seen.sent['/socket'] = request.rawHeaders.filter((_, index) => !(index % 2)).join(' '); socket.destroy(); });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const close = await open(`http://localhost:${(server.address() as AddressInfo).port}/`);
  try {
    const late = setTimeout(() => { console.log('Asked for so far:', Object.keys(seen.orders).join(' ')); process.exit(1); }, 60_000);
    await finished;
    clearTimeout(late);
    for (let n = 0; n < 100 && (Object.keys(seen.said).length < 6 || !seen.sent['/favicon.ico']); n++) await new Promise(done => setTimeout(done, 50));
  } finally { await close(); server.closeAllConnections(); server.close(); }
  return seen;
}

const root = mkdtempSync(join(tmpdir(), 'wm-headers-'));
const config = { mode: 'desktop', settingsFile: join(root, 'settings.json'), network: { checkEgress: false }, browser: { userDataDir: join(root, 'waymark'), headless: false }, profiles: { fresh: { engine: 'chrome', geo: 'JP' }, before: { engine: 'chrome', geo: 'JP' } } } as unknown as AppConfig;
const pool = new ExternalEnginePool(config, async () => 0);
const inWaymark = (profile: string) => look(async url => {
  const page = await pool.openPage(profile, 'chrome', () => undefined);
  void page.goto(url).catch(() => undefined);
  return () => pool.closeProfile(profile);
});
const agrees = (name: string, { said, versions, agents }: Look, version: string) => {
  assert.deepEqual(Object.keys(said).sort(), ['dedicated', 'frame', 'nested', 'page', 'service', 'shared'], name);
  for (const [who, value] of Object.entries(said)) assert.deepEqual(value, said.page, `${name}: ${who} and the page`);
  assert.deepEqual([said.page.hints.platformVersion, ...new Set(versions)], [version, version], `${name}: script and headers`);
  assert.deepEqual([...new Set(agents)], [said.page.agent], `${name}: User-Agent`);
};
try {
  const ordinary = await look(async url => {
    const chrome = spawn(executable, [`--user-data-dir=${join(root, 'chrome')}`, '--no-first-run', '--no-default-browser-check', ...(process.platform === 'linux' ? ['--no-sandbox'] : []), url], { stdio: 'ignore' });
    return () => new Promise(done => { chrome.once('exit', done); chrome.kill(); });
  });
  const computer = ordinary.said.page.hints.platformVersion;
  agrees('an ordinary Chrome', ordinary, computer);

  const fresh = await inWaymark('fresh');
  agrees('a new account', fresh, computer);
  assert.deepEqual(fresh.said.page, ordinary.said.page);
  const paths = ['/', '/frame', '/report', '/dedicated.js', '/nested.js', '/shared.js', '/service.js'];
  for (const path of paths) assert.equal(fresh.orders[path], ordinary.orders[path], `the headers of ${path}`);

  // As 0.43.0 wrote it.
  const dir = identityDir(config, 'before'), { ownSystem: _new, ...persona } = loadOrCreatePersona('before', dir, { region: 'JP' });
  writeFileSync(personaFile(dir), JSON.stringify(persona));
  const before = await inWaymark('before'), known = process.platform === 'linux' ? '' : persona.platformVersion;
  agrees('an account of before', before, known);
  assert.equal(JSON.parse(readFileSync(personaFile(dir), 'utf8')).platformVersion, persona.platformVersion);

  // In tabs of the desktop window. `host`: an account without a persona, new and as 0.43.0 left it.
  const app = await startElectronApp({ config: { profiles: { fresh: { geo: 'JP' }, host: { persona: 'off' }, known: { persona: 'off' } } } }), kinds = [...paths, '/style.css', '/json', '/events', '/socket', '/done', '/favicon.ico'];
  try {
    const hostBefore = join(app.directory, 'profile', 'profiles', 'known');
    mkdirSync(hostBefore, { recursive: true });
    writeFileSync(join(hostBefore, 'persona-mode.json'), JSON.stringify({ mode: 'host', decidedAt: '2026-12-30T00:00:00.000Z', reason: 'config-off', version: 1 }));
    for (const profile of ['fresh', 'host', 'known']) {
      const tab = await look(async url => {
        const { id } = await app.call('tabs', { action: 'new', url: 'about:blank', profile });
        void app.call('navigate', { page: id, url }).catch(() => undefined);
        return async () => { await app.call('navigate', { page: id, url: url.replace('localhost', '127.0.0.1') + 'other' }); await sleep(300); };
      });
      const version = process.platform === 'linux' ? '' : profile === 'known' ? persona.platformVersion : computer;
      agrees(`the window, ${profile}`, tab, version);
      for (const path of kinds) assert.equal(tab.sent[path], ordinary.sent[path], `the headers of ${path} in the window, ${profile}`);
      // In Chrome the header of an account of before names the computer here: its session is gone by then, and nothing else could say it (docs/profiles.md).
      assert.deepEqual([tab.left?.[1], tab.leftVersion], [tab.left?.[0] ?? 'a last report', version], `what a page says as it leaves the window, ${profile}`);
    }
  } finally { await app.stop(); }
  console.log(`WORKER HEADERS E2E PASS: ${paths.length} kinds of request in the order of an ordinary Chrome, all of them and all scripts name ${computer || 'no version'}; an account of before ${known || 'none'}`);
} finally { await pool.closeAll(); removeDir(root); }
process.exit(0);
