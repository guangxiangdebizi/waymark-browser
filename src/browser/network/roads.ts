import type { Adapters } from '../../core/platform/HostPlatform.js';
import type { NetworkOptions } from '../../core/networkSettings.js';
import { decide, type Policy } from '../../core/roadPolicy.js';
import { ownLoopbackPort } from '../../core/auth/loopbackGuard.js';
import { host as computer } from '../../platform.js';
import { loopbackPorts } from './mihomo.js';
import type { Core } from './mihomo.js';
import type { ProbeGate } from './healthJobs.js';
import { NodeHealth } from './nodeHealth.js';
import type { PoolDependencies } from './poolTypes.js';
import type { PoolNode } from './subscriptions.js';

export interface Road {
  underlay: string;
  adapter?: string;
  unavailable?: boolean;
  tag: string;
  firstHop?: string;
  virtual?: boolean;
}

/** The road an account is on. `held` says what it waits for: a rule that lets nothing out, an adapter that is not there, or a node that answers. */
export interface RoadPath {
  underlay: string;
  adapter?: string;
  firstHop?: string;
  virtual?: boolean;
  rule?: number;
  name?: string;
  waiting?: boolean;
  held?: 'rule' | 'adapter' | 'node';
}

/** An internal outbound, never offered by the catalogue or persisted as a node. */
export const ownLine: PoolNode = { id: 'own-line', name: '', proxy: { type: 'direct', name: 'own-line' } };

export const roadOf = (settings: NetworkOptions, profile?: string) =>
  (profile && Object.hasOwn(settings.profileUnderlays ?? {}, profile) ? settings.profileUnderlays![profile] : undefined) ?? settings.underlay ?? 'system';

export function roadsFor(settings: NetworkOptions, adapters: Adapters) {
  const rules = settings.rules?.filter(r => r.enabled !== false) ?? [];
  const names = [...new Set([roadOf(settings), ...Object.values(settings.profileUnderlays ?? {}), ...rules.flatMap(r => [r.underlay, ...r.fallback ?? []])])].filter(r => r !== 'block');
  return names.map((underlay, index): Road => {
    const tag = index ? 'r' + index + '-' : '';
    if (underlay === 'system') return { underlay, tag, adapter: adapters.system, virtual: adapters.virtual };
    if (underlay.startsWith('via:')) return { underlay, tag, firstHop: underlay.slice(4) };
    const adapter = underlay === 'direct' ? adapters.physical : underlay.slice('interface:'.length);
    return { underlay, tag, adapter, virtual: adapters.choices?.find(c => c.name === adapter)?.virtual, ...(!adapter || !adapters.interfaces.includes(adapter) ? { unavailable: true } : {}) };
  });
}

export function variant(node: PoolNode, road: Road) {
  return { ...node.proxy, name: road.tag + node.id,
    ...(road.firstHop ? { 'dialer-proxy': hopId(road) } : road.underlay !== 'system' ? { 'interface-name': road.adapter ?? 'waymark:missing' } : {}) };
}

export const hopId = (road: Road) => 'hop-' + road.tag + 'first';
export function firstProxy(road: Road, policy: Policy, nodes: PoolNode[]) {
  const hop = road.firstHop && policy.hops?.[road.firstHop];
  if (!hop) return;
  const name = hopId(road);
  if ('node' in hop) {
    const owned = nodes.filter(node => !node.shared && node.name === hop.node);
    if (owned.length === 1) return { ...owned[0].proxy, name };
    return;
  }
  return { name, type: hop.type, server: '127.0.0.1', port: hop.port };
}

interface Door { name: string; port: number; road: Road; profile: string; release?: () => void }

/** An immutable mapping while the core uses this configuration. The first variant keeps the survey and legacy IDs. */
export class RoadPlan {
  readonly roads: Road[];
  readonly signature: string;
  private doors: Door[] = [];
  private readonly anonymous?: (profile: string) => boolean;
  readonly byRoad = new Map<string, NodeHealth>();
  constructor(readonly settings: NetworkOptions, readonly adapters: Adapters, deps: PoolDependencies, gate: ProbeGate, over: (core: Core) => boolean) {
    this.roads = roadsFor(settings, adapters);
    this.anonymous = deps.anonymous;
    this.signature = JSON.stringify([this.roads, settings.profileUnderlays, settings.rules, settings.hops, adapters.virtual]);
    for (const road of this.roads) {
      this.byRoad.set(road.underlay, new NodeHealth(deps.healthUrl, core => !!road.unavailable || over(core), gate, road.tag));
    }
  }
  get legacy() { return this.roads.length === 1 && this.roads[0].underlay === 'system' && !this.settings.rules?.some(r => r.enabled !== false); }
  choice(profile: string, purpose: 'browser' | 'download' = 'browser', host?: string) {
    return decide(this.settings, { profile, purpose, host, anonymous: this.anonymous?.(profile), virtual: this.adapters.virtual });
  }
  road(profile?: string) {
    const key = profile && this.choice(profile).underlay;
    return this.roads.find(r => r.underlay === key) ?? this.roads[0];
  }
  /** One witness per suffix plus the unmatched host covers all host decisions, including shadowed rules. */
  alternatives(profile: string) {
    const keys = new Set<string>();
    const hosts = new Set([undefined, ...this.settings.rules?.flatMap(r => r.when?.domainSuffix ?? []) ?? []]);
    for (const purpose of ['browser', 'download'] as const) for (const host of hosts) {
      const match = this.choice(profile, purpose, host);
      for (const key of [match.underlay, ...match.next]) {
        if (key === 'block') break;
        keys.add(key);
      }
    }
    keys.delete(this.road(profile).underlay);
    return [...keys];
  }
  async allocate(listeners: { profile: string; port: number }[]) {
    const wanted = listeners.flatMap(({ profile, port }) => (this.settings.rules?.length ? this.roads : [this.road(profile)]).map(road => {
      const primary = road === this.road(profile);
      return { name: (primary ? 'wm-' : 'alt-' + this.roads.indexOf(road) + '-') + profile, profile, port: primary ? port : 0, road };
    }));
    const missing = wanted.filter(w => !w.port && !this.doors.some(d => d.name === w.name));
    const ports = missing.length ? await loopbackPorts(missing.length) : [];
    for (const d of this.doors) if (!wanted.some(w => w.name === d.name)) d.release?.();
    this.doors = wanted.map(w => {
      if (w.port) return w;
      const existing = this.doors.find(d => d.name === w.name);
      if (existing) return existing;
      const port = ports.shift()!;
      return { ...w, port, release: ownLoopbackPort(port) };
    });
  }
  forProfile(profile?: string) { return this.doors.filter(d => !profile || d.profile === profile); }
  async point(core: Core, profile: string, id: string) {
    const doors = this.forProfile(profile);
    const results = await Promise.all(doors.map(async ({ road, name }) => {
      const selected = id === 'REJECT' || road.unavailable ? 'REJECT' : road.tag + id;
      return (await core.request('/proxies/' + name, { name: selected }).catch(() => undefined))?.ok;
    }));
    if (results.every(Boolean)) return true;
    if (id !== 'REJECT') await this.point(core, profile, 'REJECT');
    return false;
  }
  dispose() { for (const d of this.doors) d.release?.(); this.doors = []; }
  health(profile?: string) { return this.byRoad.get(this.road(profile).underlay)!; }
  canResume(profile: string, node: string) {
    const roads = [this.road(profile).underlay, ...this.alternatives(profile)];
    return roads.some(key => {
      if (this.roads.find(road => road.underlay === key)?.unavailable) return false;
      return node === ownLine.id || typeof this.byRoad.get(key)?.of(node)?.delay === 'number';
    });
  }
  keep(nodes: PoolNode[]) { for (const health of this.byRoad.values()) health.keep(nodes); }
  path(profile: string): RoadPath {
    const { adapter, unavailable, firstHop, virtual } = this.road(profile);
    const { underlay, rule, name } = this.choice(profile);
    return { underlay, adapter, firstHop, virtual, rule, name, ...(underlay === 'block' ? { waiting: true, held: 'rule' } : unavailable ? { waiting: true, held: 'adapter' } : {}) };
  }
}

/**
 * Cache only the observation. Running pools reconcile at their health tick, including after network changes. A look that
 * fails is none: a busy computer lets the system's tool run out of time, and no road has changed by that.
 */
export class RouteWatch {
  private seen?: { at: number; result: Promise<Adapters> };
  private known: Adapters = { interfaces: [] };
  constructor(private readonly read?: () => Promise<Adapters>) {}
  snapshot(): Promise<Adapters> {
    if (!this.read) return Promise.resolve(this.known);
    if (!this.seen || computer.uptimeMs() - this.seen.at >= 15000) {
      this.seen = { at: computer.uptimeMs(), result: this.read().then(now => this.known = now, () => this.known) };
    }
    return this.seen.result;
  }
}

export function carrier(adapters: Adapters, roads: string[]) {
  const virtual = adapters.virtual && roads.includes('system');
  const message = !roads.length ? 'No active pool profiles.'
    : virtual ? 'System exits are carried by a virtual or VPN adapter on this computer: ' + adapters.system + '.'
    : 'Pool exits use ' + [...new Set(roads.map(r => r === 'direct' ? adapters.physical ?? 'no physical adapter' :
      r === 'system' ? adapters.system ?? 'the system route (adapter unknown)' : r.replace(/^interface:/, '')))].join(', ') + '.';
  return { carrier: message, ...(virtual ? { warning: message } : {}) };
}
