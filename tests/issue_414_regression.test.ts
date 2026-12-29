import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { parkSingleTab } from '../src/browser/hygiene/TabEvictor.js';
import type { RuntimeState } from '../src/browser/session/RuntimeState.js';
import type { TaskStore } from '../src/tasks/TaskStore.js';
import type { AppConfig } from '../src/types.js';
import { eventually, waymarkHarness } from './fixtures/waymarkServer.js';

// #414: a script that opens a connection for every call is another task each time, and each left a page behind without a
// word. Now the reply says so, and a page that was called temporary goes by itself, by the rules that tidying up has.

const MINUTE = 60_000;

async function start(t: TestContext, adjust?: (config: AppConfig) => void) {
  const h = await waymarkHarness({ '/': '<title>Page</title><p>something to read</p>', '/two': '<title>Two</title><p>the second one</p>', '/form': '<title>Form</title><textarea></textarea>' }, adjust);
  t.after(() => h.close());
  const { s } = h.runtime as unknown as { s: RuntimeState }, tasks = h.runtime.tasks as unknown as TaskStore;
  /** One call on a connection of its own, without an MCP session or a name. */
  const once = async (name: string, args: Record<string, unknown>) => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    const text = await new Promise<string>((done, fail) => request(`${h.waymark}/mcp`, { agent: false, method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-waymark-stateless': '1', 'content-length': Buffer.byteLength(body) } }, res => {
      let all = ''; res.setEncoding('utf8').on('data', part => { all += part; }).on('end', () => done(all));
    }).on('error', fail).end(body));
    const { result } = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)), answer: string = result.content[0].text;
    return JSON.parse(answer.slice(answer.indexOf('{'), answer.lastIndexOf('}') + 1));
  };
  /** The two minutes in which a lost connection may come back are over. */
  const graceOver = async () => {
    await eventually(() => tasks.active().every(task => task.mcpSession || !tasks.reach(task.id)), 'the connections closed');
    const clock = tasks as unknown as { now(): number }, { now } = clock;
    clock.now = () => Date.now() + 130_000;
    try { tasks.expire(0); } finally { clock.now = now; }
  };
  /** Nobody has used these for so long. */
  const unused = (minutes: number, ...ids: number[]) => { for (const id of ids) { const at = Date.now() - minutes * MINUTE; s.observedAt.set(id, at); (s.tabOwnership.get(id) ?? s.parked.get(id)!.ownership!).lastUsed = at; } };
  const open = async () => (await h.api('/api/tabs')).body.tabs.map((tab: { id: number }) => tab.id) as number[];
  return { h, s, tasks, once, graceOver, unused, open };
}

test('#414 a caller without a name hears with its first page that it stays, and can go on in it or close it', { timeout: 120_000 }, async t => {
  const { h, s, once, graceOver, unused, open } = await start(t);
  const opened = [await once('tabs', { action: 'new', url: `${h.base}/` }), await once('navigate', { url: `${h.base}/` }), await once('read', { url: `${h.base}/` })];
  const ids = opened.map(reply => (reply.id ?? reply.page) as number);
  assert.equal(new Set(ids).size, 3, 'each connection opened a page of its own');
  opened.forEach(({ note }, n) => { assert.match(note, new RegExp(`Tab ${ids[n]} stays open .*"page": ${ids[n]}.*"temporary": true`)); });
  await graceOver();
  unused(600, ...ids);
  await h.runtime.reconcile('on-demand');
  assert.deepEqual(await open(), ids, 'a page nobody called temporary stays, however long');

  const went = await once('navigate', { page: ids[0], url: `${h.base}/two` });
  assert.deepEqual([went.page, went.title, went.note], [ids[0], 'Two', undefined], 'the way the note names works');
  assert.equal((await once('tabs', { action: 'close', page: ids[1] })).closed, ids[1]);
  assert.ok(!ids.includes((await once('tabs', { action: 'new', url: `${h.base}/` })).id), 'and a new tab is a new tab');
  // One that has a session or a name comes back to its pages, so nothing changes for it.
  assert.equal((await (await h.agent('codex')).call('tabs', { action: 'new', url: `${h.base}/` })).data.note, undefined);
  assert.equal(s.tabOwnership.get(ids[0])!.temporary, undefined);
});

test('#414 a temporary page goes when its task and its time are over; what holds one keeps it', { timeout: 180_000 }, async t => {
  const { h, s, once, graceOver, unused, open } = await start(t);
  const temporary = async (path = '/') => { const reply = await once('tabs', { action: 'new', url: h.base + path, temporary: 5 }); assert.deepEqual([reply.temporary, reply.note], [5, undefined]); return reply.id as number; };
  const plain = await temporary(), asleep = await temporary(), draft = await temporary('/form'), taken = await temporary(), choosing = await temporary(), asked = await temporary(), shared = await temporary(), silent = await temporary();
  const all = [plain, asleep, draft, taken, choosing, asked, shared, silent];
  await s.pages.get(draft)!.fill('textarea', 'not sent');
  assert.equal(h.runtime.setTabTakeover(taken, true), true);
  const picker = s.uploads.watchPicker(s.pages.get(choosing)!, 'x');
  s.asking.set(asked, 1);
  const other = await h.agent('other');
  assert.ok((await other.call('read', { page: shared })).ok);
  (s.pages.get(silent)!.mainFrame() as any).evaluate = () => new Promise(() => undefined);
  assert.ok(await parkSingleTab(s, asleep, undefined, () => true));

  unused(60, ...all);
  await h.runtime.reconcile('on-demand');
  assert.deepEqual(await open(), all, 'a connection that has just gone may come back');
  await graceOver();
  unused(4, ...all);
  await h.runtime.reconcile('on-demand');
  assert.deepEqual(await open(), all, 'and its pages have their time after that');
  unused(6, ...all);
  await h.runtime.reconcile('on-demand');
  assert.deepEqual(await open(), [draft, taken, choosing, asked, shared, silent]);
  assert.equal(await s.pages.get(draft)!.inputValue('textarea'), 'not sent');
  assert.match((await once('read', { page: plain })).error, /opened as temporary/);
  // The person is not asked for an unsent letter at every run.
  assert.ok(s.tabOwnership.get(draft)!.askAgainAt! > Date.now() + 4 * MINUTE);
  picker.stop();
  s.asking.delete(asked);
  await h.runtime.reconcile('on-demand');
  assert.deepEqual(await open(), [draft, taken, shared, silent], 'what held a page is over');
});

test('#414 a session may call its own page temporary, no other, and take it back', { timeout: 120_000 }, async t => {
  const { h, s, tasks, unused, open } = await start(t);
  const agent = await h.agent('codex'), other = await h.agent('claude-code');
  const page = (await agent.call('navigate', { url: `${h.base}/`, temporary: true })).data.page as number, kept = (await agent.call('tabs', { action: 'new', url: `${h.base}/`, temporary: 1 })).data.id as number;
  assert.equal(s.tabOwnership.get(page)!.temporary, 10);
  const refused = await other.call('navigate', { page, url: `${h.base}/two`, temporary: true });
  assert.match(refused.text, /not of your task[^]*USAGE/);
  assert.equal(s.pages.get(page)!.url(), `${h.base}/`, 'and nothing was opened in it');
  assert.equal(s.tabOwnership.get(page)!.temporary, 10, 'nor did the refused call count as a use');
  assert.match((await agent.call('tabs', { action: 'list', temporary: true })).text, /USAGE/);
  assert.ok((await agent.call('navigate', { page: kept, url: `${h.base}/two`, temporary: false })).ok);
  assert.equal(s.tabOwnership.get(kept)!.temporary, undefined);
  unused(60, page, kept);
  await h.runtime.reconcile('on-demand');
  assert.deepEqual(await open(), [page, kept], 'its task is at work');
  tasks.finish(s.tabOwnership.get(page)!.taskId!, 'idle', false);
  await h.runtime.reconcile('on-demand');
  assert.deepEqual(await open(), [kept], 'a task that went quiet may come back to its page, and had said that it would not');
});

test('#414 a restart changes nothing about it', { timeout: 60_000 }, async t => {
  const { h, s } = await start(t, config => {
    config.browser.restoreWorkspace = true;
    mkdirSync(config.browser.userDataDir, { recursive: true });
    writeFileSync(join(config.browser.userDataDir, 'waymark-workspace.json'), JSON.stringify({ savedAt: new Date().toISOString(), nextPageId: 9, activePage: 0, tabs: [{ id: 7, url: 'http://127.0.0.1:9/', title: 'left', openedBy: { agent: 'unknown' }, task: 'aaaaaaaa', temporary: 5 }] }));
  });
  await h.runtime.launch();
  assert.equal(s.parked.get(7)?.ownership?.temporary, 5);
  const saved = (h.runtime as any).s.workspace.payload((h.runtime as any).lifecycle.workspaceState());
  assert.equal(saved.tabs.find((tab: { id: number }) => tab.id === 7).temporary, 5);
});
