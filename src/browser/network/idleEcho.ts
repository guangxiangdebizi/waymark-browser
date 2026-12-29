import http from 'node:http';
import https from 'node:https';
import type { Socket } from 'node:net';
import type { ReadEcho } from './egress.js';

/**
 * How Node reaches the network path of a profile whose browser is not running (#79): straight, or through an HTTP proxy
 * on or before the profile's route. Undefined where Node cannot take that path (a system proxy it cannot read).
 */
export interface IdleRoute { proxy?: string; done?(): Promise<void> }

const LIMIT = 8192;

export function tunnel(proxy: URL, target: URL, signal: AbortSignal): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const host = `${target.hostname}:${target.port || (target.protocol === 'http:' ? 80 : 443)}`;
    const request = http.request({ host: proxy.hostname.replace(/^\[|\]$/g, ''), port: Number(proxy.port || 80), method: 'CONNECT', path: host, headers: { host }, signal, agent: false });
    request.once('connect', (response, socket) => {
      if (response.statusCode === 200) resolve(socket);
      else { socket.destroy(); reject(new Error(`the proxy answered CONNECT with ${response.statusCode}`)); }
    });
    request.once('error', reject);
    request.end();
  });
}

function body(request: http.ClientRequest): Promise<string> {
  return new Promise((resolve, reject) => {
    request.once('error', reject);
    request.once('response', response => {
      if (response.statusCode !== 200) { response.destroy(); reject(new Error(`HTTP ${response.statusCode}`)); return; }
      const chunks: Buffer[] = [];
      let length = 0;
      response.on('data', (chunk: Buffer) => {
        length += chunk.length;
        if (length > LIMIT) { response.destroy(); reject(new Error('the echo is too long')); return; }
        chunks.push(chunk);
      });
      response.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      response.once('error', reject);
    });
    request.end();
  });
}

/** A ReadEcho over that path: no cookies, no redirects, a bounded body. */
export function idleEcho(route: IdleRoute, timeoutMs = 4000, stop?: AbortSignal): ReadEcho {
  return async address => {
    const url = new URL(address), limit = AbortSignal.timeout(timeoutMs), signal = stop ? AbortSignal.any([stop, limit]) : limit;
    const headers = { accept: '*/*', connection: 'close' };
    if (!route.proxy) return await body((url.protocol === 'https:' ? https : http).request(url, { signal, headers, agent: false }));
    const proxy = new URL(route.proxy);
    if (url.protocol === 'http:') return await body(http.request({ host: proxy.hostname.replace(/^\[|\]$/g, ''), port: Number(proxy.port || 80), path: url.href, headers: { ...headers, host: url.host }, signal, agent: false }));
    const socket = await tunnel(proxy, url, signal);
    try { return await body(https.request(url, { socket, signal, headers, agent: false } as https.RequestOptions)); }
    finally { socket.destroy(); }
  };
}
