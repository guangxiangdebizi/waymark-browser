import { join } from 'node:path';
import { runAs } from '../../audit/Actor.js';
import { AuditLog } from '../../audit/AuditLog.js';
import { createCapabilities } from '../../capabilities/local.js';
import type { AppConfig } from '../../core/options.js';
import type { Task, TaskStorePort } from '../../core/taskPorts.js';
import { BrowserRuntime } from '../BrowserRuntime.js';
import type { ShardWorkerPort } from './workerPort.js';
import { plain, serializeError, SHARD_ID_SPACE, type ShardBoot, type ShardMessage, type ShardMethod, type ShardRequest } from './ShardProtocol.js';

type Handler = (...args: any[]) => Promise<unknown>;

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
    if (request.type === 'call' && table && port) void answer(request, table, port, send);
  });
}

async function boot(boot: ShardBoot): Promise<{ runtime: BrowserRuntime; port: ShardWorkerPort }> {
  const config = shardConfig(boot);
  const audit = new AuditLog(config.audit.directory);
  audit.persist = false;
  audit.onRecord = event => { if (process.connected) process.send?.({ type: 'audit', event: plain(event) } satisfies ShardMessage); };
  const capabilities = await createCapabilities(config);
  const runtime = new BrowserRuntime(config, audit, capabilities);
  runtime.tasks = mirrorPort;
  const port = runtime.workerPort();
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
        eventLoopLagMs: health.eventLoopLagMs, cdpRttP90Ms: health.cdpRttP90Ms, openP90Ms: health.openP90Ms, inFlightOpens: health.inFlightOpens, at: new Date().toISOString()
      }
    });
  } catch { /* the next beat tries again */ }
}
