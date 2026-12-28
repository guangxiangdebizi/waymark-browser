import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import express from 'express';
import { chromium, type BrowserContext, type Page } from 'playwright-core';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { ShellBoundsController, type BoundedView, type RectBounds } from '../src/app/shellBounds.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { closedMessage } from '../src/browser/PageRef.js';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { releaseRuntimeFittedViewports } from '../src/browser/session/TabLifecycle.js';
import { createCapabilities, createLocalCapabilities } from '../src/capabilities/local.js';
import { FACTS, type PageFacts } from '../src/challenge/ChallengeBroker.js';
import { visibleSurface } from '../src/challenge/surface.js';
import { detectInFrames } from '../src/challenge/widgetDetector.js';
import { loadConfig } from '../src/config.js';
import { taskDefaults } from '../src/core/options.js';
import type { WaymarkError } from '../src/errors.js';
import { attachSettingsApi } from '../src/http/settingsApi.js';
import { createMcpServer } from '../src/mcp/server.js';
import { attachHostLogin } from '../src/tasks/hostLogin.js';
import { HumanHelp } from '../src/tasks/HumanHelp.js';
import { identifyTaskClient, TASK_IDLE_MS, TaskStore } from '../src/tasks/TaskStore.js';
import { closeProfileStores } from '../src/browser/session/ProfileLifecycle.js';
import { removeDir } from './fixtures/removeDir.js';

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

class FakePage extends EventEmitter {
  closed = false;
  ctx?: BrowserContext;
  constructor(private address = 'about:blank') { super(); }
  context() { return this.ctx as BrowserContext; }
  url() { return this.address; }
  async title() { return this.address; }
  isClosed() { return this.closed; }
  async bringToFront() {}
  async goto(url: string) { this.address = url; }
  async close() { if (this.closed) return; this.closed = true; this.emit('close'); }
}

test('#75 + #93-2: tidyOnIdle defaults to false, persists through settingsApi, and the settings of the console have both', async t => {
  assert.equal(taskDefaults.tidyOnIdle, false);
  const root = tempDir('wm-settings-');
  t.after(() => { closeProfileStores(); removeDir(root); });
  const config = loadConfig('server', { quiet: true });
  assert.equal(config.taskSettings?.tidyOnIdle, false);
  config.settingsFile = join(root, 'settings.json');
  writeFileSync(config.settingsFile, JSON.stringify({ tasks: { closeTabsOnEnd: true, tidyOnIdle: false, idleEndMinutes: 15 } }));

  const app = express();
  app.use(express.json());
  const fakeRuntime = {
    getAmbientMouseState: () => ({ enabled: false, moving: false }),
    getClipboardProviderId: () => 'action.clipboard.virtual',
    slots: () => ({}),
    setPaused: () => undefined,
    isPaused: () => false
  };
  attachSettingsApi(app, { config, runtime: fakeRuntime as any, challenges: { list: () => [] } as any });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const before = await fetch(`${base}/api/settings`).then(r => r.json());
  assert.equal(before.tidyOnIdle, false);
  assert.equal(before.idleEndMinutes, 15);

  const updated = await fetch(`${base}/api/settings`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tidyOnIdle: true, idleEndMinutes: 30 })
  }).then(r => r.json());
  assert.equal(updated.ok, true);
  assert.equal(updated.tidyOnIdle, true);
  assert.equal(updated.idleEndMinutes, 30);

  const disk = JSON.parse(readFileSync(config.settingsFile, 'utf8'));
  assert.equal(disk.tidyOnIdle, true);
  assert.equal(disk.tasks.tidyOnIdle, true);
  assert.equal(disk.idleEndMinutes, 30);
  assert.equal(disk.tasks.idleEndMinutes, 30);

  const registry = readFileSync('src/app/shell/console-settings-registry.js', 'utf8');
  assert.match(registry, /id: 'tidy-on-idle'.*setting\('tidyOnIdle'\), control: 'switch'/);
  assert.match(registry, /id: 'idle-end-minutes'.*setting\('idleEndMinutes'\), control: 'select', number: true/);
});

test('#75: stateless TaskStore sessions do not trigger tidyOnFinish tab closing on disconnect(session, 0)', t => {
  let now = Date.parse('2026-12-18T00:00:00Z');
  const root = tempDir('wm-stateless-');
  const store = new TaskStore(root, () => now);
  t.after(async () => { await store.flush(); removeDir(root); });
  const events: Array<{ id: string; status: string; closeTabs: boolean | undefined }> = [];
  store.on('finished', (task, closeTabs?: boolean) => events.push({ id: task.id, status: task.status, closeTabs }));

  // Non-persistent stateless HTTP session (mcp=false, renew=false)
  const statelessHttp = store.connect('http-sock-1', identifyTaskClient(), false, false);
  assert.equal(store.isStateless(statelessHttp.id), true);
  store.disconnect('http-sock-1', 0);
  assert.deepEqual(events.at(-1), { id: statelessHttp.id, status: 'done', closeTabs: false });

  // Stateless session whose disconnect happened while a call was in flight -> deferred to expire()
  const deferred = store.connect('http-sock-2', identifyTaskClient(), false, true);
  const endCall = store.beginCall(deferred.id);
  store.disconnect('http-sock-2', 0);
  assert.equal(deferred.status, 'working');
  endCall();
  store.expire(0);
  assert.deepEqual(events.at(-1), { id: deferred.id, status: 'done', closeTabs: false });

  // Stateful MCP session (mcp=true) still defers to tidyOnFinish (closeTabs === undefined)
  const stateful = store.connect('mcp-sess-1', identifyTaskClient({ name: 'codex' }), true, false);
  assert.equal(store.isStateless(stateful.id), false);
  store.disconnect('mcp-sess-1', 0);
  assert.deepEqual(events.at(-1), { id: stateful.id, status: 'done', closeTabs: undefined });
});

test('#75 + #93-2: tidyTask preserves dirty inputs, contenteditable, file uploads, beforeunload, and closes clean tabs with tidy_on_idle cause + cross-task touch', async t => {
  const site = createServer((req, res) => {
    const pages: Record<string, string> = {
      '/input': '<!doctype html><title>Input</title><input id="title" type="text" value="">',
      '/editor': '<!doctype html><title>Editor</title><div id="ed" contenteditable></div>',
      '/file': '<!doctype html><title>Upload</title><input id="f" type="file">',
      '/unload': '<!doctype html><title>Guard</title><script>window.onbeforeunload = () => "unsaved";</script><p>Guarded</p>',
      '/clean': '<!doctype html><title>Clean</title><p>Read-only article</p><input id="unchanged" value="default">'
    };
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', connection: 'close' });
    res.end(pages[req.url ?? ''] ?? '<!doctype html><p>Blank</p>');
  });
  await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
  t.after(() => { site.closeAllConnections(); site.close(); });
  const base = `http://127.0.0.1:${(site.address() as { port: number }).port}`;

  const root = tempDir('wm-dirty-tidy-');
  const sampleFile = join(root, 'draft.txt');
  writeFileSync(sampleFile, 'important draft');
  let now = Date.parse('2026-12-18T08:00:00Z');
  const tasks = new TaskStore(join(root, 'tasks'), () => now);
  const config = loadConfig('server', { quiet: true });
  Object.assign(config.browser, { headless: true, userDataDir: join(root, 'profile'), settleMs: 30, restoreWorkspace: false });
  config.browser.ambientMouse.enabled = false;
  Object.assign(config.audit, { directory: join(root, 'audit'), captureScreenshots: false });
  config.challenge.ocrPrewarm = 'off';
  config.taskSettings = { ...config.taskSettings!, tidyOnIdle: true, tidyOnFinish: true };

  const caps = await createCapabilities(config);
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), caps);
  runtime.tasks = tasks;
  t.after(async () => {
    await runtime.close();
    await caps.close();
    await tasks.flush();
    removeDir(root);
  });

  const taskA = tasks.connect('sess-a', identifyTaskClient({ name: 'codex' }), true);
  const taskB = tasks.connect('sess-b', identifyTaskClient({ name: 'claude-code' }), true);
  const actorA: Actor = { agent: 'codex', source: 'mcp-client', session: 'sess-a', transport: 'mcp-session', taskId: taskA.id };
  const actorB: Actor = { agent: 'claude-code', source: 'mcp-client', session: 'sess-b', transport: 'mcp-session', taskId: taskB.id };

  const open = (path: string) => runAs(actorA, () => runtime.tabs('new', undefined, base + path)) as Promise<{ id: number }>;
  const tabInput = await open('/input');
  const tabEditor = await open('/editor');
  const tabFile = await open('/file');
  const tabUnload = await open('/unload');
  const tabClean = await open('/clean');

  await (await runtime.getPage(tabInput.id)).locator('#title').fill('Unsaved article headline');
  await (await runtime.getPage(tabEditor.id)).locator('#ed').evaluate(el => { el.textContent = 'Draft paragraph in rich editor'; });
  await (await runtime.getPage(tabFile.id)).locator('#f').setInputFiles(sampleFile);

  // Cross-task read and write by Task B must renew Task A's lastActivityAt (#93-2)
  const initialActivity = Date.parse(taskA.lastActivityAt);
  now += 10 * 60_000;
  await runAs(actorB, () => runtime.read(tabClean.id));
  assert.equal(Date.parse(taskA.lastActivityAt), initialActivity + 10 * 60_000, 'cross-task read touches owner task');

  now += 5 * 60_000;
  await runAs(actorB, () => runtime.navigateAction(tabClean.id, 'reload'));
  assert.equal(Date.parse(taskA.lastActivityAt), initialActivity + 15 * 60_000, 'cross-task write touches owner task');

  // Task A should still be alive because it was renewed 0 ms ago (not 15 min ago!)
  tasks.expire(TASK_IDLE_MS);
  assert.equal(taskA.status, 'working', 'renewed owner task did not expire prematurely');

  // Now advance a full idle window so Task A genuinely goes idle, then tidyTask runs with tidyOnIdle: true
  now += TASK_IDLE_MS;
  tasks.expire(TASK_IDLE_MS);
  assert.equal(taskA.status, 'idle');

  const closed = await runtime.tidyTask(taskA.id);
  assert.deepEqual(closed, [tabClean.id], 'only the clean tab is closed; all dirty/guarded tabs survive');

  for (const preserved of [tabInput.id, tabEditor.id, tabFile.id, tabUnload.id]) {
    assert.equal(runtime.tabOwnership.get(preserved)?.groupId, undefined, `retained tab ${preserved} is detached from finished task group`);
    assert.equal((await runtime.getPage(preserved)).isClosed(), false, `retained dirty tab ${preserved} stays open`);
  }

  const tomb = runtime.tombstones.get(tabClean.id);
  assert.equal(tomb?.closedBy.cause, 'tidy_on_idle');
  assert.match(closedMessage(tomb!), /auto-closed by tidyOnIdle/);
  const err = await runAs(actorA, () => runtime.read(tabClean.id)).then(() => undefined, (e: unknown) => e as WaymarkError);
  assert.equal(err?.code, 'PAGE_CLOSED');
  assert.equal((err?.data?.closedBy as { cause?: string } | undefined)?.cause, 'tidy_on_idle');
  assert.match(err?.message ?? '', /auto-closed by tidyOnIdle/);
});

test('#93-1: ShellBoundsController applies setBounds after setVisible(true), renderer.js keys insets by tab id, and releaseRuntimeFittedViewports clears CDP override', async t => {
  // 1. ShellBoundsController call ordering
  const bounds = new ShellBoundsController();
  const makeView = () => {
    const log: string[] = [];
    const view: BoundedView = {
      setVisible(v: boolean) { log.push(`visible:${v}`); },
      setBounds(r: RectBounds) { log.push(`bounds:${r.x},${r.y},${r.width}x${r.height}`); }
    };
    return { view, log };
  };
  const v1 = makeView(), v2 = makeView();
  let activeId = 1;
  let insets = { top: 44, right: 2, bottom: 30, left: 2 };
  const boundsFor = (id: number): RectBounds => {
    const i = id === activeId ? insets : { top: 0, right: 0, bottom: 0, left: 0 };
    return { x: i.left, y: 84 + i.top, width: 1100 - i.left - i.right, height: 836 - i.top - i.bottom };
  };

  bounds.layoutViews([[1, v1.view], [2, v2.view]], activeId, false, () => false, boundsFor);
  assert.deepEqual(v1.log, ['bounds:2,128,1096x762']);
  assert.deepEqual(v2.log, [], 'hidden tab must not be blindly setBounds during layout');
  assert.equal(bounds.staleBounds.has(2), true);

  activeId = 2;
  insets = { top: 44, right: 2, bottom: 30, left: 2 };
  const shown = bounds.activateView(2, v2.view, false, boundsFor);
  assert.equal(shown, true);
  assert.deepEqual(v2.log, ['visible:true', 'bounds:2,128,1096x762'], 'setVisible(true) must precede setBounds');
  assert.equal(bounds.staleBounds.has(2), false);

  // 2. renderer.js renderPageZone deduplication includes tab.id
  const rendererSrc = readFileSync('src/app/shell/renderer.js', 'utf8');
  const keyMatch = rendererSrc.match(/const key = (`[^`]+`);\s*if \(key !== state\.insets\)/);
  assert.ok(keyMatch, 'renderer.js must compute state.insets dedup key');
  const evalKey = new Function('tab', 'insets', `return ${keyMatch![1]};`) as (tab: { id: number } | undefined, insets: object) => string;
  const insetCalls: Array<Record<string, number>> = [];
  let prevKey = '';
  const syncInsets = (tab: { id: number }, next: Record<string, number>) => {
    const k = evalKey(tab, next);
    if (k !== prevKey) { prevKey = k; insetCalls.push(next); }
  };
  const sameInsets = { top: 44, right: 2, bottom: 30, left: 2 };
  syncInsets({ id: 101 }, sameInsets);
  syncInsets({ id: 101 }, sameInsets);
  assert.equal(insetCalls.length, 1, 'same tab + same insets stays deduplicated');
  syncInsets({ id: 202 }, sameInsets);
  assert.equal(insetCalls.length, 2, 'switching to another AI tab with identical insets must re-sync setPageInsets');

  // 3. releaseRuntimeFittedViewports releases CDP override & reapplies identity without waiting for next MCP call
  const dir = tempDir('wm-fit-release-');
  const config = loadConfig('desktop', { form: './config/electron.json', quiet: true });
  config.browser.engine = 'electron';
  config.browser.ambientMouse.enabled = false;
  config.browser.restoreWorkspace = false;
  config.browser.userDataDir = join(dir, 'profile');
  config.audit.directory = dir;
  const page = new FakePage('https://example.test/');
  const cdpCalls: string[] = [];
  const reapplied: string[] = [];
  const context = new EventEmitter() as EventEmitter & { pages: () => Page[]; newCDPSession: () => Promise<any> };
  page.ctx = context as unknown as BrowserContext;
  context.pages = () => [page as unknown as Page];
  context.newCDPSession = async () => ({
    send: async (method: string) => {
      cdpCalls.push(method);
      if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'target-93' } };
      if (method === 'Page.getLayoutMetrics') return { cssLayoutViewport: { clientWidth: 0, clientHeight: 0 } };
      return {};
    },
    detach: async () => { cdpCalls.push('detach'); }
  });
  const runtime = new BrowserRuntime(config, new AuditLog(dir), createLocalCapabilities(config), {
    context: context as unknown as BrowserContext,
    close: async () => undefined,
    windowState: async () => ({ shown: false, width: 1200, height: 800 }),
    reapplyIdentity: async (targetId: string) => { reapplied.push(targetId); }
  });
  t.after(async () => { await runtime.close(); removeDir(dir); });
  await runtime.launch();
  // Trigger fitViewport while minimized via read enter path
  await (runtime as any).lifecycle.fitViewport(page);
  assert.equal(runtime.fittedPages.size, 1);
  assert.ok(cdpCalls.includes('Emulation.setDeviceMetricsOverride'));

  await releaseRuntimeFittedViewports(runtime);
  assert.equal(runtime.fittedPages.size, 0);
  assert.ok(cdpCalls.includes('Emulation.clearDeviceMetricsOverride'));
  assert.ok(cdpCalls.includes('detach'));
  assert.deepEqual(reapplied, ['target-93']);
});

test('#78 + #58: single lock per page, hostLogin protection, cross-task wait & cancel, owner self-close, and accountChecks cleanup', async t => {
  const root = tempDir('wm-help-78-');
  const tasks = new TaskStore(join(root, 'tasks'));
  const help = new HumanHelp(tasks);

  const t1 = tasks.connect('cli:turn-1', identifyTaskClient(undefined, 'cli/0.26.0'), false, true);
  const t2 = tasks.connect('cli:turn-2', identifyTaskClient(undefined, 'cli/0.26.0'), false, true);

  // 1. Duplicate request_human_help on same page merges into 1 single active lock
  const first = help.request(t1.id, { kind: 'login', page: 5, reason: 'Please sign in' });
  const second = help.request(t1.id, { kind: 'approval', page: 5, reason: 'Please approve 2FA' });
  assert.equal(second.id, first.id, 'second request on same page returns the same lock ID');
  assert.equal(second.kind, 'approval');
  assert.equal(second.reason, 'Please approve 2FA');
  assert.equal(help.list().filter(item => item.page === 5 && item.status === 'pending').length, 1);

  // 2. Cross-task wait & cancel succeed for another valid CLI/same-client task
  const polled = await help.wait(first.id, t2.id, 0);
  assert.equal(polled.id, first.id);
  assert.equal(polled.status, 'pending');

  const changes: string[] = [];
  help.on('change', item => changes.push(`${item.id}:${item.status}`));
  const cancelled = help.cancel(first.id, t2.id);
  assert.equal(cancelled.status, 'cancelled');
  assert.ok(changes.includes(`${first.id}:cancelled`));
  assert.equal(help.pending(5), undefined);

  // 3. #58 hostLogin lock cannot be overwritten/downgraded by plain request_human_help
  const hostReq = help.requestHostLogin(t1.id, 6);
  const attempt = help.request(t1.id, { kind: 'other', page: 6, reason: 'Try to downgrade' });
  assert.equal(attempt.id, hostReq.id);
  assert.equal(attempt.accountCheck, 'required');
  assert.equal(attempt.kind, 'login');

  // Cancelling a resolved hostLogin must NOT clear accountChecks or bypass host verification
  help.finish(hostReq.id, 'resolved');
  assert.equal(help.awaitingAccount(6)?.id, hostReq.id);
  const afterCancel = help.cancel(hostReq.id, t1.id);
  assert.equal(afterCancel.status, 'resolved');
  assert.equal(help.awaitingAccount(6)?.id, hostReq.id);

  // 4. MCP await_human_help supports cross-task wait & cancel:true, and never exposes resolve
  const config = loadConfig('desktop', { form: './config/electron.json', quiet: true });
  config.browser.engine = 'electron';
  config.browser.ambientMouse.enabled = false;
  config.audit.directory = join(root, 'audit');
  const pages: FakePage[] = [new FakePage('https://a.test/')];
  const context = new EventEmitter() as EventEmitter & { pages: () => Page[]; newPage: () => Promise<Page> };
  context.pages = () => pages as unknown as Page[];
  context.newPage = async () => { const p = new FakePage(); pages.push(p); context.emit('page', p); return p as unknown as Page; };
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), createLocalCapabilities(config), { context: context as unknown as BrowserContext, close: async () => undefined });
  runtime.tasks = tasks;
  runtime.humanHelp = help;
  runtime.tabCloseWaitMs = 200;
  t.after(async () => { await runtime.close(); await tasks.flush(); removeDir(root); });
  await runtime.launch();

  const ownerActor: Actor = { agent: 'waymark-cli', source: 'declared', session: 'cli:turn-1', transport: 'cli', taskId: t1.id };
  const otherActor: Actor = { agent: 'codex', source: 'mcp-client', session: 'other', transport: 'mcp-session', taskId: tasks.connect('other', identifyTaskClient({ name: 'codex' }), true).id };
  const tab = await runAs(ownerActor, () => runtime.tabs('new', undefined, 'https://login.test/')) as { id: number };
  const lock = help.request(t1.id, { kind: 'login', page: tab.id, reason: 'Sign in needed' });

  // Owner cannot write while locked, stranger cannot close, but owner CAN close its own locked tab
  await assert.rejects(() => runAs(ownerActor, () => runtime.navigateAction(tab.id, 'reload')), { code: 'HUMAN_TAKEOVER' });
  await assert.rejects(() => runAs(otherActor, () => runtime.tabs('close', tab.id)), { code: 'HUMAN_TAKEOVER' });
  assert.deepEqual(await runAs(ownerActor, () => runtime.tabs('close', tab.id)), { closed: tab.id });
  assert.equal(lock.status, 'cancelled', 'closing own locked tab cancels its pending help');
  assert.equal(help.pending(tab.id), undefined);

  // Closing a tab that is in awaitingAccount also clears accountChecks (no leak)
  const tab2 = await runAs(ownerActor, () => runtime.tabs('new', undefined, 'https://host-login.test/')) as { id: number };
  const hostLock2 = help.requestHostLogin(t1.id, tab2.id);
  help.finish(hostLock2.id, 'resolved');
  assert.equal(help.awaitingAccount(tab2.id)?.id, hostLock2.id);
  assert.deepEqual(await runAs(ownerActor, () => runtime.tabs('close', tab2.id)), { closed: tab2.id });
  assert.equal(help.awaitingAccount(tab2.id), undefined, 'closing tab clears accountChecks');

  // Verify MCP tool schema has cancel (boolean) and never resolve, and invoke through live tool handlers across taskIds
  let currentMcpActor: Actor = ownerActor;
  const mcpServer = createMcpServer(runtime, { list: () => [], command: async () => ({}) } as any, {
    actor: () => currentMcpActor, tasks, help, desktop: true
  }) as any;
  const awaitTool = mcpServer._registeredTools['await_human_help'];
  const requestTool = mcpServer._registeredTools['request_human_help'];
  assert.ok(awaitTool && requestTool);
  assert.ok('cancel' in awaitTool.inputSchema.shape);
  assert.equal('resolve' in awaitTool.inputSchema.shape, false);

  const tabMcp = await runAs(ownerActor, () => runtime.tabs('new', undefined, 'https://mcp-help.test/')) as { id: number };
  const parseToolResult = (res: any) => {
    const raw = res.content[0].text as string;
    const body = raw.includes('[END_UNTRUSTED') ? raw.slice(raw.indexOf('\n') + 1, raw.lastIndexOf('\n[END_UNTRUSTED')) : raw;
    return JSON.parse(body);
  };
  const mcpReq1 = parseToolResult(await requestTool.handler({ kind: 'login', reason: 'First prompt', page: tabMcp.id }, {}));
  const mcpReq2 = parseToolResult(await requestTool.handler({ kind: 'captcha', reason: 'Updated prompt', page: tabMcp.id }, {}));
  assert.equal(mcpReq2.id, mcpReq1.id, 'MCP request_human_help deduplicates to single lock per page');

  // Switch to a different CLI taskId and read + cancel via MCP await_human_help
  currentMcpActor = { agent: 'waymark-cli', source: 'declared', session: 'cli:turn-2', transport: 'cli', taskId: t2.id };
  const mcpPolled = parseToolResult(await awaitTool.handler({ id: mcpReq1.id, timeoutMs: 0 }, {}));
  assert.equal(mcpPolled.id, mcpReq1.id);
  assert.equal(mcpPolled.status, 'pending');
  const mcpCancelled = parseToolResult(await awaitTool.handler({ id: mcpReq1.id, cancel: true }, {}));
  assert.equal(mcpCancelled.status, 'cancelled');
  assert.equal(help.pending(tabMcp.id), undefined);

  // #58 hostLogin stays resumable when task goes idle with keepIdle=true, and still rejects stopped tasks
  tasks.keepIdle = () => true;
  const tab3 = await runAs(ownerActor, () => runtime.tabs('new', undefined, 'https://idle-login.test/')) as { id: number };
  const app = express();
  app.use(express.json());
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  attachHostLogin(app, tasks, help, runtime, publicKey.export({ type: 'spki', format: 'der' }).toString('base64'));
  const srv = app.listen(0, '127.0.0.1');
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  await once(srv, 'listening');
  const hlUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}/api/host-login`;
  const { instance } = await fetch(hlUrl).then(r => r.json());
  const sendClaim = (claim: object) => {
    const payload = Buffer.from(JSON.stringify({ issuedAt: Date.now(), ...claim })).toString('base64url');
    const signature = sign(null, Buffer.from('waymark.host-login.v1.' + payload), privateKey).toString('base64url');
    return fetch(hlUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ payload, signature }) });
  };
  const baseClaim = { instance, owner: 'a'.repeat(64), conversation: 'b'.repeat(64), task: t1.id, page: tab3.id, flow: randomUUID() };
  const opened = await (await sendClaim({ ...baseClaim, op: 'open' })).json();
  assert.ok(opened.request);
  tasks.finish(t1.id, 'idle');
  assert.equal(help.pending(tab3.id)?.id, opened.request, 'keepIdle preserves pending hostLogin across idle');
  const returned = await (await sendClaim({ ...baseClaim, op: 'return', request: opened.request, event: 'c'.repeat(64), intent: 'owner-explicit-handback' })).json();
  assert.equal(returned.status, 'resolved');
  assert.ok(returned.receipt);
  const verified = await (await sendClaim({ ...baseClaim, op: 'verify', request: opened.request, receipt: returned.receipt, read: 'fresh', signedIn: true, account: 'expected' })).json();
  assert.equal(verified.ready, true);
});

test('#50: visibleSurface and detectInFrames traverse ShadowRoot hosts so 0x0 and display:none shadow wrappers produce 0 false positives', async t => {
  const browser = await chromium.launch({ executablePath: resolveBrowserExecutable('auto'), headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('**/*', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/captcha/ui') {
      return route.fulfill({ contentType: 'text/html', body: '<div role="slider" style="width:40px;height:40px">Slide</div>' });
    }
    const html = `<!doctype html><body>
      <div id="host-zero" style="width:0;height:0;overflow:hidden"></div>
      <div id="host-none" style="display:none"></div>
      <div id="host-inner-clip"></div>
      <script>
        const attach = (id, innerStyle) => {
          const sr = document.getElementById(id).attachShadow({ mode: 'open' });
          sr.innerHTML = '<div style="' + innerStyle + '"><iframe width="300" height="200" src="https://captcha.example.test/captcha/ui"></iframe></div>';
        };
        attach('host-zero', '');
        attach('host-none', '');
        attach('host-inner-clip', 'width:0;height:0;overflow:hidden');
      </script>
    </body>`;
    return route.fulfill({ contentType: 'text/html', body: html });
  });
  await page.goto('https://app.example.test/');
  assert.equal(page.frames().length, 4);

  // Verify direct visibleSurface across ShadowRoot for all three hidden cases
  const directResults = await page.evaluate(fnSource => {
    const visible = new Function('return ' + fnSource)() as (el: Element) => boolean;
    return ['host-zero', 'host-none', 'host-inner-clip'].map(id => {
      const iframe = document.getElementById(id)!.shadowRoot!.querySelector('iframe')!;
      return visible(iframe);
    });
  }, visibleSurface.toString());
  assert.deepEqual(directResults, [false, false, false]);

  // Verify full detectInFrames returns null (0 false positives)
  const scan = () => detectInFrames(page, f => f.evaluate(FACTS) as Promise<PageFacts>, false);
  assert.equal(await scan(), null);

  // Reveal host-zero -> must now detect the visible slider inside its ShadowRoot
  await page.locator('#host-zero').evaluate(el => { el.style.width = '320px'; el.style.height = '220px'; el.style.overflow = 'visible'; });
  assert.equal((await scan())?.kind, 'slider');
});
