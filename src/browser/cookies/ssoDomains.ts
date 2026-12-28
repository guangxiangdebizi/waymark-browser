import type { CookieRecord } from '../Cookies.js';

/**
 * Cookie reuse often needs more than the site itself: the sign-in lives on a companion SSO host (#8). Importing
 * `baidu.com` without `passport.baidu.com` carries no session. These helpers expand a domain filter to its SSO
 * companions (opt-out with includeSso:false), resolve duplicate cookies by freshness, and flag cookies that are bound
 * to the originating TLS session or fingerprint and so will not transfer.
 */

/** Registrable-base → extra hosts that carry the login/SSO session for it. Bidirectional where two brands share auth. */
const SSO_COMPANIONS: Record<string, string[]> = {
  'baidu.com': ['passport.baidu.com'],
  'google.com': ['accounts.google.com', 'accounts.youtube.com', 'docs.google.com'],
  'youtube.com': ['accounts.google.com', 'google.com'],
  'x.com': ['twitter.com', 'api.twitter.com', 'mobile.twitter.com'],
  'twitter.com': ['x.com', 'api.x.com', 'mobile.x.com'],
  'microsoft.com': ['login.microsoftonline.com', 'login.live.com'],
  'live.com': ['login.live.com', 'login.microsoftonline.com'],
  'office.com': ['login.microsoftonline.com', 'login.live.com'],
  'amazon.com': ['www.amazon.com', 'signin.aws.amazon.com'],
  'apple.com': ['idmsa.apple.com', 'appleid.apple.com'],
  'taobao.com': ['login.taobao.com', 'passport.alibaba.com', 'passport.taobao.com'],
  'tmall.com': ['login.tmall.com', 'passport.alibaba.com'],
  'alibaba.com': ['passport.alibaba.com'],
  'jd.com': ['passport.jd.com'],
  'qq.com': ['xui.ptlogin2.qq.com', 'graph.qq.com'],
  'weibo.com': ['passport.weibo.com', 'login.sina.com.cn'],
  'bilibili.com': ['passport.bilibili.com'],
  'zhihu.com': ['www.zhihu.com'],
};

/**
 * Brands whose sign-in also sets its session cookies on the country domains of the same name (#87): signing in to Google
 * from Singapore writes SID, HSID, SSID, APISID and SAPISID on .google.com.sg as well, and Gmail sends the visitor through
 * them. Importing google.com without them lands on the account chooser. Only the variants present in the source jar are
 * taken, so nothing is invented for a country the person never used.
 */
const REGIONAL_SSO: Record<string, string> = { 'google.com': 'google' };
const countryDomain = (label: string) => new RegExp(`^(?:.+\\.)?${label}\\.(?:[a-z]{2}|com?\\.[a-z]{2})$`);

/** The country-domain hosts of the requested brands that appear in the source jar's cookie domains. */
export function regionalVariants(requested: string[], jarDomains: Iterable<string>): string[] {
  const labels = [...new Set(requested.map(domain => REGIONAL_SSO[baseDomain(domain)]).filter((label): label is string => Boolean(label)))];
  if (!labels.length) return [];
  const patterns = labels.map(countryDomain);
  const out = new Set<string>();
  for (const raw of jarDomains) {
    const host = raw.replace(/^\.+/, '').toLowerCase();
    if (patterns.some(pattern => pattern.test(host))) out.add(host);
  }
  return [...out];
}

/** Second-level public suffixes where the registrable domain is the last three labels (e.g. example.com.cn). */
const THREE_LABEL = new Set(['com.cn', 'net.cn', 'org.cn', 'gov.cn', 'co.uk', 'org.uk', 'gov.uk', 'co.jp', 'com.hk', 'com.tw', 'com.au', 'co.kr', 'com.br']);

/** The registrable base of a host: the last 2 labels, or 3 when the final two are a known second-level suffix. */
export function baseDomain(host: string): string {
  const labels = host.replace(/^\.+/, '').toLowerCase().split('.').filter(Boolean);
  if (labels.length <= 2) return labels.join('.');
  const lastTwo = labels.slice(-2).join('.');
  return (THREE_LABEL.has(lastTwo) ? labels.slice(-3) : labels.slice(-2)).join('.');
}

/** Expand requested domains with their SSO companion hosts and registrable base; order-preserving and de-duplicated. */
export function expandSsoDomains(domains: string[] | undefined, includeSso = true): string[] {
  const out: string[] = [];
  const add = (d: string) => { const v = d.replace(/^\.+/, '').toLowerCase(); if (v && !out.includes(v)) out.push(v); };
  for (const raw of domains ?? []) {
    add(raw);
    if (!includeSso) continue;
    const base = baseDomain(raw);
    add(base);
    for (const companion of SSO_COMPANIONS[base] ?? []) add(companion);
  }
  return out;
}

/** Cookies whose value is tied to the originating TLS session or device fingerprint; copying them rarely authenticates. */
const FINGERPRINT_BOUND = /^(QCCSESSID|acw_tc|acw_sc__?v\d?|__jsl_clearance\w*|cdn_sec_tc|ssxmod_itna|TS[0-9a-f]{6,})$/i;
export function fingerprintBound(name: string): boolean { return FINGERPRINT_BOUND.test(name); }

const expiryOf = (c: CookieRecord): number => c.expires ?? c.expirationDate ?? 0;
const isLive = (c: CookieRecord, now: number): boolean => { const e = expiryOf(c); return c.session === true || e <= 0 || e * 1000 > now; };

/** Freshness value for tie-breaking: a cookie's last access if known, else its expiry; larger is fresher. */
function freshness(c: CookieRecord & { lastAccessed?: number }): number {
  if (typeof c.lastAccessed === 'number' && c.lastAccessed > 0) return c.lastAccessed;
  return expiryOf(c);
}

/**
 * Collapse duplicate cookies (same domain+path+name) that come from several profiles or channels: prefer a non-expired
 * one, then the one accessed/expiring most recently. Cookies with no duplicate pass through untouched.
 */
export function pickFreshest<T extends CookieRecord & { lastAccessed?: number }>(cookies: T[], now = Date.now()): T[] {
  const best = new Map<string, T>();
  for (const cookie of cookies) {
    const key = `${cookie.domain.replace(/^\./, '').toLowerCase()}\u0000${cookie.path || '/'}\u0000${cookie.name}`;
    const prior = best.get(key);
    if (!prior) { best.set(key, cookie); continue; }
    const liveNow = isLive(cookie, now), livePrior = isLive(prior, now);
    if (liveNow !== livePrior) { if (liveNow) best.set(key, cookie); continue; }
    if (freshness(cookie) > freshness(prior)) best.set(key, cookie);
  }
  return [...best.values()];
}
