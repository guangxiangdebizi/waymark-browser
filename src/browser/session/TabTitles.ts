import type { Page } from 'playwright-core';
import { bounded } from '../runtimeHelpers.js';
import type { RuntimeState } from './RuntimeState.js';

interface Probe { url: string; result: Promise<string>; expired: boolean }
const pending = new WeakMap<Page, Probe>();

/** A timeout stops the caller waiting, not Playwright's title command. Do not queue another behind it. */
async function refresh(s: RuntimeState, id: number, ms: number): Promise<void> {
  const page = s.pages.get(id);
  if (!page || page.isClosed() || s.lazyTabs.has(id)) return;
  const url = page.url(), cached = s.titles.get(id);
  let probe = pending.get(page);
  if (!probe || probe.url !== url) {
    const next = { url, result: page.title(), expired: false };
    pending.set(page, next);
    const clear = () => { if (pending.get(page) === next) pending.delete(page); };
    void next.result.then(clear, clear);
    probe = next;
  }
  if (probe.expired) return;
  let title: string;
  try { title = await bounded(probe.result, ms); }
  catch { probe.expired = true; return; }
  if (s.pages.get(id) === page && !page.isClosed() && !s.lazyTabs.has(id) &&
      page.url() === url && s.titles.get(id) === cached) s.titles.set(id, title);
}

/** Refresh only the cache. Build the live table after the wait so closed tabs cannot reappear in a late reply. */
export async function refreshTabTitles(s: RuntimeState, ids: Iterable<number>, ms = 800): Promise<void> {
  await Promise.all(Array.from(ids, id => refresh(s, id, ms)));
}
