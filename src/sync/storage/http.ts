import { isPrivateAddress } from '../../core/privateAddress.js';
import { refusal } from '../../errors.js';
import { offline } from './offline.js';

/** What the two storages behind HTTP have in common: one request with a time limit, and what its status means. */
export const REQUEST_MS = 30_000, UPLOAD_MS = 180_000;

export interface Answer { status: number; headers: Headers; body: Buffer }
export type Send = (url: string, init: { method: string; headers: Record<string, string>; body?: Buffer; timeoutMs: number }) => Promise<Answer>;

export const send: Send = async (url, { method, headers, body, timeoutMs }) => {
  const response = await fetch(url, { method, headers, ...(body ? { body: new Uint8Array(body) } : {}), redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  return { status: response.status, headers: response.headers, body: Buffer.from(await response.arrayBuffer()) };
};

/** A password goes only over HTTPS, or to a computer on the person's own network. */
export function checkedAddress(text: string | undefined, what: string): URL {
  let url: URL;
  try { url = new URL(text?.trim() ?? ''); } catch { throw refusal('sync-address', `${what} needs its address, for example https://cloud.example/remote.php/dav/files/me. Nothing was changed.`); }
  const own = url.hostname === 'localhost' || /^[\d.]+$|:/.test(url.hostname) && isPrivateAddress(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && own)) throw refusal('sync-address', `${what} is reached over https:// only, since the password would be readable on the way. http:// is allowed for an address on your own network. Nothing was changed.`);
  if (url.username || url.password) throw refusal('sync-address', 'Give the user name and password separately, not inside the address. Nothing was changed.');
  url.hash = ''; url.search = '';
  return url;
}

/** Everything that is neither an answer nor "not there": no connection, a refused sign-in, a server in trouble. */
export function failed(where: string, status: number, what: string): Error {
  if (status === 401 || status === 403) return offline(where, `it refused the user name or password (HTTP ${status}) for ${what}`, { reason: 'sign-in' });
  if (status === 507 || status === 413) return offline(where, `it has no room left (HTTP ${status})`, { reason: 'full' });
  return offline(where, `it answered HTTP ${status} to ${what}`, { status });
}

export async function reach<T>(where: string, work: () => Promise<T>): Promise<T> {
  try { return await work(); }
  catch (error) {
    if (error instanceof Error && error.name === 'WaymarkError') throw error;
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : error instanceof Error ? error.message : String(error);
    throw offline(where, cause);
  }
}

export const serverClock = (headers: Headers): number | undefined => { const at = Date.parse(headers.get('date') ?? ''); return Number.isFinite(at) ? at : undefined; };
/** An ETag that names exact bytes. A weak one (W/"…") may stay the same over a change, so it cannot guard a write. */
export const strongTag = (headers: Headers): string | undefined => { const tag = headers.get('etag') ?? undefined; return tag && !tag.startsWith('W/') ? tag : undefined; };
