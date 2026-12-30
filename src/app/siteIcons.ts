import type { Session } from 'electron';
import { ICON_SCHEME, shownIcon, type ShownIcon } from '../browser/siteIcon.js';
import { sessionFetch } from './netFetch.js';

/** An icon is drawn 16 pixels wide, and an .ico with every size in it has a few hundred KB. The window holds one for each tab in its memory; what is larger is no icon. */
const MOST_BYTES = 1024 * 1024;
/** A site may take its time, and no longer than anybody would look at the strip for it. */
const PATIENCE_MS = 15_000;
/** As many hops as a site plausibly needs from http to https to where its pictures are. */
const HOPS = 5;
/** Icons a profile's tabs come back to are not asked for again, as Chrome does not either. More than the tabs of a full strip, and at the size above still no burden. */
const REMEMBERED = 50;
/** What Chrome accepts for a picture. */
const ACCEPT = 'image/jxl,image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8';

/**
 * The icons of the tabs that the desktop window shows itself (#508). The tab strip belongs to Waymark: what it loaded, went
 * out past the proxy of the account, with the language of this computer. So the session of the tab asks for the icon, the
 * way Chrome does, and the strip gets it out of this process. It can load nothing else (accessHooks.ts).
 */
export class SiteIcons {
  private readonly known = new WeakMap<Session, Map<string, Promise<ShownIcon | undefined>>>();

  /** `page`: the address of the page that names the icon. Undefined: the strip shows its usual sign. */
  of(store: Session, address: string, page: string): Promise<ShownIcon | undefined> {
    if (address.startsWith('data:')) return Promise.resolve(written(address));
    const icons = this.known.get(store) ?? new Map<string, Promise<ShownIcon | undefined>>();
    this.known.set(store, icons);
    const icon = icons.get(address) ?? load(store, address, page);
    // The last one used goes to the end, so the first is the one nobody has wanted for longest.
    icons.delete(address);
    icons.set(address, icon);
    if (icons.size > REMEMBERED) icons.delete(icons.keys().next().value!);
    // A site that has none is not asked at every page. One that could not be reached is.
    return icon.catch(() => { if (icons.get(address) === icon) icons.delete(address); return undefined; });
  }
}

/** An icon that the page has written into its own address. */
function written(address: string): ShownIcon | undefined {
  const [, type, base64, text] = /^data:(image\/[\w.+-]+)(?:;charset=[\w-]+)?(;base64)?,(.*)$/is.exec(address) ?? [];
  try { return type && text.length <= MOST_BYTES ? shownIcon(type, Buffer.from(decodeURIComponent(text), base64 ? 'base64' : 'utf8')) : undefined; } catch { return undefined; /* no address after all */ }
}

async function load(store: Session, address: string, page: string): Promise<ShownIcon | undefined> {
  const fetch = sessionFetch(store), signal = AbortSignal.timeout(PATIENCE_MS), from = new URL(page);
  for (let url = new URL(address), hop = 0; /^https?:$/.test(url.protocol) && hop <= HOPS; hop++) {
    // A page of https loads no picture without it.
    if (from.protocol === 'https:') url.protocol = 'https:';
    // Another site gets what a page of elsewhere would give it: the name of this one, and no cookies.
    const own = url.origin === from.origin, headers = { Accept: ACCEPT, 'Sec-Fetch-Dest': 'image', 'Sec-Fetch-Mode': 'no-cors', Referer: own ? from.href.split('#')[0] : `${from.origin}/` };
    const answer = await fetch(url, { headers, credentials: own ? 'include' : 'omit', signal });
    const next = answer.status >= 300 && answer.status < 400 && answer.headers.get('location');
    if (next) { url = new URL(next, url); continue; }
    const bytes = answer.ok && answer.body ? await within(answer.body, MOST_BYTES) : undefined;
    return bytes && shownIcon(answer.headers.get('content-type') ?? '', bytes);
  }
  return undefined;
}

/** Undefined, and no more of it is loaded, once it is larger. */
async function within(body: ReadableStream<Uint8Array>, most: number): Promise<Buffer | undefined> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of body as unknown as AsyncIterable<Uint8Array>) {
    if ((size += part.byteLength) > most) return undefined;
    parts.push(part);
  }
  return Buffer.concat(parts);
}

/** Gives the strip the icons its tabs have, by the addresses in `shown`. */
export function serveIcons(ui: Session, shown: () => Iterable<ShownIcon | undefined>): void {
  ui.protocol.handle(ICON_SCHEME, ({ url }) => {
    const icon = [...shown()].find(item => item?.address === url);
    return icon ? new Response(new Uint8Array(icon.bytes), { headers: { 'content-type': icon.type, 'cache-control': 'max-age=31536000, immutable' } }) : new Response(null, { status: 404 });
  });
}
