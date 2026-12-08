import { redactUrl, type AuditLog } from '../audit/AuditLog.js';
import { SYSTEM_ACTOR } from '../audit/Actor.js';
import { usage } from '../errors.js';
import type { Page } from 'playwright-core';

export async function recordVisit(audit: AuditLog, page: Page, pageId: number, profile: string | undefined, rawUrl: string) {
  const url = new URL(rawUrl);
  if (!['http:', 'https:'].includes(url.protocol)) return;
  url.username = '';
  url.password = '';
  await page.waitForLoadState('domcontentloaded', { timeout: 3000 }).catch(() => undefined);
  const title = page.url() === rawUrl ? await page.title().catch(() => '') : '';
  audit.record({ actor: SYSTEM_ACTOR, action: 'history.visit', status: 'info', pageId, profile, after: { url: redactUrl(url.href), title } });
}

export async function searchHistory(audit: AuditLog, options: { query?: string; since?: string; until?: string; limit?: number }) {
  const { query = '', since, until, limit = 50 } = options;
  const start = since ? new Date(since).toISOString() : '';
  const end = until ? new Date(until).toISOString() : undefined;
  if (end && end < start) throw usage('until must be on or after since.');
  const needle = query.toLowerCase();
  const events = await audit.read(start);
  const visits = events.filter(event => event.action === 'history.visit' && event.after &&
    (!end || event.timestamp <= end) && [event.after.title, event.after.url].some(value => value.toLowerCase().includes(needle)));
  return {
    total: visits.length,
    visits: visits.slice(-limit).reverse().map(event => ({
      ...event.after!, at: event.timestamp, page: event.pageId, profile: event.profile ?? 'default'
    }))
  };
}
