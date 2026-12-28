import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { mock } from 'node:test';
import express from 'express';
import type { Page } from 'playwright-core';
import { AuditLog } from '../src/audit/AuditLog.js';
import { IdleController, type IdleHost, type IdlePlanner } from '../src/browser/IdleController.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { RuntimeState } from '../src/browser/session/RuntimeState.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import type { PointerActor } from '../src/core/options.js';
import { attachSettingsApi } from '../src/http/settingsApi.js';
import { closeProfileStores } from '../src/browser/session/ProfileLifecycle.js';
import { removeDir } from './fixtures/removeDir.js';

// Issue #162. Whether a real terminal or socket is recognised is checked against real pages in
// tests/idle_console_electron_e2e.ts; here: what the controller does with the answer, who counts as gone, the settings.

const flush = async () => { for (let i = 0; i < 12; i++) await new Promise(done => setImmediate(done)); };

/** A controller on a fake page whose terminal shows up at `consoleFrom` (ms after start; Infinity: never). */
function controller(consoleFrom: number, options: Record<string, unknown> = {}) {
  const started = Date.now();
  const input: string[] = [], events: Array<Record<string, any>> = [];
  const scene = { width: 1000, height: 800, spots: [{ x: 500, y: 400 }], text: [], fresh: [], links: [], editing: false, popup: false, dirty: false, secret: false, beforeunload: false, scrollX: 0, scrollY: 0, maxY: 900, visibility: 'visible' };
  const page: Page = {
    url: () => 'https://ops.site.test/view/7', title: async () => 'Workspace', isClosed: () => false, viewportSize: () => ({ width: 1000, height: 800 }),
    mouse: { wheel: async () => { input.push('wheel'); } },
    context: () => page,
    locator: (selector: string) => ({ textContent: async () => JSON.stringify({ value: await (page.evaluate as (script: string) => Promise<unknown>)(decodeURIComponent(selector)) }) }),
    async evaluate(script: string) {
      if (script === 'document.readyState') return 'complete';
      if (script.includes('const margin')) return scene;
      if (script.includes("? 'terminal' : 'none'")) return Date.now() - started >= consoleFrom ? 'terminal' : 'none';
      if (script.includes('registry.idle = token')) return [];
      return true;
    }
  } as unknown as Page;
  const manifest = { id: 'test', version: '0', kind: 'action', runtime: 'node', dataEgress: 'local-only', description: '' } as const;
  const actor = { manifest, move: async () => { input.push('move'); }, invoke: async () => { input.push('click'); } } as unknown as PointerActor;
  const planner = { manifest, plan: () => [{ type: 'pause', ms: 1000 }, { type: 'click', x: 500, y: 400 }], invoke: async () => [] } as unknown as IdlePlanner;
  const host: IdleHost = {
    target: () => ({ id: 1, page }), busy: () => false, guard: () => undefined, actor: () => actor, planner: () => planner,
    sinceAgentMs: () => 1000, fresh: () => [], pinned: () => undefined, acted: () => false, unrestorable: () => undefined, refs: () => []
  };
  const idle = new IdleController({ minPauseMs: 500, maxPauseMs: 500, marginPx: 40, ...options }, host, { record: (event: Record<string, any>) => { events.push(event); return event; } } as unknown as AuditLog);
  const run = async (ms: number) => { idle.start(); for (let at = 0; at < ms; at += 100) { mock.timers.tick(100); await flush(); } idle.stop(); };
  return { run, input, events };
}

test('#162: a page that drives a live system gets no idle input at all and is named in the ledger once', async t => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  t.after(() => mock.timers.reset());
  const plain = controller(Infinity);
  await plain.run(5000);
  assert.ok(plain.input.includes('click'), 'the same page without a terminal is clicked, so the check below means something');
  const live = controller(0);
  await live.run(10_000);
  assert.deepEqual(live.input, []);
  assert.deepEqual(live.events.map(event => [event.action, event.detail.signal]), [['idle.skip', 'terminal surface']]);
});

test('#162: a terminal that opens between planning and the click stops the click', async t => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  t.after(() => mock.timers.reset());
  const late = controller(900); // the tick plans at 500 ms and would click at 1500 ms
  await late.run(6000);
  assert.deepEqual(late.input, []);
});

test('#162: idle behaviour has no target once the owning task ended or the agent went quiet', () => {
  const directory = mkdtempSync(join(tmpdir(), 'wm-162-'));
  try {
    const config = loadConfig('server', { form: './config/default.json', quiet: true });
    config.audit.directory = directory;
    config.browser.ambientMouse.agentInactiveMinutes = 10;
    const state = new RuntimeState(config, new AuditLog(directory), createLocalCapabilities(config));
    const target = () => ((state.ambient as unknown as { host: IdleHost }).host.target());
    const page = { url: () => 'https://a.test/', isClosed: () => false } as unknown as Page;
    const task = { id: 't', status: 'working' };
    state.tasks = { get: (id: string) => id === 't' ? task : undefined } as any;
    state.pages.set(1, page);
    state.agentPage = 1;
    state.tabOwnership.set(1, { taskId: 't', groupId: 'g', lastUsed: Date.now() });
    assert.equal(target()?.id, 1, 'a tab just opened by a working task');

    for (const status of ['done', 'idle', 'stopped', 'failed']) { task.status = status; assert.equal(target(), undefined, status); }
    task.status = 'working';
    state.tabOwnership.get(1)!.lastUsed = Date.now() - 11 * 60_000;
    assert.equal(target(), undefined, 'inactive beyond the limit');
    state.observedAt.set(1, Date.now() - 9 * 60_000);
    assert.equal(target()?.id, 1, 'a call within the limit');
    config.browser.ambientMouse.agentInactiveMinutes = 5;
    assert.equal(target(), undefined, 'the limit is configurable and applies at once');

    // The person's own tab, never used by an agent, on screen after the agent's tab is gone.
    state.pages.clear();
    state.pages.set(2, page);
    state.tabOwnership.set(2, { lastUsed: Date.now() });
    state.activePage = 2;
    assert.equal(target(), undefined, 'a tab no agent has used');
    state.observedAt.set(2, Date.now());
    assert.equal(target()?.id, 2, 'an agent works in the person\'s tab');
  } finally { closeProfileStores(); removeDir(directory); }
});

test('#162: protected sites and the time limit are settings the owner can change, kept across restarts', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'wm-162-settings-'));
  const settingsFile = join(directory, 'settings.json'), form = join(directory, 'config.json');
  writeFileSync(form, JSON.stringify({ settingsFile, browser: { ambientMouse: { protectedSites: ['fixed.example.com'] } } }));
  writeFileSync(settingsFile, JSON.stringify({ browser: { ambientMouse: { protectedSites: ['old.example.com'] } } }));
  const previous = process.env.WAYMARK_CONFIG;
  process.env.WAYMARK_CONFIG = form;
  const load = () => loadConfig('server', { quiet: true });
  const config = load();
  const applied: unknown[] = [];
  const runtime = {
    getClipboardProviderId: () => 'x', getAmbientMouseState: () => ({ enabled: true, moving: false }), slots: () => ({}),
    setIdleGating: (next: object) => { applied.push(next); Object.assign(config.browser.ambientMouse, next); }
  };
  const server = attach();
  function attach() {
    const app = express().use(express.json());
    attachSettingsApi(app, { config, runtime: runtime as any, challenges: { list: () => [] } as any });
    return app.listen(0, '127.0.0.1');
  }
  await new Promise(done => server.once('listening', done));
  t.after(() => {
    server.close();
    if (previous === undefined) delete process.env.WAYMARK_CONFIG; else process.env.WAYMARK_CONFIG = previous;
    closeProfileStores(); removeDir(directory);
  });
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/settings`;
  const post = async (body: unknown) => { const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() as any }; };

  const before = await (await fetch(url)).json() as any;
  assert.deepEqual([before.protectedSites, before.configProtectedSites], [['old.example.com'], ['fixed.example.com']]);

  const saved = await post({ protectedSites: [' jump.example.com ', 'jump.example.com', '', '/ops-\\d+\\.example/'], agentInactiveMinutes: 2 });
  assert.equal(saved.status, 200);
  assert.deepEqual([saved.body.protectedSites, saved.body.agentInactiveMinutes], [['jump.example.com', '/ops-\\d+\\.example/'], 2]);
  for (const bad of [{ protectedSites: ['/(/'] }, { protectedSites: ['a'] }, { protectedSites: 'x' }, { agentInactiveMinutes: 0 }]) assert.equal((await post(bad)).status, 400, JSON.stringify(bad));
  assert.equal(applied.length, 1, 'a refused request changes nothing');

  assert.deepEqual(JSON.parse(readFileSync(settingsFile, 'utf8')).browser.ambientMouse.protectedSites, ['jump.example.com', '/ops-\\d+\\.example/']);
  const again = load().browser.ambientMouse;
  assert.deepEqual([again.protectedSites, again.ownerProtectedSites, again.agentInactiveMinutes], [['fixed.example.com'], ['jump.example.com', '/ops-\\d+\\.example/'], 2]);
});

test('#162: both lists block idle clicks', async t => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  t.after(() => mock.timers.reset());
  for (const options of [{ protectedSites: ['OPS.site.test'] }, { ownerProtectedSites: ['/ops\\.site/'] }]) {
    const page = controller(Infinity, options);
    await page.run(5000);
    assert.equal(page.input.includes('click'), false, JSON.stringify(options));
  }
});

test('#162: engine shards follow the owner\'s idle settings and hear that a task ended', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'wm-162-shard-'));
  const config = loadConfig('server', { form: './config/default.json', quiet: true });
  Object.assign(config.audit, { directory });
  config.settingsFile = join(directory, 'settings.json');
  const runtime = new BrowserRuntime(config, new AuditLog(directory), createLocalCapabilities(config));
  try {
    const frames: any[] = [];
    (runtime as any).shard.hosts.set(1, { idle: (frame: unknown) => frames.push(frame), stop: async () => undefined });
    runtime.tasks = { get: () => ({ id: 't', status: 'stopped' }) } as any;
    runtime.setIdleGating({ ownerProtectedSites: ['jump.example.com'], agentInactiveMinutes: 3 });
    runtime.setAmbientMouseEnabled(false);
    runtime.releaseTask('t', true);
    assert.deepEqual(frames.map(frame => [frame.ambientMouse.ownerProtectedSites, frame.ambientMouse.agentInactiveMinutes, frame.ambientMouse.enabled, frame.task?.status]),
      [[['jump.example.com'], 3, true, undefined], [['jump.example.com'], 3, false, undefined], [['jump.example.com'], 3, false, 'stopped']]);
    // What a shard does with such a frame.
    runtime.applyIdleSettings(frames[0].ambientMouse);
    assert.equal(runtime.getAmbientMouseState().enabled, true);
    runtime.applyIdleSettings(frames[1].ambientMouse);
    assert.equal(runtime.getAmbientMouseState().enabled, false);
  } finally { await runtime.close().catch(() => undefined); closeProfileStores(); removeDir(directory); }
});
