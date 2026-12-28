import { DEFAULT_PROFILE } from '../../profiles.js';
import { parkIdleTab } from '../hygiene/MemoryGovernor.js';
import { adoptLazyTabs, type LazyTabRecord } from '../hygiene/ProfileParking.js';
import type { RuntimeState } from '../session/RuntimeState.js';
import { refreshTabTitles } from '../session/TabTitles.js';
import type { ShardTab } from './ShardProtocol.js';

/** What an engine shard's worker needs of its runtime beyond the public methods (ShardWorkerServer.ts). */
export interface ShardWorkerPort {
  /** The live tab table the control plane mirrors: id, address (a lazy tab's saved one), title, profile, opener. */
  tabs(): Promise<ShardTab[]>;
  /** Re-create tabs as lazy tabs with their ids and profiles (after a shard restart). */
  restoreLazyTabs(records: LazyTabRecord[]): Promise<number[]>;
  /** The blank start tab of a fresh engine is an internal helper, not a tab of anyone's. */
  hideStartupTabs(): void;
  /** Park one tab the control plane found idle; false when somebody here still needs it. */
  parkIdleTab(id: number, minIdleMs: number): Promise<boolean>;
  /** Tabs this shard opens on its own (popups) get ids from here, far from the control plane's sequence. */
  setIdBase(base: number): void;
  /** Run one RPC with the page id the control plane reserved for a tab it opens; nothing outside the call can take it. */
  withReservedId<T>(id: number | undefined, fn: () => Promise<T>): Promise<T>;
}

export function createWorkerPort(s: RuntimeState): ShardWorkerPort {
  return {
    async tabs() {
      await refreshTabTitles(s, s.pages.keys(), 250);
      const table: ShardTab[] = [];
      for (const [id, page] of s.pages) {
        if (page.isClosed()) continue;
        const lazy = s.lazyTabs.get(id);
        const title = lazy?.title ?? s.titles.get(id) ?? '';
        const opener = s.openers.get(id);
        table.push({
          id, url: lazy?.url ?? page.url(), title, profile: s.pageProfiles.get(id) ?? DEFAULT_PROFILE,
          ...(opener ? { opener: { agent: opener.agent, session: opener.session, window: opener.window, taskId: opener.taskId } } : {}),
          ...(lazy ? { lazy: true } : { idleMs: s.held(id) ? 0 : Math.round(s.observedAt.idleMs(id)) })
        });
      }
      return table;
    },
    restoreLazyTabs: records => adoptLazyTabs(s, records),
    hideStartupTabs() {
      for (const [id, page] of [...s.pages]) {
        if (s.openers.has(id) || (page.url() && page.url() !== 'about:blank')) continue;
        s.helperPages.add(page);
        s.ops.unregister(id, null);
      }
    },
    parkIdleTab: (id, minIdleMs) => parkIdleTab(s, id, minIdleMs, true),
    setIdBase(base) { s.nextPageId = Math.max(s.nextPageId, base); },
    withReservedId: (id, fn) => s.withReservedPageId(id, fn)
  };
}
