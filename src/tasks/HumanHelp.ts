import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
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
      for (const item of this.list()) if (item.taskId === task.id && openHelp(item)) this.finish(item.id, 'cancelled', 'Task ended');
      for (const [page, item] of this.accountChecks) if (item.taskId === task.id) this.accountChecks.delete(page);
    });
    tasks.on('removed', id => {
      for (const [key, item] of this.items) if (item.taskId === id) this.items.delete(key);
    });
  }

  list(): HelpRequest[] { return [...this.items.values()].reverse(); }
  pending(page: number): HelpRequest | undefined { return this.list().find(item => item.page === page && openHelp(item)); }
  byChallenge(id: string): HelpRequest | undefined { return this.list().find(item => item.challengeId === id); }

  hostLogin(id: string): HelpRequest | undefined {
    const item = this.items.get(id);
    return item?.accountCheck ? item : undefined;
  }

  awaitingAccount(page: number): HelpRequest | undefined { return this.accountChecks.get(page); }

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

  requestHostLogin(taskId: string, page: number): HelpRequest {
    return this.create(taskId, { kind: 'login', page, reason: 'Sign in on this tab, then return control here or in the originating chat.' }, undefined, true);
  }

  private create(taskId: string, input: HelpInput, challengeId?: string, hostLogin = false): HelpRequest {
    const task = this.tasks.get(taskId);
    if (!task || !activeTask(task)) throw new WaymarkError('TASK_STOPPED', 'This task is not active.');
    const existing = challengeId ? this.byChallenge(challengeId) : undefined;
    if (existing) return existing;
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

  async wait(id: string, taskId: string | undefined, timeoutMs = 60_000, signal?: AbortSignal): Promise<HelpRequest> {
    const item = this.items.get(id);
    if (!item || item.taskId !== taskId) throw new WaymarkError('USAGE', 'Unknown help request for this task.');
    if (!openHelp(item) || signal?.aborted) return item;
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        this.off(id, finish);
        signal?.removeEventListener('abort', finish);
        resolve(item);
      };
      const timer = setTimeout(finish, Math.max(0, Math.min(timeoutMs, 60_000)));
      this.once(id, finish);
      signal?.addEventListener('abort', finish, { once: true });
    });
  }

  private refresh(taskId: string): void {
    const item = this.list().find(help => help.taskId === taskId && openHelp(help));
    this.tasks.look(taskId, item && { kind: item.kind, reason: item.reason, pageId: item.page, since: item.createdAt, helpId: item.id });
  }
}
