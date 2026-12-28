import { randomBytes } from 'node:crypto';
import { regionByName } from '../persona/PersonaCatalog.js';
import type { ReadEcho } from './egress.js';

/**
 * Who looks up names for a proxied profile (#60). The service answers on any host below its own domain and tells which
 * resolver asked for that host; a fresh random host is in no cache, so the resolver behind this very request answers.
 */
export const DNS_ECHO_HOST = 'edns.ip-api.com';
export interface DnsEgress {
  resolver: string;
  country?: string;
  /** Whether names are looked up in the country the traffic leaves from; a public resolver can sit elsewhere without a leak. */
  status: 'match' | 'mismatch' | 'unknown';
}

export const dnsEchoUrl = () => `http://${randomBytes(16).toString('hex')}.${DNS_ECHO_HOST}/json`;

/** {ip, country} from `{"dns":{"ip":"…","geo":"Germany - Hetzner"}}`. */
export function parseDnsEcho(text: string): Pick<DnsEgress, 'resolver' | 'country'> | undefined {
  let dns: { ip?: unknown; geo?: unknown } | undefined;
  try { dns = (JSON.parse(text) as { dns?: typeof dns }).dns; } catch { return undefined; }
  if (typeof dns?.ip !== 'string' || !/^[\da-f:.]{3,45}$/i.test(dns.ip)) return undefined;
  const country = typeof dns.geo === 'string' ? regionByName(dns.geo.split(' - ')[0].trim(), 'en') : undefined;
  return { resolver: dns.ip, ...(country ? { country } : {}) };
}

export async function probeDnsEgress(read: ReadEcho, url = dnsEchoUrl()): Promise<Pick<DnsEgress, 'resolver' | 'country'> | undefined> {
  return parseDnsEcho(await read(url).catch(() => ''));
}

export function dnsReport(seen: Pick<DnsEgress, 'resolver' | 'country'>, exits: Array<string | undefined>): DnsEgress {
  const known = exits.filter(Boolean);
  return { ...seen, status: !seen.country || !known.length ? 'unknown' : known.includes(seen.country) ? 'match' : 'mismatch' };
}
