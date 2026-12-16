// Issues #14 and #15 in the desktop app: tabs the runtime factory did not make (a target=_blank link, window.open, the
// user's new-tab button) are really closed and activated in the window, and a new tab that cannot load stays open
// under the id its error names. Run after `npm run build`. Both layouts are run: the runtime inside Electron's main
// process (as `waymark start` runs it), and Playwright driving Electron from this process (start.ts, the layout of
// WAYMARK_LEGACY_DRIVER=1).
import { desktopEnv } from '../src/app/desktopEnv.js';
import { loadConfig } from '../src/config.js';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import electronPath from 'electron';
import { chromium, type Page } from 'playwright-core';

const fixture = createServer((req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(req.url === '/' ? readFileSync('tests/fixtures/feedback-tabs.html', 'utf8') : `<!doctype html><title>${req.url}</title><h1>${req.url}</h1>`);
});
await new Promise<void>(done => fixture.listen(0, '127.0.0.1', done));
const site = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`;

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>(done => probe.listen(0, '127.0.0.1', done));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>(done => probe.close(() => done()));
  return port;
}

function writeConfig(directory: string, port: number): string {
  const config = loadConfig('desktop', { form: './config/electron.json', quiet: true });
  Object.assign(config.server, { port });
  config.settingsFile = join(directory, 'settings.json');
  config.browser.userDataDir = join(directory, 'profile');
  config.audit.directory = join(directory, 'audit');
  config.browser.ambientMouse.enabled = false;
  const file = join(directory, 'config.json');
  writeFileSync(file, JSON.stringify(config));
  return file;
}

interface NativeTab { id: number; url: string; active: boolean }
type Result = { ok: true; value: any } | { ok: false; value: any };

async function scenario(layout: string, base: string, shell: Page): Promise<void> {
  let id = 0;
  const call = async (name: string, args: unknown = {}): Promise<Result> => {
    const response = await fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-waymark-client': 'cli/0.9-test', 'x-waymark-session': `tab-close-${layout}`, 'x-waymark-stateless': '1' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) });
    const text = await response.text();
    const reply = JSON.parse(text.split(/\r\n|\r|\n/).find(line => line.startsWith('data:'))!.slice(5));
    const body: string = reply.result.content[0].text;
    const value = JSON.parse(body.slice(body.indexOf('\n') + 1, body.lastIndexOf('\n[END_UNTRUSTED')));
    return { ok: !reply.result.isError, value };
  };
  const ok = async (name: string, args: unknown = {}) => { const result = await call(name, args); assert.ok(result.ok, `${name} ${JSON.stringify(args)}: ${JSON.stringify(result.value)}`); return result.value; };
  const native = async () => await shell.evaluate(() => (window as any).agentShell.list()) as NativeTab[];
  const listed = async () => {
    const { mine, otherAgents, user } = await ok('tabs', { action: 'list' });
    return [...mine, ...otherAgents, ...user] as Array<{ id: number; url: string }>;
  };
  const waitFor = async <T>(what: string, check: () => Promise<T | undefined>): Promise<T> => {
    const until = Date.now() + 10000;
    for (;;) {
      const value = await check();
      if (value !== undefined) return value;
      if (Date.now() > until) throw new Error(`${layout}: timed out waiting for ${what}; window tabs ${JSON.stringify(await native())}`);
      await new Promise(r => setTimeout(r, 100));
    }
  };
  const tabAt = (path: string) => waitFor(`a tab at ${path}`, async () => (await listed()).find(tab => tab.url === site + path));
  /** close through tabs, then the window must have one tab less (not just the list) and tabs must not list it. */
  const closes = async (tab: { id: number; url: string }, how: string, byUrl = true) => {
    const before = await native();
    if (byUrl) assert.ok(before.some(item => item.url === tab.url), `${layout} ${how}: the window shows ${tab.url}`);
    assert.equal((await ok('tabs', { action: 'close', page: tab.id })).closed, tab.id);
    await waitFor(`${how} to leave the window`, async () => (await native()).length === before.length - 1 ? true : undefined);
    if (byUrl) assert.equal((await native()).filter(item => item.url === tab.url).length, before.filter(item => item.url === tab.url).length - 1);
    assert.equal((await listed()).some(item => item.id === tab.id), false, `${layout} ${how}: no longer listed`);
  };
  const activates = async (tab: { id: number; url: string }, how: string) => {
    await ok('tabs', { action: 'active', page: tab.id });
    await waitFor(`${how} to be the window's active tab`, async () => (await native()).find(item => item.active)?.url === tab.url ? true : undefined);
  };

  const opener = await ok('tabs', { action: 'new', url: site + '/' });
  const snapshot = await ok('snapshot', { page: opener.id });
  const refs = Object.values(snapshot.refs) as Array<{ ref: string; name: string }>;
  await ok('act', { page: opener.id, kind: 'click', ref: refs.find(ref => ref.name === 'Open landing in a new tab')!.ref });
  const blank = await tabAt('/landing?from=blank');
  await ok('act', { page: opener.id, kind: 'click', ref: refs.find(ref => ref.name === 'Open landing with window.open')!.ref });
  const opened = await tabAt('/landing?from=script');
  // The user's new-tab button (the shell's tabs:new).
  await shell.evaluate(url => (window as any).agentShell.newTab(url), site + '/typed');
  const typed = await tabAt('/typed');

  await activates(blank, 'target=_blank tab');
  await activates(typed, 'user tab');
  await activates(opened, 'window.open tab');
  await closes(blank, 'target=_blank tab');
  await closes(opened, 'window.open tab');
  await closes(typed, 'user tab');
  await closes(opener, 'factory tab');

  // #15: a new tab that cannot load is kept, and the error names it.
  const failed = await call('tabs', { action: 'new', url: `http://127.0.0.1:${await freePort()}/`, keepOnError: true });
  assert.equal(failed.ok, false);
  assert.equal(failed.value.code, 'NAVIGATION_FAILED', JSON.stringify(failed.value));
  const page = failed.value.page as number;
  assert.ok(Number.isInteger(page), JSON.stringify(failed.value));
  assert.match(failed.value.error, new RegExp(`^New tab ${page} could not load the address`));
  assert.match(failed.value.hint, new RegExp(`waymark close ${page}`));
  const errorTab = await waitFor('the error tab in tabs', async () => (await listed()).find(tab => tab.id === page));
  // The window may show the error page's own address (chrome-error://) rather than the one asked for: count tabs instead.
  await closes(errorTab, 'tab with the error page', false);
  console.log(`TAB CLOSE E2E (${layout}) PASS: target=_blank, window.open, user and factory tabs activated and closed in the window; failed open kept as tab ${page} and closed by its id`);
}

async function inProcess(): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'waymark-tab-close-'));
  const port = await freePort();
  const configFile = writeConfig(directory, port);
  const base = `http://127.0.0.1:${port}`;
  const extra = (process.env.WAYMARK_ELECTRON_ARGS ?? '').split(/\s+/).filter(Boolean);
  const child = spawn(electronPath as unknown as string, [...extra, resolve('dist/app/electron-main.js')], { env: { ...desktopEnv(), WAYMARK_CONFIG: configFile, WAYMARK_INPROCESS: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', chunk => { log += chunk; });
  child.stderr.on('data', chunk => { log += chunk; });
  try {
    const started = Date.now();
    for (;;) {
      try { if ((await (await fetch(base + '/api/status')).json()).tabs >= 1) break; } catch { /* starting */ }
      if (Date.now() - started > 60000) throw new Error('in-process Waymark did not start:\n' + log);
      await new Promise(r => setTimeout(r, 200));
    }
    // A second DevTools client, only to read the window's own tab strip (window.agentShell, as the shell page sees it).
    const [devtools] = readFileSync(join(directory, 'profile', 'DevToolsActivePort'), 'utf8').split(/\r?\n/);
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${devtools}`);
    try {
      const shell = browser.contexts()[0].pages().find(page => page.url().includes('agent-shell=1'));
      assert.ok(shell, 'the shell window');
      await scenario('in-process', base, shell);
    } finally { await browser.close().catch(() => undefined); }
  } finally {
    child.kill();
    await new Promise(r => setTimeout(r, 1500));
  }
}

async function legacyDriver(): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'waymark-tab-close-legacy-'));
  const port = await freePort();
  process.env.WAYMARK_CONFIG = writeConfig(directory, port);
  const { startWaymark } = await import('../src/app/start.js');
  const app = await startWaymark();
  try {
    await scenario('legacy driver', `http://127.0.0.1:${port}`, await app.electronApp.firstWindow());
  } finally {
    await app.electronApp.close().catch(() => undefined);
    await app.closed.catch(() => undefined);
  }
}

try {
  await inProcess();
  await legacyDriver();
} finally {
  fixture.close();
}
