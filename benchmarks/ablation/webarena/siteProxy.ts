import { createServer, request, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ATTEMPT_HEADER, OP_HEADER } from '../adapters/types.js';
import { httpCall, type HttpReply } from './http.js';
import type { Forward, IncomingWrite } from './writeGate.js';
import { CookieJar } from './siteSession.js';
import type { SiteSpec } from './sites.js';

/**
 * The one entry to a site copy (review r7 §4 item 3, r8 §4.2). Question: how does a browser that holds no login, no
 * container address and no way around the rules use the real site? Invariants:
 * - One entry per site and lease: a fresh loopback port that is closed when the lease seals and never serves another
 *   lease. The site is asked with the entry's own Host, so its links, redirects and forms stay on the entry.
 * - The login belongs to the environment (siteSession.ts): its cookies are added to labelled requests of this attempt
 *   and never reach the browser. An unlabelled request is served as an anonymous visitor; one that carries another
 *   attempt's label is refused and kept as quarantined.
 * - Every request that may change something goes through the lease's write gate; GET, HEAD and OPTIONS, and the POST
 *   addresses the site table names as reads, are passed on. (A site that changes data on GET is still caught: its
 *   change log shows a row no receipt explains.)
 * - Main-frame documents are listed in order: that a page was opened is the environment's knowledge, not the executor's.
 */

export interface ProxyOptions {
  spec: SiteSpec;
  jar: CookieJar;
  /** Null: the judge's copy — everything is logged in and passed on, nothing is receipted. */
  attempt: { id: string; write: (w: IncomingWrite, forward: Forward) => Promise<HttpReply>; quarantined: (method: string, path: string, reason: string) => void } | null;
  document?: (path: string, status: number) => void;
  /** Path of an empty page on this origin that the environment answers itself (the browser's state is read there). */
  blankPath?: string;
}

const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length', 'accept-encoding', 'cookie', ATTEMPT_HEADER, OP_HEADER]);
const header = (req: IncomingMessage, name: string) => { const v = req.headers[name]; return Array.isArray(v) ? v.join(', ') : v; };

export class SiteProxy {
  private server?: Server;
  private address = '';
  private upstream: string | null = null;

  constructor(private readonly o: ProxyOptions) {}

  get origin(): string { return this.address; }

  /** Opens the entry; until bind() every request is answered 503. */
  async open(): Promise<string> {
    this.server = createServer((req, res) => { void this.handle(req, res).catch(() => this.reply(res, 502, {}, 'the site did not answer')); });
    await new Promise<void>((resolve, reject) => { this.server!.once('error', reject); this.server!.listen(0, '127.0.0.1', () => resolve()); });
    this.server.unref();
    this.address = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this.address;
  }

  bind(upstream: string): void { this.upstream = upstream; }

  /** Closes the entry and confirms it (rejects when the server cannot be closed). */
  async retire(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
  }

  private reply(res: ServerResponse, status: number, headers: OutgoingHttpHeaders, body: string | Buffer): void {
    if (res.headersSent || res.destroyed) { res.destroy(); return; }
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', ...headers });
    res.end(body);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = req.url ?? '/', path = url.split('?')[0], method = req.method ?? 'GET', label = header(req, ATTEMPT_HEADER), attempt = this.o.attempt;
    if (attempt && label !== undefined && label !== attempt.id) { attempt.quarantined(method, path, `request of attempt ${label.slice(0, 40)}`); req.resume(); return this.reply(res, 409, {}, 'another attempt'); }
    if (path === this.o.blankPath) { req.resume(); return this.reply(res, 200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }, '<!doctype html><title>.</title>'); }
    if (!this.upstream) { req.resume(); return this.reply(res, 503, {}, 'the site copy is not ready'); }
    const session = !attempt || label === attempt.id;
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return this.stream(req, res, url, session);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks), forward: Forward = () => httpCall(this.upstream!, { method, path: url, host: new URL(this.address).host, headers: this.forwarded(req, path, session), body });
    const reads = method === 'POST' && this.o.spec.read_posts.some(r => new RegExp(r.path).test(path) && !(r.unless && new RegExp(r.unless).test(body.toString('utf8'))));
    const reply = reads || !attempt ? await forward() : await attempt.write({ site: this.o.spec.site, method, path, op_id: header(req, OP_HEADER) || null, attempt: label, content_type: header(req, 'content-type') ?? '', body }, forward);
    this.document(req, path, reply.status);
    this.reply(res, reply.status, this.returned(reply.headers, reply.set_cookies, session), reply.body);
  }

  private document(req: IncomingMessage, path: string, status: number): void {
    if (header(req, 'sec-fetch-dest') === 'document' && !/prefetch|prerender/i.test(`${header(req, 'sec-purpose') ?? ''} ${header(req, 'purpose') ?? ''}`) && (status < 300 || status >= 400)) this.o.document?.(path, status);
  }

  /** The browser's headers for the site: hop headers, labels and its cookies replaced by the environment's own. */
  private forwarded(req: IncomingMessage, path: string, session: boolean): Record<string, string> {
    const out: Record<string, string> = {};
    for (const name of Object.keys(req.headers)) if (!HOP.has(name)) out[name] = header(req, name)!;
    const cookie = session ? this.o.jar.header(path, header(req, 'cookie')) : header(req, 'cookie');
    if (cookie) out.cookie = cookie;
    return out;
  }

  /** The site's headers for the browser: session cookies kept, redirects to the container's own address renamed. */
  private returned(headers: OutgoingHttpHeaders, cookies: readonly string[], session: boolean): OutgoingHttpHeaders {
    const out: OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(headers)) if (!HOP.has(name) && name !== 'set-cookie' && value !== undefined) out[name] = value;
    if (typeof out.location === 'string' && this.upstream && (out.location === this.upstream || out.location.startsWith(`${this.upstream}/`))) out.location = this.address + out.location.slice(this.upstream.length);
    const visible = (session ? this.o.jar : new CookieJar()).take(cookies);
    if (visible.length) out['set-cookie'] = visible;
    return out;
  }

  private stream(req: IncomingMessage, res: ServerResponse, url: string, session: boolean): Promise<void> {
    const { hostname, port } = new URL(this.upstream!), path = url.split('?')[0];
    req.resume();
    return new Promise((resolve, reject) => {
      const up = request({ host: hostname, port, method: req.method, path: url, agent: false, headers: { ...this.forwarded(req, path, session), host: new URL(this.address).host, 'accept-encoding': 'identity' } }, from => {
        const status = from.statusCode ?? 502;
        this.document(req, path, status);
        const length = from.headers['content-length'];
        res.writeHead(status, { ...this.returned(from.headers, from.headers['set-cookie'] ?? [], session), ...(length ? { 'content-length': length } : {}) });
        from.pipe(res);
        from.on('error', reject);
        res.on('close', () => { from.destroy(); resolve(); });
      });
      up.setTimeout(120_000, () => up.destroy(new Error('the site did not answer in time')));
      up.on('error', reject);
      // The request has no body (GET, HEAD, OPTIONS).
      up.end();
    });
  }
}
