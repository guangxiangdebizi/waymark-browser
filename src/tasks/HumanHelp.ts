import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { WaymarkError } from '../errors.js';
import { activeTask, type TaskStore } from './TaskStore.js';

export type HelpKind = 'login' | 'captcha' | 'approval' | 'other';
export interface HelpInput { kind: HelpKind; reason: string; page?: number }
export interface HelpRequest extends HelpInput {
  id: string; taskId: string; status: 'pending' | 'claimed' | 'resolved' | 'cancelled';
  createdAt: string; endedAt?: string; note?: string; challengeId?: string; test?: true;
}

export const openHelp = (item: HelpRequest) => item.status === 'pending' || item.status === 'claimed';

export class HumanHelp extends EventEmitter {
  private readonly items = new Map<string, HelpRequest>();
  constructor(private readonly tasks: TaskStore) {
    super();
    tasks.on('finished', task => {
      for (const item of this.list()) if (item.taskId === task.id && openHelp(item)) this.finish(item.id, 'cancelled', 'Task ended');
    });
    tasks.on('removed', id => {
      for (const [key, item] of this.items) if (item.taskId === id) this.items.delete(key);
    });
  }

  list(): HelpRequest[] { return [...this.items.values()].reverse(); }
  pending(page: number): HelpRequest | undefined { return this.list().find(item => item.page === page && openHelp(item)); }
  byChallenge(id: string): HelpRequest | undefined { return this.list().find(item => item.challengeId === id); }

  claim(id: string): HelpRequest | undefined {
    const item = this.items.get(id);
    if (item?.status === 'pending') {
      item.status = 'claimed';
      this.emit('change', item);
    }
    return item;
  }

  request(taskId: string, input: HelpInput, challengeId?: string): HelpRequest {
    const task = this.tasks.get(taskId);
    if (!task || !activeTask(task)) throw new WaymarkError('TASK_STOPPED', 'This task is not active.');
    const existing = challengeId ? this.byChallenge(challengeId) : undefined;
    if (existing) return existing;
    const item: HelpRequest = { id: randomUUID(), taskId, ...input, createdAt: new Date().toISOString(), status: 'pending', challengeId };
    this.items.set(item.id, item);
    this.refresh(taskId);
    this.emit('change', item);
    return item;
  }

  finish(id: string, status: 'resolved' | 'cancelled', note?: string): HelpRequest | undefined {
    const item = this.items.get(id);
    if (!item || !openHelp(item)) return item;
    item.status = status;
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
