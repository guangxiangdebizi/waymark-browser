import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { prepareLayout } from '../input/phone.js';
import type { BrowserContext, Page } from 'playwright-core';
import { usage } from '../../errors.js';
import { SYSTEM_ACTOR, type Actor } from '../../audit/Actor.js';
import { syncGateOf } from '../../core/syncPorts.js';
import { hygieneSettings } from '../../core/options.js';
import { trimCaches } from '../../core/state/profileCaches.js';
import type { TabOwnership } from '../../core/taskPorts.js';
import { DEFAULT_PROFILE, isAnonymousProfile, profileDataDir } from '../../profiles.js';
import type { LazyTabState } from '../WorkspaceStore.js';
import type { ParkedTab, RuntimeState } from '../session/RuntimeState.js';
import { assertUnleased, hasUnsavedInput, leased, parkableTabs, tabLease, type LeaseOptions } from './leases.js';
import { personAt } from './PersonWindow.js';
import { keepCookies, lastCookies, noteCookies, restoreCookies } from './parkedCookies.js';

/** A tab to bring back without loading it yet: it keeps its id, profile and opener and loads on its next use. */
export interface LazyTabRecord extends LazyTabState { opener?: Actor; ownership?: TabOwnership }

/** Give a page the id it had before (a reconnect or restart re-created it), whatever id the 'page' event gave it. */
export function adoptPage(s: RuntimeState, page: Page, desired: number): number {
  const current = s.ids.get(page);
  if (current === desired && s.pages.get(desired) === page) return desired;
  if (current !== undefined) {
    if (s.pages.get(current) === page) s.ops.unregister(current, null);
    s.ids.delete(page);
  }
  return s.ops.register(page, desired);
}

/**
 * The startup blank of a server browser (a named profile's, the default profile's, or a shard's) that no tab has yet,
 * out of the helper quarantine (ConnectionManager.quarantineStartupPages) synchronously: the caller registers it before its next await, so two concurrent opens
 * on one profile never both take it and never leave an orphan blank beside it. A stale id left by hideStartupTabs
 * (unregister keeps s.ids) is dropped so the page registers anew.
 */
export function claimStartupPage(s: RuntimeState, pages: Page[], profile: string): Page | undefined {
  if (profile === DEFAULT_PROFILE && s.driver) return undefined;
  const unused = pages.find(item => (s.helperPages.has(item) || !s.ids.has(item)) && (!item.url() || item.url() === 'about:blank') && !item.isClosed());
  if (!unused) return undefined;
  s.helperPages.delete(unused);
  const stale = s.ids.get(unused);
  if (stale !== undefined && s.pages.get(stale) !== unused) s.ids.delete(unused);
  return unused;
}

/** Resolve the route at use time. A parked id never needs a placeholder in another engine. */
export async function allocateTab(s: RuntimeState, profile: string, url: string, reserved?: number, still?: () => void) {
  // A call for a profile being parked for memory waits and then opens it again: it must not see the parking at all.
  const ending = parking.get(s)?.get(profile);
  if (ending) await ending;
  if (s.updatingProfiles.has(profile)) throw usage('The profile is changing routes. Retry when ready.');
  s.openingProfiles.set(profile, (s.openingProfiles.get(profile) ?? 0) + 1);
  s.creatingTabs++;
  try {
    let page: Page;
    const engine = s.externalEngines.chooseExternal(profile, url, Boolean(s.driver));
    if (engine) {
      page = await s.externalEngines.openPage(profile, engine, p => { s.ops.register(p); }, url, {
        still,
        // Standing in line creates nothing: who waits for new tabs to appear must not wait for this one (#223).
        queued: () => { s.creatingTabs--; return () => { s.creatingTabs++; }; }
      });
      await restoreCookies(s.config, profile, page.context());
      if (s.config.browser.ambientMouse.enabled) s.ambient.start();
    } else if (s.pageFactory) {
      page = await s.pageFactory(url, profile);
    } else {
      const context = await s.ops.contextFor(profile);
      await restoreCookies(s.config, profile, context);
      page = claimStartupPage(s, context.pages(), profile) ?? await context.newPage();
      if (s.config.browser.ambientMouse.enabled) s.ambient.start();
    }
    const id = reserved !== undefined ? adoptPage(s, page, reserved) : s.ops.register(page);
    if (profile !== DEFAULT_PROFILE) s.pageProfiles.set(id, profile);
    await prepareLayout(s, page, profile);
    s.reportedTabs.add(id);
    return { page, id };
  } finally {
    s.creatingTabs--;
    const n = s.openingProfiles.get(profile)! - 1;
    if (n) s.openingProfiles.set(profile, n);
    else s.openingProfiles.delete(profile);
  }
}

/** Re-create tabs as lazy tabs (about:blank until used): after a shard restart, or when a parked profile is used again. */
export async function adoptLazyTabs(s: RuntimeState, records: LazyTabRecord[]): Promise<number[]> {
  const adopted: number[] = [];
  for (const record of records) {
    if (s.alive(record.id)) { adopted.push(record.id); continue; }
    const profile = record.profile ?? DEFAULT_PROFILE;
    const { id, page } = await allocateTab(s, profile, record.url, record.id);
    s.titles.set(id, record.title);
    if (record.opener) s.openers.set(id, record.opener);
    else if (record.openedBy) s.openers.set(id, { ...record.openedBy, source: 'declared', transport: 'internal', isolation: 'shared-stateless' });
    if (record.ownership) { s.tabOwnership.set(id, { ...record.ownership, lastUsed: Date.now() }); s.onTaskTabChange?.(id, 'updated'); }
    s.lazyTabs.set(id, { id, url: record.url, title: record.title, profile: record.profile, openedBy: record.openedBy });
    try { await s.tabOpenedHook?.(id, s.openers.get(id), page); } catch { /* shell badge binding */ }
    adopted.push(id);
  }
  return adopted;
}

function hasDefaultExternal(s: RuntimeState): boolean {
  if (s.externalEngines.contextIfOpen(DEFAULT_PROFILE)) return true;
  for (const [id, page] of s.pages) {
    if (!page.isClosed() && (s.pageProfiles.get(id) ?? DEFAULT_PROFILE) === DEFAULT_PROFILE && s.externalEngines.has(page)) return true;
  }
  return false;
}

export interface ParkOptions {
  /** Called right before the first tab is let go; throws when somebody began to use the profile meanwhile. */
  lastCheck?: () => void;
  /** Refuse to close a browser whose cookies could not be read (it may be signed in by session cookies alone). */
  requireCookies?: boolean;
}

/** Profiles being parked right now, for callers that should wait instead of failing (allocateTab). */
const parking = new WeakMap<RuntimeState, Map<string, Promise<unknown>>>();

/** Hold `profile` for `work`: opens of it wait, a second change is refused. */
export async function whileParking<T>(s: RuntimeState, profile: string, work: () => Promise<T>): Promise<T> {
  if (s.updatingProfiles.has(profile) || s.openingProfiles.has(profile)) throw usage('The profile is busy. Retry when idle.');
  const running = parking.get(s) ?? new Map<string, Promise<unknown>>();
  parking.set(s, running);
  s.updatingProfiles.add(profile);
  const job = work();
  running.set(profile, job.catch(() => undefined));
  try { return await job; }
  finally { running.delete(profile); s.updatingProfiles.delete(profile); }
}

async function snapshotCookies(s: RuntimeState, profile: string, context: BrowserContext | undefined, required: boolean): Promise<void> {
  const open = s.externalEngines.contextIfOpen?.(profile) ?? context;
  if (!open || typeof open.cookies !== 'function') return;
  const cookies = await lastCookies(open).catch(error => { if (required) throw error; return undefined; });
  await syncGateOf(s.config)?.lastTab(profile);
  if (!cookies) return;
  noteCookies(open, cookies, true);
  keepCookies(s.config, profile, cookies);
}

/** Tabs that are being closed. When several go at once, each still sees the others open, and yet one of them is the last. */
const leaving = new WeakSet<Page>();

/**
 * The session of Chrome and Edge ends with their last tab, and what a site keeps only for the session goes with it. An AI that tidies up
 * its tabs must not sign the person out, so the cookies are read first, as for a parked profile. An anonymous one is meant to forget.
 * Returns what to call when the tab stays after all.
 */
export async function keepSignInsOfLastTab(s: RuntimeState, id: number, page: Page): Promise<() => void> {
  const stays = () => { leaving.delete(page); };
  // The desktop app's own tabs live in a session that stays (src/app/sessionCookies.ts).
  if (s.driver && !s.externalEngines.has(page)) return stays;
  leaving.add(page);
  const context = page.context(), profile = s.pageProfiles.get(id) ?? DEFAULT_PROFILE;
  if (isAnonymousProfile(s.config, profile) || context.pages().some(other => !leaving.has(other) && !other.isClosed())) return stays;
  const cookies = await lastCookies(context).catch(() => undefined);
  await syncGateOf(s.config)?.lastTab(profile);
  if (!cookies) return stays;
  noteCookies(context, cookies, true);
  keepCookies(s.config, profile, cookies, context);
  return stays;
}

/** Park a profile only while nobody needs its pages: checked before, and again right before the first tab is let go (#100). */
export async function parkUnleasedProfile(s: RuntimeState, profile: string, options: LeaseOptions = {}): Promise<ParkedTab[]> {
  assertUnleased(s, profile, parkableTabs(s, profile), options);
  return await whileParking(s, profile, async () => {
    if (await hasUnsavedInput(s, parkableTabs(s, profile))) throw leased(profile, 'unsaved_input');
    // The whole browser goes, and with it the window that a person may have in front of them.
    for (const id of parkableTabs(s, profile)) if (await personAt(s, id)) throw leased(profile, 'human_tab');
    return await parkProfile(s, profile, {
      requireCookies: true,
      lastCheck: () => {
        for (const id of parkableTabs(s, profile)) {
          const lease = tabLease(s, id, options);
          if (lease) throw leased(profile, lease);
        }
      }
    });
  });
}

/**
 * Stage 2 of hygiene (issue #11): close one named profile's browser context, which ends every renderer, worker and
 * leaked target it holds, and keep its tabs as parked lazy tabs with their ids, owners and addresses. The profile's
 * userData lock is released until the next call that uses one of those tabs (unparkFor) opens the profile again.
 */
export async function parkProfile(s: RuntimeState, profile: string, options: ParkOptions = {}): Promise<ParkedTab[]> {
  const pending = s.profileContexts.get(profile);
  const defaultExternal = profile === DEFAULT_PROFILE && hasDefaultExternal(s);
  if (profile === DEFAULT_PROFILE && !defaultExternal) return [];
  const context = profile === DEFAULT_PROFILE ? undefined : (pending ? await pending : undefined);
  await snapshotCookies(s, profile, context, Boolean(options.requireCookies));
  options.lastCheck?.();
  const parked: ParkedTab[] = [];
  for (const [id, page] of [...s.pages]) {
    if (page.isClosed() || (s.pageProfiles.get(id) ?? DEFAULT_PROFILE) !== profile) continue;
    const isExternal = s.externalEngines.has(page);
    if (profile === DEFAULT_PROFILE && !isExternal) continue;
    if (!isExternal && (!context || page.context() !== context)) continue;
    const lazy = s.lazyTabs.get(id);
    let url = lazy?.url ?? '';
    try { url ||= page.url(); } catch { /* closing */ }
    const title = lazy?.title ?? s.titles.get(id) ?? '';
    const opener = s.openers.get(id);
    const ownership = s.tabOwnership.get(id);
    const openedBy = opener ? { agent: opener.agent, session: opener.session, window: opener.window } : lazy?.openedBy;
    const tab: ParkedTab = { id, url, title, profile, opener, ownership: ownership ? { ...ownership } : undefined, openedBy, wholeContext: true };
    s.parked.set(id, tab);
    parked.push(tab);
    s.ops.unregister(id, null);
  }
  if (profile !== DEFAULT_PROFILE) {
    s.profileContexts.delete(profile);
    await context?.close().catch(() => undefined);
  }
  await s.externalEngines.closeProfile(profile);
  if (hygieneSettings(s.config).trimCacheOnPark) await emptyCaches(s, profile);
  if (profile !== DEFAULT_PROFILE) {
    s.profileLocks.get(profile)?.release();
    s.profileLocks.delete(profile);
  }
  return parked;
}

/** Empty the caches of a profile whose browsers have just closed. The desktop app keeps its own session in the profile's folder, open. */
async function emptyCaches(s: RuntimeState, profile: string): Promise<void> {
  const folder = profileDataDir(s.config, profile);
  const engines = (await readdir(folder).catch(() => [])).filter(name => name.startsWith('engine-')).map(name => join(folder, name));
  let removed = 0;
  for (const place of s.driver || profile === DEFAULT_PROFILE ? engines : [folder, ...engines]) removed += (await trimCaches(place)).removed.length;
  if (removed) s.audit.record({ actor: SYSTEM_ACTOR, action: 'system/reconcile', status: 'info', detail: { stage: 'trim_cache', profile, folders: removed } });
}

/** Bring back the parked tab `pageId` (and in multi-context Server mode, sibling tabs only when the whole context was parked). */
export async function unparkFor(s: RuntimeState, pageId: number | undefined): Promise<void> {
  const running = unparking.get(s) ?? new Map<number, Promise<unknown>>();
  unparking.set(s, running);
  if (pageId !== undefined && running.has(pageId)) { await running.get(pageId); return; }
  const tab = pageId === undefined ? undefined : s.parked.get(pageId);
  if (!tab) return;
  if (tab.notRestored) throw usage(`Tab ${tab.id} was not reloaded because it ${tab.notRestored}. Open a new tab or close this one.`);
  const records = (s.driver || !tab.wholeContext)
    ? [tab]
    : [...s.parked.values()].filter(item => item.profile === tab.profile && item.wholeContext);
  const work = (async () => {
    for (const record of records) {
      await adoptLazyTabs(s, [{ ...record }]);
      s.parked.delete(record.id);
    }
  })();
  for (const record of records) running.set(record.id, work);
  try { await work; } finally { for (const record of records) running.delete(record.id); }
}

/** Tabs being brought back right now, so a second call for one of them waits instead of finding nothing. */
const unparking = new WeakMap<RuntimeState, Map<number, Promise<unknown>>>();

export function waitForAdoption(s: RuntimeState, id: number) {
  return unparking.get(s)?.get(id);
}
