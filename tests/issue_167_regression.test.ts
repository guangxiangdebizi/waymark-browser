// Issue #167: with Playwright driving Electron from its own process (start.ts, WAYMARK_LEGACY_DRIVER=1) the window has
// no mirror tabs. Where Chrome or Edge is installed the runtime opened tabs there, so `tabs active` reported success
// while the window kept its old tab. tests/tab_close_e2e.ts runs the same in the real window.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveDesktopEffectiveEngine } from '../src/app/profileRouter.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { ExternalEnginePool } from '../src/browser/engine/ExternalEngines.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { keepAutoEngineInWindow } from '../src/core/engineState.js';
import { loadConfig } from '../src/config.js';
import { runtimeStateOf } from '../src/browser/session/profileCookieJar.js';
import type { RuntimeState } from '../src/browser/session/RuntimeState.js';
import type { AppConfig } from '../src/types.js';

const SITE = 'https://shop.example/';
const chromeInstalled = (kind: string) => kind === 'chrome' ? '/opt/chrome' : undefined;

function desktop(change: (config: AppConfig) => void = () => undefined): AppConfig {
  const dir = mkdtempSync(join(tmpdir(), 'waymark-167-'));
  const config = loadConfig('desktop', { form: './config/electron.json', quiet: true });
  config.settingsFile = join(dir, 'settings.json');
  config.browser.userDataDir = join(dir, 'profile');
  config.audit.directory = join(dir, 'audit');
  change(config);
  return config;
}
const engineOf = (config: AppConfig, profile = 'default') =>
  new ExternalEnginePool(config, async () => 0, undefined, {}, { findExecutable: chromeInstalled as never }).chooseExternal(profile, SITE, true);

test('#167 an automatic engine choice stays in the window when the window cannot mirror another browser', t => {
  const config = desktop(it => { it.profiles = { work: { engine: 'auto' } }; });
  t.after(keepAutoEngineInWindow());
  assert.equal(engineOf(config), undefined, 'the runtime opens the tab in the window');
  assert.equal(engineOf(config, 'work'), undefined, 'a profile that says auto as well');
  assert.equal(resolveDesktopEffectiveEngine(config, 'default', chromeInstalled as never), 'electron', 'the shell prepares its own session for it');
});

test('#167 the app itself, which mirrors other browsers, and an engine named in the settings are as before', t => {
  assert.equal(engineOf(desktop()), 'chrome');
  t.after(keepAutoEngineInWindow());
  assert.equal(engineOf(desktop(it => { it.browser.engine = 'chrome'; })), 'chrome');
});

test('#167 tabs active says so when the window has no tab for the page', async () => {
  const config = desktop();
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), createLocalCapabilities(config));
  const state = runtimeStateOf<RuntimeState>(runtime)!;
  const page = { isClosed: () => false, url: () => SITE, bringToFront: async () => undefined, title: async () => 'Shop' } as never;
  state.pages.set(7, page);
  state.externalEngines.has = candidate => candidate === page;
  state.externalEngines.engineOf = () => 'chrome';
  state.pageActivator = async () => { throw new Error('no tab'); };
  const shown = await runtime.tabs('active', 7) as { pageId: number; note?: string };
  assert.equal(shown.pageId, 7);
  assert.match(shown.note ?? '', /no tab for page 7.*own browser \(chrome\)/);
  state.pageActivator = async () => undefined;
  assert.deepEqual(await runtime.tabs('active', 7), { pageId: 7 }, 'nothing to add when the window did switch');
});
