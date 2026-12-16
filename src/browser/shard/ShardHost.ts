import { fork, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Actor } from '../../audit/Actor.js';
import type { AuditEvent } from '../../audit/AuditLog.js';
import type { Task } from '../../core/taskPorts.js';
import { WaymarkError } from '../../errors.js';
import { reviveBuffers, reviveError, type ShardBoot, type ShardHealth, type ShardMessage, type ShardMethod, type ShardRequest, type ShardTab } from './ShardProtocol.js';

export interface ShardHostEvents {
  audit(shardId: number, event: AuditEvent): void;
  tabs(shardId: number, tabs: ShardTab[]): void;
  health(shardId: number, health: ShardHealth): void;
  exit(shardId: number, host: ShardHost, detail: { code: number | null; signal: NodeJS.Signals | null }): void;
}

/** Loader flags of this process (tsx under `npx tsx` / `tsx --test`), so a worker started from src/*.ts runs too. */
function loaderArgs(): string[] {
  const keep: string[] = [];
  const argv = process.execArgv;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (/^--(?:require|import|loader|experimental-loader)$|^-r$/.test(flag) && argv[i + 1]) keep.push(flag, argv[++i]);
    else if (/^--(?:require|import|loader|experimental-loader|conditions)=/.test(flag)) keep.push(flag);
  }
  return keep;
}

/** The worker entry beside this module: compiled .js under dist/, or .ts when the control plane itself runs from src/. */
export function workerEntry(): { entry: string; execArgv: string[] } {
  const here = dirname(fileURLToPath(import.meta.url));
  const js = join(here, 'shardWorkerEntry.js');
  const ts = join(here, 'shardWorkerEntry.ts');
  if (!import.meta.url.endsWith('.ts') && existsSync(js)) return { entry: js, execArgv: [] };
  const loaders = loaderArgs();
  return { entry: existsSync(ts) ? ts : js, execArgv: loaders.length ? loaders : ['--import', 'tsx'] };
}

interface Pending { resolve(value: { value: unknown; tabs: ShardTab[] }): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }

/** One engine shard process seen from the control plane: spawn, typed RPC with timeouts, exit detection. */
export class ShardHost {
  private child?: ChildProcess;
  private readonly pending = new Map<number, Pending>();
  private seq = 0;
  private stopping = false;
  ready: Promise<void> = Promise.resolve();
  state: 'starting' | 'ready' | 'recovering' | 'stopped' | 'crashed' = 'starting';
  pid?: number;
  lastHealth?: ShardHealth;
  lastHeartbeat = Date.now();

  constructor(readonly shardId: number, private readonly boot: ShardBoot, private readonly events: ShardHostEvents, private readonly timeoutMs: number) {}

  start(): Promise<void> {
    const { entry, execArgv } = workerEntry();
    const env: NodeJS.ProcessEnv = { ...process.env, WAYMARK_SHARD_ID: String(this.shardId), WAYMARK_SHARD_WORKER: '1' };
    if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
    const child = fork(entry, [], { execArgv, env, serialization: 'advanced', stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    this.child = child;
    this.pid = child.pid;
    this.state = 'starting';
    this.ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { reject(new WaymarkError('TIMEOUT', `Engine shard ${this.shardId} did not start within ${this.timeoutMs} ms.`, { shard: this.shardId })); child.kill('SIGKILL'); }, this.timeoutMs);
      child.on('message', (message: ShardMessage) => {
        if (message.type === 'ready') { clearTimeout(timer); this.state = 'ready'; this.pid = message.pid; this.lastHeartbeat = Date.now(); resolve(); }
        else if (message.type === 'boot-failed') { clearTimeout(timer); reject(reviveError(message.error, this.shardId)); }
        else this.onMessage(message);
      });
      child.once('exit', (code, signal) => { clearTimeout(timer); reject(new WaymarkError('CONNECTION_LOST', `Engine shard ${this.shardId} exited while starting.`, { shard: this.shardId })); this.onExit(code, signal); });
    });
    this.ready.catch(() => undefined);
    this.send({ type: 'boot', boot: this.boot });
    return this.ready;
  }

  private send(request: ShardRequest): void {
    if (!this.child?.connected) throw new WaymarkError('CONNECTION_LOST', `Engine shard ${this.shardId} is not running.`, { shard: this.shardId, mayHaveTakenEffect: false });
    this.child.send(request);
  }

  private onMessage(message: ShardMessage): void {
    if (message.type === 'audit') { this.events.audit(this.shardId, message.event); return; }
    if (message.type === 'health') {
      this.lastHealth = message.health;
      this.lastHeartbeat = Date.now();
      this.events.tabs(this.shardId, message.tabs);
      this.events.health(this.shardId, message.health);
      return;
    }
    if (message.type !== 'result') return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    this.lastHeartbeat = Date.now();
    if (message.ok) pending.resolve({ value: reviveBuffers(message.value), tabs: message.tabs });
    else { this.events.tabs(this.shardId, message.tabs); pending.reject(reviveError(message.error, this.shardId)); }
  }

  private onExit(code: number | null, signal: NodeJS.Signals | null): void {
    const expected = this.stopping;
    this.state = expected ? 'stopped' : 'crashed';
    this.child = undefined;
    const lost = new WaymarkError('CONNECTION_LOST', `Engine shard ${this.shardId} stopped while this step ran; Waymark restarts it and restores its tabs. The step may or may not have taken effect.`, { shard: this.shardId, mayHaveTakenEffect: true });
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(lost); }
    this.pending.clear();
    if (!expected) this.events.exit(this.shardId, this, { code, signal });
  }

  /** Call a runtime method in the shard as `actor`; resolves with its value and the shard's tab table. */
  call(method: ShardMethod, args: unknown[], actor: Actor | undefined, reserve?: number, task?: Task): Promise<{ value: unknown; tabs: ShardTab[] }> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new WaymarkError('TIMEOUT', `Engine shard ${this.shardId} did not answer ${method} within ${this.timeoutMs} ms.`, { shard: this.shardId, method }));
      }, method === 'shutdown' ? 10000 : this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { this.send({ type: 'call', id, method, args, actor: actor ? { ...actor } : undefined, reserve, task }); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error as Error); }
    });
  }

  get alive(): boolean { return Boolean(this.child?.connected) && this.state !== 'crashed'; }

  /** Stop the shard: ask it to close its engine, and kill it if it does not exit in time. */
  async stop(graceMs = 5000): Promise<void> {
    const child = this.child;
    this.stopping = true;
    if (!child) { this.state = 'stopped'; return; }
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
    await this.call('shutdown', [], undefined).catch(() => undefined);
    const timer = setTimeout(() => child.kill('SIGKILL'), graceMs);
    await exited;
    clearTimeout(timer);
  }

  /** For tests and the hygiene stage 3 fallback: end the process at once. */
  kill(signal: NodeJS.Signals = 'SIGKILL'): void { this.child?.kill(signal); }
}
