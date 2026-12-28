import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { chromium } from 'playwright-core';

const base = process.env.WAYMARK_URL;
const profileDir = process.env.WAYMARK_TEST_PROFILE;
assert(base && profileDir && new URL(base).port !== '9510');
const fixture = createServer((req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  const plain = req.url === '/plain';
  res.end(plain ? '<title>Foreground</title><h1>Foreground</h1>' : '<title>Security check</title><p>Please complete the verification to continue.</p><button>Verify</button>');
});
await new Promise<void>(done => fixture.listen(0, '127.0.0.1', done));
const site = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`;
const [port] = readFileSync(join(profileDir, 'DevToolsActivePort'), 'utf8').split(/\r?\n/);
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
const sessions: Client[] = [];
async function connect() {
  const client = new Client({ name: 'focus-regression', version: '1.0' });
  sessions.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  return async (name: string, args: Record<string, unknown>, error?: string) => {
    const response = await client.callTool({ name, arguments: args });
    const [{ text }] = response.content as Array<{ text: string }>;
    const data = JSON.parse(text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n[END_UNTRUSTED')));
    if (error) { assert(response.isError, text); assert.equal(data.code, error); }
    else assert(!response.isError, text);
    return data;
  };
}
async function api(path: string) {
  const response = await fetch(base + path);
  assert(response.ok, `${path}: ${response.status}`);
  return response.json();
}
async function until(check: () => Promise<boolean>, label: string) {
  const deadline = Date.now() + 15000;
  while (!await check()) {
    assert(Date.now() < deadline, label);
    await sleep(100);
  }
}
type Tab = { id: number; active: boolean; profile?: string; taskId?: string };
try {
  const shell = browser.contexts().flatMap(context => context.pages()).find(page => page.url().includes('agent-shell=1'));
  assert(shell);
  const list = () => shell.evaluate(() => (window as any).agentShell.list()) as Promise<Tab[]>;
  const active = async () => (await list()).find(tab => tab.active)?.id;
  const ledger = async () => await api('/api/audit/events?limit=500') as Array<{ action: string; actor?: { agent: string }; pageId?: number }>;
  const caller = await connect();
  const stranger = await connect();
  const testTab = await shell.evaluate(url => (window as any).agentShell.newTab(url), `${site}/plain`) as number;
  const targets = await Promise.all(['a', 'b', 'c'].map(async profile => {
    const tab = await caller('tabs', { action: 'new', url: `${site}/${profile}`, profile });
    assert(tab.challenge, `fixture must produce a real challenge on ${profile}`);
    return { id: tab.id as number, profile, job: tab.challenge.id as string };
  }));
  await shell.evaluate(id => (window as any).agentShell.activate(id), testTab);
  assert.equal(await active(), testTab);
  const shellTargets = (await list()).filter(tab => targets.some(target => target.profile === tab.profile));
  assert.equal(shellTargets.length, 3);
  await Promise.all(targets.map(async ({ job }) => {
    for (let attempt = 0; attempt < 2; ++attempt) await caller('challenge', { action: 'ai_failed', id: job });
    assert.equal((await caller('challenge', { action: 'status', id: job })).status, 'human_required');
  }));
  await until(async () => (await api('/api/human-help')).length === 3, 'three pending handoffs');
  await until(async () => await shell.locator('#tabs .tab.needs').count() === 3, 'three marked tabs');
  assert.equal(await active(), testTab, 'simultaneous handoffs must not select a background tab');
  assert(!(await ledger()).some(e => e.action === 'tabs.active' && e.actor?.agent === 'human'));

  // A programmatic shell activation is distinct from selecting a tab via a trusted mouse event.
  await shell.evaluate(id => (window as any).agentShell.activate(id), shellTargets[0].id);
  assert.equal(await active(), shellTargets[0].id);
  assert(!(await ledger()).some(e => e.action === 'tabs.active' && e.actor?.agent === 'human'));
  const realClick = shell.locator(`#tabs .tab[data-id="${shellTargets[1].id}"]`);
  await realClick.click();
  await until(async () => (await ledger()).some(e => e.action === 'tabs.active' && e.actor?.agent === 'human'), 'trusted click is attributed to human');
  assert.equal(await active(), shellTargets[1].id);

  await stranger('tabs', { action: 'close', page: targets[0].id }, 'HUMAN_TAKEOVER');
  await caller('act', { page: targets[0].id, kind: 'press', key: 'Enter' }, 'HUMAN_TAKEOVER');
  const takeover = await fetch(`${base}/api/challenges/${targets[2].job}/human_start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert(takeover.ok, `takeover: ${takeover.status} ${await takeover.text()}`);
  assert.equal((await caller('challenge', { action: 'status', id: targets[2].job })).status, 'human_takeover');
  for (const { id, job } of targets) {
    assert.deepEqual(await caller('tabs', { action: 'close', page: id }), { closed: id });
    assert.equal((await caller('challenge', { action: 'status', id: job })).status, 'cancelled');
  }
  assert(!(await list()).some(tab => targets.some(target => target.profile === tab.profile)));
  assert.deepEqual(await api('/api/human-help'), []);
  console.log('CHALLENGE FOCUS E2E PASS: multi-profile handoff, native selection provenance, owner-only close and job cancellation');
} finally {
  await Promise.allSettled(sessions.map(client => client.close()));
  await browser.close();
  // Chrome keeps its connections after a tab has gone, and would hold this process.
  fixture.closeAllConnections();
  await new Promise<void>(done => fixture.close(() => done()));
}
