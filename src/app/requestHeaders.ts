import type { Session, WebFrameMain } from 'electron';
import { siteOfUrl } from '../browser/network/place.js';
import { sendsClientHints, type UaMetadata } from '../browser/persona/engineUa.js';

/**
 * What a tab of the desktop window sends, in the words and the order of Chrome (#502). The engine leaves its client hints to
 * the program around it, and puts an identity that was set over DevTools where Chrome has none. Headers go out in the
 * order in which the listener gives them back, so they are arranged here. Every order below was read off an ordinary Chrome
 * 159; tests/worker_headers_e2e.ts compares a tab with the Chrome of the computer again.
 */

/** In a request for a document. */
const DOCUMENT = ['sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-full-version', 'sec-ch-ua-arch', 'sec-ch-ua-platform', 'sec-ch-ua-platform-version', 'sec-ch-ua-model',
  'sec-ch-ua-bitness', 'sec-ch-ua-wow64', 'sec-ch-ua-full-version-list', 'sec-ch-ua-form-factors'];
/** A page keeps the headers of its own requests in a hash table and sends them as they lie there. With more than eight the table is the next larger one, and they lie in another order. */
const FEW = ['sec-ch-ua-full-version-list', 'sec-ch-ua-platform', 'x-requested-with', 'user-agent', 'accept', 'sec-ch-ua', 'content-type', 'sec-ch-ua-mobile', 'sec-ch-ua-platform-version'];
const MANY = ['sec-ch-ua-full-version-list', 'sec-ch-ua-platform', 'sec-ch-ua', 'sec-ch-ua-bitness', 'sec-ch-ua-model', 'sec-ch-ua-mobile', 'sec-ch-ua-form-factors', 'sec-ch-ua-wow64',
  'sec-ch-ua-arch', 'x-requested-with', 'sec-ch-ua-full-version', 'user-agent', 'accept', 'content-type', 'sec-ch-ua-platform-version'];
const SMALL_TABLE = 8;
/** These the browser puts around the table. */
const AROUND = /^(?:pragma|cache-control|content-length|range|origin|referer|cookie|priority|if-.*|accept-encoding|accept-language|sec-fetch-.*)$/;
/** They go with every request of a page. The others are for a site that has asked. */
const ALWAYS = new Set(['sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform']);

type Header = [name: string, value: string];
const nameOf = ([name]: Header) => name.toLowerCase();
const place = (headers: Header[], name: string) => headers.findIndex(header => nameOf(header) === name);
const sorted = (headers: Header[], order: string[]) => headers.sort((a, b) => order.indexOf(nameOf(a)) - order.indexOf(nameOf(b)));

/** Every hint about the browser, by its header. */
export function clientHints(metadata: UaMetadata): ReadonlyMap<string, string> {
  const list = (items: UaMetadata['brands']) => items.map(item => `"${item.brand}";v="${item.version}"`).join(', '), yes = (value: boolean) => value ? '?1' : '?0';
  return new Map([
    ['sec-ch-ua', list(metadata.brands)], ['sec-ch-ua-mobile', yes(metadata.mobile)], ['sec-ch-ua-platform', `"${metadata.platform}"`],
    ['sec-ch-ua-platform-version', `"${metadata.platformVersion}"`], ['sec-ch-ua-full-version', `"${metadata.fullVersion}"`], ['sec-ch-ua-full-version-list', list(metadata.fullVersionList)],
    ['sec-ch-ua-arch', `"${metadata.architecture}"`], ['sec-ch-ua-bitness', `"${metadata.bitness}"`], ['sec-ch-ua-model', `"${metadata.model}"`], ['sec-ch-ua-wow64', yes(metadata.wow64)],
    ['sec-ch-ua-form-factors', metadata.formFactors.map(factor => `"${factor}"`).join(', ')]
  ]);
}

/** `document`: a tab or a frame asks for its page. `hints`: those that may go to this address; `asked`: the ones its site wants besides the three. */
export function asChrome(given: Readonly<Record<string, string>>, hints: ReadonlyMap<string, string>, { document, asked }: { document: boolean; asked?: ReadonlySet<string> }): Record<string, string> {
  // A page that is leaving has lost the identity its session had, and its last report would name the engine.
  let headers: Header[] = Object.entries(given).map(([name, value]) => [name, hints.get(name.toLowerCase()) ?? value]);
  // The engine gives a page's own requests the three. What has none by now is no page's: Chrome sends none for workers and sockets.
  const page = place(headers, 'sec-ch-ua') >= 0;
  const added = document || page ? [...hints].filter(([name]) => (ALWAYS.has(name) || asked?.has(name)) && place(headers, name) < 0) : [];
  if (document) {
    const all = sorted([...headers.filter(header => hints.has(nameOf(header))), ...added], DOCUMENT);
    headers = headers.filter(header => !hints.has(nameOf(header)));
    headers.splice(Math.max(0, place(headers, place(headers, 'upgrade-insecure-requests') < 0 ? 'user-agent' : 'upgrade-insecure-requests')), 0, ...all);
  } else if (added.length) headers = inTable(headers, added);
  // For the script of a worker the browser adds the User-Agent last. An identity set over DevTools is there from the start.
  if (!document && !page && place(headers, 'accept') >= 0 && place(headers, 'user-agent') === place(headers, 'accept') + 1) move(headers, 'user-agent', 'accept-encoding', 0);
  move(headers, 'accept-language', 'accept-encoding', 1);
  return Object.fromEntries(headers);
}

/** Nothing moves where one of the two is missing. */
function move(headers: Header[], name: string, beside: string, after: 0 | 1): void {
  if (place(headers, name) < 0 || place(headers, beside) < 0) return;
  const [header] = headers.splice(place(headers, name), 1);
  headers.splice(place(headers, beside) + after, 0, header);
}

/** More hints for a request of a page. A header the script has named itself keeps a hint beside it as its neighbour; its exact place in Chrome depends on its name. */
function inTable(headers: Header[], added: Header[]): Header[] {
  const last = Math.max(...headers.map((header, at) => nameOf(header).startsWith('sec-ch-ua') ? at : -1)), accept = place(headers, 'accept');
  // Accept is in the table when the script or the kind of request has set it, and behind it otherwise.
  const lies = (header: Header, at: number) => !AROUND.test(nameOf(header)) && (at !== accept || accept < last);
  const table = headers.filter(lies), known = table.filter(header => MANY.includes(nameOf(header)));
  const count = table.length + added.length + (accept > last ? 1 : 0), [list, platform, ...others] = count > SMALL_TABLE ? MANY : FEW, origin = place(headers, 'origin');
  // The Origin of a request across sites lies where the list of versions would, and pushes it on by one.
  const all = sorted([...known, ...added], origin >= 0 && origin < last ? [platform, list, ...others] : [list, platform, ...others]);
  for (const [at, header] of table.entries()) if (!known.includes(header)) {
    const hint = (other?: Header) => other && nameOf(other).startsWith('sec-ch-ua') ? all.indexOf(other) : -1, behind = hint(table[at - 1]), ahead = hint(table[at + 1]);
    all.splice(behind >= 0 ? behind + 1 : Math.max(0, ahead), 0, header);
  }
  return [...headers.slice(0, headers.indexOf(table[0])), ...all, ...headers.slice(headers.indexOf(table[0])).filter(header => !table.includes(header))];
}

const originOf = (address: string | undefined): string | undefined => { try { return new URL(address ?? '').origin; } catch { return undefined; } };

/** The hints that sites have asked for with `Accept-CH`. As in Chrome a tab's own document asks, for its whole site address, until the browser ends. */
export class AskedHints {
  private readonly sites = new Map<string, ReadonlySet<string>>();

  answered(url: string, headers: Record<string, string[]> | undefined): void {
    const origin = originOf(url), lines = Object.entries(headers ?? {}).filter(([name]) => name.toLowerCase() === 'accept-ch').flatMap(([, values]) => values);
    if (origin && lines.length && sendsClientHints(url)) this.sites.set(origin, new Set(lines.join(',').split(',').map(name => name.trim().toLowerCase()).filter(Boolean)));
  }

  /** `top`: the page of the tab, for everything in it. Only what comes from that site and goes to it gets them. */
  wantedBy(url: string, from?: { top?: string; frame?: string }): ReadonlySet<string> | undefined {
    const origin = originOf(url);
    return origin && (!from || from.top === origin && (from.frame ?? origin) === origin) ? this.sites.get(origin) : undefined;
  }
}

/** In the request for a tab's icon, which Chrome sends as one for a picture of the page. */
const PICTURE = ['sec-ch-ua-platform', 'User-Agent', 'sec-ch-ua', 'sec-ch-ua-mobile', 'Accept', 'Sec-Fetch-Site', 'Sec-Fetch-Mode', 'Sec-Fetch-Dest', 'Referer', 'Accept-Encoding', 'Accept-Language'];

/** The window asks for the icon itself (siteIcons.ts), so the engine knows of no `page` behind the request. */
export function asPicture(given: Readonly<Record<string, string>>, hints: ReadonlyMap<string, string>, url: string, page: string): Record<string, string> {
  const site = originOf(url) === originOf(page) ? 'same-origin' : siteOfUrl(url) === siteOfUrl(page) ? 'same-site' : 'cross-site';
  const sent = new Map([...Object.entries(given), ...[...hints].filter(([name]) => ALWAYS.has(name)), ['Sec-Fetch-Site', site]].map(([name, value]) => [name.toLowerCase(), [name, value]] as const));
  const known = PICTURE.flatMap((name): Header[] => { const header = sent.get(name.toLowerCase()); return header ? [[name, header[1]]] : []; });
  return Object.fromEntries([...known, ...[...sent.values()].filter(([name]) => !PICTURE.some(other => other.toLowerCase() === name.toLowerCase()))]);
}

/** The one place that changes the headers of a profile's tabs. */
export function sendAsChrome(store: Session, metadata: UaMetadata): void {
  const hints = clientHints(metadata), none = new Map<string, string>(), asked = new AskedHints();
  const originIn = (frame: WebFrameMain | null | undefined) => { try { return frame?.origin; } catch { return undefined; /* the frame is gone */ } };
  store.webRequest.onHeadersReceived({ urls: ['<all_urls>'], types: ['mainFrame'] }, (details, callback) => { asked.answered(details.url, details.responseHeaders); callback({}); });
  store.webRequest.onBeforeSendHeaders((details, callback) => {
    const { url, resourceType, frame, referrer } = details, tab = resourceType === 'mainFrame', document = tab || resourceType === 'subFrame';
    // The last report of a page comes when its frame is gone, and says itself where it comes from.
    const top = originIn(frame?.top) ?? originOf(referrer);
    // For a frame's own document it does not matter whose page the frame had before.
    const wanted = asked.wantedBy(url, tab ? undefined : { top, ...(document ? {} : { frame: originIn(frame) }) });
    const known = sendsClientHints(url) ? hints : none, icon = resourceType === 'image' && details.webContentsId === undefined;
    callback({ requestHeaders: asChrome(icon ? asPicture(details.requestHeaders, known, url, referrer) : details.requestHeaders, known, { document, asked: wanted }) });
  });
}
