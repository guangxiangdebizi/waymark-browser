import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { Transform } from 'node:stream';
import { ownLoopbackPort } from '../../core/auth/loopbackGuard.js';
import { timerMs } from '../../core/deadline.js';
import { CONNECTIONS_PER_PROFILE } from './ProxyBridge.js';
import { HOP_BY_HOP, parseAuthority, parseForwardUrl, sanitizeForwardHeaders } from './proxyBridgeCodec.js';

const host = '127.0.0.1';
// Leave room for framing beside a 60 KiB browser field. Honour a larger Node setting.
const DEFAULT_MAX_HEADER_BYTES = 64 * 1024;
export type Purpose = 'browser' | 'download';
export interface Forward {
  port: number;
  charge: (direction: 'upload' | 'download', amount: number) => boolean;
}
type Decide = (profile: string, purpose: Purpose, target: string) => Promise<Forward | undefined>;
interface Entry {
  profile: string;
  server: http.Server;
  sockets: Set<net.Socket>;
  credential?: Buffer;
  touch?: () => void;
  expiry?: NodeJS.Timeout;
}

/** The HTTP parser consumes chunk framing. Rebuild the final fields on the outgoing chunked hop. */
function trailers(source: http.IncomingMessage, headers: http.OutgoingHttpHeaders) {
  if (!/\bchunked$/i.test(String(headers['transfer-encoding']))) return;
  const skip = new Set([...HOP_BY_HOP, 'host', 'content-length', 'transfer-encoding',
    ...(source.headers.connection ?? '').toLowerCase().split(',').map(name => name.trim())]);
  const allowed = (key: string) => !!key && !skip.has(key.toLowerCase());
  const names = source.headers.trailer?.split(',').map(name => name.trim()).filter(allowed);
  if (names?.length) headers.trailer = names.join(', ');
  return (destination: http.OutgoingMessage) => source.once('end', () => {
    const fields = Object.entries(source.trailers).filter(([key]) => allowed(key));
    if (fields.length && !destination.writableEnded) destination.addTrailers(Object.fromEntries(fields));
  });
}

function responseHeaders(reply: http.IncomingMessage) {
  const drop = new Set(HOP_BY_HOP);
  for (const token of reply.headers.connection?.split(',') ?? []) drop.add(token.trim().toLowerCase());
  return Object.fromEntries(Object.entries(reply.headers).filter(([key]) => !drop.has(key)));
}

function switching(reply: http.IncomingMessage) {
  const fields = ['HTTP/1.1 101 Switching Protocols', 'Connection: Upgrade', 'Upgrade: ' + reply.headers.upgrade];
  for (const [key, value] of Object.entries(responseHeaders(reply))) {
    if (key === 'transfer-encoding' || key === 'content-length') continue;
    for (const item of Array.isArray(value) ? value : [value]) fields.push(key + ': ' + item);
  }
  return fields.join('\r\n') + '\r\n\r\n';
}

/** FIN ends one pipe of a tunnel, not the reverse one. Only a premature close discards queued data. */
function endEachHalf(client: net.Socket, socket: net.Socket, abort: () => void) {
  for (const side of [client, socket]) {
    side.allowHalfOpen = true;
    side.once('error', abort).once('close', () => {
      side.off('error', abort);
      if (!side.readableEnded || !side.writableFinished) { client.destroy(); socket.destroy(); }
    });
  }
}

/** No direct or system dial here. The only possible upstream is a selected listener of this instance's core. */
export class PoolIngress {
  private readonly entries = new Map<string, Entry>();
  private active = 0;
  private readonly browsers = new Map<string, Promise<number>>();
  constructor(private readonly decide: Decide, private readonly limit: () => number | undefined = () => undefined,
    private readonly maxHeaderSize = Math.max(http.maxHeaderSize, DEFAULT_MAX_HEADER_BYTES), private readonly handshakeMs?: number) {}

  portOf(profile: string) {
    const address = this.entries.get('browser:' + profile)?.server.address();
    return address && typeof address !== 'string' ? address.port : undefined;
  }

  browser(profile: string, port = 0) {
    const old = this.browsers.get(profile);
    if (old) return old.then(current => {
      if (port && port !== current) throw new Error('The pool listener port changed');
      return current;
    });
    const opening = this.open('browser:' + profile, profile, undefined, port).then(({ port }) => port, error => {
      this.browsers.delete(profile);
      throw error;
    });
    this.browsers.set(profile, opening);
    return opening;
  }

  /** A browser retains its port across a policy change. Tear down tunnels, including idle keep-alives. */
  reset(profile?: string) {
    for (const [key, entry] of this.entries) {
      if (profile && entry.profile !== profile) continue;
      if (entry.credential) void this.revoke(key);
      else for (const socket of entry.sockets) socket.destroy();
    }
  }

  async lease(profile: string, seconds = 3600) {
    const lease = randomUUID(), password = randomBytes(32).toString('hex');
    const credential = Buffer.from('Basic ' + Buffer.from('wm:' + password).toString('base64'));
    const { port, entry } = await this.open(lease, profile, credential);
    let until = 0;
    const expire = () => {
      if (Date.now() >= until) void this.revoke(lease);
      else entry.expiry = setTimeout(expire, Math.min(2 ** 31 - 1, until - Date.now())).unref();
    };
    entry.touch = () => { until = Date.now() + seconds * 1000; };
    entry.touch();
    expire();
    return { lease, profile, url: 'http://wm:' + password + '@' + host + ':' + port, expiresAt: new Date(until).toISOString() };
  }

  private async open(key: string, profile: string, credential?: Buffer, requested = 0) {
    const entry: Entry = { profile, server: http.createServer({ maxHeaderSize: this.maxHeaderSize }), sockets: new Set(), credential };
    const server = entry.server;
    const handle = (req: http.IncomingMessage, res: http.ServerResponse) => { void this.forward(entry, req, res); };
    server.on('request', handle);
    server.on('checkContinue', handle);
    server.on('connect', (req, socket, head) => { void this.forward(entry, req, undefined, head); });
    server.on('upgrade', (req, socket, head) => { void this.forward(entry, req, undefined, head); });
    server.on('connection', socket => {
      const limit = this.limit() ?? CONNECTIONS_PER_PROFILE * new Set([...this.entries.values()].map(e => e.profile)).size;
      if (limit && this.active >= limit) { socket.destroy(); return; }
      this.active++;
      entry.sockets.add(socket);
      socket.on('error', () => socket.destroy());
      socket.once('close', () => { entry.sockets.delete(socket); this.active--; });
    });
    this.entries.set(key, entry);
    server.listen(requested, host);
    try { await once(server, 'listening'); }
    catch (error) { this.entries.delete(key); throw error; }
    const port = (server.address() as net.AddressInfo).port;
    server.once('close', ownLoopbackPort(port));
    return { port, entry };
  }

  private async forward(entry: Entry, req: http.IncomingMessage, res?: http.ServerResponse, head?: Buffer) {
    const client = req.socket;
    const refuse = (code: number) => {
      if (client.destroyed || client.writableEnded) return;
      const headers = code === 407 ? { 'Proxy-Authenticate': 'Basic realm="Waymark"' } : {};
      if (res) { res.writeHead(code, { ...headers, connection: 'close' }); res.end(); }
      else client.end('HTTP/1.1 ' + code + ' Refused\r\n' + (code === 407 ? 'Proxy-Authenticate: Basic realm="Waymark"\r\n' : '') + 'Connection: close\r\n\r\n', () => client.destroy());
    };
    const sent = Buffer.from(req.headers['proxy-authorization'] ?? '');
    if (entry.credential && (sent.length !== entry.credential.length || !timingSafeEqual(sent, entry.credential))) return refuse(407);
    const upgrade = !res && req.method !== 'CONNECT';
    const parsed = upgrade ? parseForwardUrl(req.url?.replace(/^ws:/i, 'http:')) : res ? parseForwardUrl(req.url) : parseAuthority(req.url);
    if (!parsed) return refuse(400);
    const address = 'formatted' in parsed ? parsed.formatted : parsed.url.host;
    const headers = sanitizeForwardHeaders(req.rawHeaders, address);
    if (!headers) return refuse(400);
    if (upgrade) {
      headers.connection = 'Upgrade';
      headers.upgrade = req.headers.upgrade;
    }
    entry.touch?.();
    const route = await this.decide(entry.profile, entry.credential ? 'download' : 'browser', parsed.host).catch(() => undefined);
    if (!route || !entry.sockets.has(client) || client.destroyed) return refuse(503);
    const uploadTrailers = res && trailers(req, headers);
    const up = http.request({ host, port: route.port, method: req.method, path: 'formatted' in parsed ? address : parsed.url.href,
      headers, agent: false, maxHeaderSize: this.maxHeaderSize });
    const abort = () => { up.destroy(); client.destroy(); };
    const meter = (direction: 'upload' | 'download') => new Transform({
      transform(chunk, _, done) {
        entry.touch?.();
        if (!route.charge(direction, chunk.length)) { abort(); done(); }
        else done(null, chunk);
      }
    });
    const cancel = () => up.destroy();
    client.once('close', cancel);
    // A pre-response FIN may still be a reader. Give the core the same header wait as the client.
    const ms = this.handshakeMs ?? entry.server.headersTimeout;
    const pending = !res && ms ? setTimeout(() => { refuse(504); cancel(); }, timerMs(ms)).unref() : undefined;
    if (pending) up.once('close', () => clearTimeout(pending));
    up.once('error', () => { if (res?.headersSent) abort(); else refuse(502); });
    if (res || upgrade) up.once('response', reply => {
      clearTimeout(pending);
      // A declined Upgrade is a final HTTP response. Node handed off its socket with no ServerResponse.
      const output = res ?? new http.ServerResponse(req);
      if (!res) {
        output.assignSocket(client);
        output.once('finish', () => client.end());
      }
      const clean = responseHeaders(reply);
      trailers(reply, clean)?.(output);
      output.writeHead(reply.statusCode ?? 502, { ...clean, connection: 'close' });
      reply.on('error', abort).pipe(meter('download')).pipe(output);
    });
    if (res) {
      // Wait for the core's decision instead of inviting a body on a refused route.
      up.once('continue', () => { if (!res.headersSent && !res.destroyed) res.writeContinue(); });
      uploadTrailers?.(up);
      req.pipe(meter('upload')).pipe(up);
      return;
    }
    up.once(upgrade ? 'upgrade' : 'connect', (reply: http.IncomingMessage, socket: net.Socket, bytes: Buffer) => {
      clearTimeout(pending);
      if (client.destroyed || reply.statusCode !== (upgrade ? 101 : 200)) { socket.destroy(); return refuse(502); }
      client.off('close', cancel);
      endEachHalf(client, socket, abort);
      client.write(upgrade ? switching(reply) : 'HTTP/1.1 200 Connection Established\r\n\r\n', 'latin1');
      if (head?.length) client.unshift(head);
      if (bytes.length) socket.unshift(bytes);
      client.pipe(meter('upload')).pipe(socket);
      socket.pipe(meter('download')).pipe(client);
    });
    up.end();
  }

  async revoke(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return false;
    this.entries.delete(key);
    clearTimeout(entry.expiry);
    for (const socket of entry.sockets) socket.destroy();
    await new Promise<void>(resolve => entry.server.close(() => resolve()));
    return true;
  }

  async close(profile?: string) {
    if (profile) this.browsers.delete(profile); else this.browsers.clear();
    await Promise.all([...this.entries].map(([key, entry]) => !profile || profile === entry.profile ? this.revoke(key) : false));
  }
}
