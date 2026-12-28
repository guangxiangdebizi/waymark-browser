// Production layout: Electron started directly (as `waymark start` does), runtime inside its main process. An agent's
// tabs are where a person without a setting has them, in an installed Chrome (#90); with the argument `electron` in the window.
import { desktopEnv } from '../src/app/desktopEnv.js';
import { loadConfig } from '../src/config.js';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import electronPath from 'electron';
import { chromium } from 'playwright-core';

const directory = mkdtempSync(join(tmpdir(), 'waymark-inprocess-'));
const fixture = createServer((req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(req.url === '/webdriver' ? '<p id="out"></p><script>out.textContent = `webdriver=${navigator.webdriver}`</script>' : readFileSync('tests/fixtures/basic.html', 'utf8'));
});
await new Promise<void>(done => fixture.listen(0, '127.0.0.1', done));
const site = `http://127.0.0.1:${(fixture.address() as { port: number }).port}/`;
const probe = createServer();
await new Promise<void>(done => probe.listen(0, '127.0.0.1', done));
const port = (probe.address() as { port: number }).port;
await new Promise<void>(done => probe.close(() => done()));
const config = loadConfig('desktop', { form: './config/electron.json', quiet: true });
Object.assign(config.server, { port });
config.settingsFile = join(directory, 'settings.json');
config.browser.userDataDir = join(directory, 'profile');
const engine = process.argv[2];
if (engine) config.browser.engine = engine as typeof config.browser.engine;
config.audit.directory = join(directory, 'audit');
writeFileSync(join(directory, 'config.json'), JSON.stringify(config));
const base = `http://127.0.0.1:${port}`;
const extra = (process.env.WAYMARK_ELECTRON_ARGS ?? '').split(/\s+/).filter(Boolean);
const child = spawn(electronPath as unknown as string, [...extra, resolve('dist/app/electron-main.js')], { env: { ...desktopEnv(), WAYMARK_CONFIG: join(directory, 'config.json'), WAYMARK_INPROCESS: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
child.stdout.on('data', chunk => { log += chunk; });
child.stderr.on('data', chunk => { log += chunk; });
let id = 0;
let cdp: Awaited<ReturnType<typeof chromium.connectOverCDP>> | undefined;
async function call(name: string, args: unknown = {}) {
  const response = await fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-waymark-client': 'cli/0.9-test', 'x-waymark-session': 'inproc' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) });
  const text = await response.text();
  const reply = JSON.parse(text.split('\n').find(line => line.startsWith('data:'))!.slice(5));
  const body: string = reply.result.content[0].text;
  const value = JSON.parse(body.slice(body.indexOf('\n') + 1, body.lastIndexOf('\n[END_UNTRUSTED')));
  if (reply.result.isError) throw Object.assign(new Error(value.error), { code: value.code });
  return value;
}
try {
  const started = Date.now();
  for (;;) {
    try { if ((await (await fetch(base + '/api/status')).json()).tabs >= 1) break; } catch { /* starting */ }
    if (Date.now() - started > 60000) throw new Error('in-process Waymark did not start:\n' + log);
    await new Promise(r => setTimeout(r, 200));
  }
  const [cdpPort] = readFileSync(join(config.browser.userDataDir, 'DevToolsActivePort'), 'utf8').split(/\r?\n/);
  cdp = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
  const shell = cdp.contexts()[0].pages().find(page => page.url().includes('agent-shell=1'));
  assert.ok(shell);
  await shell.evaluate(() => {
    const ui = window as any;
    ui.testWork = [];
    ui.testHelp = [];
    ui.agentShell.onWork((event: unknown) => ui.testWork.push(event));
    ui.agentShell.onHumanHelp((event: unknown) => ui.testHelp.push(event));
  });
  const tab = await call('tabs', { action: 'new', url: site });
  const snapshot = await call('snapshot', { page: tab.id });
  const refs = Object.values(snapshot.refs) as Array<{ ref: string; name: string }>;
  await call('act', { page: tab.id, kind: 'fill', fields: [{ ref: refs.find(r => r.name === 'Search value')!.ref, value: 'in process' }] });
  await call('act', { page: tab.id, kind: 'click', ref: refs.find(r => r.name === 'Run search')!.ref });
  assert.match((await call('read', { page: tab.id })).text, /hello in process/);
  const work = await shell.evaluate(() => (window as any).testWork);
  assert.ok(work.some((list: any[]) => list.some(event => event.acting && event.taskId === tab.taskId)));
  assert.deepEqual(work.at(-1), [], 'the end of the last operation clears the full list');
  const help = await call('request_human_help', { page: tab.id, kind: 'approval', reason: 'Review the local Electron fixture' });
  await shell.waitForFunction(() => (window as any).testHelp.some((list: any[]) => list.some(event => event.status === 'pending' && Number.isInteger(event.tabId))));
  const pending = call('await_human_help', { id: help.id, timeoutMs: 5000 });
  await shell.evaluate((id: string) => (window as any).agentShell.apiPost(`/api/human-help/${id}/resolve`, { note: 'Checked' }), help.id);
  assert.equal((await pending).note, 'Checked');
  await shell.waitForFunction(() => (window as any).testHelp.at(-1)?.length === 0);
  const shot = await call('screenshot', { page: tab.id });
  assert.ok(shot.bytes > 1000);
  const tabs = await call('tabs', { action: 'list' });
  assert.equal(tabs.mine.find((t: any) => t.id === tab.id).openedBy.agent, 'waymark-cli');
  await call('navigate', { page: tab.id, action: 'url', url: site + 'webdriver' });
  assert.match((await call('read', { page: tab.id })).text, /webdriver=false/, 'pages driven over DevTools must not report navigator.webdriver');
  // An agent opens web pages and nothing else: an address that would start another program is refused, and changes nothing.
  // What a person may start from the window is in external_protocol_e2e.ts.
  const open = (await call('tabs')).mine.length;
  await assert.rejects(call('tabs', { action: 'new', url: 'waymark-no-handler://cli-open' }), { code: 'ACTION_DENIED', message: /restricted or executable URL scheme/ });
  await assert.rejects(call('navigate', { page: tab.id, action: 'url', url: 'waymark-no-handler://cli-navigate' }), { code: 'ACTION_DENIED' });
  const listed = (await call('tabs')).mine;
  assert.deepEqual([listed.length, listed.find((t: any) => t.id === tab.id).url], [open, site + 'webdriver']);
  const spare = await call('tabs', { action: 'new', url: site });
  const memory = await (await fetch(base + '/api/memory')).json();
  assert.equal(memory.pid, child.pid, 'the runtime runs inside the Electron main process');
  const shellTabId = await shell.evaluate(async (pageId: number) => {
    const ui = (window as any).agentShell;
    return (await ui.list()).find((item: any) => item.pageId === pageId).id;
  }, tab.id);
  await shell.locator(`#tabs .tab[data-id="${shellTabId}"]`).click();
  const tree = await (await fetch(base + '/api/agents?days=1')).json();
  assert.deepEqual(tree.agents.map((a: any) => a.agent).sort(), ['human', 'waymark-cli']);
  const detached = await call('tabs', { action: 'new', url: site });
  await shell.evaluate(async (pageId: number) => {
    const ui = (window as any).agentShell;
    const tab = (await ui.list()).find((item: any) => item.pageId === pageId);
    const btn = Object.assign(document.createElement('button'), { id: 'test-detach-btn', textContent: 'd' });
    btn.style.cssText = 'position:fixed;top:0;left:0;z-index:99999';
    btn.addEventListener('click', () => { (window as any).__detachedDone = ui.detachTabGroup(tab.id); });
    document.body.appendChild(btn);
  }, detached.id);
  await shell.locator('#test-detach-btn').click();
  await shell.evaluate(async () => { await (window as any).__detachedDone; document.getElementById('test-detach-btn')?.remove(); });
  const cleaned = await shell.evaluate(async (taskId: string) => await (window as any).agentShell.apiPost(`/api/tasks/${taskId}/stop`, { closeTabs: true }), tab.taskId);
  assert.ok(cleaned.closed.includes(spare.id));
  assert.ok(!cleaned.closed.includes(tab.id) && !cleaned.closed.includes(detached.id));
  const retained = (await call('tabs')).mine;
  assert.ok(retained.some((item: any) => item.id === tab.id) && retained.some((item: any) => item.id === detached.id && item.groupId === null));
  const taskDetail = await fetch(`${base}/api/tasks/${tab.taskId}`).then(r => r.json());
  assert.ok(taskDetail.tabs.some((item: any) => item.id === spare.id && item.closed === true));
  console.log(`IN-PROCESS E2E PASS (engine ${engine ?? 'as installed'}): runtime in Electron main (pid ${memory.pid}, heap ${memory.heapUsedMB} MB), whole flow ${Date.now() - started} ms`);
} finally {
  await cdp?.close().catch(() => undefined);
  child.kill();
  await new Promise(r => setTimeout(r, 1500));
  fixture.close();
}
