import type { Express } from 'express';
import { KNOWN_AGENTS } from '../audit/Actor.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { computeInsights } from '../insights/Insights.js';
import { buildProvenance, sessionDetail } from '../insights/Provenance.js';
import type { AppConfig } from '../types.js';
import { sendInsights } from './tableDownload.js';

/** Provenance: agent -> session -> tab -> step, and the statistics built on it. Read-only, local only. */
export function attachProvenanceApi(app: Express, config: AppConfig, runtime: BrowserRuntime): void {
  const days = (value: unknown, fallback = 30) => Math.min(3650, Math.max(1, Number(value) || fallback));
  const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;
  const since = (d: number) => new Date(Date.now() - d * 86400000).toISOString();
  app.get('/api/agents', async (req, res) => {
    res.json({ ...buildProvenance(await runtime.audit.read(since(days(req.query.days))), { days: days(req.query.days), agent: text(req.query.agent), q: text(req.query.q), assumptions: config.insights }), known: KNOWN_AGENTS.map(({ id, label }) => ({ id, label })) });
  });
  app.get('/api/sessions/:key', async (req, res) => {
    const options = { idle: req.query.idle === '1', gapMinutes: config.insights?.sessionGapMinutes };
    // Sessions listed in the manager fall inside its window; an older key is looked up in the whole ledger.
    const detail = sessionDetail(await runtime.audit.read(since(days(req.query.days, 90))), req.params.key, options)
      ?? sessionDetail(await runtime.audit.read(), req.params.key, options);
    if (!detail) res.status(404).json({ error: 'Unknown session' }); else res.json(detail);
  });
  app.get('/api/insights', async (req, res) => {
    const count = days(req.query.days), now = Date.now();
    const events = await runtime.audit.read(new Date(now - count * 86400000).toISOString());
    sendInsights(res, computeInsights(events, { days: count, now, agent: text(req.query.agent), session: text(req.query.session), timezone: config.uiTimezone, assumptions: config.insights }), req.query.format, config.uiLanguage);
  });
}
