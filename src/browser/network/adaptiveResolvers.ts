import { checkResolver, type CheckResolver } from './resolverProbe.js';
import type { ResolverPlan } from './nodeResolvers.js';
import type { PoolNode } from './subscriptions.js';
import { host as computer } from '../../platform.js';

export { checkResolver, type CheckResolver };
export type AdaptiveStatus = { checkedHosts: number; reducedHosts: number };
type Sample = { signature: string; checkedAt: number; preferred: string[] };
const COOLDOWN = 300_000;
const RETRY = 60_000;
const MAX_HOSTS = 4;

/**
 * Owned by one pool. Its serial reconcile loop supplies a fresh, conflict-checked plan on every tick.
 * A failed node is only a reason to measure, never evidence against a particular DNS endpoint.
 */
export class AdaptiveResolvers {
  private failed = new Set<string>();
  private readonly samples = new Map<string, Sample>();

  constructor(private readonly check: CheckResolver = checkResolver, private readonly now = () => computer.uptimeMs()) {}

  observe(nodes: PoolNode[], healthy: Set<string>) {
    const hosts = nodes.map(node => String(node.proxy.server).toLowerCase());
    this.failed = new Set(hosts);
    nodes.forEach((node, i) => { if (healthy.has(node.id)) this.failed.delete(hosts[i]); });
  }

  async adapt(plan: ResolverPlan, signal: AbortSignal): Promise<AdaptiveStatus | undefined> {
    const policy = plan.dns?.['nameserver-policy'] ?? {};
    const candidates = new Map(Object.entries(policy).filter(([host, servers]) =>
      host.length <= 253 && host.split('.').every(label => /^[a-z0-9_-]{1,63}$/.test(label)) &&
      new Set(servers).size > 1));
    const bootstrap = (plan.dns?.['default-nameserver'] ?? []) as string[];
    for (const [host, sample] of this.samples) {
      if (sample.signature !== candidates.get(host)?.join(' ')) this.samples.delete(host);
    }
    if (!candidates.size) return;
    const now = this.now();
    const last = (host: string) => this.samples.get(host)?.checkedAt ?? -Infinity;
    const due = [...candidates].filter(([host, servers]) => {
      const reduced = (this.samples.get(host)?.preferred.length ?? servers.length) < servers.length;
      return this.failed.has(host) ? now - last(host) >= RETRY : reduced && now - last(host) >= COOLDOWN;
    }).sort(([a], [b]) => last(a) - last(b)).slice(0, MAX_HOSTS);
    const deadline = due.length ? AbortSignal.any([signal, AbortSignal.timeout(2500)]) : signal;
    await Promise.all(due.map(async ([host, servers]) => {
      const unique = [...new Set(servers)];
      const results = await Promise.all(unique.map(server => this.check(host, server, deadline, bootstrap).catch(() => 'unknown')));
      const timedOut = new Set(unique.filter((_, i) => results[i] === 'timeout'));
      const preferred = results.includes('answered') ? servers.filter(server => !timedOut.has(server)) : servers;
      if (!signal.aborted) this.samples.set(host, { signature: servers.join(' '), checkedAt: now, preferred });
    }));
    signal.throwIfAborted();
    let reducedHosts = 0;
    for (const [host, sample] of this.samples) {
      if (sample.preferred.length < policy[host].length) {
        policy[host] = sample.preferred;
        reducedHosts++;
      }
    }
    return { checkedHosts: this.samples.size, reducedHosts };
  }
}
