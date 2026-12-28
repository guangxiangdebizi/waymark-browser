import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { BrowserContext, Page } from 'playwright-core';
import { openHome } from '../src/app/boot.js';
import { runAs, SYSTEM_ACTOR } from '../src/audit/Actor.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { NavigationService } from '../src/browser/session/NavigationService.js';
import { WorkspaceStore } from '../src/browser/WorkspaceStore.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import { atomicWritePending } from '../src/core/atomicWrite.js';
import { removeDir } from './fixtures/removeDir.js';

for (const when of ['closing', 'closed']) for (const outcome of ['resolve', 'reject']) test(`#397: late home load (${when}, ${outcome}) cannot commit a tab`, async t => {
  const root = mkdtempSync(join(tmpdir(), 'wm-late-home-')), previous = process.env.WAYMARK_HOME;
  process.env.WAYMARK_HOME = join(root, 'home');
  t.after(() => {
    if (previous === undefined) delete process.env.WAYMARK_HOME; else process.env.WAYMARK_HOME = previous;
    removeDir(root);
  });
  const config = loadConfig('desktop', { local: 'absent.json', quiet: true });
  config.settingsFile = join(root, 'settings.json');
  Object.assign(config.browser, { userDataDir: join(root, 'profile'), restoreWorkspace: true, engine: 'electron' });
  config.browser.ambientMouse.enabled = false;
  Object.assign(config.audit, { directory: join(root, 'audit'), captureScreenshots: false });
  const audit = new AuditLog(config.audit.directory);
  const workspace = join(config.browser.userDataDir, 'waymark-workspace.json');
  const context = Object.assign(new EventEmitter(), { pages: () => [] }) as unknown as BrowserContext;
  const page: Page = Object.assign(new EventEmitter(), {
    url: () => `http://${config.server.host}:${config.server.port}/home`, title: async () => 'Home', isClosed: () => false,
    context: () => context, frames: () => [], mainFrame: () => page, evaluate: async () => undefined
  }) as unknown as Page;
  const loading = Promise.withResolvers<void>(), loaded = Promise.withResolvers<undefined>();
  const closing = Promise.withResolvers<void>(), disconnect = Promise.withResolvers<void>();
  const runtime = new BrowserRuntime(config, audit, createLocalCapabilities(config), {
    context, windowState: async () => ({ shown: false, width: 1000, height: 700 }),
    close: async () => { closing.resolve(); await disconnect.promise; }
  });
  runtime.setPageHooks({ factory: async () => page });
  t.mock.method(NavigationService.prototype, 'goto', () => { loading.resolve(); return loaded.promise; });
  await runtime.launch();
  // The home load outlives the startup wait. Control its completion rather than racing a timer.
  const home = runAs(SYSTEM_ACTOR, () => openHome(runtime, config, async () => 1, { setOwner: async () => undefined }));
  await Promise.race([loading.promise, home.then(() => assert.fail('home did not navigate'))]);
  runtime.setPaused(true);
  audit.record({ action: 'app.quit_requested', status: 'info' });
  const closed = runtime.close().then(async () => {
    audit.record({ action: 'app.closed', status: 'success' });
    await audit.flush();
  });
  await closing.promise;
  const saved = readFileSync(workspace, 'utf8');
  const { tabs } = JSON.parse(saved);
  assert.equal(tabs.length, 1);
  assert.ok(runtime.tabOwnership.has(tabs[0].id));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const queued = t.mock.method(WorkspaceStore.prototype, 'saveSoon');
  if (when === 'closed') { disconnect.resolve(); await closed; }
  if (outcome === 'reject') loaded.reject(new Error('Home page failed'));
  else loaded.resolve(undefined);
  const result = await home.then(() => 'success', error => error.code);
  disconnect.resolve();
  await closed;
  await audit.flush();
  t.mock.timers.runAll();
  t.mock.timers.reset();
  while (atomicWritePending(workspace)) await setImmediate();
  const actions = readFileSync(join(config.audit.directory, 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line).action);
  assert.equal(readFileSync(workspace, 'utf8'), saved);
  assert.equal(queued.mock.callCount(), 0);
  assert.equal(runtime.tabOwnership.get(tabs[0].id)?.error, undefined);
  assert.deepEqual(actions.slice(actions.indexOf('app.quit_requested')), ['app.quit_requested', 'app.closed']);
  assert.equal(result, 'BROWSER_DEGRADED');
});
