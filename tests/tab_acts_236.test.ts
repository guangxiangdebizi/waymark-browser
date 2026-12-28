import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { LOCAL_UI_ACTOR, runAs } from '../src/audit/Actor.js';
import { takeClosed, type TabActResult } from '../src/browser/hygiene/tabActs.js';
import type { TabOverview } from '../src/browser/hygiene/tabOverview.js';
import { runtimeStateOf } from '../src/browser/session/profileCookieJar.js';
import type { RuntimeState } from '../src/browser/session/RuntimeState.js';
import { chromeServer } from './fixtures/chromeServer.js';

/** #236: a person goes to a tab, closes some, and takes that back. What would be lost, or is needed now, is named first. */
let waymark: Awaited<ReturnType<typeof chromeServer>>, s: RuntimeState;
before(async () => {
  waymark = await chromeServer(Object.fromEntries(['/', '/a', '/b', '/c', '/d', '/form'].map(path => [path, path === '/form' ? '<title>Form</title><textarea id=text></textarea>' : `<title>${path}</title>page ${path}`])));
  s = runtimeStateOf<RuntimeState>(waymark.runtime)!;
  await api('settings', { tidyOnFinish: false });
});
after(() => waymark?.close());

const post = (path: string, body?: unknown) => fetch(`${waymark.base}/api/${path}`, { headers: { 'content-type': 'application/json', 'x-waymark-local-settings': 'cli' }, ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }) });
const api = async (path: string, body?: unknown): Promise<any> => { const res = await post(path, body), answer = await res.json(); assert.ok(res.ok, JSON.stringify(answer)); return answer; };
const mine = async (path: string) => (await runAs(LOCAL_UI_ACTOR, () => waymark.runtime.tabs('new', undefined, waymark.site + path)) as { id: number }).id;
async function agent(path: string) {
  const client = new Client({ name: 'codex', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${waymark.base}/mcp`)));
  const { content } = await client.callTool({ name: 'tabs', arguments: { action: 'new', url: waymark.site + path } }) as { content: Array<{ text?: string }> }, text = content.map(({ text = '' }) => text).join('\n');
  const { id } = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as { id: number };
  return { id, finish: () => api(`tasks/${s.tabOwnership.get(id)!.taskId}/stop`, { closeTabs: false }), close: () => client.close() };
}

test('#236 of several tabs those that would lose something are kept and named, and closed when the person says so', async () => {
  const ids = [await mine('/a'), await mine('/b'), await mine('/form'), await mine('/c')], work = await agent('/d');
  await waymark.runtime.livePage(ids[2]).evaluate('document.querySelector("#text").value = "not sent"');
  const first = await api('tabs/close', { ids: [...ids, work.id, 99_999] }) as TabActResult;
  assert.deepEqual(first.done.map(({ id }) => id), [ids[0], ids[1], ids[3]]);
  assert.deepEqual(first.kept, [{ id: ids[2], reason: 'unsaved_input' }, { id: work.id, reason: 'active_task' }, { id: 99_999, reason: 'gone' }]);
  assert.equal(await waymark.runtime.livePage(ids[2]).evaluate('document.querySelector("#text").value'), 'not sent');
  const anyway = await api('tabs/close', { ids: [ids[2]], anyway: true }) as TabActResult;
  assert.deepEqual([anyway.done.map(({ id }) => id), anyway.kept], [[ids[2]], []]);
  assert.ok(!(await api('tabs') as TabOverview).tabs.some(({ id }) => ids.includes(id)));
  const events = await waymark.runtime.audit.read(undefined, event => event.action === 'tabs.close');
  assert.ok(events.length >= 4 && events.every(({ actor }) => actor?.source === 'local-ui'), 'in the ledger as the act of the person');
  await work.finish(); await work.close();
});

test('#236 a closed tab opens again at its address, once', async () => {
  const id = await mine('/b?token=abcdef0123456789');
  await api('tabs/close', { ids: [id] });
  const { opened, failed } = await api('tabs/reopen', { ids: [id] }) as { opened: number[]; failed: string[] };
  assert.deepEqual([opened.length, failed], [1, []]);
  assert.equal(waymark.runtime.livePage(opened[0]).url(), `${waymark.site}/b?token=abcdef0123456789`, 'the whole address, which the list does not show');
  assert.deepEqual((await api('tabs/reopen', { ids: [id] })).opened, []);
  await api('tabs/close', { ids: opened });
  // As many as were closed at once, none forgotten for their number.
  const many = Array.from({ length: 140 }, (_, n) => 5000 + n);
  for (const id of many) s.parked.set(id, { id, url: `${waymark.site}/a`, title: String(id), profile: 'default' } as never);
  assert.equal((await api('tabs/close', { ids: many }) as TabActResult).done.length, 140);
  assert.equal(takeClosed(s, many).length, 140);
});

test('#236 suspending keeps what the person has open, and a suspended tab is there again when they go to it', async () => {
  const own = await mine('/a'), left = await agent('/c');
  await left.finish();
  s.tabOwnership.get(left.id)!.touched = false;
  const { done, kept } = await api('tabs/suspend', { ids: [own, left.id] }) as TabActResult;
  assert.deepEqual([done.map(({ id }) => id), kept], [[left.id], [{ id: own, reason: 'human_tab' }]]);
  assert.equal((await api('tabs') as TabOverview).tabs.find(({ id }) => id === left.id)!.state, 'suspended');
  const active = s.activePage;
  assert.deepEqual(await api('tabs/activate', { id: left.id, show: false }), { ok: true, page: left.id, window: false });
  assert.equal(s.activePage, active, 'from a phone nothing moves on this computer');
  assert.equal(waymark.runtime.livePage(left.id).url(), `${waymark.site}/c`);
  assert.equal((await post('tabs/activate', { id: 99_999 })).status, 409);
  for (const path of ['close', 'suspend', 'reopen', 'tidy']) assert.equal((await post(`tabs/${path}`, { ids: ['1'] })).status, 400);
  await left.close();
});
