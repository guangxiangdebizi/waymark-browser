import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { timerMs } from '../core/deadline.js';
import { WaymarkError } from '../errors.js';
import { activeTask, openHelp, type HelpInput, type HelpKind, type HelpRequest, type HumanHelpPort } from '../core/taskPorts.js';
import type { TaskStore } from './TaskStore.js';
export { openHelp, type HelpInput, type HelpKind, type HelpRequest, type HumanHelpPort };

export class HumanHelp extends EventEmitter implements HumanHelpPort {
  private readonly items = new Map<string, HelpRequest>();
  private readonly accountChecks = new Map<number, HelpRequest>();
  constructor(private readonly tasks: TaskStore) {
    super();
    tasks.on('finished', task => {
      if (task.status === 'idle' && tasks.keepIdle()) return;
      for (const item of this.list()) if (item.taskId === task.id && openHelp(item)) this.finish(item.id, 'cancelled', 'Task ended');
      for (const [page, item] of this.accountChecks) if (item.taskId === task.id) this.accountChecks.delete(page);
    });
    tasks.on('resumed', task => this.refresh(task.id));
    tasks.on('removed', id => {
      for (const [key, item] of this.items) if (item.taskId === id) this.items.delete(key);
    });
  }

  /** Open requests and pending account checks, for the process that goes on after a planned restart (#142). */
  remember(): HelpRequest[] { return [...this.items.values()].filter(item => openHelp(item) || this.accountChecks.get(item.page ?? -1) === item); }

  recall(items: HelpRequest[]): void {
    for (const item of items) {
      if (!this.tasks.get(item.taskId)) continue;
      this.items.set(item.id, item);
      if (item.accountCheck === 'required' && item.status === 'resolved' && item.page !== undefined) this.accountChecks.set(item.page, item);
    }
  }

  /** Tells of every open request once more: a window that is new has heard of none. */
  tellAgain(): void { for (const item of this.items.values()) if (openHelp(item)) this.emit('change', item); }

  list(): HelpRequest[] { return [...this.items.values()].reverse(); }
  pending(page: number): HelpRequest | undefined { return this.list().find(item => item.page === page && openHelp(item)); }
  byChallenge(id: string): HelpRequest | undefined { return this.list().find(item => item.challengeId === id); }

  hostLogin(id: string): HelpRequest | undefined {
    const item = this.items.get(id);
    return item?.accountCheck ? item : undefined;
  }

  awaitingAccount(page: number): HelpRequest | undefined { return this.accountChecks.get(page); }

  clearAccountCheck(page: number): void { this.accountChecks.delete(page); }

  verifyAccount(item: HelpRequest): void {
    if (item.page === undefined || this.accountChecks.get(item.page) !== item) throw new Error('No pending account check');
    this.accountChecks.delete(item.page);
    item.accountCheck = 'verified';
  }

  claim(id: string): HelpRequest | undefined {
    const item = this.items.get(id);
    if (item?.status === 'pending') {
      item.status = 'claimed';
      this.emit('change', item);
    }
    return item;
  }

  request(taskId: string, input: HelpInput, challengeId?: string): HelpRequest {
    return this.create(taskId, input, challengeId);
  }

  requestHostLogin(taskId: string, page: number, warning?: string): HelpRequest {
    const reason = 'Sign in on this tab, then return control here or in the originating chat.';
    return this.create(taskId, { kind: 'login', page, reason: warning ? `${reason}\n${warning}` : reason }, undefined, true);
  }

  private create(taskId: string, input: HelpInput, challengeId?: string, hostLogin = false): HelpRequest {
    const task = this.tasks.get(taskId);
    if (!task || !activeTask(task)) throw new WaymarkError('TASK_STOPPED', 'This task is not active.');
    const existing = challengeId ? this.byChallenge(challengeId) : undefined;
    if (existing) return existing;
    if (input.page !== undefined) {
      const onPage = this.pending(input.page);
      if (onPage) {
        // Single active lock per tab (#78); never let a plain MCP request overwrite/downgrade a #58 hostLogin lock.
        if (onPage.accountCheck || hostLogin) return onPage;
        onPage.kind = input.kind;
        onPage.reason = input.reason;
        if (challengeId && !onPage.challengeId) onPage.challengeId = challengeId;
        this.refresh(onPage.taskId);
        this.emit('change', onPage);
        return onPage;
      }
    }
    const item: HelpRequest = { id: randomUUID(), taskId, ...input, createdAt: new Date().toISOString(), status: 'pending', challengeId };
    if (hostLogin) item.accountCheck = 'required';
    this.items.set(item.id, item);
    this.refresh(taskId);
    this.emit('change', item);
    return item;
  }

  finish(id: string, status: 'resolved' | 'cancelled', note?: string): HelpRequest | undefined {
    const item = this.items.get(id);
    if (!item || !openHelp(item)) return item;
    item.status = status;
    if (item.accountCheck && item.page !== undefined && status === 'resolved') this.accountChecks.set(item.page, item);
    item.note = note;
    item.endedAt = new Date().toISOString();
    this.refresh(item.taskId);
    this.emit('change', item);
    this.emit(id, item);
    return item;
  }

  private canAccess(item: HelpRequest, taskId: string | undefined): boolean {
    if (taskId === undefined || item.taskId === taskId) return true;
    const caller = this.tasks.get(taskId);
    if (!caller) return false;
    const owner = this.tasks.get(item.taskId);
    if (!owner) return true;
    return caller.client.kind === owner.client.kind || caller.client.kind === 'cli' || owner.client.kind === 'cli'
      || caller.client.kind === 'unknown' || owner.client.kind === 'unknown';
  }

  cancel(id: string, taskId: string | undefined, note = 'Cancelled by caller'): HelpRequest {
    const item = this.items.get(id);
    if (!item || !this.canAccess(item, taskId)) throw new WaymarkError('USAGE', 'Unknown help request for this task.');
    return this.finish(item.id, 'cancelled', note) ?? item;
  }

  async wait(id: string, taskId: string | undefined, timeoutMs = 60_000, signal?: AbortSignal): Promise<HelpRequest> {
    const item = this.items.get(id);
    if (!item || !this.canAccess(item, taskId)) throw new WaymarkError('USAGE', 'Unknown help request for this task.');
    if (!openHelp(item) || signal?.aborted) return item;
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        this.off(id, finish);
        signal?.removeEventListener('abort', finish);
        resolve(item);
      };
      const timer = setTimeout(finish, timerMs(Math.max(0, timeoutMs)));
      this.once(id, finish);
      signal?.addEventListener('abort', finish, { once: true });
    });
  }

  private refresh(taskId: string): void {
    const item = this.list().find(help => help.taskId === taskId && openHelp(help));
    this.tasks.look(taskId, item && { kind: item.kind, reason: item.reason, pageId: item.page, since: item.createdAt, helpId: item.id });
  }
}
