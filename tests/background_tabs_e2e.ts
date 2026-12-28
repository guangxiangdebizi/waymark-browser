import { desktopEnv } from '../src/app/desktopEnv.js';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import electron from 'electron';
import { _electron } from 'playwright-core';
import { removeDir } from './fixtures/removeDir.js';

// Issue #21: an agent works in a tab the user has never looked at, while the user types on /home.
//  1. That tab has a real size, and a click in it changes the page (a tool answering ok proves neither).
//  2. Opening, navigating, clicking, filling and popups there never move the keyboard off /home.
// The tabs are those of the window itself; with the argument `auto` they are in the browser a person gets without a
// setting (#90), an installed Chrome, and the window shows them as mirrors.
const engine = process.argv[2] ?? 'electron';

const data = mkdtempSync(join(tmpdir(), 'waymark-background-'));
const listen = (server: Server) => new Promise<number>(done => server.listen(0, '127.0.0.1', () => done((server.address() as { port: number }).port)));
const fixture = createServer((req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(`<!doctype html><title>${req.url}</title><button id="b" onclick="document.querySelector('#n').textContent = 'clicked ' + ++window.n">Count</button>
    <p id="n">clicked 0</p><input id="i" aria-label="Name"><a id="pop" href="/popup" target="_blank">Open popup</a><script>window.n = 0; document.querySelector('#i').focus();</script>`);
});
const fixturePort = await listen(fixture);
const probe = createServer();
const port = await listen(probe);
await new Promise(done => probe.close(done));
assert.notEqual(port, 9510);
const base = `http://127.0.0.1:${port}`;
const config = join(data, 'config.json');
writeFileSync(config, JSON.stringify({
  settingsFile: join(data, 'settings.json'), taskDirectory: join(data, 'tasks'), server: { host: '127.0.0.1', port }, audit: { directory: join(data, 'audit') },
  browser: { engine, userDataDir: join(data, 'profile'), ambientMouse: { enabled: false } }, challenge: { ocrPrewarm: 'off' }
}));

const app = await _electron.launch({ executablePath: electron as unknown as string, args: [resolve('dist/app/electron-main.js')], env: { ...desktopEnv(), WAYMARK_CONFIG: config, WAYMARK_PORT: String(port), WAYMARK_INPROCESS: '1' } as Record<string, string> });
const client = new Client({ name: 'background-tabs', version: '1.0' });
try {
  for (const deadline = Date.now() + 60_000; !await fetch(base + '/health').then(r => r.ok, () => false);) { assert.ok(Date.now() < deadline, 'Electron did not start'); await sleep(200); }
  const shell = app.context().pages().find(page => page.url().includes('agent-shell=1'));
  assert.ok(shell, 'shell target');
  await shell.waitForFunction(() => (window as any).WaymarkShell?.state.online, undefined, { timeout: 15_000 });
  type Tab = { id: number; active: boolean; url: string };
  const tabs = () => shell.evaluate(() => (window as any).agentShell.list()) as Promise<Tab[]>;
  // The server answers before the window's first tab has its page (#27).
  let home: Tab | undefined;
  for (const deadline = Date.now() + 15_000; !(home = (await tabs()).find(tab => tab.url.includes('/home'))) && Date.now() < deadline;) await sleep(100);
  assert.ok(home?.active, `the window starts on /home: ${JSON.stringify(await tabs())}`);

  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as Array<{ text: string }>)[0].text;
    assert.ok(!result.isError, text);
    return JSON.parse(text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n[END_UNTRUSTED')));
  };

  // The user's keyboard is on /home. Every web contents that takes it from now on is written down, existing or new.
  await app.evaluate(({ app: electronApp, webContents }, id) => {
    (globalThis as any).focusTaken = [];
    for (const contents of webContents.getAllWebContents()) contents.on('focus', () => { if (contents.id !== id) (globalThis as any).focusTaken.push(contents.id); });
    electronApp.on('web-contents-created', (_event, contents) => { contents.on('focus', () => { (globalThis as any).focusTaken.push(contents.id); }); });
    webContents.fromId(id)!.focus();
  }, home.id);
  const keyboard = () => app.evaluate(({ webContents }, id) => ({ home: webContents.fromId(id)!.isFocused(), taken: [...(globalThis as any).focusTaken] as number[] }), home.id);
  for (let i = 0; i < 50 && !(await keyboard()).home; i++) await sleep(100);
  await app.evaluate(() => { (globalThis as any).focusTaken.length = 0; });
  assert.deepEqual(await keyboard(), { home: true, taken: [] }, 'the test starts with the keyboard on /home');
  const stays = async (step: string) => {
    await sleep(150); // focus moves a little after the call answers
    assert.deepEqual(await keyboard(), { home: true, taken: [] }, `${step} took the keyboard from /home`);
    assert.equal((await tabs()).find(tab => tab.active)?.id, home.id, `${step} moved the window off /home`);
  };

  const site = `http://127.0.0.1:${fixturePort}`;
  const opened = await call('tabs', { action: 'new', url: `${site}/one` });
  await stays('tabs new');
  const page = opened.id as number;
  const size = async () => (await call('evaluate', { page, expression: '[innerWidth, innerHeight]' })).result as [number, number];
  const [width, height] = await size();
  assert.ok(width >= 320 && height >= 300, `a tab never shown is ${width}x${height}`);

  let clicks = 0;
  const use = async (label: string) => {
    const refs = Object.entries((await call('snapshot', { page })).refs) as Array<[string, { name: string }]>;
    const ref = (name: string) => refs.find(([, item]) => item.name === name)![0];
    await call('act', { page, kind: 'click', ref: ref('Count') });
    await stays(`${label}: click`);
    assert.equal((await call('evaluate', { page, expression: 'document.querySelector("#n").textContent' })).result, `clicked ${++clicks}`, `${label}: the click reached the page`);
    await call('act', { page, kind: 'fill', fields: [{ ref: ref('Name'), value: label }] });
    await stays(`${label}: fill`);
    assert.equal((await call('evaluate', { page, expression: 'document.querySelector("#i").value' })).result, label);
    return ref;
  };
  await use('never shown');
  await call('navigate', { page, url: `${site}/two` });
  await stays('navigate in the same site');
  clicks = 0;
  await use('same site');
  await call('navigate', { page, url: `http://localhost:${fixturePort}/three` });
  await stays('navigate to another site');
  clicks = 0;
  const ref = await use('other site');
  const before = (await tabs()).length;
  await call('act', { page, kind: 'click', ref: ref('Open popup') });
  for (let i = 0; i < 50 && (await tabs()).length === before; i++) await sleep(100);
  assert.equal((await tabs()).length, before + 1, 'the popup opened a tab');
  await stays('a popup of the hidden tab');
  const shot = await call('screenshot', { page });
  assert.ok(shot.width >= 320 && shot.height >= 300, `screenshot of a hidden tab is ${shot.width}x${shot.height}`);
  await stays('screenshot');
  console.log(`1. never-shown tab: ${width}x${height}; clicks, fills and a screenshot land in it`);
  console.log('2. the keyboard stayed on /home through tabs new, navigate (same and other site), click, fill, popup and screenshot');

  // A tab born while the window is minimized has no size until the window comes back.
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].minimize(); });
  for (let i = 0; i < 50 && !await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMinimized()); i++) await sleep(100);
  const hidden = await call('tabs', { action: 'new', url: `${site}/minimized` });
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].restore(); });
  await sleep(300);
  const sized = (await call('evaluate', { page: hidden.id, expression: '[innerWidth, innerHeight]' })).result as [number, number];
  assert.ok(sized[0] >= 320 && sized[1] >= 300, `a tab opened while minimized is ${sized.join('x')} after the window came back`);
  const button = (Object.entries((await call('snapshot', { page: hidden.id })).refs) as Array<[string, { name: string }]>).find(([, item]) => item.name === 'Count')![0];
  await call('act', { page: hidden.id, kind: 'click', ref: button });
  assert.equal((await call('evaluate', { page: hidden.id, expression: 'document.querySelector("#n").textContent' })).result, 'clicked 1');
  console.log(`3. opened while minimized: ${sized.join('x')} once restored, and a click lands`);

  if (engine === 'electron') {
    // In the tab on screen a link opens where a click opens it: in front.
    await shell.evaluate((id: number) => (window as any).agentShell.activate(id, true), (await tabs()).find(tab => tab.url === `http://localhost:${fixturePort}/three`)!.id);
    const listed = new Set((await tabs()).map(tab => tab.id));
    await app.context().pages().find(item => item.url() === `http://localhost:${fixturePort}/three`)!.evaluate(() => { (document.querySelector('#pop') as HTMLAnchorElement).click(); });
    for (let i = 0; i < 50 && (await tabs()).length === listed.size; i++) await sleep(100);
    assert.ok(!listed.has((await tabs()).find(tab => tab.active)!.id), 'a link of the tab on screen opens in front');
    console.log('4. a link clicked in the tab on screen opens in front');
  }
  console.log(`BACKGROUND TABS E2E PASS (engine ${engine})`);
} finally {
  await client.close().catch(() => undefined);
  await app.close().catch(() => undefined);
  fixture.closeAllConnections();
  fixture.close();
  removeDir(data);
}
