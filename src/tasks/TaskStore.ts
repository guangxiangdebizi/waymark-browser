import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { readdir, readFile, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { atomicWriteFile, atomicWriteFileSync } from '../core/atomicWrite.js';
import { stillRuns } from '../core/callers.js';
import { eachInTurn } from '../core/files.js';
import { WaymarkError } from '../errors.js';
import { additionalClients, clientKinds } from '../core/clientKinds.js';
import { taskClientName, activeTask, TASK_DISCONNECT_MS, TASK_IDLE_MS, taskColor, type GroupStyle, type LookKind, type Task, type TaskClient, type TaskClientKind, type TaskReach, type TaskStatus, type TaskStorePort } from '../core/taskPorts.js';
export { activeTask, TASK_DISCONNECT_MS, TASK_IDLE_MS, taskColor, type GroupStyle, type LookKind, type Task, type TaskClient, type TaskClientKind, type TaskStatus, type TaskStorePort };

export function identifyTaskClient(info?: { name?: string; version?: string }, cliHeader?: string): TaskClient {
  const cli = /^cli\/([^\s/]{1,40})$/i.exec(cliHeader ?? '');
  const name = info?.name?.trim() ?? '';
  const rules: [TaskClientKind, RegExp][] = [
    ['claude-code', /^(?:claude[-_ ]code|claude-cli)$/i], ['codex', /^codex(?:[-_ ].+)?$/i],
    ['cursor', /^cursor(?:[-_ ].+)?$/i], ['vscode', /^(?:vs[-_ ]?code|visual[-_ ]studio[-_ ]code)(?:[-_ ].+)?$/i],
    ['workbuddy', /^work[-_ ]?buddy(?:[-_ ].+)?$/i], ['cli', /^waymark[-_ ]cli$/i]
  ];
  const kind = cli ? 'cli' : rules.find(([, pattern]) => pattern.test(name))?.[0] ?? clientKinds.find(key => additionalClients[key].name.test(name)) ?? 'unknown';
  return { kind, label: kind === 'unknown' && name ? name.slice(0, 80) : taskClientName(kind), version: cli?.[1] ?? info?.version?.slice(0, 40) };
}

const taskFile = /^[a-f0-9]{8}\.json$/;
const strayTemporary = /^\.[a-f0-9]{8}\.json\.(\d+)\.[a-f0-9]{12}\.tmp$/;
type Stored = { task: Task; named: boolean };

/** Every call of an agent changes the counters of its task twice, and every save waits for the disk. A loss of power may cost this much of them, and never a state or a name. */
const COUNTERS_MS = 2000;
/** All of a task but what changes with every call. */
const lasting = ({ task: { lastActivityAt, currentStep, stats, sites, thumbnails, ...rest }, named }: Stored): string => JSON.stringify([rest, named]);

// A named job or CLI session can come back on another connection, including after a planned restart.
export const returnsByName = (session: string): boolean => /^(?:job|cli):/.test(session);

/** Tasks that go on in the next process after a planned restart (#142). */
export interface TaskMemory { active: string[]; bindings: Array<[string, string]>; stateless: string[]; recentPage: Array<[string, number]> }

/**
 * Saves are asynchronous (atomicWriteFile: unique temp file, fsync, rename with retry), so the payload of every save
 * not yet on disk is kept here, keyed by the file's absolute path. Reads check it before the disk, which keeps the
 * store read-your-writes consistent across instances of this process (finish() then history() or a new TaskStore over
 * the same folder). An entry is cleared when its write lands, unless a newer save replaced it meanwhile. On exit, any
 * payload still pending is written synchronously, so a quick shutdown loses nothing.
 */
const pendingPayloads = new Map<string, Stored>();
let exitHook = false;
function flushPendingOnExit(): void {
  for (const [path, stored] of pendingPayloads) {
    try { atomicWriteFileSync(path, JSON.stringify(stored)); } catch { /* the process is exiting; nothing else to do */ }
  }
}

export class TaskStore extends EventEmitter implements TaskStorePort {
  private readonly tasks = new Map<string, Task>();
  private readonly archived = new Map<string, Stored>();
  private orderedCache?: Task[];
  private readonly bindings = new Map<string, string>();
  private readonly groups = new Map<string, string>();
  private readonly named = new Set<string>();
  private readonly recentPage = new Map<string, number>();
  private readonly disconnected = new Map<string, number>();
  private readonly statelessTasks = new Set<string>();
  /** Tasks named after the program that runs them, a terminal or a script without a name of its own: its number (#319). */
  private readonly programs = new Map<string, number>();
  private readonly inFlight = new Map<string, number>();
  /** Tasks that go quiet as soon as the call that still runs in them has ended (rest). */
  private readonly resting = new Set<string>();
  private readonly writes = new Set<Promise<void>>();
  private readonly lastWrite = new Map<string, Promise<void>>();
  /** What was written last of each task at work, and when. */
  private readonly written = new Map<string, { lasting: string; at: number }>();
  private readonly later = new Map<string, NodeJS.Timeout>();
  /** Files on their way out: they are read as gone. */
  private readonly removing = new Map<string, Promise<void>>();
  /** Whether an idle task keeps its tabs and resumes for its session (tidyOnIdle off); set by the server. */
  keepIdle = () => false;

  /** For a start: the files are read some at a time, and meanwhile this thread is free. */
  static async open(directory: string, now?: () => number, browsingLabel?: () => string, resumed?: TaskMemory): Promise<TaskStore> {
    const texts = new Map<string, string>();
    const files = (await readdir(directory).catch(() => [])).filter(file => taskFile.test(file));
    await eachInTurn(files, async file => { const text = await readFile(join(directory, file), 'utf8').catch(() => undefined); if (text !== undefined) texts.set(file, text); });
    return new TaskStore(directory, now, browsingLabel, resumed, texts);
  }

  private readonly sleeps: Array<{ from: number; to: number }> = [];
  constructor(private readonly directory: string, private readonly now = () => Date.now(), private readonly browsingLabel = () => 'Browsing', resumed?: TaskMemory, texts?: ReadonlyMap<string, string>) {
    super();
    mkdirSync(directory, { recursive: true });
    if (!exitHook) { exitHook = true; process.once('exit', flushPendingOnExit); }
    for (const file of this.files()) {
      const stray = strayTemporary.exec(file);
      if (stray && Number(stray[1]) !== process.pid) rmSync(join(directory, file), { force: true });
      const stored = this.read(file, texts?.get(file));
      if (stored && activeTask(stored.task)) {
        const { task, named } = stored;
        this.tasks.set(task.id, task);
        this.groups.set(task.groupId, task.id);
        if (named) this.named.add(task.id);
        if (!resumed?.active.includes(task.id)) this.finish(task.id, 'done');
      } else if (stored) {
        this.archived.set(stored.task.id, stored);
      }
    }
    if (resumed) this.recall(resumed);
  }

  /** What another process needs to go on with these tasks. `keeps`: the sessions a client can come back to. */
  remember(keeps: (session: string) => boolean): TaskMemory {
    return { active: [...this.tasks.keys()], bindings: [...this.bindings].filter(([session]) => keeps(session)), stateless: [...this.statelessTasks], recentPage: [...this.recentPage] };
  }

  private recall({ bindings, stateless, recentPage }: TaskMemory): void {
    for (const [session, id] of bindings) if (this.get(id)) this.bindings.set(session, id);
    for (const id of stateless) if (this.tasks.has(id)) this.statelessTasks.add(id);
    for (const [id, page] of recentPage) this.recentPage.set(id, page);
    // A client that cannot come back to its session leaves its task as if it had just disconnected.
    const bound = new Set(this.bindings.values());
    for (const id of this.tasks.keys()) if (!bound.has(id)) this.disconnected.set(id, this.now() + TASK_DISCONNECT_MS);
  }

  get(id: string): Task | undefined {
    const active = this.tasks.get(id);
    if (active) return active;
    const cached = this.archived.get(id);
    if (cached) return cached.task;
    const disk = this.read(`${id}.json`);
    if (disk) { this.archived.set(id, disk); this.orderedCache = undefined; return disk.task; }
    return undefined;
  }
  forSession(session?: string): Task | undefined { const id = session && this.bindings.get(session); return id ? this.get(id) : undefined; }
  active(): Task[] { return [...this.tasks.values()]; }
  ordered(): Task[] {
    this.orderedCache ??= [...this.history()].sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id));
    return [...this.orderedCache];
  }
  page(id: string): number | undefined { return this.recentPage.get(id); }
  /** Nobody but this program goes by the name of the task, so when it has ended the task has nobody to come back. */
  ranBy(id: string, pid: number): void { this.programs.set(id, pid); }
  callerEnded(id: string): boolean { const pid = this.programs.get(id); return pid !== undefined && !this.inFlight.has(id) && !stillRuns(pid); }
  isStateless(id: string): boolean { return this.statelessTasks.has(id); }
  /** How whoever began a task can still come back to it. Undefined when its session is over: a new one gets a new task. */
  reach(id: string): TaskReach | undefined {
    const sessions = [...this.bindings].filter(([, task]) => task === id).map(([session]) => session);
    if (!sessions.length) return undefined;
    if (sessions.some(session => session.startsWith('cdp:') || this.get(id)?.mcpSession === session)) return 'session';
    return sessions.some(returnsByName) ? 'name' : 'connection';
  }

  private over(task: Task, cutoff: string, withTabs: ReadonlySet<string>): boolean {
    return !activeTask(task) && Boolean(task.endedAt) && task.endedAt! < cutoff && !withTabs.has(task.id) && ![...this.bindings.values()].includes(task.id);
  }
  /** How many tasks `prune` would forget, and how much their files take. */
  async old(cutoff: string, withTabs: ReadonlySet<string>): Promise<{ count: number; bytes: number }> {
    const found = { count: 0, bytes: 0 };
    await eachInTurn(this.ordered().filter(task => this.over(task, cutoff, withTabs)), async ({ id }) => {
      found.count++;
      found.bytes += await stat(join(this.directory, `${id}.json`)).then(({ size }) => size, () => 0);
    });
    return found;
  }

  /** Forgets tasks that ended before `cutoff`, some at a time, so that thousands of files hold up nobody. */
  async prune(cutoff: string, withTabs: ReadonlySet<string>): Promise<number> {
    let removed = 0;
    await eachInTurn([...this.history()], async task => {
      if (!this.over(task, cutoff, withTabs)) return;
      const gone = this.removeFile(task.id);
      this.tasks.delete(task.id);
      this.archived.delete(task.id);
      this.orderedCache = undefined;
      this.groups.delete(task.groupId);
      this.named.delete(task.id);
      this.recentPage.delete(task.id);
      this.statelessTasks.delete(task.id);
      this.programs.delete(task.id);
      this.emit('removed', task.id);
      removed++;
      await gone;
    });
    return removed;
  }

  connect(session: string, client: TaskClient, mcp = false, renew = false, stateless = !mcp): Task {
    const old = this.forSession(session);
    if (old) this.resting.delete(old.id);
    // A task that only went quiet and kept its tabs is picked up again by the session that ran it.
    if (old?.status === 'idle' && this.keepIdle()) {
      if (!stateless) this.statelessTasks.delete(old.id);
      else this.statelessTasks.add(old.id);
      return this.resume(old);
    }
    if (old && old.status !== 'idle' && !(renew && old.status === 'done')) {
      if (!stateless) this.statelessTasks.delete(old.id);
      return old;
    }
    let id: string;
    do { id = randomUUID().slice(0, 8); } while (this.get(id));
    const now = this.iso();
    const task: Task = {
      id, name: this.browsingLabel(), client, groupId: randomUUID(), profile: 'default', status: 'working',
      ...(mcp ? { mcpSession: session } : {}), startedAt: now, lastActivityAt: now,
      sites: [], stats: { actions: 0, failed: 0, tokensEst: 0, secondsSaved: 0 }, thumbnails: []
    };
    this.tasks.set(id, task);
    this.archived.delete(id);
    this.orderedCache = undefined;
    this.bindings.set(session, id);
    this.groups.set(task.groupId, id);
    if (stateless) this.statelessTasks.add(id); else this.statelessTasks.delete(id);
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
    if (mcp) this.statelessTasks.delete(target.id); else this.statelessTasks.add(target.id);
    if (!activeTask(target)) {
      if (this.archived.get(target.id)?.named ?? this.read(`${target.id}.json`)?.named) this.named.add(target.id);
      target.status = 'working'; delete target.endedAt;
      this.archived.delete(target.id);
      this.tasks.set(target.id, target);
      this.orderedCache = undefined;
      this.groups.set(target.groupId, target.id);
    }
    this.touch(target.id);
    return target;
  }

  private resume(task: Task): Task {
    if (this.archived.get(task.id)?.named ?? this.read(`${task.id}.json`)?.named) this.named.add(task.id);
    task.status = 'working';
    delete task.endedAt;
    this.archived.delete(task.id);
    this.tasks.set(task.id, task);
    this.orderedCache = undefined;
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

  /** The name of a job, until somebody gives the task one of its own. */
  nameJob(id: string, name: string): void { if (!this.named.has(id)) this.rename(id, name); }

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
    if (data.thumbnail && !task.thumbnails.includes(data.thumbnail)) {
      task.thumbnails.push(data.thumbnail);
      if (task.thumbnails.length > 20) task.thumbnails.shift();
    }
    this.touch(id);
  }

  addThumbnail(id: string, file: string): void {
    const task = this.tasks.get(id) ?? this.get(id);
    if (!task || !file || task.thumbnails.includes(file)) return;
    task.thumbnails.push(file);
    if (task.thumbnails.length > 20) task.thumbnails.shift();
    this.save(task, this.named.has(id) || Boolean(this.archived.get(id)?.named));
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
    // Stateless HTTP/CLI sockets close after each request: never trigger tidyOnFinish tab destruction (#75).
    const closeTabs = this.statelessTasks.has(task.id) ? false : undefined;
    if (grace <= 0 && !this.inFlight.has(task.id)) this.finish(task.id, 'done', closeTabs);
    else this.disconnected.set(task.id, this.now() + grace);
  }

  /**
   * The session has said what it had to say and may come back at any time, as a conversation does between two sentences.
   * Its task goes quiet at once instead of after the idle time: it keeps its tabs as an idle one does, and `connect` picks
   * it up again. One that waits for a person goes on waiting, and where idle tasks are tidied it has the usual idle time first.
   */
  rest(session: string): void {
    const task = this.forSession(session);
    if (!task || !activeTask(task) || task.status === 'waiting_human' || !this.keepIdle()) return;
    if (this.inFlight.has(task.id)) this.resting.add(task.id); else this.finish(task.id, 'idle');
  }

  beginCall(id: string): () => void {
    this.inFlight.set(id, (this.inFlight.get(id) ?? 0) + 1);
    const startedAt = this.now();
    return () => {
      const n = (this.inFlight.get(id) ?? 1) - 1;
      if (n) this.inFlight.set(id, n); else this.inFlight.delete(id);
      if (this.now() - startedAt >= 1000) this.touch(id);
      if (!n && this.resting.delete(id)) this.finish(id, 'idle');
    };
  }

  /** The machine slept from `from` to `to` (wall clock). Sleep is not idleness: without this a wake ends every task (#16). */
  noteSleep(from: number, to: number): void {
    const gap = to - from;
    if (!(gap > 0)) return;
    this.sleeps.push({ from, to });
    if (this.sleeps.length > 32) this.sleeps.shift();
    for (const [id, until] of this.disconnected) this.disconnected.set(id, until + gap);
  }

  private awakeSince(start: number, now: number): number {
    let slept = 0;
    for (const { from, to } of this.sleeps) slept += Math.max(0, Math.min(to, now) - Math.max(from, start));
    return now - start - slept;
  }

  expire(idleMs = TASK_IDLE_MS): void {
    const now = this.now();
    for (const task of this.tasks.values()) {
      if (!activeTask(task) || this.inFlight.has(task.id)) continue;
      const until = this.disconnected.get(task.id);
      if (until !== undefined) {
        if (now >= until) this.finish(task.id, 'done', this.statelessTasks.has(task.id) ? false : undefined);
      } else if (idleMs > 0 && this.awakeSince(Date.parse(task.lastActivityAt), now) >= idleMs) this.finish(task.id, 'idle');
    }
  }

  finish(id: string, status: 'done' | 'idle' | 'stopped' | 'failed', closeTabs?: boolean): Task | undefined {
    const task = this.get(id);
    if (!task || (!activeTask(task) && status !== 'stopped') || task.status === 'stopped') return task;
    task.status = status;
    task.endedAt = this.iso();
    this.disconnected.delete(id);
    this.statelessTasks.delete(id);
    if (status !== 'idle' || !this.keepIdle()) this.recentPage.delete(id);
    delete task.needsLook;
    const isNamed = this.named.has(id) || Boolean(this.archived.get(id)?.named ?? this.read(`${id}.json`)?.named);
    this.tasks.delete(id);
    this.archived.set(id, { task, named: isNamed });
    this.orderedCache = undefined;
    this.save(task, isNamed);
    this.groups.delete(task.groupId);
    this.named.delete(id);
    this.emit('finished', task, closeTabs);
    return task;
  }

  private read(file: string, text?: string): Stored | undefined {
    if (!taskFile.test(file) || this.removing.has(this.pathOf(file))) return;
    const pending = pendingPayloads.get(this.pathOf(file));
    if (pending) return structuredClone(pending);
    try {
      const stored = JSON.parse(text ?? readFileSync(join(this.directory, file), 'utf8')) as Stored;
      if (stored.task.id + '.json' === file) return stored;
    } catch { /* keep unreadable files intact */ }
  }

  /** The folder's files plus task files whose first save has not reached the disk yet. */
  private files(): string[] {
    const files = new Set(readdirSync(this.directory));
    const prefix = resolve(this.directory);
    for (const path of pendingPayloads.keys()) if (resolve(path, '..') === prefix) files.add(path.slice(prefix.length + 1));
    return [...files];
  }

  private pathOf(file: string): string { return resolve(this.directory, file); }

  private removeFile(id: string): Promise<void> {
    const path = this.pathOf(`${id}.json`);
    pendingPayloads.delete(path);
    this.notLater(path);
    // A write still in flight would bring the file back when it lands, so the file goes after it.
    const gone = (async () => { await this.lastWrite.get(path); if (!pendingPayloads.has(path) && !this.tasks.has(id)) await rm(path, { force: true }); })()
      .catch((error: unknown) => { console.warn(`[waymark] could not remove task ${id}: ${error instanceof Error ? error.message : String(error)}`); })
      .finally(() => { this.removing.delete(path); });
    this.removing.set(path, gone);
    return gone;
  }

  private *history(): Iterable<Task> {
    for (const task of this.tasks.values()) yield task;
    for (const [id, stored] of this.archived) if (!this.tasks.has(id)) yield stored.task;
  }

  private findGroup(groupId: string): Task | undefined {
    for (const task of this.history()) if (task.groupId === groupId) return task;
  }

  private iso(): string { return new Date(this.now()).toISOString(); }
  /** Persist a task without blocking the caller, new counters alone within two seconds; failures are logged, never thrown (see saveAsync, flush). */
  save(task: Task, named = this.named.has(task.id)): void {
    const stored = this.stage(task, named), path = this.pathOf(`${task.id}.json`), before = this.written.get(path);
    if (!activeTask(task) || before?.lasting !== lasting(stored)) this.saveNow(path);
    else if (!this.later.has(path)) this.later.set(path, setTimeout(() => this.saveNow(path), Math.max(0, before.at + COUNTERS_MS - performance.now())).unref());
  }
  private saveNow(path: string): void { void this.write(path).catch(() => undefined); }
  private notLater(path: string): void { clearTimeout(this.later.get(path)); this.later.delete(path); }

  /** Persist a task; resolves once its content (or a newer save of it) is on disk. */
  saveAsync(task: Task, named = this.named.has(task.id)): Promise<void> {
    this.stage(task, named);
    return this.write(this.pathOf(`${task.id}.json`));
  }

  private stage(task: Task, named: boolean): Stored {
    const stored: Stored = { task: structuredClone(task), named };
    pendingPayloads.set(this.pathOf(`${task.id}.json`), stored);
    this.emit('task', task);
    return stored;
  }

  private write(path: string): Promise<void> {
    this.notLater(path);
    const stored = pendingPayloads.get(path);
    if (!stored) return Promise.resolve();
    if (activeTask(stored.task)) this.written.set(path, { lasting: lasting(stored), at: performance.now() }); else this.written.delete(path);
    const write = atomicWriteFile(path, JSON.stringify(stored)).finally(() => {
      if (pendingPayloads.get(path) === stored) pendingPayloads.delete(path);
    });
    const tracked = write.catch(error => { this.written.delete(path); console.warn(`[waymark] could not save task ${stored.task.id}: ${error instanceof Error ? error.message : String(error)}`); });
    this.writes.add(tracked);
    this.lastWrite.set(path, tracked);
    void tracked.finally(() => { this.writes.delete(tracked); if (this.lastWrite.get(path) === tracked) this.lastWrite.delete(path); });
    return write;
  }

  /** Wait until every save made so far has reached the disk (or failed and been logged). */
  async flush(): Promise<void> {
    for (const path of [...this.later.keys()]) this.saveNow(path);
    while (this.writes.size) await Promise.all([...this.writes]);
  }
}
