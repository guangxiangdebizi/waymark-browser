import type { AuditEvent } from '../audit/AuditLog.js';
import { agentLabel } from '../audit/Actor.js';
import { assignSessions, sessionReport, isIdle, ledgerCallKey, withFailedCalls, type SessionSummary, DEFAULT_ASSUMPTIONS, type EstimateAssumptions } from './Insights.js';

/** Agent → session → tab → step: the hierarchy the management window browses. */
export interface ProvenanceTree {
  agents: Array<{ agent: string; label: string; sessions: SessionSummary[]; calls: number; actions: number; failures: number; lastSeen: string; identity: Record<string, number> }>;
}

export function buildProvenance(events: AuditEvent[], options: { days?: number; agent?: string; q?: string; now?: number; assumptions?: Partial<EstimateAssumptions> } = {}): ProvenanceTree {
  const report = sessionReport(events, { days: options.days ?? 30, agent: options.agent, now: options.now, assumptions: options.assumptions });
  const q = options.q?.toLowerCase().trim();
  let sessions = report.sessions;
  if (q) {
    const steps = assignSessions(events, report.assumptions.sessionGapMinutes);
    const matching = new Set(steps.filter(s => JSON.stringify([s.event.action, s.event.before?.url, s.event.after?.url, s.event.before?.title, s.event.after?.title, s.event.error, s.event.session, s.event.id, s.event.actor?.window]).toLowerCase().includes(q)).map(s => s.sessionKey));
    sessions = sessions.filter(s => matching.has(s.key) || s.label.toLowerCase().includes(q) || s.agent.includes(q));
  }
  const agents = new Map<string, ProvenanceTree['agents'][number]>();
  for (const session of sessions) {
    const entry = agents.get(session.agent) ?? { agent: session.agent, label: agentLabel(session.agent), sessions: [], calls: 0, actions: 0, failures: 0, lastSeen: session.end, identity: {} };
    entry.sessions.push(session);
    entry.calls += session.calls; entry.actions += session.actions; entry.failures += session.failures;
    entry.identity[session.identity] = (entry.identity[session.identity] ?? 0) + 1;
    if (session.end > entry.lastSeen) entry.lastSeen = session.end;
    agents.set(session.agent, entry);
  }
  return { agents: [...agents.values()].sort((a, b) => b.lastSeen.localeCompare(a.lastSeen)) };
}

export interface SessionDetail {
  session: SessionSummary;
  tabs: Array<{ tab: string; pageId: number; openedBy?: string; openedHere: boolean; firstUrl?: string; lastUrl?: string; lastTitle?: string; steps: number; screenshots: number }>;
  timeline: Array<AuditEvent & { tool?: string; responseChars?: number }>;
}

/** One session's tabs and step-by-step timeline (oldest first). Idle behaviour on its tabs is included on request. */
export function sessionDetail(rawEvents: AuditEvent[], key: string, options: { idle?: boolean; gapMinutes?: number } = {}): SessionDetail | undefined {
  const events = withFailedCalls(rawEvents);
  const steps = assignSessions(events, options.gapMinutes ?? DEFAULT_ASSUMPTIONS.sessionGapMinutes);
  const mine = steps.filter(step => step.sessionKey === key);
  if (!mine.length) return undefined;
  // The subset holds exactly this session's events, so it summarizes to one session (inferred keys are renumbered).
  const report = sessionReport(mine.map(s => s.event).filter(e => !(e.detail as { fromCall?: boolean })?.fromCall), { days: 36500, assumptions: { sessionGapMinutes: options.gapMinutes ?? DEFAULT_ASSUMPTIONS.sessionGapMinutes } });
  const session = report.sessions.find(s => s.key === key) ?? report.sessions[0];
  if (!session) return undefined;
  session.key = key;
  const tabKeys = new Set(mine.map(s => s.tab).filter((tab): tab is string => Boolean(tab)));
  const calls = new Map<string, { tool?: string; responseChars?: number }>();
  for (const { event } of mine) {
    const id = ledgerCallKey(event);
    if (event.action === 'mcp.call' && id) calls.set(id, event.detail as { tool?: string; responseChars?: number });
  }
  const ids = new Set(mine.map(s => s.event.id));
  const timeline = events.filter(event => (ids.has(event.id) && event.action !== 'mcp.call' && event.action !== 'tabs.list' && event.action !== 'trace.screenshot')
    || (options.idle && isIdle(event.action) && tabKeys.has(`${event.run}:${event.pageId}`) && event.timestamp >= session.start && event.timestamp <= session.end))
    .map(event => { const id = ledgerCallKey(event), call = id && calls.get(id); return call ? { ...event, tool: call.tool, responseChars: call.responseChars } : event; });
  return { session, tabs: sessionTabs(events, tabKeys, ids), timeline };
}

/** One ledger pass for all tabs. The opener may belong to another session, but its places and steps do not. */
function sessionTabs(events: AuditEvent[], tabKeys: Set<string>, ids: Set<string>): SessionDetail['tabs'] {
  const tabs = new Map<string, SessionDetail['tabs'][number]>();
  for (const tab of tabKeys) {
    tabs.set(tab, {
      tab, pageId: Number(tab.split(':')[1]), openedBy: undefined, openedHere: false,
      firstUrl: undefined, lastUrl: undefined, lastTitle: undefined, steps: 0, screenshots: 0
    });
  }
  const opened = new Set<string>();
  for (const event of events) {
    if (event.action === 'trace.screenshot' || !event.run || event.pageId === undefined) continue;
    const tab = tabs.get(`${event.run}:${event.pageId}`);
    if (!tab) continue;
    const mine = ids.has(event.id);
    if (event.action === 'tabs.new' && !opened.has(tab.tab)) {
      opened.add(tab.tab);
      tab.openedBy = event.actor ? agentLabel(event.actor.agent) : undefined;
      tab.openedHere = mine;
    }
    if (!mine) continue;
    const place = event.after ?? event.before;
    if (place) {
      tab.firstUrl ??= place.url;
      tab.lastUrl = place.url;
      tab.lastTitle = place.title;
    }
    if (event.action !== 'mcp.call') tab.steps++;
    if (event.screenshot) tab.screenshots++;
  }
  return [...tabs.values()];
}
