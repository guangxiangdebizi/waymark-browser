import { feedKey, type NetworkOptions } from '../../core/networkSettings.js';
import { nodeOf, type PoolNode } from './subscriptions.js';

/** Keeps the last good nodes for a start without the provider. They hold the nodes' passwords, so runtime.ts seals them. */
export interface NodeCache { read(): string | undefined; write(nodes: string): void }

/**
 * The nodes the core had last, for a start before anything was read. Those of lists for everybody are kept apart from the
 * person's own, so that an older Waymark does not take them for a subscription's. A cache that is left out keeps nothing.
 */
export class NodeStore {
  constructor(private readonly own?: NodeCache, private readonly theirs?: NodeCache) {}

  /** Throws where the person's own nodes could not be kept. */
  keep(nodes: PoolNode[], { publicLists }: NetworkOptions): void {
    const text = (kept: PoolNode[]) => JSON.stringify(kept.map(node => ({ ...node.proxy, name: node.base ?? node.name, region: node.region, ...(node.feed ? { feed: node.feed } : {}) })));
    if (publicLists?.length) try { this.theirs?.write(text(nodes.filter(node => node.shared))); } catch { /* they are read again at the next start */ }
    this.own?.write(text(nodes.filter(node => !node.shared)));
  }

  /** Each node still tagged with its feed, so an approved resolver mapping survives an offline restart. */
  read({ subscriptions, publicLists = [], nodeRegions }: NetworkOptions): PoolNode[] {
    const items = (cache: NodeCache | undefined, urls: string[]): unknown[] => {
      if (!urls.length) return [];
      try { const kept: unknown = JSON.parse(cache?.read() ?? ''); return Array.isArray(kept) ? kept : []; } catch { return []; }
    };
    const lists = publicLists.map(({ url }) => url), feeds = new Set([...subscriptions, ...lists].map(feedKey)), feedOf = (item: unknown) => (item as { feed?: unknown } | null)?.feed;
    return [...items(this.own, subscriptions), ...items(this.theirs, lists).filter(item => feeds.has(String(feedOf(item))))].flatMap(item => {
      const node = nodeOf(item, nodeRegions), feed = feedOf(item);
      return !node ? [] : typeof feed === 'string' && feeds.has(feed) ? [{ ...node, feed }] : [node];
    });
  }
}
