import type { PlaceSecrets, PlaceSettings, SyncStorage, SyncStorageProvider } from '../../core/syncPorts.js';
import { refusal } from '../../errors.js';
import { ROOT } from './folder.js';
import { checkedAddress, failed, reach, REQUEST_MS, send, type Answer, type Send, serverClock, strongTag, UPLOAD_MS } from './http.js';
import { sha256Hex, signV4, uriEncode } from './sigv4.js';

export interface S3Settings { endpoint: URL; region: string; bucket: string; prefix: string; accessKeyId: string; secretAccessKey: string }

/**
 * An S3 bucket: Amazon, Cloudflare R2, MinIO and others that speak it. Path-style addresses work with all of them.
 * PutObject takes `If-None-Match: *` and `If-Match`; a store that ignores them is found by probe.ts. Another write of
 * the same key at the same moment is answered with 409, which is no loss: the request is sent once more.
 */
export class S3SigV4Storage implements SyncStorage {
  readonly where: string;
  private readonly root: string;
  /** How far the store's clock is from this computer's: a signature from a wrong clock is refused. */
  private skew = 0;
  private time?: number;

  constructor(private readonly at: S3Settings, private readonly request: Send = send) {
    this.root = [...at.prefix.split('/').filter(Boolean), ROOT].join('/');
    this.where = `${at.endpoint.host}/${at.bucket}${at.prefix ? `/${at.prefix}` : ''}`;
  }

  clock = (): number | undefined => this.time;
  private object(key: string): URL {
    const path = [this.at.bucket, ...`${this.root}/${key}`.split('/')].map(uriEncode).join('/');
    return new URL(`${this.at.endpoint.href.replace(/\/+$/, '')}/${path}`);
  }

  private async ask(method: string, url: URL, headers: Record<string, string> = {}, body?: Buffer): Promise<Answer> {
    const payloadHash = sha256Hex(body ?? '');
    for (let attempt = 0; ; attempt++) {
      const { accessKeyId, secretAccessKey, region } = this.at;
      const signed = signV4({ method, url, headers, payloadHash, accessKeyId, secretAccessKey, region, at: new Date(Date.now() + this.skew) });
      const answer = await reach(this.where, () => this.request(url.href, { method, headers: signed, body, timeoutMs: body ? UPLOAD_MS : REQUEST_MS }));
      const clock = serverClock(answer.headers);
      this.time = clock ?? this.time;
      if (answer.status === 403 && clock && attempt === 0 && /RequestTimeTooSkewed/.test(answer.body.toString('utf8'))) { this.skew = clock - Date.now(); continue; }
      if (answer.status === 409 && attempt < 3) { await new Promise(resolve => setTimeout(resolve, 100 * 2 ** attempt)); continue; }
      return answer;
    }
  }

  async read(key: string) {
    const answer = await this.ask('GET', this.object(key));
    if (answer.status === 404) { this.checkBucket(answer); return undefined; }
    if (answer.status !== 200) throw failed(this.where, answer.status, 'a read');
    const tag = strongTag(answer.headers);
    return { data: answer.body, ...(tag ? { tag } : {}) };
  }

  /** A bucket that does not exist is not an empty one. */
  private checkBucket(answer: Answer): void { if (/NoSuchBucket/.test(answer.body.toString('utf8'))) throw failed(this.where, 404, 'the bucket, which does not exist'); }

  async list(folder: string): Promise<string[]> {
    const prefix = `${this.root}/${folder}/`, names: string[] = [];
    for (let token: string | undefined; ;) {
      const url = new URL(`${this.at.endpoint.href.replace(/\/+$/, '')}/${uriEncode(this.at.bucket)}`);
      // The signature is made over the query as it is sent, so it is written out in its encoding.
      url.search = [['list-type', '2'], ['prefix', prefix], ['delimiter', '/'], ...(token ? [['continuation-token', token]] : [])].map(([name, value]) => `${uriEncode(name)}=${uriEncode(value)}`).join('&');
      const answer = await this.ask('GET', url), text = answer.body.toString('utf8');
      if (answer.status !== 200) throw failed(this.where, answer.status, 'a listing');
      for (const [, key] of text.matchAll(/<(?:Key|Prefix)>([^<]*)<\/(?:Key|Prefix)>/g)) if (key.startsWith(prefix) && key.length > prefix.length) names.push(key.slice(prefix.length).replace(/\/$/, ''));
      token = /<IsTruncated>true<\/IsTruncated>/.test(text) ? /<NextContinuationToken>([^<]*)</.exec(text)?.[1].replaceAll('&amp;', '&') : undefined;
      if (!token) return names;
    }
  }

  private async put(key: string, data: Buffer, condition: Record<string, string>): Promise<{ tag?: string } | false> {
    const answer = await this.ask('PUT', this.object(key), { ...condition, 'content-type': 'application/octet-stream' }, data);
    if (answer.status === 412) return false;
    // If-Match on a key that is gone.
    if (answer.status === 404 && condition['if-match']) { this.checkBucket(answer); return false; }
    if (answer.status !== 200) throw failed(this.where, answer.status, 'a write');
    const tag = strongTag(answer.headers);
    return tag ? { tag } : {};
  }

  create(key: string, data: Buffer) { return this.put(key, data, { 'if-none-match': '*' }); }
  replace(key: string, data: Buffer, tag: string) { return this.put(key, data, { 'if-match': tag }); }

  async remove(key: string): Promise<void> {
    const { status } = await this.ask('DELETE', this.object(key));
    if (![200, 204, 404].includes(status)) throw failed(this.where, status, 'a delete');
  }
}

function openStorage(settings: PlaceSettings, secrets: PlaceSecrets): SyncStorage {
  const { bucket, region = 'us-east-1', prefix = '', accessKeyId } = settings;
  if (!bucket || !accessKeyId || !secrets.secretAccessKey) throw refusal('sync-s3', 'An S3 bucket needs its name, an access key id and its secret key. Nothing was changed.');
  return new S3SigV4Storage({ endpoint: checkedAddress(settings.url ?? `https://s3.${region}.amazonaws.com`, 'An S3 store'), region, bucket, prefix, accessKeyId, secretAccessKey: secrets.secretAccessKey });
}

export const s3Provider: SyncStorageProvider = {
  manifest: { id: 'sync.storage.s3', version: '1.0.0', kind: 'storage', runtime: 'node', dataEgress: 'remote', description: 'Keeps synced profiles, sealed, in an S3 bucket: Amazon S3, Cloudflare R2, MinIO' },
  invoke: async input => openStorage(input.settings, input.secrets),
  open: openStorage
};
