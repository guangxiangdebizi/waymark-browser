import { isIP } from 'node:net';
import { feedKey, isDomain, resolverServer, type NodeResolverOptions } from '../../core/networkSettings.js';
import type { FeedResolverNeeds, PoolNode } from './subscriptions.js';

/**
 * Feed-scoped node-host resolvers (issue #51). A mapping the operator approved (network.resolvers) applies to the
 * hosts of that subscription's nodes under its suffixes, and to nothing else: the core's DNS keeps the system
 * resolver for every other name, and the policy lists exact node hosts, so other feeds and unrelated lookups resolve
 * as before. A host claimed by two feeds with different resolvers (or by a mapped and an unmapped feed) is a conflict:
 * it is left out and reported, never silently given one side's resolver.
 */
export { feedKey };

/** The name the core has to look up for a node, if it is one. What is none ("a..b") would have it refuse the whole policy. */
export const nodeHost = (node: PoolNode): string | undefined => {
  const host = String(node.proxy.server ?? '').toLowerCase();
  return !isIP(host) && /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/.test(host) ? host : undefined;
};
const under = (host: string, suffix: string) => host === suffix || host.endsWith(`.${suffix}`);
const ruleFor = (node: PoolNode, host: string, rules: NodeResolverOptions[]) =>
  node.feed ? rules.find(rule => feedKey(rule.subscription) === node.feed && rule.suffixes.some(suffix => under(host, suffix))) : undefined;

export interface ResolverConflict { subscriptions: string; hosts: number }
export interface ResolverPlan {
  dns?: Record<string, unknown> & { 'nameserver-policy': Record<string, string[]> };
  hosts: number;
  conflicts: ResolverConflict[];
}

export function resolverPlan(nodes: PoolNode[], rules: NodeResolverOptions[] = [], subscriptions: string[] = []): ResolverPlan {
  if (!rules.length) return { hosts: 0, conflicts: [] };
  const position = new Map(subscriptions.map((url, i) => [feedKey(url), i + 1]));
  const claims = new Map<string, Map<string, { rule?: NodeResolverOptions; feeds: Set<number> }>>();
  for (const node of nodes) {
    const host = nodeHost(node);
    // What a list for everybody names has no say in how the host of a subscription is looked up, and no resolver of the person's.
    if (!host || node.shared) continue;
    const rule = ruleFor(node, host, rules);
    const signature = rule ? rule.servers.join(' ') : 'system';
    const byHost = claims.get(host) ?? new Map();
    const claim = byHost.get(signature) ?? { rule, feeds: new Set<number>() };
    claim.feeds.add(position.get(node.feed ?? '') ?? 0);
    byHost.set(signature, claim);
    claims.set(host, byHost);
  }
  const policy: Record<string, string[]> = {};
  const bootstrap = new Set<string>();
  const conflicts = new Map<string, number>();
  for (const [host, byHost] of claims) {
    const all = [...byHost.values()];
    if (all.length > 1) {
      const feeds = [...new Set(all.flatMap(claim => [...claim.feeds]))].filter(Boolean).sort((a, b) => a - b).join(',');
      conflicts.set(feeds, (conflicts.get(feeds) ?? 0) + 1);
      continue;
    }
    const rule = all[0].rule;
    if (!rule) continue;
    policy[host] = rule.servers;
    for (const ip of rule.bootstrap) bootstrap.add(ip);
    // An IP-literal resolver is its own bootstrap, so the core never falls back to its built-in public resolvers.
    for (const server of rule.servers) if (isIP(new URL(server).hostname.replace(/^\[|\]$/g, ''))) bootstrap.add(server);
  }
  const hosts = Object.keys(policy).length;
  return {
    hosts, conflicts: [...conflicts].map(([subscriptions, count]) => ({ subscriptions, hosts: count })),
    ...(hosts ? { dns: { enable: true, ipv6: true, 'enhanced-mode': 'normal', 'default-nameserver': [...bootstrap], nameserver: ['system'], 'nameserver-policy': policy } } : {})
  };
}

/** mihomo domain patterns: `+.x` (x and below), `.x` (below x), `*.x` (one label below x), or an exact name. */
function matches(pattern: string, host: string): boolean {
  if (pattern.startsWith('+.')) return under(host, pattern.slice(2));
  if (pattern.startsWith('.')) return host.endsWith(pattern);
  if (pattern.startsWith('*.') && !pattern.slice(2).includes('*')) return host.endsWith(pattern.slice(1)) && !host.slice(0, -pattern.length + 1).includes('.');
  return !pattern.includes('*') && host === pattern;
}

/** Node hosts of one feed that its own DNS settings route to a special resolver and no approved mapping covers. */
export const uncoveredHosts = (nodes: PoolNode[], needs: FeedResolverNeeds, rules: NodeResolverOptions[] = []): number => uncovered(nodes, needs, rules).size;

function uncovered(nodes: PoolNode[], needs: FeedResolverNeeds, rules: NodeResolverOptions[]): Set<string> {
  const hosts = new Set<string>();
  if (!needs.proxyServer && !needs.patterns.length) return hosts;
  for (const node of nodes) {
    const host = nodeHost(node);
    if (host && (needs.proxyServer || needs.patterns.some(pattern => matches(pattern, host))) && !ruleFor(node, host, rules)) hosts.add(host);
  }
  return hosts;
}

/**
 * The network.resolvers entry that would let failing node hosts of a feed resolve as the feed itself resolves them (#81).
 * It is shown to the operator and never applied. The feed is untrusted text, so only what network.resolvers would accept
 * is repeated; `withheld` counts resolvers it names that are not repeated here (an unusual form, or a path that may be a
 * personal token).
 */
export interface ResolverSuggestion { subscription: number; hosts: number; suffixes: string[]; servers: string[]; bootstrap: string[]; withheld?: number }

const addressOf = (entry: string) => { try { return isIP(entry) ? entry : new URL(entry.includes('://') ? entry : `udp://${entry}`).hostname.replace(/^\[|\]$/g, ''); } catch { return ''; } };

function approvable(servers: string[]): { servers: string[]; named: boolean; withheld: number } {
  const usable = servers.flatMap(server => {
    try {
      const parsed = resolverServer(server, 'feed');
      return parsed.server.startsWith('https:') && !['/', '/dns-query'].includes(new URL(parsed.server).pathname) ? [] : [parsed];
    } catch { return []; }
  });
  return { servers: [...new Set(usable.map(item => item.server))].slice(0, 4), named: usable.some(item => item.named), withheld: servers.length - usable.length };
}

/** Domains of at least two labels that hold these patterns or hosts, none below another. */
function suffixesOf(names: string[]): string[] {
  const domains = [...new Set(names)].filter(isDomain);
  return domains.filter(name => !domains.some(other => other !== name && under(name, other))).slice(0, 16);
}

export function suggestResolvers(subscription: number, nodes: PoolNode[], needs: FeedResolverNeeds, rules: NodeResolverOptions[] = []): ResolverSuggestion[] {
  const left = uncovered(nodes, needs, rules), suggestions: ResolverSuggestion[] = [];
  const add = (hosts: string[], names: string[], servers: string[]) => {
    const { named, withheld, servers: usable } = approvable(servers);
    const bootstrap = named ? [...new Set((needs.hints?.bootstrap ?? []).map(addressOf).filter(isIP))].slice(0, 4) : [];
    suggestions.push({ subscription, hosts: hosts.length, suffixes: suffixesOf(names), servers: usable, bootstrap, ...(withheld ? { withheld } : {}) });
    for (const host of hosts) left.delete(host);
  };
  const byServers = new Map<string, { hosts: Set<string>; names: string[]; servers: string[] }>();
  for (const { patterns, servers } of needs.hints?.policy ?? []) {
    for (const pattern of patterns) {
      const hosts = [...left].filter(host => matches(pattern, host));
      if (!hosts.length || !servers.length) continue;
      const group = byServers.get(servers.join(' ')) ?? { hosts: new Set<string>(), names: [], servers };
      hosts.forEach(host => group.hosts.add(host));
      group.names.push(pattern.replace(/^(?:\+|\*)?\./, ''));
      byServers.set(servers.join(' '), group);
    }
  }
  for (const group of byServers.values()) add([...group.hosts], group.names, group.servers);
  const rest = [...left];
  if (rest.length && needs.hints?.proxyServers.length) add(rest, rest, needs.hints.proxyServers);
  return suggestions;
}
