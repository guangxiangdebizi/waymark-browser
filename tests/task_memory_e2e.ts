import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { chromium } from 'playwright-core';

const base = process.env.WAYMARK_URL;
const profile = process.env.WAYMARK_TEST_PROFILE;
assert(base && profile && new URL(base).port !== '9510');
const silence = Buffer.alloc(8044, 128);
silence.write('RIFF', 0); silence.writeUInt32LE(8036, 4); silence.write('WAVEfmt ', 8);
silence.writeUInt32LE(16, 16); silence.writeUInt16LE(1, 20); silence.writeUInt16LE(1, 22);
silence.writeUInt32LE(8000, 24); silence.writeUInt32LE(8000, 28); silence.writeUInt16LE(1, 32); silence.writeUInt16LE(8, 34);
silence.write('data', 36); silence.writeUInt32LE(8000, 40);
const fixture = createServer((req, res) => {
  if (req.url === '/silent.wav') { res.setHeader('content-type', 'audio/wav'); res.end(silence); return; }
  res.setHeader('content-type', 'text/html');
  res.end('<title>Task lifecycle</title><input aria-label="Draft"><button onclick="this.textContent=\'Clicked\'">Count</button>' +
    (req.url === '/user' ? '<audio muted loop src="/silent.wav"></audio><button onclick="document.querySelector(\'audio\').play()">Play fixture</button>' : ''));
});
await new Promise<void>(done => fixture.listen(0, '127.0.0.1', done));
const url = `http://127.0.0.1:${(fixture.address() as { port: number }).port}/`;
const clients: Client[] = [];
const api = async (path: string, body?: object) => {
  const res = await fetch(base + path, body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert(res.ok, `${path}: ${res.status}`);
  return res.json();
};
async function until(check: () => Promise<boolean>) {
  const end = Date.now() + 18000;
  while (!await check()) {
    assert(Date.now() < end, 'condition did not settle');
    await sleep(200);
  }
}
async function connect(name = 'codex') {
  const client = new Client({ name, version: '1.0' });
  clients.push(client);
  const transport = new StreamableHTTPClientTransport(new URL(base + '/mcp'));
  await client.connect(transport);
  const call = async (name: string, args: object = {}, error?: string) => {
    const result = await client.callTool({ name, arguments: args as Record<string, unknown> });
    const text = (result.content as { text: string }[])[0].text;
    const data = JSON.parse(text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n[END_UNTRUSTED')));
    if (error) { assert(result.isError); assert.equal(data.code, error); }
    else assert(!result.isError, JSON.stringify(data));
    return data;
  };
  return { call, transport, close: () => client.close() };
}
const stats = () => api('/api/memory/benchmark');
const [port] = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split(/\r?\n/);
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
try {
  const context = browser.contexts()[0];
  const shell = context.pages().find(page => page.url().includes('agent-shell=1'));
  assert(shell);
  await until(async () => (await stats()).tables.pages === 1);
  const baseline = await stats();
  const first = await connect();
  const who = await first.call('whoami');
  const made = await first.call('tabs', { action: 'new', url });
  const snap = await first.call('snapshot', { page: made.id });
  const button = Object.values(snap.refs as Record<string, { name: string; ref: string }>).find(r => r.name === 'Count');
  assert(button);
  await first.transport.terminateSession();
  assert.equal((await api(`/api/tasks/${who.taskId}`)).task.status, 'working');
  const stranger = await connect('claude-code');
  await stranger.call('tabs', { action: 'list', groupId: who.groupId }, 'TAB_OWNED_BY_OTHER_TASK');
  await stranger.transport.terminateSession();
  const reconnected = await connect();
  assert.deepEqual((await reconnected.call('tabs', { action: 'list', groupId: who.groupId })).mine.map((tab: { id: number }) => tab.id), [made.id]);
  assert.equal((await reconnected.call('whoami')).taskId, who.taskId);
  const act = await reconnected.call('act', { page: made.id, kind: 'click', ref: button.ref });
  assert.equal(act.ok, true);
  assert.match((await reconnected.call('read', { page: made.id })).text, /Clicked/);
  const trace = (await api(`/api/audit/events/${act.traceId}`)).event;
  assert.equal(trace.basisSnapshotId, snap.id);
  const screenshot = await reconnected.call('screenshot', { page: made.id, format: 'png' });
  assert(screenshot.file && screenshot.bytes > 100);
  // A quiet task keeps its tabs unless the owner wants them closed (tidyOnIdle, off by default).
  await api('/api/settings', { idleEndMinutes: 0.025, tidyOnIdle: true });
  await until(async () => (await api(`/api/tasks/${who.taskId}`)).task.status === 'idle' && (await stats()).webContents === baseline.webContents);
  const after = await stats();
  for (const key of ['pages', 'ownership', 'refs', 'refPages', 'hashes', 'notices', 'recentPages', 'work', 'cdp']) assert.equal(after.tables[key], baseline.tables[key], key);
  const history = await api(`/api/tasks/${who.taskId}`);
  assert.equal(history.tabs[0].open, false);
  assert.equal((await api(`/api/audit/events/${act.traceId}`)).snapshot.id, snap.id);
  assert(history.steps.some((step: { screenshot?: string }) => step.screenshot === screenshot.file));
  const image = await fetch(`${base}/api/audit/screens/${screenshot.file}`);
  assert(image.ok);
  assert.equal(Buffer.from(await image.arrayBuffer()).subarray(1, 4).toString(), 'PNG');
  assert.notEqual((await reconnected.call('whoami')).taskId, who.taskId, 'the connected client can start work again');
  await api('/api/settings', { idleEndMinutes: 0, tidyOnIdle: false });

  const stream = await connect();
  const streamedTask = await stream.call('whoami');
  const openSessions = (await stats()).tables.sessions;
  await stream.close();
  await until(async () => (await stats()).tables.sessions === openSessions - 1);
  assert.equal((await api(`/api/tasks/${streamedTask.taskId}`)).task.status, 'working');
  const resumedStream = await connect();
  await resumedStream.call('tabs', { action: 'list', groupId: streamedTask.groupId });
  assert.equal((await resumedStream.call('whoami')).taskId, streamedTask.taskId);
  await api(`/api/tasks/${streamedTask.taskId}/stop`, {});

  await shell.evaluate(target => (window as any).agentShell.newTab(target), url + 'user');
  await until(async () => context.pages().some(page => page.url() === url + 'user'));
  const userTab = context.pages().find(page => page.url() === url + 'user')!;
  await userTab.getByRole('textbox', { name: 'Draft' }).fill('Unsaved draft');
  await userTab.getByRole('button', { name: 'Play fixture' }).click();
  await until(async () => userTab.locator('audio').evaluate(node => !(node as HTMLAudioElement).paused));
  const owner = await connect();
  const t = await owner.call('whoami');
  const tabs = [];
  for (const suffix of ['activated', 'dragged', 'help', 'takeover', 'unprotected']) tabs.push(await owner.call('tabs', { action: 'open', url: url + suffix }));
  const native = await shell.evaluate(() => (window as any).agentShell.list()) as Array<{ id: number; pageId?: number }>;
  const nativeId = (pageId: number) => native.find(tab => tab.pageId === pageId)!.id;
  await shell.evaluate(id => (window as any).agentShell.activate(id), nativeId(tabs[0].id));
  // The window tells what a person does from what a program does: only a real click counts as dragging the tab out of its group.
  await shell.evaluate(`(() => {
    const button = document.createElement('button');
    button.id = 'by-hand'; button.style.cssText = 'position:fixed;top:0;left:0;width:40px;height:40px;z-index:99999';
    button.onclick = () => { agentShell.move(${nativeId(tabs[1].id)}, null); button.remove(); };
    document.body.append(button);
  })()`);
  await shell.locator('#by-hand').click();
  await shell.locator('#by-hand').waitFor({ state: 'detached' });
  await owner.call('request_human_help', { kind: 'other', reason: 'Inspect the local draft', page: tabs[2].id });
  assert(await shell.evaluate(id => (window as any).agentShell.takeover(id, true), nativeId(tabs[3].id)));
  const stop = await api(`/api/tasks/${t.taskId}/stop`, {});
  assert.deepEqual(stop.closed, [tabs[4].id]);
  const remain = await shell.evaluate(() => (window as any).agentShell.list()) as Array<{ pageId?: number; groupId?: string }>;
  for (const tab of tabs.slice(0, 4)) {
    const present = remain.find(entry => entry.pageId === tab.id);
    assert(present, `protected page ${tab.id} closed`);
    assert(!present.groupId, `protected page ${tab.id} stayed grouped`);
  }
  assert(!remain.some(tab => tab.pageId === tabs[4].id));
  assert.equal(await userTab.getByRole('textbox', { name: 'Draft' }).inputValue(), 'Unsaved draft');
  assert.equal(await userTab.locator('audio').evaluate(node => (node as HTMLAudioElement).paused), false);
  console.log('TASK MEMORY E2E PASS: MCP grace, original tab and ref, idle release, history, four native tab protections, user draft and playing media');
} finally {
  await Promise.allSettled(clients.map(client => client.close()));
  await browser.close().catch(() => undefined);
  fixture.closeAllConnections();
  await new Promise<void>(done => fixture.close(() => done()));
}
