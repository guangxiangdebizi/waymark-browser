import http from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const pwDir = dirname(require.resolve('playwright-core/package.json'));
const { ws: WebSocket, wsServer: WebSocketServer } = require(join(pwDir, 'lib', 'utilsBundle.js')) as {
  ws: any;
  wsServer: any;
};

const INTERNAL_ID_BASE = 900_000_000;

export interface StealthProxyOptions {
  /** Electron shell tabs: window.chrome and outerWidth geometry compatibility. */
  stealthShell?: boolean;
  /** Clamp offscreen negative screenX/screenY coordinates to normal desktop coordinates. */
  stealthOffscreen?: boolean;
}

export interface StealthProxyHandle {
  endpoint: string;
  port: number;
  close(): Promise<void>;
}

interface SessionState {
  type: string;
  utilityWorld: string;
  runtimeEnabled: boolean;
  stealthInjected: boolean;
  waitingForDebugger?: boolean;
  pendingEnableId?: number;
  /** The injection under way or done, which a paused target waits for before it may run. */
  stealth?: Promise<void>;
  chain: Promise<void>;
  frameCtxs: Map<string, number[]>;
}

const OFFSCREEN_SCRIPT = `(() => {
  try {
    for (const [prop, fallback] of [['screenX', 48], ['screenLeft', 48], ['screenY', 36], ['screenTop', 36]]) {
      const d = Object.getOwnPropertyDescriptor(window, prop) || Object.getOwnPropertyDescriptor(Window.prototype, prop);
      if (d && d.get) {
        const orig = d.get;
        Object.defineProperty(window, prop, { ...d, get: function () { const v = orig.call(this); return v < -100 ? fallback : v; } });
      }
    }
  } catch {}
})();`;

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

function parseContextId(objectId: unknown): number {
  if (typeof objectId !== 'string' || !objectId) return 0;
  if (objectId.startsWith('{')) {
    try { return Number(JSON.parse(objectId).injectedScriptId) || 0; } catch { return 0; }
  }
  return Number(objectId.split('.')[1]) || 0;
}

/**
 * Local loopback CDP proxy. Page targets use synthetic contexts; out-of-process
 * iframe targets use Chromium's native Runtime context lifecycle.
 */
export async function startStealthCdpProxy(upstreamEndpoint: string, options: StealthProxyOptions = {}): Promise<StealthProxyHandle> {
  const upstreamUrl = new URL(upstreamEndpoint);
  const upstreamHost = `${upstreamUrl.hostname}:${upstreamUrl.port}`;
  const sockets = new Set<any>();

  const server = http.createServer(async (req, res) => {
    try {
      const up = await fetch(`http://${upstreamHost}${req.url ?? '/'}`);
      const addr = server.address() as { port: number };
      const body = (await up.text()).replaceAll(upstreamHost, `127.0.0.1:${addr.port}`);
      res.writeHead(up.status, { 'content-type': up.headers.get('content-type') ?? 'application/json' });
      res.end(body);
    } catch (error) {
      res.writeHead(502);
      res.end(String(error));
    }
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('connection', sock => { sockets.add(sock); sock.on('close', () => sockets.delete(sock)); });
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (clientWs: any) => bridgeCdpSocket(clientWs, upstreamHost, req.url ?? '/', options));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as { port: number }).port;
  return {
    port,
    endpoint: `http://127.0.0.1:${port}`,
    async close() {
      for (const client of wss.clients) { try { client.terminate(); } catch {} }
      for (const sock of sockets) { try { sock.destroy(); } catch {} }
      await new Promise<void>(resolve => wss.close(() => server.close(() => resolve())));
    }
  };
}

function injectStealth(options: StealthProxyOptions, sid: string | undefined, sess: SessionState, upCall: (m: string, p?: Record<string, unknown>, sid?: string) => Promise<any>): Promise<void> {
  if (sess.stealth) return sess.stealth;
  const frame = sess.type === 'page' || sess.type === 'iframe';
  if ((!options.stealthShell && !options.stealthOffscreen) || sess.stealthInjected || !frame) return Promise.resolve();
  sess.stealthInjected = true;
  const extra: Array<Promise<unknown>> = [];
  if (options.stealthShell) extra.push(upCall('Page.addScriptToEvaluateOnNewDocument', { source: SHELL_STEALTH_SCRIPT }, sid).catch(() => undefined));
  if (options.stealthOffscreen) extra.push(upCall('Page.addScriptToEvaluateOnNewDocument', { source: OFFSCREEN_SCRIPT }, sid).catch(() => undefined));
  sess.stealth = Promise.all(extra).then(() => undefined, () => undefined);
  return sess.stealth;
}

function bridgeCdpSocket(clientWs: any, upstreamHost: string, path: string, options: StealthProxyOptions): void {
  const upWs = new WebSocket(`ws://${upstreamHost}${path}`);
  const sessions = new Map<string, SessionState>();
  const pending = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>();
  let nextId = INTERNAL_ID_BASE;
  let upOpen = false;
  const queue: string[] = [];

  const sendUp = (raw: string) => { if (upOpen && upWs.readyState === WebSocket.OPEN) upWs.send(raw); else if (!upOpen) queue.push(raw); };
  const sendClient = (obj: Record<string, unknown>) => { if (clientWs.readyState === WebSocket.OPEN) clientWs.send(JSON.stringify(obj)); };
  const getSess = (sid = ''): SessionState => {
    let s = sessions.get(sid);
    if (!s) { s = { type: 'page', utilityWorld: '__playwright_utility_world__', runtimeEnabled: false, stealthInjected: false, chain: Promise.resolve(), frameCtxs: new Map() }; sessions.set(sid, s); }
    return s;
  };
  const upCall = (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> => new Promise((res, rej) => {
    const id = ++nextId;
    pending.set(id, { res, rej });
    sendUp(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    setTimeout(() => { if (pending.delete(id)) rej(new Error(`CDP timeout: ${method}`)); }, 4000).unref();
  });

  const applyShellStealth = (sid: string | undefined, sess: SessionState) => injectStealth(options, sid, sess, upCall);

  const synthesizeFrame = async (sid: string | undefined, frameId: string, origin: string, isMain: boolean) => {
    const sess = getSess(sid);
    const created: number[] = [];
    const resolveMainCtx = async (): Promise<number> => {
      try {
        let backendNodeId: number | undefined;
        if (isMain) backendNodeId = (await upCall('DOM.getDocument', { depth: 0 }, sid))?.root?.backendNodeId;
        else {
          const owner = await upCall('DOM.getFrameOwner', { frameId }, sid);
          const desc = await upCall('DOM.describeNode', { backendNodeId: owner.backendNodeId, depth: 1, pierce: true }, sid);
          backendNodeId = desc?.node?.contentDocument?.backendNodeId;
        }
        if (!backendNodeId) return 0;
        const resolved = await upCall('DOM.resolveNode', { backendNodeId }, sid);
        return parseContextId(resolved?.object?.objectId);
      } catch { return 0; }
    };
    let mainId = await resolveMainCtx();
    if (!mainId) { await new Promise(r => setTimeout(r, 25)); mainId = await resolveMainCtx(); }
    if (mainId > 0) {
      created.push(mainId);
      sendClient({ ...(sid ? { sessionId: sid } : {}), method: 'Runtime.executionContextCreated', params: { context: { id: mainId, origin, name: '', uniqueId: `main-${frameId}-${mainId}`, auxData: { isDefault: true, type: 'default', frameId } } } });
    }
    if (sess.utilityWorld) {
      try {
        const iso = await upCall('Page.createIsolatedWorld', { frameId, worldName: sess.utilityWorld, grantUniveralAccess: true }, sid);
        if (iso?.executionContextId) {
          created.push(iso.executionContextId);
          sendClient({ ...(sid ? { sessionId: sid } : {}), method: 'Runtime.executionContextCreated', params: { context: { id: iso.executionContextId, origin, name: sess.utilityWorld, uniqueId: `util-${frameId}-${iso.executionContextId}`, auxData: { isDefault: false, type: 'isolated', frameId } } } });
        }
      } catch {}
    }
    sess.frameCtxs.set(frameId, created);
  };

  upWs.on('open', () => { upOpen = true; while (queue.length) upWs.send(queue.shift()!); });
  clientWs.on('message', (data: Buffer | string) => handleClientMessage(typeof data === 'string' ? data : data.toString(), getSess, sendUp, sendClient, upCall, applyShellStealth, synthesizeFrame, () => ++nextId));
  upWs.on('message', (data: Buffer | string) => handleUpstreamMessage(typeof data === 'string' ? data : data.toString(), pending, getSess, sendClient, synthesizeFrame, clientWs));
  clientWs.on('close', () => { try { upWs.close(); } catch {} });
  upWs.on('close', () => { try { clientWs.close(); } catch {} });
  clientWs.on('error', () => { try { upWs.close(); } catch {} });
  upWs.on('error', () => { try { clientWs.close(); } catch {} });
}

async function finishRuntimeEnable(
  sid: string | undefined,
  msgId: number,
  upCall: (m: string, p?: Record<string, unknown>, sid?: string) => Promise<any>,
  synthesizeFrame: (sid: string | undefined, fid: string, origin: string, isMain: boolean) => Promise<void>,
  sendClient: (o: Record<string, unknown>) => void
): Promise<void> {
  try {
    const tree = await upCall('Page.getFrameTree', {}, sid);
    const walk = async (node: any, isMain: boolean): Promise<void> => {
      if (!node?.frame?.id) return;
      await synthesizeFrame(sid, node.frame.id, node.frame.securityOrigin ?? '', isMain);
      for (const child of node.childFrames ?? []) await walk(child, false);
    };
    await walk(tree?.frameTree, true);
  } catch {}
  sendClient({ id: msgId, ...(sid ? { sessionId: sid } : {}), result: {} });
}

function handleClientMessage(
  raw: string,
  getSess: (sid?: string) => SessionState,
  sendUp: (s: string) => void,
  sendClient: (o: Record<string, unknown>) => void,
  upCall: (m: string, p?: Record<string, unknown>, sid?: string) => Promise<any>,
  applyShellStealth: (sid: string | undefined, sess: SessionState) => Promise<void>,
  synthesizeFrame: (sid: string | undefined, fid: string, origin: string, isMain: boolean) => Promise<void>,
  allocId: () => number
): void {
  let msg: any;
  try { msg = JSON.parse(raw); } catch { sendUp(raw); return; }
  const sid: string | undefined = msg.sessionId;
  const sess = getSess(sid);
  if (msg.method === 'Page.addScriptToEvaluateOnNewDocument' && msg.params?.worldName) {
    const nextWorld = String(msg.params.worldName);
    const changed = nextWorld !== sess.utilityWorld;
    sess.utilityWorld = nextWorld;
    sendUp(raw);
    if (changed && sess.runtimeEnabled && !sess.waitingForDebugger && sess.type !== 'worker' && sess.type !== 'service_worker') {
      sess.chain = sess.chain.then(async () => {
        try {
          const tree = await upCall('Page.getFrameTree', {}, sid);
          const walk = async (node: any): Promise<void> => {
            if (!node?.frame?.id) return;
            const frameId = node.frame.id;
            const origin = node.frame.securityOrigin ?? '';
            try {
              const iso = await upCall('Page.createIsolatedWorld', { frameId, worldName: nextWorld, grantUniveralAccess: true }, sid);
              if (iso?.executionContextId) {
                const list = sess.frameCtxs.get(frameId) ?? [];
                list.push(iso.executionContextId);
                sess.frameCtxs.set(frameId, list);
                sendClient({ ...(sid ? { sessionId: sid } : {}), method: 'Runtime.executionContextCreated', params: { context: { id: iso.executionContextId, origin, name: nextWorld, uniqueId: `util-${frameId}-${iso.executionContextId}`, auxData: { isDefault: false, type: 'isolated', frameId } } } });
              }
            } catch {}
            for (const child of node.childFrames ?? []) await walk(child);
          };
          await walk(tree?.frameTree);
        } catch {}
      });
    }
    return;
  }
  if (msg.method === 'Page.enable') void applyShellStealth(sid, sess);
  if (msg.method === 'Runtime.runIfWaitingForDebugger') {
    // Queue stealth overrides onto upWs synchronously before resuming the paused target (#42).
    sess.waitingForDebugger = false;
    const pendingId = sess.pendingEnableId;
    sess.pendingEnableId = undefined;
    const stealthDone = applyShellStealth(sid, sess);
    sendUp(raw);
    sess.chain = sess.chain.then(async () => {
      await stealthDone;
      if (pendingId !== undefined) await finishRuntimeEnable(sid, pendingId, upCall, synthesizeFrame, sendClient);
    });
    return;
  }
  if (msg.method !== 'Runtime.enable') { sendUp(raw); return; }
  // An out-of-process iframe owns its own execution contexts. Its frame parent belongs
  // to a different target, so use the browser's native Runtime events for this session.
  if (sess.type === 'iframe') { sendUp(raw); return; }
  if (sess.type === 'worker' || sess.type === 'service_worker') {
    sendUp(raw);
    sendUp(JSON.stringify({ id: allocId(), ...(sid ? { sessionId: sid } : {}), method: 'Runtime.disable', params: {} }));
    return;
  }
  sess.runtimeEnabled = true;
  if (sess.waitingForDebugger) {
    sess.pendingEnableId = msg.id;
    return;
  }
  sess.chain = sess.chain.then(async () => {
    await applyShellStealth(sid, sess);
    await finishRuntimeEnable(sid, msg.id, upCall, synthesizeFrame, sendClient);
  });
}

function handleUpstreamMessage(
  raw: string,
  pending: Map<number, { res: (v: any) => void; rej: (e: Error) => void }>,
  getSess: (sid?: string) => SessionState,
  sendClient: (o: Record<string, unknown>) => void,
  synthesizeFrame: (sid: string | undefined, fid: string, origin: string, isMain: boolean) => Promise<void>,
  clientWs: any
): void {
  let msg: any;
  try { msg = JSON.parse(raw); } catch { if (clientWs.readyState === WebSocket.OPEN) clientWs.send(raw); return; }
  if (typeof msg.id === 'number' && msg.id >= INTERNAL_ID_BASE) {
    const entry = pending.get(msg.id);
    if (entry) { pending.delete(msg.id); if (msg.error) entry.rej(new Error(msg.error.message ?? 'CDP error')); else entry.res(msg.result); }
    return;
  }
  if (msg.method === 'Target.attachedToTarget' && msg.params?.sessionId) {
    const child = getSess(msg.params.sessionId);
    child.type = msg.params.targetInfo?.type ?? 'page';
    child.waitingForDebugger = Boolean(msg.params.waitingForDebugger);
  }
  if (typeof msg.id === 'number') {
    if (clientWs.readyState === WebSocket.OPEN) clientWs.send(raw);
    return;
  }
  const sid: string | undefined = msg.sessionId;
  const sess = getSess(sid);
  sess.chain = sess.chain.then(async () => {
    if (sess.runtimeEnabled && msg.method === 'Page.frameNavigated' && msg.params?.frame) {
      const f = msg.params.frame;
      if (!f.parentId) { sess.frameCtxs.clear(); sendClient({ ...(sid ? { sessionId: sid } : {}), method: 'Runtime.executionContextsCleared', params: {} }); }
      else for (const cid of sess.frameCtxs.get(f.id) ?? []) sendClient({ ...(sid ? { sessionId: sid } : {}), method: 'Runtime.executionContextDestroyed', params: { executionContextId: cid } });
      if (clientWs.readyState === WebSocket.OPEN) clientWs.send(raw);
      await synthesizeFrame(sid, f.id, f.securityOrigin ?? '', !f.parentId);
      return;
    }
    if (sess.runtimeEnabled && msg.method === 'Page.frameAttached' && msg.params?.frameId) {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.send(raw);
      await synthesizeFrame(sid, msg.params.frameId, '', false);
      return;
    }
    if (sess.runtimeEnabled && msg.method === 'Page.frameDetached' && msg.params?.frameId) {
      for (const cid of sess.frameCtxs.get(msg.params.frameId) ?? []) sendClient({ ...(sid ? { sessionId: sid } : {}), method: 'Runtime.executionContextDestroyed', params: { executionContextId: cid } });
      sess.frameCtxs.delete(msg.params.frameId);
    }
    if (clientWs.readyState === WebSocket.OPEN) clientWs.send(raw);
  });
}
