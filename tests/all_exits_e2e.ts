// One rule for every way out (#510): with an account on a proxy, nothing of Waymark reaches a site any other way.
// Every account here has a proxy on this computer, and the site a name that only the proxy knows. From the start through
// opening, clicking, a pop-up, a download, a sign-in check, a picture and the console to a restart with its tabs, all that
// Waymark's processes and its browsers open or ask for is recorded (fixtures/exitWatch.ts), and none of it may leave this
// computer. The last start does what is forbidden, on purpose: a record that misses it would prove nothing.
// Run: npm run build && npx tsx tests/all_exits_e2e.ts desktop | server
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { sleep, startElectronApp, until } from './fixtures/electronApp.js';
import { ExitWatch, labProxy, lookedUpByWindows, told } from './fixtures/exitWatch.js';
import { removeDir } from './fixtures/removeDir.js';

const mode = process.argv[2] ?? 'desktop', keep = process.env.EXIT_WATCH_KEEP;
assert.ok(['desktop', 'server'].includes(mode), 'desktop or server');
const tag = randomBytes(4).toString('hex'), name = (what: string) => `${what}-${tag}.test`, SHOP = name('shop'), PARTS = name('parts');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR42mM4YaNBEmIY1TCqYfhqAAAeBCwQMd+aqQAAAABJRU5ErkJggg==', 'base64');

const seen: Array<{ path: string; proxied: boolean }> = [];
let port = 0, proxy: Awaited<ReturnType<typeof labProxy>>;
// Every way in which a page has its browser ask for something: what it shows, what it hints at, what it calls.
const page = (path: string) => `<!doctype html><title>shop ${path}</title><link rel="icon" href="/icon.png?of=${path.slice(1)}">
<link rel="dns-prefetch" href="//${name('hint')}"><link rel="preconnect" href="http://${name('early')}"><link rel="prefetch" href="/next.html">
<h1>${path}</h1><a id="on" href="/second">Go on</a> <a href="http://${name('link')}/">Elsewhere</a> <a id="file" href="/file.csv" download>Get the file</a>
<button id="more" onclick="window.open('/popup')">Open more</button> <button id="tell" onclick="navigator.sendBeacon('http://${name('beacon')}/seen')">Tell</button>
<img src="http://${PARTS}:${port}/picture.png"><iframe src="http://${PARTS}:${port}/frame" width="200" height="60"></iframe>
<script>
  window.said = {};
  fetch('http://${PARTS}:${port}/data.json').then(answer => answer.json()).then(() => { said.data = 'came'; }, () => { said.data = 'failed'; });
  const live = new WebSocket('ws://${PARTS}:${port}/live'); live.onerror = () => { said.live = 'failed'; };
  if (window.WebTransport) try { const quick = new WebTransport('https://${name('quic')}:4433/'); quick.ready.catch(() => { said.quic = 'failed'; }); quick.closed.catch(() => 0); } catch { said.quic = 'refused'; }
  const call = new RTCPeerConnection({ iceServers: [{ urls: 'stun:${name('stun')}:3478' }, { urls: ['turn:${name('turn')}:3478?transport=udp', 'turn:${name('turn')}:3479?transport=tcp'], username: 'a', credential: 'b' }] });
  said.call = []; call.onicecandidate = ({ candidate }) => { said.call.push(candidate?.candidate ?? 'end'); };
  call.createDataChannel('x'); call.createOffer().then(offer => call.setLocalDescription(offer));
</script>`;
const site = createServer((asked, answer) => {
  const { pathname: path } = new URL(asked.url!, 'http://x');
  seen.push({ path, proxied: proxy.sent.has(asked.socket.remotePort!) });
  const send = (type: string, body: string | Buffer, more: Record<string, string> = {}) => answer.writeHead(200, { 'content-type': type, 'set-cookie': 'seen=1', 'access-control-allow-origin': '*', ...more }).end(body);
  if (path.endsWith('.png')) return send('image/png', PNG);
  if (path === '/data.json') return send('application/json', '{}');
  if (path === '/file.csv') return send('text/csv', 'a,b\n1,2\n', { 'content-disposition': 'attachment; filename="file.csv"' });
  send('text/html', path === '/frame' ? '<!doctype html><p>frame</p>' : page(path));
});
await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
({ port } = site.address() as AddressInfo);
proxy = await labProxy({ [SHOP]: port, [PARTS]: port });
const START = `http://${SHOP}:${port}`;

// One account for each browser, and by turns the two kinds of proxies: one the browser goes to itself, and one with a login behind Waymark's bridge.
const engines = [...(mode === 'desktop' ? ['electron', 'electron'] : []), ...(['chrome', 'edge'] as const).filter(engine => findEngineExecutable(engine) || console.log(`no ${engine} on this computer, left out`))];
assert.ok(engines.length, 'server mode needs Chrome or Edge');
const accounts = engines.map((engine, at) => ({ profile: `${engine === 'electron' ? 'window' : engine}${at || ''}`, engine, proxy: at % 2 ? proxy.socks : proxy.http }));
const kinds = [...new Set(engines)], root = mkdtempSync(join(tmpdir(), 'waymark-exits-')), watch = new ExitWatch(join(root, 'watch'));
watch.guard(port);
/** Everybody who is no account here has a proxy as well, or would leave by right; in the last start nobody else has one. */
const config = (last: boolean) => ({
  // Whether there is a newer Waymark is asked on this computer's own way, and only in an installed one.
  proxy: { default: last ? 'direct' : proxy.http }, network: { checkEgress: !last }, updates: { check: false },
  profiles: Object.fromEntries([...accounts, ...(last ? kinds.map(engine => ({ profile: `bare-${engine}`, engine, proxy: 'direct' })) : [])].map(({ profile, ...rest }) => [profile, rest])),
  // The default session of the window is the default profile's, and nobody's when that one has another browser.
  browser: { allowPageScripts: true, restoreWorkspace: true, ...(mode === 'server' || last ? { engine: engines.at(-1) } : {}), ...(mode === 'server' ? { headless: true } : {}) }
});
let directory: string | undefined;
const start = async (run: string, last = false) => {
  // The system's proxy is left out, so that what follows it shows.
  const app = await startElectronApp({ config: config(last), env: watch.env(run), args: ['--no-proxy-server', ...watch.args(run)], server: mode === 'server', directory });
  ({ directory } = app);
  return app;
};
type App = Awaited<ReturnType<typeof start>>;

/** What an account does in a day. */
async function visit(app: App, profile: string): Promise<{ profile: string; id: number }> {
  const { call } = app, { id } = await call('tabs', { action: 'new', url: `${START}/first`, profile });
  const click = (selector: string) => call('act', { page: id, kind: 'click', target: { selector } });
  await call('screenshot', { page: id });
  await click('#tell');
  await click('#more');
  await until(`the pop-up of ${profile}`, () => seen.some(({ path }) => path === '/popup'));
  await click('#file');
  // Without the window Waymark's own requests know no proxy, and are refused.
  const file = await app.tryCall('download', { page: id, url: `${START}/file.csv` });
  assert.equal(file.ok, mode === 'desktop', JSON.stringify(file.value));
  await click('#on');
  await until(`the next page of ${profile}`, () => seen.some(({ path }) => path === '/second'));
  await call('auth_status', { sites: [`${START}/`], profile, refresh: true });
  // Everything on the page has had its try: whoever asks for nothing leaks nothing.
  const said = await until(`the page of ${profile} to be through`, async () => {
    const { result } = await call('evaluate', { page: id, expression: 'window.said' });
    return result?.data && result.live && result.call.includes('end') && result;
  });
  assert.deepEqual([said.data, said.call], ['came', ['end']], `${profile}: no address of this computer in a call`);
  const gone = await app.tryCall('navigate', { url: `http://${name('gone')}/`, profile, newTab: true });
  assert.equal(gone.value.httpStatus, 502, 'the proxy does not know that name');
  // The tab of a person comes back after a restart; those of an AI go when Waymark closes.
  const { id: persons } = await app.post(`/api/profiles/${profile}/open-tab`, { url: `${START}/persons` });
  return { profile, id: persons };
}

async function look(app: App): Promise<void> {
  await app.call('profiles', {});
  const sections = ['live', 'accounts', 'history', 'insights', 'network', 'downloads', 'settings'];
  if (mode === 'server') for (const section of sections.slice(0, 3)) await app.post('/api/profiles/default/open-tab', { url: `${app.base}/home#/${section}` });
  else {
    const home = await app.page(url => url.startsWith(`${app.base}/home`));
    for (const section of sections) { await home.evaluate(to => { location.hash = `#/${to}`; }, section); await sleep(300); }
  }
}

/** Nothing outside, and enough to have looked at: each account's browser is in the record, on its way through the proxy. */
function clean(run: string): void {
  const outside = told(watch.outside(run)), asked = watch.asked(run), size = watch.size(run);
  console.log(`${run}: ${JSON.stringify(size)}, asked beside the site: ${JSON.stringify([...new Set(asked.filter(({ url }) => !url.includes(tag)).map(({ who, url, way }) => `${who} ${new URL(url).hostname.replace(/^[0-9a-f]{32}\./, '*.')} ${way.replace(/:\d+/, '')}`))])}`);
  assert.deepEqual(outside, [], `${run}: everything goes through the proxy`);
  assert.ok(size.node > 0, 'the connections of Node are recorded');
  const shown = asked.filter(({ url }) => url.startsWith(START)), browsers = new Set(shown.map(({ who }) => who));
  assert.equal(browsers.size, kinds.length, `${run}: ${[...browsers]} went to the site`);
  assert.deepEqual(asked.filter(({ way }) => !/^PROXY 127\.0\.0\.1:\d+$/.test(way)), [], `${run}: every address of the web has the proxy for its way`);
}

try {
  let app = await start('first');
  try {
    const open = [];
    for (const { profile } of accounts) { open.push(await visit(app, profile)); seen.splice(0).forEach(({ path, proxied }) => assert.ok(proxied, `${profile}: ${path}`)); }
    await look(app);
    await app.quit();
    clean('first');

    app = await start('again');
    for (const { profile, id } of open) assert.match((await app.call('read', { page: id })).title, /shop \/persons/, `${profile} after the restart`);
    // A session of the window keeps the rules for names it began with. With a host around the proxy it needs others.
    await app.call('network', { action: 'settings', directHosts: [name('inside')] });
    for (const { profile } of accounts) assert.equal((await app.call('navigate', { url: `${START}/later`, profile, newTab: true })).title, 'shop /later');
    await sleep(1500);
    await app.quit();
    clean('again');
    assert.deepEqual(lookedUpByWindows(tag), [], 'no other program that Waymark uses asked Windows for a name');

    // An account without a proxy in each browser, and a request in Waymark's own process: the record has to show them all.
    app = await start('trap', true);
    for (const engine of kinds) assert.equal((await app.tryCall('navigate', { url: `${START}/`, profile: `bare-${engine}`, newTab: true })).ok, false, 'nobody but the proxy knows the name');
    watch.trap('trap', { node: `${START}/trap`, pages: `http://${name('pages')}/`, nobody: `http://${name('nobody')}/` });
    if (mode === 'desktop') {
      const shell = await app.shell(), refused = await shell.evaluate(address => fetch(address, { mode: 'no-cors' }).then(() => 'came', () => 'refused'), `http://${name('shell')}/`);
      assert.equal(refused, 'refused', 'a page of Waymark reaches no site');
      const given = await app.call('profiles', { action: 'configure', profile: 'bare-electron', proxy: 'http://127.0.0.1:1' });
      assert.match(given.next, /until Waymark starts again/, 'whoever gives a running window its first proxy is told what waits');
    }
    await sleep(1500);
    await app.quit();
    const caught = new Set(watch.outside('trap').filter(({ what, to }) => what === 'lookup' && to.startsWith(SHOP)).map(({ who }) => who));
    assert.equal(caught.size, kinds.length + 1, `the record shows ${[...caught]}`);
    assert.ok(caught.has('Node'), 'and what this process itself asks for');
    // Waymark's own pages are held by more than one lock: their policy, and a session without a way or a name.
    assert.deepEqual(told(watch.outside('trap').filter(({ to }) => ['shell', 'pages', 'nobody'].map(name).includes(to))), []);
  } finally { await app.stop({ keep: true }); }
  console.log(`ALL EXITS E2E PASS (${mode}): ${accounts.map(({ profile }) => profile).join(', ')}`);
} finally {
  if (keep) writeFileSync(join(keep, 'where.txt'), `${watch.folder}\n${directory}\n${JSON.stringify(proxy.passed, null, 1)}`);
  else for (const folder of [root, directory]) if (folder) try { removeDir(folder); } catch (error) { console.warn(`${folder} is still in use: ${(error as Error).message}`); }
  proxy.close(); site.close(); site.closeAllConnections();
}
process.exit(0);
