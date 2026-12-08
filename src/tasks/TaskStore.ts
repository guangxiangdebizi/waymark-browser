import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WaymarkError } from '../errors.js';

export type TaskStatus = 'working' | 'waiting_human' | 'done' | 'stopped' | 'failed';
export type LookKind = 'login' | 'captcha' | 'approval' | 'other' | 'error';
export type TaskClientKind = 'claude-code' | 'codex' | 'cursor' | 'vscode' | 'workbuddy' | 'cli' | 'unknown';
export interface TaskClient { kind: TaskClientKind; label: string; version?: string }
export interface GroupStyle { name?: string; color?: string; collapsed?: boolean }
export interface Task {
  id: string;
  name: string;
  client: TaskClient;
  mcpSession?: string;
  groupId: string;
  group?: GroupStyle;
  profile: string;
  status: TaskStatus;
  startedAt: string;
  endedAt?: string;
  lastActivityAt: string;
  currentStep?: string;
  sites: string[];
  stats: { actions: number; failed: number; tokensEst: number; secondsSaved: number };
  needsLook?: { kind: LookKind; reason: string; pageId?: number; since: string; helpId?: string };
  thumbnails: string[];
}

const styles: Record<TaskClientKind, [string, string]> = {
  'claude-code': ['Claude Code', '#C36346'], codex: ['Codex', '#267963'], cursor: ['Cursor', '#6454A7'],
  vscode: ['VS Code', '#2176BA'], workbuddy: ['WorkBuddy', '#9C3C86'], cli: ['Waymark CLI', '#6C6D30'],
  unknown: ['Unknown', '#626F7D']
};
export const taskColor = (kind: TaskClientKind) => styles[kind][1];
export function identifyTaskClient(info?: { name?: string; version?: string }, cliHeader?: string): TaskClient {
  const cli = /^cli\/([^\s/]{1,40})$/i.exec(cliHeader ?? '');
  const name = info?.name?.trim() ?? '';
  const rules: [TaskClientKind, RegExp][] = [
    ['claude-code', /^(?:claude[-_ ]code|claude-cli)$/i], ['codex', /^codex(?:[-_ ].+)?$/i],
    ['cursor', /^cursor(?:[-_ ].+)?$/i], ['vscode', /^(?:vs[-_ ]?code|visual studio code)(?:[-_ ].+)?$/i],
    ['workbuddy', /^work[-_ ]?buddy(?:[-_ ].+)?$/i], ['cli', /^waymark[-_ ]cli$/i]
  ];
  const kind = cli ? 'cli' : rules.find(([, pattern]) => pattern.test(name))?.[0] ?? 'unknown';
  return { kind, label: kind === 'unknown' && name ? name.slice(0, 80) : styles[kind][0], version: cli?.[1] ?? info?.version?.slice(0, 40) };
}

export const activeTask = (task: Task) => task.status === 'working' || task.status === 'waiting_human';
export const TASK_IDLE_MS = 15 * 60_000;

export class TaskStore extends EventEmitter {
  private readonly tasks = new Map<string, Task>();
  private readonly bindings = new Map<string, string>();
  private readonly groups = new Map<string, string>();
  private readonly named = new Set<string>();
  private readonly recentPage = new Map<string, number>();

  constructor(private readonly directory: string, private readonly now = () => Date.now(), private readonly browsingLabel = () => 'Browsing') {
    super();
    mkdirSync(directory, { recursive: true });
    for (const file of readdirSync(directory)) {
      if (!/^[a-f0-9]{8}\.json$/.test(file)) continue;
      try {
        const { task, named } = JSON.parse(readFileSync(join(directory, file), 'utf8')) as { task: Task; named: boolean };
        if (task.id + '.json' !== file) continue;
        this.tasks.set(task.id, task);
        this.groups.set(task.groupId, task.id);
        if (named) this.named.add(task.id);
        if (activeTask(task)) this.finish(task.id, 'done');
      } catch { /* ignore unreadable history, leaving its file intact */ }
    }
  }

  get(id: string): Task | undefined { return this.tasks.get(id); }
  forSession(session?: string): Task | undefined { const id = session && this.bindings.get(session); return id ? this.get(id) : undefined; }
  ordered(): Task[] { return [...this.tasks.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id)); }
  page(id: string): number | undefined { return this.recentPage.get(id); }

  prune(cutoff: string, withTabs: ReadonlySet<string>): number {
    const bound = new Set(this.bindings.values());
    let removed = 0;
    for (const task of this.tasks.values()) {
      if (activeTask(task) || !task.endedAt || task.endedAt >= cutoff || bound.has(task.id) || withTabs.has(task.id)) continue;
      unlinkSync(join(this.directory, task.id + '.json'));
      this.tasks.delete(task.id);
      this.groups.delete(task.groupId);
      this.named.delete(task.id);
      this.recentPage.delete(task.id);
      this.emit('removed', task.id);
      removed++;
    }
    return removed;
  }

  connect(session: string, client: TaskClient, mcp = false, renew = false): Task {
    const old = this.forSession(session);
    if (old && !(renew && old.status === 'done')) return old;
    let id: string;
    do { id = randomUUID().slice(0, 8); } while (this.tasks.has(id));
    const now = this.iso();
    const task: Task = {
      id, name: this.browsingLabel(), client, groupId: randomUUID(), profile: 'default', status: 'working',
      ...(mcp ? { mcpSession: session } : {}), startedAt: now, lastActivityAt: now,
      sites: [], stats: { actions: 0, failed: 0, tokensEst: 0, secondsSaved: 0 }, thumbnails: []
    };
    this.tasks.set(id, task);
    this.bindings.set(session, id);
    this.groups.set(task.groupId, id);
    this.save(task);
    return task;
  }

  rebind(session: string, groupId: string, mcp: boolean): Task {
    const id = this.groups.get(groupId);
    const target = id && this.get(id);
    const current = this.forSession(session);
    if (current?.status === 'stopped' || target && (target.status === 'stopped' || target.status === 'failed')) throw new WaymarkError('TASK_STOPPED', 'This task cannot be resumed.');
    if (!target) throw new WaymarkError('USAGE', 'Unknown groupId.');
    if (target === current) return target;
    if (activeTask(target)) throw new WaymarkError('TAB_OWNED_BY_OTHER_TASK', 'This group still has an active session.');
    if (current && current.client.kind !== target.client.kind) throw new WaymarkError('TAB_OWNED_BY_OTHER_TASK', 'The group belongs to another client kind.');
    if (current) this.finish(current.id, 'done');
    this.bindings.set(session, target.id);
    target.mcpSession = mcp ? session : undefined;
    if (!activeTask(target)) { target.status = 'working'; delete target.endedAt; }
    this.touch(target.id);
    return target;
  }

  rename(id: string, name: string): void {
    const task = this.get(id);
    if (!task) return;
    this.named.add(id);
    task.name = name;
    this.touch(id);
  }

  styleGroup(task: Task, style: GroupStyle): void {
    task.group = { ...task.group, ...style };
    this.touch(task.id);
  }

  touch(id: string, step?: string): void {
    const task = this.get(id);
    if (task) {
      task.lastActivityAt = this.iso();
      if (step) task.currentStep = step;
      this.save(task);
    }
  }

  record(id: string, step: string, data: { page?: number; url?: string; profile?: string; failed?: boolean; chars: number; secondsSaved?: number; thumbnail?: string }): void {
    const task = this.get(id);
    if (!task) return;
    if (data.page !== undefined) this.recentPage.set(id, data.page);
    if (data.profile && task.stats.actions === 0) task.profile = data.profile;
    if (data.url) {
      try {
        const url = new URL(data.url);
        if (url.protocol === 'https:' || url.protocol === 'http:') {
          if (!task.sites.length && !this.named.has(id)) task.name = `${this.browsingLabel()} ${url.hostname}`;
          if (!task.sites.includes(url.origin)) task.sites.push(url.origin);
        }
      } catch { /* not an origin */ }
    }
    task.currentStep = step;
    task.stats.actions++;
    task.stats.failed += Number(!!data.failed);
    task.stats.tokensEst += Math.ceil(data.chars / 4);
    task.stats.secondsSaved += Math.max(0, data.secondsSaved ?? 0);
    if (data.thumbnail && !task.thumbnails.includes(data.thumbnail)) task.thumbnails.push(data.thumbnail);
    this.touch(id);
  }

  look(id: string, needsLook?: Task['needsLook']): void {
    const task = this.get(id);
    if (!task || !activeTask(task)) return;
    task.status = needsLook ? 'waiting_human' : 'working';
    task.needsLook = needsLook;
    this.touch(id);
  }

  disconnect(session: string): void {
    const task = this.forSession(session);
    this.bindings.delete(session);
    if (task && ![...this.bindings.values()].includes(task.id)) this.finish(task.id, 'done');
  }

  expire(): void {
    for (const task of this.tasks.values()) {
      if (activeTask(task) && this.now() - Date.parse(task.lastActivityAt) >= TASK_IDLE_MS) this.finish(task.id, 'done');
    }
  }

  finish(id: string, status: 'done' | 'stopped' | 'failed'): Task | undefined {
    const task = this.get(id);
    if (!task || (!activeTask(task) && status !== 'stopped') || task.status === 'stopped') return task;
    task.status = status;
    task.endedAt = this.iso();
    delete task.needsLook;
    this.save(task);
    this.emit('finished', task);
    return task;
  }

  private iso(): string { return new Date(this.now()).toISOString(); }
  private save(task: Task): void {
    const file = join(this.directory, `${task.id}.json`);
    const temporary = file + '.tmp';
    writeFileSync(temporary, JSON.stringify({ task, named: this.named.has(task.id) }));
    renameSync(temporary, file);
    this.emit('task', task);
  }
}
