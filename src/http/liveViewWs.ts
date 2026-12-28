import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Express } from 'express';
import type { Page } from 'playwright-core';
import { WebSocket, WebSocketServer } from 'ws';
import { liveViewport, type LiveViewport } from '../browser/LiveViewport.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { refuseWebRequest } from '../core/auth/webOrigin.js';
import type { AccessControl } from './accessControl.js';
import type { Channel } from './liveContacts.js';
import type { LiveHands } from './liveHands.js';

interface Grant {
  id: number;
  page: Page;
  profile: string;
  mode: 'view' | 'control';
  host: string;
  owner: string;
  expires: number;
  deadline: number;
  run: ReturnType<typeof AsyncLocalStorage.snapshot>;
}

export interface LiveServices {
  runtime: BrowserRuntime;
  hands: LiveHands;
  meta(id: number, viewer?: Channel | string): Promise<unknown>;
  input(id: number, body: unknown, channel: Channel): Promise<number>;
}

function frame(id: number, serial: number, jpeg: Buffer) {
  const header = Buffer.from(JSON.stringify({ pageId: id, serial }));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(header.length);
  return Buffer.concat([size, header, jpeg]);
}

function serve(ws: WebSocket, grant: Grant, services: LiveServices) {
  const { id, page, mode, run } = grant;
  let viewport: LiveViewport | undefined, updating = false;
  let channel: Channel | undefined;
  const abort = new AbortController(), signal = abort.signal;
  const send = (message: unknown) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message)); };
  const failed = () => ws.terminate();
  const closed = () => ws.close(4004);
  const update = async () => {
    if (updating || signal.aborted) return;
    updating = true;
    try {
      if (Date.now() >= grant.expires) return ws.terminate();
      if (services.runtime.livePage(id) !== page || await services.runtime.profileOf(id) !== grant.profile) return closed();
      if (!ws.bufferedAmount) send({ meta: await services.meta(id, channel) });
    } catch { closed(); }
    finally { updating = false; }
  };
  let lastPong = performance.now();
  ws.on('pong', () => { lastPong = performance.now(); });
  const timer = setInterval(() => {
    if (performance.now()-lastPong > 15000) return ws.terminate();
    if (ws.readyState === WebSocket.OPEN && !ws.bufferedAmount) ws.ping();
    void update();
  }, 1200);
  const popup = () => { void update(); };
  page.once('close', closed).once('crash', closed).on('popup', popup);
  ws.once('close', () => {
    abort.abort();
    if (channel) services.hands.drop(id, channel);
    clearInterval(timer);
    page.off('close', closed).off('crash', closed).off('popup', popup);
    void viewport?.stop();
  });
  ws.on('error', () => ws.terminate());
  ws.pause();
  void update();
  void liveViewport(page, { send: (jpeg, serial) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(frame(id, serial, jpeg));
  }, failed }, mode === 'view').then(async view => {
    if (signal.aborted) return view.stop();
    viewport = view;
    const connection = channel = { page, session: view.session, signal };
    let tail = Promise.resolve(), waiting = 0;
    ws.on('message', (data, binary) => {
      try {
        const packet = JSON.parse(data.toString());
        if (binary || !packet) return ws.close(1003);
        if (packet.displayed) return view.displayed(packet.displayed);
        const request = packet.request;
        if (mode !== 'control' || !Number.isSafeInteger(request)) return ws.close(1008);
        if (waiting >= 8) return ws.terminate();
        // The sender waits for each chunk receipt. Serialize a racing cancel or hand-back, not frame credits.
        waiting++;
        tail = tail.then(() => run(async () => {
          if (signal.aborted || Date.now() >= grant.expires || services.runtime.livePage(id) !== page) return ws.terminate();
          const status = await services.input(id, packet, connection);
          send({ request, status, held: services.hands.renew(id, connection) });
          waiting--;
        })).catch(failed);
      } catch { ws.close(1008); }
    });
    ws.resume();
    await view.start();
  }).catch(failed);
}

export function mountLiveView(app: Express, services: LiveServices, access?: AccessControl) {
  let revision = 0;
  const tickets = new Map<string, Grant>(), active = new Map<WebSocket, Grant>();
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, clientTracking: false });
  const { runtime } = services;
  app.post('/api/copilot/:pageId/ticket', async (req, res) => {
    const id = Number(req.params.pageId), mode = req.body?.mode;
    const host = req.get('host'), principal = access?.principalOf(req);
    if (!host || !Number.isSafeInteger(id) || (mode !== 'control' && mode !== 'view')) return void res.sendStatus(400);
    try {
      const at = revision, page = runtime.livePage(id), profile = await runtime.profileOf(id);
      if (at !== revision) return void res.sendStatus(403);
      const ticket = randomBytes(32).toString('hex');
      const owner = principal?.tokenId ?? (principal?.kind === 'master' ? 'master' : '');
      for (const [key, grant] of tickets) if (grant.deadline <= Date.now()) tickets.delete(key);
      if (tickets.size >= 256) return void res.sendStatus(429);
      tickets.set(ticket, { id, mode, page, profile, host, owner, deadline: Date.now() + 10000,
        expires: principal?.expiresAt ?? Infinity, run: AsyncLocalStorage.snapshot() });
      res.set('Cache-Control', 'no-store').json({ ticket });
    } catch { res.sendStatus(404); }
  });

  async function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const deny = () => socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    const [protocol, ticket] = req.headers['sec-websocket-protocol']?.split(/,\s*/) ?? [];
    const grant = tickets.get(ticket);
    tickets.delete(ticket);
    if (protocol !== 'wm-live' || !grant || req.method !== 'GET' || !req.headers.origin ||
      req.url !== '/api/copilot/' + grant.id + '/live/' + grant.mode ||
      refuseWebRequest({ method: req.method, path: req.url, host: req.headers.host, origin: req.headers.origin, ownHost: grant.host })) return deny();
    try {
      const { page, id } = grant, at = revision;
      if (await runtime.profileOf(id) !== grant.profile || at !== revision || runtime.livePage(id) !== page || page.isClosed() ||
        Date.now() >= Math.min(grant.deadline, grant.expires)) return deny();
      wss.handleUpgrade(req, socket, head, ws => {
        active.set(ws, grant);
        const timeout = grant.expires - Date.now();
        const expiry = timeout < 2 ** 31 ? setTimeout(() => ws.terminate(), timeout).unref() : undefined;
        ws.once('close', () => { clearTimeout(expiry); active.delete(ws); });
        grant.run(() => serve(ws, grant, services));
      });
    } catch { deny(); }
  }

  function revoke(owner?: string) {
    revision++;
    for (const [key, g] of tickets) if (owner === undefined || g.owner === owner) tickets.delete(key);
    for (const [ws, g] of active) if (owner === undefined || g.owner === owner) ws.terminate();
  }
  return {
    attach: (http: Server) => http.on('upgrade', upgrade),
    revoke,
    close() { revoke(); services.hands.close(); wss.close(); }
  };
}
