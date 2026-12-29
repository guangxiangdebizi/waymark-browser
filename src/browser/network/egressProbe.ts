import type { Socket } from 'node:net';
import type { ProxyServer } from '../../profiles.js';
import { dial, dialTls } from './dial.js';
import { openSocks5Tunnel } from './socks5Client.js';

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

const open = ({ scheme, host, port }: ProbeProxy, timeoutMs: number): Promise<Socket> => (scheme === 'https' ? dialTls : dial)(host.replace(/^\[|\]$/g, ''), port, timeoutMs);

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
  // As the bridge does it for the pages, with the name and password of the account.
  (await openSocks5Tunnel(proxy, url.hostname, port, timeoutMs)).destroy();
  return { ok: true, detail: 'SOCKS5 connected' };
}
