import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WaymarkError } from '../errors.js';

export type TaskStatus = 'working' | 'waiting_human' | 'done' | 'idle' | 'stopped' | 'failed';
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
export const TASK_DISCONNECT_MS = 2 * 60_000;
const taskFile = /^[a-f0-9]{8}\.json$/;

export class TaskStore extends EventEmitter {
  private readonly tasks = new Map<string, Task>();
  private readonly bindings = new Map<string, string>();
  private readonly groups = new Map<string, string>();
  private readonly named = new Set<string>();
  private readonly recentPage = new Map<string, number>();
  private readonly disconnected = new Map<string, number>();
  private readonly inFlight = new Map<string, number>();
  /** Whether an idle task keeps its tabs and resumes for its session (tidyOnIdle off); set by the server. */
  keepIdle = () => false;

  constructor(private readonly directory: string, private readonly now = () => Date.now(), private readonly browsingLabel = () => 'Browsing') {
    super();
    mkdirSync(directory, { recursive: true });
    for (const file of readdirSync(directory)) {
      const stored = this.read(file);
      if (stored && activeTask(stored.task)) {
        const { task, named } = stored;
        this.tasks.set(task.id, task);
        this.groups.set(task.groupId, task.id);
        if (named) this.named.add(task.id);
        this.finish(task.id, 'done');
      }
    }
  }

  get(id: string): Task | undefined { return this.tasks.get(id) ?? this.read(`${id}.json`)?.task; }
  forSession(session?: string): Task | undefined { const id = session && this.bindings.get(session); return id ? this.get(id) : undefined; }
  active(): Task[] { return [...this.tasks.values()]; }
  ordered(): Task[] {
    return [...this.history()].sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id));
  }
  page(id: string): number | undefined { return this.recentPage.get(id); }

  prune(cutoff: string, withTabs: ReadonlySet<string>): number {
    const bound = new Set(this.bindings.values());
    let removed = 0;
    for (const task of this.history()) {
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
    // A task that only went quiet and kept its tabs is picked up again by the session that ran it.
    if (old?.status === 'idle' && this.keepIdle()) return this.resume(old);
    if (old && old.status !== 'idle' && !(renew && old.status === 'done')) return old;
    let id: string;
    do { id = randomUUID().slice(0, 8); } while (this.get(id));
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
    const target = id ? this.tasks.get(id) : this.findGroup(groupId);
    const current = this.forSession(session);
    if (current?.status === 'stopped' || target && (target.status === 'stopped' || target.status === 'failed' || target.status === 'idle')) throw new WaymarkError('TASK_STOPPED', 'This task cannot be resumed.');
    if (!target) throw new WaymarkError('USAGE', 'Unknown groupId.');
    if (target === current) return target;
    if (activeTask(target) && !this.disconnected.has(target.id)) throw new WaymarkError('TAB_OWNED_BY_OTHER_TASK', 'This group still has an active session.');
    if (current && (current.client.kind !== target.client.kind || current.client.label !== target.client.label)) throw new WaymarkError('TAB_OWNED_BY_OTHER_TASK', 'The group belongs to another client.');
    if (current) this.finish(current.id, 'done');
    this.bindings.set(session, target.id);
    this.disconnected.delete(target.id);
    target.mcpSession = mcp ? session : undefined;
    if (!activeTask(target)) {
      if (this.read(`${target.id}.json`)?.named) this.named.add(target.id);
      target.status = 'working'; delete target.endedAt;
      this.tasks.set(target.id, target);
      this.groups.set(target.groupId, target.id);
    }
    this.touch(target.id);
    return target;
  }

  private resume(task: Task): Task {
    if (this.read(`${task.id}.json`)?.named) this.named.add(task.id);
    task.status = 'working';
    delete task.endedAt;
    this.tasks.set(task.id, task);
    this.groups.set(task.groupId, task.id);
    this.emit('resumed', task);
    this.touch(task.id);
    return task;
  }

  rename(id: string, name: string): void {
    const task = this.tasks.get(id);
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
    const task = this.tasks.get(id);
    if (task) {
      task.lastActivityAt = this.iso();
      if (step) task.currentStep = step;
      this.save(task);
    }
  }

  record(id: string, step: string, data: { page?: number; url?: string; profile?: string; failed?: boolean; chars: number; secondsSaved?: number; thumbnail?: string }): void {
    const task = this.tasks.get(id);
    if (!task || !activeTask(task)) return;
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

  disconnect(session: string, grace = TASK_DISCONNECT_MS): void {
    const task = this.forSession(session);
    this.bindings.delete(session);
    if (!task || !activeTask(task) || [...this.bindings.values()].includes(task.id)) return;
    if (grace <= 0 && !this.inFlight.has(task.id)) this.finish(task.id, 'done');
    else this.disconnected.set(task.id, this.now() + grace);
  }

  beginCall(id: string): () => void {
    this.inFlight.set(id, (this.inFlight.get(id) ?? 0) + 1);
    const startedAt = this.now();
    return () => {
      const n = (this.inFlight.get(id) ?? 1) - 1;
      if (n) this.inFlight.set(id, n); else this.inFlight.delete(id);
      if (this.now() - startedAt >= 1000) this.touch(id);
    };
  }

  expire(idleMs = TASK_IDLE_MS): void {
    const now = this.now();
    for (const task of this.tasks.values()) {
      if (!activeTask(task) || this.inFlight.has(task.id)) continue;
      const until = this.disconnected.get(task.id);
      if (until !== undefined) {
        if (now >= until) this.finish(task.id, 'done');
      } else if (idleMs > 0 && now - Date.parse(task.lastActivityAt) >= idleMs) this.finish(task.id, 'idle');
    }
  }

  finish(id: string, status: 'done' | 'idle' | 'stopped' | 'failed', closeTabs?: boolean): Task | undefined {
    const task = this.get(id);
    if (!task || (!activeTask(task) && status !== 'stopped') || task.status === 'stopped') return task;
    task.status = status;
    task.endedAt = this.iso();
    this.disconnected.delete(id);
    if (status !== 'idle' || !this.keepIdle()) this.recentPage.delete(id);
    delete task.needsLook;
    this.save(task, this.named.has(id) || !!this.read(`${id}.json`)?.named);
    this.tasks.delete(id);
    this.groups.delete(task.groupId);
    this.named.delete(id);
    this.emit('finished', task, closeTabs);
    return task;
  }

  private read(file: string): { task: Task; named: boolean } | undefined {
    if (!taskFile.test(file)) return;
    try {
      const stored = JSON.parse(readFileSync(join(this.directory, file), 'utf8')) as { task: Task; named: boolean };
      if (stored.task.id + '.json' === file) return stored;
    } catch { /* keep unreadable files intact */ }
  }

  private *history(): Iterable<Task> {
    for (const file of readdirSync(this.directory)) {
      const task = this.tasks.get(file.slice(0, -5)) ?? this.read(file)?.task;
      if (task) yield task;
    }
  }

  private findGroup(groupId: string): Task | undefined {
    for (const task of this.history()) if (task.groupId === groupId) return task;
  }

  private iso(): string { return new Date(this.now()).toISOString(); }
  private save(task: Task, named = this.named.has(task.id)): void {
    const file = join(this.directory, `${task.id}.json`);
    const temporary = file + '.tmp';
    writeFileSync(temporary, JSON.stringify({ task, named }));
    renameSync(temporary, file);
    this.emit('task', task);
  }
}
