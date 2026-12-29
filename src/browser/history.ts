import { redactUrl, type AuditEvent, type AuditLog } from '../audit/AuditLog.js';
import { SYSTEM_ACTOR } from '../audit/Actor.js';
import { entryWith } from '../audit/ledgerRead.js';
import { recordVisible } from '../core/auth/access.js';
import { usage, WaymarkError } from '../errors.js';
import type { Page } from 'playwright-core';

export async function recordVisit(audit: AuditLog, page: Page, pageId: number, profile: string | undefined, rawUrl: string, taskId?: string) {
  const url = new URL(rawUrl);
  if (!['http:', 'https:'].includes(url.protocol)) return;
  url.username = '';
  url.password = '';
  await page.waitForLoadState('domcontentloaded', { timeout: 3000 }).catch(() => undefined);
  const title = page.url() === rawUrl ? await page.title().catch(() => '') : '';
  audit.record({ actor: { ...SYSTEM_ACTOR, taskId }, action: 'history.visit', status: 'info', pageId, profile, after: { url: redactUrl(url.href), title } });
}

const ownedVisit = (event: AuditEvent, taskId?: string) => taskId !== undefined && event.actor?.taskId === taskId;

export function historyVisibleInAudit(event: AuditEvent, taskId: string | undefined, forbidCrossTask: boolean) {
  return recordVisible(event) && (event.action !== 'history.visit' || !forbidCrossTask || ownedVisit(event, taskId));
}

type HistoryQuery = { query?: string; since?: string; until?: string; limit?: number; scope?: 'mine' | 'all' };

/** `began`: when the task did. */
export async function searchHistory(audit: AuditLog, options: HistoryQuery, taskId?: string, forbidCrossTask = false, began?: string) {
  const { query = '', since, until, limit = 50, scope = 'mine' } = options;
  if (scope === 'all' && forbidCrossTask) {
    throw new WaymarkError('TAB_OWNED_BY_OTHER_TASK', 'Cross-task browsing history is disabled. Use history with scope "mine".');
  }
  if (scope === 'mine' && !taskId) return { total: 0, visits: [] };
  const start = since ? new Date(since).toISOString() : '';
  const end = until ? new Date(until).toISOString() : undefined;
  if (end && end < start) throw usage('until must be on or after since.');
  const needle = query.toLowerCase();
  // A task has no visits from before it began. A day more, in case the clock was put back since.
  const from = start || (scope === 'mine' && began ? new Date(Date.parse(began) - 86_400_000).toISOString() : '');
  const visits = await audit.read(from, event => event.action === 'history.visit' && !!event.after &&
    (scope === 'all' ? recordVisible(event) : ownedVisit(event, taskId)) &&
    (!end || event.timestamp <= end) && [event.after.title, event.after.url].some(value => value.toLowerCase().includes(needle)),
  scope === 'all' ? entryWith('action', 'history.visit') : entryWith('taskId', taskId!));
  return {
    total: visits.length,
    visits: visits.slice(-limit).reverse().map(event => ({
      ...event.after!, at: event.timestamp, page: event.pageId, profile: event.profile ?? 'default'
    }))
  };
}
