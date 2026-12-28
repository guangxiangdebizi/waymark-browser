import { connect as tcpConnect, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import type { ProxyServer } from '../../profiles.js';

/**
 * One half-open probe of an egress (issue #9): can this path carry a request to `url` right now? It speaks only the
 * proxy protocols: an HTTP(S) proxy must answer CONNECT with 2xx (https targets) or relay any status other than a
 * gateway failure (http targets); a SOCKS proxy must grant the CONNECT. With the profile's own session fetch (the
 * desktop app's network stack), the request goes through Chromium's path instead. A site's HTTP status, whatever it
 * is, proves the egress works.
 */
export type ProbeProxy = Extract<ProxyServer, { kind: 'proxy' }>;
export interface ProbeTarget { url: string; timeoutMs: number; proxy?: ProbeProxy; fetch?: typeof fetch }
export interface ProbeResult { ok: boolean; detail: string; ms: number }

/** Statuses an HTTP proxy produces itself when it, not the site, failed. */
const GATEWAY_FAILURES = new Set([407, 502, 504]);

export async function probeEgressPath(target: ProbeTarget): Promise<ProbeResult> {
  const started = Date.now();
  const done = (ok: boolean, detail: string): ProbeResult => ({ ok, detail, ms: Date.now() - started });
  try {
    if (target.fetch) {
      const response = await target.fetch(target.url, { method: 'HEAD', redirect: 'manual', credentials: 'omit', signal: AbortSignal.timeout(target.timeoutMs) });
      void response.body?.cancel().catch(() => undefined);
      return done(!GATEWAY_FAILURES.has(response.status), `HTTP ${response.status}`);
    }
    if (!target.proxy) return done(false, 'no proxy to probe');
    const result = target.proxy.scheme.startsWith('socks') ? await socksProbe(target.proxy, target.url, target.timeoutMs) : await httpProxyProbe(target.proxy, target.url, target.timeoutMs);
    return done(result.ok, result.detail);
  } catch (error) {
    return done(false, error instanceof Error ? error.message : String(error));
  }
}

function open(proxy: ProbeProxy, timeoutMs: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const options = { host: proxy.host, port: proxy.port };
    const socket: Socket = proxy.scheme === 'https' ? tlsConnect({ ...options, servername: proxy.host }) : tcpConnect(options);
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('probe timed out connecting to the proxy')); }, timeoutMs);
    socket.once(proxy.scheme === 'https' ? 'secureConnect' : 'connect', () => { clearTimeout(timer); resolve(socket); });
    socket.once('error', error => { clearTimeout(timer); reject(error); });
  });
}

/** Write `request`, then collect bytes until `enough` says the answer is complete; the socket is always destroyed. */
function exchange(socket: Socket, request: Buffer | string, enough: (data: Buffer) => boolean, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let data = Buffer.alloc(0);
    const finish = (error?: Error) => { clearTimeout(timer); socket.destroy(); if (error) reject(error); else resolve(data); };
    const timer = setTimeout(() => finish(new Error('probe timed out waiting for the proxy')), timeoutMs);
    socket.on('data', (chunk: Buffer) => { data = Buffer.concat([data, chunk]); if (enough(data)) finish(); });
    socket.once('error', error => finish(error));
    socket.once('close', () => finish(data.length ? undefined : new Error('the proxy closed the connection without answering')));
    socket.write(request);
  });
}

async function httpProxyProbe(proxy: ProbeProxy, address: string, timeoutMs: number): Promise<{ ok: boolean; detail: string }> {
  const url = new URL(address);
  const auth = proxy.username ? `Proxy-Authorization: Basic ${Buffer.from(`${proxy.username}:${proxy.password ?? ''}`).toString('base64')}\r\n` : '';
  const authority = `${url.hostname}:${url.port || (url.protocol === 'https:' ? 443 : 80)}`;
  const tunnel = url.protocol === 'https:';
  const request = tunnel
    ? `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${auth}\r\n`
    : `HEAD ${url.href} HTTP/1.1\r\nHost: ${url.host}\r\n${auth}Connection: close\r\n\r\n`;
  const socket = await open(proxy, timeoutMs);
  const reply = await exchange(socket, request, data => data.includes('\r\n'), timeoutMs);
  const status = Number(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(reply.toString('latin1'))?.[1]);
  if (!Number.isInteger(status)) return { ok: false, detail: 'the proxy did not answer with HTTP' };
  const ok = tunnel ? status >= 200 && status < 300 : !GATEWAY_FAILURES.has(status);
  return { ok, detail: `${tunnel ? 'CONNECT' : 'HEAD'} HTTP ${status}` };
}

async function socksProbe(proxy: ProbeProxy, address: string, timeoutMs: number): Promise<{ ok: boolean; detail: string }> {
  const url = new URL(address);
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  const host = Buffer.from(url.hostname);
  if (proxy.scheme === 'socks4') {
    // SOCKS4a: IP 0.0.0.1 asks the proxy to resolve the name that follows the (empty) user id.
    const request = Buffer.concat([Buffer.from([4, 1, port >> 8, port & 255, 0, 0, 0, 1, 0]), host, Buffer.from([0])]);
    const reply = await exchange(await open(proxy, timeoutMs), request, data => data.length >= 8, timeoutMs);
    return { ok: reply[1] === 0x5a, detail: `SOCKS4 reply ${reply[1]}` };
  }
  const socket = await open(proxy, timeoutMs);
  return await new Promise((resolve, reject) => {
    let stage = 0, data = Buffer.alloc(0);
    const finish = (result?: { ok: boolean; detail: string }, error?: Error) => { clearTimeout(timer); socket.destroy(); if (result) resolve(result); else reject(error); };
    const timer = setTimeout(() => finish(undefined, new Error('probe timed out waiting for the SOCKS proxy')), timeoutMs);
    socket.on('data', (chunk: Buffer) => {
      data = Buffer.concat([data, chunk]);
      if (stage === 0 && data.length >= 2) {
        if (data[1] !== 0) return finish({ ok: false, detail: 'the SOCKS proxy wants a sign-in method Waymark does not offer' });
        stage = 1; data = Buffer.alloc(0);
        socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, host.length]), host, Buffer.from([port >> 8, port & 255])]));
      } else if (stage === 1 && data.length >= 2) finish({ ok: data[1] === 0, detail: `SOCKS5 reply ${data[1]}` });
    });
    socket.once('error', error => finish(undefined, error));
    socket.once('close', () => finish(undefined, new Error('the SOCKS proxy closed the connection')));
    socket.write(Buffer.from([5, 1, 0]));
  });
}
