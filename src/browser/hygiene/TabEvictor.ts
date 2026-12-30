import { currentActor, runAs, SYSTEM_ACTOR, type Actor } from '../../audit/Actor.js';
import { redactUrl } from '../../audit/AuditLog.js';
import type { HygieneSettings } from '../../core/options.js';
import { DEFAULT_PROFILE } from '../../profiles.js';
import { isRestorableUrl } from '../WorkspaceStore.js';
import { hasUnsavedInput } from './leases.js';
import { keepSignInsOfLastTab } from './ProfileParking.js';
import { personAt } from './PersonWindow.js';
import { heldByRun } from './runHolds.js';
import { mayReturn, ownerOf } from './tabOwners.js';
import type { ParkedTab, RuntimeState } from '../session/RuntimeState.js';

export function isWaymarkInternalUrl(s: RuntimeState, url: string): boolean {
  if (!url) return false;
  const base = `http://${s.config.server.host}:${s.config.server.port}`;
  return url.startsWith(`${base}/home`) || url.startsWith(`${base}/audit`) || url.startsWith(`${base}/insights`) || url.startsWith(`${base}/agents`) || url.startsWith(`${base}/copilot/`);
}

function isVisibleInShell(s: RuntimeState, id: number): boolean {
  const activeShellId = s.driver?.activeShellTab?.();
  if (activeShellId === undefined) return false;
  return s.shellIds.get(id) === activeShellId;
}

/**
 * True when `id` is an agent-opened tab that is currently idle and carries no human/session protection:
 * - opened by an agent (or owned by a task), never touched/detached by a human, and not currently visible in the shell
 * - not Waymark's own console/home tab, not busy, not waiting, not pinned (POST submission)
 * - no active human takeover, pending human-help request, or open challenge
 */
function agentOwned(opener?: Actor, taskId?: string) {
  return Boolean((opener && opener.agent !== 'human' && opener.source !== 'local-ui') || taskId);
}

function availableAgentTab(s: RuntimeState, id: number): boolean {
  const page = s.pages.get(id);
  if (!page || page.isClosed()) return false;
  const shell = s.shellIds.get(id);
  if (isVisibleInShell(s, id) || (shell !== undefined && s.driver?.isWindowed?.(shell))) return false;
  if (s.capturing.has(page) || s.reusing.has(id) || s.busyPages.has(id) || s.pendingClose.has(id)) return false;
  const ownership = s.tabOwnership.get(id);
  const opener = s.openers.get(id);
  if (!agentOwned(opener, ownership?.taskId) || ownership?.touched) return false;
  if (s.held(id) || s.waiting.has(id) || s.pinnedPages.has(id)) return false;
  // A recipe run holds its profile between phases (#94).
  if (heldByRun(s.pageProfiles.get(id) ?? DEFAULT_PROFILE)) return false;
  if (s.tabTakeovers.has(id) || (ownership?.taskId && s.takeover.has(ownership.taskId))) return false;
  if (s.challengeOpen(id) || s.humanHelp?.pending(id) || s.asking.has(id) || s.uploads.waiting(page)) return false;
  let url = s.lazyTabs.get(id)?.url ?? '';
  try { url ||= page.url(); } catch { /* closing */ }
  if (isWaymarkInternalUrl(s, url)) return false;
  return true;
}

export function isEvictableAgentTab(s: RuntimeState, id: number, idleMs = 30_000): boolean {
  if (!availableAgentTab(s, id) || Date.now() - lastActivityOfTab(s, id) < Math.max(30_000, idleMs)) return false;
  const url = s.lazyTabs.get(id)?.url ?? s.pages.get(id)!.url();
  const { host, port } = s.config.server;
  return isRestorableUrl(url, s.pinnedPages.get(id), host, port);
}

export function lastActivityOfTab(s: RuntimeState, id: number): number {
  const obs = s.observedAt.get(id) ?? 0;
  const used = s.tabOwnership.get(id)?.lastUsed ?? 0;
  return Math.max(obs, used);
}

function canAdoptForCaller(s: RuntimeState, ownerTaskId: string | undefined, opener: Actor | undefined, caller: Actor | undefined): boolean {
  if (!ownerTaskId) {
    if (!opener?.session || !caller?.session) return true;
    return opener.session === caller.session;
  }
  if (caller?.taskId && ownerTaskId === caller.taskId) return true;
  const ownerTask = s.tasks?.get(ownerTaskId);
  if (!ownerTask || !mayReturn(s, ownerTask)) return true;
  // A program that starts anew under another name takes up its own tab again, not that of another program.
  return !mayReturn(s, ownerTask, false) && opener !== undefined && opener.agent === caller?.agent;
}

function transferTabToCaller(s: RuntimeState, id: number, caller: Actor | undefined): void {
  const callerKey = s.keyOf(caller);
  for (const [k, focused] of [...s.focus]) if (focused === id && k !== callerKey) s.focus.delete(k);
  for (const [k, opened] of [...s.lastOpened]) if (opened === id && k !== callerKey) s.lastOpened.delete(k);
  s.ownTab(id, caller);
  if (callerKey) s.focus.set(callerKey, id);
}

/**
 * Find an existing idle agent tab (live or parked) in `profile` that `navigate/read { profile, reuseTab: true }`
 * can atomically adopt across stateless or restarted clients without stealing from another actively working task (#20).
 */
export async function findReusableTabForProfile(s: RuntimeState, profile: string): Promise<number | undefined> {
  const caller = currentActor();
  const candidates: Array<{ id: number; last: number; sameSession: boolean }> = [];
  for (const [id, page] of s.pages) {
    if (page.isClosed()) continue;
    const tabProfile = s.pageProfiles.get(id) ?? (profile === DEFAULT_PROFILE ? await s.profileOf(id) : undefined);
    if ((tabProfile ?? DEFAULT_PROFILE) !== profile) continue;
    if (s.reusing.has(id) || !availableAgentTab(s, id)) continue;
    const ownership = s.tabOwnership.get(id);
    const opener = s.openers.get(id);
    if (!canAdoptForCaller(s, ownership?.taskId, opener, caller)) continue;
    const sameSession = Boolean(caller?.taskId && ownership?.taskId === caller.taskId) || Boolean(caller?.session && opener?.session === caller.session);
    candidates.push({ id, last: lastActivityOfTab(s, id), sameSession });
  }
  candidates.sort((a, b) => Number(b.sameSession) - Number(a.sameSession) || b.last - a.last);
  const theirs = new Set<number>();
  for (const { id } of candidates) if (await personAt(s, id)) theirs.add(id); else break;
  // Looked at again after the waits above: two parallel calls of one task must not load two addresses in one tab.
  const chosen = candidates.find(({ id }) => !theirs.has(id) && !s.reusing.has(id) && s.alive(id) && availableAgentTab(s, id))?.id;
  if (chosen !== undefined) {
    s.reusing.add(chosen);
    transferTabToCaller(s, chosen, caller);
    return chosen;
  }
  for (const [id, parked] of [...s.parked]) {
    if (parked.notRestored || s.reusing.has(id) || parked.profile !== profile || parked.ownership?.touched) continue;
    if (!agentOwned(parked.opener, parked.ownership?.taskId)) continue;
    if (!canAdoptForCaller(s, parked.ownership?.taskId, parked.opener, caller)) continue;
    s.reusing.add(id);
    await s.ops.unpark?.(id).catch(() => undefined);
    if (s.alive(id)) {
      transferTabToCaller(s, id, caller);
      return id;
    }
    s.reusing.delete(id);
  }
  return undefined;
}

/** `parkable` is asked again after the waits here; without one, agent tabs idle for `idleMs` by the wall clock qualify. */
export async function parkSingleTab(
  s: RuntimeState, id: number, idleMs?: number, parkable: () => boolean = () => isEvictableAgentTab(s, id, idleMs)
): Promise<ParkedTab | undefined> {
  const page = s.pages.get(id);
  if (!page || page.isClosed()) return undefined;
  if (await personAt(s, id)) return undefined;
  const profile = await s.profileOf(id);
  const lazy = s.lazyTabs.get(id);
  let url = lazy?.url ?? '';
  try { url ||= page.url(); } catch { /* closing */ }
  const title = lazy?.title ?? s.titles.get(id) ?? await page.title().catch(() => '');
  const opener = s.openers.get(id);
  const ownership = s.tabOwnership.get(id);
  const openedBy = opener ? { agent: opener.agent, session: opener.session, window: opener.window } : lazy?.openedBy;
  const parked: ParkedTab = {
    id, url, title, profile, opener,
    ownership: ownership ? { ...ownership } : undefined,
    openedBy,
    wholeContext: false,
  };
  // In a browser of its own the session ends with the last tab, and the sign-ins of the session with it.
  const stays = await keepSignInsOfLastTab(s, id, page);
  if (s.pages.get(id) !== page || !parkable() || (s.lazyTabs.get(id)?.url ?? page.url()) !== url) { stays(); return undefined; }
  s.parked.set(id, parked);
  s.ops.unregister(id, null);
  try {
    if (s.pageCloser && !s.externalEngines.has(page)) await s.pageCloser(page);
    else await page.close();
  } catch { /* best effort teardown */ }
  return parked;
}

export async function enforceProfileTabCap(
  s: RuntimeState,
  profile: string,
  maxTabsPerProfile: number,
  keepPageId?: number,
  reason = 'profile_tab_cap'
): Promise<number[]> {
  if (!(maxTabsPerProfile > 0)) return [];
  const profileTabs: number[] = [];
  for (const [id, page] of s.pages) {
    if (page.isClosed()) continue;
    const p = s.pageProfiles.get(id) ?? (profile === DEFAULT_PROFILE ? await s.profileOf(id) : undefined);
    if ((p ?? DEFAULT_PROFILE) === profile) profileTabs.push(id);
  }
  if (profileTabs.length <= maxTabsPerProfile) return [];
  // Making room for one agent does not take the page another is at (Z10). Its own tabs count towards its own room.
  const caller = currentActor()?.taskId;
  const spare = (id: number) => {
    const owner = ownerOf(s, id);
    // A connection that gave no name and is over has nobody who comes back, though its task ends a little later.
    return !owner || owner.id === caller || !mayReturn(s, owner, false) || (!owner.mcpSession && !s.tasks?.reach?.(owner.id));
  };
  const evictable = profileTabs
    .filter(id => id !== keepPageId && isEvictableAgentTab(s, id) && spare(id))
    .sort((a, b) => lastActivityOfTab(s, a) - lastActivityOfTab(s, b));
  const excess = profileTabs.length - maxTabsPerProfile;
  const overCap = () => profileTabs.filter(id => s.alive(id) && !s.pendingClose.has(id)).length > maxTabsPerProfile;
  const evicted: number[] = [];
  for (const id of evictable) {
    if (evicted.length >= excess) break;
    const page = s.pages.get(id);
    const url = redactUrl(s.pages.get(id)?.url() ?? '');
    try {
      if (await hasUnsavedInput(s, [id]) || await personAt(s, id)) continue;
      const result = await runAs(SYSTEM_ACTOR, () => s.ops.closeTab(id, () => s.pages.get(id) === page && overCap() && isEvictableAgentTab(s, id) && spare(id)));
      if (!result.closed) continue;
      evicted.push(id);
      s.audit.record({ actor: SYSTEM_ACTOR, action: 'system/reconcile', status: 'info', pageId: id, detail: { stage: 'tab_cap', reason, profile, maxTabsPerProfile, url } });
    } catch { /* skip if raced */ }
  }
  return evicted;
}

export async function sweepIdleAndExcessAgentTabs(
  s: RuntimeState,
  settings: HygieneSettings,
  trigger: string
): Promise<{ evicted: number[]; parked: number[] }> {
  const evicted: number[] = [];
  const parked: number[] = [];
  const now = Date.now();
  if (settings.maxTabsPerProfile > 0) {
    const profiles = new Set<string>([DEFAULT_PROFILE]);
    for (const p of s.pageProfiles.values()) profiles.add(p);
    for (const profile of profiles) {
      const closed = await enforceProfileTabCap(s, profile, settings.maxTabsPerProfile, undefined, trigger);
      evicted.push(...closed);
    }
  }
  if (settings.idleAgentTabTtlMs > 0) {
    for (const [id, page] of [...s.pages]) {
      if (page.isClosed() || !isEvictableAgentTab(s, id)) continue;
      if (s.driver && id === s.activePage && s.pages.size <= 1) continue;
      const last = lastActivityOfTab(s, id);
      if (last > 0 && now - last >= settings.idleAgentTabTtlMs && !await hasUnsavedInput(s, [id])) {
        const record = await parkSingleTab(s, id, settings.idleAgentTabTtlMs);
        if (record) {
          parked.push(id);
          s.audit.record({
            actor: SYSTEM_ACTOR, action: 'system/reconcile', status: 'info', pageId: id,
            detail: { stage: 'idle_ttl_park', reason: trigger, profile: record.profile, idleMs: now - last, url: redactUrl(record.url) }
          });
        }
      }
    }
  }
  return { evicted, parked };
}
