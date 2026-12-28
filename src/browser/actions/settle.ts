import type { Frame, Page, Request } from 'playwright-core';
import { limitMs } from '../../core/deadline.js';

/** Micro-actions that only touch the page they are on; everything else may navigate and gets the full settle budget. */
const MICRO_ACTS = new Set(['fill', 'type', 'select', 'paste', 'hover', 'scroll']);
/** How long the next document may take to begin once the browser has asked for it. */
export const NAVIGATION_MS = 2000;

export interface SettleOptions {
  /** The least time from the input until the page is reported, and the time a request it set off is waited for. */
  settleMs?: number;
  /** The text was put in at once and the page only has its own handlers to run. */
  instant?: boolean;
  /** A page of this machine: what it does, it does at once. */
  brisk?: boolean;
  /** When the input was sent. */
  since?: number;
}

/**
 * What an input made the page ask for (#101). A quiet DOM does not mean that nothing is to come: the answer to a click
 * may still be on its way. Listening costs no command, because Playwright follows the network anyway.
 */
export class SetOff {
  private readonly asked = new Set<Request>();
  private next?: Request;
  private done = 0;
  /** When the last data came. The page still has to make something of it. */
  answeredAt = 0;
  private readonly started = (request: Request) => {
    if (request.isNavigationRequest() && frameOf(request) === this.page.mainFrame()) this.next = request;
    else if (request.resourceType() === 'fetch' || request.resourceType() === 'xhr') this.asked.add(request);
  };
  private readonly ended = (request: Request) => { if (this.asked.delete(request)) { this.done++; this.answeredAt = Date.now(); } if (this.next === request) { this.next = undefined; this.done++; } };
  private readonly navigated = (frame: Frame) => { if (frame === this.page.mainFrame()) { this.next = undefined; this.asked.clear(); this.done++; } };

  constructor(private readonly page: Page) {
    page.on('request', this.started);
    page.on('requestfinished', this.ended);
    page.on('requestfailed', this.ended);
    page.on('framenavigated', this.navigated);
  }

  /** Data that was asked for and is still on its way, and whether any was asked for at all. */
  get out(): boolean { return this.asked.size > 0; }
  get any(): boolean { return this.asked.size > 0 || this.done > 0; }

  stop(): void {
    this.page.off('request', this.started);
    this.page.off('requestfinished', this.ended);
    this.page.off('requestfailed', this.ended);
    this.page.off('framenavigated', this.navigated);
  }

  /** Until the answers are here: the next document has its own limit, other data has until `end`. True: one came. */
  async answered(since: number, end: number): Promise<boolean> {
    const before = this.done;
    while (this.next ? Date.now() - since < NAVIGATION_MS : this.asked.size && Date.now() < end) await pause(20);
    return this.done !== before;
  }
}
const frameOf = (request: Request): Frame | undefined => { try { return request.frame(); } catch { return undefined; } };
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, limitMs(ms)));

/**
 * Settle after an action within one hard time budget (quiet-period OR cap), awaiting finite CSS animations inside that
 * same budget — never the old uncapped +1500ms on top. For a same-URL micro-action on a ready document the budget is
 * tiny (quiet 40–80ms, cap 150–350ms) and attribute-only heartbeat mutations (style / data-* / aria-live without any
 * childList or form-control change) do not reset the quiet timer, so a page that mutates continuously (telemetry,
 * live regions) settles in ~100–350ms instead of stalling on the cap every time (#6).
 */
export async function settleAfterAct(page: Page, kind: string, beforeUrl: string, { settleMs = 200, instant = false, brisk = false, since }: SettleOptions = {}): Promise<boolean> {
  // An instant fill only lets the page's own input handlers finish rendering.
  if (instant && page.url() === beforeUrl) return await settleDom(page, 10, 100, true);
  const state = await page.evaluate('document.readyState').catch(() => '');
  if (state === 'loading') await page.waitForLoadState('domcontentloaded', { timeout: limitMs(5000) }).catch(() => undefined);
  const micro = (brisk || MICRO_ACTS.has(kind)) && page.url() === beforeUrl && state === 'complete';
  const quietMs = brisk && micro ? 40 : micro ? Math.min(80, Math.max(40, settleMs)) : 200;
  const maxMs = micro ? Math.min(350, Math.max(150, settleMs * 2)) : 2000;
  const least = since === undefined || brisk ? 0 : settleMs - (Date.now() - since);
  return await settleDom(page, quietMs, Math.max(maxMs, least), micro, least);
}

/**
 * The one wait after an input. It used to be two, one after the other: a fixed `settleMs`, then the quiet DOM. The fixed
 * part only helped a page whose answer was still under way, so that is what is asked now, and only such a page waits as
 * long as before; the next document may take longer, because a reply about the old one is of no use.
 */
export async function settleInput(page: Page, kind: string, beforeUrl: string, setOff: SetOff | undefined, options: SettleOptions & { settleMs: number; since: number }): Promise<void> {
  for (let round = 0; round < 3; round++) {
    const finished = await settleAfterAct(page, kind, beforeUrl, options);
    const more = await setOff?.answered(options.since, options.since + options.settleMs + 200);
    if (finished && !more || Date.now() - options.since > NAVIGATION_MS * 2) return;
  }
}

/** Wait until the DOM stops changing (quietMs without mutations) and finite animations end, all bounded by maxMs. False: the document went away meanwhile. */
export async function settleDom(page: Page, quietMs = 200, maxMs = 2000, ignoreHeartbeat = false, leastMs = 0): Promise<boolean> {
  return await page.evaluate(`new Promise(resolve => {
    const begun = Date.now(), deadline = begun + ${Math.round(limitMs(maxMs))}, least = begun + ${Math.max(0, Math.round(leastMs))};
    const ignore = ${ignoreHeartbeat};
    let timer, finished = false;
    const quiet = () => Math.max(${quietMs}, least - Date.now());
    const heartbeat = m => m.type === 'attributes' && (m.attributeName === 'style' || (m.attributeName || '').indexOf('data-') === 0 || m.attributeName === 'aria-live' || m.attributeName === 'aria-busy');
    const settle = () => {
      if (finished) return; finished = true; observer.disconnect(); clearTimeout(cap); clearTimeout(timer);
      const left = Math.max(0, deadline - Date.now());
      const running = (document.getAnimations ? document.getAnimations() : [])
        .filter(a => a.playState === 'running' && a.effect && Number.isFinite(a.effect.getComputedTiming().endTime));
      Promise.race([Promise.all(running.map(a => a.finished.catch(() => null))), new Promise(r => setTimeout(r, left))]).then(() => resolve(true));
    };
    const observer = new MutationObserver(records => { if (ignore && records.every(heartbeat)) return; clearTimeout(timer); timer = setTimeout(settle, quiet()); });
    observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
    timer = setTimeout(settle, quiet()); const cap = setTimeout(settle, ${maxMs});
  })`).then(() => true, () => false);
}
