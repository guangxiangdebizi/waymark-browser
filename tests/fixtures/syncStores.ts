import { createHash, createHmac } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';

/** What a store that speaks HTTP keeps, and how it treats `If-Match` and `If-None-Match`. */
export interface HttpStore { url: string; objects: Map<string, { data: Buffer; tag: string }>; requests: Record<string, number>; close(): Promise<void>; /** Every request fails like an unplugged cable. */ down?: boolean; /** Writes whatever the conditions say. */ careless?: boolean; clockOffMs?: number; /** So many writes from now on meet a lock (WebDAV). */ locks?: number }

const bodyOf = async (req: http.IncomingMessage) => { const parts: Buffer[] = []; for await (const part of req) parts.push(part as Buffer); return Buffer.concat(parts); };

async function serve(store: HttpStore, answer: (req: http.IncomingMessage, res: http.ServerResponse, body: Buffer, path: string) => void): Promise<HttpStore> {
  const server = http.createServer(async (req, res) => {
    if (store.down) { req.socket.destroy(); return; }
    store.requests[req.method!] = (store.requests[req.method!] ?? 0) + 1;
    const body = await bodyOf(req);
    // A little time on the way, so that two computers really meet.
    await new Promise(resolve => setTimeout(resolve, Math.random() * 2));
    if (store.clockOffMs) res.setHeader('date', new Date(Date.now() + store.clockOffMs).toUTCString());
    answer(req, res, body, decodeURIComponent(new URL(req.url!, 'http://x').pathname));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  store.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  store.close = () => new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
  return store;
}
const newStore = (): HttpStore => ({ url: '', objects: new Map(), requests: {}, close: async () => undefined });

let writes = 0;
/** One write as RFC 9110 wants it, in one step: this process answers one at a time. */
function write(store: HttpStore, req: http.IncomingMessage, res: http.ServerResponse, path: string, data: Buffer, done?: number): void {
  const now = store.objects.get(path), { 'if-match': match, 'if-none-match': none } = req.headers;
  if (!store.careless && (none === '*' && now || match && now?.tag !== match)) { res.writeHead(412).end(); return; }
  const tag = `"${createHash('md5').update(data).update(String(++writes)).digest('hex')}"`;
  store.objects.set(path, { data, tag });
  res.writeHead(done ?? (now ? 204 : 201), { etag: tag }).end();
}

export async function webDavServer(login = 'me:secret'): Promise<HttpStore> {
  const store = newStore(), folders = new Set(['/dav']);
  return await serve(store, (req, res, body, raw) => {
    const path = raw.replace(/\/+$/, '');
    if (req.headers.authorization !== `Basic ${Buffer.from(login).toString('base64')}`) { res.writeHead(401).end(); return; }
    if (req.method === 'MKCOL') { const there = folders.has(path); folders.add(path); res.writeHead(there ? 405 : folders.has(dirname(path)) ? 201 : 409).end(); return; }
    if (req.method === 'PROPFIND') {
      if (!folders.has(path)) { res.writeHead(404).end(); return; }
      const names = [`${path}/`, ...[...folders].filter(item => dirname(item) === path).map(item => `${item}/`), ...[...store.objects.keys()].filter(item => dirname(item) === path)];
      res.writeHead(207).end(`<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">${names.map(name => `<D:response><D:href>${encodeURI(name).replaceAll('&', '&amp;')}</D:href><D:propstat><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`).join('')}</D:multistatus>`);
      return;
    }
    if (req.method === 'PUT' && store.locks) { store.locks--; res.writeHead(423).end(); return; }
    if (req.method === 'PUT') { if (!folders.has(dirname(path))) { res.writeHead(409).end(); return; } write(store, req, res, path, body); return; }
    if (req.method === 'DELETE') { res.writeHead(store.objects.delete(path) ? 204 : 404).end(); return; }
    const found = store.objects.get(path);
    if (!found) { res.writeHead(404).end(); return; }
    res.writeHead(200, { etag: found.tag }).end(found.data);
  });
}

export const S3_LOGIN = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' };
/** The signature worked out by the store from the request it got, not by the code that is tested. */
function signedWell(req: http.IncomingMessage, body: Buffer): boolean {
  const [, day, region, names, given] = /Credential=[^/]+\/(\d{8})\/([^/]+)\/s3\/aws4_request, ?SignedHeaders=([^,]+), ?Signature=([0-9a-f]{64})$/.exec(req.headers.authorization ?? '') ?? [];
  if (!given || req.headers['x-amz-content-sha256'] !== createHash('sha256').update(body).digest('hex')) return false;
  const [path, query = ''] = req.url!.split('?');
  const canonical = `${req.method}\n${path}\n${query.split('&').filter(Boolean).sort().join('&')}\n${names.split(';').map(name => `${name}:${String(req.headers[name]).trim()}\n`).join('')}\n${names}\n${req.headers['x-amz-content-sha256']}`;
  const text = `AWS4-HMAC-SHA256\n${req.headers['x-amz-date']}\n${day}/${region}/s3/aws4_request\n${createHash('sha256').update(canonical).digest('hex')}`;
  let key: Buffer | string = `AWS4${S3_LOGIN.secretAccessKey}`;
  for (const part of [day, region, 's3', 'aws4_request']) key = createHmac('sha256', key).update(part).digest();
  return createHmac('sha256', key).update(text).digest('hex') === given;
}

export async function s3Server(bucket = 'mine', pageSize = 1000): Promise<HttpStore> {
  const store = newStore();
  return await serve(store, (req, res, body, path) => {
    const url = new URL(req.url!, 'http://x'), signedAt = Date.parse(String(req.headers['x-amz-date']).replace(/(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z/, '$1-$2-$3T$4:$5:$6Z'));
    if (!signedWell(req, body)) { res.writeHead(403).end('<Error><Code>SignatureDoesNotMatch</Code></Error>'); return; }
    if (Math.abs(signedAt - Date.now() - (store.clockOffMs ?? 0)) > 15 * 60_000) { res.writeHead(403).end('<Error><Code>RequestTimeTooSkewed</Code></Error>'); return; }
    if (path.split('/')[1] !== bucket) { res.writeHead(404).end('<Error><Code>NoSuchBucket</Code></Error>'); return; }
    if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
      const prefix = `/${bucket}/${url.searchParams.get('prefix')}`, from = Number(url.searchParams.get('continuation-token') ?? 0), names = new Set<string>();
      for (const key of [...store.objects.keys()].sort()) if (key.startsWith(prefix)) { const rest = key.slice(prefix.length), at = rest.indexOf('/'); names.add(at < 0 ? rest : rest.slice(0, at + 1)); }
      const all = [...names], page = all.slice(from, from + pageSize), more = from + pageSize < all.length;
      res.writeHead(200).end(`<ListBucketResult><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${from + pageSize}</NextContinuationToken>` : ''}<Prefix>${prefix.slice(bucket.length + 2)}</Prefix>${page.map(name => name.endsWith('/') ? `<CommonPrefixes><Prefix>${prefix.slice(bucket.length + 2)}${name}</Prefix></CommonPrefixes>` : `<Contents><Key>${prefix.slice(bucket.length + 2)}${name}</Key></Contents>`).join('')}</ListBucketResult>`);
      return;
    }
    if (req.method === 'PUT') { write(store, req, res, path, body, 200); return; }
    if (req.method === 'DELETE') { store.objects.delete(path); res.writeHead(204).end(); return; }
    const found = store.objects.get(path);
    if (!found) { res.writeHead(404).end('<Error><Code>NoSuchKey</Code></Error>'); return; }
    res.writeHead(200, { etag: found.tag }).end(found.data);
  });
}

/**
 * Two computers' copies of one folder and the provider between them, as OneDrive or Syncthing do it: every computer
 * writes into its own copy, and a file reaches the other one when `carry` says so, whole, in part, or under a second name.
 */
export class Provider {
  readonly a: string; readonly b: string;
  /** What each side had after the last round, to tell a deletion from a file that has not come yet. */
  private last = new Map<string, true>();
  constructor(root: string) { this.a = join(root, 'a'); this.b = join(root, 'b'); mkdirSync(this.a, { recursive: true }); mkdirSync(this.b, { recursive: true }); }

  private files(side: string): string[] { return readdirSync(side, { recursive: true, encoding: 'utf8' }).map(name => name.replaceAll('\\', '/')).filter(name => statSync(join(side, name)).isFile()); }
  /** What has not reached the other side: `[from, to, name]`. */
  waiting(): Array<[string, string, string]> {
    const there = { a: new Set(this.files(this.a)), b: new Set(this.files(this.b)) };
    return [...[...there.a].filter(name => !there.b.has(name) && !this.last.has(name)).map(name => [this.a, this.b, name] as [string, string, string]), ...[...there.b].filter(name => !there.a.has(name) && !this.last.has(name)).map(name => [this.b, this.a, name] as [string, string, string])];
  }
  private put(from: string, to: string, name: string, as = name): void { mkdirSync(dirname(join(to, as)), { recursive: true }); copyFileSync(join(from, name), join(to, as)); }

  /** Brings over what `which` picks, in the order it gives. `partly`: only the start of it has come. */
  carry(which: (items: Array<[string, string, string]>) => Array<[string, string, string]> = items => items, { partly = false } = {}): number {
    const chosen = which(this.waiting());
    for (const [from, to, name] of chosen) {
      if (partly) { mkdirSync(dirname(join(to, name)), { recursive: true }); writeFileSync(join(to, name), readFileSync(join(from, name)).subarray(0, 20)); } else this.put(from, to, name);
    }
    return chosen.length;
  }

  /** Everything is the same on both sides, deletions included; files of one name and other content become a conflict copy. */
  settle(): void {
    for (const name of new Set([...this.files(this.a), ...this.files(this.b), ...this.last.keys()])) {
      const [a, b] = [join(this.a, name), join(this.b, name)], inA = existsSync(a), inB = existsSync(b);
      if (inA && inB) {
        const [one, two] = [readFileSync(a), readFileSync(b)];
        if (one.equals(two)) continue;
        // A part of a file is made whole; two different files are both kept.
        if (one.length < two.length && two.subarray(0, one.length).equals(one)) this.put(this.b, this.a, name);
        else if (two.length < one.length && one.subarray(0, two.length).equals(two)) this.put(this.a, this.b, name);
        else { const copy = name.replace(/(\.\w+)?$/, '-LAPTOP$1'); writeFileSync(join(this.a, copy), two); writeFileSync(b, one); writeFileSync(join(this.b, copy), two); }
      } else if (this.last.has(name)) { for (const side of [a, b]) if (existsSync(side)) removeFile(side); }
      else if (inA) this.put(this.a, this.b, name); else this.put(this.b, this.a, name);
    }
    this.last = new Map(this.files(this.a).map(name => [name, true]));
  }
}
const removeFile = (path: string) => rmSync(path, { force: true });
