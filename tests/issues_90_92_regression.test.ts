import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { BrowserContext, Page } from 'playwright-core';
import { AuditLog } from '../src/audit/AuditLog.js';
import { canClaimDesktopPopup } from '../src/app/boot.js';
import {
  ProfileTabRouter,
  resolveDesktopEffectiveEngine,
  resolveDesktopUsesElectron,
  shouldAdoptElectronPersona,
  type RoutedTabState,
} from '../src/app/profileRouter.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { CookieAuthService } from '../src/browser/auth/CookieAuthService.js';
import { findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { resolveProfileCookieJar } from '../src/browser/session/profileCookieJar.js';
import { deleteProfile, migrateProfileEngine, updateProfile } from '../src/browser/session/ProfileUpdate.js';
import { closeProfileStore } from '../src/browser/session/ProfileLifecycle.js';
import type { RuntimeState } from '../src/browser/session/RuntimeState.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import {
  decideEngineMode,
  ENGINE_MODE_FILE,
  hasLegacyElectronBrowsingData,
  isWaymarkLocalUiUrl,
  readEngineMode,
} from '../src/core/engineState.js';
import { DEFAULT_PROFILE, prepareProfileEngineMode, profileDataDir, resolveEnginePolicy } from '../src/profiles.js';
import type { AppConfig } from '../src/types.js';
import { closeProfileStores } from '../src/browser/session/ProfileLifecycle.js';
import { removeDir } from './fixtures/removeDir.js';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function desktopConfig(root: string, extra: Partial<AppConfig> = {}): AppConfig {
  const base = loadConfig('desktop', { form: './config/electron.json', quiet: true });
  return {
    ...base,
    ...extra,
    mode: 'desktop',
    settingsFile: join(root, 'electron-settings.json'),
    server: { ...base.server, host: '127.0.0.1', port: 9510, ...(extra.server ?? {}) },
    browser: {
      ...base.browser,
      userDataDir: join(root, 'user-data'),
      headless: true,
      openHomeOnStartup: false,
      restoreWorkspace: false,
      settleMs: 0,
      ...(extra.browser ?? {}),
    },
    audit: { ...base.audit, directory: join(root, 'audit'), captureScreenshots: false, ...(extra.audit ?? {}) },
    profiles: { ...(extra.profiles ?? {}) },
  };
}

test('#90 engine policy & engineState: fresh default=auto, legacy Electron preserved, zero self-pollution, local UI exempt', t => {
  const root = makeTempDir('wm-90-policy-');
  t.after(() => removeDir(root));

  // 1. Fresh desktop profile defaults to 'auto'
  const cfg = desktopConfig(root, {
    profiles: {
      fresh: { label: 'Fresh' },
      legacy: { label: 'Legacy Electron' },
      pinned: { label: 'Pinned Chrome', engine: 'chrome' },
    },
  });
  assert.equal(resolveEnginePolicy(cfg, DEFAULT_PROFILE, 'https://mail.google.com'), 'auto');
  assert.equal(resolveEnginePolicy(cfg, 'fresh', 'https://mail.google.com'), 'auto');

  // 2. Waymark local loopback UI URLs ALWAYS resolve to 'electron' (even for explicit chrome profiles)
  for (const uiUrl of [
    'http://127.0.0.1:9510/home',
    'http://127.0.0.1:9510/home#/settings',
    'http://127.0.0.1:9510/audit',
    'http://127.0.0.1:9510/agents',
    'http://127.0.0.1:9510/insights',
    'http://127.0.0.1:9510/copilot/4?waymark-mirror=1',
    'http://localhost:9510/home',
  ]) {
    assert.equal(isWaymarkLocalUiUrl(uiUrl, cfg.server), true, uiUrl);
    assert.equal(resolveEnginePolicy(cfg, DEFAULT_PROFILE, uiUrl), 'electron', uiUrl);
    assert.equal(resolveEnginePolicy(cfg, 'pinned', uiUrl), 'electron', uiUrl);
  }
  // A non-Waymark loopback test fixture on another port must NOT be treated as Waymark local UI
  assert.equal(isWaymarkLocalUiUrl('http://127.0.0.1:45555/login', cfg.server), false);
  assert.equal(resolveEnginePolicy(cfg, 'fresh', 'http://127.0.0.1:45555/login'), 'auto');

  // 3. Legacy Electron browsing data keeps 'electron' and locks engine-mode.json
  const legacyDir = profileDataDir(cfg, 'legacy');
  mkdirSync(join(legacyDir, 'Network'), { recursive: true });
  writeFileSync(join(legacyDir, 'Network', 'Cookies'), 'SQLite format 3\0legacy-cookie-rows');
  assert.equal(hasLegacyElectronBrowsingData(legacyDir), true);
  assert.equal(resolveEnginePolicy(cfg, 'legacy', 'https://example.com'), 'electron');
  const legacyLock = prepareProfileEngineMode(cfg, 'legacy');
  assert.equal(legacyLock?.engine, 'electron');
  assert.equal(legacyLock?.reason, 'legacy-electron-data');
  assert.equal(readEngineMode(legacyDir)?.engine, 'electron');

  // 4. Anti-self-pollution regression: fresh install locks 'auto' at startup, then shell writes
  // /home uiSession caches, HTTP cache, empty session cookie file, and uncompacted leveldb log;
  // second startup MUST STILL resolve to 'auto'!
  const defaultDir = profileDataDir(cfg, DEFAULT_PROFILE);
  const firstLock = prepareProfileEngineMode(cfg, DEFAULT_PROFILE);
  assert.equal(firstLock?.engine, 'auto');
  assert.equal(firstLock?.reason, 'fresh-profile');
  assert.ok(existsSync(join(defaultDir, ENGINE_MODE_FILE)));

  // Simulate Electron shell /home caches & skeleton files written during run 1
  mkdirSync(join(defaultDir, 'Partitions', 'waymark-ui', 'Cache', 'Cache_Data'), { recursive: true });
  writeFileSync(join(defaultDir, 'Partitions', 'waymark-ui', 'Cache', 'Cache_Data', 'f_0001'), 'home-html-cache');
  mkdirSync(join(defaultDir, 'Cache', 'Cache_Data'), { recursive: true });
  writeFileSync(join(defaultDir, 'Cache', 'Cache_Data', 'f_0001'), 'cache-bytes');
  mkdirSync(join(defaultDir, 'Local Storage', 'leveldb'), { recursive: true });
  writeFileSync(join(defaultDir, 'Local Storage', 'leveldb', '000003.log'), 'skeleton-log');
  writeFileSync(join(defaultDir, 'waymark-session-cookies.json'), JSON.stringify({ savedAt: Date.now(), cookies: [] }));

  // Even without the lock file, those skeleton/cache artifacts must NOT count as legacy browsing data
  assert.equal(hasLegacyElectronBrowsingData(defaultDir), false);
  // Second startup reads the lock file and stays 'auto' even if Network/Cookies skeleton later existed
  const secondLock = decideEngineMode(defaultDir, { persist: false });
  assert.equal(secondLock.engine, 'auto');
  assert.equal(resolveEnginePolicy(cfg, DEFAULT_PROFILE, 'https://accounts.google.com'), 'auto');

  // 5. Explicit browser.engine: 'electron' still forces Electron everywhere (except explicit per-profile override)
  const forcedElectron = desktopConfig(root, { browser: { ...cfg.browser, engine: 'electron' }, profiles: { fresh: {} } });
  assert.equal(resolveEnginePolicy(forcedElectron, DEFAULT_PROFILE, 'https://accounts.google.com'), 'electron');
  assert.equal(resolveEnginePolicy(forcedElectron, 'fresh', 'https://accounts.google.com'), 'electron');
});

test('#90 dark pit 1 & 4: usesElectron resolves external binaries, personaApplier gate skips non-Electron/uiSession, and external OAuth popups claim via page.opener()', async () => {
  const root = makeTempDir('wm-90-persona-');
  try {
    const cfg = desktopConfig(root, { profiles: { forced: { engine: 'electron' } } });
    // With Chrome installed: default 'auto' resolves to 'chrome' -> usesElectron === false
    assert.equal(resolveDesktopEffectiveEngine(cfg, DEFAULT_PROFILE, k => (k === 'chrome' ? 'C:/chrome.exe' : undefined)), 'chrome');
    assert.equal(resolveDesktopUsesElectron(cfg, DEFAULT_PROFILE, k => (k === 'chrome' ? 'C:/chrome.exe' : undefined)), false);
    // With only Edge installed: default 'auto' falls back to 'edge' -> usesElectron === false
    assert.equal(resolveDesktopEffectiveEngine(cfg, DEFAULT_PROFILE, k => (k === 'edge' ? 'C:/msedge.exe' : undefined)), 'edge');
    assert.equal(resolveDesktopUsesElectron(cfg, DEFAULT_PROFILE, k => (k === 'edge' ? 'C:/msedge.exe' : undefined)), false);
    // With no external engine installed: falls back to Electron -> usesElectron === true
    assert.equal(resolveDesktopEffectiveEngine(cfg, DEFAULT_PROFILE, () => undefined), 'electron');
    assert.equal(resolveDesktopUsesElectron(cfg, DEFAULT_PROFILE, () => undefined), true);
    // Explicit Electron profile always uses Electron
    assert.equal(resolveDesktopUsesElectron(cfg, 'forced', k => (k === 'chrome' ? 'C:/chrome.exe' : undefined)), true);

    // PersonaApplier adoption gate prevents white-screen deadlock for non-Electron & uiSession views
    assert.equal(shouldAdoptElectronPersona({ contentsType: 'window', isUiSession: false, profile: DEFAULT_PROFILE, usesElectron: () => false }), false);
    assert.equal(shouldAdoptElectronPersona({ contentsType: 'window', isUiSession: true, profile: DEFAULT_PROFILE, usesElectron: () => true }), false);
    assert.equal(shouldAdoptElectronPersona({ contentsType: 'remote', isUiSession: false, profile: DEFAULT_PROFILE, usesElectron: () => true }), false);
    assert.equal(shouldAdoptElectronPersona({ contentsType: 'window', isUiSession: false, profile: DEFAULT_PROFILE, usesElectron: () => true }), true);
    // Verify personaApplier.ts and sessionProxy.ts actually delegate to these gates
    assert.match(readFileSync('src/app/personaApplier.ts', 'utf8'), /shouldAdoptElectronPersona/);
    assert.match(readFileSync('src/app/sessionProxy.ts', 'utf8'), /resolveDesktopUsesElectron/);

    // Dark pit 4: external Chrome OAuth popup has no Electron webContents, claims via page.opener() === source
    const sourcePage = { opener: async () => null } as unknown as Page;
    const otherPage = { opener: async () => null } as unknown as Page;
    const oauthPopup = { opener: async () => sourcePage } as unknown as Page;
    const foreignPopup = { opener: async () => otherPage } as unknown as Page;
    const deps = {
      externalEngine: () => 'chrome',
      webContentsOf: async () => undefined,
      ownerOf: async () => 'agent' as const,
      openerOf: async () => undefined,
    };
    assert.equal(await canClaimDesktopPopup(oauthPopup, sourcePage, deps), true);
    assert.equal(await canClaimDesktopPopup(foreignPopup, sourcePage, deps), false);
  } finally {
    removeDir(root);
  }
});

test('#90 dark pit 3: ProfileTabRouter proxies mirror navigation/history to external Chrome without destroying /copilot view', async () => {
  const root = makeTempDir('wm-90-router-');
  try {
    const cfg = desktopConfig(root, { profiles: { work: { label: 'Work', engine: 'chrome' } } });
    const navCalls: Array<[number, string, string | undefined]> = [];
    const openedExternal: Array<[string, string | undefined]> = [];
    let viewLoadUrls = 0;
    let viewReloads = 0;
    let closedTabs: number[] = [];

    const tabs = new Map<number, RoutedTabState>();
    const fakeView = () => ({
      webContents: {
        isDestroyed: () => false,
        getURL: () => 'http://127.0.0.1:9510/copilot/7?waymark-mirror=1',
        getTitle: () => '协同视图 · Tab 7',
        getZoomFactor: () => 1,
        navigationHistory: { canGoBack: () => false, canGoForward: () => false, goBack: () => { viewReloads++; }, goForward: () => { viewReloads++; } },
        loadURL: async () => { viewLoadUrls++; },
        reload: () => { viewReloads++; },
        stop: () => undefined,
      },
    }) as any;

    tabs.set(101, {
      view: fakeView(), profile: 'work', mirrorPageId: 7, isUiSession: true,
      cachedUrl: 'https://initial.test/', cachedTitle: 'Initial', canGoBack: false, canGoForward: false, loading: false, zoom: 100,
    });
    tabs.set(102, {
      view: fakeView(), profile: DEFAULT_PROFILE, isUiSession: true,
      cachedUrl: 'http://127.0.0.1:9510/home', cachedTitle: 'Waymark', canGoBack: false, canGoForward: false, loading: false, zoom: 100,
    });

    const fakeRuntime = {
      navigateAction: async (pageId: number, action: string, url?: string) => { navCalls.push([pageId, action, url]); },
      tabs: async (_action: string, _ref: unknown, url?: string, opts?: { profile?: string }) => {
        openedExternal.push([url ?? '', opts?.profile]);
        return { id: 8 };
      },
      shellTabOf: () => 201,
      bindMirror: () => undefined,
      pageLocation: () => ({ title: 'Google Accounts' }),
    } as any;

    const router = new ProfileTabRouter({
      config: cfg,
      apiBase: 'http://127.0.0.1:9510',
      homeUrl: 'http://127.0.0.1:9510/home',
      tabs,
      runtime: () => fakeRuntime,
      sessionMgr: { effectiveEngine: () => 'chrome', profileSession: () => { throw new Error('must not touch Electron session'); } } as any,
      focusFollowsAgent: () => false,
      hasActiveTab: () => true,
      createNativeTab: () => 300,
      loadDirect: async () => { viewLoadUrls++; },
      activate: () => undefined,
      closeTab: id => { closedTabs.push(id); },
      setOwner: () => undefined,
      publish: () => undefined,
    });

    // Mirror tab omnibox navigation & history forward to Chrome pageId 7
    await router.navigateTab(101, 'accounts.google.com/signin');
    await router.historyTab(101, 'back');
    await router.historyTab(101, 'forward');
    await router.historyTab(101, 'reload');
    assert.deepEqual(navCalls, [
      [7, 'url', 'https://accounts.google.com/signin'],
      [7, 'back', undefined],
      [7, 'forward', undefined],
      [7, 'reload', undefined],
    ]);
    assert.equal(viewLoadUrls, 0, 'mirror WebContentsView must never be overwritten by loadURL');
    assert.equal(viewReloads, 0, 'mirror history must never act on the Electron /copilot shell view');

    // Typing a web URL from /home (uiSession) opens external Chrome and replaces /home
    await router.navigateTab(102, 'https://gmail.com');
    assert.deepEqual(openedExternal, [['https://gmail.com', DEFAULT_PROFILE]]);
    assert.deepEqual(closedTabs, [102]);
  } finally {
    removeDir(root);
  }
});

test('#90 dark pit 5 & #92: jarFor & CookieAuthService route external Chrome cookies, and ProfileUpdate supports create/edit/delete/migrate dryRun', async t => {
  const root = makeTempDir('wm-90-92-lifecycle-');
  t.after(() => { closeProfileStores(); removeDir(root); });
  const cfg = desktopConfig(root, {
    profiles: {
      'legacy-a': { label: 'Legacy A', engine: 'electron' },
      'chrome-b': { label: 'Chrome B', engine: 'chrome' },
    },
  });
  writeFileSync(cfg.settingsFile, JSON.stringify({ profiles: cfg.profiles }, null, 2));

  // Seed legacy Electron session cookie snapshot for legacy-a
  const legacyDir = profileDataDir(cfg, 'legacy-a');
  mkdirSync(legacyDir, { recursive: true });
  writeFileSync(join(legacyDir, 'waymark-session-cookies.json'), JSON.stringify({
    savedAt: Date.now(),
    cookies: [
      { name: 'sid', value: 'secret-1', domain: '.example.com', path: '/', secure: true, httpOnly: true, sameSite: 'lax' },
      { name: 'local', value: 'ignore', domain: '127.0.0.1', path: '/', secure: false, httpOnly: false, sameSite: 'lax' },
    ],
  }));

  // 1. Cookie jar isolation between default (external chrome), chrome-b, and Electron context
  const chromeDefaultJar = {
    cookies: async () => [{ name: 'user_session', value: 'chrome-val', domain: '.github.com', path: '/', expires: -1, httpOnly: true, secure: true }],
    addCookies: async () => undefined,
    clearCookies: async () => undefined,
  };
  const chromeBJar = {
    cookies: async () => [{ name: 'b_session', value: 'b-val', domain: '.other.test', path: '/', expires: -1, httpOnly: true, secure: true }],
    addCookies: async () => undefined,
    clearCookies: async () => undefined,
  };
  const electronDefaultJar = {
    cookies: async () => [],
    addCookies: async () => undefined,
    clearCookies: async () => undefined,
  };
  const migratedTargetCookies: any[] = [];
  const legacyTargetChromeJar = {
    cookies: async () => migratedTargetCookies,
    addCookies: async (list: any[]) => { migratedTargetCookies.push(...list); },
    clearCookies: async () => undefined,
  };

  let fetchedViaElectron = false;
  const fakePages = new Map<number, Page>();
  const fakePageProfiles = new Map<number, string>();
  const state = {
    config: cfg,
    tabOwnership: new Map(),
    helperPages: new WeakSet<Page>(),
    pages: fakePages,
    pageProfiles: fakePageProfiles,
    parked: new Map(),
    updatingProfiles: new Set<string>(),
    openingProfiles: new Map<string, number>(),
    profileContexts: new Map(),
    authProbes: new Map(),
    context: electronDefaultJar as unknown as BrowserContext,
    driver: {
      context: electronDefaultJar as unknown as BrowserContext,
      reconfigureProfile: async () => undefined,
    },
    externalEngines: {
      chooseExternal: (profile: string) => (profile === 'legacy-a' && cfg.profiles?.['legacy-a']?.engine === 'electron' ? undefined : 'chrome'),
      contextIfOpen: (profile: string) => (
        profile === DEFAULT_PROFILE ? chromeDefaultJar
          : profile === 'chrome-b' ? chromeBJar
            : profile === 'legacy-a' && cfg.profiles?.['legacy-a']?.engine === 'chrome' ? legacyTargetChromeJar
              : undefined
      ),
      openPage: async () => ({ context: () => legacyTargetChromeJar }),
      activeState: () => ({ running: false, openTabs: 0 }),
      closeProfile: async () => undefined,
    },
    ops: {
      launch: async () => undefined,
      contextFor: async () => electronDefaultJar as unknown as BrowserContext,
      register: () => 1,
    },
    assertNotPaused() {},
    fetchFor: () => async () => { fetchedViaElectron = true; return new Response(); },
    guard: () => undefined,
    audit: { record: () => undefined },
    jarFor(profile: string) { return resolveProfileCookieJar(this as any, profile); },
  } as unknown as RuntimeState;

  // resolveProfileCookieJar picks Chrome jar for default & chrome-b (never Electron context!)
  assert.equal((await resolveProfileCookieJar(state as any, DEFAULT_PROFILE)), chromeDefaultJar as any);
  assert.equal((await resolveProfileCookieJar(state as any, 'chrome-b')), chromeBJar as any);

  // CookieAuthService.authStatus reads Chrome cookies for default and skips Electron browserFetch
  const authService = new CookieAuthService(state);
  const status = await authService.authStatus({ mode: 'cookies', sites: ['github.com'] });
  assert.equal(fetchedViaElectron, false);
  assert.equal(status.sites[0].state, 'logged_in', 'authStatus must read default profile cookies from Chrome jar');

  // 2. ProfileUpdate: create, metadata-only edit without killing active tabs, engine hot-update, delete protection
  const created = await updateProfile(state, 'ops-1', { label: 'Ops One', color: '#2f9e44', engine: 'chrome' });
  assert.equal(created.configured, true);
  assert.equal(created.recycled, false);

  // Attach an active tab to ops-1: metadata-only edit (label/color) MUST NOT kill active tab
  fakePages.set(99, { isClosed: () => false } as unknown as Page);
  fakePageProfiles.set(99, 'ops-1');
  const edited = await updateProfile(state, 'ops-1', { label: 'Ops Renamed', color: '#1c7ed6' });
  assert.equal(edited.recycled, false);
  assert.equal(edited.closed, 0);

  // Active tab blocks deleteProfile; default also blocked
  await assert.rejects(() => deleteProfile(state, DEFAULT_PROFILE), /cannot be deleted/i);
  await assert.rejects(() => deleteProfile(state, 'ops-1'), /Close open tabs/i);
  fakePages.clear();
  fakePageProfiles.clear();
  const deleted = await deleteProfile(state, 'ops-1');
  assert.equal(deleted.deleted, true);
  assert.equal(JSON.parse(readFileSync(cfg.settingsFile, 'utf8')).profiles['ops-1'], undefined);

  // 3. migrateProfileEngine dryRun preview & confirmed migration
  const preview = await migrateProfileEngine(state, 'legacy-a', { dryRun: true });
  assert.equal(preview.dryRun, true);
  assert.equal(preview.cookieCount, 1);
  assert.deepEqual(preview.domains, ['example.com']);
  assert.equal(cfg.profiles?.['legacy-a']?.engine, 'electron', 'dryRun must not mutate config');
  assert.equal(readEngineMode(legacyDir), undefined, 'dryRun must not write engine-mode.json');

  const migrated = await migrateProfileEngine(state, 'legacy-a', { dryRun: false, targetEngine: 'chrome' });
  assert.equal(migrated.migrated, true);
  assert.equal(migrated.imported, 1);
  assert.equal(migratedTargetCookies.length, 1);
  assert.equal(migratedTargetCookies[0].name, 'sid');
  assert.equal(readEngineMode(legacyDir)?.engine, 'auto');
  assert.equal(readEngineMode(legacyDir)?.reason, 'explicit-migration');
  assert.equal(JSON.parse(readFileSync(cfg.settingsFile, 'utf8')).profiles['legacy-a'].engine, 'chrome');
});

test('#90 real Chrome/Edge multi-profile isolation (g-a vs g-b), distinct engine-chrome dirs, and human-input audit ledger + Server ambientMouse', { timeout: 90_000 }, async t => {
  const hasChrome = Boolean(findEngineExecutable('chrome'));
  const hasEdge = Boolean(findEngineExecutable('edge'));
  if (!hasChrome && !hasEdge) { t.skip('No real Chrome or Edge binary installed on host'); return; }
  const expectedEngine = hasChrome ? 'chrome' : 'edge';

  const root = makeTempDir('wm-90-real-isolation-');
  const fixture: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/set') {
      const acct = url.searchParams.get('acct') ?? 'none';
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'set-cookie': `acct=${encodeURIComponent(acct)}; Path=/; SameSite=Lax`,
      });
      res.end(`<!doctype html><html><head><title>Account ${acct}</title></head><body>
        <script>localStorage.setItem('acct', ${JSON.stringify(acct)});</script>
        <input id="note" aria-label="Note input" type="text" placeholder="Type note">
        <button id="save" onclick="document.getElementById('out').textContent='saved:' + document.getElementById('note').value">Save Note</button>
        <div id="out">acct=${acct}</div>
      </body></html>`);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>Check</title></head><body>
      <div id="cookie-hdr">${req.headers.cookie ?? ''}</div>
      <div id="ls"></div>
      <script>document.getElementById('ls').textContent = localStorage.getItem('acct') || 'empty';</script>
    </body></html>`);
  });
  await new Promise<void>(resolve => fixture.listen(0, '127.0.0.1', () => resolve()));
  const fixturePort = (fixture.address() as { port: number }).port;
  const site = `http://127.0.0.1:${fixturePort}`;

  const cfg = desktopConfig(root, {
    mode: 'desktop',
    profiles: { 'g-a': { label: 'Google A' }, 'g-b': { label: 'Google B' } },
    browser: {
      ...loadConfig('desktop', { form: './config/electron.json', quiet: true }).browser,
      userDataDir: join(root, 'user-data'),
      headless: true,
      openHomeOnStartup: false,
      restoreWorkspace: false,
      settleMs: 0,
      ambientMouse: { enabled: true, minPauseMs: 5000, maxPauseMs: 8000, marginPx: 16 },
    },
  });
  const audit = new AuditLog(join(root, 'audit'));
  const runtime = new BrowserRuntime(cfg, audit, createLocalCapabilities(cfg));
  t.after(async () => {
    await runtime.close().catch(() => undefined);
    await new Promise<void>(resolve => fixture.close(() => resolve()));
    try { removeDir(root); } catch { /* transient Windows handle */ }
  });

  // Open g-a and g-b with NO explicit engine — default 'auto' must choose real Chrome/Edge
  const tabA = await runtime.tabs('new', undefined, `${site}/set?acct=alpha`, { profile: 'g-a' }) as { id: number; engine?: string };
  const tabB = await runtime.tabs('new', undefined, `${site}/set?acct=beta`, { profile: 'g-b' }) as { id: number; engine?: string };
  assert.equal(tabA.engine, expectedEngine, 'g-a must default to real Chrome/Edge');
  assert.equal(tabB.engine, expectedEngine, 'g-b must default to real Chrome/Edge');

  // Verify Server/headless runtime with external Chrome activated ambientMouse (Dark Pit 7)
  assert.equal(runtime.getAmbientMouseState().enabled, true, 'ambientMouse must be active on external Chrome');

  // Verify separate on-disk engine user-data directories exist
  const dirA = join(profileDataDir(cfg, 'g-a'), `engine-${expectedEngine}`);
  const dirB = join(profileDataDir(cfg, 'g-b'), `engine-${expectedEngine}`);
  assert.notEqual(dirA, dirB);
  assert.ok(existsSync(dirA), `expected ${dirA}`);
  assert.ok(existsSync(dirB), `expected ${dirB}`);

  // Cross-check cookies & localStorage isolation between g-a and g-b
  await runtime.navigateAction(tabA.id, 'url', `${site}/check`);
  await runtime.navigateAction(tabB.id, 'url', `${site}/check`);
  const readA = await runtime.read(tabA.id) as { text: string };
  const readB = await runtime.read(tabB.id) as { text: string };
  assert.match(readA.text, /acct=alpha/);
  assert.doesNotMatch(readA.text, /beta/);
  assert.match(readB.text, /acct=beta/);
  assert.doesNotMatch(readB.text, /alpha/);

  // Cookie export per profile must also be isolated
  const exportedA = await runtime.cookies('export', { profile: 'g-a' }) as { cookies: Array<{ name: string; value: string }> };
  const exportedB = await runtime.cookies('export', { profile: 'g-b' }) as { cookies: Array<{ name: string; value: string }> };
  assert.equal(exportedA.cookies.find(c => c.name === 'acct')?.value, 'alpha');
  assert.equal(exportedB.cookies.find(c => c.name === 'acct')?.value, 'beta');

  // Human-like keyboard & Bezier pointer active on real Chrome page and recorded in audit ledger
  await runtime.navigateAction(tabA.id, 'url', `${site}/set?acct=alpha`);
  const snap = await runtime.snapshot(tabA.id) as { refs: Record<string, { ref: string; name?: string; role?: string }> };
  const refs = Object.values(snap.refs);
  const inputRef = refs.find(r => r.name?.includes('Note input') || r.role === 'textbox')!.ref;
  const btnRef = refs.find(r => r.name?.includes('Save Note') || r.role === 'button')!.ref;
  await runtime.act({ page: tabA.id, kind: 'type', ref: inputRef, value: 'hi-90' });
  await runtime.act({ page: tabA.id, kind: 'click', ref: btnRef });
  const afterAct = await runtime.read(tabA.id) as { text: string };
  assert.match(afterAct.text, /saved:hi-90/);

  const events = audit.list(50);
  const typeEvent = events.find(ev => ev.action === 'type' && ev.status === 'success');
  const clickEvent = events.find(ev => ev.action === 'click' && ev.status === 'success');
  assert.ok(typeEvent?.capabilities?.some(c => c.id === 'action.keyboard.human'), `expected action.keyboard.human in ${JSON.stringify(typeEvent?.capabilities)}`);
  assert.ok(clickEvent?.capabilities?.some(c => c.id === 'action.pointer.bezier'), `expected action.pointer.bezier in ${JSON.stringify(clickEvent?.capabilities)}`);
});
