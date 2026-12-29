import { createHash } from 'node:crypto';
import { feedKey } from './nodeResolvers.js';
import type { NetworkOptions } from '../../core/networkSettings.js';
import { NodeStore } from './nodeStore.js';
import type { NodeView, PoolDependencies, PoolEvent } from './poolTypes.js';
import { distinctNodes, ownNodes, type PoolNode } from './subscriptions.js';
import { withoutIntruders } from './outside.js';
import type { FeedBook } from './feedBook.js';
import type { Core } from './mihomo.js';
import { tell, usableNodes, type coreConfig } from './poolConfig.js';
import type { RoadPlan } from './roads.js';
import type { HealthJobs } from './healthJobs.js';
import { host as computer } from '../../platform.js';

const textOf = ({ proxy }: PoolNode) => JSON.stringify(proxy);
/** One word for what strangers have written, the same until any of them changes something. Empty where there is nothing of theirs. */
function theirsIn(nodes: PoolNode[]): string {
  const texts = nodes.filter(node => node.shared).map(textOf);
  return texts.length ? createHash('sha256').update(texts.join('\n')).digest('hex') : '';
}

/** Membership, persistence and rejection of nodes. Selection and listener lifecycle belong to the pool. */
export class PoolCatalog {
  private readonly kept: NodeStore;
  private unkept = false;
  /** Nodes the core will not have, as it was given them (#320). One that is changed is tried again. */
  private refused = new Set<string>();
  /** The lists for everybody that the core could not live with (theirsIn). They are left out until one of them changes, or for a while where the core did not say why. */
  private apart = { lists: '', until: 0 };
  /** When the core last ended by itself, and with which lists. */
  private ended = { lists: '', at: 0 };
  private dropped: (node: PoolNode) => boolean = () => false;

  constructor(private settings: NetworkOptions, private readonly deps: PoolDependencies, private readonly feeds: FeedBook,
    private readonly log: (action: string, detail: PoolEvent['detail'], status: PoolEvent['status']) => void) {
    this.kept = new NodeStore(deps.cache, deps.lists);
  }

  configure(settings: NetworkOptions, known: Set<string>, refresh: boolean) {
    this.settings = settings;
    if (refresh) this.apart = { lists: '', until: 0 };
    this.dropped = node => node.feed !== undefined && !known.has(node.feed);
  }

  crashed(nodes: PoolNode[], refreshMs: number) {
    // Twice within the time between two readings, with the same lists of strangers in it: each time cuts the accounts off, so they go on without them.
    const lists = theirsIn(nodes), { ended } = this;
    if (lists && ended.lists === lists && computer.uptimeMs() - ended.at < refreshMs) this.setApart(nodes, refreshMs);
    this.ended = { lists, at: computer.uptimeMs() };
  }

  nodes(applied: PoolNode[], sources: string[], refreshMs: number): PoolNode[] {
    const { nodes = [], nodeRegions, publicLists = [] } = this.settings, lists = new Set(publicLists.map(({ url }) => feedKey(url)));
    const own = nodes.flatMap(text => ownNodes(text, nodeRegions));
    const cached = (applied.length ? applied : this.kept.read(this.settings)).filter(node => !this.dropped(node) && (node.feed !== undefined || !own.length));
    // A feed that could not be read this time keeps the nodes it had, and one of whose lists some did not come has them beside the new ones (#359).
    const feeds = sources.flatMap(url => { const feed = feedKey(url), read = this.feeds.nodes(url); return read && !this.feeds.short(url, refreshMs) ? read : [...read ?? [], ...cached.filter(node => node.feed === feed)]; });
    // Whom a node serves goes by where its address is in the settings now, whatever a cache says.
    const marked = [...own, ...feeds.length || own.length ? feeds : cached].map(({ shared: _before, ...node }): PoolNode => node.feed !== undefined && lists.has(node.feed) ? { ...node, shared: true } : node);
    const all = distinctNodes(withoutIntruders(marked)), good = this.refused.size ? all.filter(node => !this.refused.has(textOf(node))) : all;
    if (good.length < all.length) this.refused = new Set(all.map(textOf).filter(text => this.refused.has(text)));
    const mine = computer.uptimeMs() < this.apart.until ? good.filter(node => !node.shared) : [];
    return mine.length && theirsIn(good) === this.apart.lists ? mine : good;
  }

  async load(core: Core, config: ReturnType<typeof coreConfig>, nodes: PoolNode[], refreshMs: number) {
    let left = nodes, verdict = await tell(core, config.full(nodes), nodes.length);
    if (verdict.refused) {
      left = await usableNodes(core, nodes, config.question) ?? nodes;
      if (left.length < nodes.length) {
        const good = new Set(left), bad = nodes.filter(node => !good.has(node));
        for (const node of bad) this.refused.add(textOf(node));
        this.tellRefused(bad);
        if (left.length) verdict = await tell(core, config.full(left), left.length);
      }
    }
    if (verdict.taken) return { taken: left, refused: false };
    const own = left.filter(node => !node.shared), strangers = own.length > 0 && own.length < left.length;
    if (strangers && verdict.refused) {
      verdict = await tell(core, config.full(own), own.length);
      if (verdict.taken) { this.setApart(left); return { taken: own, refused: false }; }
    }
    if (strangers && !verdict.refused) this.setApart(left, refreshMs);
    return { taken: undefined, refused: verdict.refused };
  }

  /** Leaves out what strangers wrote until they write something else, where the person has nodes of their own. */
  private setApart(nodes: PoolNode[], forMs = Infinity): void {
    if (!nodes.some(node => !node.shared)) return;
    this.apart = { lists: theirsIn(nodes), until: computer.uptimeMs() + forMs };
    this.tellRefused(nodes.filter(node => node.shared));
  }

  private tellRefused(nodes: PoolNode[]): void {
    const counts = new Map<string, number>();
    for (const { feed = '' } of nodes) counts.set(feed, (counts.get(feed) ?? 0) + 1);
    for (const [feed, count] of counts) {
      const subscription = this.settings.subscriptions.findIndex(url => feedKey(url) === feed) + 1, publicList = (this.settings.publicLists ?? []).findIndex(({ url }) => feedKey(url) === feed) + 1;
      this.log('network.node_refused', { nodes: count, ...(subscription ? { subscription } : publicList ? { publicList } : {}) }, 'warning');
    }
  }

  keep(nodes: PoolNode[]): void {
    try { this.kept.keep(nodes, this.settings); }
    catch {
      if (!this.unkept) this.log('network.nodes_not_kept', { hint: 'docs/secret-store.md' }, 'warning');
      this.unkept = true;
    }
  }

  view(applied: PoolNode[], routes: RoadPlan, jobs: HealthJobs, active: Map<string, string>, profile?: string): NodeView[] {
    const feeds = new Map(this.settings.subscriptions.map((url, index) => [feedKey(url), index + 1])), lists = new Map(this.settings.publicLists?.map(({ url }, index) => [feedKey(url), index + 1]));
    const users = new Map<string, string[]>();
    for (const [profile, id] of active) users.set(id, [...users.get(id) ?? [], profile]);
    const health = routes.health(profile), tested = jobs.road === routes.road(profile).underlay;
    return applied.map(node => {
      const { id, name, feed = '', proxy } = node, seen = health.of(id), subscription = node.shared ? undefined : feeds.get(feed), publicList = node.shared && lists.get(feed);
      const region = this.deps.exits?.of(node.id)?.country ?? node.region, measured = this.deps.exits?.of(id)?.country;
      return { id, name, type: String(proxy.type), ...(region ? { region } : {}), ...(measured ? { measured: true as const } : {}), ...(measured && node.region && node.region !== measured ? { label: node.region } : {}),
        ...(proxy['skip-cert-verify'] ? { certificate: 'unchecked' as const } : node.asksUnchecked ? { certificate: 'refused' as const } : {}),
        ...(subscription ? { subscription } : {}), ...(publicList ? { publicList } : {}),
        ...(tested ? { freshness: jobs.freshness(id, !!seen) } : {}),
        ...(seen ? { delay: seen.delay, checkedAt: new Date(Date.now() - (computer.uptimeMs() - seen.at)).toISOString() } : {}), usedBy: users.get(id) ?? [] };
    });
  }
}
