import { currentActor, type Actor } from '../../audit/Actor.js';
import { activeTask, type Task } from '../../core/taskPorts.js';
import { WaymarkError } from '../../errors.js';
import type { RuntimeState } from '../session/RuntimeState.js';

/**
 * Whose tab it still is when somebody else would end it (Z10). Between two calls an agent leaves no other trace than its
 * task, and after a while without a call the task is only `idle`: a terminal in a page works on for an hour while its
 * agent waits. A closed page does not come back, so the tab stays its owner's as long as the owner can come back to it.
 */
type State = Pick<RuntimeState, 'tasks' | 'tabOwnership' | 'parked' | 'openers'>;

/** A quiet task goes on when its session comes back. After a day that is no longer expected of one that is only known by name. */
export const RESUMES_MS = 24 * 60 * 60_000;

/** `named`: also a task that only a later call with the same name would take up again, for as long as that is expected. */
export function mayReturn(s: Pick<State, 'tasks'>, task: Task, named = true, now = Date.now()): boolean {
  // A task counts as at work for a while after its last call. When the program that made the calls has ended, nobody waits for that.
  if (s.tasks?.callerEnded?.(task.id)) return false;
  if (activeTask(task)) return true;
  if (task.status !== 'idle') return false;
  const reach = s.tasks?.reach?.(task.id);
  return reach === 'session' || reach === 'connection' || named && reach === 'name' && now - Date.parse(task.endedAt ?? task.lastActivityAt) < RESUMES_MS;
}

export function ownerOf(s: State, id: number): Task | undefined {
  // A tab that waits for its next use keeps its owner with it.
  const taskId = (s.tabOwnership.get(id) ?? s.parked.get(id)?.ownership)?.taskId;
  return taskId ? s.tasks?.get(taskId) : undefined;
}

/** A person decides about every tab, and what Waymark does by itself has rules of its own (leases.ts). */
export const isAgent = (actor: Actor | undefined): actor is Actor =>
  actor !== undefined && !['local-ui', 'system', 'tty'].includes(actor.source) && actor.agent !== 'human';

/** Calls that give no name come from another task each time, so a script's own tab looks like that of another such script. */
export function unnamed(s: State, owner: Task, caller: Actor): boolean {
  const own = caller.taskId ? s.tasks?.get(caller.taskId) : undefined;
  return caller.isolation === 'per-connection' && caller.transport !== 'mcp-session' && !owner.mcpSession && !['name', 'session'].includes(s.tasks?.reach?.(owner.id) ?? '')
    && own?.client.kind === owner.client.kind && own.client.label === owner.client.label;
}

/** The other task that may still need this tab, when an agent asks. */
export function othersTask(s: State, id: number, caller = currentActor()): Task | undefined {
  if (!isAgent(caller)) return undefined;
  const owner = ownerOf(s, id);
  if (!owner || owner.id === caller.taskId || !mayReturn(s, owner) || unnamed(s, owner, caller)) return undefined;
  const opener = s.openers.get(id);
  return !caller.taskId && opener?.session !== undefined && opener.session === caller.session ? undefined : owner;
}

/** A tab a person opened or used, or one nobody knows the origin of. */
export function personsTab(s: State, id: number): boolean {
  const ownership = s.tabOwnership.get(id) ?? s.parked.get(id)?.ownership, opener = s.openers.get(id) ?? s.parked.get(id)?.opener;
  return Boolean(ownership?.touched) || opener?.agent === 'human' || opener?.source === 'local-ui' || (!opener && !ownership?.taskId);
}

export function assertMayClose(s: State, id: number): void {
  const owner = othersTask(s, id);
  if (!owner) return;
  throw new WaymarkError('TAB_OWNED_BY_OTHER_TASK', `Tab ${id} belongs to ${owner.name} (${owner.client.label}), which ${activeTask(owner) ? 'is at work' : 'is quiet and may go on'}. It was not closed.`, {
    page: id, taskId: owner.id, hint: 'Close your own tabs with {"action": "close", "filter": {"task": "mine"}}. If this one has to go, ask the person or the agent it belongs to. If it is your own script or terminal that opened it, give all its commands the same name: --session NAME, or WAYMARK_SESSION=NAME in its environment.'
  });
}

/** Every tab here that another task may still need, for an engine shard: it does not know who can still come back. */
export const othersTabs = (s: State): number[] => [...s.tabOwnership.keys()].filter(id => othersTask(s, id));

/** What closing by a filter did. `kept`: tabs the filter fits that are not the caller's to close. */
export interface ClosedTabs { closed: number[]; errors: Array<Record<string, unknown>>; kept?: { otherTasks: number[]; user: number[] } }

export function closedTabs({ closed, errors, kept = { otherTasks: [], user: [] } }: ClosedTabs, more?: ClosedTabs): ClosedTabs {
  const all = { otherTasks: [...kept.otherTasks, ...more?.kept?.otherTasks ?? []], user: [...kept.user, ...more?.kept?.user ?? []] };
  return { closed: [...closed, ...more?.closed ?? []], errors: [...errors, ...more?.errors ?? []], ...(all.otherTasks.length || all.user.length ? { kept: all } : {}) };
}
