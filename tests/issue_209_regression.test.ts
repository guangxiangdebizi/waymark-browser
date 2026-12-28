import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { after, before } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { RuntimeState } from '../src/browser/session/RuntimeState.js';
import { runtimeStateOf } from '../src/browser/session/profileCookieJar.js';
import { sweepIdleAndExcessAgentTabs } from '../src/browser/hygiene/TabEvictor.js';
import { tabLease } from '../src/browser/hygiene/leases.js';
import type { TabOverview, TidyResult } from '../src/browser/hygiene/tabOverview.js';
import { hygieneSettings } from '../src/core/options.js';
import { WorkspaceStore } from '../src/browser/WorkspaceStore.js';
import { chromeServer } from './fixtures/chromeServer.js';

/** #209: many short tasks each leave their page behind. What is left can be seen, told apart and tidied up, and what a person has a hand in stays. */
const FORM = '<title>Form</title><form><input id=name><textarea id=text></textarea></form>';
let waymark: Awaited<ReturnType<typeof chromeServer>>, s: RuntimeState;
before(async () => {
  waymark = await chromeServer(Object.fromEntries(['/', '/a', '/b', '/c', '/form'].map(path => [path, path === '/form' ? FORM : `<title>${path}</title>page ${path}`])));
  s = runtimeStateOf<RuntimeState>(waymark.runtime)!;
  await api('settings', { tidyOnFinish: false });
});
after(() => waymark?.close());

const api = async (path: string, body?: unknown): Promise<any> => {
  const res = await fetch(`${waymark.base}/api/${path}`, { headers: { 'content-type': 'application/json', 'x-waymark-local-settings': 'cli' }, ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }) });
  const answer = await res.json();
  assert.ok(res.ok, JSON.stringify(answer));
  return answer;
};
const tabs = () => api('tabs') as Promise<TabOverview & { tasks: Array<{ id: string; status: string }> }>;
/** A client of its own: a task of its own. */
async function task() {
  const client = new Client({ name: 'codex', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${waymark.base}/mcp`)));
  const call = async (name: string, args: Record<string, unknown>) => {
    const { content } = await client.callTool({ name, arguments: args }) as { content: Array<{ text?: string }> }, text = content.map(({ text = '' }) => text).join('\n');
    return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
  };
  return { call, close: () => client.close() };
}
const taskOf = (page: number) => s.tabOwnership.get(page)!.taskId!;
const value = (page: number) => waymark.runtime.livePage(page).evaluate('document.querySelector("#text").value');

test('#209 twenty short tasks: what they left is tidied up; an unsent form and a page a person took over stay as they are', { timeout: 180_000 }, async () => {
  const pages: number[] = [], paths = ['/a', '/b', '/c', '/'];
  for (let n = 0; n < 20; n++) {
    const agent = await task(), { id } = await agent.call('tabs', { action: 'new', url: waymark.site + (n === 5 ? '/form' : paths[n % 4]) });
    if (n === 5) await waymark.runtime.livePage(id).evaluate('document.querySelector("#text").value = "half a letter"');
    if (n === 9) assert.equal(waymark.runtime.setTabTakeover(id, true), true);
    pages.push(id);
    // The last two go on working.
    if (n < 18) await api(`tasks/${taskOf(id)}/stop`, { closeTabs: false });
    await agent.close();
  }
  const form = pages[5], held = pages[9], owners = [form, held].map(taskOf), before = await tabs(), row = (id: number) => before.tabs.find(tab => tab.id === id)!;
  assert.deepEqual(before.counts, { loaded: 20, suspended: 0, waiting: 0 });
  assert.equal(row(form).keep, 'unsaved_input');
  assert.equal(row(held).keep, 'human_tab', 'the takeover ends with the task; that a person used the page does not');
  assert.deepEqual(pages.slice(18).map(id => row(id).keep), ['active_task', 'active_task']);
  const offered = before.tabs.filter(({ tidy }) => tidy);
  assert.deepEqual([offered.length, new Set(offered.map(({ tidy }) => tidy))], [16, new Set(['close'])]);
  assert.equal(before.tasks.filter(({ status }) => status === 'stopped').length, 18);

  // Even when all are named, only what may go goes.
  const done = await api('tabs/tidy', { ids: pages }) as TidyResult;
  assert.deepEqual([done.closed.length, done.suspended, done.kept.length], [16, [], 4]);
  const now = await tabs();
  assert.deepEqual(now.counts, { loaded: 4, suspended: 0, waiting: 0 });
  assert.equal(await value(form), 'half a letter');
  assert.deepEqual([form, held].map(taskOf), owners, 'and still belongs to its task');
  assert.equal(waymark.runtime.livePage(held).url(), `${waymark.site}/b`);
  assert.deepEqual((await api('tabs/tidy', { ids: [pages[0]] })).kept, [{ id: pages[0], reason: 'gone' }]);
});

test('#209 a task that only went quiet: its page is suspended, keeps its id, and loads again when the task goes on', { timeout: 120_000 }, async () => {
  const agent = await task(), { id } = await agent.call('tabs', { action: 'new', url: `${waymark.site}/a` });
  (s.tasks as any).finish(taskOf(id), 'idle');
  assert.equal((await tabs()).tabs.find(tab => tab.id === id)!.tidy, 'suspend');
  assert.deepEqual((await api('tabs/tidy', { ids: [id] })).suspended, [id]);
  const row = (await tabs()).tabs.find(tab => tab.id === id)!;
  assert.deepEqual([row.state, row.keep], ['suspended', 'may_resume']);
  assert.match(JSON.stringify(await agent.call('read', { page: id })), /page \/a/);
  assert.equal((await tabs()).tabs.find(tab => tab.id === id)!.state, 'loaded');
  await agent.close();
});

test('#209 a task with many pages is told once how to go on in one it has; tabs new still opens a new one', { timeout: 120_000 }, async () => {
  const agent = await task(), opened: any[] = [];
  for (const path of ['/a', '/b', '/c', '/']) opened.push(await agent.call('tabs', { action: 'new', url: waymark.site + path }));
  assert.equal(new Set(opened.map(({ id }) => id)).size, 4);
  assert.deepEqual(opened.map(({ note }) => Boolean(note)), [false, false, true, false]);
  assert.ok(opened[2].note.includes(`{"page": ${opened[0].id}, "url": "..."}`), opened[2].note);
  const went = await agent.call('navigate', { page: opened[0].id, url: `${waymark.site}/c` });
  assert.equal(went.pageId ?? went.page, opened[0].id);
  await agent.close();
});

test('#209 a question to the person and an open file picker hold the page; suspending idle tabs asks about unsaved input', { timeout: 120_000 }, async () => {
  const agent = await task(), { id } = await agent.call('tabs', { action: 'new', url: `${waymark.site}/form` });
  s.tabOwnership.get(id)!.touched = false;
  await api(`tasks/${taskOf(id)}/stop`, { closeTabs: false });
  assert.equal(tabLease(s, id), undefined);
  s.asking.set(id, 1); assert.equal(tabLease(s, id), 'confirmation'); s.asking.delete(id);
  const watch = s.uploads.watchPicker(s.pages.get(id)!, 'x');
  assert.equal(tabLease(s, id), 'upload');
  watch.stop();
  const old = Date.now() - 3_600_000, settings = { ...hygieneSettings(waymark.config), idleAgentTabTtlMs: 60_000 };
  const age = () => { s.observedAt.set(id, old); s.tabOwnership.get(id)!.lastUsed = old; };
  await waymark.runtime.livePage(id).evaluate('document.querySelector("#text").value = "not sent"');
  age();
  assert.ok(!(await sweepIdleAndExcessAgentTabs(s, settings, 'test')).parked.includes(id));
  assert.equal(await value(id), 'not sent');
  await waymark.runtime.livePage(id).evaluate('document.querySelector("#text").value = ""');
  age();
  assert.ok((await sweepIdleAndExcessAgentTabs(s, settings, 'test')).parked.includes(id));
  await agent.close();
});

test('#209 the setting for idle tabs is kept, and a tab says after a restart which task it was', async () => {
  assert.equal((await api('settings')).suspendIdleTabsMinutes, 0);
  assert.equal((await api('settings', { suspendIdleTabsMinutes: 60 })).suspendIdleTabsMinutes, 60);
  assert.equal(hygieneSettings(waymark.config).idleAgentTabTtlMs, 3_600_000);
  assert.equal(JSON.parse(readFileSync(waymark.config.settingsFile, 'utf8')).browser.hygiene.idleAgentTabTtlMs, 3_600_000);
  await api('settings', { historyDays: 30, suspendIdleTabsMinutes: 0 });
  const store = new WorkspaceStore(waymark.config);
  store.save({ nextPageId: 9, activePage: 0, pages: new Map(), lazyTabs: new Map(), titles: new Map(), profiles: new Map(), openers: new Map(), pinnedPages: new Map(),
    parked: new Map([[7, { id: 7, url: 'https://a.example/', title: 'a', openedBy: { agent: 'codex' }, ownership: { taskId: 't1' } }], [8, { id: 8, url: 'https://b.example/', title: 'b', openedBy: { agent: 'codex' }, task: 't0' }]]) });
  assert.deepEqual(store.load()!.tabs.map(({ id, task }) => [id, task]), [[7, 't1'], [8, 't0']]);
});

test('#209 the desktop window can open every page of the console', () => {
  const [, views] = /const VIEWS = \{([\s\S]*?)\n {2}\};/.exec(readFileSync('src/app/shell/console-places.js', 'utf8'))!, pages = [...views.matchAll(/(?:^|[\s,])'?([a-z-]+)'?: \{ label/g)].map(([, name]) => name).filter(name => name !== 'home');
  const allowed = new RegExp(/route && \/(\^\(\?:.*?\)\$)\/\.test\(route\)/.exec(readFileSync('src/app/shellIpc.ts', 'utf8'))![1].replaceAll('\\/', '/'));
  assert.ok(pages.includes('tabs') && pages.length > 10);
  assert.deepEqual(pages.filter(name => !allowed.test(name)), []);
});
