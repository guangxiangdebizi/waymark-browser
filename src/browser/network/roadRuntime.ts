import type { Core } from './mihomo.js';
import type { NetworkOptions } from '../../core/networkSettings.js';
import type { RoadPath, RoadPlan } from './roads.js';
import { ownLine } from './roads.js';
import { host as computer } from '../../platform.js';
import type { PoolNode } from './subscriptions.js';
import type { PoolDependencies } from './poolTypes.js';
import { PoolIngress, type Forward, type Purpose } from './poolIngress.js';
import { dayClock, RoadUsage } from './roadUsage.js';

interface Selected { core: Core; plan: RoadPlan; node: PoolNode }
const stale = 5 * 60000;
/** A check that failed says less: the line may have been gone for just that moment. */
const failedFor = 5000;

export class RoadRuntime {
  readonly ingress: PoolIngress;
  readonly usage: RoadUsage;
  private readonly last = new Map<string, ReturnType<RoadPlan['path']>>();

  constructor(root: string, private readonly selected: (profile: string) => Selected | undefined,
    limit: () => number | undefined, private readonly log: PoolDependencies['log'], timezone?: string,
    options: Pick<NetworkOptions, 'ingressHeaderBytes' | 'ingressHandshakeMs'> = {}) {
    this.ingress = new PoolIngress((...args) => this.forward(...args), limit, options.ingressHeaderBytes, options.ingressHandshakeMs);
    this.usage = new RoadUsage(root, dayClock(timezone));
  }

  path(profile: string, plan: RoadPlan): RoadPath {
    const node = this.selected(profile)?.node;
    const waiting = !!node && plan.health(profile).of(node.id)?.delay === null;
    const path = this.last.get(profile) ?? plan.path(profile);
    return waiting && !path.held ? { ...path, waiting: true, held: 'node' } : path;
  }
  reset(profile?: string) {
    if (profile) this.last.delete(profile); else this.last.clear();
    this.ingress.reset(profile);
  }

  private async forward(profile: string, purpose: Purpose, host: string): Promise<Forward | undefined> {
    const selected = this.selected(profile);
    if (!selected) return;
    const { plan, core, node } = selected;
    const choice = plan.choice(profile, purpose, host);
    const current = () => {
      const now = this.selected(profile);
      return now?.plan === plan && now.core === core && now.node.id === node.id;
    };
    const limited = (underlay: string) => this.log?.({ action: 'network.road_limit', status: 'warning', detail: { profile, underlay, rule: choice.rule ?? 0 } });
    for (const underlay of [choice.underlay, ...choice.next]) {
      if (!current() || underlay === 'block') return;
      const door = plan.forProfile(profile).find(d => d.road.underlay === underlay);
      if (!door || door.road.unavailable) continue;
      const limit = choice.underlay === underlay ? choice.limit : undefined;
      if (limit && this.usage.spent(underlay, choice.key) >= limit.bytesPerDay) {
        limited(underlay);
        if (limit.then === 'stop') return;
        continue;
      }
      const health = plan.byRoad.get(underlay)!;
      if (plan.settings.rules?.length && (node !== ownLine || choice.next.length)) {
        const seen = health.of(node.id);
        if (!seen || computer.uptimeMs() - seen.at > (seen.delay === null ? failedFor : stale)) await health.measure([node], core);
        if (!health.fastest([node]).length || !current()) continue;
      }
      const { adapter, firstHop, virtual } = door.road;
      const path = { underlay, adapter, firstHop, virtual, rule: choice.rule, name: choice.name, waiting: undefined };
      if (underlay !== choice.underlay && this.last.get(profile)?.underlay !== underlay) {
        this.log?.({ action: 'network.road_fallback', status: 'info', detail: { profile, underlay, rule: choice.rule ?? 0 } });
      }
      this.last.set(profile, path);
      const bill = this.usage.meter(underlay, choice.key, limit?.bytesPerDay, () => limited(underlay));
      return { port: door.port, charge: (direction, amount) => current() && bill(direction, amount) };
    }
    return;
  }
}

/** A profile whose main road is down may still reach the same node via an allowed fallback. */
export async function fallbackNode(plan: RoadPlan, core: Core, profile: string, choices: PoolNode[]) {
  for (const key of plan.alternatives(profile)) {
    const health = plan.byRoad.get(key);
    if (!health) continue;
    const found = () => health.fastest(choices, computer.uptimeMs() - stale)[0];
    await health.until(health.likely(choices), core, () => !!found());
    if (found()) return found();
  }
}
