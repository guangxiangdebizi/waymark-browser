import { freeLoopbackPort } from './fixtures/freePort.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrowserContext, Page } from 'playwright-core';
import { AuditLog } from '../src/audit/AuditLog.js';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import type { WaymarkError } from '../src/errors.js';
import { startServer } from '../src/server.js';
import { identifyTaskClient, TASK_IDLE_MS, TaskStore } from '../src/tasks/TaskStore.js';
import { removeDir } from './fixtures/removeDir.js';

// A reader that paces itself like a person rests longer than idleEndMinutes. With tidyOnIdle off, going idle must not
// cost it its tabs; by default idle still releases the task (docs/memory.md).

test('a session that rests between two sentences keeps its task, whatever still runs in it', t => {
  let now = Date.parse('2026-12-09T00:00:00Z');
  const directory = mkdtempSync(join(tmpdir(), 'waymark-rest-'));
  t.after(() => removeDir(directory));
  const store = new TaskStore(directory, () => now), client = identifyTaskClient(undefined, 'chat/1.0');
  const finished: string[] = [];
  store.on('finished', task => finished.push(task.status));
  const begin = () => store.connect('chat:1', client, true);
  // Where idle tasks are tidied, the end of a sentence is no reason to close its tabs at once.
  const first = begin();
  store.rest('chat:1');
  assert.deepEqual([first.status, finished], ['working', []]);
  now += TASK_IDLE_MS;
  store.expire();
  assert.equal(first.status, 'idle');

  store.keepIdle = () => true;
  const task = begin();
  store.record(task.id, 'Reading', { page: 7, url: 'https://a.test/', chars: 10 });
  store.rest('chat:1');
  assert.deepEqual([task.status, store.active().length, store.page(task.id)], ['idle', 0, 7]);
  assert.equal(begin().id, task.id);
  const over = store.beginCall(task.id);
  store.rest('chat:1');
  assert.equal(task.status, 'working', 'a call that was stopped may still be ending');
  over();
  assert.equal(task.status, 'idle');
  begin();
  const again = store.beginCall(task.id);
  store.rest('chat:1');
  begin();
  again();
  assert.equal(task.status, 'working', 'the next sentence was there first');
  store.look(task.id, { kind: 'login', reason: 'Sign in', since: 'now' } as never);
  store.rest('chat:1');
  assert.equal(task.status, 'waiting_human');
});

test('with tidyOnIdle off an idle task resumes for the session that ran it, with its group and last tab', t => {
  let now = Date.parse('2026-12-09T00:00:00Z');
  const directory = mkdtempSync(join(tmpdir(), 'waymark-idle-'));
  t.after(() => removeDir(directory));
  const store = new TaskStore(directory, () => now);
  const client = identifyTaskClient(undefined, 'cli/0.9.0');
  // Default: an idle task ends for good and the session's next call starts a new one.
  const released = store.connect('cli:reader-0', client);
  now += TASK_IDLE_MS;
  store.expire();
  assert.equal(released.status, 'idle');
  const fresh = store.connect('cli:reader-0', client);
  assert.notEqual(fresh.id, released.id);
  store.finish(fresh.id, 'done');
  store.keepIdle = () => true;
  const task = store.connect('cli:reader-1', client);
  store.record(task.id, 'Reading', { page: 7, url: 'https://a.test/', chars: 10 });
  store.rename(task.id, 'Night reader');
  const finished: string[] = [];
  store.on('finished', ended => finished.push(ended.status));
  now += TASK_IDLE_MS;
  store.expire();
  assert.equal(task.status, 'idle');
  assert.deepEqual(finished, ['idle']);
  assert.equal(store.active().length, 0);

  now += 60 * 60_000;
  const resumed = store.connect('cli:reader-1', client);
  assert.equal(resumed.id, task.id);
  assert.equal(resumed.groupId, task.groupId);
  assert.equal(resumed.status, 'working');
  assert.equal(resumed.endedAt, undefined);
  assert.equal(resumed.name, 'Night reader');
  assert.equal(store.page(task.id), 7, 'the last tab is kept for the resumed task');
  assert.deepEqual(store.active().map(item => item.id), [task.id]);

  // Ended for real: the session gets the same (ended) task back, and a renewing caller a new one, as before.
  store.finish(task.id, 'done');
  assert.equal(store.page(task.id), undefined);
  assert.equal(store.connect('cli:reader-1', client).status, 'done');
  assert.notEqual(store.connect('cli:reader-1', client, false, true).id, task.id);
});

function fakeRuntime(audit: AuditLog, calls: string[]) {
  let next = 1;
  return {
    audit,
    tabOwnership: new Map(),
    clearTaskTakeovers: () => undefined,
    taskTabs: async () => ({ mine: [], otherAgents: [], user: [], degraded: false }),
    tidyTask: async (id: string) => { calls.push(`tidy ${id}`); return []; },
    releaseTask: (id: string, idle?: boolean) => { calls.push(`${idle ? 'pause' : 'release'} ${id}`); },
    capabilities: { list: () => [] },
    isPaused: () => false, setPaused: () => undefined, busyCount: () => 0, pageCount: () => 0,
    getClipboardProviderId: () => 'action.clipboard.virtual', getAmbientMouseState: () => ({ enabled: false, moving: false }), slots: () => ({}),
    tabs: async (action: string, _page?: number, url?: string) => {
      if (action === 'new') { const id = next++; audit.record({ pageId: id, action: 'tabs.new', target: { url }, after: { url: url ?? 'about:blank', title: 't' }, status: 'success' }); return { id, url }; }
      return [];
    }
  };
}

test('with tidyOnIdle off going idle keeps the tabs; stopping the task still tidies them', async () => {
  mkdirSync(join(process.cwd(), 'data'), { recursive: true });
  const root = mkdtempSync(join(process.cwd(), 'data', 'task-idle-'));
  const config = loadConfig();
  config.server.port = await freeLoopbackPort();
  config.taskDirectory = join(root, 'tasks');
  config.taskSettings = { ...config.taskSettings, idleEndMinutes: 0.002, tidyOnFinish: true, tidyOnIdle: false } as typeof config.taskSettings;
  const audit = new AuditLog(root);
  const calls: string[] = [];
  const server = await startServer(config, fakeRuntime(audit, calls) as any, { list: () => [], command: async () => ({}) } as any);
  const base = `http://127.0.0.1:${config.server.port}`;
  const cli = { 'x-waymark-client': 'cli/0.9.0', 'x-waymark-session': 'reader-1', 'x-waymark-stateless': '1' };
  const call = async (id: number, args: unknown) => await fetch(base + '/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...cli },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'tabs', arguments: args } })
  }).then(response => response.text());
  const taskOf = (id: number) => audit.all().find(event => event.action === 'tabs.new' && event.pageId === id)?.actor?.taskId;
  try {
    await call(1, { action: 'new', url: 'https://a.test/' });
    const first = taskOf(1);
    assert.ok(first);
    // The sweeper runs every 5 s; idleEndMinutes is 120 ms here.
    await new Promise(resolve => setTimeout(resolve, 5_600));
    assert.deepEqual(calls, [`pause ${first}`], 'idle pauses the task without tidying or releasing it');

    await call(2, { action: 'new', url: 'https://b.test/' });
    assert.equal(taskOf(2), first, 'the same session resumes the same task');

    const stopped = await fetch(`${base}/api/tasks/${first}/stop`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then(r => r.json());
    assert.equal(stopped.ok, true);
    assert.deepEqual(calls.slice(1), [`tidy ${first}`, `release ${first}`]);
  } finally {
    await server.close();
    removeDir(root);
  }
});

class FakePage extends EventEmitter {
  closed = false;
  constructor(private address = 'about:blank') { super(); }
  url() { return this.address; }
  async title() { return this.address; }
  isClosed() { return this.closed; }
  async bringToFront() {}
  async goto(url: string) { this.address = url; }
  async close() { if (this.closed) return; this.closed = true; this.emit('close'); }
}

test('navigate to a tab of this session that someone else closed opens a replacement; other calls still get PAGE_CLOSED', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'waymark-reopen-'));
  const config = loadConfig('desktop', { form: './config/electron.json', quiet: true });
  config.browser.engine = 'electron';
  config.browser.ambientMouse.enabled = false;
  config.audit.directory = directory;
  const pages: FakePage[] = [new FakePage('https://start.test/')];
  const context = new EventEmitter() as EventEmitter & { pages: () => Page[]; newPage: () => Promise<Page> };
  context.pages = () => pages as unknown as Page[];
  context.newPage = async () => { const page = new FakePage(); pages.push(page); context.emit('page', page); return page as unknown as Page; };
  const runtime = new BrowserRuntime(config, new AuditLog(directory), createLocalCapabilities(config), { context: context as unknown as BrowserContext, close: async () => undefined });
  runtime.tabCloseWaitMs = 200;
  const reader: Actor = { agent: 'waymark-cli', source: 'declared', session: 'cli:reader-1', transport: 'cli' };
  const other: Actor = { agent: 'codex', source: 'declared', session: 'c1', transport: 'mcp-http' };
  const rejection = async (work: () => Promise<unknown>) => await work().then(() => assert.fail('resolved'), (failure: unknown) => failure as WaymarkError);
  try {
    await runtime.launch();
    const { id } = await runAs(reader, () => runtime.tabs('new', undefined, 'https://a.test/')) as { id: number };
    await pages.at(-1)!.close();   // the user, a crash or the page itself
    await new Promise(resolve => setTimeout(resolve, 20));

    assert.equal((await rejection(() => runAs(reader, () => runtime.resolvePage(id, 'read')))).code, 'PAGE_CLOSED');
    assert.equal((await rejection(() => runAs(other, () => runtime.resolvePage(id, 'navigate', { url: 'https://b.test/' })))).code, 'PAGE_CLOSED');
    const replaced = await runAs(reader, () => runtime.resolvePage(id, 'navigate', { url: 'https://b.test/' }));
    assert.notEqual(replaced.id, id);
    assert.equal(replaced.from, 'new-tab');
    assert.match(replaced.note ?? '', new RegExp(`Opened tab ${replaced.id} for this address`));

    // A tab the session closed itself is not reopened behind its back.
    await runAs(reader, () => runtime.tabs('close', replaced.id));
    assert.equal((await rejection(() => runAs(reader, () => runtime.resolvePage(replaced.id, 'navigate', { url: 'https://c.test/' })))).code, 'PAGE_CLOSED');
  } finally {
    await runtime.close();
    removeDir(directory);
  }
});
