import type { Core } from './mihomo.js';
import type { PoolNode } from './subscriptions.js';
import { host as computer } from '../../platform.js';

import { ProbeGate, RoadControl } from './healthJobs.js';

/** How long each node took to answer its last check. */
export class NodeHealth {
  /** `turn`: which answer of all this one was. */
  private readonly delays = new Map<string, { delay: number | null; at: number; turn: number }>();
  private readonly waiting = new Set<() => void>();
  private readonly asking = new Map<string, { core: Core; answered: Promise<void> }>();
  private readonly query: URLSearchParams;
  /** The nodes of the pool, once somebody said which they are. */
  private known?: ReadonlySet<string>;
  private turns = 0;
  private readonly control: RoadControl;
  /** `over`: the core that is asked is no longer the one in use. */
  constructor(url = 'https://cp.cloudflare.com/generate_204', private readonly over: (core: Core) => boolean = () => false, readonly gate = new ProbeGate(), private readonly tag = '') {
    this.query = new URLSearchParams({ url, timeout: '4000', expected: '204' });
    this.control = new RoadControl(gate);
  }

  /** `delay` is null after a check the node did not answer. `at` is of the clock that nobody sets (uptimeMs in platform.ts). */
  of(id: string): { delay: number | null; at: number } | undefined { return this.delays.get(id); }

  // A host clock can return the same value across two rounds. Order answers by completion, not by age.
  checkpoint(): number { return this.turns; }
  answeredAfter(nodes: PoolNode[], turn: number): PoolNode[] {
    return nodes.filter(node => (this.delays.get(node.id)?.turn ?? 0) > turn);
  }

  /** The nodes that answered their last check, fastest first; with `since`, only of checks from then on. */
  fastest(nodes: PoolNode[], since = 0): PoolNode[] {
    const delay = (node: PoolNode) => { const seen = this.delays.get(node.id); return seen && seen.at >= since ? seen.delay ?? Infinity : Infinity; };
    return nodes.filter(node => Number.isFinite(delay(node))).sort((a, b) => delay(a) - delay(b));
  }

  /** The order to ask in, for whoever needs one that answers: those that did last time, then those nobody has asked. */
  likely(nodes: PoolNode[]): PoolNode[] {
    const first = new Set([...this.fastest(nodes), ...nodes.filter(node => !this.delays.has(node.id))]);
    return [...first, ...nodes.filter(node => !first.has(node))];
  }

  /** Forgets the nodes that are no longer in the pool: lists for everybody have others every day. */
  keep(nodes: PoolNode[]): void {
    this.known = new Set(nodes.map(node => node.id));
    for (const id of [...this.delays.keys()]) if (!this.known.has(id)) this.delays.delete(id);
  }

  /**
   * Asks nodes in their order, as long as it is `wanted`. A node is never asked twice at the same time: what somebody else
   * is asking, or has asked since this began, counts here too. And nobody stands in line behind anybody's dead nodes.
   */
  async measure(nodes: PoolNode[], core: Core, wanted: () => boolean = () => true, answered?: (id: string) => void): Promise<void> {
    const from = this.turns;
    let index = 0, active = 0;
    // Queue one window, not the entire list, so that a new profile can still get a slot.
    await new Promise<void>((resolve, reject) => {
      const next = () => {
        while (index < nodes.length && active < this.gate.concurrency && wanted() && !this.over(core)) {
          const { id } = nodes[index++];
          if ((this.delays.get(id)?.turn ?? 0) > from) { answered?.(id); continue; }
          active++;
          this.ask(id, core, nodes.length >= 2 * this.gate.concurrency).then(() => {
            if ((this.delays.get(id)?.turn ?? 0) > from) answered?.(id);
            active--;
            next();
          }).catch(reject);
        }
        if (!active) resolve();
      };
      next();
    });
  }

  /** The same, only until there is enough, which is looked at after each answer. */
  async until(nodes: PoolNode[], core: Core, enough: () => boolean): Promise<void> {
    if (enough()) return;
    let over = false, look = () => {};
    const shown = new Promise<void>(resolve => { look = () => { if (!over && enough()) resolve(); }; });
    this.waiting.add(look);
    try { await Promise.race([this.measure(nodes, core, () => !over), shown]); } finally { over = true; this.waiting.delete(look); }
  }

  private ask(id: string, core: Core, scan: boolean): Promise<void> {
    const going = this.asking.get(id);
    if (going?.core === core) return going.answered;
    const mine = { core, answered: this.gate.run(() => this.check(id, core, scan)).finally(() => { if (this.asking.get(id) === mine) this.asking.delete(id); }) };
    this.asking.set(id, mine);
    return mine.answered;
  }

  private async check(id: string, core: Core, scan: boolean): Promise<void> {
    const gone = () => this.over(core) || this.known?.has(id) === false;
    if (gone()) return;
    const read = async (key: string) => {
      const response = await core.request(`/proxies/${this.tag}${key}/delay?${this.query}`).catch(() => undefined);
      const delay = response?.ok ? (await response.json().catch(() => ({})) as { delay?: unknown }).delay : undefined;
      return typeof delay === 'number' && Number.isFinite(delay) ? delay : null;
    };
    const delay = await read(id);
    // Of a core that has ended meanwhile no answer comes, and that says nothing about the node.
    if (!gone()) this.delays.set(id, { delay, at: computer.uptimeMs(), turn: ++this.turns });
    for (const look of [...this.waiting]) look();
    if (scan && !gone()) await this.control.sample(id, delay, read);
  }
}
