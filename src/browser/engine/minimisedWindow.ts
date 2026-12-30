import type { BrowserContext, CDPSession, Page } from 'playwright-core';
import { bounded } from '../runtimeHelpers.js';

interface Size { width: number; height: number }
interface View extends Size { screenWidth: number; screenHeight: number; scale: number }
interface Fit { session: CDPSession; own: View; behind?: boolean }

/** The browser process answers these at once. A browser that does not is dealt with where its tab is opened. */
const ANSWER_MS = 1500;
/** How soon a tab gets the size of its window after the person has brought that window back. */
const LOOK_MS = 1500;

/**
 * Tabs opened in a Chrome or Edge window that a person has minimised (#425). Chrome brings the window back for about every
 * second new tab, in front of whatever the person is doing, and gives the others no size: 0 x 0, where nothing can be
 * clicked, and that stays so when the window comes back. So the window is put away again, and a tab without a size gets
 * the one that tabs of its window have, until the window can give it its own.
 */
export class MinimisedWindows {
  /** Openings under way in a browser, and the window that was minimised when the first of them began. */
  private readonly opening = new WeakMap<BrowserContext, { count: number; away: Promise<number | undefined> }>();
  private readonly sizes = new WeakMap<BrowserContext, Size>();
  private readonly fitted = new Map<Page, Fit>();
  private timer?: NodeJS.Timeout;

  /**
   * `personaScreen`: whether the profile shows sites a screen of its own, which has to survive what is done here.
   * `sized`: whether the settings give every tab its size, so that none is missing.
   */
  constructor(private readonly personaScreen: (context: BrowserContext) => boolean, private readonly sized: () => boolean) {}

  async open(context: BrowserContext, open: () => Promise<Page>): Promise<Page> {
    const known = this.opening.get(context), now = known ?? { count: 0, away: this.minimised(context) };
    now.count++;
    this.opening.set(context, now);
    try {
      const away = await now.away, page = await open();
      if (away !== undefined) await this.putAway(page, away);
      if (!this.sized()) await bounded(this.fit(page), ANSWER_MS).catch(() => undefined);
      return page;
    } finally { if (--now.count === 0) this.opening.delete(context); }
  }

  /** Someone brought this tab to the front, so its window can give it a size. */
  async shown(page: Page): Promise<void> { if (this.fitted.has(page)) await this.release(page).catch(() => undefined); }

  private async minimised(context: BrowserContext): Promise<number | undefined> {
    const beside = context.pages().filter(page => !page.isClosed()).at(-1);
    return beside && await withSession(beside, async session => {
      const { windowId, bounds } = await session.send('Browser.getWindowForTarget');
      if (bounds.windowState !== 'minimized') return undefined;
      const size = await sizeOf(session);
      if (size.width && !this.fitted.has(beside)) this.sizes.set(context, size);
      return windowId;
    });
  }

  private async putAway(page: Page, away: number): Promise<void> {
    await withSession(page, async session => {
      const { windowId, bounds } = await session.send('Browser.getWindowForTarget');
      if (windowId === away && bounds.windowState !== 'minimized') await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
    });
  }

  private async fit(page: Page): Promise<void> {
    const context = page.context(), session = await context.newCDPSession(page);
    let kept = false;
    try {
      const size = await sizeOf(session);
      if (size.width > 0) { this.sizes.set(context, size); return; }
      const { bounds } = await session.send('Browser.getWindowForTarget');
      const [screenWidth, screenHeight, scale] = await page.evaluate('[screen.width, screen.height, devicePixelRatio]') as number[];
      // Before any tab of this browser had a size, that of the window is the nearest.
      const own = { ...(this.sizes.get(context) ?? { width: bounds.width ?? 1280, height: bounds.height ?? 720 }), screenWidth, screenHeight, scale };
      await this.give(session, context, own, own);
      this.fitted.set(page, { session, own });
      kept = true;
      page.once('close', () => this.fitted.delete(page));
      this.look();
    } finally { if (!kept) void session.detach().catch(() => undefined); }
  }

  private async give(session: CDPSession, context: BrowserContext, { width, height }: Size, own: View): Promise<void> {
    await session.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: this.personaScreen(context) ? own.scale : 0, mobile: false, screenWidth: own.screenWidth, screenHeight: own.screenHeight });
  }

  /** Gives the page back to its window. One that has another tab in front still has no size for it. */
  private async release(page: Page): Promise<void> {
    const fit = this.fitted.get(page), context = page.context();
    if (!fit) return;
    if (this.personaScreen(context)) await this.give(fit.session, context, { width: 0, height: 0 }, fit.own);
    else await fit.session.send('Emulation.clearDeviceMetricsOverride');
    let size = await sizeOf(fit.session);
    // The window lays a tab out a moment after it came to the front.
    for (let i = 0; !size.width && i < 8; i++) { await new Promise(done => setTimeout(done, 50)); size = await sizeOf(fit.session); }
    if (!size.width) { await this.give(fit.session, context, fit.own, fit.own); fit.behind = true; return; }
    this.sizes.set(context, size);
    this.fitted.delete(page);
    // Ending the session would take the screen of the profile away as well; it ends with the tab.
    if (!this.personaScreen(context)) await fit.session.detach();
  }

  private look(): void {
    this.timer ??= setTimeout(async () => {
      for (const [page, fit] of this.fitted) await bounded(this.lookAt(page, fit), ANSWER_MS).catch(() => undefined);
      this.timer = undefined;
      if (this.fitted.size) this.look();
    }, LOOK_MS);
    this.timer.unref();
  }

  private async lookAt(page: Page, fit: Fit): Promise<void> {
    const { bounds } = await fit.session.send('Browser.getWindowForTarget');
    if (bounds.windowState === 'minimized') fit.behind = false;
    else if (!fit.behind) await this.release(page);
  }
}

const sizeOf = async (session: CDPSession): Promise<Size> => {
  const { cssLayoutViewport: { clientWidth: width, clientHeight: height } } = await session.send('Page.getLayoutMetrics');
  return { width, height };
};

async function withSession<T>(page: Page, work: (session: CDPSession) => Promise<T>): Promise<T | undefined> {
  let session: CDPSession | undefined;
  try {
    session = await bounded(page.context().newCDPSession(page), ANSWER_MS);
    return await bounded(work(session), ANSWER_MS);
  } catch { return undefined; }
  finally { void session?.detach().catch(() => undefined); }
}
