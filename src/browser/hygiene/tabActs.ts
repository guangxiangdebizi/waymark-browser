import { redactUrl } from '../../audit/AuditLog.js';
import { DEFAULT_PROFILE } from '../../profiles.js';
import type { RuntimeState } from '../session/RuntimeState.js';
import { hasUnsavedInput, pageLease, tabLease, workLease, type Lease } from './leases.js';
import { parkSingleTab } from './TabEvictor.js';
import { ASK_MS } from './tabOverview.js';

/**
 * What a person does with single tabs (#236). They chose these, so whose tab it is and that it is on screen are no reason
 * to refuse; work that needs the tab and content that would be lost are. They are told, and may say "anyway".
 */
export type RefusedTab = { id: number; reason: Lease | 'other_process' | 'gone' };
interface ClosedTab { id: number; url: string; title: string; profile: string; at: number }
export interface TabActResult { done: Array<Omit<ClosedTab, 'at'>>; kept: RefusedTab[] }

/** Closed tabs can be opened again for a while. Addresses only, in memory: a restart is the end of them. */
const REOPEN_MS = 10 * 60_000;
const closedTabs = new WeakMap<RuntimeState, Map<number, ClosedTab>>();

function facts(s: RuntimeState, id: number): Omit<ClosedTab, 'at'> | undefined {
  const page = s.pages.get(id), lazy = s.lazyTabs.get(id), parked = page ? undefined : s.parked.get(id), shard = page || parked ? undefined : s.shards?.summaries().find(tab => tab.id === id);
  if (page?.isClosed()) return undefined;
  let url = lazy?.url ?? parked?.url ?? shard?.url ?? '';
  try { url ||= page?.url() ?? ''; } catch { return undefined; }
  if (!page && !parked && !shard) return undefined;
  return { id, url, title: lazy?.title ?? parked?.title ?? shard?.title ?? s.titles.get(id) ?? '', profile: (page ? s.pageProfiles.get(id) : parked?.profile ?? shard?.profile) ?? DEFAULT_PROFILE };
}

/** What the person calls this tab, or nothing when there is none. */
export function nameOfTab(s: RuntimeState, id: number): string | undefined { const tab = facts(s, id); return tab && (tab.title || redactUrl(tab.url)); }

/** Why a tab the person wants closed should stay, the page itself asked last. */
export async function whyNotClose(s: RuntimeState, id: number): Promise<RefusedTab['reason'] | undefined> {
  if (!facts(s, id)) return 'gone';
  if (!s.pages.has(id)) return s.parked.has(id) ? workLease(s, id) : workLease(s, id) ?? 'other_process';
  return workLease(s, id) ?? pageLease(s, id) ?? (await hasUnsavedInput(s, [id], ASK_MS) ? 'unsaved_input' : undefined);
}

/** `elsewhere` closes a tab whose page another process runs. */
export async function closeTabs(s: RuntimeState, ids: number[], anyway: boolean, elsewhere: (id: number) => Promise<unknown>): Promise<TabActResult> {
  const result: TabActResult = { done: [], kept: [] }, kept = closedTabs.get(s) ?? new Map<number, ClosedTab>();
  closedTabs.set(s, kept);
  // One after another: a browser of its own ends with its last tab, and that must be seen by the one after it.
  for (const id of new Set(ids)) {
    const tab = facts(s, id), page = s.pages.get(id), here = Boolean(page) || s.parked.has(id);
    if (!tab) { result.kept.push({ id, reason: 'gone' }); continue; }
    const reason = anyway ? undefined : await whyNotClose(s, id);
    if (reason) { result.kept.push({ id, reason }); continue; }
    const still = () => s.pages.get(id) === page && (anyway || !workLease(s, id));
    try {
      if (here && !(await s.ops.closeTab(id, still, 'explicit')).closed) { result.kept.push({ id, reason: workLease(s, id) ?? 'gone' }); continue; }
      if (!here) await elsewhere(id);
      kept.set(id, { ...tab, at: Date.now() });
      result.done.push({ ...tab, url: redactUrl(tab.url) });
    } catch { result.kept.push({ id, reason: 'page_state' }); }
  }
  for (const [id, { at }] of kept) if (Date.now() - at > REOPEN_MS) kept.delete(id);
  s.ops.persistWorkspace();
  return result;
}

/** Why a tab cannot give its memory back now. What a person has in front of them stays. */
export async function whyNotSuspend(s: RuntimeState, id: number): Promise<RefusedTab['reason'] | 'already' | undefined> {
  if (!facts(s, id)) return 'gone';
  if (!s.pages.has(id)) return s.parked.has(id) ? 'already' : 'other_process';
  return tabLease(s, id) ?? (await hasUnsavedInput(s, [id], ASK_MS) ? 'unsaved_input' : undefined);
}

/** Frees the memory of loaded tabs; they open again on their next use. */
export async function suspendTabs(s: RuntimeState, ids: number[]): Promise<TabActResult> {
  const result: TabActResult = { done: [], kept: [] };
  for (const id of new Set(ids)) {
    const tab = facts(s, id), page = s.pages.get(id), reason = await whyNotSuspend(s, id);
    if (reason) { result.kept.push({ id, reason: reason === 'already' ? 'gone' : reason }); continue; }
    const done = await parkSingleTab(s, id, undefined, () => s.pages.get(id) === page && !tabLease(s, id)).catch(() => undefined);
    if (!done) { result.kept.push({ id, reason: tabLease(s, id) ?? 'gone' }); continue; }
    s.audit.record({ pageId: id, action: 'tabs.suspend', before: { url: tab!.url, title: tab!.title }, status: 'success' });
    result.done.push({ ...tab!, url: redactUrl(tab!.url) });
  }
  s.ops.persistWorkspace();
  return result;
}

/** What was closed under these numbers a moment ago, once. */
export function takeClosed(s: RuntimeState, ids: number[], now = Date.now()): Array<Omit<ClosedTab, 'at'>> {
  const kept = closedTabs.get(s);
  return ids.flatMap(id => { const tab = kept?.get(id); kept?.delete(id); return tab && now - tab.at <= REOPEN_MS ? [tab] : []; });
}
