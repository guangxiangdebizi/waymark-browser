import type { Page } from 'playwright-core';
import type { Actor } from '../../audit/Actor.js';
import type { AppConfig, PageSummary } from '../../core/options.js';
import { DEFAULT_PROFILE } from '../../profiles.js';
import type { LazyTabRecord } from '../hygiene/ProfileParking.js';
import type { RuntimeState } from '../session/RuntimeState.js';
import { WorkspaceStore } from '../WorkspaceStore.js';
import { SHARD_ID_SPACE, type ShardTab } from './ShardProtocol.js';

export type PlacedTab = ShardTab & { shardId: number };

const sameCaller = (opener: ShardTab['opener'], actor: Actor | undefined) =>
  Boolean(opener && actor && opener.agent === actor.agent && (actor.taskId ? opener.taskId === actor.taskId : opener.session === actor.session));

/**
 * The control plane's mirror of the tabs living on engine shards (issue #10): which shard holds each global page id,
 * and the session bookkeeping (openers, task ownership, focus, profiles) that the single-process runtime keeps for its
 * own tabs, so ownership, TaskStore, tabs list, ProfileReport and Insights see one set of tabs.
 */
export class ShardTabTable {
  readonly pageToShard = new Map<number, number>();
  readonly tabs = new Map<number, PlacedTab>();

  constructor(private readonly s: RuntimeState) {}

  idsOf(shardId: number): number[] { return [...this.tabs.values()].filter(tab => tab.shardId === shardId).map(tab => tab.id); }

  loads(): Map<number, number> {
    const loads = new Map<number, number>();
    for (const tab of this.tabs.values()) loads.set(tab.shardId, (loads.get(tab.shardId) ?? 0) + 1);
    return loads;
  }

  /** Replace shard k's part of the table with what it just reported; new tabs are owned by the caller that opened them. */
  apply(shardId: number, reported: ShardTab[], actor?: Actor): number[] {
    const now = new Set(reported.map(tab => tab.id));
    for (const tab of [...this.tabs.values()]) if (tab.shardId === shardId && !now.has(tab.id)) this.drop(tab.id);
    const added: number[] = [];
    for (const tab of reported) {
      const known = this.tabs.has(tab.id);
      this.tabs.set(tab.id, { ...tab, shardId });
      this.pageToShard.set(tab.id, shardId);
      if (tab.profile !== DEFAULT_PROFILE) this.s.pageProfiles.set(tab.id, tab.profile);
      if (tab.id < SHARD_ID_SPACE) this.s.nextPageId = Math.max(this.s.nextPageId, tab.id + 1);
      if (!known) added.push(tab.id);
      this.adopt(tab, actor, !known);
    }
    return added;
  }

  /**
   * Owners come from the opener's own answer, whenever it arrives: a heartbeat or another caller's answer may show the
   * tab first, so ownership is not tied to the first sighting.
   */
  private adopt(tab: ShardTab, actor: Actor | undefined, fresh: boolean): void {
    const mine = Boolean(actor && sameCaller(tab.opener, actor));
    const owned = mine && (actor!.taskId ? this.s.tabOwnership.get(tab.id)?.taskId === actor!.taskId : this.s.openers.get(tab.id)?.session === actor!.session);
    if (mine && !owned) {
      this.s.ownTab(tab.id, actor);
      const key = this.s.keyOf(actor);
      if (key) { this.s.lastOpened.set(key, tab.id); this.s.focus.set(key, tab.id); }
    } else if (fresh && tab.opener && !this.s.openers.has(tab.id)) {
      this.s.openers.set(tab.id, { ...tab.opener, source: 'declared', transport: 'internal' } as Actor);
    }
    if (!fresh && owned) return;
    if (!this.s.tabOwnership.has(tab.id)) this.s.tabOwnership.set(tab.id, { lastUsed: Date.now() });
    if (fresh || mine) this.s.onTaskTabChange?.(tab.id, 'updated');
  }

  /** A tab gone from its shard: its routing stays (later calls get the shard's PAGE_CLOSED with the tombstone). */
  private drop(id: number): void {
    this.tabs.delete(id);
    this.s.openers.delete(id);
    this.s.pageProfiles.delete(id);
    if (this.s.tabOwnership.delete(id)) this.s.onTaskTabChange?.(id, 'closed');
  }

  /** The caller's own tabs on shards (by opener), for a call that names no page. */
  ownedBy(actor: Actor | undefined): PlacedTab[] {
    return [...this.tabs.values()].filter(tab => (actor?.taskId ? this.s.tabOwnership.get(tab.id)?.taskId === actor.taskId : sameCaller(tab.opener, actor)));
  }

  summaries(profile?: string): PageSummary[] {
    return [...this.tabs.values()]
      .filter(tab => profile === undefined || tab.profile === profile)
      .map(tab => ({
        id: tab.id, url: tab.url, title: tab.title, active: tab.id === this.s.activePage,
        ...(tab.profile !== DEFAULT_PROFILE ? { profile: tab.profile } : {}),
        ...(tab.opener ? { openedBy: { agent: tab.opener.agent, session: tab.opener.session, window: tab.opener.window } } : {})
      }));
  }

  /** Shard k's tabs as lazy-tab records, to bring back with their ids after the shard restarts. */
  snapshot(shardId: number): LazyTabRecord[] {
    return [...this.tabs.values()].filter(tab => tab.shardId === shardId && !/^(?:devtools|chrome|chrome-extension):/i.test(tab.url)).map(tab => ({
      id: tab.id, url: tab.url, title: tab.title, profile: tab.profile === DEFAULT_PROFILE ? undefined : tab.profile,
      ...(tab.opener ? { openedBy: { agent: tab.opener.agent, session: tab.opener.session, window: tab.opener.window } } : {})
    }));
  }
}

/** Keep a crashed shard's tabs on disk too (its own workspace file), so a control-plane crash right after loses nothing. */
export function persistShardSnapshot(config: AppConfig, shardDir: string, records: LazyTabRecord[]): void {
  const store = new WorkspaceStore({ ...config, browser: { ...config.browser, userDataDir: shardDir } });
  const pages = new Map(records.map(record => [record.id, { isClosed: () => false, url: () => record.url } as unknown as Page]));
  store.save({
    nextPageId: Math.max(0, ...records.map(record => record.id + 1)), activePage: 0, pages, lazyTabs: new Map(records.map(record => [record.id, record])),
    titles: new Map(), profiles: new Map(), openers: new Map(), pinnedPages: new Map()
  });
}
