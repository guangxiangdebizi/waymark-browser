/**
 * The Referer a browser sends for a request a page makes, under the default referrer policy
 * `strict-origin-when-cross-origin` (W3C Referrer Policy §3; Chromium's default since 85):
 *
 * - same origin: the page address without fragment and credentials;
 * - another origin: only the page's origin;
 * - from https to a non-https address: none.
 *
 * Requests Waymark makes on a tab's behalf (the download tool) must carry this value, not the full page address:
 * Chromium's network stack recomputes the referrer under the request's policy and cancels a request whose Referer
 * the policy would not have sent, with net::ERR_BLOCKED_BY_CLIENT (issue #64: a www.bing.com tab fetching a
 * ts1.mm.bing.net thumbnail). Sending less than the policy allows is always accepted, so a referrer longer than
 * Chromium's 4096-character cap falls back to the origin.
 */
const MAX_REFERRER_LENGTH = 4096;

export function policyReferrer(source: string | undefined, destination: string): string | undefined {
  let from: URL, to: URL;
  try { from = new URL(source ?? ''); to = new URL(destination); } catch { return undefined; }
  if ((from.protocol !== 'http:' && from.protocol !== 'https:') || (to.protocol !== 'http:' && to.protocol !== 'https:')) return undefined;
  // Chromium's net layer checks the scheme only (SchemeIsCryptographic): https -> http://localhost is a downgrade too.
  if (from.protocol === 'https:' && to.protocol !== 'https:') return undefined;
  const origin = `${from.origin}/`;
  if (from.origin !== to.origin) return origin;
  from.hash = ''; from.username = ''; from.password = '';
  return from.href.length > MAX_REFERRER_LENGTH ? origin : from.href;
}
