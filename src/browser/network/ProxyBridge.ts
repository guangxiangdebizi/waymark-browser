import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import type { ProxyPlan, ProxyServer } from '../../profiles.js';
import {
  basicAuthHeader, hasConflictingHostHeader, HOP_BY_HOP, parseAuthority, parseForwardUrl,
  parsePacAnswerServer, resolveBridgeRoute, sanitizeForwardHeaders, UpstreamStatusError, type ConcreteProxy
} from './proxyBridgeCodec.js';
import { ownLoopbackPort } from '../../core/auth/loopbackGuard.js';
import { openSocks5Tunnel, Socks5Error } from './socks5Client.js';
import { systemProxyFor } from './systemProxy.js';

export interface ProxyBridgeOptions {
  /** Asked for every new connection; 0 is no limit, undefined the default below. */
  maxActiveConnections?: () => number | undefined;
  connectTimeoutMs?: number;
}

interface ProfileBridge {
  server: http.Server;
  port: number;
  plan: ProxyPlan;
  sockets: Set<net.Socket>;
}

/**
 * What one browser holds open through one proxy at most, measured on Chrome and Edge 159: about 240 connections for pages
 * and as many for WebSockets, however many are asked for. With this much for every profile, the bridge refuses nothing a
 * browser asks for, and the number is still an end for what is no browser (#220).
 */
export const CONNECTIONS_PER_PROFILE = 512;
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const MAX_CONNECT_HEADER_BYTES = 16_384;
const livePools = new Set<ProxyBridgePool>();
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    for (const pool of livePools) pool.disposeSync();
    livePools.clear();
  });
}

function connectRawSocket(host: string, port: number, useTls: boolean, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const cleanHost = host.replace(/^\[|\]$/g, '');
    const socket: net.Socket = useTls
      ? tls.connect({ host: cleanHost, port, ...(net.isIP(cleanHost) ? {} : { servername: cleanHost }) })
      : net.connect({ host: cleanHost, port });
    const event = useTls ? 'secureConnect' : 'connect';
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off(event, onReady);
      socket.off('error', onError);
      socket.off('close', onClose);
      if (err) { socket.destroy(); reject(err); } else resolve(socket);
    };
    const onReady = () => finish();
    const onError = (err: Error) => finish(new UpstreamStatusError(502, `Upstream connect failed: ${err.message}`));
    const onClose = () => finish(new UpstreamStatusError(502, 'Upstream closed before connect'));
    const timer = setTimeout(() => finish(new UpstreamStatusError(502, 'Upstream connect timed out')), timeoutMs);
    timer.unref?.();
    socket.once(event, onReady);
    socket.once('error', onError);
    socket.once('close', onClose);
  });
}

async function openHttpProxyTunnel(
  upstream: ConcreteProxy,
  targetAuthority: string,
  timeoutMs: number
): Promise<{ socket: net.Socket; leftover: Buffer }> {
  const socket = await connectRawSocket(upstream.host, upstream.port, upstream.scheme === 'https', timeoutMs);
  const auth = basicAuthHeader(upstream);
  const request = [
    `CONNECT ${targetAuthority} HTTP/1.1`, `Host: ${targetAuthority}`, 'Proxy-Connection: Keep-Alive',
    ...(auth ? [`Proxy-Authorization: ${auth}`] : []), '', ''
  ].join('\r\n');
  return await new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
      socket.off('end', onEnd);
    };
    const fail = (err: Error) => { if (!settled) { settled = true; cleanup(); socket.destroy(); reject(err); } };
    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      total += chunk.length;
      if (total > MAX_CONNECT_HEADER_BYTES) { fail(new UpstreamStatusError(502, 'Upstream CONNECT header too large')); return; }
      const joined = Buffer.concat(chunks, total);
      const sep = joined.indexOf('\r\n\r\n');
      if (sep < 0) return;
      const statusLine = joined.subarray(0, joined.indexOf('\r\n')).toString('latin1');
      const code = Number(/^HTTP\/1\.[01]\s+(\d{3})\b/.exec(statusLine)?.[1] ?? 502);
      if (code !== 200) { fail(new UpstreamStatusError(code === 407 ? 407 : 502, `Upstream CONNECT rejected (${code})`)); return; }
      settled = true;
      cleanup();
      socket.pause();
      resolve({ socket, leftover: joined.subarray(sep + 4) });
    };
    const onError = (err: Error) => fail(new UpstreamStatusError(502, `Upstream CONNECT error: ${err.message}`));
    const onEnd = () => fail(new UpstreamStatusError(502, 'Upstream closed during CONNECT'));
    const onClose = () => fail(new UpstreamStatusError(502, 'Upstream socket closed during CONNECT'));
    const timer = setTimeout(() => fail(new UpstreamStatusError(502, 'Upstream CONNECT timed out')), timeoutMs);
    timer.unref?.();
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('end', onEnd);
    socket.once('close', onClose);
    socket.write(request, err => { if (err) fail(new UpstreamStatusError(502, err.message)); });
  });
}

/** The way to one address now. Where the system decides, it is asked; without an answer there is no way, and the caller gets a 502. */
async function routeNow(plan: ProxyPlan, host: string, address: string): Promise<ProxyServer | undefined> {
  const route = resolveBridgeRoute(plan, host);
  if (route?.kind !== 'system') return route;
  const answer = await systemProxyFor(address);
  return answer === undefined ? undefined : parsePacAnswerServer(answer);
}

function sendSocketStatus(socket: net.Socket, status: number, text: string): void {
  if (!socket.destroyed && socket.writable) socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  else socket.destroy();
}

function sendHttpStatus(res: http.ServerResponse, status: number, text: string): void {
  if (res.destroyed) return;
  if (!res.headersSent) { res.writeHead(status, text, { Connection: 'close', 'Content-Length': '0' }); res.end(); }
  else res.destroy();
}

function statusFromError(err: unknown): { code: number; text: string } {
  if (err instanceof UpstreamStatusError && err.statusCode === 407) return { code: 407, text: 'Proxy Authentication Required' };
  if (err instanceof Socks5Error && err.authFailed) return { code: 407, text: 'Proxy Authentication Required' };
  return { code: 502, text: 'Bad Gateway' };
}

function pipeBidirectional(client: net.Socket, upstream: net.Socket, tracked: Set<net.Socket>, onDone: () => void): void {
  tracked.add(client);
  tracked.add(upstream);
  let finished = false;
  let closedCount = 0;
  const release = () => {
    if (finished) return;
    finished = true;
    tracked.delete(client);
    tracked.delete(upstream);
    onDone();
  };
  const abortBoth = () => { if (!client.destroyed) client.destroy(); if (!upstream.destroyed) upstream.destroy(); release(); };
  const onClose = (peer: net.Socket) => (hadError: boolean) => {
    closedCount++;
    if (hadError && !peer.destroyed) peer.destroy();
    if (closedCount >= 2 || peer.destroyed) release();
  };
  client.on('error', abortBoth);
  upstream.on('error', abortBoth);
  client.once('close', onClose(upstream));
  upstream.once('close', onClose(client));
  client.pipe(upstream, { end: true });
  upstream.pipe(client, { end: true });
  upstream.resume();
}

/**
 * Shared single-event-loop pool of unauthenticated `127.0.0.1:0` HTTP proxy listeners (issue #96).
 * Keeps upstream credentials out of browser argv/logs and always fails closed (502/407), never direct.
 */
export class ProxyBridgePool {
  private readonly bridges = new Map<string, ProfileBridge>();
  private readonly starting = new Map<string, Promise<number>>();
  private readonly maxActiveConnections: () => number | undefined;
  private readonly connectTimeoutMs: number;
  private activeConnections = 0;

  constructor(options: ProxyBridgeOptions = {}) {
    this.maxActiveConnections = options.maxActiveConnections ?? (() => undefined);
    this.connectTimeoutMs = Math.max(500, options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS);
    installExitHook();
    livePools.add(this);
  }

  getActiveConnections(): number { return this.activeConnections; }
  /** Of all profiles together, as it is now. */
  connectionLimit(): number {
    const set = this.maxActiveConnections();
    return set === 0 ? Infinity : set ?? Math.max(1, this.bridges.size) * CONNECTIONS_PER_PROFILE;
  }

  portOf(profile: string) { return this.bridges.get(profile)?.port; }

  async ensurePort(profile: string, plan: ProxyPlan, port = 0): Promise<number> {
    const inflight = this.starting.get(profile);
    if (inflight) await inflight.catch(() => undefined);
    const existing = this.bridges.get(profile);
    if (existing && existing.server.listening) {
      if (port && existing.port !== port) throw new Error('The local proxy port changed');
      existing.plan = plan;
      return existing.port;
    }
    const start = this.startBridge(profile, plan, port);
    this.starting.set(profile, start);
    try { return await start; }
    finally { if (this.starting.get(profile) === start) this.starting.delete(profile); }
  }

  private async startBridge(profile: string, plan: ProxyPlan, port: number): Promise<number> {
    const entry: ProfileBridge = { server: undefined as unknown as http.Server, port: 0, plan, sockets: new Set() };
    const server = http.createServer((req, res) => { void this.handleHttp(entry, req, res); });
    entry.server = server;
    server.on('connect', (req, socket, head) => { void this.handleConnect(entry, req, socket as net.Socket, head); });
    server.on('clientError', (_err, socket) => { sendSocketStatus(socket as net.Socket, 400, 'Bad Request'); });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') { server.close(); throw new Error('ProxyBridge failed to bind loopback port'); }
    entry.port = addr.port;
    server.once('close', ownLoopbackPort(addr.port));
    this.bridges.set(profile, entry);
    return entry.port;
  }

  private acquireSlot(): (() => void) | undefined {
    if (this.activeConnections >= this.connectionLimit()) return undefined;
    this.activeConnections++;
    let released = false;
    return () => { if (!released) { released = true; this.activeConnections = Math.max(0, this.activeConnections - 1); } };
  }

  private async handleConnect(entry: ProfileBridge, req: http.IncomingMessage, client: net.Socket, head: Buffer): Promise<void> {
    client.on('error', () => { if (!client.destroyed) client.destroy(); });
    if (hasConflictingHostHeader(req.rawHeaders)) { sendSocketStatus(client, 400, 'Bad Request'); return; }
    const authority = parseAuthority(req.url);
    if (!authority) { sendSocketStatus(client, 400, 'Bad Request'); return; }
    const release = this.acquireSlot();
    if (!release) { sendSocketStatus(client, 503, 'Service Unavailable'); return; }
    const route = await routeNow(entry.plan, authority.host, `https://${authority.formatted}/`);
    if (!route) { release(); sendSocketStatus(client, 502, 'Bad Gateway'); return; }
    try {
      const opened = await this.openTunnel(route, authority);
      if (client.destroyed || !client.writable) { opened.socket.destroy(); release(); return; }
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (opened.leftover.length) client.write(opened.leftover);
      if (head.length) opened.socket.write(head);
      pipeBidirectional(client, opened.socket, entry.sockets, release);
    } catch (err) {
      release();
      const { code, text } = statusFromError(err);
      sendSocketStatus(client, code, text);
    }
  }

  private async openTunnel(route: ProxyServer, authority: { host: string; port: number; formatted: string }): Promise<{ socket: net.Socket; leftover: Buffer }> {
    if (route.kind === 'direct') return { socket: await connectRawSocket(authority.host, authority.port, false, this.connectTimeoutMs), leftover: Buffer.alloc(0) };
    if (route.kind !== 'proxy') throw new UpstreamStatusError(502, 'Unsupported route kind');
    if (route.scheme === 'socks5') return { socket: await openSocks5Tunnel(route, authority.host, authority.port, this.connectTimeoutMs), leftover: Buffer.alloc(0) };
    if (route.scheme === 'http' || route.scheme === 'https') return await openHttpProxyTunnel(route, authority.formatted, this.connectTimeoutMs);
    throw new UpstreamStatusError(502, `Unsupported upstream scheme ${route.scheme}`);
  }

  private async handleHttp(entry: ProfileBridge, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    req.pause();
    const parsed = parseForwardUrl(req.url);
    if (!parsed) { sendHttpStatus(res, 400, 'Bad Request'); return; }
    const headers = sanitizeForwardHeaders(req.rawHeaders, parsed.url.host);
    if (!headers) { sendHttpStatus(res, 400, 'Bad Request'); return; }
    const release = this.acquireSlot();
    if (!release) { sendHttpStatus(res, 503, 'Service Unavailable'); return; }
    const route = await routeNow(entry.plan, parsed.host, `${parsed.url.origin}/`);
    if (!route) { release(); sendHttpStatus(res, 502, 'Bad Gateway'); return; }
    try { await this.forwardHttp(entry, route, req, res, parsed, headers, release); }
    catch (err) { release(); const { code, text } = statusFromError(err); sendHttpStatus(res, code, text); }
  }

  private async forwardHttp(
    entry: ProfileBridge, route: ProxyServer, req: http.IncomingMessage, res: http.ServerResponse,
    parsed: { url: URL; host: string; port: number }, headers: http.OutgoingHttpHeaders, release: () => void
  ): Promise<void> {
    let upReq: http.ClientRequest;
    if (route.kind === 'direct') {
      const mod = parsed.url.protocol === 'https:' ? https : http;
      upReq = mod.request({ host: parsed.host, port: parsed.port, method: req.method, path: parsed.url.pathname + parsed.url.search, headers, timeout: this.connectTimeoutMs });
    } else if (route.kind === 'proxy' && (route.scheme === 'http' || route.scheme === 'https')) {
      const auth = basicAuthHeader(route);
      const outHeaders: http.OutgoingHttpHeaders = { ...headers, ...(auth ? { 'proxy-authorization': auth } : {}) };
      const mod = route.scheme === 'https' ? https : http;
      upReq = mod.request({ host: route.host.replace(/^\[|\]$/g, ''), port: route.port, method: req.method, path: parsed.url.href, headers: outHeaders, timeout: this.connectTimeoutMs });
    } else if (route.kind === 'proxy' && route.scheme === 'socks5') {
      const tunnel = await openSocks5Tunnel(route, parsed.host, parsed.port, this.connectTimeoutMs);
      if (req.destroyed || res.destroyed) { tunnel.destroy(); release(); return; }
      entry.sockets.add(tunnel);
      tunnel.once('close', () => entry.sockets.delete(tunnel));
      const isHttps = parsed.url.protocol === 'https:';
      const mod = isHttps ? https : http;
      const createConnection = () => isHttps ? tls.connect({ socket: tunnel, ...(net.isIP(parsed.host) ? {} : { servername: parsed.host }) }) : tunnel;
      upReq = mod.request({ host: parsed.host, port: parsed.port, method: req.method, path: parsed.url.pathname + parsed.url.search, headers: { ...headers, connection: 'close' }, createConnection, timeout: this.connectTimeoutMs });
    } else {
      throw new UpstreamStatusError(502, 'Unsupported HTTP forwarding route');
    }
    this.wireHttpExchange(req, res, upReq, release);
  }

  private wireHttpExchange(req: http.IncomingMessage, res: http.ServerResponse, upReq: http.ClientRequest, release: () => void): void {
    res.once('close', release);
    res.once('finish', release);
    req.once('aborted', () => { upReq.destroy(); release(); });
    upReq.on('timeout', () => { upReq.destroy(new UpstreamStatusError(502, 'Upstream HTTP request timed out')); });
    upReq.on('error', err => { const { code, text } = statusFromError(err); sendHttpStatus(res, code, text); release(); });
    upReq.on('response', upRes => {
      if (upRes.statusCode === 407) { upRes.resume(); upRes.destroy(); sendHttpStatus(res, 407, 'Proxy Authentication Required'); release(); return; }
      const responseHeaders: http.OutgoingHttpHeaders = {};
      for (const [key, value] of Object.entries(upRes.headers)) {
        if (value !== undefined && !HOP_BY_HOP.has(key.toLowerCase())) responseHeaders[key] = value;
      }
      res.writeHead(upRes.statusCode ?? 502, upRes.statusMessage, responseHeaders);
      upRes.pipe(res);
      upRes.on('error', () => { if (!res.destroyed) res.destroy(); release(); });
    });
    req.pipe(upReq);
  }

  async closeProfile(profile: string): Promise<void> {
    const inflight = this.starting.get(profile);
    if (inflight) await inflight.catch(() => undefined);
    const entry = this.bridges.get(profile);
    if (!entry) return;
    this.bridges.delete(profile);
    for (const sock of entry.sockets) sock.destroy();
    entry.sockets.clear();
    entry.server.closeAllConnections?.();
    await new Promise<void>(resolve => { entry.server.close(() => resolve()); });
  }

  async closeAll(): Promise<void> {
    const names = new Set([...this.bridges.keys(), ...this.starting.keys()]);
    await Promise.all([...names].map(name => this.closeProfile(name)));
    livePools.delete(this);
  }

  disposeSync(): void {
    for (const entry of this.bridges.values()) {
      for (const sock of entry.sockets) sock.destroy();
      entry.sockets.clear();
      try { entry.server.closeAllConnections?.(); entry.server.close(); } catch { /* ignore on exit */ }
    }
    this.bridges.clear();
  }
}

let sharedPool: ProxyBridgePool | undefined;
export function sharedProxyBridgePool(): ProxyBridgePool {
  sharedPool ??= new ProxyBridgePool();
  return sharedPool;
}
