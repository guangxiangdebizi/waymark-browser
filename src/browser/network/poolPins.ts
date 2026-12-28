import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite } from './mihomo.js';
import { nameKey, type PoolNode } from './subscriptions.js';

/** The selector is a digest. The name key recovers a subscription node after an address change. */
interface Pin { selector: string; id: string; region?: string; key?: string; shared?: true; pending?: true }
export const selectorKey = (selector: string) => createHash('sha256').update(selector).digest('hex');
export const CLOSED = 'REJECT';
export const RESTED = Promise.resolve();

/** The pin reserves a node synchronously; only a successful selection admits this choice to later failover. */
export class PoolPins {
  readonly byProfile: Record<string, Pin> = Object.create(null);
  readonly admitted: Set<string>;
  readonly denied = new Map<string, string>();
  private readonly file: string;
  private saving = Promise.resolve();

  constructor(root: string, private readonly selectors: ReadonlyMap<string, string>, private readonly resting: Map<string, Promise<void>>) {
    this.file = join(root, 'assignments.json');
    // A configuration predating admission records must continue to work after an upgrade.
    this.admitted = new Set(selectors.keys());
  }

  forget(profile: string) {
    this.admitted.delete(profile);
    this.denied.delete(profile);
    delete this.byProfile[profile];
  }

  capture(profile: string) {
    const pin = this.byProfile[profile], admitted = this.admitted.has(profile), denied = this.denied.get(profile);
    return () => {
      this.forget(profile);
      if (pin) this.byProfile[profile] = pin;
      if (admitted) this.admitted.add(profile);
      if (denied) this.denied.set(profile, denied);
    };
  }

  async take(profile: string, selector: string, node: PoolNode, region: string | undefined, select: () => Promise<boolean>) {
    const before = this.byProfile[profile];
    const pin = this.byProfile[profile] = { selector: selectorKey(selector), id: node.id, ...(region ? { region } : {}), key: nameKey(node.name), ...(node.shared ? { shared: true as const } : {}) };
    let accepted = false;
    try {
      if (!await select() || this.byProfile[profile] !== pin) return false;
      this.admitted.add(profile);
      accepted = true;
      return true;
    } finally {
      if (!accepted && this.byProfile[profile] === pin) {
        if (before) this.byProfile[profile] = before; else delete this.byProfile[profile];
      }
    }
  }

  async load(anonymous: (profile: string) => boolean) {
    let kept: Record<string, Pin | undefined>;
    try { kept = JSON.parse(await readFile(this.file, 'utf8')) ?? {}; } catch { return; }
    for (const [profile, selector] of this.selectors) {
      const pin = kept[profile];
      if (pin?.selector !== selectorKey(selector)) continue;
      if (pin.pending) this.admitted.delete(profile);
      if (this.resting.has(profile)) continue;
      if (pin.id === CLOSED && anonymous(profile)) this.resting.set(profile, RESTED);
      else if (!pin.pending && /^node-[a-f0-9]{24}$/.test(pin.id) && !(pin.shared && !anonymous(profile))) this.byProfile[profile] = pin;
    }
  }

  save() {
    const saved = this.saving.then(() => {
      const pins: Record<string, Pin> = Object.assign(Object.create(null), this.byProfile);
      for (const [profile, selector] of this.selectors) {
        const asleep = this.resting.has(profile), pending = selector !== 'none' && !this.admitted.has(profile);
        if (asleep || pending) pins[profile] = { selector: selectorKey(selector), id: asleep ? CLOSED : 'PENDING', ...(pending ? { pending: true } : {}) };
      }
      return atomicWrite(this.file, JSON.stringify(pins));
    });
    this.saving = saved.catch(() => undefined);
    return saved;
  }

  settled() { return this.saving; }
}
