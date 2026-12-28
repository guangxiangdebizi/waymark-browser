import { AsyncResource } from 'node:async_hooks';
import type { BrowserContext, Page } from 'playwright-core';
import { callSignal, withCallSignal } from '../../core/callSignal.js';
import { timeLeft } from '../../core/deadline.js';
import type { HygieneSettings } from '../../core/options.js';
import { WaymarkError } from '../../errors.js';
import { EXIT_MS } from './ownedProcess.js';
import { callerGone, slotsBusy, type SlotHolder, type SlotUse } from './slotsBusy.js';

/** A call that stands in line for the browser of a lease. */
interface Waiter { come(): void; fail(error: unknown): void; still?(): void }

interface Lease<T> {
  readonly key: string;
  readonly ready: Promise<T>;
  /** There until its slot is: starts the browser, or gives the place in line up. */
  turn?: { start(): void; fail(error: unknown): void };
  readonly waiters: Set<Waiter>;
  /** Calls that wait for it or open a page in it, each with its own signal. */
  readonly callers: Set<{ signal?: AbortSignal }>;
  /** Aborted when all of them have gone. A browser that has not started by then does not. */
  readonly gone: AbortController;
  /** When its browser was started. */
  since: number;
  active?: T;
  timer?: NodeJS.Timeout;
  exit?: Promise<void>;
}

/** What a call that may have to wait for a slot brings along. */
export interface OpenOptions {
  /** Throws when the caller has no use for the browser any more. Asked when its turn comes, before anything starts. */
  still?(): void;
  /** Called when the call has to stand in line; what it returns is called when that is over, however it ends. */
  queued?(): () => void;
}

/** So that a call with a deadline of its own still hears who has the browsers. */
const ANSWER_MS = 100;
const POISON_ERROR = /Target crashed|Target closed|Browser closed|Browser has been closed|Session closed|Connection closed|Protocol error.*Target\.createTarget|timed out/i;

export interface LeasePoisonEvent {
  key: string;
  error: unknown;
  willRetry: boolean;
}

/**
 * A key owns a browser folder through process exit, not merely through CDP disconnection.
 *
 * With `maxConcurrentExternalBrowsers` set, every browser needs a slot. Who finds none stands in line (#223): first come,
 * first served, for `externalBrowserWaitMs` or as long as the call's own deadline allows. A browser without tabs gives its
 * slot to who waits instead of idling, and nothing is started for a call that has gone.
 */
export class EngineLeases<T extends { context: BrowserContext; browser?: { isConnected(): boolean }; close(): Promise<void> }> {
  private readonly leases = new Map<string, Lease<T>>();
  private readonly closing = new Map<string, Promise<void>>();
  private readonly occupied = new Set<Lease<T>>();
  private readonly failed = new Map<string, Lease<T>>();
  private readonly idle = new Set<string>();
  private readonly line = new Set<Lease<T>>();

  constructor(
    private readonly settings: () => HygieneSettings,
    private readonly exitWaitMs = EXIT_MS,
    private readonly onPoisoned?: (event: LeasePoisonEvent) => void,
    private readonly useOf?: (key: string) => SlotUse | undefined
  ) {}

  get(key: string) { return this.leases.get(key)?.active; }
  *active() { for (const lease of this.leases.values()) if (lease.active) yield lease.active; }

  async open(key: string, launch: () => Promise<T>, page: (instance: T) => Promise<Page>, options: OpenOptions = {}): Promise<Page> {
    return this.openAttempt(key, launch, page, options, this.waitUntil(), true);
  }

  /** One budget for all attempts of a call. Without a deadline of its own the answer comes before the client gives up. */
  private waitUntil(): number {
    const left = timeLeft();
    return Date.now() + (Number.isFinite(left) ? left - ANSWER_MS : this.settings().externalBrowserWaitMs);
  }

  /** An engine without a page of the caller's: one that was already open (#142). It runs, so it has its slot at once. */
  async hold(key: string, launch: () => Promise<T>): Promise<T> {
    const lease = this.acquireLease(key, launch);
    if (!this.closing.has(key)) lease.turn?.start();
    return await this.asCaller(lease, async () => { await this.inLine(lease, {}, this.waitUntil()); return await lease.ready; });
  }

  private acquireLease(key: string, launch: () => Promise<T>): Lease<T> {
    const known = this.leases.get(key);
    if (known) return known;
    const retried = this.failed.has(key) ? this.release(key) : undefined;
    const gone = new AbortController();
    // Its turn comes while another call closes a browser. The launch belongs to those who wait for it, not to that call.
    const start = AsyncResource.bind(async () => {
      if (gone.signal.aborted) throw callerGone(gone.signal);
      return await withCallSignal(gone.signal, launch);
    });
    let turn!: NonNullable<Lease<T>['turn']>;
    const ready = new Promise<void>((resolve, reject) => { turn = { start: resolve, fail: reject }; }).then(start);
    const lease: Lease<T> = { key, ready, waiters: new Set(), callers: new Set(), gone, since: Date.now() };
    const out = () => { this.line.delete(lease); lease.turn = undefined; };
    lease.turn = {
      start: () => { out(); lease.since = Date.now(); this.occupied.add(lease); turn.start(); for (const waiter of lease.waiters) waiter.come(); },
      fail: error => { out(); if (this.leases.get(key) === lease) this.leases.delete(key); turn.fail(error); for (const waiter of lease.waiters) waiter.fail(error); }
    };
    // Reserve synchronously before any await: parallel opens share the same launch.
    this.leases.set(key, lease);
    this.line.add(lease);
    ready.then(inst => this.track(key, lease, inst), () => {
      if (this.leases.get(key) === lease) this.leases.delete(key);
      if (this.occupied.delete(lease)) this.serve();
    });
    retried?.catch(error => lease.turn?.fail(error));
    return lease;
  }

  /** Whether anybody in line for it still wants it. Who does not leaves the line with the reason. */
  private wanted(lease: Lease<T>): boolean {
    for (const waiter of [...lease.waiters]) {
      try { waiter.still?.(); }
      catch (error) { lease.waiters.delete(waiter); waiter.fail(error); }
    }
    return lease.waiters.size > 0;
  }

  /** Gives the free slots to who waits, in order, and lets browsers without tabs go for the others. */
  private serve(): void {
    const cap = this.settings().maxConcurrentExternalBrowsers;
    for (const lease of [...this.line]) {
      if (cap > 0 && this.occupied.size >= cap) break;
      // The browser before it has its folder still; the next in line may go first.
      if (this.closing.has(lease.key) || this.failed.has(lease.key)) continue;
      if (this.wanted(lease)) lease.turn?.start();
    }
    if (!(cap > 0)) return;
    let short = this.line.size - this.leaving() - Math.max(0, cap - this.occupied.size);
    for (const key of [...this.idle]) if (short-- > 0) void this.release(key).catch(() => undefined);
  }

  private leaving(): number { return [...this.occupied].filter(({ exit }) => exit).length; }

  /** Waits until the browser of the lease has its slot. Every call waits by its own clock and leaves alone. */
  private async inLine(lease: Lease<T>, options: OpenOptions, until: number): Promise<void> {
    const signal = callSignal();
    if (signal?.aborted) throw callerGone(signal);
    if (!lease.turn) return;
    const from = Date.now(), still = options.still && AsyncResource.bind(options.still);
    let timer: NodeJS.Timeout | undefined, over: (() => void) | undefined, waiter!: Waiter;
    const abort = () => waiter.fail(callerGone(signal));
    try {
      await new Promise<void>((come, fail) => {
        waiter = { come, fail, still };
        lease.waiters.add(waiter);
        this.serve();
        if (!lease.turn) return;
        over = options.queued?.();
        signal?.addEventListener('abort', abort, { once: true });
        // A browser that is on its way out makes room for this one: that is waited for in any case, unless the call has less time.
        const next = this.closing.has(lease.key) || [...this.line].indexOf(lease) < this.leaving(), least = next && !Number.isFinite(timeLeft()) ? this.exitWaitMs : 0;
        timer = setTimeout(() => fail(this.busy(lease, Date.now() - from)), Math.max(until - from, least));
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      lease.waiters.delete(waiter);
      over?.();
    }
  }

  private busy(lease: Lease<T>, waitedMs: number): WaymarkError {
    const { maxConcurrentExternalBrowsers: cap, busyRetryAfterMs } = this.settings();
    const holders = [...this.occupied].map((slot): SlotHolder => ({
      key: slot.key, since: slot.since, state: slot.exit || this.failed.get(slot.key) === slot ? 'closing' : !slot.active ? 'starting' : this.idle.has(slot.key) ? 'idle' : 'open'
    }));
    const alone = !(cap > 0 && this.occupied.size >= cap);
    return slotsBusy({ key: lease.key, holders: alone ? holders.filter(({ key }) => key === lease.key) : holders, cap, folder: alone, waitedMs, waiting: this.line.size, retryAfterMs: busyRetryAfterMs }, this.useOf);
  }

  /** Runs `work` for one more caller of the lease. What nobody wants any more is not started. */
  private async asCaller<R>(lease: Lease<T>, work: () => Promise<R>): Promise<R> {
    const caller = { signal: callSignal() }, gone = () => { if ([...lease.callers].every(({ signal }) => signal?.aborted)) lease.gone.abort(); };
    lease.callers.add(caller);
    caller.signal?.addEventListener('abort', gone, { once: true });
    try { return await work(); }
    finally {
      caller.signal?.removeEventListener('abort', gone);
      lease.callers.delete(caller);
      if (!lease.callers.size) lease.turn?.fail(callerGone());
      this.checkIdle(lease.key, lease);
    }
  }

  private async openAttempt(key: string, launch: () => Promise<T>, page: (instance: T) => Promise<Page>, options: OpenOptions, until: number, allowRetry: boolean): Promise<Page> {
    const lease = this.acquireLease(key, launch);
    let inst: T | undefined;
    this.busyNow(key, lease);
    const ended = await this.asCaller(lease, async () => {
      try {
        await this.inLine(lease, options, until);
        inst = await lease.ready;
        return { page: await page(inst) };
      } catch (error) {
        if (inst && this.isPoisoned(inst, error)) return { error };
        // It joined a browser whose other callers had all gone just before.
        if (!inst && lease.gone.signal.aborted && !callSignal()?.aborted && allowRetry) return {};
        throw error;
      }
    });
    if (ended.page) return ended.page;
    if ('error' in ended) {
      this.onPoisoned?.({ key, error: ended.error, willRetry: allowRetry });
      await this.evictPoisoned(key, lease);
      if (!allowRetry) throw ended.error;
    }
    return await this.openAttempt(key, launch, page, options, until, false);
  }

  private isPoisoned(inst: T, error: unknown): boolean {
    if (inst.browser && !inst.browser.isConnected()) return true;
    const browser = inst.context.browser?.();
    if (browser && !browser.isConnected()) return true;
    const text = error instanceof Error ? error.message : String(error);
    return POISON_ERROR.test(text);
  }

  /** Evict the poisoned lease and reclaim idle external browsers before retrying cleanly (#76). */
  private async evictPoisoned(key: string, lease: Lease<T>): Promise<void> {
    const releases: Array<Promise<void>> = [];
    if (this.leases.get(key) === lease) releases.push(this.release(key).catch(() => undefined));
    for (const idleKey of [...this.idle]) {
      if (idleKey !== key) releases.push(this.release(idleKey).catch(() => undefined));
    }
    if (releases.length) await Promise.allSettled(releases);
  }

  private async waitForExit(exit: Promise<unknown>, until: number) {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([exit, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new WaymarkError('ENGINE_BUSY', 'External browser is still shutting down. Retry shortly.')), Math.max(0, until - Date.now()));
      })]);
    } finally { clearTimeout(timer); }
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
      this.busyNow(key, lease);
      p.once('close', () => this.checkIdle(key, lease));
    };
    inst.context.on('page', track);
    inst.context.pages().forEach(track);
  }

  private busyNow(key: string, lease: Lease<T>) {
    this.idle.delete(key);
    clearTimeout(lease.timer);
  }

  private checkIdle(key: string, lease: Lease<T>) {
    if (this.leases.get(key) !== lease || lease.callers.size || !lease.active || this.idle.has(key)) return;
    if (lease.active.context.pages().some(p => !p.isClosed())) return;
    this.idle.add(key);
    const stop = () => {
      if (this.leases.get(key) === lease && this.idle.has(key)) void this.release(key).catch(() => undefined);
    };
    const ttl = this.settings().externalBrowserIdleMs;
    if (!(ttl > 0)) { stop(); return; }
    lease.timer = setTimeout(stop, ttl).unref();
    if (this.line.size) this.serve();
  }

  private release(key: string): Promise<void> {
    const lease = this.leases.get(key) ?? this.failed.get(key);
    if (!lease) return this.closing.get(key) ?? Promise.resolve();
    if (lease.turn) {
      lease.turn.fail(new WaymarkError('ENGINE_BUSY', 'The profile was closed while its browser waited to start. Nothing was opened.', { reason: 'closed_while_waiting' }));
      return this.closing.get(key) ?? Promise.resolve();
    }
    this.busyNow(key, lease);
    this.leases.delete(key);
    this.failed.delete(key);
    const previous = this.closing.get(key);
    const close = lease.ready.then(inst => inst.close(), () => undefined).then(() => {
      this.occupied.delete(lease);
    }, () => {
      this.failed.set(key, lease);
      throw new WaymarkError('ENGINE_BUSY', 'External browser failed to close. Retry closing the previous profile.');
    });
    // Closing a queued reopen must not drop the original folder barrier if its admission times out.
    const done = Promise.all([previous, close]).then(() => undefined).finally(() => {
      lease.exit = undefined;
      if (this.closing.get(key) === done) this.closing.delete(key);
      this.serve();
    });
    lease.exit = done;
    this.closing.set(key, done);
    return done;
  }

  /** Sends everybody home who waits: Waymark closes, or leaves its browsers to the next one. */
  drain(error: () => WaymarkError): void { for (const lease of [...this.line]) lease.turn?.fail(error()); }

  async closeProfile(profile?: string) {
    const keys = new Set([...this.leases.keys(), ...this.closing.keys(), ...this.failed.keys()]);
    const exits = [...keys].filter(key => profile === undefined || key.startsWith(profile + ':')).map(key => this.release(key));
    if (exits.length) await this.waitForExit(Promise.all(exits), Date.now() + this.exitWaitMs);
  }
}
