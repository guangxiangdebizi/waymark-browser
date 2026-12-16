import type { Page } from 'playwright-core';
import { imageSize } from './imageSize.js';

export interface CaptureOptions {
  isExternal: boolean;
  targetIdOf: (page: Page) => Promise<string | undefined>;
  driverCapture?: (targetId: string, params: Record<string, unknown>) => Promise<string>;
}

async function cdpCapture(page: Page, params: Record<string, unknown>, timeoutMs = 5000): Promise<Buffer | undefined> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const shot = await Promise.race([
      cdp.send('Page.captureScreenshot', params as any),
      new Promise<undefined>((_, reject) => setTimeout(() => reject(new Error('CDP screenshot timeout')), timeoutMs))
    ]);
    return shot?.data ? Buffer.from(shot.data, 'base64') : undefined;
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

export async function captureAuditBytes(page: Page, quality: number, opts: CaptureOptions): Promise<Buffer | undefined> {
  if (!opts.isExternal && opts.driverCapture) {
    try {
      const targetId = await opts.targetIdOf(page);
      if (targetId) {
        const b64 = await opts.driverCapture(targetId, { format: 'jpeg', quality });
        if (b64) return Buffer.from(b64, 'base64');
      }
    } catch { /* fall through to page/CDP capture */ }
  }
  if (opts.isExternal) {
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
  const targetId = offscreen && !opts.isExternal && opts.driverCapture ? await opts.targetIdOf(page) : undefined;
  const cdp = targetId ? undefined : await page.context().newCDPSession(page);
  try {
    const shoot = async (scale: number) => {
      const params = { format: type, ...(type === 'jpeg' ? { quality: 80 } : {}), clip: { ...clip, scale }, captureBeyondViewport: fullPage || Boolean(targetId) };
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
  const { fullPage, type, maxWidth, offscreen } = options;
  if (offscreen && !opts.isExternal && (fullPage || maxWidth || !opts.driverCapture)) {
    const bytes = await captureScaledBytes(page, type, fullPage, maxWidth, true, opts);
    return { bytes, scaled: maxWidth ? true : undefined };
  }
  let bytes: Buffer | undefined;
  if (opts.isExternal) {
    bytes = fullPage
      ? await captureScaledBytes(page, type, true, maxWidth, false, opts).catch(() => undefined)
      : await cdpCapture(page, { format: type, ...(type === 'jpeg' ? { quality: 80 } : {}) }, 6000).catch(() => undefined);
  } else {
    if (!offscreen) bytes = await page.screenshot({ type, fullPage, timeout: 8000, ...(type === 'jpeg' ? { quality: 80 } : {}) }).catch(() => undefined);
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
