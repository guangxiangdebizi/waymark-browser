import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { closeTabs, nameOfTab, suspendTabs, takeClosed, whyNotClose, whyNotSuspend } from '../browser/hygiene/tabActs.js';
import { restoreProfile, trashProfile, whyNotTrash } from '../browser/session/ProfileLifecycle.js';
import { setGroup } from '../browser/session/ProfileTransfer.js';
import type { RuntimeState } from '../browser/session/RuntimeState.js';
import { usage } from '../errors.js';
import { DEFAULT_PROFILE } from '../profiles.js';
import type { Scheduler } from '../schedules/scheduler.js';
import type { ScheduleService } from '../schedules/service.js';
import { Kept, type BulkAct, type BulkKind, type Refusal } from '../tasks/BulkJobs.js';
import type { TaskStore } from '../tasks/TaskStore.js';

/**
 * What one can do to several things at once (#238). An act is here when it is judged for each thing alone and none of them
 * spoils it for the next: one fixed exit for many accounts, for example, is refused for all but the first, so only "any
 * free one" and "any in this region" are here. Each goes through the same function as the act on one thing.
 */
export interface BulkParts { runtime: BrowserRuntime; state: () => RuntimeState; tasks: TaskStore; schedules?: { scheduler: Scheduler; service: ScheduleService } }

const kept = (reason: string | undefined): Refusal | undefined => reason ? { reason } : undefined;
const refused = (error: { message: string; data: Record<string, unknown> } | undefined): Refusal | undefined => error && { reason: String(error.data.reason ?? 'failed'), message: error.message };

function accounts({ runtime, state, tasks }: BulkParts): BulkKind {
  const known = (name: string) => name === DEFAULT_PROFILE || Object.hasOwn(state().config.profiles ?? {}, name);
  /** Between two calls of an agent nothing else says that its account is in use. */
  const working = (name: string) => tasks.active().some(task => task.profile === name);
  const named = (name: string): Refusal | undefined => !known(name) ? { reason: 'gone' } : name === DEFAULT_PROFILE ? { reason: 'default-profile' } : undefined;
  return {
    nameOf: name => name === DEFAULT_PROFILE ? undefined : known(name) ? state().config.profiles?.[name].label ?? name : undefined,
    acts: {
      group: {
        options: ({ group }) => { if (typeof group !== 'string') throw usage('group is a name, or "" for none.'); return { group: group.trim() }; },
        why: name => named(name),
        run: async (name, { group }) => { const { before } = setGroup(state(), name, group); if (before === group) throw new Kept('already'); return before; },
        undo: (name, before) => setGroup(state(), name, before)
      },
      exit: {
        options: ({ node }) => { if (typeof node !== 'string' || !/^(?:auto|region:[A-Za-z]{2}|direct|system)$/.test(node)) throw usage('node is auto, region:US, direct or system. One named node serves one account; give it to that account alone.'); return { node }; },
        // Without this an account that is gone would be made again: assigning an exit to a new name makes a profile.
        why: name => named(name) ?? (working(name) ? { reason: 'working' } : undefined),
        run: (name, { node }) => runtime.network({ action: 'assign', profile: name, node })
      },
      trash: {
        why: name => refused(whyNotTrash(state(), name)) ?? (working(name) ? { reason: 'working' } : undefined),
        run: name => trashProfile(state(), name),
        undo: name => restoreProfile(state(), name)
      },
      restore: { run: name => restoreProfile(state(), name) }
    }
  };
}

function scheduled({ scheduler, service }: NonNullable<BulkParts['schedules']>): BulkKind {
  const { store } = scheduler;
  const why = (needs: (state: ReturnType<typeof store.stateOf>) => string | undefined): BulkAct['why'] => id => { const at = store.stateOf(id); return kept(at === 'gone' ? 'gone' : needs(at)); };
  const listed = (at: string) => at === 'trashed' ? 'in-trash' : at === 'running' ? 'running' : undefined;
  return {
    nameOf: id => store.nameOf(id),
    acts: {
      pause: { why: why(at => listed(at) ?? (at === 'off' ? 'already' : undefined)), run: id => service.enable(id, false), undo: id => service.enable(id, true) },
      resume: { why: why(at => listed(at) ?? (at === 'on' ? 'already' : undefined)), run: id => service.enable(id, true), undo: id => service.enable(id, false) },
      run: { why: why(at => listed(at) ?? undefined), run: id => { if (scheduler.isAsked(id)) throw new Kept('already-asked'); scheduler.ask(id); }, undo: id => { service.stop(id); } },
      trash: { why: why(listed), run: id => service.remove(id), undo: id => service.restore(id) },
      restore: { why: why(at => at === 'trashed' ? undefined : 'not-in-trash'), run: id => service.restore(id) }
    }
  };
}

function tabs({ runtime, state }: BulkParts): BulkKind {
  const one = (id: string) => { const number = Number(id); if (!Number.isSafeInteger(number) || number <= 0) throw new Kept('gone'); return number; };
  const settle = ({ kept: [left] }: { kept: Array<{ reason: string }> }) => { if (left) throw new Kept(left.reason); };
  return {
    nameOf: id => nameOfTab(state(), Number(id)),
    acts: {
      close: {
        // What a person was told would be lost, and wants closed all the same.
        options: ({ anyway }) => anyway === true ? { anyway } : {},
        why: async (id, { anyway }) => anyway ? undefined : kept(await whyNotClose(state(), one(id))),
        run: async (id, { anyway }) => settle(await closeTabs(state(), [one(id)], anyway === true, tab => runtime.tabs('close', tab))),
        undo: async id => {
          const [tab] = takeClosed(state(), [one(id)]);
          if (!tab) throw new Kept('too-late');
          await runtime.tabs('new', undefined, tab.url, { profile: tab.profile, keepOnError: true });
        }
      },
      suspend: { why: async id => kept(await whyNotSuspend(state(), one(id))), run: async id => settle(await suspendTabs(state(), [one(id)])) }
    }
  };
}

/** Deleted is deleted: there is no trash for files, so the console asks first and there is no way back (#292). */
function downloads({ state }: BulkParts): BulkKind {
  const files = () => state().pageDownloads;
  const find = (id: string) => { try { return files().get(id); } catch { return undefined; } };
  return {
    nameOf: id => find(id)?.name,
    acts: { remove: { why: id => { const file = find(id); return kept(!file ? 'gone' : file.status === 'running' ? 'arriving' : undefined); }, run: id => files().remove(id) } }
  };
}

export const bulkKinds = (parts: BulkParts): Record<string, BulkKind> => ({ accounts: accounts(parts), tabs: tabs(parts), downloads: downloads(parts), ...(parts.schedules ? { schedules: scheduled(parts.schedules) } : {}) });
