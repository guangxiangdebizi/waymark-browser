import { publicHost } from './outside.js';

/**
 * Addresses of node lists on a page, an RSS feed or a text. Sites that share free nodes put up a new file every day and
 * name it on their page, so what stays is the page and not the file. Feeds and blogs write the newest first, and so the
 * order of the page is kept.
 *
 * The text is somebody else's and up to 2 MB long, so each pattern here goes over it once and never comes back.
 */
const LINK = /href\s*=\s*["']([^"']+)["']|https?:\/\/[^\s"'<>()[\]{}|\\^`，。）】]+/gi;
/** What ends like a list of nodes. Failing that, what is called one, as a link with a key instead of a file name is. */
const LIST_FILE = /\.(?:txt|ya?ml|conf)$/i, LIST_WORD = /(?:^|[/?&=_.-])(?:sub(?:scribe|scription)?s?|clash|v2ray|mihomo|nodes?)(?=$|[/?&=_.-])/i;
/** Files every site has for its visitors, robots and lawyers. */
const NOT_A_LIST = /\/(?:robots|ads|app-ads|humans|security|llms|llms-full|license|readme)\.txt$/i;
const PAGE = /\.(?:html?|php|aspx?|xml|css|js|json|png|jpe?g|gif|svg|webp|ico|zip|exe|apk|dmg)$/i;

/** Where blogs and site makers keep their feed, for a page that does not say it. */
export const USUAL_FEEDS = ['/feed', '/feed.xml', '/rss.xml', '/atom.xml', '/index.xml'];

const ENTITY = /&(?:#(\d{1,7})|#x([\da-f]{1,6})|(amp|lt|gt|quot|apos|nbsp));/gi;
const NAMED: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
/** What a text in HTML or XML says, with its entities read. */
const unescaped = (text: string): string => text.replace(ENTITY, (whole, decimal?: string, hex?: string, name?: string) => {
  if (name) return NAMED[name.toLowerCase()];
  const code = decimal ? Number(decimal) : Number.parseInt(hex!, 16);
  return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
});

/** The HTML of a text. A feed carries the HTML of its posts as text: in CDATA as it is, elsewhere escaped once more. */
function htmlOf(text: string): string {
  if (!/^\s*<(?:\?xml|rss|feed|rdf:rdf)\b/i.test(text)) return text;
  const parts: string[] = [];
  for (let at = 0; ;) {
    const open = text.indexOf('<![CDATA[', at), close = open < 0 ? -1 : text.indexOf(']]>', open);
    if (close < 0) return [...parts, unescaped(text.slice(at))].join('');
    parts.push(unescaped(text.slice(at, open)), text.slice(open + '<![CDATA['.length, close));
    at = close + ']]>'.length;
  }
}

/** An address in a sentence, without what the sentence has behind it. */
function withoutEnd(address: string): string {
  let end = address.length;
  while (end && '.,;:!?'.includes(address[end - 1])) end--;
  return address.slice(0, end);
}

function links(text: string, base: string): URL[] {
  const found = new Map<string, URL>(), own = new URL(base).href;
  for (const [whole, href] of unescaped(htmlOf(text)).matchAll(LINK)) {
    const target = href ?? withoutEnd(whole);
    if (!URL.canParse(target, base)) continue;
    const url = new URL(target, base);
    url.hash = '';
    if (/^https?:$/.test(url.protocol) && !url.username && !url.password && url.href !== own && publicHost(url)) found.set(url.href, url);
  }
  return [...found.values()];
}

export function listedFeeds(text: string, base: string): string[] {
  const all = links(text, base).filter(url => !NOT_A_LIST.test(url.pathname)), files = all.filter(url => LIST_FILE.test(url.pathname));
  return (files.length ? files : all.filter(url => !PAGE.test(url.pathname) && LIST_WORD.test(`${url.pathname}${url.search}`))).map(url => url.href);
}

/** The RSS or Atom feed a page says it has: a blog's front page has the titles, its feed has the posts with their links. */
export function feedOfPage(html: string, base: string): string | undefined {
  for (const [tag] of html.matchAll(/<link\b[^<>]*>/gi)) {
    if (!/\brel\s*=\s*["']?alternate/i.test(tag) || !/application\/(?:rss|atom)\+xml/i.test(tag)) continue;
    const href = unescaped(/\bhref\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1] ?? '');
    if (href && URL.canParse(href, base) && publicHost(new URL(href, base))) return new URL(href, base).href;
  }
  return undefined;
}
