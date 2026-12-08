import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import electron from 'electron';
import { chromium, type Browser, type Page } from 'playwright-core';

const data = mkdtempSync(join(tmpdir(), 'waymark-console-'));
const output = process.argv[2] ? resolve(process.argv[2]) : undefined;
const fixture = createServer((req, res) => {
  if (req.url === '/favicon.svg') {
    res.setHeader('Content-Type', 'image/svg+xml');
    res.end('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="5" fill="#5b5bd6"/><path d="M7 7h10M7 12h10M7 17h6" stroke="white" stroke-width="2"/></svg>');
    return;
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  const name = /^\/([ab])\/(\d+)$/.exec(req.url ?? '');
  const title = name ? `Fixture ${name[1].toUpperCase()}-${name[2]}` : 'Local fixture';
  res.end(`<!doctype html><title>${title}</title><link rel="icon" href="/favicon.svg"><style>body{background:#f2f5ff;color:#14223b;font:18px system-ui;margin:70px}main{max-width:680px;background:white;padding:38px;border-radius:14px}button{padding:8px 18px}</style><main><p>WAYMARK / LOCAL ACCEPTANCE</p><h1>${title}</h1><p>Isolated fixture for the desktop console and handoff workflow.</p><button>Review item</button></main>`);
});
const portOf = (server: ReturnType<typeof createServer>) => (server.address() as { port: number }).port;
const start = (server: ReturnType<typeof createServer>) => new Promise<void>(done => server.listen(0, '127.0.0.1', done));
const probe = createServer();
await start(probe);
const port = portOf(probe);
await new Promise<void>(done => probe.close(() => done()));
assert.notEqual(port, 9510);
await start(fixture);
const origin = `http://127.0.0.1:${portOf(fixture)}`;
const base = `http://127.0.0.1:${port}`;
const config = join(data, 'config.json');
const userData = join(data, 'electron-profile');
writeFileSync(config, JSON.stringify({
  uiLanguage: 'zh-CN', theme: 'light', tidyOnFinish: false, showWorking: true,
  settingsFile: join(data, 'settings.json'), taskDirectory: join(data, 'tasks'),
  server: { host: '127.0.0.1', port }, audit: { directory: join(data, 'audit') },
  browser: { userDataDir: userData, ambientMouse: { enabled: false } }, challenge: { ocrPrewarm: 'off' }
}));
const child = spawn(electron as unknown as string, [resolve('dist/app/electron-main.js')], {
  env: { ...process.env, WAYMARK_CONFIG: config, WAYMARK_PORT: String(port), WAYMARK_INPROCESS: '1' },
  stdio: ['ignore', 'pipe', 'pipe']
});
const closed = new Promise<void>(done => { child.once('exit', () => done()); child.once('error', () => done()); });
let log = '';
child.stdout?.on('data', chunk => { log += chunk; });
child.stderr?.on('data', chunk => { log += chunk; });
const clients: Client[] = [];
const transports: StreamableHTTPClientTransport[] = [];
let cdp: Browser | undefined;
async function client(name: string) {
  const instance = new Client({ name, version: '0.9-test' });
  const transport = new StreamableHTTPClientTransport(new URL(base + '/mcp'));
  await instance.connect(transport);
  clients.push(instance);
  transports.push(transport);
  return async (tool: string, args: Record<string, unknown> = {}) => {
    const result = await instance.callTool({ name: tool, arguments: args });
    const text = (result.content as { text: string }[])[0].text;
    return { isError: !!result.isError, ...JSON.parse(text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n[END_UNTRUSTED'))) };
  };
}

async function shot(page: Page, filename: string) {
  if (!output) return;
  mkdirSync(output, { recursive: true });
  const session = await page.context().newCDPSession(page);
  try {
    const { data } = await session.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    const image = Buffer.from(data, 'base64');
    assert.equal(image.subarray(1, 4).toString(), 'PNG');
    assert.ok(image.length > 1000, 'screenshot must contain a rendered page');
    writeFileSync(join(output, filename), image);
  } finally { await session.detach(); }
}

const timeout = { timeout: 15_000 };
try {
  const deadline = Date.now() + 60_000;
  while (!await fetch(base + '/health').then(r => r.ok, () => false)) {
    if (child.exitCode !== null || Date.now() > deadline) throw new Error('Electron did not start');
    await sleep(200);
  }
  const [cdpPort] = readFileSync(join(userData, 'DevToolsActivePort'), 'utf8').split(/\r?\n/);
  cdp = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
  const context = cdp.contexts()[0];
  const shell = context.pages().find(page => page.url().includes('agent-shell=1'));
  assert.ok(shell);
  await shell.waitForFunction(() => (window as any).WaymarkShell?.state.online, undefined, timeout);
  const errors: string[] = [];
  shell.on('pageerror', error => errors.push(error.message));
  const [a, b] = await Promise.all([client('codex'), client('claude-code')]);
  assert.equal(new Set(transports.map(transport => transport.sessionId)).size, 2);
  const [aId, bId] = await Promise.all([a('whoami'), b('whoami')]);
  assert.notEqual(aId.taskId, bId.taskId);
  await Promise.all([a('name_session', { name: 'Inventory workbook' }), b('name_session', { name: 'Document review' })]);
  let lastA: any;
  for (let n = 1; n <= 20; n++) {
    const [first, second] = await Promise.all([
      a('tabs', { action: 'open', url: origin + '/a/' + n }),
      b('tabs', { action: 'open', url: origin + '/b/' + n })
    ]);
    assert.ok(first.id && second.id && !first.isError && !second.isError && first.ok !== false && second.ok !== false, JSON.stringify({ first, second }));
    lastA = first;
  }
  const partition = await a('tabs', { action: 'list' });
  assert.equal(partition.mine.length, 20);
  assert.equal(partition.otherAgents.length, 20);
  assert.ok(partition.user.length >= 1);
  await shell.waitForFunction(() => (window as any).WaymarkShell.state.tabs.filter((tab: any) => tab.taskId).length === 40, undefined, timeout);
  const tabs = await shell.evaluate(() => (window as any).agentShell.list()) as Array<any>;
  const grouped = tabs.filter(tab => tab.groupId);
  assert.equal(grouped.length, 40);
  assert.ok(grouped.every(tab => tab.client?.kind && Number.isInteger(tab.pageId) && tab.error === null));
  assert.equal(grouped.filter((tab, index) => tab.groupId !== grouped[index - 1]?.groupId).length, 2, 'two contiguous groups');
  await shell.locator('#strip.overflow').waitFor(timeout);
  await shot(shell, '01-40-agent-tabs.png');

  const native = tabs.find(tab => tab.pageId === lastA.id);
  const page = context.pages().find(page => page.url() === origin + '/a/20');
  assert.ok(native && page);
  await shell.evaluate((id: number) => (window as any).agentShell.activate(id), native.id);
  await shell.locator('#workbar [data-takeover="on"]').click();
  await shell.locator('#workbar [data-takeover="off"]').waitFor(timeout);
  assert.equal((await a('navigate', { page: lastA.id, url: origin + '/a/20' })).code, 'HUMAN_TAKEOVER');
  assert.ok(!(await a('read', { page: lastA.id })).isError);
  const other = partition.mine.find((tab: any) => tab.id !== lastA.id);
  assert.ok(!(await a('navigate', { page: other.id, url: other.url })).isError, 'another tab in the same task is not held');
  await shell.evaluate((id: number) => (window as any).agentShell.activate(id), native.id);
  await shell.locator('#workbar [data-takeover="off"]').click();
  await shell.locator('#workbar [data-takeover="on"]').waitFor(timeout);

  const reason = 'Please review the local fixture before continuing.';
  const help = await a('request_human_help', { kind: 'approval', page: lastA.id, reason });
  await shell.locator('#takeover:not([hidden])').getByText(reason).waitFor(timeout);
  assert.equal((await fetch(base + '/api/human-help').then(r => r.json()))[0].tabId, native.id);
  const trace = await a('screenshot', { page: lastA.id });
  assert.ok(trace.file && trace.bytes > 1000);
  await shot(shell, '02-human-help-bar.png');
  await shell.keyboard.press('Control+Shift+a');
  await shell.locator('#tab-pop:not([hidden])').waitFor(timeout);
  assert.equal(await shell.locator('#tab-pop [data-pop-tab]').count(), tabs.length);
  await shell.waitForFunction(() => (document.querySelector('#snapshot') as HTMLElement).style.backgroundImage.includes('data:image'), undefined, timeout);
  await shot(shell, '03-all-tabs-overlay.png');
  await shell.keyboard.press('Escape');
  await shell.locator('#tab-pop').waitFor({ state: 'hidden', ...timeout });

  await shell.evaluate(() => (window as any).agentShell.openConsole(''));
  const consolePage = context.pages().find(page => page.url().startsWith(base + '/home'));
  assert.ok(consolePage);
  consolePage.on('pageerror', error => errors.push(error.message));
  await consolePage.locator('.home-head').waitFor(timeout);
  await consolePage.getByText(reason, { exact: true }).first().waitFor(timeout);
  await shot(consolePage, '04-console-home.png');
  await shell.evaluate(() => (window as any).agentShell.openConsole('history'));
  await consolePage.locator('.row[data-task]').first().waitFor(timeout);
  await shot(consolePage, '05-console-history.png');
  await shell.evaluate((id: string) => (window as any).agentShell.openConsole('history/' + id), aId.taskId);
  await consolePage.locator('.step .what').first().waitFor(timeout);
  await consolePage.locator('.step img').first().waitFor(timeout);
  await shot(consolePage, '06-console-task-detail.png');
  await shell.evaluate(() => (window as any).agentShell.openConsole('settings'));
  await consolePage.locator('#set-storage').waitFor(timeout);
  assert.equal(await context.pages().filter(page => page.url().startsWith(base + '/home')).length, 1);
  await shot(consolePage, '07-console-settings.png');

  await shell.evaluate((id: number) => (window as any).agentShell.activate(id), native.id);
  await shell.locator('#takeover [data-help-cmd="claim"]').click();
  await shell.locator('#takeover [data-help-cmd="claim"]').waitFor({ state: 'hidden', ...timeout });
  const wait = a('await_human_help', { id: help.id, timeoutMs: 5_000 });
  await shell.locator('#takeover [data-help-cmd="resolve"]').click();
  assert.equal((await wait).status, 'resolved');
  await shell.locator('#takeover').waitFor({ state: 'hidden', ...timeout });
  const bTabs = grouped.filter(tab => tab.taskId === bId.taskId).map(tab => tab.id);
  await shell.evaluate((ids: number[]) => (window as any).agentShell.closeTabs(ids), bTabs);
  await shell.waitForFunction(id => !(window as any).WaymarkShell.state.tabs.some((tab: any) => tab.taskId === id), bId.taskId, timeout);
  assert.deepEqual(errors, []);
  console.log(`DESKTOP CONSOLE PASS: isolated port ${port}, 2 sessions, 40 agent tabs, handoff and console routes`);
  if (output) console.log('CDP screenshots: ' + output);
} catch (error) {
  console.error(log);
  throw error;
} finally {
  await Promise.allSettled(clients.map(client => client.close()));
  await cdp?.close().catch(() => undefined);
  if (child.pid && child.exitCode === null) {
    if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    else child.kill();
  }
  await closed;
  fixture.closeAllConnections();
  await new Promise<void>(done => fixture.close(() => done()));
  rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
