import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { once } from 'node:events';
import type { AuditEvent } from '../src/audit/AuditLog.js';
import { attachProvenanceApi } from '../src/http/provenanceApi.js';
import { computeInsights } from '../src/insights/Insights.js';

const calls = (...times: string[]): AuditEvent[] => times.map((timestamp, i) => ({
  id: String(i), sequence: i, timestamp, action: 'mcp.call', status: 'info', session: 'default',
  actor: { agent: 'codex', source: 'declared', transport: 'cli' }, detail: { tool: 'read', ok: true }
}));

test('the report excludes future events even when they have the same calendar date', () => {
  const now = Date.parse('2026-01-02T12:00:00.000Z');
  const report = computeInsights(calls(...[-86400001, -86400000, 0, 1].map(offset => new Date(now + offset).toISOString())), { days: 1, now });
  assert.equal(report.metric('calls'), 2);
  assert.equal(report.tools[0].calls, 2);
  assert.equal(report.agents[0].lastSeen, report.range.to);
});

test('a rolling day can span three calendar dates when the clock moves forward', () => {
  const events = calls('2026-03-08T07:30:00.000Z', '2026-03-08T10:30:00.000Z', '2026-03-09T07:30:00.000Z');
  const report = computeInsights(events, { days: 1, now: Date.parse(events[2].timestamp), timezone: 'America/Los_Angeles' });
  assert.equal(report.metric('calls'), 3);
  assert.deepEqual(report.daily.map(row => [row.day, row.calls]), [['2026-03-07', 1], ['2026-03-08', 1], ['2026-03-09', 1]]);
  assert.deepEqual([report.heatmap[6][23], report.heatmap[0][3], report.heatmap[1][0]], [1, 1, 1]);
});

test('both occurrences of the repeated hour count towards the same day and hour', () => {
  const events = calls('2026-11-01T08:30:00.000Z', '2026-11-01T09:30:00.000Z');
  const report = computeInsights(events, { days: 1, now: Date.parse('2026-11-02T07:30:00.000Z'), timezone: 'America/Los_Angeles' });
  assert.deepEqual(report.daily.map(row => [row.day, row.calls]), [['2026-11-01', 2]]);
  assert.equal(report.heatmap[0][1], 2);
});

test('the console and downloaded daily breakdown use the configured reader clock', async t => {
  const app = express(), events = calls('2026-01-01T17:00:00.000Z');
  t.mock.method(Date, 'now', () => Date.parse('2026-01-02T12:00:00.000Z'));
  attachProvenanceApi(app, { uiLanguage: 'en', uiTimezone: 'Asia/Shanghai' } as never, { audit: { read: async () => events, bytesSince: () => 0 } } as never);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/api/insights?days=1`;
  const report = await (await fetch(url)).json(), file = await (await fetch(url + '&format=json')).json();
  assert.equal(report.heatmap[5][1], 1);
  assert.deepEqual(report.daily.map(row => row.calls), [0, 1]);
  assert.deepEqual(file.more.find(sheet => sheet.rows[0].day).rows.map(row => [row.day, row.calls]), [['2026-01-01', 0], ['2026-01-02', 1]]);
});
