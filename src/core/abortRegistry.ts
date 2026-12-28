import { AsyncLocalStorage } from 'node:async_hooks';
import { WaymarkError } from '../errors.js';

export interface AbortScope {
  pageId?: number;
  taskId?: string;
  callId?: string;
}

interface Entry {
  controller: AbortController;
  scope: AbortScope;
}

/** What a person did to running work; `update` is Waymark itself, which ends for the next one (#142). */
export type ControlCause = 'update' | 'pause' | 'emergency_stop' | 'tab_takeover' | 'task_takeover';
export interface ControlEvent { epoch: number; by: ControlCause; at: string }

/**
 * Tracks active in-flight action controllers so Pause AI, Tab/Task Takeover,
 * double-Escape interrupt, or Shard cancel frames can abort running waits,
 * pointer trajectories, and human typing in milliseconds.
 */
export class AbortRegistry {
  private entries = new Set<Entry>();
  /** Counts what a person did to running work, and never goes back: a pause that was resumed since still happened (#175). */
  private epoch = 0;
  private lastAll?: ControlEvent;
  private readonly lastOfPage = new Map<number, ControlEvent>();
  private readonly lastOfTask = new Map<string, ControlEvent>();

  get controlEpoch(): number { return this.epoch; }

  /** The latest thing a person did to this page, this task or everything after `epoch`; undefined when nothing. */
  changedSince(epoch: number, scope: AbortScope = {}): ControlEvent | undefined {
    const events = [this.lastAll, scope.pageId === undefined ? undefined : this.lastOfPage.get(scope.pageId), scope.taskId === undefined ? undefined : this.lastOfTask.get(scope.taskId)];
    return events.filter((event): event is ControlEvent => event !== undefined && event.epoch > epoch).sort((a, b) => b.epoch - a.epoch)[0];
  }

  /** A closed page takes no more input. */
  forgetPage(pageId: number): void { this.lastOfPage.delete(pageId); }

  private noted(by: ControlCause): ControlEvent { return { epoch: ++this.epoch, by, at: new Date().toISOString() }; }

  register(scope: AbortScope): { signal: AbortSignal; dispose: () => void } {
    const entry: Entry = { controller: new AbortController(), scope };
    this.entries.add(entry);
    return {
      signal: entry.controller.signal,
      dispose: () => { this.entries.delete(entry); }
    };
  }

  abortPage(pageId: number, message = 'Action interrupted by operator.', by: ControlCause = 'tab_takeover'): number {
    this.lastOfPage.set(pageId, this.noted(by));
    return this.abortMatching(e => e.scope.pageId === pageId, message);
  }

  abortTask(taskId: string, message = 'Task interrupted by operator.', by: ControlCause = 'task_takeover'): number {
    this.lastOfTask.set(taskId, this.noted(by));
    return this.abortMatching(e => e.scope.taskId === taskId, message);
  }

  abortAll(message = 'All AI actions interrupted by operator.', by: ControlCause = 'emergency_stop'): number {
    this.lastAll = this.noted(by);
    return this.abortMatching(() => true, message, by === 'update' ? 'CONNECTION_LOST' : 'USER_ABORTED');
  }

  activeCount(): number {
    return this.entries.size;
  }

  private abortMatching(predicate: (entry: Entry) => boolean, message: string, code: 'USER_ABORTED' | 'CONNECTION_LOST' = 'USER_ABORTED'): number {
    let count = 0;
    const err = new WaymarkError(code, message);
    for (const entry of [...this.entries]) {
      if (!predicate(entry)) continue;
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(err);
        count++;
      }
    }
    return count;
  }
}

interface ControlTicket { registry: AbortRegistry; epoch: number }
const tickets = new AsyncLocalStorage<ControlTicket>();

/**
 * Remember where the person's control stood when a call came in. Work inside it (the steps of a batch, the acts of a
 * workflow) keeps the first one: it was all planned for the page as it was then.
 */
export function withControl<T>(registry: AbortRegistry, work: () => T): T {
  return tickets.getStore()?.registry === registry ? work() : tickets.run({ registry, epoch: registry.controlEpoch }, work);
}

const CAUSES: Record<ControlCause, string> = {
  update: 'updated Waymark',
  pause: 'paused automation', emergency_stop: 'stopped all AI actions',
  tab_takeover: 'took over this tab', task_takeover: 'took over this task'
};

/** Why the current call may send nothing more, when a person took control after it came in and gave it back since. */
export function controlChange(scope: AbortScope): WaymarkError | undefined {
  const ticket = tickets.getStore(), event = ticket?.registry.changedSince(ticket.epoch, scope);
  return event && new WaymarkError('CONTROL_CHANGED', `The user ${CAUSES[event.by]} after this call had begun, and may have changed the page. What was not sent by then was not sent. Take a fresh snapshot and decide again; a new call works normally.`, {
    ...(scope.pageId === undefined ? {} : { page: scope.pageId }), by: event.by, at: event.at
  });
}

/** Combine an optional external call signal with an internal interruption signal. */
export function combineSignals(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const active = signals.filter((s): s is AbortSignal => Boolean(s));
  if (!active.length) return undefined;
  if (active.length === 1) return active[0];
  return AbortSignal.any(active);
}

/** Throw WaymarkError('USER_ABORTED') when a signal aborted with an explicit WaymarkError or abort request. */
export function throwIfUserAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof WaymarkError) throw signal.reason;
  throw new WaymarkError('USER_ABORTED', typeof signal.reason === 'string' && signal.reason ? signal.reason : 'Action aborted.');
}

/** Sleep that wakes immediately if `signal` aborts. */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throwIfUserAborted(signal);
  }
  const wait = Math.max(0, Math.round(ms));
  if (wait <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      try { throwIfUserAborted(signal); } catch (err) { reject(err); }
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, wait);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
