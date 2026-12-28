import assert from 'node:assert/strict';
import test from 'node:test';
import type { AuditEvent, AuditLog } from '../src/audit/AuditLog.js';
import { computeInsights, METRICS, registerMetric, savedTokensInWindow } from '../src/insights/Insights.js';

const since = '2026-01-01T00:00:00.000Z', until = '2026-01-02T00:00:00.000Z';
function row(action: string, detail: unknown, id: string, status: AuditEvent['status'] = 'success'): AuditEvent {
  return { action, detail, id, sequence: Number(id), timestamp: since, status, session: 'test', run: 'a', pageId: 1,
    actor: { agent: 'test', source: 'declared', transport: 'mcp-http', call: 'c' } };
}
const rows = [
  row('snapshot', { textLength: 100, savedChars: 2 }, '1'),
  row('click', {}, '2'),
  { ...row('snapshot', { textLength: 10 }, '3'), run: 'b' },
  row('mcp.call', { tool: 'act', ok: true, responseChars: 32 }, '4', 'info'),
  row('read', { savedChars: 1, sourceLength: 10, textLength: 9 }, '5'),
  row('read', { sourceLength: 13, textLength: 12 }, '6'),
  row('mcp.call', { tool: 'read', ok: true, responseChars: 6 }, '7', 'info'),
  row('mcp.call', { tool: 'snapshot', ok: false, responseChars: 4 }, '8', 'info'),
  row('batch', { tokensSavedEst: 12 }, '9'),
  row('challenge.resolved_unverified', { reason: 'after OCR' }, '10'),
  { ...row('batch', { tokensSavedEst: 999 }, '11'), timestamp: until }
];
const assumptions = { charsPerToken: 4, screenshotTokens: 30, captchaTokensPerAttempt: 60, captchaAttemptsWithoutOcr: 3 };

test('the first summary streams all five savings estimates and excludes the next window', async () => {
  const audit = { visit: async (from: string, fn: (e: AuditEvent) => void) => { assert.equal(from, since); rows.forEach(fn); } } as AuditLog;
  const expected = { tokensSavedCaptcha: 180, tokensSavedDiffs: 18, tokensSavedTruncation: 1, tokensSavedVsScreenshots: 28, tokensSavedBatch: 12 };
  const report = computeInsights(rows.slice(0, -1), { now: Date.parse(until), assumptions });
  for (const [key, value] of Object.entries(expected)) {
    assert.equal(report.metric(key), value, key);
    assert.equal(report.metrics.find(item => item.id === key)?.estimate, true, key);
  }
  assert.equal(await savedTokensInWindow(audit, since, until, assumptions), 239);
});

test('a registered replacement that needs sessions still gets the full report', async () => {
  const original = METRICS.find(m => m.id === 'tokensSavedBatch')!;
  const audit = { read: async (_from: string, filter: (e: AuditEvent) => boolean) => rows.filter(filter) } as AuditLog;
  try {
    registerMetric({ ...original, compute: ctx => ctx.sessions.size * 10 });
    assert.equal(await savedTokensInWindow(audit, since, until, assumptions), 237);
  } finally { registerMetric(original); }
});

test('a failed call releases its tab and short call ids are local to the run', async () => {
  const events = [
    row('snapshot', { textLength: 400 }, '1'),
    row('click', {}, '2'),
    { ...row('mcp.call', { tool: 'act', ok: true }, '3', 'info'), run: 'other' },
    row('mcp.call', { tool: 'act', ok: false }, '4', 'info'),
    row('mcp.call', { tool: 'act', ok: true }, '5', 'info')
  ];
  const audit = { visit: async (_: string, fn: (e: AuditEvent) => void) => events.forEach(fn) } as AuditLog;
  assert.equal(await savedTokensInWindow(audit, since, until), 0);
});
