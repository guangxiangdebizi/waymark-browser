import type { Express, Response } from 'express';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { readerZone } from '../core/readerClock.js';
import type { InsightReport } from '../insights/Insights.js';
import { report } from '../insights/reports.js';
import type { AppConfig } from '../types.js';
import { sendInsights } from './tableDownload.js';

/** Provenance: agent -> session -> tab -> step, and the statistics built on it. Read-only, local only. */
export function attachProvenanceApi(app: Express, config: AppConfig, runtime: BrowserRuntime): void {
  const days = (value: unknown, fallback = 30) => Math.min(3650, Math.max(1, Number(value) || fallback));
  const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;
  const since = (d: number, now = Date.now()) => new Date(now - d * 86400000).toISOString();
  const send = (res: Response, json: string | undefined) => { res.type('json').send(json); };
  app.get('/api/agents', async (req, res) => {
    send(res, await report(runtime.audit, 'agents', since(days(req.query.days)), { days: days(req.query.days), agent: text(req.query.agent), q: text(req.query.q), assumptions: config.insights }));
  });
  app.get('/api/sessions/:key', async (req, res) => {
    const options = { idle: req.query.idle === '1', gapMinutes: config.insights?.sessionGapMinutes };
    // Sessions listed in the manager fall inside its window; an older key is looked up in the whole ledger.
    const detail = await report(runtime.audit, 'session', since(days(req.query.days, 90)), req.params.key, options)
      ?? await report(runtime.audit, 'session', '', req.params.key, options);
    if (!detail) res.status(404).json({ error: 'Unknown session' }); else send(res, detail);
  });
  app.get('/api/insights', async (req, res) => {
    const count = days(req.query.days), now = Date.now(), { format } = req.query;
    const found = await report(runtime.audit, 'insights', since(count, now), { days: count, now, agent: text(req.query.agent), session: text(req.query.session), timezone: readerZone(config), assumptions: config.insights });
    if (format === undefined) send(res, found); else sendInsights(res, JSON.parse(found!) as InsightReport, format, config.uiLanguage);
  });
}
