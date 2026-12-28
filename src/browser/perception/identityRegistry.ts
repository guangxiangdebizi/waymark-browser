import type { IdentityRule } from '../../core/readTypes.js';
import { hostMatches } from '../../profiles.js';
export type { IdentityRule };

/**
 * Which item a URL names, and whether the page that loaded is that item (issue #13).
 *
 * Sites name their items in their URLs in a few structural ways: a path segment (/status/123), a query parameter
 * (?v=abc), or several parameters together. The table below declares those ways as data; one generic evaluator
 * reads it. A site without a rule falls back to a normalized URL: host, path without trailing slash, and the query
 * parameters that are not tracking parameters. Add rules with browser.identityRules; they are tried before these.
 * Two keys name the same item only under the same rule: a community and a post never match, whatever their values.
 */
export const DEFAULT_IDENTITY_RULES: readonly IdentityRule[] = Object.freeze([
  { id: 'wechat.article', hostPattern: 'mp.weixin.qq.com', queryParams: ['__biz', 'mid', 'idx', 'sn'], pathPattern: '^/s/([A-Za-z0-9_-]+)' },
  { id: 'x.status', hostPattern: '*.x.com', pathPattern: '/status/(\\d+)' },
  { id: 'twitter.status', hostPattern: '*.twitter.com', pathPattern: '/status/(\\d+)' },
  { id: 'youtube.watch', hostPattern: '*.youtube.com', queryParams: ['v'] },
  { id: 'youtube.shorts', hostPattern: '*.youtube.com', pathPattern: '^/shorts/([A-Za-z0-9_-]+)' },
  { id: 'youtu.be', hostPattern: 'youtu.be', pathPattern: '^/([A-Za-z0-9_-]{6,})' },
  { id: 'reddit.comments', hostPattern: '*.reddit.com', pathPattern: '/comments/([a-z0-9]+)' },
  // A community and its listing orders; its posts are reddit.comments (tried first), other sub-pages the fallback.
  { id: 'reddit.community', hostPattern: '*.reddit.com', pathPattern: '^/r/([A-Za-z0-9_]+)(?:/(?:hot|new|top|rising|controversial|best))?/?$', caseInsensitive: true },
  { id: 'medium.post', hostPattern: '*.medium.com', pathPattern: '-([0-9a-f]{8,16})$' },
  { id: 'substack.post', hostPattern: '*.substack.com', pathPattern: '^/p/([^/]+)' },
  { id: 'github.thread', hostPattern: 'github.com', pathPattern: '^/[^/]+/[^/]+/(?:issues|pull|discussions)/(\\d+)' },
  { id: 'zhihu.question', hostPattern: 'www.zhihu.com', pathPattern: '/question/(\\d+)' },
  { id: 'zhihu.column', hostPattern: 'zhuanlan.zhihu.com', pathPattern: '^/p/(\\d+)' },
  { id: 'xiaohongshu.note', hostPattern: '*.xiaohongshu.com', pathPattern: '^/(?:explore|discovery/item)/([0-9a-f]{24})' },
  { id: 'bilibili.video', hostPattern: '*.bilibili.com', pathPattern: '/video/(BV[0-9A-Za-z]{10}|av\\d+)' },
  { id: 'douban.subject', hostPattern: '*.douban.com', pathPattern: '/subject/(\\d+)' },
  { id: 'weibo.status', hostPattern: '*.weibo.com', pathPattern: '^/\\d+/([A-Za-z0-9]{9})' },
  { id: 'instagram.post', hostPattern: '*.instagram.com', pathPattern: '^/(?:p|reel)/([A-Za-z0-9_-]+)' },
  { id: 'stackexchange.question', hostPattern: '*.stackoverflow.com', pathPattern: '^/questions/(\\d+)' },
  { id: 'hackernews.item', hostPattern: 'news.ycombinator.com', queryParams: ['id'] }
] satisfies IdentityRule[]);

/** Parameters that say how a visitor arrived, not what they asked for (RFC 3986 leaves them to the site). */
const TRACKING = /^(?:utm_.*|spm|spm_id_from|from|ref|ref_src|source|fbclid|gclid|yclid|msclkid|igshid|mc_cid|mc_eid|chksm|scene|share_source|share_medium|vd_source|xsec_token|xsec_source|_ga)$/i;

export interface ItemKey { rule: string; via: 'path' | 'params' | 'url'; value: string; root: boolean }
export interface IdentityVerdict {
  match: boolean;
  rule?: string;
  requestedKey?: string;
  finalKey?: string;
  canonicalKey?: string;
  reason?: string;
  /** The page that came instead keeps the address that was asked for, to go on to it afterwards: a sign-in, a consent, a choice of region (#372). */
  gate?: true;
}

function parse(url: string | null | undefined): URL | undefined {
  if (!url) return undefined;
  try { const parsed = new URL(url); return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : undefined; } catch { return undefined; }
}

/** An approximation of the registrable domain: the last two labels, or three under a two-letter ccTLD's short SLD. */
export function siteOf(host: string): string {
  const labels = host.toLowerCase().replace(/\.$/, '').split('.');
  if (labels.length <= 2 || /^\d+$/.test(labels.at(-1)!)) return labels.join('.');
  const take = labels.at(-1)!.length === 2 && labels.at(-2)!.length <= 3 ? 3 : 2;
  return labels.slice(-take).join('.');
}

function normalizedPath(url: URL): string {
  let path = url.pathname;
  try { path = decodeURIComponent(path); } catch { /* keep a malformed escape as it is */ }
  return path.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
}

function ruleFor(url: URL, rules: readonly IdentityRule[]): IdentityRule | undefined {
  return rules.find(rule => {
    try { return hostMatches(rule.hostPattern.toLowerCase(), url.hostname) && keyByRule(url, rule) !== undefined; } catch { return false; }
  }) ?? rules.find(rule => { try { return hostMatches(rule.hostPattern.toLowerCase(), url.hostname); } catch { return false; } });
}

function keyByRule(url: URL, rule: IdentityRule): ItemKey | undefined {
  const fold = (value: string) => rule.caseInsensitive ? value.toLowerCase() : value;
  if (rule.pathPattern) {
    const found = new RegExp(rule.pathPattern).exec(url.pathname)?.[rule.pathGroup ?? 1];
    if (found) return { rule: rule.id, via: 'path', value: fold(found), root: false };
  }
  if (rule.queryParams?.length) {
    const values = rule.queryParams.map(name => url.searchParams.get(name));
    if (values.every(value => value !== null && value !== '')) return { rule: rule.id, via: 'params', value: rule.queryParams.map((name, i) => `${name}=${fold(values[i]!)}`).join('&'), root: false };
  }
  return undefined;
}

// A bare "solution" can name a real item. Only discard it in a JS challenge envelope.
function identityParams(url: URL, ignore: readonly string[]) {
  const jsReturn = url.searchParams.get('js_challenge') === '1';
  return [...url.searchParams].filter(([name]) => !TRACKING.test(name) && !ignore.includes(name)
    && !name.startsWith('__cf_chl_') && !(jsReturn && ['solution', 'js_challenge', 'jsc_orig_r'].includes(name)));
}

export function pendingJsRedirect(address: string): boolean {
  const params = parse(address)?.searchParams;
  return params?.get('js_challenge') === '1' && !params.has('solution');
}

function fallbackKey(url: URL, ignore: readonly string[] = []): ItemKey {
  const params = identityParams(url, ignore).sort(([a], [b]) => a.localeCompare(b, 'en'));
  const path = normalizedPath(url);
  const query = params.map(([name, value]) => `${name}=${value}`).join('&');
  return { rule: 'url', via: 'url', value: `${url.hostname.replace(/^www\./, '')}${path}${query ? `?${query}` : ''}`, root: path === '/' && !params.length };
}

/** The item key of a URL under the rules (custom first, then the defaults), or the normalized-URL fallback. */
export function identityKey(url: string, customRules: readonly IdentityRule[] = []): ItemKey | undefined {
  const parsed = parse(url);
  if (!parsed) return undefined;
  const rule = ruleFor(parsed, [...customRules, ...DEFAULT_IDENTITY_RULES]);
  return (rule && keyByRule(parsed, rule)) ?? fallbackKey(parsed, rule?.ignoreParams);
}

/** Whether two fallback keys can name the same item: one path extends the other (/post/1 -> /post/1/title) and no shared parameter changed. */
function sameFallbackItem(a: URL, b: URL, ignore: readonly string[]): boolean {
  const pa = normalizedPath(a), pb = normalizedPath(b);
  const extends_ = (x: string, y: string) => x === y || x.startsWith(`${y}/`);
  if (!extends_(pa, pb) && !extends_(pb, pa)) return false;
  for (const [name, value] of identityParams(a, ignore)) {
    const other = b.searchParams.get(name);
    if (other !== null && other !== value) return false;
  }
  return true;
}

/** What the last part of a path names, where that is a number or an id: 77 in /post/77-the-title, LF3G8EBD051492LM in /article/LF3G8EBD051492LM.html. */
function itemWord(url: URL): string | undefined {
  const last = normalizedPath(url).split('/').at(-1)!.replace(/\.[a-z]{2,5}$/i, '');
  return /^\d+(?=$|[-_])/.exec(last)?.[0] ?? (/^(?=.*\d)[A-Za-z0-9_]{8,}$/.test(last) ? last : undefined);
}

/**
 * Whether a canonical link, on a page that is at the address that was asked for, names another item (#372). A site may
 * have one address for several views of a thing: the channel for each of its tabs, the first page for a whole list, the
 * front page for everything. That is its word for the whole. Another item is one of the same kind: the same path with
 * another last part, or another number or id at its end.
 */
function canonicalDiffers(requested: URL, other: URL): boolean {
  const asked = itemWord(requested), named = itemWord(other);
  if (asked !== undefined && named !== undefined) return asked !== named;
  const parts = (url: URL) => normalizedPath(url).split('/').slice(1), a = parts(requested), b = parts(other);
  return a.length === b.length && a.length > 0 && b[0] !== '' && a.slice(0, -1).join('/') === b.slice(0, -1).join('/') && (a.length > 1 || named !== undefined);
}

/** Whether an address carries the one that was asked for, to go back to it: /signin?next=%2Fhot. */
function keepsForLater(final: URL, requested: URL): boolean {
  if (final.pathname === requested.pathname) return false;
  return [...final.searchParams.values()].some(value => {
    if (!/^(?:https?:\/\/|\/)/.test(value)) return false;
    try { const back = new URL(value, final); return siteOf(back.hostname) === siteOf(requested.hostname) && normalizedPath(back) === normalizedPath(requested) && normalizedPath(requested) !== '/'; } catch { return false; }
  });
}

function differs(requested: URL, requestedKey: ItemKey, other: URL, rules: readonly IdentityRule[]): { differs: boolean; key?: ItemKey; reason?: string } {
  if (siteOf(other.hostname) !== siteOf(requested.hostname)) return { differs: false };
  const rule = ruleFor(requested, rules);
  const otherRule = ruleFor(other, rules);
  const key = (otherRule && keyByRule(other, otherRule)) ?? fallbackKey(other, otherRule?.ignoreParams);
  if (key.root) return { differs: true, key, reason: 'the site sent the request to its front page' };
  if (requestedKey.via !== 'url' && key.via === requestedKey.via) return key.rule === requestedKey.rule && key.value === requestedKey.value ? { differs: false, key } : { differs: true, key, reason: `a different item (${key.value}) was served` };
  if (requestedKey.via !== 'url' && key.via !== 'url') return { differs: false, key };
  if (requestedKey.via !== 'url' && key.via === 'url') return { differs: true, key, reason: 'the page lost the item identity the request named' };
  const asked = itemWord(requested), same = sameFallbackItem(requested, other, rule?.ignoreParams ?? []) || asked !== undefined && asked.length >= 8 && asked === itemWord(other);
  return same ? { differs: false, key } : { differs: true, key, reason: 'the site redirected to a different path' };
}

/**
 * Whether the loaded page (final URL, and its canonical link when it is on the same site) is the item the request
 * named. A request without an item identity (a front page) always matches; a cross-site redirect is not judged here.
 */
export function evaluateIdentity(requestedUrl: string, finalUrl: string, canonicalUrl?: string | null, customRules: readonly IdentityRule[] = []): IdentityVerdict {
  const requested = parse(requestedUrl), final = parse(finalUrl), canonical = parse(canonicalUrl ?? undefined);
  const rules = [...customRules, ...DEFAULT_IDENTITY_RULES];
  const requestedKey = requested ? identityKey(requested.href, customRules) : undefined;
  if (!requested || !requestedKey || requestedKey.root) return { match: true, ...(requestedKey ? { requestedKey: requestedKey.value } : {}) };
  const base = { rule: requestedKey.rule, requestedKey: requestedKey.value };
  for (const [what, url] of [['final', final], ['canonical', canonical]] as const) {
    if (!url) continue;
    const verdict = differs(requested, requestedKey, url, rules);
    // The browser is where it was sent, and no rule names an item here: then the link is weighed as what it is.
    if (what === 'canonical' && verdict.differs && requestedKey.via === 'url' && (verdict.key?.via ?? 'url') === 'url') {
      if (!canonicalDiffers(requested, url)) continue;
      verdict.reason = 'the page names another item as its address';
    }
    const keyField = what === 'final' ? 'finalKey' : 'canonicalKey';
    if (verdict.differs) return { match: false, ...base, ...(verdict.key ? { [keyField]: verdict.key.value } : {}), reason: `${what} URL: ${verdict.reason}`, ...(what === 'final' && keepsForLater(url, requested) ? { gate: true as const } : {}) };
  }
  return { match: true, ...base, ...(final ? { finalKey: identityKey(final.href, customRules)?.value } : {}) };
}
