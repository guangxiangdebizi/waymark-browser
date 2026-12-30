import type { Frame, Page, Request } from 'playwright-core';
import { redactUrl } from '../../audit/AuditLog.js';
import { appAddress } from '../../core/appAddress.js';

/** The document a tab has asked for and not got yet. */
export interface AwaitedDocument { url: string; since: number }

const awaited = new WeakMap<Page, AwaitedDocument>();
/** A redirect goes on with the same wait. */
const begun = new WeakMap<Request, number>();
/** The document each frame of a page has asked for and does not show yet. `until`: when one that was answered counts as not coming (a download, an answer without a page). */
const underWay = new WeakMap<Page, Map<Frame, { origin: string; until: number }>>();
/** From the head of an answer until the frame has the new address. A computer under load takes seconds for it. */
const ARRIVES_MS = 10_000;

/**
 * Follows which document a tab waits for (#284). From the request to its answer Chrome holds back every DevTools command
 * for the page that is still shown: scripts, its DOM, its frame tree. Input, pictures and another address work as ever
 * (measured on Chrome 159). So whoever wants to ask the page something can know beforehand that no answer will come.
 */
export function followDocuments(page: Page): void {
  page.on('request', request => {
    // There is no document behind the address of an app (appLinks.ts).
    if (!request.isNavigationRequest() || appAddress(request.url())) return;
    noteUnderWay(page, request);
    if (!isMain(request, page)) return;
    const from = request.redirectedFrom(), since = (from && begun.get(from)) ?? Date.now(), next = { url: redactUrl(request.url()), since };
    begun.set(request, since);
    awaited.set(page, next);
    const over = () => { if (awaited.get(page) === next) awaited.delete(page); };
    // The head of an answer, or that none will come: a failure, an answer without a page, another address.
    void request.response().then(over, over);
  });
}
function noteUnderWay(page: Page, request: Request): void {
  let frame: Frame;
  try { frame = request.frame(); } catch { frame = page.mainFrame(); }
  const frames = underWay.get(page) ?? new Map(), next = { origin: originOf(request.url()), until: Infinity };
  underWay.set(page, frames.set(frame, next));
  const over = () => { next.until = Date.now() + ARRIVES_MS; };
  void request.response().then(over, over);
}
const originOf = (url: string): string => { try { return new URL(url).origin; } catch { return ''; } };

/** The sites a tab is on its way to. Its address and those of its frames still name the ones before. */
export function originsUnderWay(page: Page): string[] {
  const frames = underWay.get(page);
  if (!frames) return [];
  for (const [frame, { origin, until }] of frames) if (until < Date.now() || frame.isDetached() || until < Infinity && originOf(frame.url()) === origin) frames.delete(frame);
  return [...frames.values()].map(({ origin }) => origin);
}
const isMain = (request: Request, page: Page): boolean => { try { return request.frame() === page.mainFrame(); } catch { return false; } };

export const awaitedDocument = (page: Page | undefined): AwaitedDocument | undefined => page && awaited.get(page);
export const waitsFor = ({ url, since }: AwaitedDocument): string => `The tab is still waiting for ${url} (${Math.round((Date.now() - since) / 1000)} s)`;
/** For a reply. */
export const waitingFor = ({ url, since }: AwaitedDocument) => ({ url, ms: Date.now() - since });
