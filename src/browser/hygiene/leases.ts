import { activeTask } from '../../core/taskPorts.js';
import { WaymarkError } from '../../errors.js';
import { DEFAULT_PROFILE } from '../../profiles.js';
import type { RuntimeState } from '../session/RuntimeState.js';
import { probePageDirty } from '../session/tabDirtyProbe.js';
import { isRestorableUrl } from '../WorkspaceStore.js';
import { heldByRun } from './runHolds.js';
import { mayReturn, personsTab } from './tabOwners.js';

/** Why something may not be parked now. Each names whoever or whatever still needs the live page. */
export type Lease =
  | 'pinned_profile' | 'opening' | 'changing' | 'agent_call' | 'active_task' | 'human_help' | 'challenge' | 'human_takeover'
  | 'human_tab' | 'foreground' | 'page_state' | 'unsaved_input' | 'recently_used' | 'recipe_run' | 'confirmation' | 'upload';

export interface LeaseOptions {
  /** The caller's own task: asking to park its profile is not a reason to refuse. */
  ownTask?: string;
  /** An engine shard holds only copies of tasks: the control plane, which owns them, has already checked. */
  tasksChecked?: boolean;
  /** Another agent asks: a task that only went quiet may come back to its page, too (tabOwners.ts). */
  quiet?: boolean;
  /** How long nobody may have used a tab. Left out: any time. */
  minIdleMs?: number;
}

/** The task under way that owns a tab. Between two calls nothing else says that somebody still needs it (#229). */
export function workingTask(s: RuntimeState, id: number, options: LeaseOptions = {}) {
  const taskId = s.tabOwnership.get(id)?.taskId;
  const task = taskId && taskId !== options.ownTask && !options.tasksChecked ? s.tasks?.get(taskId) : undefined;
  return task && (activeTask(task) || options.quiet && mayReturn(s, task)) ? task : undefined;
}

/** The work that needs a tab now: a call, a question, a request to a person or a task under way. Whose tab it is does not matter here. */
export function workLease(s: RuntimeState, id: number, options: LeaseOptions = {}): Lease | undefined {
  if (s.held(id) || s.busyPages.has(id) || s.waiting.has(id) || s.reusing.has(id) || s.pendingClose.has(id)) return 'agent_call';
  if (heldByRun(s.pageProfiles.get(id) ?? DEFAULT_PROFILE)) return 'recipe_run';
  // A question to the person holds no claim on the tab yet (#209).
  if (s.asking.has(id)) return 'confirmation';
  const ownership = s.tabOwnership.get(id);
  if (s.tabTakeovers.has(id) || (ownership?.taskId && s.takeover.has(ownership.taskId))) return 'human_takeover';
  if (s.humanHelp?.pending(id) || s.humanHelp?.awaitingAccount?.(id)) return 'human_help';
  if (s.challengeOpen(id)) return 'challenge';
  return workingTask(s, id, options) ? 'active_task' : undefined;
}

/**
 * What holds one tab, from the runtime's bookkeeping alone. It works for the control plane's mirror of a shard's tab
 * as well: there the tasks, help requests and challenges are known, and the shard itself checks the page.
 */
export function tabLease(s: RuntimeState, id: number, options: LeaseOptions = {}): Lease | undefined {
  const work = workLease(s, id, options);
  if (work) return work;
  if (personsTab(s, id)) return 'human_tab';
  const shell = s.shellIds.get(id);
  if (shell !== undefined && (s.driver?.activeShellTab?.() === shell || s.driver?.isWindowed?.(shell))) return 'foreground';
  return pageLease(s, id, options);
}

/** The part of a tab's lease that only the process running its page knows. */
export function pageLease(s: RuntimeState, id: number, options: LeaseOptions = {}): Lease | undefined {
  const page = s.pages.get(id);
  if (!page || page.isClosed()) return undefined;
  if (s.capturing.has(page)) return 'agent_call';
  if (s.uploads.waiting(page)) return 'upload';
  let url = s.lazyTabs.get(id)?.url ?? '';
  try { url ||= page.url(); } catch { return 'page_state'; }
  const { host, port } = s.config.server;
  // A page that its address cannot bring back (a POST result, a blob) would be lost, not parked.
  if (url && url !== 'about:blank' && !isRestorableUrl(url, s.pinnedPages.get(id), host, port)) return 'page_state';
  if (s.pinnedPages.has(id)) return 'page_state';
  return options.minIdleMs !== undefined && s.observedAt.idleMs(id) < options.minIdleMs ? 'recently_used' : undefined;
}

/** The live tabs that parking `profile` closes. Tabs of the desktop shell stay open, so they do not hold it. */
export function parkableTabs(s: RuntimeState, profile: string): number[] {
  const shell = Boolean(s.driver) || profile === DEFAULT_PROFILE;
  return [...s.pages].filter(([id, page]) => !page.isClosed() && (s.pageProfiles.get(id) ?? DEFAULT_PROFILE) === profile && (!shell || s.externalEngines.has(page))).map(([id]) => id);
}

/** What holds a profile's browser right now, without asking its pages. */
export function profileLease(s: RuntimeState, profile: string, tabs: number[], options: LeaseOptions = {}): Lease | undefined {
  if (s.config.browser.hygiene?.pinnedProfiles?.includes(profile)) return 'pinned_profile';
  if (s.openingProfiles.has(profile)) return 'opening';
  if (s.updatingProfiles.has(profile)) return 'changing';
  if (heldByRun(profile)) return 'recipe_run';
  for (const id of tabs) {
    const lease = tabLease(s, id, options);
    if (lease) return lease;
  }
  return undefined;
}

/** Input the site has not saved. A page that does not answer counts as holding some: guessing wrong would lose it. */
export async function hasUnsavedInput(s: RuntimeState, tabs: number[], timeoutMs?: number): Promise<boolean> {
  const pages = tabs.flatMap(id => { const page = s.pages.get(id); return page && !page.isClosed() && !s.lazyTabs.has(id) ? [page] : []; });
  return (await Promise.all(pages.map(page => probePageDirty(page, timeoutMs, true)))).some(Boolean);
}

const LEASE_TEXT: Record<Lease, string> = {
  pinned_profile: 'it is listed in browser.hygiene.pinnedProfiles', opening: 'a tab is opening', changing: 'its settings are changing',
  agent_call: 'an agent call is running', active_task: 'a task is still working in it', human_help: 'a request for a person is open',
  challenge: 'a challenge is open', human_takeover: 'a person has taken over', human_tab: 'it has a tab a person opened or used',
  foreground: 'one of its tabs is on screen', page_state: 'a page cannot be restored from its address',
  unsaved_input: 'a page holds unsaved input or does not answer', recently_used: 'it was used recently',
  recipe_run: 'a recipe run holds it until the run ends', confirmation: 'an action waits for a person to confirm it', upload: 'a file is being chosen for an upload'
};

export const leaseText = (lease: Lease): string => LEASE_TEXT[lease];

export function assertUnleased(s: RuntimeState, profile: string, tabs: number[], options: LeaseOptions = {}): void {
  const lease = profileLease(s, profile, tabs, options);
  if (lease) throw leased(profile, lease);
}

export const leased = (profile: string, lease: Lease) =>
  new WaymarkError('USAGE', `Profile ${profile} cannot be parked now: ${LEASE_TEXT[lease]}.`, { profile, lease });
