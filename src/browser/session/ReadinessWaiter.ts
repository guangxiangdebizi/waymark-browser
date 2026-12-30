import type { Page, Request, Response } from 'playwright-core';
import { redactUrl } from '../../audit/AuditLog.js';
import type { ReadyWhenSpec, SlowResource } from '../../core/options.js';
import { deadlineError, usedUp, limitMs } from '../../core/deadline.js';
import type { DownloadRecord } from '../Downloads.js';
import { DEEP_DOM_SOURCE, DEEP_TEXT_SOURCE } from '../perception/deepDom.js';
import { cutOffByApp } from './appLinks.js';
import { noteSending, noteSent } from './dispatchLog.js';
import { watchForDownload, type DownloadNavResult } from './downloadNavigation.js';

const SLOW_RESOURCE_LIMIT = 5;

export interface CommitNavOptions {
  commitTimeoutMs?: number;
  readinessBudgetMs?: number;
  readyWhen?: ReadyWhenSpec;
}

export interface CommitNavResult {
  response: Response | null;
  committed: true;
  outcome: 'complete' | 'partial';
  readyState: string;
  matchedReadyWhen?: boolean;
  slowResources: SlowResource[];
}

export type NavResult = CommitNavResult | DownloadNavResult;

/** What a caller is told when the address was a file: the saved download, or why it was not saved. */
export interface DownloadOutcome {
  outcome: 'download';
  downloadId?: string;
  filename?: string;
  bytes?: number;
  download: DownloadRecord | { status: 'not_saved'; url?: string; error: string };
  hint: string;
}

/** What a caller is told of how far the page got. */
export interface NavOutcome extends Partial<Omit<DownloadOutcome, 'outcome'>> { outcome?: 'complete' | 'partial' | 'download'; readyState?: string; matchedReadyWhen?: boolean; slowResources?: SlowResource[] }

export function navOutcome(result: CommitNavResult): NavOutcome {
  return {
    outcome: result.outcome, readyState: result.readyState,
    ...(result.matchedReadyWhen !== undefined ? { matchedReadyWhen: result.matchedReadyWhen } : {}),
    ...(result.slowResources.length ? { slowResources: result.slowResources } : {}),
  };
}

function hostOf(url: string): string {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ''; }
}

function withFastTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.catch(() => fallback),
    new Promise<T>(resolve => {
      timer = setTimeout(() => resolve(fallback), ms);
      timer.unref?.();
    }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
}

function trackSubresources(page: Page) {
  const pending = new Map<Request, { url: string; resourceType: string; startedAt: number }>();
  if (typeof (page as { on?: unknown }).on !== 'function') {
    return { snapshot: (_minElapsedMs = 200): SlowResource[] => [], stop: () => undefined };
  }
  const onRequest = (req: Request) => {
    try {
      if (req.isNavigationRequest() && req.frame() === page.mainFrame()) return;
      const url = req.url();
      if (!/^https?:/i.test(url)) return;
      pending.set(req, { url, resourceType: req.resourceType?.() ?? 'other', startedAt: Date.now() });
    } catch { /* ignore detached request */ }
  };
  const onDone = (req: Request) => { pending.delete(req); };
  page.on('request', onRequest);
  page.on('requestfinished', onDone);
  page.on('requestfailed', onDone);
  return {
    snapshot(minElapsedMs = 150): SlowResource[] {
      const now = Date.now();
      const slow: SlowResource[] = [];
      for (const item of pending.values()) {
        const elapsedMs = now - item.startedAt;
        if (elapsedMs < minElapsedMs) continue;
        slow.push({
          url: redactUrl(item.url),
          host: hostOf(item.url),
          resourceType: item.resourceType,
          elapsedMs,
        });
      }
      slow.sort((a, b) => b.elapsedMs - a.elapsedMs);
      return slow.slice(0, SLOW_RESOURCE_LIMIT);
    },
    stop() {
      page.off('request', onRequest);
      page.off('requestfinished', onDone);
      page.off('requestfailed', onDone);
      pending.clear();
    },
  };
}

/** Visible text that makes a parsed document worth reading before its subresources finish. */
export const READABLE_TEXT_CHARS = 80;

/** The text a person sees, that in open shadow roots included (#164). */
const READABLE_STATE_JS = `(() => {${DEEP_DOM_SOURCE}${DEEP_TEXT_SOURCE}
    return { readyState: document.readyState, textLength: document.body ? deepText(document.body).trim().length : 0 };
  })()`;

/**
 * `readyWhen: { readable: true }` (issue #64): the main document's HTML has been parsed to the end
 * (readyState is no longer "loading", so a streamed server-rendered page has sent its whole body) and it shows
 * text; a page that is complete counts even with little text. Text alone is not enough: a streaming page shows its
 * header and navigation long before the results it streams after them.
 */
export function isReadable(state: { readyState: string; textLength: number }): boolean {
  if (state.readyState === 'loading') return false;
  return state.textLength >= READABLE_TEXT_CHARS || state.readyState === 'complete';
}

async function waitForReadyWhen(page: Page, spec: ReadyWhenSpec, budgetMs: number): Promise<boolean> {
  const normalized = typeof spec === 'string' ? { selector: spec } : spec;
  const timeout = limitMs(Math.max(50, normalized.timeoutMs ?? budgetMs));
  if (normalized.selector) {
    return await page.locator(normalized.selector).first().waitFor({ state: 'attached', timeout }).then(() => true, () => false);
  }
  if (normalized.text) {
    return await page.getByText(normalized.text).first().waitFor({ state: 'attached', timeout }).then(() => true, () => false);
  }
  if (normalized.readable) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const ok = await withFastTimeout(
        (page.evaluate(READABLE_STATE_JS) as Promise<{ readyState: string; textLength: number }>).then(isReadable),
        400,
        false
      );
      if (ok) return true;
      await new Promise(r => setTimeout(r, 100));
    }
    return false;
  }
  return await page.waitForLoadState('domcontentloaded', { timeout }).then(() => true, () => false);
}

/**
 * Issue #17: Navigate up to `commit`, then wait for DOM readiness (or caller `readyWhen`) within a bounded budget.
 *
 * - Pre-commit network/proxy/DNS/TLS failures throw immediately as typed network errors.
 * - Post-commit sub-resource stalls (e.g., third-party sync `<script src>` hanging for 60 s after HTML body already
 *   arrived) return a typed `outcome: 'partial'` result with `readyState` and `slowResources` instead of discarding a
 *   readable page with `NAVIGATION_FAILED`.
 * - A response that is a download returns `outcome: 'download'`: nothing committed, nothing failed (#84).
 */
export function gotoCommitWithReadiness(page: Page, url: string, options: CommitNavOptions = {}): Promise<NavResult> {
  return commitWithReadiness(page, wait => page.goto(url, wait), options);
}

/** The same for any main-frame navigation (back, forward, reload): `start` begins it and resolves when it commits. */
export async function commitWithReadiness(
  page: Page,
  start: (wait: { waitUntil: 'commit' | 'domcontentloaded'; timeout?: number }) => Promise<Response | null>,
  options: CommitNavOptions = {}
): Promise<NavResult> {
  // Synthetic test doubles without waitForLoadState fall back to standard domcontentloaded goto.
  if (typeof (page as { waitForLoadState?: unknown }).waitForLoadState !== 'function') {
    const response = await start({ waitUntil: 'domcontentloaded' });
    return { response, committed: true, outcome: 'complete', readyState: 'interactive', slowResources: [] };
  }
  const tracker = trackSubresources(page), downloads = watchForDownload(page), cut = cutOffByApp(page);
  const commitTimeout = Math.max(500, options.commitTimeoutMs ?? 30000);
  const readinessBudget = Math.max(100, options.readinessBudgetMs ?? 8000);
  await noteSending();
  try {
    let response: Response | null;
    try { response = await start({ waitUntil: 'commit', timeout: limitMs(commitTimeout) }); }
    catch (error) {
      const download = await downloads.from(error);
      if (download) return download;
      if (!usedUp()) throw error;
      // The caller's time is up, which says nothing about the site or the network. What has not arrived stays out of the tab.
      void page.evaluate('window.stop()').catch(() => undefined);
      throw deadlineError({ dispatched: 'part', committed: false });
    }
    noteSent();
    let ready = false;
    let matchedReadyWhen: boolean | undefined;
    if (options.readyWhen !== undefined) {
      matchedReadyWhen = await waitForReadyWhen(page, options.readyWhen, readinessBudget);
      ready = matchedReadyWhen;
    } else {
      ready = await Promise.race([page.waitForLoadState('domcontentloaded', { timeout: limitMs(readinessBudget) }).then(() => true, () => false), cut.done.then(() => true)]);
    }
    const readyState = await withFastTimeout(
      page.evaluate(() => document.readyState),
      500,
      ready ? 'interactive' : 'loading'
    );
    const slowResources = ready ? [] : tracker.snapshot(100);
    return {
      response,
      committed: true,
      outcome: ready ? 'complete' : 'partial',
      readyState,
      ...(matchedReadyWhen !== undefined ? { matchedReadyWhen } : {}),
      slowResources,
    };
  } finally {
    tracker.stop();
    downloads.stop();
    cut.stop();
  }
}

/** Safe `page.title()` that will not stall for 30 s if a parser-blocked or busy page takes long to answer. */
export function safePageTitle(page: Page, fallback = '', timeoutMs = 800): Promise<string> {
  return withFastTimeout(page.title(), timeoutMs, fallback);
}
