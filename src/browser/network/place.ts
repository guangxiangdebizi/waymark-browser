import { isIP } from 'node:net';
import { siteOf } from '../perception/identityRegistry.js';

/**
 * What a visit is counted under (#135): the site, and the type of page. Both come from the structure of the address, so
 * they hold for a site nobody has described.
 */

/** The registrable domain. An address of this computer or a bare IP is one service per port. */
export function siteOfUrl(url: string): string {
  const { hostname, host } = new URL(url), name = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return isIP(name) || !name.includes('.') || name.endsWith('.localhost') ? host.toLowerCase() : siteOf(name);
}

/** A segment that names one thing rather than a section: a number, an account, or an id of digits and letters mixed. */
const NAMES_ONE = /^(?:@.*|\d+|(?=.*\d)(?=.*[a-z])[a-z0-9_-]{8,}|[0-9a-f-]{16,})$/i;

/** The host and the first path segment; a segment that names one thing stands for all of its kind (`space.example.com/*`). */
export function pageTypeOf(url: string): string {
  const { host, pathname } = new URL(url), [first = ''] = pathname.split('/').filter(Boolean);
  let segment = first;
  try { segment = decodeURIComponent(first); } catch { /* keep a malformed escape as it is */ }
  return `${host.toLowerCase().replace(/^www\./, '')}/${NAMES_ONE.test(segment) ? '*' : segment.toLowerCase().slice(0, 80)}`;
}
