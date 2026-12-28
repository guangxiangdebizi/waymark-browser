import { isIP } from 'node:net';
import { isPrivateAddress, isPrivateName, PRIVATE_RANGES } from '../../core/privateAddress.js';
import { nodeHost, type ResolverPlan } from './nodeResolvers.js';
import type { PoolNode } from './subscriptions.js';

/**
 * What somebody else wrote has to lead to the internet, and never into this computer or the network it is in: the lists
 * a page names, and each node of a list that anybody can read. The proxy core connects to every node to check it, and
 * whoever wrote the list has a say in the first bytes it sends. A router, a printer and Waymark's own port are all a
 * number away.
 */
export function publicHost(url: URL): boolean {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  return isIP(host) ? !isPrivateAddress(host) : !isPrivateName(host);
}

/** An address as an option of a node has it. The URL parser knows the other ways to write a number: 127.1, 0x7f000001. */
function leadsOut(host: unknown): boolean {
  if (host === undefined || host === null || host === '') return true;
  if (typeof host !== 'string') return false;
  const address = `http://${isIP(host) === 6 ? `[${host}]` : host}/`;
  return URL.canParse(address) && publicHost(new URL(address));
}

/** Every address the core would connect to: a tuic node may have one that counts instead of its server, and an xhttp node another server for the way back. */
function leadsOutside({ proxy }: PoolNode): boolean {
  const back = (proxy['xhttp-opts'] as { 'download-settings'?: { server?: unknown } | null } | null | undefined)?.['download-settings']?.server;
  return leadsOut(proxy.server) && leadsOut(proxy.type === 'tuic' ? proxy.ip : undefined) && leadsOut(back);
}

/**
 * The nodes without those of public lists that are not to be had: one that leads inside, and one whose server the person
 * has as well. That one counts as theirs, or a list could change how the core looks up the server of an account.
 */
export function withoutIntruders(nodes: PoolNode[]): PoolNode[] {
  const serverOf = ({ proxy }: PoolNode) => String(proxy.server).toLowerCase(), own = new Set(nodes.filter(node => !node.shared).map(serverOf));
  return nodes.filter(node => !node.shared || leadsOutside(node) && !own.has(serverOf(node)));
}

/** As the core looks names up without a section for it. The hosts file of this computer would be read before any filter. */
const SYSTEM: NonNullable<ResolverPlan['dns']> = { enable: true, ipv6: true, 'enhanced-mode': 'normal', 'use-system-hosts': false, 'default-nameserver': ['system'], nameserver: ['system'], 'nameserver-policy': {} };

/**
 * What a name leads to is for its owner to say, and to say otherwise a second later, so a look from here would prove
 * nothing. The core is told what to take instead: at each lookup of its own, an answer that names an address of this
 * network counts as no such name. Its node then never answers a check, and nobody gets it. The names of the person's own
 * nodes may lead anywhere.
 *
 * Not covered: a device in this network that has a public address, and a name in the hosts file where `network.resolvers`
 * is set. And a site that an account opens through a WireGuard node of its own is looked up by the core too, so one with
 * a private address needs its number there while the pool has public nodes.
 */
export function guardedNames(nodes: PoolNode[], dns: ResolverPlan['dns']): ResolverPlan['dns'] {
  if (!nodes.some(node => node.shared)) return dns;
  const own = Object.fromEntries(nodes.flatMap(node => { const host = node.shared ? undefined : nodeHost(node); return host ? [[host, ['system']]] : []; }));
  // The fallback is asked only then ("lazy"). Asked at the same time, it writes its answer into the question that is on its way.
  return { ...(dns ?? SYSTEM), fallback: ['rcode://name_error'], 'fallback-lazy-query': true, 'fallback-filter': { geoip: false, ipcidr: PRIVATE_RANGES },
    'nameserver-policy': { ...own, ...dns?.['nameserver-policy'] } };
}
