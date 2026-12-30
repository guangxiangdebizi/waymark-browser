import type { PlaceSecrets, PlaceSettings, SyncStorage, SyncStorageProvider } from '../../core/syncPorts.js';
import { checkedAddress, failed, reach, REQUEST_MS, send, type Answer, type Send, serverClock, strongTag, UPLOAD_MS } from './http.js';
import { ROOT } from './folder.js';

const PROPFIND = Buffer.from('<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>');

/** A locked file is asked for again this often, each time after twice the wait: about three seconds in all. */
const LOCKED_TRIES = 5;

/**
 * A WebDAV share (Nextcloud, ownCloud, a NAS). `If-None-Match: *` and `If-Match` (RFC 9110, RFC 4918) make a write
 * conditional on what is there, where the server heeds them; src/sync/storage/probe.ts finds out before relying on it.
 */
export class WebDavStorage implements SyncStorage {
  readonly where: string;
  private readonly base: string;
  private readonly made = new Set<string>();
  private time?: number;

  constructor(address: URL, private readonly login: string | undefined, private readonly request: Send = send) {
    this.base = `${address.href.replace(/\/+$/, '')}/${ROOT}`;
    this.where = `${address.host}${address.pathname.replace(/\/+$/, '')}`;
  }

  clock = (): number | undefined => this.time;
  private url(key: string): string { return [this.base, ...key.split('/').filter(Boolean).map(encodeURIComponent)].join('/'); }

  private async ask(method: string, url: string, headers: Record<string, string> = {}, body?: Buffer): Promise<Answer> {
    const answer = await reach(this.where, () => this.request(url, { method, headers: { ...(this.login ? { authorization: `Basic ${Buffer.from(this.login).toString('base64')}` } : {}), ...headers }, body, timeoutMs: body ? UPLOAD_MS : REQUEST_MS }));
    this.time = serverClock(answer.headers) ?? this.time;
    return answer;
  }

  async read(key: string) {
    const answer = await this.ask('GET', this.url(key));
    if (answer.status === 404) return undefined;
    if (answer.status !== 200) throw failed(this.where, answer.status, 'a read');
    const tag = strongTag(answer.headers);
    return { data: answer.body, ...(tag ? { tag } : {}) };
  }

  async list(folder: string): Promise<string[]> {
    const url = `${this.url(folder)}/`, answer = await this.ask('PROPFIND', url, { depth: '1', 'content-type': 'application/xml' }, PROPFIND);
    if (answer.status === 404) return [];
    if (answer.status !== 207) throw failed(this.where, answer.status, 'a listing');
    const own = decodeURIComponent(new URL(url).pathname).replace(/\/+$/, '');
    return hrefs(answer.body.toString('utf8')).flatMap(href => {
      const path = decodeURIComponent(new URL(href, url).pathname).replace(/\/+$/, '');
      return path !== own && path.startsWith(`${own}/`) ? [path.slice(own.length + 1)] : [];
    }).filter(name => name && !name.includes('/'));
  }

  /** WebDAV makes no folder by itself: each one above the key, once. 405 says that it is there. */
  private async folders(key: string): Promise<void> {
    const parts = key.split('/').slice(0, -1);
    for (let n = 0; n <= parts.length; n++) {
      const folder = parts.slice(0, n).join('/');
      if (this.made.has(folder)) continue;
      const { status } = await this.ask('MKCOL', `${this.url(folder)}/`);
      if (![201, 405, 301].includes(status)) throw failed(this.where, status, 'a new folder');
      this.made.add(folder);
    }
  }

  private async put(key: string, data: Buffer, condition: Record<string, string>): Promise<{ tag?: string } | false> {
    await this.folders(key);
    let answer: Answer;
    for (let attempt = 0; ; attempt++) {
      answer = await this.ask('PUT', this.url(key), { ...condition, 'content-type': 'application/octet-stream' }, data);
      // Locked says nothing about what is there: Nextcloud answers so while another write of that name is under way (#439).
      if (answer.status !== 423) break;
      if (attempt === LOCKED_TRIES) throw failed(this.where, 423, 'a write: it keeps that file locked');
      await new Promise(resolve => setTimeout(resolve, 100 * 2 ** attempt));
    }
    if (answer.status === 412) return false;
    if (![200, 201, 204].includes(answer.status)) throw failed(this.where, answer.status, 'a write');
    const given = strongTag(answer.headers);
    if (given) return { tag: given };
    // Not every server names the new version in its answer. What is there now counts only if it is still this write.
    const now = await this.read(key);
    return now?.tag && now.data.equals(data) ? { tag: now.tag } : {};
  }

  create(key: string, data: Buffer) { return this.put(key, data, { 'if-none-match': '*' }); }
  replace(key: string, data: Buffer, tag: string) { return this.put(key, data, { 'if-match': tag }); }

  async remove(key: string): Promise<void> {
    const { status } = await this.ask('DELETE', this.url(key));
    if (![200, 202, 204, 404].includes(status)) throw failed(this.where, status, 'a delete');
  }
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
/** The addresses a multistatus answer names, whatever prefix the server gives the DAV namespace. */
export const hrefs = (xml: string): string[] => [...xml.matchAll(/<(?:[\w.-]+:)?href\b[^>]*>([^<]*)</gi)]
  .map(([, text]) => text.trim().replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (all, hex, dec, name) => hex ? String.fromCodePoint(Number.parseInt(hex, 16)) : dec ? String.fromCodePoint(Number(dec)) : ENTITIES[name] ?? all));

function openStorage(settings: PlaceSettings, secrets: PlaceSecrets): SyncStorage {
  const address = checkedAddress(settings.url, 'A WebDAV share');
  return new WebDavStorage(address, settings.user ? `${settings.user}:${secrets.password ?? ''}` : undefined);
}

export const webDavProvider: SyncStorageProvider = {
  manifest: { id: 'sync.storage.webdav', version: '1.0.0', kind: 'storage', runtime: 'node', dataEgress: 'remote', description: 'Keeps synced profiles, sealed, on a WebDAV share such as Nextcloud or a NAS' },
  invoke: async input => openStorage(input.settings, input.secrets),
  open: openStorage
};
