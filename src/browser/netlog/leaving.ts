import type { UpCall } from '../engine/stealthWorlds.js';

/**
 * What a page sends as it is left (#196): analytics and anti-bot scripts send their last batch from `pagehide` and
 * `visibilitychange`. Chrome drops the page's DevTools events at that moment, so the Network domain never shows these
 * requests, although they reach the site (measured on Chrome 159 for a closed tab, a new address and a reload).
 *
 * The browser process does see them, and the Fetch domain announces them. For a tab that closes, everything a script can
 * send is announced, and a listener in a world of its own holds the closing until that has happened: without it the tab
 * was gone before two of three beacons had been announced. How long that takes depends on how busy the computer is. With
 * a fixed 3 ms none was missed in 36 closings on a quiet one, but 12 of 25 on a busy one (Linux, two processors). So the
 * hold is twice the time the browser has just taken to answer this very tab.
 *
 * On the way to another address the same would send every request of the new page through one more step: ten tabs at once
 * took about an eighth longer. There it is done only while the reads of the profile are recorded, which is for research.
 */
const PINGS = [{ resourceType: 'Ping' }];
const ALL = [{ resourceType: 'Ping' }, { resourceType: 'Fetch' }, { resourceType: 'XHR' }];
const HOLD_MS = 3;
const hold = (ms: number) => `document.addEventListener('visibilitychange', () => { const t = performance.now(); while (performance.now() - t < ${ms}); })`;
const WORLD = 'wm-leaving';
/** Longer than this a closing tab is not kept waiting. */
const CLOSING_MS = 250;
/** From the new document's arrival until the old one has surely sent its last. */
const AFTER_ARRIVAL_MS = 400;
/** A navigation that never arrives, such as a download. */
const GIVE_UP_MS = 30_000;
/** Whether the Network domain knows a request is clear by then. */
const SETTLE_MS = 150;
const SEEN_MAX = 2000;

export class LeavingWatch {
  private readonly on = new Map<string, NodeJS.Timeout>();
  private readonly known = new Set<string>();

  constructor(private readonly call: UpCall, private readonly found: (sid: string, params: any) => void) {}

  /** The Network domain has this request, so it is not one that would be missed. */
  seen(requestId: string): void {
    this.known.add(requestId);
    if (this.known.size > SEEN_MAX) this.known.delete(this.known.values().next().value!);
  }

  /** Sent ahead of the client's own command, so nothing has to wait. */
  navigating(sid: string): undefined {
    if (!this.on.has(sid)) void this.call('Fetch.enable', { patterns: PINGS }, sid).catch(() => undefined);
    this.until(sid, GIVE_UP_MS);
    return undefined;
  }

  arrived(sid: string): void { if (this.on.has(sid)) this.until(sid, AFTER_ARRIVAL_MS); }

  private until(sid: string, ms: number): void {
    clearTimeout(this.on.get(sid));
    this.on.set(sid, setTimeout(() => { this.on.delete(sid); void this.call('Fetch.disable', {}, sid).catch(() => undefined); }, ms).unref());
  }

  async closing(sid: string, frameId: string): Promise<void> {
    this.until(sid, GIVE_UP_MS);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>(resolve => { timer = setTimeout(resolve, CLOSING_MS); });
    const ready = (async () => {
      const asked = performance.now();
      const [, world] = await Promise.all([this.call('Fetch.enable', { patterns: ALL }, sid), this.call('Page.createIsolatedWorld', { frameId, worldName: WORLD }, sid)]);
      const ms = Math.min(CLOSING_MS, Math.max(HOLD_MS, Math.ceil(2 * (performance.now() - asked))));
      await this.call('Runtime.evaluate', { contextId: world.executionContextId, expression: hold(ms) }, sid);
    })().catch(() => undefined);
    try { await Promise.race([ready, late]); } finally { clearTimeout(timer); }
  }

  /** False: this request was held for somebody else, who has to let it go. */
  paused(sid: string, params: any): boolean {
    if (!this.on.has(sid)) return false;
    void this.call('Fetch.continueRequest', { requestId: params.requestId }, sid).catch(() => undefined);
    setTimeout(() => { if (!this.known.has(params.networkId)) this.found(sid, params); }, SETTLE_MS).unref();
    return true;
  }

  forget(sid: string): void { clearTimeout(this.on.get(sid)); this.on.delete(sid); }
}
