import { join } from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { runAs } from '../../audit/Actor.js';
import { AuditLog } from '../../audit/AuditLog.js';
import { createCapabilities } from '../../capabilities/local.js';
import type { AppConfig } from '../../core/options.js';
import { LOCAL_PREVIEW, type ConfirmDecision, type ConfirmPort } from '../../core/safetyTypes.js';
import { withCallSignal } from '../../core/callSignal.js';
import { withServerLimit } from '../../core/deadline.js';
import type { Task, TaskStorePort } from '../../core/taskPorts.js';
import { DEFAULT_PROFILE } from '../../profiles.js';
import { BrowserRuntime } from '../BrowserRuntime.js';
import type { ShardWorkerPort } from './workerPort.js';
import { plain, serializeError, SHARD_ID_SPACE, type ShardBoot, type ShardMessage, type ShardMethod, type ShardRequest, type ShardTab } from './ShardProtocol.js';

type Handler = (...args: any[]) => Promise<unknown>;
const rpcId = new AsyncLocalStorage<number>();
const calls = new Map<number, AbortController>();

/** The data-plane config of shard k: its own default profile directory, named profiles where they always live, headless. */
export function shardConfig(boot: ShardBoot): AppConfig {
  const config = boot.config;
  config.engine = { ...config.engine, shards: 1 };
  config.browser.userDataDir = join(boot.baseUserDataDir, 'shards', `shard-${boot.shardId}`);
  config.browser.profilesRoot ??= join(boot.baseUserDataDir, 'profiles');
  config.browser.restoreWorkspace = false;
  config.browser.headless = true;
  config.mode = 'server';
  return config;
}

function handlers(runtime: BrowserRuntime, port: ShardWorkerPort, shutdown: () => Promise<unknown>): Record<ShardMethod, Handler> {
  return {
    openTab: (url, options) => runtime.tabs('new', undefined, url, options),
    navigateAction: (...a) => runtime.navigateAction(...a as Parameters<BrowserRuntime['navigateAction']>),
    tabs: (...a) => runtime.tabs(...a as Parameters<BrowserRuntime['tabs']>),
    read: (...a) => runtime.read(...a as Parameters<BrowserRuntime['read']>),
    snapshot: (...a) => runtime.snapshot(...a as Parameters<BrowserRuntime['snapshot']>),
    act: input => runtime.act(input),
    batch: input => runtime.batch(input),
    upload: (...a) => runtime.upload(...a as Parameters<BrowserRuntime['upload']>),
    wait: (...a) => runtime.wait(...a as Parameters<BrowserRuntime['wait']>),
    screenshot: (...a) => runtime.screenshot(...a as Parameters<BrowserRuntime['screenshot']>),
    evaluate: (...a) => runtime.evaluate(...a as Parameters<BrowserRuntime['evaluate']>),
    diff: page => runtime.diff(page),
    grepSource: (...a) => runtime.grepSource(...a as Parameters<BrowserRuntime['grepSource']>),
    pdf: (...a) => runtime.pdf(...a as Parameters<BrowserRuntime['pdf']>),
    cookies: (...a) => runtime.cookies(...a as Parameters<BrowserRuntime['cookies']>),
    authStatus: input => runtime.authStatus(input),
    profiles: only => runtime.profiles(only),
    profilesHealth: only => runtime.profilesHealth(only),
    parkProfile: (name, request) => runtime.parkProfile(name, request),
    parkTab: (id, minIdleMs) => port.parkIdleTab(id, minIdleMs),
    health: () => runtime.health(),
    reconcile: trigger => runtime.reconcile(trigger ?? 'on-demand'),
    restoreLazyTabs: records => port.restoreLazyTabs(records),
    shutdown
  };
}

/**
 * Entry of an engine shard process (shardWorkerEntry.ts): a headless data-plane BrowserRuntime behind Node IPC. Its
 * ledger entries stream to the control plane, which keeps the one AuditLog; its tab table rides on every answer and
 * on a heartbeat with its health.
 */
export function runShardWorker(): void {
  const send = (message: ShardMessage) => { if (process.connected) process.send?.(message); };
  let runtime: BrowserRuntime | undefined;
  let port: ShardWorkerPort | undefined;
  let table: Record<ShardMethod, Handler> | undefined;
  let beat: ReturnType<typeof setInterval> | undefined;
  const shutdown = async () => {
    clearInterval(beat);
    await runtime?.close().catch(() => undefined);
    setTimeout(() => process.exit(0), 50).unref();
    return { stopped: true };
  };
  process.on('disconnect', () => { void shutdown(); });
  process.on('message', (request: ShardRequest) => {
    if (request.type === 'boot') {
      void boot(request.boot).then(started => {
        ({ runtime, port } = started);
        table = handlers(started.runtime, started.port, shutdown);
        beat = setInterval(() => { void heartbeat(started.runtime, started.port, send); }, request.boot.heartbeatMs);
        beat.unref();
        send({ type: 'ready', pid: process.pid });
      }, error => send({ type: 'boot-failed', error: serializeError(error) }));
      return;
    }
    if (request.type === 'safety' && runtime) {
      applySafety(runtime, request, send);
      return;
    }
    if (request.type === 'idle' && runtime) {
      runtime.applyIdleSettings(request.ambientMouse);
      if (request.task && taskMirror.has(request.task.id)) {
        taskMirror.set(request.task.id, request.task);
        runtime.releaseTask(request.task.id, true);
      }
      return;
    }
    if (request.type === 'confirm-result') {
      remoteConfirms.get(request.decision.requestId)?.(request.decision);
      return;
    }
    if (request.type === 'cancel' && runtime) {
      if (request.all) runtime.guards.interruptAll(request.reason, request.by);
      else if (request.pageId !== undefined) runtime.guards.interruptPage(request.pageId, request.reason, request.by);
      else if (request.taskId) runtime.guards.interruptTask(request.taskId, request.reason, request.by);
      return;
    }
    if (request.type === 'abort-call') calls.get(request.id)?.abort();
    if (request.type === 'call' && table && port) {
      const controller = new AbortController();
      calls.set(request.id, controller);
      void rpcId.run(request.id, () => withServerLimit(request.endsAt ?? Infinity, () => withCallSignal(controller.signal, () => answer(request, table!, port!, send))))
        .finally(() => calls.delete(request.id));
    }
  });
}

/** Pending confirmations this shard asked the control plane for, by request id. */
const remoteConfirms = new Map<string, (decision: ConfirmDecision) => void>();
let confirmAttached = false;

function remoteConfirmPort(send: (message: ShardMessage) => void): ConfirmPort {
  return {
    isAvailable: () => confirmAttached,
    requestConfirm: (request, signal) => new Promise<ConfirmDecision>(resolve => {
      const callId = rpcId.getStore();
      if (callId === undefined || !calls.has(callId) || calls.get(callId)?.signal.aborted || signal?.aborted) {
        resolve({ requestId: request.requestId, decision: 'cancelled', decidedBy: 'system', reason: 'Aborted before confirmation opened.' });
        return;
      }
      const done = (decision: ConfirmDecision) => { remoteConfirms.delete(request.requestId); signal?.removeEventListener('abort', onAbort); resolve(decision); };
      const onAbort = () => { send({ type: 'confirm-cancel', requestId: request.requestId }); done({ requestId: request.requestId, decision: 'cancelled', decidedBy: 'system', reason: 'Caller or operator aborted action.' }); };
      remoteConfirms.set(request.requestId, done);
      signal?.addEventListener('abort', onAbort, { once: true });
      send({ type: 'confirm', callId, request: plain(request) });
    }),
    cancelConfirm: requestId => send({ type: 'confirm-cancel', requestId })
  };
}

/** The control plane's current safety settings replace the boot copy; confirmations are relayed to its surface. */
function applySafety(runtime: BrowserRuntime, frame: Extract<ShardRequest, { type: 'safety' }>, send: (message: ShardMessage) => void): void {
  runtime.setSafetyConfig(frame.safety);
  confirmAttached = frame.confirmAvailable;
  runtime.setConfirmPort(frame.confirmAvailable ? remoteConfirmPort(send) : undefined);
  if (frame.resetLoop) {
    if (frame.resetLoop.pageId !== undefined) runtime.guards.loopGuard.resetPage(frame.resetLoop.pageId);
    else runtime.guards.loopGuard.resetAll();
  }
}

async function collectShardTabs(runtime: BrowserRuntime, port: ShardWorkerPort): Promise<ShardTab[]> {
  const live = await port.tabs();
  const seen = new Set(live.map(tab => tab.id));
  const listed = await runtime.tabs('list') as Array<{
    id: number; url: string; title: string; profile?: string;
    openedBy?: { agent: string; session?: string; window?: string };
  }>;
  for (const tab of listed) {
    if (seen.has(tab.id)) continue;
    live.push({
      id: tab.id, url: tab.url, title: tab.title, profile: tab.profile ?? DEFAULT_PROFILE, lazy: true,
      ...(tab.openedBy ? { opener: tab.openedBy } : {})
    });
  }
  return live;
}

async function boot(boot: ShardBoot): Promise<{ runtime: BrowserRuntime; port: ShardWorkerPort }> {
  const config = shardConfig(boot);
  const audit = new AuditLog(config.audit.directory);
  audit.persist = false;
  audit.onRecord = event => { if (process.connected) process.send?.({ type: 'audit', event: plain(event) } satisfies ShardMessage); };
  const capabilities = await createCapabilities(config);
  const runtime = new BrowserRuntime(config, audit, capabilities);
  runtime.tasks = mirrorPort;
  const basePort = runtime.workerPort();
  const port: ShardWorkerPort = { ...basePort, tabs: () => collectShardTabs(runtime, basePort) };
  port.setIdBase(boot.shardId * SHARD_ID_SPACE + 1);
  await runtime.launch();
  port.hideStartupTabs();
  return { runtime, port };
}

/** The control plane owns tasks; a shard sees each caller's task as it was when the call was sent (ownership checks). */
const taskMirror = new Map<string, Task>();
const mirrorPort: TaskStorePort = { get: id => taskMirror.get(id), page: () => undefined, addThumbnail: () => undefined, on: () => undefined };

async function answer(request: Extract<ShardRequest, { type: 'call' }>, table: Record<ShardMethod, Handler>, port: ShardWorkerPort, send: (message: ShardMessage) => void): Promise<void> {
  if (request.task) taskMirror.set(request.task.id, request.task);
  if (request.method === 'openTab' && request.localPreview) {
    request.args[1] = { ...(request.args[1] as object), [LOCAL_PREVIEW]: true };
  }
  const run = () => table[request.method](...request.args);
  try {
    // The reserved id lives in this call's async context: a 'page' event or another RPC can never take it.
    const value = await port.withReservedId(request.reserve, () => request.actor ? runAs(request.actor, run) : run());
    send({ type: 'result', id: request.id, ok: true, value: cloneable(value), tabs: await port.tabs() });
  } catch (error) {
    send({ type: 'result', id: request.id, ok: false, error: serializeError(error), tabs: await port.tabs().catch(() => []) });
  }
}

/** Results are data; anything structured clone would refuse (a function, a Page) is dropped by a JSON pass. */
function cloneable(value: unknown): unknown {
  try { structuredClone(value); return value; } catch { return plain(value); }
}

async function heartbeat(runtime: BrowserRuntime, port: ShardWorkerPort, send: (message: ShardMessage) => void): Promise<void> {
  try {
    const health = await runtime.health();
    send({
      type: 'health', tabs: await port.tabs(),
      health: {
        pid: process.pid, pages: health.livePages, renderers: health.processCounts.Tab ?? 0, processCounts: health.processCounts,
        eventLoopLagMs: health.eventLoopLagMs, cdpRttP90Ms: health.cdpRttP90Ms, openP90Ms: health.openP90Ms, inFlightOpens: health.inFlightOpens,
        engines: await runtime.browserProcesses(), at: new Date().toISOString()
      }
    });
  } catch { /* the next beat tries again */ }
}
