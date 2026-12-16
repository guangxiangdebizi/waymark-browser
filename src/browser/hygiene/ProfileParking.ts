import type { Page } from 'playwright-core';
import { usage } from '../../errors.js';
import type { Actor } from '../../audit/Actor.js';
import type { TabOwnership } from '../../core/taskPorts.js';
import { DEFAULT_PROFILE } from '../../profiles.js';
import type { LazyTabState } from '../WorkspaceStore.js';
import type { ParkedTab, RuntimeState } from '../session/RuntimeState.js';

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
export async function allocateTab(s: RuntimeState, profile: string, url: string, reserved?: number) {
  if (s.updatingProfiles.has(profile)) throw usage('The profile is changing routes. Retry when ready.');
  s.openingProfiles.set(profile, (s.openingProfiles.get(profile) ?? 0) + 1);
  s.creatingTabs++;
  try {
    let page: Page;
    const engine = s.externalEngines.chooseExternal(profile, url, Boolean(s.driver));
    if (engine) page = await s.externalEngines.openPage(profile, engine, p => { s.ops.register(p); });
    else if (s.pageFactory) page = await s.pageFactory('about:blank', profile);
    else {
      const context = await s.ops.contextFor(profile);
      page = claimStartupPage(s, context.pages(), profile) ?? await context.newPage();
    }
    const id = reserved !== undefined ? adoptPage(s, page, reserved) : s.ops.register(page);
    if (profile !== DEFAULT_PROFILE) s.pageProfiles.set(id, profile);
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

/**
 * Stage 2 of hygiene (issue #11): close one named profile's browser context, which ends every renderer, worker and
 * leaked target it holds, and keep its tabs as parked lazy tabs with their ids, owners and addresses. The profile's
 * userData lock is released until the next call that uses one of those tabs (unparkFor) opens the profile again.
 */
export async function parkProfile(s: RuntimeState, profile: string): Promise<ParkedTab[]> {
  const pending = s.profileContexts.get(profile);
  if (profile === DEFAULT_PROFILE) return [];
  const context = pending ? await pending : undefined;
  const parked: ParkedTab[] = [];
  for (const [id, page] of [...s.pages]) {
    if (page.isClosed() || s.pageProfiles.get(id) !== profile) continue;
    if (!s.externalEngines.has(page) && (!context || page.context() !== context)) continue;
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
  s.profileContexts.delete(profile);
  await context?.close().catch(() => undefined);
  await s.externalEngines.closeProfile(profile);
  s.profileLocks.get(profile)?.release();
  s.profileLocks.delete(profile);
  return parked;
}

/** Bring back the parked tab `pageId` (and in multi-context Server mode, sibling tabs only when the whole context was parked). */
export async function unparkFor(s: RuntimeState, pageId: number | undefined): Promise<void> {
  const running = unparking.get(s) ?? new Map<number, Promise<unknown>>();
  unparking.set(s, running);
  if (pageId !== undefined && running.has(pageId)) { await running.get(pageId); return; }
  const tab = pageId === undefined ? undefined : s.parked.get(pageId);
  if (!tab) return;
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
