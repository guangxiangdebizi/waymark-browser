import type { CDPSession, Page, Route } from 'playwright-core';
import { ATTEMPT_HEADER, OP_HEADER } from './adapters/types.js';

/**
 * Protocol navigation (review r6 §2.5), enforced before a request leaves the browser rather than detected after:
 * - every request of the browser context that does not come from the attempt's own page is aborted: popups,
 *   window.open, target=_blank, other tabs, and requests no frame can be named for (Playwright cannot name the frame of
 *   a popup's first request, nor of a service worker's requests);
 * - every request of the attempt page (main frame, same-process frames, subresources, fetch, form posts, meta refresh)
 *   to an origin the task does not allow is aborted, and so is every redirect hop: Playwright routing sees only the
 *   first request of a redirect chain, so a DevTools Fetch session on the page pauses each hop at the request stage;
 * - allowed requests carry the attempt and operation headers on every hop (source binding, review r6 §2.3).
 * The guard also counts what the step executor needs to stop a call (review r6 §2.6): pages opened, downloads started,
 * and names the tab's current document (main frame id and loader id, new on every cross-document navigation).
 *
 * Not covered (README limitations): a service worker that is already active could answer the page from its cache
 * without a network request. Storage of the allowed origins (service worker registrations included) is cleared before
 * each attempt and a new registration's script request has no page frame, so it is aborted; this is not proven for
 * every Chromium version.
 */
export interface AttemptGuard {
  blocked(): string[];
  pagesOpened(): number;
  downloads(): number;
  document(): Promise<string>;
  release(): Promise<void>;
}

const passThrough = (url: string) => /^(data|blob|about):/.test(url);
const originOf = (url: string) => { try { return new URL(url).origin; } catch { return ''; } };
/** The HTTP origin a WebSocket address belongs to (ws -> http, wss -> https). */
const wsOrigin = (url: string) => originOf(url.replace(/^ws(s?):/i, 'http$1:'));

interface Paused { requestId: string; request: { url: string; headers: Record<string, string> }; resourceType?: string; responseStatusCode?: number; responseStatusText?: string; responseHeaders?: Array<{ name: string; value: string }> }

/**
 * Review r7 §2.4 (网络): the WebSocket handshake is not an HTTP request that Playwright routing or the DevTools Fetch
 * domain pause, and Network.setBlockedURLs did not stop it (measured: page and worker); Playwright's WebSocket routes
 * do not work in the runtime's context (their page binding is missing: every WebSocket, allowed ones too, throws). So
 * every document and worker script the attempt page loads carries a Content-Security-Policy whose connect-src is the
 * task's origins (added at the response stage with Fetch.fulfillRequest; Fetch.continueResponse header edits were not
 * applied by this Chrome). The renderer refuses any other WebSocket, fetch, beacon or EventSource before a connection
 * exists: in the page, its frames, about:blank pages it opens (they inherit the policy) and workers it starts (blob
 * workers inherit it, script workers get it with their script). Refusals in the page are counted from its DevTools
 * log ("csp <origin>"); refusals inside a worker are prevented but not counted.
 */
const CSP_REFUSAL = /Refused to connect to '([^']+)'/;

export async function guardAttempt(page: Page, allowed: readonly string[], tag?: { attempt_id: string; op: () => string | null }): Promise<AttemptGuard> {
  const context = page.context(), blocked: string[] = [];
  const csp = `connect-src ${allowed.flatMap(origin => [origin, origin.replace(/^http/, 'ws')]).join(' ')}`;
  let pages = 0, downloads = 0;
  const tags = (): Record<string, string> => tag ? { [ATTEMPT_HEADER]: tag.attempt_id, [OP_HEADER]: tag.op() ?? '' } : {};
  const ownPage = (route: Route) => { try { return route.request().frame().page() === page; } catch { return false; } };
  const handler = (route: Route) => {
    const url = route.request().url();
    if (!ownPage(route)) { blocked.push(`other-page ${originOf(url) || url.slice(0, 40)}`); return route.abort('blockedbyclient'); }
    if (passThrough(url)) return route.continue();
    if (!allowed.includes(originOf(url))) { blocked.push(originOf(url) || url.slice(0, 40)); return route.abort('blockedbyclient'); }
    return route.continue({ headers: { ...route.request().headers(), ...tags() } });
  };
  await context.route('**/*', handler);
  const cdp: CDPSession = await context.newCDPSession(page);
  /** Response stage of a document or worker script: the same response, plus the attempt's connect-src policy. */
  const withPolicy = async (e: Paused) => {
    const status = e.responseStatusCode!;
    if (status >= 300 && status < 400) { await cdp.send('Fetch.continueRequest', { requestId: e.requestId }); return; }
    const body = await cdp.send('Fetch.getResponseBody', { requestId: e.requestId }) as { body: string; base64Encoded: boolean };
    await cdp.send('Fetch.fulfillRequest', { requestId: e.requestId, responseCode: status, ...(e.responseStatusText ? { responsePhrase: e.responseStatusText } : {}), responseHeaders: [...(e.responseHeaders ?? []), { name: 'Content-Security-Policy', value: csp }], body: body.base64Encoded ? body.body : Buffer.from(body.body).toString('base64') });
  };
  const onPaused = async (e: Paused) => {
    const url = e.request.url;
    try {
      if (e.responseStatusCode !== undefined) {
        // A response we cannot re-deliver with the policy is not delivered at all.
        try { await withPolicy(e); } catch { await cdp.send('Fetch.failRequest', { requestId: e.requestId, errorReason: 'BlockedByClient' }).catch(() => undefined); }
        return;
      }
      if (passThrough(url)) { await cdp.send('Fetch.continueRequest', { requestId: e.requestId }); return; }
      if (!allowed.includes(originOf(url))) { blocked.push(originOf(url) || url.slice(0, 40)); await cdp.send('Fetch.failRequest', { requestId: e.requestId, errorReason: 'BlockedByClient' }); return; }
      const headers = Object.entries({ ...e.request.headers, ...tags() }).map(([name, value]) => ({ name, value }));
      await cdp.send('Fetch.continueRequest', { requestId: e.requestId, headers });
    } catch { /* the request or the page went away */ }
  };
  const paused = (e: Paused) => { void onPaused(e); };
  cdp.on('Fetch.requestPaused', paused);
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }, ...(['Document', 'Script', 'Other'] as const).map(resourceType => ({ urlPattern: '*', resourceType, requestStage: 'Response' as const }))] });
  const refused = (url: string) => blocked.push(`csp ${wsOrigin(url) || url.slice(0, 40)}`);
  const onLog = (e: { entry: { text?: string } }) => { const m = CSP_REFUSAL.exec(e.entry.text ?? ''); if (m) refused(m[1]); };
  const onIssue = (e: { issue: { code?: string; details?: { contentSecurityPolicyIssueDetails?: { blockedURL?: string } } } }) => { const url = e.issue.details?.contentSecurityPolicyIssueDetails?.blockedURL; if (e.issue.code === 'ContentSecurityPolicyIssue' && url) refused(url); };
  cdp.on('Log.entryAdded', onLog);
  cdp.on('Audits.issueAdded', onIssue);
  await cdp.send('Log.enable').catch(() => undefined);
  await cdp.send('Audits.enable').catch(() => undefined);
  const onPage = (other: Page) => { if (other !== page) pages++; };
  const onDownload = () => { downloads++; };
  context.on('page', onPage);
  page.on('download', onDownload);
  return {
    blocked: () => [...blocked],
    pagesOpened: () => pages,
    downloads: () => downloads,
    document: async () => {
      const { frameTree } = await cdp.send('Page.getFrameTree') as { frameTree: { frame: { id: string; loaderId: string } } };
      return `${frameTree.frame.id}:${frameTree.frame.loaderId}`;
    },
    release: async () => {
      cdp.off('Log.entryAdded', onLog);
      cdp.off('Audits.issueAdded', onIssue);
      context.off('page', onPage);
      page.off('download', onDownload);
      cdp.off('Fetch.requestPaused', paused);
      await cdp.send('Fetch.disable').catch(() => undefined);
      await cdp.detach().catch(() => undefined);
      await context.unroute('**/*', handler).catch(() => undefined);
    }
  };
}
