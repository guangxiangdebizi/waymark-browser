import assert from 'node:assert/strict';
import test from 'node:test';
import { ProfileTabRouter, type RoutedTabState } from '../src/app/profileRouter.js';
import { currentActor, LOCAL_UI_ACTOR } from '../src/audit/Actor.js';
import type { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { loadConfig } from '../src/config.js';
import { WaymarkError } from '../src/errors.js';

const home = 'http://127.0.0.1:9510/home';
const url = 'https://example.test/unreachable';
const tab = (mirrorPageId?: number): RoutedTabState => ({
  view: { webContents: { isDestroyed: () => false } } as RoutedTabState['view'],
  isUiSession: true, profile: 'default', mirrorPageId, cachedUrl: mirrorPageId ? 'chrome-error://chromewebdata/' : home,
  cachedTitle: '', canGoBack: false, canGoForward: false, zoom: 100, loading: false
});

function setup(open: (url: string) => Promise<unknown>) {
  const config = loadConfig('desktop', { form: './config/electron.json', quiet: true });
  config.browser.engine = 'edge';
  const tabs = new Map([[1, tab()], [2, tab(22)], [3, tab(33)]]);
  let active = 1;
  const visits: Array<[number, string, string]> = [];
  const runtime = {
    tabs: (_: string, __: unknown, url: string) => open(url),
    shellTabOf: (page: number) => [...tabs].find(([, state]) => state.mirrorPageId === page)?.[0],
    navigateAction: async (page: number, action: string, url: string) => { visits.push([page, action, url]); }
  } as unknown as BrowserRuntime;
  const router = new ProfileTabRouter({
    config, apiBase: 'http://127.0.0.1:9510', homeUrl: home, tabs, runtime: () => runtime,
    sessionMgr: { effectiveEngine: () => 'edge', profileSession: () => assert.fail('wrong engine') },
    hasActiveTab: () => true, isActive: id => id === active, focusFollowsAgent: () => false,
    createNativeTab: () => assert.fail('duplicate shell tab'), loadDirect: () => assert.fail('wrong route'),
    activate: id => { active = id; }, closeTab: id => { tabs.delete(id); }, setOwner() {}, publish() {}
  });
  return { router, tabs, visits, active: () => active, switchTo: (id: number) => { active = id; } };
}

test('#426 a rejected launch leaves a retry on Home, without leaking the error message', async () => {
  let starts = 0;
  const { router, tabs, active } = setup(async () => {
    if (++starts === 1) throw new WaymarkError('BROWSER_DEGRADED', 'sensitive path', { reason: 'external_browser_exited', exitCode: 0 });
    return { id: 22 };
  });
  await Promise.all([router.navigateTab(1, url), router.navigateTab(1, url)]);
  assert.equal(starts, 1);
  assert.equal(active(), 1);
  assert.equal(tabs.get(1)?.cachedUrl, home);
  assert.deepEqual(tabs.get(1)?.addressFailure, { address: url, code: 'ENGINE_EXITED' });
  await router.historyTab(1, 'reload');
  assert.equal(starts, 2);
  assert.equal(active(), 2);
  assert.equal(tabs.has(1), false);
});

test('#426 a denial cannot select another page even if the error names it', async () => {
  const { router, tabs, active } = setup(async () => {
    throw new WaymarkError('ACCESS_DENIED', 'secret', { page: 33 });
  });
  await router.navigateTab(1, url);
  assert.equal(active(), 1);
  assert.deepEqual(tabs.get(1)?.addressFailure, { address: url, code: 'ACCESS_DENIED' });
  assert.equal(tabs.get(3)?.addressFailure, undefined);
});

test('#426 conflicting page identities are not authority to adopt a tab', async () => {
  const { router, tabs, active } = setup(async () => {
    currentActor()!.pageUsed = 22;
    throw new WaymarkError('NAVIGATION_FAILED', 'failed', { page: 33 });
  });
  await router.navigateTab(1, url);
  assert.equal(active(), 1);
  assert.ok(tabs.get(1)?.addressFailure);
  assert.equal(tabs.get(3)?.addressFailure, undefined);
});

test('#426 concurrent failures stay with their request; a retry uses the live mirror', async () => {
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  const { router, tabs, active, visits } = setup(async address => {
    const page = address === url ? 22 : 33;
    assert.notEqual(currentActor(), LOCAL_UI_ACTOR);
    currentActor()!.pageUsed = page;
    if (page === 22) await slow;
    throw new WaymarkError('NAVIGATION_FAILED', 'refused', { page });
  });
  const first = router.navigateTab(1, url);
  assert.equal(await router.openUserTab(url + '/other', undefined, true), 3);
  assert.equal(active(), 1);
  release();
  await first;
  assert.equal(active(), 2);
  assert.equal(tabs.has(1), false);
  assert.equal(tabs.get(2)?.addressFailure?.address, url);
  assert.equal(tabs.get(3)?.addressFailure?.address, url + '/other');
  await router.historyTab(2, 'reload');
  assert.deepEqual(visits, [[22, 'url', url]]);
  assert.equal(tabs.get(2)?.addressFailure, undefined);
});

test('#426 an error arriving after a switch does not steal focus', async () => {
  const { router, switchTo, active } = setup(async () => {
    currentActor()!.pageUsed = 22;
    throw new WaymarkError('TIMEOUT', 'timeout', { page: 22 });
  });
  const navigation = router.navigateTab(1, url);
  switchTo(3);
  await navigation;
  assert.equal(active(), 3);
});

for (const fails of [false, true]) {
  test(`#426 A-B-A: an old ${fails ? 'error' : 'success'} for A cannot activate its tab or close Home`, async () => {
    const release: Array<() => void> = [];
    const { router, tabs, active } = setup(async () => {
      const page = [22, 33, 44][release.length];
      currentActor()!.pageUsed = page;
      await new Promise<void>(resolve => release.push(resolve));
      if (fails && page === 22) throw new WaymarkError('NAVIGATION_FAILED', 'refused', { page });
      return { id: page };
    });
    tabs.set(4, tab(44));
    const first = router.navigateTab(1, url);
    const second = router.navigateTab(1, url + '/other');
    const last = router.navigateTab(1, url);
    release[0](); await first;
    release[1](); await second;
    assert.equal(active(), 1);
    assert.ok(tabs.has(1));
    release[2](); await last;
    assert.equal(active(), 4);
    assert.equal(tabs.has(1), false);
  });
}
