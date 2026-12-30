import { LOCAL_UI_ACTOR, runAs, SYSTEM_ACTOR, type Actor } from '../../audit/Actor.js';
import { redactUrl } from '../../audit/AuditLog.js';
import type { PageSummary } from '../../core/options.js';
import { activeTask, type Task } from '../../core/taskPorts.js';
import { DEFAULT_PROFILE } from '../../profiles.js';
import type { CloseCause } from '../PageRef.js';
import type { ParkedTab, RuntimeState } from '../session/RuntimeState.js';
import { hasUnsavedInput, tabLease, type Lease } from './leases.js';
import { personAt } from './PersonWindow.js';
import { mayReturn, RESUMES_MS } from './tabOwners.js';
import { isWaymarkInternalUrl, lastActivityOfTab, parkSingleTab } from './TabEvictor.js';
import { outlived } from './temporaryTabs.js';

/**
 * What a tab costs now (#209). `loaded`: it has a live page. `suspended`: its page was closed to save memory, and its id,
 * address and owner are kept. `waiting`: it came back with a restart and has not been loaded since. Both load on their next use.
 */
export type TabState = 'loaded' | 'suspended' | 'waiting';
/** Why a tab is kept. `unknown_task`: nobody knows any more which task opened it. `may_resume`: its task only went quiet. */
export type KeepReason = Lease | 'unknown_task' | 'may_resume' | 'other_process';

export interface TabRow {
  id: number; url: string; title: string; profile: string; engine?: string; state: TabState;
  /** Who opened it: the person when there is neither. */
  taskId?: string; agent?: string;
  /** Since its last use; left out when nobody knows. */
  idleMs?: number;
  /** What tidying up would do with it, or why it stays. */
  tidy?: 'close' | 'suspend';
  keep?: KeepReason;
}
export interface TabOverview { counts: Record<TabState, number>; tabs: TabRow[] }

/** A person waits for the list, so pages that sat in the background for hours get time to answer. One that does not stays. */
export const ASK_MS = 3000;

/** Tabs of an engine shard are loaded, as far as this process knows. */
export function stateOfTab(s: RuntimeState, id: number): TabState {
  if (s.lazyTabs.has(id)) return 'waiting';
  const parked = s.pages.has(id) ? undefined : s.parked.get(id);
  return !parked ? 'loaded' : parked.restored ? 'waiting' : 'suspended';
}

function idleSince(at: number | undefined, now = Date.now()): number | undefined { return at ? Math.max(0, now - at) : undefined; }

function taskOf(s: RuntimeState, id: number, parked?: ParkedTab): Task | undefined {
  const taskId = s.tabOwnership.get(id)?.taskId ?? parked?.ownership?.taskId ?? parked?.task;
  return taskId ? s.tasks?.get(taskId) : undefined;
}

/** From the bookkeeping alone: what tidying up would do with a tab. Whether its page holds unsaved input is asked after that. */
function verdict(s: RuntimeState, id: number): { tidy: 'close' | 'suspend' } | { keep: KeepReason } {
  const parked = s.pages.has(id) ? undefined : s.parked.get(id), lease = parked ? parkedLease(s, id, parked) : tabLease(s, id);
  if (lease) return { keep: lease };
  const task = taskOf(s, id, parked);
  if (!task) return { keep: 'unknown_task' };
  if (activeTask(task)) return { keep: 'active_task' };
  // A task that only went quiet may come back to its page, unless it had said that it will not.
  if (outlived(s, id) || task.status !== 'idle' || Date.now() - Date.parse(task.endedAt ?? task.lastActivityAt) >= RESUMES_MS && !mayReturn(s, task)) return { tidy: 'close' };
  return parked || s.lazyTabs.has(id) ? { keep: 'may_resume' } : { tidy: 'suspend' };
}

function parkedLease(s: RuntimeState, id: number, { ownership, opener, openedBy }: ParkedTab): Lease | undefined {
  if (s.reusing.has(id) || s.pendingClose.has(id)) return 'agent_call';
  if (ownership?.taskId && s.takeover.has(ownership.taskId)) return 'human_takeover';
  if (ownership?.touched || (opener ?? openedBy)?.agent === 'human' || opener?.source === 'local-ui') return 'human_tab';
  return undefined;
}

/** Every tab of this Waymark, with what holds it. Asks only the pages that tidying up would take. */
export async function tabOverview(s: RuntimeState): Promise<TabOverview> {
  const { host, port } = s.config.server;
  const rows: TabRow[] = [];
  const add = (id: number, row: Omit<TabRow, 'id' | 'tidy' | 'keep'>) => {
    if (isWaymarkInternalUrl(s, row.url) || row.url.startsWith(`http://${host}:${port}/`)) return;
    rows.push({ id, ...row, url: redactUrl(row.url), ...verdict(s, id) });
  };
  for (const [id, page] of s.pages) {
    if (page.isClosed()) continue;
    const lazy = s.lazyTabs.get(id), opener = s.openers.get(id), engine = s.externalEngines.engineOf(page), taskId = s.tabOwnership.get(id)?.taskId;
    let url = lazy?.url ?? '';
    try { url ||= page.url(); } catch { continue; }
    add(id, { url, title: lazy?.title ?? s.titles.get(id) ?? '', profile: s.pageProfiles.get(id) ?? DEFAULT_PROFILE, state: stateOfTab(s, id), ...(engine ? { engine } : {}),
      ...(taskId ? { taskId } : {}), ...(opener ? { agent: opener.agent } : {}), ...idle(idleSince(lastActivityOfTab(s, id))) });
  }
  for (const [id, tab] of s.parked) {
    if (s.pages.has(id)) continue;
    const taskId = tab.ownership?.taskId ?? tab.task, agent = tab.opener?.agent ?? tab.openedBy?.agent;
    add(id, { url: tab.url, title: tab.title, profile: tab.profile, state: stateOfTab(s, id), ...(taskId ? { taskId } : {}), ...(agent ? { agent } : {}), ...idle(tab.restored ? undefined : idleSince(tab.ownership?.lastUsed)) });
  }
  for (const tab of s.shards?.summaries() ?? []) rows.push(shardRow(s, tab));
  await Promise.all(rows.filter(row => row.tidy && row.state === 'loaded').map(async row => {
    if (await hasUnsavedInput(s, [row.id], ASK_MS)) { delete row.tidy; row.keep = 'unsaved_input'; }
  }));
  const counts: Record<TabState, number> = { loaded: 0, suspended: 0, waiting: 0 };
  for (const { state } of rows) counts[state]++;
  return { counts, tabs: rows.sort((a, b) => a.id - b.id) };
}
const idle = (idleMs: number | undefined) => idleMs === undefined ? {} : { idleMs: Math.round(idleMs) };

/** Its page is in another process, which only that process can ask. */
function shardRow(s: RuntimeState, { id, url, title, profile, engine, openedBy }: PageSummary): TabRow {
  const taskId = s.tabOwnership.get(id)?.taskId;
  return { id, url: redactUrl(url), title, profile: profile ?? DEFAULT_PROFILE, state: 'loaded', ...(engine ? { engine } : {}), ...(taskId ? { taskId } : {}), ...(openedBy ? { agent: openedBy.agent } : {}), keep: tabLease(s, id) ?? 'other_process' };
}

/** How many tabs of a task are loaded, suspended and waiting. */
export function countsOfTask(s: RuntimeState, taskId: string): Record<TabState, number> {
  const counts: Record<TabState, number> = { loaded: 0, suspended: 0, waiting: 0 };
  for (const [id, tab] of s.tabOwnership) if (tab.taskId === taskId && (s.pages.has(id) || s.shards)) counts[stateOfTab(s, id)]++;
  for (const [id, tab] of s.parked) if (!s.pages.has(id) && (tab.ownership?.taskId ?? tab.task) === taskId) counts[stateOfTab(s, id)]++;
  return counts;
}

export interface TidyResult { closed: number[]; suspended: number[]; kept: Array<{ id: number; reason: KeepReason | 'gone' }> }

/**
 * Tidies up exactly the tabs a person saw in the list and agreed to. Each is judged again first, and once more after the
 * page has answered: a tab that somebody uses by now stays.
 */
export async function tidyTabs(s: RuntimeState, ids: number[], actor: Actor = LOCAL_UI_ACTOR, cause: CloseCause = 'tidy_by_person'): Promise<TidyResult> {
  const result: TidyResult = { closed: [], suspended: [], kept: [] };
  for (const id of new Set(ids)) {
    const page = s.pages.get(id), first = page || s.parked.has(id) ? verdict(s, id) : undefined;
    if (!first) { result.kept.push({ id, reason: 'gone' }); continue; }
    if ('keep' in first) { result.kept.push({ id, reason: first.keep }); continue; }
    if (page && await hasUnsavedInput(s, [id], ASK_MS)) { result.kept.push({ id, reason: 'unsaved_input' }); continue; }
    if (await personAt(s, id)) { result.kept.push({ id, reason: 'human_tab' }); continue; }
    const still = () => { const now = verdict(s, id); return s.pages.get(id) === page && 'tidy' in now && now.tidy === first.tidy; };
    try {
      const done = first.tidy === 'suspend' ? Boolean(await parkSingleTab(s, id, undefined, still)) : Boolean((await runAs(actor, () => s.ops.closeTab(id, still, cause))).closed);
      if (done) result[first.tidy === 'suspend' ? 'suspended' : 'closed'].push(id);
      else { const now = s.pages.has(id) || s.parked.has(id) ? verdict(s, id) : undefined; result.kept.push({ id, reason: now && 'keep' in now ? now.keep : 'gone' }); }
    } catch { result.kept.push({ id, reason: 'page_state' }); }
  }
  s.ops.persistWorkspace();
  s.audit.record({ actor, action: 'tabs.tidy', status: 'success', detail: { ...(cause === 'temporary' ? { cause } : {}), closed: result.closed, suspended: result.suspended, kept: result.kept.length } });
  return result;
}

/**
 * Closes the pages that were called temporary (#414) once their task is over or quiet and their time without use is up.
 * Whatever keeps another tab of a finished task keeps these too. One that holds something is not asked at every run.
 */
export async function closeTemporaryTabs(s: RuntimeState): Promise<number[]> {
  const due = [...s.tabOwnership.keys(), ...s.parked.keys()].filter(id => outlived(s, id) && 'tidy' in verdict(s, id));
  if (!due.length) return [];
  const { closed, kept } = await tidyTabs(s, due, SYSTEM_ACTOR, 'temporary');
  for (const { id } of kept) {
    const tab = s.tabOwnership.get(id) ?? s.parked.get(id)?.ownership;
    if (tab?.temporary !== undefined) tab.askAgainAt = Date.now() + tab.temporary * 60_000;
  }
  return closed;
}

/** A person was busy with these tabs of a task that ends now. They are theirs from here on; the requests and takeovers that said so end with the task. */
export function keepHeldTabs(s: RuntimeState, taskId: string): void {
  const all = s.takeover.has(taskId);
  for (const [id, tab] of s.tabOwnership) {
    if (tab.taskId === taskId && (all || s.tabTakeovers.has(id) || s.humanHelp?.pending(id) || s.humanHelp?.awaitingAccount?.(id) || s.challengeOpen(id))) tab.touched = true;
  }
}
