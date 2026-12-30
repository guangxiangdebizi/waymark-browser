import { request, type IncomingHttpHeaders } from 'node:http';

/**
 * Plain HTTP to a site copy on loopback, with the Host header of the address the site is known under (a copy listens on
 * its own port; its links, redirects and cookies must name the environment's entry, which is what the browser sees).
 * fetch() is not used here: it hides Set-Cookie pairs behind one header, follows its own Host rule and decompresses.
 */

export interface HttpReply { status: number; headers: IncomingHttpHeaders; set_cookies: string[]; body: Buffer }

export interface HttpCall { method?: string; path: string; host?: string; headers?: Record<string, string>; body?: Buffer; timeout_ms?: number; max_bytes?: number }

export function httpCall(origin: string, call: HttpCall): Promise<HttpReply> {
  const { hostname, port } = new URL(origin);
  return new Promise((resolve, reject) => {
    const req = request({
      host: hostname.replace(/^\[|\]$/g, ''), port, method: call.method ?? 'GET', path: call.path, agent: false,
      headers: { ...(call.headers ?? {}), host: call.host ?? new URL(origin).host, 'accept-encoding': 'identity', ...(call.body ? { 'content-length': String(call.body.length) } : {}) }
    }, res => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on('data', (c: Buffer) => { bytes += c.length; if (bytes > (call.max_bytes ?? 64 * 1024 * 1024)) req.destroy(new Error('the reply is larger than the limit')); else chunks.push(c); });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, set_cookies: res.headers['set-cookie'] ?? [], body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.setTimeout(call.timeout_ms ?? 60_000, () => req.destroy(new Error(`no answer within ${call.timeout_ms ?? 60_000} ms`)));
    req.on('error', reject);
    req.end(call.body);
  });
}
