import type { Page, Request } from 'playwright-core';
import { redactUrl } from '../../audit/AuditLog.js';

/** The document a tab has asked for and not got yet. */
export interface AwaitedDocument { url: string; since: number }

const awaited = new WeakMap<Page, AwaitedDocument>();
/** A redirect goes on with the same wait. */
const begun = new WeakMap<Request, number>();

/**
 * Follows which document a tab waits for (#284). From the request to its answer Chrome holds back every DevTools command
 * for the page that is still shown: scripts, its DOM, its frame tree. Input, pictures and another address work as ever
 * (measured on Chrome 159). So whoever wants to ask the page something can know beforehand that no answer will come.
 */
export function followDocuments(page: Page): void {
  page.on('request', request => {
    if (!request.isNavigationRequest() || !isMain(request, page)) return;
    const from = request.redirectedFrom(), since = (from && begun.get(from)) ?? Date.now(), next = { url: redactUrl(request.url()), since };
    begun.set(request, since);
    awaited.set(page, next);
    const over = () => { if (awaited.get(page) === next) awaited.delete(page); };
    // The head of an answer, or that none will come: a failure, an answer without a page, another address.
    void request.response().then(over, over);
  });
}
const isMain = (request: Request, page: Page): boolean => { try { return request.frame() === page.mainFrame(); } catch { return false; } };

export const awaitedDocument = (page: Page | undefined): AwaitedDocument | undefined => page && awaited.get(page);
export const waitsFor = ({ url, since }: AwaitedDocument): string => `The tab is still waiting for ${url} (${Math.round((Date.now() - since) / 1000)} s)`;
/** For a reply. */
export const waitingFor = ({ url, since }: AwaitedDocument) => ({ url, ms: Date.now() - since });
