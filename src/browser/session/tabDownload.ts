import type { Page } from 'playwright-core';
import { redactUrl } from '../../audit/AuditLog.js';
import { DEFAULT_TIMEOUT_MS, downloadDetail, sanitizeFileName, type DownloadRecord } from '../Downloads.js';
import { ownRequests } from '../network/ProfileTransport.js';
import { bounded, message } from '../runtimeHelpers.js';
import type { DownloadNavResult } from './downloadNavigation.js';
import type { DownloadOutcome } from './ReadinessWaiter.js';
import type { RuntimeState } from './RuntimeState.js';

/** Save one address with the tab's cookies and user agent, under the owner's download settings. */
export async function fetchForTab(s: RuntimeState, pageId: number, page: Page, input: { url: string; referer?: string; maxBytes?: number; timeoutMs?: number }): Promise<DownloadRecord> {
  const profile = await s.profileOf(pageId), jar = await s.jarFor(profile);
  // A page that hangs cannot answer; the file does not depend on it.
  const userAgent = await bounded(page.evaluate(() => navigator.userAgent), 2000).catch(() => undefined);
  return await s.downloads.fetch({
    ...input, pageId, profile, userAgent, fetch: ownRequests(s.config, profile, s.fetchFor(profile)),
    refuseOrigins: [`http://${s.config.server.host}:${s.config.server.port}`],
    cookies: async url => (await jar.cookies([url])).map(cookie => `${cookie.name}=${cookie.value}`).join('; ')
  });
}

/**
 * The answer to a navigation that turned into a download (#84): the file saved as the download tool saves it, or, when
 * the owner's settings or the server do not allow that, why not. Never an error: the tab still shows what it showed.
 */
export async function saveNavigationDownload(s: RuntimeState, pageId: number, page: Page, nav: DownloadNavResult, requested?: string): Promise<DownloadOutcome> {
  const url = requested ?? nav.url ?? '', start = Date.now();
  const kept = 'This address is a file, not a page; the tab still shows what it showed before.';
  try {
    s.writeGuard(pageId);
    s.assertAllowed(pageId);
    // With the 30 s a navigation may take, this stays inside the tool deadline whatever limit the owner set.
    const record = await fetchForTab(s, pageId, page, { url, timeoutMs: DEFAULT_TIMEOUT_MS });
    s.audit.record({ pageId, action: 'download', target: { url }, durationMs: Date.now() - start, status: record.status === 'saved' ? 'success' : 'warning', detail: downloadDetail(record) });
    const hint = record.status === 'saved' ? `${kept} Read the file with download {"action": "get", "id": "${record.id}"}.` : `${kept} ${record.note ?? 'The file is quarantined.'}`;
    return { outcome: 'download', downloadId: record.id, filename: record.name, bytes: record.bytes, download: record, hint };
  } catch (error) {
    const address = redactUrl(url);
    s.audit.record({ pageId, action: 'download', target: { url: address }, durationMs: Date.now() - start, status: 'failure', error: message(error) });
    return {
      outcome: 'download', filename: nav.suggestedName ? sanitizeFileName(nav.suggestedName) : undefined, download: { status: 'not_saved', url: address, error: message(error) },
      hint: `${kept} It was not saved (${message(error)}). To try again: download {"page": ${pageId}, "url": "..."}.`
    };
  }
}
