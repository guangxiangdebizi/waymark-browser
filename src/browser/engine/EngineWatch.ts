import type { Browser, BrowserContext } from 'playwright-core';
import { host } from '../../platform.js';
import { bounded } from '../runtimeHelpers.js';
import { browserPidOf } from './ownedProcess.js';

/** What the watch needs of a running browser. */
export interface WatchedEngine { profile: string; engine: string; context: BrowserContext; browser?: Browser }

/** A browser that was ended because nothing came from it any more. */
export interface UnresponsiveEngine {
  profile: string;
  engine: string;
  context: BrowserContext;
  /** `silent`: it answered nothing at all. `no_new_tab`: it answers, but neither opens a tab nor has one that answers. */
  reason: 'silent' | 'no_new_tab';
  silentMs: number;
}

export interface EngineWatchPorts {
  engines(): Iterable<WatchedEngine>;
  /** How long a browser may be silent; 0 never ends one. */
  silentMs(): number;
  /** This computer has just been short of time or memory: what is slow then is not dead. */
  strained?(): boolean;
  ending?(engine: UnresponsiveEngine): void;
}

const EVERY_MS = 10_000;
const TICK_MS = 500;
const ANSWER_MS = 3000;
const STRAINED_TIMES = 3;
/** From the end of a process to the news that its connection is gone. */
const GONE_MS = 5000;

/**
 * A browser that runs answers (#224). A crash ends its connection and is noticed by that; one that hangs keeps the
 * connection, its slot and its folder, and every call on it waits for the end of its own time. So each browser is asked
 * for its version now and then, whoever uses it, and one that stays silent is ended. From there on it is a browser that
 * has gone: its lease lets go, its tabs are closed with the reason, and the call that waited for a tab opens a new one.
 */
export class EngineWatch {
  private readonly asked = new Map<BrowserContext, { since: number; answer: Promise<boolean> }>();
  private readonly ended = new WeakSet<BrowserContext>();
  private timer?: NodeJS.Timeout;

  constructor(private readonly ports: EngineWatchPorts, private readonly tickMs = TICK_MS) {}

  start(): void { this.timer ??= setInterval(() => { for (const engine of this.ports.engines()) void this.answers(engine); }, EVERY_MS).unref(); }
  stop(): void { clearInterval(this.timer); this.timer = undefined; }

  /** Asks a browser, once for all who want to know. False: it did not answer and has been ended. */
  answers(engine: WatchedEngine): Promise<boolean> {
    const { context, browser } = engine;
    // Firefox has no such question, and one without a connection is known to be gone.
    if (!browser?.isConnected() || typeof browser.newBrowserCDPSession !== 'function') return Promise.resolve(true);
    const known = this.asked.get(context);
    if (known) return known.answer;
    const question = browser.newBrowserCDPSession().then(async cdp => { await cdp.send('Browser.getVersion'); await cdp.detach(); });
    const answer = this.outlasts(question)
      .then(async silent => silent === undefined || !await this.end(engine, 'silent', silent))
      .finally(() => { this.asked.delete(context); });
    this.asked.set(context, { since: Date.now(), answer });
    return answer;
  }

  /** The same for a call that waits for it. A browser that is never ended (0) gets a moment, not the time of the caller. */
  verdict(engine: WatchedEngine): Promise<boolean> {
    const answer = this.answers(engine);
    return this.ports.silentMs() > 0 ? answer : bounded(answer, ANSWER_MS).catch(() => true);
  }

  /** Browsers that owe an answer, for /api/health. Mostly it is there within milliseconds. */
  waiting(): Array<{ profile: string; engine: string; silentMs: number }> {
    return [...this.ports.engines()].flatMap(({ profile, engine, context }) => {
      const silentMs = Date.now() - (this.asked.get(context)?.since ?? Infinity);
      return silentMs >= 1000 ? [{ profile, engine, silentMs }] : [];
    });
  }

  /**
   * Waits for work that needs nothing but the browser. Undefined: it is over, whichever way. Otherwise how long it has
   * been silent. Counted in beats of this process, not by the clock: while the computer sleeps or gives nobody any time,
   * the browser had none to answer in either.
   */
  async outlasts(work: Promise<unknown>): Promise<number | undefined> {
    let over = false, beat: NodeJS.Timeout | undefined;
    const done = work.then(() => undefined, () => undefined).then(() => { over = true; });
    const silence = new Promise<number>(resolve => {
      let silentMs = 0;
      beat = setInterval(() => {
        silentMs += this.tickMs;
        const limit = this.ports.silentMs();
        if (!over && limit > 0 && silentMs >= limit * (this.ports.strained?.() ? STRAINED_TIMES : 1)) resolve(silentMs);
      }, this.tickMs);
    });
    try { return await Promise.race([done.then(() => undefined), silence]); } finally { clearInterval(beat); }
  }

  /** Ends the process of a browser that is of no use any more. False: it had gone by itself. */
  async end(engine: WatchedEngine, reason: UnresponsiveEngine['reason'], silentMs: number): Promise<boolean> {
    const { profile, engine: name, context, browser } = engine;
    if (this.ended.has(context)) return true;
    // Its connection is what says that the process number is still its own.
    if (!browser?.isConnected()) return false;
    this.ended.add(context);
    const gone = new Promise<void>(resolve => { browser.once('disconnected', () => resolve()); });
    try { this.ports.ending?.({ profile, engine: name, context, reason, silentMs }); } catch { /* the report never keeps it alive */ }
    const pid = browserPidOf(context);
    if (pid) await host.killProcessTree(pid).catch(() => undefined);
    // Without a process of ours, or one that will not go: at least nobody waits for it any longer.
    if (!pid || !await bounded(gone, GONE_MS).then(() => true, () => false)) await bounded(browser.close(), GONE_MS).catch(() => undefined);
    return true;
  }
}
