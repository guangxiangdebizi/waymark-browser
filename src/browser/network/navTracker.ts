import type { Frame, Page, Response } from 'playwright-core';
import { WaymarkError } from '../../errors.js';
import { routeFor } from '../../profiles.js';
import type { AppConfig } from '../../types.js';
import { classifyNavigationFailure, navFailureFields, navFailureOf, tagNavFailure, type TypedNavFailure } from './navError.js';

export interface NavigationMemory {
  lastRequestedUrl: Map<number, string>;
  lastNavStatus: Map<number, number>;
  lastNavFailure: Map<number, TypedNavFailure>;
}

/** Watches the main document's response during one navigation: whether it committed and its status. */
function watchMainDocument(page: Page) {
  const seen: { committed: boolean; status?: number; errorPage?: boolean } = { committed: false };
  if (typeof (page as { on?: unknown }).on !== 'function') return { seen, stop: () => undefined };
  const onResponse = (response: Response) => {
    try {
      if (!response.request().isNavigationRequest() || response.frame() !== page.mainFrame()) return;
      const status = response.status();
      if (status >= 300 && status < 400) return;
      Object.assign(seen, { committed: true, status });
    } catch { /* the frame went away */ }
  };
  const onFrame = (frame: Frame) => {
    if (frame === page.mainFrame() && /^(chrome-error:|about:neterror)/.test(frame.url())) seen.errorPage = true;
  };
  page.on('response', onResponse);
  page.on('framenavigated', onFrame);
  return { seen, stop: () => { page.off('response', onResponse); page.off('framenavigated', onFrame); } };
}

/**
 * Protocol-level navigation observer: records the requested URL, main-document HTTP status and typed failure layer
 * (`proxy | tls | dns | connect | http | page`) per tab for `navigate` diagnostics and typed `read` outcomes.
 */
export class NavigationTracker {
  constructor(private readonly config: AppConfig, private readonly memory: NavigationMemory) {}

  private viaProxy(profile: string, url: string): boolean {
    try { return routeFor(this.config, profile, url).server.kind === 'proxy'; }
    catch { return false; }
  }

  async run<T>(page: Page, pageId: number | undefined, url: string, profile: string, work: () => Promise<T>): Promise<T> {
    if (pageId !== undefined) {
      this.memory.lastRequestedUrl.set(pageId, url);
      this.memory.lastNavStatus.delete(pageId);
      this.memory.lastNavFailure.delete(pageId);
    }
    const watch = watchMainDocument(page);
    let result: T;
    try { result = await work(); }
    catch (error) {
      if (error instanceof WaymarkError && !navFailureOf(error)) throw error;
      const failure = classifyNavigationFailure(error, {
        committed: watch.seen.committed,
        viaProxy: this.viaProxy(profile, url),
        httpStatus: watch.seen.status
      });
      // A failed request can reject before Chromium commits its error document. Wait for
      // this navigation's event (not the previous error URL) before releasing the gate.
      if (!watch.seen.committed && !watch.seen.errorPage && failure.layer !== 'page' && typeof page.waitForEvent === 'function') {
        await page.waitForEvent('framenavigated', { predicate: frame => frame === page.mainFrame(), timeout: 1000 }).catch(() => undefined);
      }
      tagNavFailure(error, failure);
      if (pageId !== undefined) {
        this.memory.lastNavFailure.set(pageId, failure);
        if (watch.seen.status !== undefined) this.memory.lastNavStatus.set(pageId, watch.seen.status);
      }
      throw error;
    } finally { watch.stop(); }
    const candidate = result as unknown as { response?: Response | null; status?: () => number } | undefined;
    const resp = candidate && typeof candidate === 'object' && 'response' in candidate
      ? candidate.response
      : (candidate && typeof candidate.status === 'function' ? candidate as unknown as Response : undefined);
    const status = watch.seen.status ?? (resp && typeof resp.status === 'function' ? resp.status() : undefined);
    if (pageId !== undefined && status !== undefined) this.memory.lastNavStatus.set(pageId, status);
    return result;
  }

  detailFor(pageId: number): Record<string, unknown> | undefined {
    const failure = this.memory.lastNavFailure.get(pageId), status = this.memory.lastNavStatus.get(pageId);
    if (failure) return navFailureFields(failure);
    return status !== undefined ? { httpStatus: status } : undefined;
  }

  typedError(raw: unknown, pageId: number, built?: WaymarkError): unknown {
    const failure = navFailureOf(raw);
    const base = built ?? raw;
    if (!failure) return base;
    const fields = navFailureFields(failure);
    if (base instanceof WaymarkError) return new WaymarkError(base.code, base.message, { ...base.data, ...fields });
    const timeout = base instanceof Error && base.name === 'TimeoutError';
    return new WaymarkError(timeout ? 'TIMEOUT' : 'NAVIGATION_FAILED', base instanceof Error ? base.message : String(base), { page: pageId, ...fields });
  }
}
