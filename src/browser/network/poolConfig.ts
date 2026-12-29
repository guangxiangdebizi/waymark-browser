import type { Core } from './mihomo.js';
import { firstProxy, ownLine, variant, type RoadPlan } from './roads.js';
import { surveyName } from './nodeSurvey.js';
import { guardedNames } from './outside.js';
import type { ResolverPlan } from './nodeResolvers.js';
import type { PoolNode } from './subscriptions.js';

export interface Listener { profile: string; selector: string; port: number }
interface Frame { control: number; secret: string; listeners: Listener[]; survey: number[]; dns?: ResolverPlan['dns']; plan?: RoadPlan }

/** JSON that the core can read, which takes it for YAML: some characters may stand there only as their number, or it refuses the whole, or takes them for the end of a line. */
const written = (config: unknown): string => JSON.stringify(config).replace(/[\x7f-\x9f\u2028\u2029\ufeff\ufffe\uffff]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

/**
 * What the core is told: one port on this computer for each profile, a choice behind it that begins with REJECT, so that
 * a request cannot leave through a node nobody chose, and a rule that nothing else gets out.
 */
export function coreConfig({ control, secret, listeners, survey, dns, plan }: Frame) {
  const doors = [...listeners.map(({ profile, port }) => ({ name: `wm-${profile}`, port })), ...survey.map((port, index) => ({ name: surveyName(index), port }))];
  const frame = { 'allow-lan': false, 'external-controller': `127.0.0.1:${control}`, secret, mode: 'rule', 'log-level': 'silent', 'geo-auto-update': false, profile: { 'store-selected': false }, rules: ['MATCH,REJECT'] };
  const base = { ...frame, listeners: doors.map(({ name, port }) => ({ name, type: 'http', listen: '127.0.0.1', port, proxy: name })) };
  const groups = (ids: string[]) => doors.map(({ name }) => ({ name, type: 'select', proxies: ['REJECT', ...ids] }));
  return {
    /** Where the profiles are to find it. */
    ports: listeners.map(({ port }) => port),
    /** The core starts without any node: their passwords go to it over its loopback API and never into a file (#113). */
    bare: () => written({ ...base, 'proxy-groups': groups([]) }),
    full: (nodes: PoolNode[]) => {
      const names = guardedNames(nodes, dns);
      const direct = listeners.some(l => l.selector === 'none');
      if (plan && (!plan.legacy || direct)) {
        const routed = plan.forProfile();
        const entries = routed.length ? routed : listeners.map(l => ({ name: 'wm-' + l.profile, port: l.port, road: plan.road(l.profile) }));
        const all = [...entries, ...survey.map((port, i) => ({ port, name: surveyName(i), road: plan.road() }))];
        const proxies: object[] = [];
        const ids = new Map<string, string[]>();
        for (const road of plan.roads) {
          if (road.unavailable) continue;
          const hop = firstProxy(road, plan.settings, nodes);
          if (road.firstHop && !hop) continue;
          if (hop) proxies.push(hop);
          const via = nodes.map(node => variant(node, road));
          const variants: Array<{ name: string }> = [...via];
          // A DIRECT outbound ignores dialer-proxy in v1.19.34. Without a last node the hop itself is the outbound.
          if (direct) variants.push(hop ? { ...hop, name: road.tag + ownLine.id } : variant(ownLine, road));
          proxies.push(...variants);
          ids.set(road.underlay, variants.map(v => v.name));
        }
        const selected = all.map(({ name, road }) => ({ name, type: 'select', proxies: ['REJECT', ...ids.get(road.underlay) ?? []] }));
        const inbound = all.map(({ name, port }) => ({ name, type: 'http', listen: '127.0.0.1', port, proxy: name }));
        return written({ ...base, listeners: inbound, ...(names ? { dns: names } : {}), proxies, 'proxy-groups': selected });
      }
      return written({ ...base, ...(names ? { dns: names } : {}), proxies: nodes.map(node => node.proxy), 'proxy-groups': groups(nodes.map(node => node.id)) });
    },
    /**
     * A question about nodes, and nothing the core would take: it reads them in their order, and the last one has no type.
     * So it names that one when the others are good, and else the first it will not have.
     */
    question: (nodes: PoolNode[]) => written({ ...frame, proxies: [...nodes.map(node => node.proxy), { name: 'end' }] })
  };
}

/** What became of a config. `stop`: the proxy it was refused for, where the core says which. Neither: no answer came in time, and what the core has now is anybody's guess. */
export interface Verdict { taken: boolean; refused: boolean; stop?: number }

/** A thousand nodes take the core half a second on a good day, and it answers when it is through with them. */
const patienceFor = (nodes: number) => 7000 + 5 * nodes;

/** Hands the core a config of so many nodes. `proxy 3: ss … unknown method` is how it names the one it stops at. */
export async function tell(core: Core, payload: string, nodes: number): Promise<Verdict> {
  const answer = await core.request('/configs?force=true', { payload }, 'PUT', patienceFor(nodes)).catch(() => undefined);
  if (!answer || answer.ok) return { taken: Boolean(answer), refused: false };
  const { message } = await answer.json().catch(() => undefined) as { message?: unknown } | undefined ?? {};
  const stop = typeof message === 'string' ? /^proxy (\d+):/.exec(message)?.[1] : undefined;
  return { taken: false, refused: true, ...(stop === undefined ? {} : { stop: Number(stop) }) };
}

/**
 * Which of these nodes the core will have (#320); undefined when it cannot be asked. No question changes what it runs
 * with. One costs as much as it holds, so the next is as long as the last one got, twice as long after one without a
 * fault, and half as long where the core only says that something is wrong. All of them together hold a few times the
 * nodes there are, however many of those are bad.
 */
export async function usableNodes(core: Core, nodes: PoolNode[], question: (nodes: PoolNode[]) => string): Promise<PoolNode[] | undefined> {
  // Refused whatever it is asked: then it is not about a node.
  if ((await tell(core, question([]), 0)).stop !== 0) return undefined;
  const good: PoolNode[] = [];
  for (let at = 0, size = nodes.length; at < nodes.length;) {
    const some = nodes.slice(at, at + size), { refused, stop } = await tell(core, question(some), some.length);
    if (stop === undefined && some.length > 1) { size = Math.ceil(some.length / 2); continue; }
    if (stop === undefined && !refused) return undefined;
    // It read as far as here. Without a word about which one it is, it is the only one that was asked about.
    const read = stop ?? 0;
    good.push(...some.slice(0, read));
    at += Math.min(read + 1, some.length);
    size = read === some.length ? size * 2 : read + 1;
  }
  return good;
}
