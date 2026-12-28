import { z } from 'zod';
import { IdentityRegistry, agentLabel, identityHint, normalizeAgent, runAs, type Actor } from '../../audit/Actor.js';
import { sessionKey } from '../../audit/AuditLog.js';
import { runtimeBuildInfo } from '../../core/buildInfo.js';
import { exportTable } from '../../core/tableExport.js';
import { createTranslator } from '../../i18n.js';
import { insightsTable } from '../../insights/export.js';
import { computeInsights, serializeReport } from '../../insights/Insights.js';
import { saveTable, tableFormat } from '../tables.js';
import type { RequestExtra, ToolContext } from './context.js';

export function registerSessionTools(ctx: ToolContext, identities: IdentityRegistry, actorFor: (extra?: RequestExtra) => Actor, hasCustomActor: boolean) {
  const { server, runtime, wrap, tasks, assumptions } = ctx;
  server.registerTool('name_session', {
    description: 'Name your task for traceability and optionally label the window or worker. The legacy agent argument does not override the task client identity.',
    inputSchema: { name: z.string().min(1).max(80), category: z.string().optional(), summary: z.string().max(500).optional(), agent: z.string().max(60).optional(), window: z.string().max(80).optional() }
  }, wrap('name_session', async ({ name, category, summary, agent, window }, actor, extra) => {
    if (actor.taskId) tasks?.rename(actor.taskId, name);
    if (hasCustomActor && window) identities.declare({ sessionId: actor.session }, { window });
    else if (!hasCustomActor && (agent || window)) identities.declare({ headers: extra?.requestInfo?.headers, sessionId: extra?.sessionId }, { agent, window });
    const updated = agent || window ? actorFor(extra) : actor;
    if (updated.agent === 'unknown' && !updated.session) runtime.audit.setSession(name);
    else runtime.audit.labelSession(sessionKey(updated), name);
    runAs({ ...updated, call: actor.call, tool: actor.tool }, () => runtime.audit.record({ action: 'session.named', status: 'info', detail: { name, category, summary, agent: agent ? normalizeAgent(agent) : undefined, window } }));
    return { ok: true, session: name, agent: updated.agent, identifiedBy: updated.source };
  }));

  server.registerTool('whoami', {
    description: 'Show the identified client, task ID, group ID, runtime lifecycle state, build version and isolation of this connection.',
    inputSchema: {}
  }, wrap('whoami', async (_args, actor) => {
    const build = runtimeBuildInfo();
    return {
      agent: actor.agent, label: agentLabel(actor.agent), identifiedBy: actor.source, session: actor.session, sessionLabel: runtime.audit.sessionLabel(sessionKey(actor)), window: actor.window, client: actor.client, transport: actor.transport,
      hint: hasCustomActor ? undefined : identityHint(actor), isolation: actor.isolation, taskId: actor.taskId,
      groupId: actor.taskId ? tasks?.get(actor.taskId)?.groupId : undefined,
      lifecycleState: runtime.liveness?.()?.state ?? 'running',
      ...(runtime.safetyStatus ? { safety: runtime.safetyStatus(sessionKey(actor)) } : {}),
      serverVersion: build.version, appDir: build.appDir, pid: build.pid, startedAt: build.startedAt
    };
  }));

  server.registerTool('report_usage', {
    description: 'Report the model tokens (and optionally cost) this session spent, so the Waymark dashboard shows real usage next to its estimates. Report increments, not running totals.',
    inputSchema: { inputTokens: z.number().int().min(0).optional(), outputTokens: z.number().int().min(0).optional(), cachedTokens: z.number().int().min(0).optional(), costUsd: z.number().min(0).optional(), model: z.string().max(80).optional(), task: z.string().max(200).optional() }
  }, wrap('report_usage', async args => { runtime.audit.record({ action: 'usage.reported', status: 'info', detail: args }); return { ok: true }; }));

  server.registerTool('stats', {
    description: 'Waymark activity: work per agent, success rates, CAPTCHA and input counts, token estimates (labelled) and suggestions; with format, saved as a file.',
    inputSchema: { days: z.number().int().min(1).max(3650).optional(), agent: z.string().optional(), mine: z.boolean().optional(), format: tableFormat }
  }, wrap('stats', async ({ days, agent, mine, format }, actor) => {
    const now = Date.now(), events = await runtime.audit.read(new Date(now - (days ?? 30) * 86400000).toISOString());
    const report = computeInsights(events, { days, now, agent: mine ? actor.agent : agent, timezone: runtime.getConfig?.().uiTimezone, assumptions });
    if (format) return await saveTable(runtime, exportTable(format, insightsTable(report, createTranslator(format === 'json' ? 'en' : runtime.getConfig().uiLanguage).t)), 'insights');
    const json = serializeReport(report);
    return { range: json.range, metrics: json.metrics, agents: json.agents, tools: json.tools, failures: json.failures.byCategory, recommendations: json.recommendations, assumptions: json.assumptions };
  }));
}
