import { setTimeout as sleep } from 'node:timers/promises';
import type { Frame, Page } from 'playwright-core';
import { combineSignals } from '../../core/abortRegistry.js';
import { WaymarkError } from '../../errors.js';
import { browserEnded } from '../engine/ownedProcess.js';
import { evalInIsolatedWorld } from '../perception/isolatedTarget.js';
import { CRASHED } from './browserGone.js';
import { awaitedDocument, waitingFor, waitsFor } from './nextDocument.js';

export interface Patience {
  /** The call the work is for. When it is given up, so is the page. */
  signal?: AbortSignal;
  /** Until when the tab may go on waiting for a document it asked for at `since`. Without it: as long as the work likes. */
  documentBy?: (since: number) => number;
  /** How long the page may say nothing although no document is on its way. Not asked without it. */
  silentMs?: number;
  /** The frames the work goes on in. One of another origin runs in a process of its own, and can hang while the page answers. */
  frames?: () => ReadonlyArray<number | Frame>;
}

const LOOK_MS = 100;
/** Work that takes longer than this has the page asked whether it still answers. */
const ASK_MS = 2000;
/** Work that is told to stop, or whose browser is gone, mostly ends by itself within this time, and says more than we could. */
const ENDS_BY_ITSELF_MS = 100;

/**
 * Work on a page, for as long as the page can answer (#284). Most of what is asked of a page has no limit of its own, in
 * more places than anybody can remember, and Playwright waits for ever. So the limit is here, around all of it: the work
 * ends when the document the tab waits for does not come, when the page says nothing for long, when its browser has ended
 * (#283) and when the call is over. What was started goes on without anybody waiting for it; `signal` and `check` tell it.
 */
export class Answering {
  /** Why nobody waits any more. */
  over?: { error: unknown };
  private readonly gone = new AbortController();
  private readonly lost: Promise<never>;
  private reject!: (error: unknown) => void;
  private readonly timer: NodeJS.Timeout;
  private leaving?: NodeJS.Timeout;
  private asked?: number;
  /** Who has not answered yet. */
  private silent = new Set<number | Frame | undefined>();
  private answered = Date.now();

  constructor(private readonly page: Page, private readonly patience: Patience) {
    this.signal = combineSignals(patience.signal, this.gone.signal)!;
    this.lost = new Promise<never>((_resolve, reject) => { this.reject = reject; });
    this.lost.catch(() => undefined);
    this.timer = setInterval(() => this.look(), LOOK_MS);
    this.timer.unref();
    page.once?.('close', this.closed);
    page.once?.('crash', this.crashed);
    patience.signal?.addEventListener('abort', this.stopped, { once: true });
    if (patience.signal?.aborted) this.stopped();
  }

  /** Aborted with the call or with the work: nothing more may be sent for it. */
  readonly signal: AbortSignal;
  /** Before anything that must not happen once nobody waits any more. */
  check(): void { if (this.over) throw this.over.error; }
  /** Ends the work now if the tab waits for a document: what was looked for on the page could not have been seen. */
  endWaiting(): void {
    const next = awaitedDocument(this.page);
    if (next) this.lose(noAnswer(`${waitsFor(next)}, and the page before it cannot be read meanwhile.`, { waitingFor: waitingFor(next) }));
  }
  /** Until the document the tab waits for is there. True: there was one to wait for. */
  async document(): Promise<boolean> {
    let waited = false;
    for (; awaitedDocument(this.page); this.check()) { waited = true; await sleep(LOOK_MS / 2); }
    return waited;
  }
  async within<T>(work: () => Promise<T>): Promise<T> { this.check(); return await Promise.race([work(), this.lost]); }

  end(): void {
    clearInterval(this.timer);
    clearTimeout(this.leaving);
    this.page.off?.('close', this.closed);
    this.page.off?.('crash', this.crashed);
    this.patience.signal?.removeEventListener('abort', this.stopped);
  }

  private lose(error: unknown): void {
    if (this.over) return;
    this.over = { error };
    this.end();
    this.gone.abort(error);
    this.reject(error);
  }
  private readonly stopped = () => {
    const { reason } = this.patience.signal!;
    this.leaving = setTimeout(() => this.lose(reason instanceof WaymarkError ? reason : new WaymarkError('USER_ABORTED', 'Action aborted.')), ENDS_BY_ITSELF_MS);
  };
  private readonly closed = () => { if (browserEnded(this.page.context?.() ?? {})) this.leaving = setTimeout(() => this.lose(new WaymarkError('PAGE_CLOSED', 'The browser of this page ended.')), ENDS_BY_ITSELF_MS); };
  /** What was asked of it fails in many ways by then, and some of them look as if it had been done. */
  private readonly crashed = () => this.lose(new WaymarkError('PAGE_CLOSED', CRASHED, { crashed: true }));

  private look(): void {
    const now = Date.now(), next = awaitedDocument(this.page), { documentBy, silentMs } = this.patience;
    if (next) {
      // What was asked before is held back too, and says nothing about the page.
      this.asked = undefined;
      this.answered = now;
      if (documentBy && now >= documentBy(next.since)) this.endWaiting();
      return;
    }
    if (silentMs === undefined) return;
    if (this.asked !== undefined && now - this.asked >= silentMs) this.lose(noAnswer(`The ${this.silent.has(undefined) ? 'page' : 'frame'} has not answered for ${Math.round(silentMs / 1000)} s; it may be busy or hang.`, { silentMs }));
    else if (this.asked === undefined && now - this.answered >= ASK_MS) this.ask(now);
  }
  private ask(now: number): void {
    this.asked = now;
    const silent = this.silent = new Set([undefined, ...this.patience.frames?.() ?? []]);
    for (const where of silent) {
      const heard = () => { if (silent.delete(where) && !silent.size && this.asked === now) { this.asked = undefined; this.answered = Date.now(); } };
      // Any answer will do, also that the document has just gone.
      void evalInIsolatedWorld(this.page, where, '1').then(heard, heard);
    }
  }
}

const noAnswer = (text: string, data: Record<string, unknown>) => new WaymarkError('TIMEOUT', text, { noAnswer: true, ...data });
export const isNoAnswer = (error: unknown): error is WaymarkError => error instanceof WaymarkError && error.data.noAnswer === true;

/** The time of any answer, for the document a tab waits for: from now, or from when it was asked for. */
export const usualPatience = (ms: number): Patience => { const began = Date.now(); return { documentBy: since => Math.max(began, since) + ms }; };

/** One piece of work under these limits. */
export async function whileAnswering<T>(page: Page | undefined, patience: Patience, work: () => Promise<T>): Promise<T> {
  if (!page) return await work();
  const watch = new Answering(page, patience);
  try { return await watch.within(work); } finally { watch.end(); }
}
