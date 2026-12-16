import assert from 'node:assert/strict';
import { createServer } from 'node:https';
import { createServer as probe } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash, X509Certificate } from 'node:crypto';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import electron from 'electron';
import { desktopEnv } from '../dist/app/desktopEnv.js';

const root = mkdtempSync(join(tmpdir(), 'wm-login-test-'));
const engine = process.argv[2] ?? 'electron';
assert(['electron', 'chrome', 'edge', 'chromium'].includes(engine));
const external = engine !== 'electron';
const newTab = () => call('tabs', { action: 'new', url, ...(external ? { profile: 'matrix' } : {}) });
console.log('Test workspace:', root);
const cert = join(root, 'local.crt');
const gitSSL = 'C:/Program Files/Git/usr/bin/openssl.exe';
const key = execFileSync(existsSync(gitSSL) ? gitSSL : 'openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
  '-keyout', '-', '-out', cert, '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: ['ignore','pipe','ignore'] });
const spki = new X509Certificate(readFileSync(cert)).publicKey.export({ type: 'spki', format: 'der' });
const fingerprint = createHash('sha256').update(spki).digest('base64');
const listen = async server => {
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  return server.address().port;
};

let posts = 0, first, second, leaked = false;
const site = createServer({ key, cert: readFileSync(cert) }, (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  if (req.url === '/session' && req.method === 'POST') {
    let body = '';
    req.on('data', data => { body += data; });
    req.on('end', () => {
      const params = new URLSearchParams(body);
      posts++;
      const valid = params.get('account')?.startsWith('fiction-') && params.get('pass')?.startsWith('fixture-') &&
        params.get('csrf') === 'sample' &&
        (posts === 1 || (posts === 2 && first === body) || (posts === 3 && first !== body) || (posts === 4 && second === body));
      first ??= body;
      if (posts === 3) second = body;
      if (!valid) { res.writeHead(400).end('invalid'); return; }
      res.writeHead(303, { location: '/welcome', 'set-cookie': 'session=local' + posts + '; HttpOnly; Secure; Path=/; SameSite=Lax' }).end();
    });
    return;
  }
  if (req.url === '/welcome') { res.end(req.headers.cookie?.includes('session=local') ? 'Signed in' : 'Missing session'); return; }
  if (req.url === '/leak') leaked = true;
  if (req.url === '/login') res.setHeader('set-cookie', 'session=; Max-Age=0; HttpOnly; Secure; Path=/');
  res.end(`<!doctype html><title>Fixture</title>
    <form method=post action="/session">
      <input name=csrf type=hidden value=sample>
      <input name=account autocomplete=username aria-label="User">
      <input name=pass autocomplete=current-password type=password aria-label="Password">
      <button>Continue</button>
    </form><button onclick="document.title='Guest'">Guest</button>
    <script>document.addEventListener('input', () => fetch('/leak'))</script>`);
});
const url = 'https://127.0.0.1:' + await listen(site) + '/login';
const vacant = probe(), port = await listen(vacant);
await new Promise(done => vacant.close(done));
const base = 'http://127.0.0.1:' + port;
const config = join(root, 'local.json'), profile = join(root, 'profile'), audit = join(root, 'audit');
writeFileSync(config, JSON.stringify({
  settingsFile: join(root, 'settings.json'), server: { port }, browser: { userDataDir: profile, headless: true }, audit: { directory: audit },
  profiles: { matrix: { engine, proxy: 'direct' } },
  proxy: { default: 'direct' }, challenge: { ocrPrewarm: 'off' }, uiLanguage: 'en'
}));
const env = desktopEnv({ WAYMARK_CONFIG: config, WAYMARK_PORT: String(port), WAYMARK_INPROCESS: '1',
  ...(external ? { LOGIN_TEST_SPKI: fingerprint, LOGIN_TEST_CERT: cert } : {}) });
let cdp, extCdp, debugPort, child, serial = 0;
const events = [], evidence = [];
async function wait(check, label, count = 160) {
  for (let i = 0; i < count; i++) {
    if (await check()) return;
    if (child?.exitCode != null) break;
    await sleep(150);
  }
  throw new Error('Timed out: ' + label + ' ' + JSON.stringify(events));
}
async function start(stage = 'first') {
  events.length = 0;
  child = spawn(electron, ['--ignore-certificate-errors-spki-list=' + fingerprint, resolve('tests/fixtures/login-main.mjs')],
    { env: { ...env, LOGIN_TEST_STAGE: stage }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true });
  child.on('message', message => {
    if (message.debug) { debugPort = message.debug; console.log(engine, message.program); }
    if (message.test) { events.push(message.test); console.log(message.test); }
  });
  await wait(() => fetch(base + '/health').then(r => r.ok, () => false), 'startup', 500);
  const debug = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split(/\r?\n/)[0];
  cdp = await chromium.connectOverCDP('http://127.0.0.1:' + debug);
  return cdp.contexts()[0].pages().find(page => page.url().includes('agent-shell=1'));
}
async function stop() {
  await extCdp?.close().catch(() => {});
  extCdp = debugPort = undefined;
  await cdp?.close().catch(() => {});
  cdp = undefined;
  if (child?.connected) child.send('quit');
  if (child && child.exitCode === null) await wait(() => child.exitCode !== null, 'shutdown', 120);
}
async function call(name, args) {
  const res = await fetch(base + '/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      'x-waymark-client': 'cli/0.9-test', 'x-waymark-session': 'login-e2e' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++serial, method: 'tools/call', params: { name, arguments: args } })
  });
  const line = (await res.text()).split('\n').find(line => line.startsWith('data:'));
  const reply = JSON.parse(line.slice(5));
  const text = reply.result.content[0].text;
  evidence.push(text);
  const body = JSON.parse(text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n[END_UNTRUSTED')));
  if (reply.result.isError) throw new Error('MCP ' + name + ' failed: ' + String(body.error).slice(0, 100));
  return body;
}
const cli = (...args) => JSON.parse(execFileSync('python', ['-m', 'waymark_browser', '--url', base, 'passwords', ...args],
  { env: { ...env, PYTHONPATH: resolve('cli/src') }, encoding: 'utf8' }));

async function openPanel(shell, tab) {
  await call('tabs', { action: 'active', page: tab.id });
  await shell.click('#more');
  const button = shell.getByRole('menuitem', { name: /Password|密码本/ });
  await button.waitFor();
  if (!existsSync(join(root, 'menu.png'))) await shell.locator('#menu-pop').screenshot({ path: join(root, 'menu.png') });
  await button.click();
  await wait(() => events.includes('visible'), 'trusted panel');
  assert(!cdp.contexts().flatMap(c => c.pages()).some(p => p.url().includes('login.html')));
}

try {
  const shell = await start();
  const tab = await newTab();
  if (external) assert(debugPort, 'expected a real external process');
  assert.equal(cli().enabled, true);
  assert.equal((await fetch(base + '/api/login-settings')).status, 403);
  await openPanel(shell, tab);
  assert.equal(cli('--auto-save', 'off').autoSave, false);
  await wait(() => events.includes('closed:0'), 'first login');
  console.log('first login', { posts, encrypted: existsSync(join(profile, 'waymark-login.bin')) });
  assert.equal(posts, 1);
  assert.equal(cli().autoSave, true);
  assert(existsSync(join(profile, 'waymark-login.bin')));
  assert.match((await call('read', { page: tab.id })).text, /Signed in/);
  await stop();
  const again = await start('add');
  const next = await newTab();
  const snapshot = () => call('snapshot', { page: next.id });
  const click = ref => call('act', { kind: 'click', ref, page: next.id });
  const ready = snap => Object.values(snap.refs).find(item => item.line.includes('protected login ready'));
  assert(ready(await snapshot()));
  assert.equal(cli('--enabled', 'off').enabled, false);
  assert(!ready(await snapshot()));
  assert.equal(cli('--enabled', 'on').enabled, true);
  const guest = Object.values((await snapshot()).refs).find(item => item.name === 'Guest');
  await click(guest.ref);
  assert.equal(posts, 1);
  const grant = ready(await snapshot());
  if (external) extCdp = await chromium.connectOverCDP('http://127.0.0.1:' + debugPort);
  const page = (extCdp ?? cdp).contexts()[0].pages().find(p => p.url() === url);
  await page.screenshot({ path: join(root, 'guest.png') });
  assert((await call('screenshot', { page: next.id })).bytes > 0);
  assert(await page.evaluate(() => [...document.querySelectorAll('input:not([type=hidden])')].every(el => !el.value)));
  await page.evaluate(() => document.querySelector('input[type=hidden]').value = 'changed');
  await assert.rejects(click(grant.ref), /Protected login/);
  assert.equal(posts, 1);
  await page.evaluate(() => document.querySelector('input[type=hidden]').value = 'sample');
  const result = await click(ready(await snapshot()).ref);
  assert.equal(result.protectedLogin, 'submitted');
  assert.equal(posts, 2);
  assert.match((await call('read', { page: next.id })).text, /Signed in/);
  const another = await newTab();
  await openPanel(again, another);
  await wait(() => events.includes('closed:0'), 'second account');
  assert.equal(posts, 3);
  await stop();
  const third = await start('select');
  const multi = await newTab();
  const list = () => call('snapshot', { page: multi.id });
  assert(!ready(await list()), 'two accounts with no explicit default');
  await openPanel(third, multi);
  await wait(() => events.includes('selected'), 'select account');
  const issued = ready(await list());
  assert(issued);
  assert.equal(cli('--enabled', 'off').enabled, false);
  assert.equal(cli('--enabled', 'on').enabled, true);
  await assert.rejects(call('act', { kind: 'click', ref: issued.ref, page: multi.id }), /Protected login/);
  assert.equal(posts, 3);
  const selected = ready(await list());
  assert(selected);
  const final = await call('act', { kind: 'click', ref: selected.ref, page: multi.id });
  assert.equal(final.protectedLogin, 'submitted');
  assert.equal(posts, 4);
  assert.equal(leaked, false);
  await stop();
  if (external && process.argv.includes('--cross')) {
    const previous = JSON.parse(readFileSync(config, 'utf8'));
    const other = engine === 'chrome' ? 'edge' : 'chrome';
    previous.profiles.matrix.engine = other;
    writeFileSync(config, JSON.stringify(previous));
    await start('cross');
    const isolated = await newTab();
    assert(!ready(await call('snapshot', { page: isolated.id })), 'must not reuse a same-name profile on another engine');
    assert.equal(posts, 4);
    await stop();
    console.log('PASS: same profile name and origin, different engine, no grant');
  }
  const files = readdirSync(audit, { recursive: true, withFileTypes: true }).filter(f => f.isFile());
  for (const body of [first, second]) for (const field of ['account', 'pass']) {
    const value = new URLSearchParams(body).get(field);
    assert(!evidence.some(text => text.includes(value)));
    assert(!readFileSync(join(profile, 'waymark-login.bin')).includes(value));
    assert(!files.some(f => readFileSync(join(f.parentPath, f.name)).includes(value)));
  }
  console.log('PASS:', engine, 'login across restart, two accounts, CLI sync, guest, modified form, audit and tool results');
} finally {
  site.close();
  await stop();
}
