import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import tls from 'node:tls';
import { isPrivateAddress, isPrivateName } from '../../core/privateAddress.js';
import { tunnel } from './idleEcho.js';
import { sharedProxyBridgePool } from './ProxyBridge.js';
import { systemProxyFor } from './systemProxy.js';

/**
 * A request of Waymark's own, with a body and an answer that comes in pieces, on the way every other program of this
 * computer takes: the system proxy as it is at this moment, automatic configuration and SOCKS5 included, in the desktop
 * app and in server mode. Not the way of a profile: its proxy and its device are for its sites. Addresses on this
 * computer and its network are asked straight. Redirects are not followed, because a key must stay with the host it was
 * meant for. netFetch.ts is the way of the browser itself and cannot send a body. Without a proxy no bridge stands in
 * between, so that an error says what happened to the address and not what a proxy made of it.
 */
export async function systemFetch(address: string, { method = 'GET', headers = {}, body, signal }: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal } = {}): Promise<Response> {
  const url = new URL(address), host = url.hostname.replace(/^\[|\]$/g, ''), secure = url.protocol === 'https:';
  const near = isIP(host) ? isPrivateAddress(host) : isPrivateName(host);
  const stop = signal ?? new AbortController().signal;
  const way = near ? 'DIRECT' : await systemProxyFor(address);
  if (!way) throw new Error('the system proxy cannot be read outside the desktop app');
  const socket = way === 'DIRECT' ? undefined : await tunnel(new URL(`http://127.0.0.1:${await sharedProxyBridgePool().ensurePort('waymark itself', { mode: 'system' })}`), url, stop);
  const sent = body === undefined ? undefined : Buffer.from(body, 'utf8');
  const options: https.RequestOptions = { method, headers: { ...headers, ...sent && { 'content-length': String(sent.length) } }, signal: stop, ...secure && { secureContext: trusted() },
    // Over plain HTTP a socket is taken only when no agent is named, not even none.
    ...socket && !secure ? { createConnection: () => socket } : { agent: false, ...socket && { socket } } };
  return await new Promise<Response>((resolve, reject) => {
    const request = (secure ? https : http).request(url, options, answer => {
      const { statusCode = 502 } = answer, none = statusCode === 204 || statusCode === 304;
      if (none) answer.resume();
      answer.once('close', () => socket?.destroy());
      resolve(new Response(none ? null : Readable.toWeb(answer) as ReadableStream<Uint8Array>, { status: statusCode, headers: Object.entries(answer.headers).flatMap(([name, value]) => (Array.isArray(value) ? value : [value ?? '']).map((one): [string, string] => [name, one])) }));
    });
    request.once('error', error => { socket?.destroy(); reject(error); });
    request.end(sent);
  });
}

let context: tls.SecureContext | undefined;
/** Node knows its own authorities only. Protection programs and companies that look into connections put theirs into the system. Reading hundreds of them takes a while, so it is done once. */
function trusted(): tls.SecureContext {
  const read = (tls as { getCACertificates?: (kind: 'default' | 'system') => string[] }).getCACertificates;
  return context ??= tls.createSecureContext(read && { ca: [...read('default'), ...read('system')] });
}
