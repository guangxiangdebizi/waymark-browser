import { fork, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Actor } from '../../audit/Actor.js';
import { callSignal } from '../../core/callSignal.js';
import { callTimeLeft, timerMs } from '../../core/deadline.js';
import type { AuditEvent } from '../../audit/AuditLog.js';
import { LOCAL_PREVIEW, type ConfirmDecision, type ConfirmRequest } from '../../core/safetyTypes.js';
import type { Task } from '../../core/taskPorts.js';
import { WaymarkError } from '../../errors.js';
import type { CancelScope } from '../session/ActionGuardBundle.js';
import { reviveBuffers, reviveError, type ShardBoot, type ShardHealth, type ShardMessage, type ShardMethod, type ShardRequest, type ShardTab } from './ShardProtocol.js';

/** What a call that names its own time gets on top of it, to finish and to answer. */
const ANSWER_MS = 15_000;

export interface ShardHostEvents {
  audit(shardId: number, event: AuditEvent): void;
  tabs(shardId: number, tabs: ShardTab[]): void;
  health(shardId: number, health: ShardHealth): void;
  exit(shardId: number, host: ShardHost, detail: { code: number | null; signal: NodeJS.Signals | null }): void;
  confirm(shardId: number, request: ConfirmRequest): Promise<ConfirmDecision>;
  confirmCancel(requestId: string): void;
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

interface Pending {
  resolve(value: { value: unknown; tabs: ShardTab[] }): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
  restart(): void;
  detach(): void;
  confirming: Set<string>;
}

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
    if (message.type === 'confirm') {
      const requestId = message.request.requestId;
      const call = this.pending.get(message.callId);
      if (!call) {
        this.send({ type: 'confirm-result', decision: { requestId, decision: 'cancelled', decidedBy: 'system', reason: 'Call is no longer pending.' } });
        return;
      }
      call.confirming.add(requestId);
      clearTimeout(call.timer);
      void this.events.confirm(this.shardId, message.request)
        .catch((): ConfirmDecision => ({ requestId, decision: 'unavailable', decidedBy: 'system', reason: 'Confirmation surface failed.' }))
        .then(decision => {
          if (!this.resume(call, requestId)) return;
          if (this.child?.connected) this.child.send({ type: 'confirm-result', decision } satisfies ShardRequest);
        });
      return;
    }
    if (message.type === 'confirm-cancel') {
      for (const call of this.pending.values()) {
        if (this.resume(call, message.requestId)) this.events.confirmCancel(message.requestId);
      }
      return;
    }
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
    this.finish(pending);
    this.lastHeartbeat = Date.now();
    if (message.ok) pending.resolve({ value: reviveBuffers(message.value), tabs: message.tabs });
    else { this.events.tabs(this.shardId, message.tabs); pending.reject(reviveError(message.error, this.shardId)); }
  }

  private resume(call: Pending, requestId: string) {
    if (!call.confirming.delete(requestId)) return false;
    if (!call.confirming.size) call.restart();
    return true;
  }

  private finish(call: Pending) {
    call.detach();
    clearTimeout(call.timer);
    for (const requestId of call.confirming) this.events.confirmCancel(requestId);
    call.confirming.clear();
  }

  private onExit(code: number | null, signal: NodeJS.Signals | null): void {
    const expected = this.stopping;
    this.state = expected ? 'stopped' : 'crashed';
    this.child = undefined;
    const lost = new WaymarkError('CONNECTION_LOST', `Engine shard ${this.shardId} stopped while this step ran; Waymark restarts it and restores its tabs. The step may or may not have taken effect.`, { shard: this.shardId, mayHaveTakenEffect: true });
    for (const pending of this.pending.values()) { this.finish(pending); pending.reject(lost); }
    this.pending.clear();
    if (!expected) this.events.exit(this.shardId, this, { code, signal });
  }

  /** Call a runtime method in the shard as `actor`; resolves with its value and the shard's tab table. */
  call(method: ShardMethod, args: unknown[], actor: Actor | undefined, reserve?: number, task?: Task, forMs = 0): Promise<{ value: unknown; tabs: ShardTab[] }> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const limit = method === 'shutdown' ? 10000 : timerMs(Math.max(this.timeoutMs, forMs ? forMs + ANSWER_MS : 0));
      const signal = method === 'shutdown' || method === 'restoreLazyTabs' ? undefined : callSignal();
      if (signal?.aborted) return reject(new WaymarkError('USER_ABORTED', 'Shard call cancelled before dispatch.'));
      const cancel = (error: Error) => {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        this.finish(pending);
        reject(error);
        if (this.child?.connected) this.child.send({ type: 'abort-call', id } satisfies ShardRequest);
      };
      const expire = () => cancel(new WaymarkError('TIMEOUT', `Engine shard ${this.shardId} did not answer ${method} within ${limit} ms.`, { shard: this.shardId, method }));
      const abort = () => cancel(new WaymarkError('USER_ABORTED', 'Caller cancelled the shard request.'));
      const timer = setTimeout(expire, limit);
      const detach = () => signal?.removeEventListener('abort', abort);
      signal?.addEventListener('abort', abort, { once: true });
      this.pending.set(id, { resolve, reject, timer, detach, confirming: new Set(), restart() { this.timer = setTimeout(expire, limit); } });
      // V8 drops symbol keys. Only the host can mint this flag, never a caller's JSON options.
      const localPreview = method === 'openTab' && (args[1] as { [LOCAL_PREVIEW]?: boolean } | undefined)?.[LOCAL_PREVIEW] === true;
      try { this.send({ type: 'call', id, method, args, actor: actor ? { ...actor } : undefined, reserve, task, localPreview, endsAt: Date.now() + Math.min(limit, callTimeLeft()) }); }
      catch (error) { detach(); clearTimeout(timer); this.pending.delete(id); reject(error as Error); }
    });
  }

  cancel(scope: CancelScope): void {
    if (this.child?.connected) this.child.send({ type: 'cancel', ...scope });
  }

  safety(frame: Omit<Extract<ShardRequest, { type: 'safety' }>, 'type'>): void {
    if (this.child?.connected && this.state === 'ready') this.child.send({ type: 'safety', ...frame });
  }

  idle(frame: Omit<Extract<ShardRequest, { type: 'idle' }>, 'type'>): void {
    if (this.child?.connected && this.state === 'ready') this.child.send({ type: 'idle', ...frame });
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
