import type { Locator, Page } from 'playwright-core';
import { imageSize } from './imageSize.js';
import { layoutOf } from '../input/phone.js';
import { awaitedDocument } from '../session/nextDocument.js';

export interface CaptureOptions {
  isExternal: boolean;
  targetIdOf: (page: Page) => Promise<string | undefined>;
  driverCapture?: (targetId: string, params: Record<string, unknown>) => Promise<string>;
}

/** How long one picture may take, and what else is done with an element that was on show a moment ago. */
export const SHOT_MS = 5000;

/** What is on screen of an element or an area. By default Playwright hides the text cursor through the page's own styles, which a page can see (#178). */
export async function captureShown(target: Page | Locator, clip?: { x: number; y: number; width: number; height: number }, timeout?: number): Promise<Buffer> {
  return await target.screenshot({ type: 'png', caret: 'initial', ...(clip ? { clip } : {}), ...(timeout ? { timeout } : {}) });
}

async function cdpCapture(page: Page, params: Record<string, unknown>, timeoutMs = SHOT_MS): Promise<Buffer | undefined> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const shot = await Promise.race([
      cdp.send('Page.captureScreenshot', params as any),
      new Promise<undefined>((_, reject) => setTimeout(() => reject(new Error('CDP screenshot timeout')), timeoutMs))
    ]);
    return shot?.data ? Buffer.from(shot.data, 'base64') : undefined;
  } finally {
    // Not waited for: a page that waits for its next document says nothing to that either.
    void cdp.detach().catch(() => undefined);
  }
}

async function withInternalOverlaysHidden<T>(page: Page, fn: () => Promise<T>): Promise<T> {
  if (!page || (typeof page.isClosed === 'function' && page.isClosed()) || typeof page.evaluate !== 'function') return fn();
  // A picture can still be taken then, but nothing asked of the page.
  if (awaitedDocument(page)) return fn();
  const hidden = await page.evaluate(`(() => {
    const ids = ['waymark-guide-host', 'waymark-agent-pointer'];
    let changed = false;
    for (const id of ids) {
      const el = document.getElementById(id);
      if (el && el.style.visibility !== 'hidden') { el.style.visibility = 'hidden'; changed = true; }
    }
    return changed;
  })()`).catch(() => false);
  if (!hidden) return fn();
  try { return await fn(); }
  finally {
    await page.evaluate(`(() => {
      for (const id of ['waymark-guide-host', 'waymark-agent-pointer']) {
        const el = document.getElementById(id);
        if (el) el.style.visibility = 'visible';
      }
    })()`).catch(() => undefined);
  }
}

export async function captureAuditBytes(page: Page, quality: number, opts: CaptureOptions): Promise<Buffer | undefined> {
  return withInternalOverlaysHidden(page, () => captureAuditBytesRaw(page, quality, opts));
}

async function captureAuditBytesRaw(page: Page, quality: number, opts: CaptureOptions): Promise<Buffer | undefined> {
  if (!opts.isExternal && opts.driverCapture) {
    try {
      const targetId = await opts.targetIdOf(page);
      if (targetId) {
        const b64 = await opts.driverCapture(targetId, { format: 'jpeg', quality });
        if (b64) return Buffer.from(b64, 'base64');
      }
    } catch { /* fall through to page/CDP capture */ }
  }
  if (opts.isExternal || layoutOf(page)) {
    return await cdpCapture(page, { format: 'jpeg', quality }, 3000).catch(() => undefined);
  }
  return await page.screenshot({ type: 'jpeg', quality, scale: 'css', timeout: 3000, caret: 'initial' }).catch(() => undefined);
}

export async function captureScaledBytes(
  page: Page,
  type: 'png' | 'jpeg',
  fullPage: boolean,
  maxWidth: number | undefined,
  offscreen: boolean,
  opts: CaptureOptions
): Promise<Buffer | undefined> {
  const view = await page.evaluate(`({ x: window.scrollX, y: window.scrollY, width: window.innerWidth, height: window.innerHeight,
    fullWidth: Math.max(document.documentElement.scrollWidth, window.innerWidth), fullHeight: Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0, window.innerHeight) })`) as { x: number; y: number; width: number; height: number; fullWidth: number; fullHeight: number };
  const clip = fullPage ? { x: 0, y: 0, width: view.fullWidth, height: view.fullHeight } : { x: view.x, y: view.y, width: view.width, height: view.height };
  // Painting past the window makes the page lay out anew, which it notices: only when there is more than the window shows.
  const beyond = fullPage && (view.fullWidth > view.width || view.fullHeight > view.height);
  const targetId = offscreen && !opts.isExternal && opts.driverCapture ? await opts.targetIdOf(page) : undefined;
  const cdp = targetId ? undefined : await page.context().newCDPSession(page);
  try {
    const shoot = async (scale: number) => {
      const params = { format: type, ...(type === 'jpeg' ? { quality: 80 } : {}), clip: { ...clip, scale }, captureBeyondViewport: beyond || Boolean(targetId) };
      return Buffer.from(targetId ? await opts.driverCapture!(targetId, params) : (await cdp!.send('Page.captureScreenshot', params)).data, 'base64');
    };
    if (!maxWidth) return await shoot(1);
    let scale = Math.min(1, maxWidth / Math.max(1, clip.width));
    let bytes = await shoot(scale);
    const first = imageSize(bytes);
    if (first && first.width > maxWidth) { scale *= maxWidth / first.width; bytes = await shoot(scale); }
    const final = imageSize(bytes);
    return final && final.width <= maxWidth ? bytes : undefined;
  } finally {
    await cdp?.detach().catch(() => undefined);
  }
}

export async function captureToolScreenshot(
  page: Page,
  options: { fullPage: boolean; type: 'png' | 'jpeg'; maxWidth?: number; offscreen: boolean },
  opts: CaptureOptions
): Promise<{ bytes: Buffer | undefined; scaled?: boolean }> {
  return withInternalOverlaysHidden(page, () => captureToolScreenshotRaw(page, options, opts));
}

async function captureToolScreenshotRaw(
  page: Page,
  options: { fullPage: boolean; type: 'png' | 'jpeg'; maxWidth?: number; offscreen: boolean },
  opts: CaptureOptions
): Promise<{ bytes: Buffer | undefined; scaled?: boolean }> {
  const { fullPage, type, maxWidth, offscreen } = options;
  if (offscreen && !opts.isExternal && (fullPage || maxWidth || !opts.driverCapture)) {
    const bytes = await captureScaledBytes(page, type, fullPage, maxWidth, true, opts);
    return { bytes, scaled: maxWidth ? true : undefined };
  }
  let bytes: Buffer | undefined;
  // Playwright's own prepares the page for its picture with scripts, which a page that waits for its next document does not run.
  if (opts.isExternal || layoutOf(page) || !fullPage && awaitedDocument(page)) {
    bytes = fullPage
      ? await captureScaledBytes(page, type, true, maxWidth, false, opts).catch(() => undefined)
      : await cdpCapture(page, { format: type, ...(type === 'jpeg' ? { quality: 80 } : {}) }, 6000).catch(() => undefined);
  } else {
    if (!offscreen) bytes = await page.screenshot({ type, fullPage, caret: 'initial', timeout: 8000, ...(type === 'jpeg' ? { quality: 80 } : {}) }).catch(() => undefined);
    if (!bytes && opts.driverCapture) {
      if (fullPage) {
        bytes = await captureScaledBytes(page, type, true, maxWidth, true, opts);
      } else {
        const targetId = await opts.targetIdOf(page);
        if (targetId) {
          const b64 = await opts.driverCapture(targetId, { format: type, ...(type === 'jpeg' ? { quality: 80 } : {}) });
          if (b64) bytes = Buffer.from(b64, 'base64');
        }
      }
    }
  }
  let scaled: boolean | undefined;
  const size = bytes ? imageSize(bytes) : undefined;
  if (bytes && maxWidth && size && size.width > maxWidth) {
    const smaller = await captureScaledBytes(page, type, fullPage, maxWidth, false, opts).catch(() => undefined);
    scaled = Boolean(smaller);
    if (smaller) bytes = smaller;
  }
  return { bytes, scaled };
}
