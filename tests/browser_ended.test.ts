import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LOCAL_UI_ACTOR, runAs } from '../src/audit/Actor.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { noteBrowserPid } from '../src/browser/engine/ownedProcess.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import { accessServer } from './fixtures/accessServer.js';
import { removeDir } from './fixtures/removeDir.js';

test('a lost owned connection parks the page even while the PID still exists; a normal close does not', async t => {
  const a = await accessServer();
  t.after(() => a.close());
  const { s } = a.runtime as any;
  let disconnected = false;
  noteBrowserPid(a.context, process.pid, () => disconnected);
  const first = a.context.open('one:default', 'https://example.test/closed');
  const firstId = s.ops.register(first);
  await first.close();
  await new Promise(done => setImmediate(done));
  assert.equal(s.parked.has(firstId), false);
  assert.equal(s.tombstones.has(firstId), true);
  const lost = a.context.open('one:default', 'https://example.test/lost');
  const id = s.ops.register(lost);
  disconnected = true;
  lost.emit('close');
  await new Promise(done => setImmediate(done));
  assert.equal(s.parked.get(id)?.browserEnded, true);
  assert.equal(s.tombstones.has(id), false);
});

test('#307: page close before disconnect parks only the lost browser tabs, then lazy lookup keeps the number and owner', async t => {
  const a = await accessServer();
  t.after(() => a.close());
  const { s } = a.runtime as any;
  const origin = 'https://example.test/';
  const page = a.context.open('one:default', origin);
  const id = s.ops.register(page);
  const ownership = { taskId: 'one', groupId: 'first', lastUsed: Date.now() };
  s.tabOwnership.set(id, ownership);
  s.openers.set(id, { agent: 'test', session: 'my-session' });
  const post = a.context.open('two:default', origin + 'sent');
  const second = s.ops.register(post);
  post.emit('response', { request: () => ({ isNavigationRequest: () => true, frame: () => post, method: () => 'POST' }) });
  const ordinary = a.context.open('third:default', origin + 'closed');
  const closed = s.ops.register(ordinary);
  await ordinary.close();
  noteBrowserPid(a.context, 0x7fffffff);
  await page.close();
  await post.close();
  await new Promise(done => setImmediate(done));
  assert.equal(s.parked.has(closed), false);
  assert.equal(s.parked.get(id)?.url, origin);
  assert.equal(s.tombstones.has(id), false);
  const list = await a.runtime.tabs('list') as any[];
  assert.equal(list.find(p => p.id === id).openedBy.session, 'my-session');
  assert.match(list.find(p => p.id === second).notRestored, /submission/);
  const loaded: string[] = [];
  s.ops.goto = async (tab: any, url: string) => { loaded.push(url); await tab.goto(url); };
  await assert.rejects(a.runtime.resolvePage(second, 'read'), /submission/);
  assert.deepEqual(loaded, []);
  const result = await a.runtime.getPage(id);
  assert.equal(s.ids.get(result), id);
  assert.deepEqual(loaded, [origin]);
  assert.equal(s.tabOwnership.get(id).taskId, 'one');
  assert.equal(s.parked.has(id), false);
  assert.equal(s.parked.has(second), true);
  // Closed as it lies there: nothing is loaded and no browser is started for a tab that is to go.
  s.parked.set(77, { ...s.parked.get(second), id: 77, notRestored: undefined, ownership: { taskId: 'one', groupId: 'first', lastUsed: Date.now() } });
  await assert.rejects(runAs({ agent: 'test', source: 'declared', transport: 'mcp-http', taskId: 'two' }, () => a.runtime.tabs('close', second)));
  assert.equal(s.parked.has(second), true, 'the tab of somebody else stays');
  await runAs({ agent: 'test', source: 'declared', transport: 'mcp-http', taskId: 'one' }, () => a.runtime.tabs('close', 77));
  await runAs(LOCAL_UI_ACTOR, () => a.runtime.tabs('close', second));
  assert.deepEqual([s.parked.has(77), s.parked.has(second), loaded], [false, false, [origin]]);
});

/** A browser that says once that it has ended, and here already while its first page is waited for. */
class Starting extends EventEmitter {
  private readonly process = Object.assign(new EventEmitter(), { isConnected: () => this.runs, close: async () => undefined });
  constructor(private runs: boolean, private readonly ends: boolean) { super(); }
  pages() { return []; }
  browser() { return this.process; }
  async waitForEvent() { if (this.ends) { this.runs = false; this.process.emit('disconnected'); this.emit('close'); } }
  async close() { this.runs = false; }
}

test('a browser that ends while it is being started is not kept: the next call gets another', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wm-ends-')), config = { ...loadConfig('server', { quiet: true }), profiles: { shop: {} } };
  config.browser = { ...config.browser, userDataDir: join(root, 'profile'), restoreWorkspace: false, openHomeOnStartup: false, ambientMouse: { ...config.browser.ambientMouse, enabled: false } };
  config.audit = { ...config.audit, directory: join(root, 'audit') };
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), createLocalCapabilities(config)), { conn, s } = runtime as any;
  t.after(async () => { await runtime.close(); removeDir(root); });
  await runtime.launch();
  for (const profile of ['shop', 'default']) {
    const started: Starting[] = [];
    conn.launchServerChromium = async () => { const context = new Starting(true, !started.length); started.push(context); return { context, executablePath: 'x' }; };
    await conn.contextFor(profile);
    for (const end = Date.now() + 5000; s.reconnecting && Date.now() < end;) await s.reconnecting;
    assert.equal(await conn.contextFor(profile), started[1], `the ${profile} profile has the second one`);
  }
});

test('closing the tabs of a task closes its suspended ones, and leaves those of others', async t => {
  const a = await accessServer();
  t.after(() => a.close());
  const { s } = a.runtime as any, mine = { agent: 'test', source: 'declared', transport: 'mcp-http', taskId: 'one' } as const;
  const parked = (id: number, taskId: string) => s.parked.set(id, { id, url: 'https://example.test/', title: '', profile: 'default', opener: { ...mine, taskId }, ownership: { taskId, lastUsed: Date.now() } });
  const live = s.ops.register(a.context.open('one:default', 'https://example.test/'));
  s.openers.set(live, mine); s.tabOwnership.set(live, { taskId: 'one', lastUsed: Date.now() });
  parked(70, 'one'); parked(71, 'two');
  const { closed } = await runAs(mine, () => a.runtime.tabs('close', undefined, undefined, { filter: { task: 'mine' } })) as { closed: number[] };
  assert.deepEqual([closed, [...s.parked.keys()]], [[live, 70], [71]]);
});
