import http from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { ownLoopbackPort } from '../../core/auth/loopbackGuard.js';
import { sentByPage } from '../../core/auth/webOrigin.js';
import { layer } from '../../core/experiment.js';
import type { CdpDoor } from '../../core/cdpGovernance.js';
import type { DevicePersona } from '../persona/PersonaCatalog.js';
import { applyPersonaCdpOverrides, buildEngineInitScript } from '../persona/PersonaInjector.js';
import { leavingPageScript } from '../persona/leavingPage.js';
import { LOCALE_METHOD, LocaleHolder, localeOf } from '../persona/localeHolder.js';
import { PHONE_HEIGHT_METHOD, phoneKeeps } from '../persona/phonePersona.js';
import {
  clearSessionTimers,
  createSessionState,
  emitContextDestroyed,
  emitContextsCleared,
  enqueueSession,
  finishRuntimeEnable,
  isSessionRoot,
  LIFECYCLE_RETRY,
  READY_LIFECYCLE,
  retryMissingWorlds,
  syncUtilityWorldAcrossTree,
  synthesizeFrameWorlds,
  WORKER_TYPES,
  type SendClient,
  type SessionState,
  type UpCall,
  type WorldSynthesisDeps
} from './stealthWorlds.js';
import { isTapped, leavesDocument, type NetworkTap, type TapConnection } from './networkTap.js';
import { behindDoor, GovernedClient } from './governedClient.js';
import { dropHeldFrame, holdFrame, isRestore, restorePage, watchHistory } from './pageRestore.js';
import { DownloadOrder } from './downloadOrder.js';
import { captureByOwner, openedBy, pagesBeside, phoneHeight, PLACE_HOLDERS, restoreIdentity, tabsBeside, TargetOwners, workersStay, type AppCapture, type WorkerIdentity, type WorkerPorts } from './targetOwners.js';

const require = createRequire(import.meta.url);
const pwDir = dirname(require.resolve('playwright-core/package.json'));
const { ws: WebSocket, wsServer: WebSocketServer } = require(join(pwDir, 'lib', 'utilsBundle.js')) as {
  ws: any;
  wsServer: any;
};

const INTERNAL_ID_BASE = 900_000_000;
const DEFAULT_CALL_TIMEOUT_MS = 4000;
const WORKER_DISABLE_FALLBACK_MS = 250;

export interface StealthProxyOptions {
  /** The owning client's browser socket ended before the client disconnected. */
  onOwnerTransportLost?: () => void;
  /** Electron shell tabs: window.chrome and outerWidth geometry. Their identity (UA, UA-CH) is set by src/app/personaApplier.ts. */
  stealthShell?: boolean;
  /** The profile's persona, bound to this engine's Chrome version (IdentityResolver); absent in host mode (issue #15). */
  persona?: DevicePersona;
  /** Another client has stopped every page and worker (#142): workers start with `go()` and not before. */
  standstill?: boolean;
  /** Another program's own way in (#106): only behind this door, one client, and every message by its rules. */
  door?: CdpDoor;
  /** Called after the persona reached a page target (the identity ledger records it). */
  onApplied?: () => void;
  /** The desktop app holds its tabs' identity in a DevTools client of its own; that one takes the pictures (#178). */
  capture?: AppCapture;
  /** The desktop app says what the workers show that belong to none of its tabs (#416). */
  workers?: WorkerPorts;
  /** Listens to what the tabs send and receive (#196). */
  tap?: NetworkTap;
  /** Every command goes on as it came, Runtime.enable too; the persona is still applied (#199). */
  transparent?: boolean;
}

export interface StealthProxyHandle {
  endpoint: string;
  port: number;
  /** Says once more what requests carry, on every target: Chrome drops part of it when another DevTools client leaves (#142). */
  present(): Promise<void>;
  /** Ends `standstill`. */
  go(): void;
  /** Frames whose next document was asked for from another host than their page's and has not come. */
  framesUnderWay(): number;
  close(): Promise<void>;
}

/** One client's connection. */
interface Bridge { present(): Promise<void>; go(): void; underWay: ReadonlyMap<string, SessionState> }

interface PendingCall {
  res: (v: any) => void;
  rej: (e: Error) => void;
  sessionId?: string;
  timer: NodeJS.Timeout;
}

interface BridgeContext {
  sessions: Map<string, SessionState>;
  pending: Map<number, PendingCall>;
  deps: WorldSynthesisDeps;
  getSess: (sid?: string) => SessionState;
  sendUp: (raw: string) => void;
  sendRawClient: (raw: string) => void;
  sendClient: SendClient;
  /** Shared workers whose session the proxy keeps after the client detached (persona mode). */
  keepsSharedWorkers: boolean;
  persona?: DevicePersona;
  owners: TargetOwners;
  locale: LocaleHolder<string>;
  /** Frames inside pages, by id, from the request for a document to its arrival. */
  underWay: Map<string, SessionState>;
  /** Workers that wait for the end of a standstill. */
  toStart?: Set<string>;
  appCapture?: AppCapture;
  workers?: WorkerPorts;
  tap?: TapConnection;
  shell: boolean;
  files: DownloadOrder;
  transparent: boolean;
  applyShellStealth: (sid: string | undefined, sess: SessionState) => Promise<void>;
  disableWorkerRuntime: (sid: string | undefined, sess: SessionState) => void;
}

const SHELL_STEALTH_SCRIPT = `(() => {
  try {
    if (!window.chrome || Object.keys(window.chrome).length === 0) {
      const fn = () => ({});
      Object.defineProperty(window, 'chrome', {
        configurable: true, enumerable: true, writable: true,
        value: { app: { isInstalled: false, InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' }, RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' } }, csi: fn, loadTimes: fn, runtime: {} }
      });
    }
    const wDesc = Object.getOwnPropertyDescriptor(window, 'outerWidth') || Object.getOwnPropertyDescriptor(Window.prototype, 'outerWidth');
    const hDesc = Object.getOwnPropertyDescriptor(window, 'outerHeight') || Object.getOwnPropertyDescriptor(Window.prototype, 'outerHeight');
    if (wDesc?.get && hDesc?.get) {
      const origW = wDesc.get, origH = hDesc.get;
      const getW = function outerWidth() { const w = origW.call(this); return Math.abs(w - this.innerWidth) > 160 ? this.innerWidth + 16 : w; };
      const getH = function outerHeight() { const h = origH.call(this); return (h < this.innerHeight || h - this.innerHeight > 260) ? this.innerHeight + 88 : h; };
      Object.defineProperty(window, 'outerWidth', { ...wDesc, get: getW });
      Object.defineProperty(window, 'outerHeight', { ...hDesc, get: getH });
    }
  } catch {}
})();`;

/**
 * Local loopback CDP proxy. Both page and out-of-process iframe targets use
 * zero-Runtime.enable synthetic execution contexts (#63).
 */
export async function startStealthCdpProxy(upstreamEndpoint: string, given: StealthProxyOptions = {}): Promise<StealthProxyHandle> {
  const options = { ...given, transparent: given.transparent ?? !layer('cdp.proxy') };
  const upstreamUrl = new URL(upstreamEndpoint);
  const upstreamHost = `${upstreamUrl.hostname}:${upstreamUrl.port}`;
  const sockets = new Set<any>();
  const bridges = new Set<Bridge>();

  const ownPort = () => (server.address() as { port: number }).port;
  const server = http.createServer(async (req, res) => {
    if (sentByPage(req.headers)) { res.writeHead(403).end(); return; }
    try {
      const path = options.door ? behindDoor(options.door, req) : req.url ?? '/';
      if (!path) { res.writeHead(404).end(); return; }
      const up = await fetch(`http://${upstreamHost}${path}`);
      const body = (await up.text()).replaceAll(upstreamHost, `127.0.0.1:${ownPort()}${options.door ? `/${options.door.secret}` : ''}`);
      res.writeHead(up.status, { 'content-type': up.headers.get('content-type') ?? 'application/json' });
      res.end(body);
    } catch (error) {
      res.writeHead(502);
      res.end(String(error));
    }
  });

  const wss = new WebSocketServer({ noServer: true });
  let ownerLost = options.onOwnerTransportLost;
  server.on('connection', sock => { sockets.add(sock); sock.on('close', () => sockets.delete(sock)); });
  server.on('upgrade', (req, socket, head) => {
    if (sentByPage(req.headers)) { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return; }
    const path = options.door ? behindDoor(options.door, req) : req.url ?? '/';
    if (!path || options.door && bridges.size) { socket.end(`HTTP/1.1 ${path ? '409 Conflict' : '404 Not Found'}\r\nConnection: close\r\n\r\n`); return; }
    wss.handleUpgrade(req, socket, head, (clientWs: any) => {
      const bridge = bridgeCdpSocket(clientWs, upstreamHost, path, options, ownerLost);
      ownerLost = undefined;
      bridges.add(bridge);
      clientWs.on('close', () => bridges.delete(bridge));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = ownPort();
  const release = ownLoopbackPort(port);
  return {
    port,
    endpoint: `http://127.0.0.1:${port}`,
    present: async () => { await Promise.all([...bridges].map(bridge => bridge.present())); },
    go() { options.standstill = false; for (const bridge of bridges) bridge.go(); },
    framesUnderWay: () => [...bridges].reduce((sum, { underWay }) => sum + underWay.size, 0),
    async close() {
      for (const client of wss.clients) { try { client.terminate(); } catch {} }
      for (const sock of sockets) { try { sock.destroy(); } catch {} }
      await new Promise<void>(resolve => wss.close(() => server.close(() => resolve())));
      release();
    }
  };
}

const overrideTarget = (type: string) => type === 'service_worker' || type === 'page' ? type : WORKER_TYPES.has(type) ? 'worker' : 'iframe';

/** The persona on one target session, before its first script runs: DevTools overrides, then the init script if it has one. */
async function injectPersona(persona: DevicePersona, type: string, sid: string | undefined, upCall: UpCall): Promise<boolean> {
  const worker = WORKER_TYPES.has(type), target = overrideTarget(type);
  const source = buildEngineInitScript(persona, target === 'service_worker' ? 'worker' : target) + (worker ? '' : leavingPageScript(persona)), applied = applyPersonaCdpOverrides((method, params) => upCall(method, params, sid), persona, target);
  if (source) {
    await (worker ? upCall('Runtime.evaluate', { expression: source, silent: true }, sid) : upCall('Page.addScriptToEvaluateOnNewDocument', { source }, sid)).catch(() => undefined);
  }
  return await applied && type === 'page';
}

/** The same once more, on every target of a client (#142). */
async function presentAgain(options: StealthProxyOptions, sessions: Map<string, SessionState>, upCall: UpCall): Promise<void> {
  const { persona } = options;
  if (persona) await Promise.all([...sessions].map(async ([sid, sess]) => {
    // The client asks for a frame of another origin in its own time; the frame must not run before that.
    if (!sess.stealthInjected) return sid ? injectStealth(options, sid, sess, upCall) : undefined;
    // Chrome passes over a screen that this session has set before, also when a client that left took it away since (#178).
    // For the moment without one nothing may run, so this is for a standstill alone.
    if (options.standstill && sess.type === 'page') void upCall('Emulation.clearDeviceMetricsOverride', {}, sid || undefined).catch(() => undefined);
    await applyPersonaCdpOverrides((method, params) => upCall(method, params, sid || undefined), persona, overrideTarget(sess.type));
  }));
}

/** What a session shows. In the desktop app a worker that belongs to no tab gets what the tabs of its profile have. */
function applyIdentity(options: StealthProxyOptions, sessions: ReadonlyMap<string, SessionState>, sid: string | undefined, sess: SessionState, upCall: UpCall): Promise<void> {
  const { workers } = options, ownerless = workers && !sess.stealth && sess.type !== 'worker' && WORKER_TYPES.has(sess.type);
  const own = ownerless ? tabsBeside(sess, sessions).map(tab => workers.identity(tab)).find(Boolean) : undefined;
  return own ? injectWorker(own, sid, sess, upCall) : injectStealth(options, sid, sess, upCall);
}

function injectWorker({ persona, userAgent }: WorkerIdentity, sid: string | undefined, sess: SessionState, upCall: UpCall): Promise<void> {
  sess.stealthInjected = true;
  sess.persona = persona;
  const said = persona ? injectPersona(persona, sess.type, sid, upCall) : upCall('Network.setUserAgentOverride', { ...userAgent }, sid);
  return sess.stealth = said.then(() => undefined, () => undefined);
}

function injectStealth(options: StealthProxyOptions, sid: string | undefined, sess: SessionState, upCall: UpCall): Promise<void> {
  if (sess.stealth) return sess.stealth;
  if (sess.guestOf) return Promise.resolve();
  const frame = sess.type === 'page' || sess.type === 'iframe';
  if ((!options.stealthShell && !options.persona) || sess.stealthInjected || (!frame && !(options.persona && WORKER_TYPES.has(sess.type)))) return Promise.resolve();
  sess.stealthInjected = true;
  sess.persona = options.persona;
  const personaPromise = options.persona ? injectPersona(options.persona, sess.type, sid, upCall) : Promise.resolve(false);
  const extra: Array<Promise<unknown>> = [];
  if (frame && options.stealthShell) extra.push(upCall('Page.addScriptToEvaluateOnNewDocument', { source: SHELL_STEALTH_SCRIPT }, sid).catch(() => undefined));
  sess.stealth = Promise.all([personaPromise, ...extra]).then(([applied]) => { if (applied) options.onApplied?.(); }, () => undefined);
  return sess.stealth;
}

function armWorkerDisable(ctx: BridgeContext, sid: string | undefined, sess: SessionState, after?: Promise<void>): void {
  const schedule = () => {
    if (!sess.pendingWorkerDisable || !ctx.deps.isSessionAlive(sid, sess)) return;
    if (sess.workerContextSeen) { ctx.disableWorkerRuntime(sid, sess); return; }
    if (sess.workerDisableTimer) return;
    sess.workerDisableTimer = setTimeout(() => {
      sess.workerDisableTimer = undefined;
      ctx.disableWorkerRuntime(sid, sess);
    }, WORKER_DISABLE_FALLBACK_MS);
    sess.workerDisableTimer.unref?.();
  };
  if (after) void after.then(schedule, schedule);
  else schedule();
}

function endBridge({ pending, sessions, tap, files }: BridgeContext, reason: Error): void {
  files.close();
  for (const entry of pending.values()) { clearTimeout(entry.timer); entry.rej(reason); }
  pending.clear();
  for (const sess of sessions.values()) clearSessionTimers(sess);
  sessions.clear();
  tap?.closed();
}

function bridgeCdpSocket(clientWs: any, upstreamHost: string, path: string, options: StealthProxyOptions, ownerLost?: () => void): Bridge {
  const upWs = new WebSocket(`ws://${upstreamHost}${path}`, { perMessageDeflate: false });
  const sessions = new Map<string, SessionState>();
  const pending = new Map<number, PendingCall>();
  let nextId = INTERNAL_ID_BASE, upOpen = false, closed = false;
  const queue: string[] = [];

  const sendUp = (raw: string) => {
    if (closed) return;
    if (upOpen && upWs.readyState === WebSocket.OPEN) upWs.send(raw);
    else if (!upOpen) queue.push(raw);
  };
  const sendRawClient = (raw: string) => { if (clientWs.readyState === WebSocket.OPEN) clientWs.send(raw); };
  const sendClient: SendClient = obj => sendRawClient(JSON.stringify(obj));
  const getSess = (sid = ''): SessionState => {
    let s = sessions.get(sid);
    if (!s) { s = createSessionState(); sessions.set(sid, s); }
    return s;
  };
  const isSessionAlive = (sid: string | undefined, sess: SessionState) => !closed && sessions.get(sid ?? '') === sess;
  const upCall: UpCall = (method, params = {}, sessionId, timeoutMs = DEFAULT_CALL_TIMEOUT_MS) => new Promise((res, rej) => {
    if (closed) { rej(new Error('Upstream CDP socket closed')); return; }
    const id = ++nextId;
    const timer = setTimeout(() => { if (pending.delete(id)) rej(new Error(`CDP timeout: ${method}`)); }, timeoutMs);
    timer.unref?.();
    pending.set(id, { res: method !== LOCALE_METHOD ? res : result => { ctx.locale.took(sessionId ?? '', params.locale); res(result); }, rej, sessionId, timer });
    sendUp(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });

  const cleanupAll = (reason: string) => {
    if (closed) return;
    closed = true;
    queue.length = 0;
    endBridge(ctx, new Error(reason));
  };

  const ctx: BridgeContext = {
    sessions,
    pending,
    deps: { upCall, sendClient, isSessionAlive },
    getSess,
    sendUp,
    sendRawClient,
    sendClient,
    keepsSharedWorkers: Boolean(options.persona || options.workers),
    persona: options.persona,
    owners: new TargetOwners(),
    locale: new LocaleHolder((sid, locale) => upCall(LOCALE_METHOD, locale ? { locale } : {}, sid)),
    underWay: new Map(), toStart: options.standstill ? new Set() : undefined,
    appCapture: options.capture, workers: options.workers,
    tap: options.tap?.connect(upCall),
    shell: options.stealthShell === true, files: new DownloadOrder(sendRawClient),
    transparent: options.transparent === true,
    applyShellStealth: (sid, sess) => applyIdentity(options, sessions, sid, sess, upCall),
    disableWorkerRuntime: (sid, sess) => {
      if (!sess.pendingWorkerDisable || !isSessionAlive(sid, sess)) return;
      sess.pendingWorkerDisable = false;
      if (sess.workerDisableTimer) { clearTimeout(sess.workerDisableTimer); sess.workerDisableTimer = undefined; }
      sendUp(JSON.stringify({ id: ++nextId, ...(sid ? { sessionId: sid } : {}), method: 'Runtime.disable', params: {} }));
    }
  };

  upWs.on('open', () => { upOpen = true; while (queue.length && !closed) upWs.send(queue.shift()!); });
  const governed = options.door && govern(options.door.governance, clientWs, ctx);
  clientWs.on('message', (data: Buffer | string) => governed ? governed.fromClient(String(data)) : handleClientMessage(String(data), ctx));
  upWs.on('message', (data: Buffer | string) => { if (governed?.passes(String(data)) !== false) handleUpstreamMessage(String(data), ctx); });
  const closeBoth = (target: any, reason: string) => { cleanupAll(reason); try { target.close(); } catch {} };
  clientWs.on('close', () => closeBoth(upWs, 'Client CDP socket closed'));
  clientWs.on('error', () => closeBoth(upWs, 'Client CDP socket error'));
  for (const event of ['close', 'error']) upWs.on(event, () => {
    // Playwright announces closed pages before it announces a disconnected browser.
    if (!closed && upOpen) ownerLost?.();
    closeBoth(clientWs, 'Upstream CDP socket closed');
  });
  return {
    underWay: ctx.underWay,
    present: () => presentAgain(options, sessions, upCall),
    go: () => startHeld(ctx)
  };
}

/** Lets those run that were held until the persona is in place. */
function startHeld(ctx: BridgeContext): void {
  ctx.toStart?.forEach(sid => void ctx.deps.upCall('Runtime.runIfWaitingForDebugger', {}, sid).catch(() => undefined));
  ctx.toStart = undefined;
}

function govern(rules: CdpDoor['governance'], clientWs: any, ctx: BridgeContext): GovernedClient {
  rules.connected();
  clientWs.on('close', () => rules.disconnected());
  return new GovernedClient(rules, { toBrowser: raw => handleClientMessage(raw, ctx), toClient: ctx.sendClient as (message: object) => void, ask: ctx.deps.upCall });
}

function handleClientMessage(raw: string, ctx: BridgeContext): void {
  let msg: any;
  try { msg = JSON.parse(raw); } catch { ctx.sendUp(raw); return; }
  const sid: string | undefined = msg.sessionId;
  const sess = ctx.getSess(sid);

  // Playwright calls every function of its own as if a person had just pressed something, and a page can see that (#509). What
  // is pressed goes as Input, and a script of an AI that presses says so itself (perception/scriptClass.ts).
  if (msg.method === 'Runtime.callFunctionOn' && msg.params?.userGesture && !ctx.transparent) { delete msg.params.userGesture; raw = JSON.stringify(msg); }
  if (msg.method === 'Page.addScriptToEvaluateOnNewDocument' && msg.params?.worldName) {
    const nextWorld = String(msg.params.worldName);
    const changed = nextWorld !== sess.utilityWorld;
    sess.utilityWorld = nextWorld;
    ctx.sendUp(raw);
    if (changed && sess.runtimeEnabled && !sess.waitingForDebugger && !WORKER_TYPES.has(sess.type)) {
      enqueueSession(sess, () => syncUtilityWorldAcrossTree(ctx.deps, sid, sess, nextWorld));
    }
    return;
  }
  if (msg.method === 'Target.detachFromTarget' && keepSharedWorker(msg, ctx)) return;
  if (msg.method === 'Target.detachFromTarget') {
    ctx.sendUp(raw);
    // Right behind it, so that the page does not run without them until Chrome has answered.
    const guest = ctx.sessions.get(String(msg.params?.sessionId ?? ''));
    if (guest?.guestOf) restoreAfter(guest, ctx);
    return;
  }
  // The desktop window takes the files of its tabs itself (src/app/tabDownloads.ts); Playwright would put them where nobody looks.
  if (phoneKeeps(ctx.persona, msg.method) || ctx.shell && msg.method === 'Browser.setDownloadBehavior') { ctx.sendClient({ id: msg.id, result: {}, ...(sid ? { sessionId: sid } : {}) }); return; }
  if (msg.method === PHONE_HEIGHT_METHOD) return phoneHeight(msg, sid, sess, ctx.persona, ctx.deps);
  if (msg.method === 'Page.captureScreenshot' && captureByOwner(msg, sid, sess, { ...ctx.deps, app: ctx.appCapture, owners: ctx.owners })) return;
  const seenOut = ctx.tap && leavesDocument(msg.method) ? ctx.tap.before(sid, msg.method, msg.params) : undefined;
  if (seenOut) { void seenOut.finally(() => ctx.sendUp(raw)); return; }
  if (msg.method === 'Page.enable') void ctx.applyShellStealth(sid, sess);
  if (msg.method === 'Page.navigate') ctx.workers?.inUse(sess.targetId ?? '');
  if (msg.method === 'Page.navigate' || PRESS.has(msg.params?.type) && String(msg.method).startsWith('Input.')) inUse(sess.guestOf ?? sid, ctx);
  if (msg.method === 'Runtime.runIfWaitingForDebugger') {
    handleRunIfWaiting(raw, sid, sess, ctx);
    return;
  }
  if (msg.method === 'Runtime.enable' && !ctx.transparent) {
    handleRuntimeEnable(raw, msg.id, sid, sess, ctx);
    return;
  }
  if (sess.runtimeEnabled && sess.missingWorlds?.size && (msg.method === 'Page.createIsolatedWorld' || String(msg.method ?? '').startsWith('DOM.'))) {
    enqueueSession(sess, () => retryMissingWorlds(ctx.deps, sid, sess, { all: true }));
  }
  ctx.sendUp(raw);
}

/** What a press begins with. It may send the page to another site. */
const PRESS: ReadonlySet<unknown> = new Set(['mousePressed', 'touchStart', 'keyDown', 'rawKeyDown']);
/** The page that is in use holds the locale of its process. */
function inUse(sid: string | undefined, ctx: BridgeContext): void {
  const sess = sid && ctx.sessions.get(sid);
  if (sess && sess.type === 'page') ctx.locale.give(sid, localeOf(ctx.persona), pagesBeside(sid, sess, ctx.owners, ctx.sessions));
}

/**
 * Playwright detaches from a shared worker as soon as it runs, and Chrome then drops the worker's overrides: it would
 * tell the host's cores and languages. The client gets its answer, the session stays (#144).
 */
function keepSharedWorker(msg: any, ctx: BridgeContext): boolean {
  const target = String(msg.params?.sessionId ?? '');
  const sess = ctx.keepsSharedWorkers ? ctx.sessions.get(target) : undefined;
  if (sess?.type !== 'shared_worker') return false;
  sess.kept = true;
  const via = msg.sessionId ? { sessionId: msg.sessionId } : {};
  ctx.sendClient({ id: msg.id, result: {}, ...via });
  ctx.sendClient({ method: 'Target.detachedFromTarget', params: { sessionId: target }, ...via });
  return true;
}

/**
 * Chrome stops a service worker that is not needed and starts it with the next visit, in the session it had. It waits there as
 * a new one does, in a new world without the persona: let go only by the client's next Runtime.runIfWaitingForDebugger. A
 * page of its site does not open before that.
 */
function startsAgain(sess: SessionState): void {
  sess.waitingForDebugger = true;
  sess.stealthInjected = sess.workerContextSeen = false;
  sess.stealth = undefined;
}

function handleRunIfWaiting(raw: string, sid: string | undefined, sess: SessionState, ctx: BridgeContext): void {
  // Queue stealth/persona overrides onto upWs synchronously before resuming the paused target (#15, #42).
  const waited = sess.waitingForDebugger;
  sess.waitingForDebugger = false;
  const pendingId = sess.pendingEnableId;
  sess.pendingEnableId = undefined;
  const stealthDone = ctx.applyShellStealth(sid, sess);
  // To a worker that already runs this means nothing, unless another client has stopped it: then it would go on (#142).
  const late = waited && sid && ctx.toStart;
  if (late && WORKER_TYPES.has(sess.type)) late.add(sid);
  // A tab that a page opened takes the locale over first, and not before it answers: until then the other page would be without.
  if (waited && sess.group && ctx.persona) void stealthDone.then(() => { inUse(sid, ctx); ctx.sendUp(raw); });
  else if (!WORKER_TYPES.has(sess.type) || waited && !late) ctx.sendUp(raw);
  else ctx.sendClient({ id: JSON.parse(raw).id, result: {}, ...(sid ? { sessionId: sid } : {}) });
  if (WORKER_TYPES.has(sess.type)) {
    if (sess.pendingWorkerDisable) armWorkerDisable(ctx, sid, sess, stealthDone);
    return;
  }
  enqueueSession(sess, async () => {
    await stealthDone;
    if (pendingId !== undefined && ctx.deps.isSessionAlive(sid, sess)) {
      await finishRuntimeEnable(ctx.deps, sid, sess, pendingId);
    }
  });
}

function handleRuntimeEnable(raw: string, msgId: number, sid: string | undefined, sess: SessionState, ctx: BridgeContext): void {
  sess.runtimeEnabled = true;
  if (WORKER_TYPES.has(sess.type)) {
    sess.pendingWorkerDisable = true;
    ctx.sendUp(raw);
    if (!sess.waitingForDebugger) armWorkerDisable(ctx, sid, sess);
    return;
  }
  if (sess.waitingForDebugger) {
    sess.pendingEnableId = msgId;
    return;
  }
  enqueueSession(sess, async () => {
    await ctx.applyShellStealth(sid, sess);
    if (ctx.deps.isSessionAlive(sid, sess)) await finishRuntimeEnable(ctx.deps, sid, sess, msgId);
  });
}

/** A session is leaving, or its document went to another site: what Chrome drops with it for others is set again. */
function restoreAfter(left: SessionState, ctx: BridgeContext, moved = false): void {
  const send = (method: string, params: Record<string, unknown>, sid: string) => { void ctx.deps.upCall(method, params, sid).catch(() => undefined); };
  restoreIdentity(ctx.owners, ctx.persona, left, sid => ctx.sessions.get(sid)?.type ?? '', send, moved);
  if (left.guestOf || !PLACE_HOLDERS.has(left.type)) return;
  workersStay(left, ctx.sessions, send);
  if (ctx.workers) for (const tab of tabsBeside(left, ctx.sessions)) ctx.workers.placeAgain(tab);
}

function detachSession(detachedSid: string, ctx: BridgeContext): void {
  const old = ctx.sessions.get(detachedSid);
  ctx.owners.detached(detachedSid, old);
  ctx.locale.gone(detachedSid);
  if (old && !old.guestOf) ctx.tap?.detached(detachedSid);
  if (old) { clearSessionTimers(old); forgetUnderWay(old, ctx.underWay); ctx.sessions.delete(detachedSid); restoreAfter(old, ctx); }
  for (const [id, entry] of [...ctx.pending]) {
    if (entry.sessionId !== detachedSid) continue;
    clearTimeout(entry.timer);
    ctx.pending.delete(id);
    entry.rej(new Error('CDP target detached'));
  }
}

/**
 * A frame in another process arrives as a target of the session that holds it, after that session's Page events for the
 * frames around it. Those wait in a queue (handlePageEvent); a target sent ahead of them is placed under the wrong
 * parent by Playwright, and a challenge's slider frame is then not found inside the challenge (#85).
 */
function forwardTargetEvent(raw: string, parentSid: string | undefined, type: string, ctx: BridgeContext): void {
  if (type === 'iframe') enqueueSession(ctx.getSess(parentSid), () => ctx.sendRawClient(raw));
  else ctx.sendRawClient(raw);
}

function handleUpstreamMessage(raw: string, ctx: BridgeContext): void {
  let msg: any;
  try { msg = JSON.parse(raw); } catch { ctx.sendRawClient(raw); return; }
  if (typeof msg.id === 'number' && msg.id >= INTERNAL_ID_BASE) {
    const entry = ctx.pending.get(msg.id);
    if (entry) {
      clearTimeout(entry.timer);
      ctx.pending.delete(msg.id);
      if (msg.error) entry.rej(new Error(msg.error.message ?? 'CDP error'));
      else entry.res(msg.result);
    }
    return;
  }
  if (typeof msg.id === 'number') { ctx.sendRawClient(raw); return; }
  if (msg.method === 'Target.attachedToTarget' && msg.params?.sessionId) {
    const child = ctx.getSess(String(msg.params.sessionId));
    child.type = msg.params.targetInfo?.type ?? 'page';
    child.waitingForDebugger = Boolean(msg.params.waitingForDebugger);
    child.parentSid = msg.sessionId;
    child.context = msg.params.targetInfo?.browserContextId;
    if (typeof msg.params.targetInfo?.targetId === 'string' && msg.params.targetInfo.targetId) {
      child.rootFrameId = String(msg.params.targetInfo.targetId);
      child.host = hostOf(msg.params.targetInfo.url);
      ctx.underWay.delete(child.rootFrameId);
    }
    if (child.type === 'page' && msg.params.targetInfo?.canAccessOpener) openedBy(msg.params.targetInfo.openerId, child, ctx.sessions);
    ctx.owners.attached(String(msg.params.targetInfo?.targetId ?? ''), String(msg.params.sessionId), child);
    if (!child.guestOf) ctx.tap?.attached(String(msg.params.sessionId), { type: child.type, targetId: child.targetId ?? '', url: String(msg.params.targetInfo?.url ?? ''), parent: msg.sessionId });
    // One that does not wait to be let go runs already: it gets the persona at once, not when the client asks.
    if (child.type === 'iframe' && !child.waitingForDebugger) void ctx.applyShellStealth(String(msg.params.sessionId), child);
    if (child.type !== 'iframe' || !holdFrame(ctx.getSess(msg.sessionId), msg.params, raw)) forwardTargetEvent(raw, msg.sessionId, child.type, ctx);
    return;
  }
  if (msg.method === 'Target.detachedFromTarget' && msg.params?.sessionId) {
    const { type, kept } = ctx.getSess(String(msg.params.sessionId));
    dropHeldFrame(ctx.getSess(msg.sessionId), String(msg.params.sessionId));
    detachSession(String(msg.params.sessionId), ctx);
    if (kept) return;
    forwardTargetEvent(raw, msg.sessionId, type, ctx);
    return;
  }
  const sid: string | undefined = msg.sessionId;
  const sess = ctx.getSess(sid);
  if (ctx.tap && sid && !sess.guestOf && isTapped(msg.method) && ctx.tap.event(sid, msg.method, msg.params)) return;
  if (sess.kept) return;
  if (WORKER_TYPES.has(sess.type)) {
    if (msg.method === 'Inspector.targetCrashed') restoreAfter(sess, ctx);
    if (msg.method === 'Inspector.targetReloadedAfterCrash') startsAgain(sess);
    ctx.sendRawClient(raw);
    if (msg.method === 'Runtime.executionContextCreated') {
      sess.workerContextSeen = true;
      if (sess.pendingWorkerDisable && !sess.waitingForDebugger) armWorkerDisable(ctx, sid, sess, sess.stealth);
    }
    return;
  }
  if (msg.method === 'Inspector.targetCrashed' && sess.type === 'iframe' && !sess.guestOf) { frameDied(sid!, sess, ctx); return; }
  if (typeof msg.method === 'string' && msg.method.startsWith('Page.')) {
    const { host } = sess;
    noteUnderWay(msg, sess, ctx.underWay);
    if (msg.method === 'Page.frameNavigated' && !sess.guestOf && sess.targetId && msg.params?.frame?.id === sess.rootFrameId) {
      ctx.owners.navigated(sess.targetId);
      if (host && host !== sess.host) restoreAfter(sess, ctx, true);
    }
    if (!isRestore(msg)) watchHistory(msg, sess, frame => forwardTargetEvent(frame, sid, 'iframe', ctx));
    enqueueSession(sess, () => handlePageEvent(raw, msg, sid, sess, ctx));
    if (msg.method === 'Page.downloadWillBegin') enqueueSession(sess, () => ctx.files.pageTold(msg.params.guid));
    return;
  }
  if (!String(msg.method).startsWith('Browser.download') || !ctx.files.holds(raw, msg.method, msg.params, frame => [...ctx.sessions.values()].some(known => known.rootFrameId === frame))) ctx.sendRawClient(raw);
}

/**
 * The renderer of a frame of another site has died (#474). Playwright gives up the whole page for that, and the tab was
 * closed with what was typed in it. A session that lets go of the dead frame makes Chrome tell the client that the frame
 * is gone, and when the frame loads again Chrome attaches it as it does a new one, with the persona before its first script.
 */
function frameDied(sid: string, sess: SessionState, ctx: BridgeContext): void {
  void ctx.deps.upCall('Target.detachFromTarget', { sessionId: sid }, sess.parentSid).catch(() => undefined);
}

const hostOf = (url: unknown): string | undefined => { try { return new URL(String(url)).host || undefined; } catch { return undefined; } };

function noteUnderWay({ method, params }: any, sess: SessionState, underWay: Map<string, SessionState>): void {
  const { rootFrameId } = sess;
  // A frame on the page's own host shares its process, and with it the session that has the persona. Any other may get its own.
  if (method === 'Page.frameStartedNavigating' && params.frameId !== rootFrameId && hostOf(params.url) !== sess.host && !/sameDocument/i.test(String(params.navigationType))) underWay.set(params.frameId, sess);
  else if (method === 'Page.frameNavigated' && params.frame.id === rootFrameId) { sess.host = hostOf(params.frame.url); forgetUnderWay(sess, underWay); }
  else if (method === 'Page.frameNavigated') underWay.delete(params.frame.id);
  else if (method === 'Page.frameStoppedLoading' || method === 'Page.frameDetached') underWay.delete(params.frameId);
}
/** The document around them is gone. */
function forgetUnderWay(sess: SessionState, underWay: Map<string, SessionState>): void {
  for (const [frame, owner] of underWay) if (owner === sess) underWay.delete(frame);
}

/** A promise only where the client has to wait for the contexts of a document; the rest is handed on at once. */
function handlePageEvent(raw: string, msg: any, sid: string | undefined, sess: SessionState, ctx: BridgeContext): Promise<void> | void {
  if (isRestore(msg)) return restorePage(ctx.deps, raw, msg.params.frame, sid, sess, ctx.sendRawClient);
  if (sess.runtimeEnabled && msg.method === 'Page.frameNavigated' && msg.params?.frame) {
    const frame = msg.params.frame;
    const isRoot = isSessionRoot(sess, frame);
    if (isRoot) {
      sess.generation++;
      sess.frameCtxs.clear();
      sess.missingWorlds?.clear();
      emitContextsCleared(ctx.sendClient, sid);
    } else {
      emitContextDestroyed(ctx.sendClient, sid, sess.frameCtxs.get(frame.id) ?? []);
      sess.frameCtxs.delete(frame.id);
      sess.missingWorlds?.delete(frame.id);
    }
    ctx.sendRawClient(raw);
    return synthesizeFrameWorlds(ctx.deps, sid, sess, frame.id, frame.securityOrigin ?? '', isRoot);
  }
  if (msg.method === 'Page.frameAttached') {
    ctx.sendRawClient(raw);
    return;
  }
  if (sess.runtimeEnabled && msg.method === 'Page.frameDetached' && msg.params?.frameId) {
    const frameId = String(msg.params.frameId);
    emitContextDestroyed(ctx.sendClient, sid, sess.frameCtxs.get(frameId) ?? []);
    sess.frameCtxs.delete(frameId);
    sess.missingWorlds?.delete(frameId);
    ctx.sendRawClient(raw);
    return;
  }
  if (sess.runtimeEnabled && sess.missingWorlds?.size && LIFECYCLE_RETRY.has(msg.method) && (msg.method !== 'Page.lifecycleEvent' || READY_LIFECYCLE.has(msg.params?.name))) {
    const frameId = typeof msg.params?.frameId === 'string' ? msg.params.frameId : undefined;
    return retryMissingWorlds(ctx.deps, sid, sess, frameId ? { frameId } : undefined).finally(() => ctx.sendRawClient(raw));
  }
  ctx.sendRawClient(raw);
}
