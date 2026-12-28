import type { CDPSession, Page } from 'playwright-core';
import { currentActor } from '../../audit/Actor.js';
import { layer } from '../../core/experiment.js';

/** The part of RuntimeState that says which tabs there are and who is using them. */
export interface PaintingTabs {
  readonly pages: Map<number, Page>;
  readonly waiting: Set<number>;
  held(pageId: number): boolean;
}

/** How long a tab goes on painting after an agent's last call on it: longer than the pause between two looks at a list that loads. */
export const PAINT_AFTER_USE_MS = 60_000;

/** The next picture of a capture is asked for this much later: ten tiny ones a second keep the page at its full rate. */
const FRAME_ACK_MS = 100;
/** A tab that is just changing its document has nothing to capture for a moment; the first and the longest pause between tries. */
const RETRY_MS = [50, 1000];

interface Hold { page: Page; /** null: this browser has no such session, and asking again changes nothing. */ session?: CDPSession | null; ended?: boolean; rest?: ReturnType<typeof setTimeout> }

/**
 * Lets tabs that nobody looks at render like the one on screen while an agent uses them: in the desktop window (issue
 * #172), and in Chrome or Edge, where only the front tab of a window is drawn (#248).
 *
 * Nothing draws the frames of a hidden tab, and once a page has produced a few frames that were not drawn, Chromium
 * asks it for about one a second. backgroundThrottling: false, focus emulation and the start options against throttling
 * do not change that: they keep the page's timers going and its visibilityState at visible. So everything that waits for
 * a frame crawls: requestAnimationFrame, IntersectionObserver, ResizeObserver, the lists built from them, and the answer
 * to a turn of the wheel (Chrome 159: 2.0 s behind another tab, 0.03 s in front of it).
 *
 * Frames that are being captured count as drawn, and a screencast is such a capture. It follows the tab from site to site
 * and covers its frames. The tab stays where it is: nothing is shown, focused or resized.
 */
export class BackgroundPainting {
  private readonly holds = new Map<number, Hold>();

  constructor(private readonly s: PaintingTabs, private readonly afterUseMs = PAINT_AFTER_USE_MS) {}

  /** A call uses the tab. The person's own and Waymark's internal ones do not count: they look at the tab, or need no frames. */
  use(pageId: number): void {
    const page = this.s.pages.get(pageId), source = currentActor()?.source;
    if (!page || !layer('background.painting') || source === 'local-ui' || source === 'system') return;
    let hold = this.holds.get(pageId);
    // After a restored connection the tab is the same, but its page object and sessions are new.
    if (hold && hold.page !== page) { this.release(pageId); hold = undefined; }
    if (!hold) {
      this.holds.set(pageId, hold = { page });
      void this.capture(pageId, hold);
    }
    this.rest(pageId, hold);
  }

  /** The tab is gone, or has not been used for a while: it is an ordinary background tab again. */
  release(pageId: number): void {
    const hold = this.holds.get(pageId);
    if (!hold) return;
    this.holds.delete(pageId);
    hold.ended = true;
    clearTimeout(hold.rest);
    void hold.session?.detach().catch(() => undefined); // the capture ends with its session
  }

  private rest(pageId: number, hold: Hold): void {
    clearTimeout(hold.rest);
    hold.rest = setTimeout(() => {
      if (this.s.held(pageId) || this.s.waiting.has(pageId)) this.rest(pageId, hold); // one long call
      else this.release(pageId);
    }, this.afterUseMs);
    hold.rest.unref();
  }

  private async capture(pageId: number, hold: Hold): Promise<void> {
    for (let pause = RETRY_MS[0]; !hold.ended && !hold.page.isClosed(); pause = Math.min(pause * 2, RETRY_MS[1])) {
      hold.session = await this.start(hold.page, () => { if (this.holds.get(pageId) === hold) this.release(pageId); });
      if (hold.session === null) return; // a browser without DevTools
      if (hold.session) {
        if (hold.ended) await hold.session.detach().catch(() => undefined);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, pause).unref());
    }
  }

  private async start(page: Page, closed: () => void): Promise<CDPSession | null | undefined> {
    let session: CDPSession | undefined;
    try {
      const engine = page.context().browser()?.browserType().name();
      if (engine && engine !== 'chromium') return null;
      session = await page.context().newCDPSession(page);
      const cdp = session;
      cdp.on('Page.screencastFrame', ({ sessionId }) => {
        setTimeout(() => { void cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => undefined); }, FRAME_ACK_MS).unref();
      });
      await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 1, maxWidth: 16, maxHeight: 16 });
      cdp.on('close', closed);
      return cdp;
    } catch {
      await session?.detach().catch(() => undefined);
      return undefined;
    }
  }
}
