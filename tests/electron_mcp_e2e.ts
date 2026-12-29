import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const BASE = process.env.WAYMARK_URL ?? 'http://127.0.0.1:9510';
const fixture = createServer((req, res) => { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(readFileSync(resolve('tests/fixtures', req.url?.startsWith('/tabs') ? 'feedback-tabs.html' : 'basic.html'))); });
await new Promise<void>(r => fixture.listen(0, '127.0.0.1', r));
const address = fixture.address();
if (!address || typeof address === 'string') throw new Error('fixture port unavailable');
const client = new Client({ name: 'electron-acceptance', version: '1.0.0' });
await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`)));
const unwrap = (result: any) => {
  const text = result.content[0].text as string;
  return JSON.parse(text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n[END_UNTRUSTED_PAGE_CONTENT')));
};
const rows = (tabs: any): any[] => [...tabs.mine, ...tabs.otherAgents, ...tabs.user];
try {
  const initial = rows(unwrap(await client.callTool({ name: 'tabs', arguments: { action: 'list' } })));
  assert.equal(JSON.stringify(initial).includes('agent-shell=1'), false, 'Electron shell leaked into agent tabs');
  const homeTab = initial.find(tab => tab.url.includes('/home'));
  assert.ok(homeTab, 'Startup home tab missing');
  // Until something runs, Home has the card of the first start with the address for agents. This read is a task itself, so
  // the page may have drawn the agent at work already; that it does so at all is asked below (#380).
  const readHome = async () => unwrap(await client.callTool({ name: 'read', arguments: { page: homeTab.id } }));
  // Its parts arrive one after the other, slower at the first start of a build, when every file of it is new to the computer.
  let home = await readHome();
  // On a compact sidebar only the logo remains. The page title and address identify Home at every width.
  assert.equal(new URL(home.url).origin, new URL(BASE).origin);
  assert.equal(new URL(home.url).pathname, '/home');
  assert.match(home.title, /\bWaymark\b/);
  for (const end = Date.now() + 15_000; !home.text.includes('electron-acceptance') && Date.now() < end; home = await readHome()) await new Promise(r => setTimeout(r, 1000));
  assert.ok(home.text.includes('electron-acceptance'), `Home does not show the agent at work: ${home.text.slice(0, 1200)}`);
  assert.equal(home.text.includes('???'), false);
  assert.equal(home.challenge ?? null, null, 'local cockpit pages must not be detected as CAPTCHA challenges');
  // The cockpit belongs to the person: an agent may read it but never navigate there, so this call answers with a
  // refusal and not with a navigation result (whose `challenge` would be null).
  const denied = await client.callTool({ name: 'navigate', arguments: { action: 'url', page: homeTab.id, url: `${BASE}/audit` } }) as any;
  assert.equal(denied.isError, true, 'an agent must not open the cockpit');
  assert.equal(unwrap(denied).code, 'ACTION_DENIED');
  assert.ok(rows(unwrap(await client.callTool({ name: 'tabs', arguments: { action: 'list' } }))).find(tab => tab.id === homeTab.id)?.url.includes('/home'), 'the refused navigation leaves the tab where it was');
  const redirect = await fetch(`${BASE}/audit`, { redirect: 'manual' });
  assert.equal(redirect.headers.get('location'), '/home#/history');
  const refused = await fetch(`${BASE}/api/control`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://evil.test' }, body: JSON.stringify({ paused: true }) });
  assert.equal(refused.status, 403, 'cross-origin cockpit write must be refused');
  const plain = await fetch(`${BASE}/api/control`, { method: 'POST', body: 'paused=true' });
  assert.equal(plain.status, 415, 'non-JSON cockpit write must be refused');
  const settingsResponse = await fetch(`${BASE}/api/settings`).then(r => r.json());
  await fetch(`${BASE}/api/settings`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ambientMouseEnabled: true }) });
  assert.equal(settingsResponse.slots.pacing.active, 'action.pacing.human');
  assert.equal(settingsResponse.slots.idle.active, 'idle.adaptive');
  const created = unwrap(await client.callTool({ name: 'tabs', arguments: { action: 'new', url: `http://127.0.0.1:${address.port}` } }));
  const control = (paused: boolean) => fetch(`${BASE}/api/control`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ paused }) }).then(r => r.json());
  assert.equal((await control(true)).paused, true);
  try {
    const blocked = await client.callTool({ name: 'snapshot', arguments: { page: created.id } }) as any;
    assert.equal(blocked.isError, true, 'automation must be refused while the user holds control');
    assert.match(blocked.content[0].text, /paused/);
    const status = await fetch(`${BASE}/api/status`).then(r => r.json());
    assert.equal(status.paused, true);
  } finally { await control(false); }
  const snapshot = unwrap(await client.callTool({ name: 'snapshot', arguments: { page: created.id } }));
  const refs = Object.values(snapshot.refs) as any[];
  const input = refs.find(ref => ref.name.includes('Search'));
  const button = refs.find(ref => ref.role === 'button');
  assert.ok(input && button);
  // Regression: the page script once stripped every letter "s" from element names (an unescaped \s in a template literal).
  assert.equal(button.name, 'Run search');
  assert.equal(input.name, 'Search value');
  const pasted = unwrap(await client.callTool({ name: 'act', arguments: { page: created.id, kind: 'paste', ref: input.ref, value: 'electron' } }));
  assert.equal(pasted.ok, true, JSON.stringify(pasted));
  const clicked = unwrap(await client.callTool({ name: 'act', arguments: { page: created.id, kind: 'click', ref: button.ref } }));
  const settled = unwrap(await client.callTool({ name: 'wait', arguments: { page: created.id, for: 'text', value: 'hello electron', timeout: 3000 } }));
  assert.equal(settled.matched, true);
  const read = unwrap(await client.callTool({ name: 'read', arguments: { page: created.id } }));
  assert.match(read.text, /hello electron/);
  assert.equal(read.truncated, false);
  const html = unwrap(await client.callTool({ name: 'read', arguments: { page: created.id, format: 'html', limit: 1000000 } }));
  assert.match(html.text, /<html[\s>]/i);
  assert.match(html.text, /hello electron/);
  assert.equal(html.truncated, false);
  const trace = unwrap(await client.callTool({ name: 'audit', arguments: { action: 'get', id: clicked.traceId } }));
  assert.equal(trace.snapshot.id, snapshot.id);
  assert.equal(trace.event.capabilities[0].id, 'action.pointer.bezier');
  // A target=_blank link opens a native tab through the shell's window-open handler: the act result names it.
  await client.callTool({ name: 'navigate', arguments: { action: 'url', page: created.id, url: `http://127.0.0.1:${address.port}/tabs` } });
  const tabsSnapshot = unwrap(await client.callTool({ name: 'snapshot', arguments: { page: created.id } }));
  const blankLink = (Object.values(tabsSnapshot.refs) as any[]).find(ref => ref.name === 'Open landing in a new tab');
  assert.ok(blankLink, tabsSnapshot.text);
  const popup = unwrap(await client.callTool({ name: 'act', arguments: { page: created.id, kind: 'click', ref: blankLink.ref } }));
  assert.equal(popup.opened?.length, 1, JSON.stringify(popup));
  assert.equal(popup.opened[0].url, `http://127.0.0.1:${address.port}/landing?from=blank`);
  assert.match(popup.note, new RegExp(`opened tab ${popup.opened[0].id}\\b`));
  const withPopup = rows(unwrap(await client.callTool({ name: 'tabs', arguments: { action: 'list' } })));
  assert.ok(withPopup.find((tab: any) => tab.id === popup.opened[0].id)?.openedBy, 'tab opened by an action carries its opener');
  await client.callTool({ name: 'tabs', arguments: { action: 'close', page: popup.opened[0].id } });
  // Idle movement belongs to the tab the agent works in, while it thinks. The start page is Waymark's own: it may move
  // there, where the page has room for it, but never clicks or leaves it.
  const quietSince = Date.now(), isIdle = (event: any) => event.action === 'mouse.ambient' || event.action.startsWith('idle.');
  let ambient: any;
  let events: any[] = [];
  // A tick is written to the ledger when it ends, and a tick may run to its 20 s watchdog plus one step in flight (8 s)
  // and its undo before it ends, after a pause of up to 3.5 s: up to ~40 s for the first entry, so wait up to 45 s.
  // The loop ends as soon as one arrives (normally within a few seconds).
  while (Date.now() - quietSince < 45000) {
    events = unwrap(await client.callTool({ name: 'audit', arguments: { action: 'list', limit: 200 } }));
    ambient = events.find(event => isIdle(event) && event.pageId === created.id && Date.parse(event.timestamp) >= quietSince);
    if (ambient) break;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  const idleSeen = events.filter(isIdle).slice(0, 5).map(event => ({ action: event.action, pageId: event.pageId, status: event.status, timestamp: event.timestamp, detail: event.detail }));
  assert.ok(ambient, `No autonomous ambient mouse event was generated on tab ${created.id} within 45 s. Ambient state: ${JSON.stringify(await (await fetch(`${BASE}/api/status`)).json().then((status: any) => status.ambientMouse))}; latest idle entries: ${JSON.stringify(idleSeen)}`);
  console.log(`ambient: ${ambient.action} on tab ${created.id} ${Date.parse(ambient.timestamp) - quietSince} ms after the agent's last step (status ${ambient.status}${ambient.detail?.cutOff ? `, ${ambient.detail.cutOff} cut off: ${ambient.detail.error}` : ''})`);
  await client.callTool({ name: 'tabs', arguments: { action: 'close', page: created.id } });
  const remaining = rows(unwrap(await client.callTool({ name: 'tabs', arguments: { action: 'list' } })));
  assert.equal(remaining.find(tab => tab.active)?.id, homeTab.id);
  for (const event of unwrap(await client.callTool({ name: 'audit', arguments: { action: 'list', limit: 200 } })) as any[]) {
    if (isIdle(event) && event.pageId === homeTab.id) assert.deepEqual([event.detail.clicked ?? false, event.detail.navigated ?? false], [false, false], JSON.stringify(event));
  }
  console.log('ELECTRON E2E PASS: home tab + cockpit guards + pause lease + native app tab + MCP + virtual clipboard + click + snapshot trace + tab opened by an action + autonomous ambient mouse');
} finally {
  await client.close();
  await new Promise<void>(r => fixture.close(() => r()));
}
