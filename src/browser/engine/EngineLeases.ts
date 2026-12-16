import type { BrowserContext, Page } from 'playwright-core';
import type { HygieneSettings } from '../../core/options.js';
import { WaymarkError } from '../../errors.js';

interface Lease<T> {
  ready: Promise<T>;
  active?: T;
  opening: number;
  timer?: NodeJS.Timeout;
}

/** A key owns a browser folder through process exit, not merely through CDP disconnection. */
export class EngineLeases<T extends { context: BrowserContext; close(): Promise<void> }> {
  private readonly leases = new Map<string, Lease<T>>();
  private readonly closing = new Map<string, Promise<void>>();
  private readonly idle = new Set<string>();

  constructor(private readonly settings: () => HygieneSettings) {}

  get(key: string) { return this.leases.get(key)?.active; }
  *active() { for (const lease of this.leases.values()) if (lease.active) yield lease.active; }

  async open(key: string, launch: () => Promise<T>, page: (instance: T) => Promise<Page>): Promise<Page> {
    let lease = this.leases.get(key);
    if (!lease) {
      const cap = this.settings().maxConcurrentExternalBrowsers;
      let barrier = this.closing.get(key);
      if (cap > 0 && this.leases.size >= cap) {
        const oldest = this.idle.values().next().value;
        if (!oldest) throw new WaymarkError('ENGINE_BUSY', 'All external browsers are busy. Close an idle profile or raise maxConcurrentExternalBrowsers.');
        barrier = Promise.all([barrier, this.release(oldest)]).then(() => undefined);
      }
      // Reserve synchronously before any await: parallel opens share the same launch.
      lease = { ready: Promise.resolve(barrier).then(launch), opening: 0 };
      this.leases.set(key, lease);
      const reserved = lease;
      reserved.ready.then(inst => this.track(key, reserved, inst), () => {
        if (this.leases.get(key) === reserved) this.leases.delete(key);
      });
    }
    this.busy(key, lease);
    lease.opening++;
    try { return await page(await lease.ready); }
    finally {
      lease.opening--;
      this.checkIdle(key, lease);
    }
  }

  private track(key: string, lease: Lease<T>, inst: T) {
    if (this.leases.get(key) !== lease) return;
    lease.active = inst;
    const disconnected = () => {
      if (this.leases.get(key) === lease) void this.release(key).catch(() => undefined);
    };
    inst.context.once('close', disconnected);
    inst.context.browser()?.once('disconnected', disconnected);
    const track = (p: Page) => {
      if (this.leases.get(key) !== lease) return;
      this.busy(key, lease);
      p.once('close', () => this.checkIdle(key, lease));
    };
    inst.context.on('page', track);
    inst.context.pages().forEach(track);
  }

  private busy(key: string, lease: Lease<T>) {
    this.idle.delete(key);
    clearTimeout(lease.timer);
  }

  private checkIdle(key: string, lease: Lease<T>) {
    if (this.leases.get(key) !== lease || lease.opening || !lease.active || this.idle.has(key)) return;
    if (lease.active.context.pages().some(p => !p.isClosed())) return;
    this.idle.add(key);
    const stop = () => {
      if (this.leases.get(key) === lease && this.idle.has(key)) void this.release(key).catch(() => undefined);
    };
    const ttl = this.settings().externalBrowserIdleMs;
    if (ttl > 0) lease.timer = setTimeout(stop, ttl).unref();
    else stop();
  }

  private release(key: string): Promise<void> {
    const lease = this.leases.get(key);
    if (!lease) return this.closing.get(key) ?? Promise.resolve();
    this.busy(key, lease);
    this.leases.delete(key);
    const done = lease.ready.then(inst => inst.close(), () => undefined).finally(() => {
      if (this.closing.get(key) === done) this.closing.delete(key);
    });
    this.closing.set(key, done);
    return done;
  }

  async closeProfile(profile?: string) {
    const keys = new Set([...this.leases.keys(), ...this.closing.keys()]);
    await Promise.all([...keys].filter(key => profile === undefined || key.startsWith(profile + ':')).map(key => this.release(key)));
  }
}
