import type { AuditEvent } from '../audit/AuditLog.js';
import { leaseStepLabels, neoStepLabels } from './stepLabels.js';

const verbs: Record<string, string> = {
  ...neoStepLabels,
  ...leaseStepLabels,
  'agent.connected': 'Connected the AI client',
  'session.named': 'Named the task',
  'tabs.new': 'Opened a tab',
  'tabs.close': 'Closed a tab',
  'tabs.active': 'Switched tabs',
  'tabs.cross_task': 'Accessed a tab owned by another task',
  'tasks.claim': 'Claimed an object',
  'tasks.conflict': 'Stopped because another task uses this too',
  'safety.confirm': 'Asked for your yes',
  'safety.site_risk': 'Noticed that the site limits access',
  'control.changed': 'Stopped an old call: a person had taken control since it began',
  navigate: 'Opened the page',
  read: 'Read the page',
  snapshot: 'Inspected the page',
  screenshot: 'Captured a screenshot',
  click: 'Clicked',
  fill: 'Filled a field',
  type: 'Typed into a field',
  select: 'Selected an option',
  press: 'Pressed a key',
  scroll: 'Scrolled',
  hover: 'Hovered',
  drag: 'Dragged',
  evaluate: 'Ran page script',
  profiles: 'Checked profile',
  cookies: 'Managed cookies',
  download: 'Downloaded file',
  challenge: 'Checked challenge',
  wait: 'Waited on page',
  request_human_help: 'Requested human help',
  await_human_help: 'Waited for human help'
};

export function describeStep(event: AuditEvent) {
  const place = event.after ?? event.before;
  const detail = event.detail as { ok?: boolean; error?: string } | undefined;
  const action = event.action === 'mcp.call' ? event.actor?.tool ?? event.action : event.action;
  const verb = verbs[action] ?? action.replace(/[._]/g, ' ');
  const mcpFailed = event.action === 'mcp.call' && detail?.ok === false;
  const status = mcpFailed ? 'failure' : (event.status === 'debug' || event.status === 'warning' ? 'info' : event.status);
  const error = event.error ?? (mcpFailed ? detail?.error : undefined);
  return {
    id: event.id,
    at: event.timestamp,
    action,
    text: place?.title ? verb + ': ' + place.title : verb,
    status,
    pageId: event.pageId,
    url: place?.url,
    screenshot: event.screenshot,
    error,
    durationMs: event.durationMs
  };
}

function isNoiseStep(event: AuditEvent, coveredCalls: Set<string>): boolean {
  if (event.action === 'tabs.list') return true;
  // The typed outcome of a read (#13) annotates the read step before it; it is not a step of its own.
  if (event.action === 'read.outcome') return true;
  if (event.action !== 'mcp.call') return false;
  if (event.actor?.call && coveredCalls.has(event.actor.call)) return true;
  const detail = event.detail as { tool?: string; args?: { action?: string } } | undefined;
  const tool = detail?.tool ?? event.actor?.tool;
  if (tool && ['whoami', 'stats', 'audit', 'discover'].includes(tool)) return true;
  if (tool === 'tabs' && (!detail?.args?.action || detail.args.action === 'list')) return true;
  return false;
}

/** Build newest-first task steps, dropping covered MCP noise and collapsing finished `started` entries. */
export function buildTaskSteps(timeline: AuditEvent[], nowMs = Date.now()) {
  const coveredCalls = new Set<string>();
  for (const step of timeline) {
    if (step.action !== 'mcp.call' && step.actor?.call) coveredCalls.add(step.actor.call);
  }
  const completed = new Map<string, number>();
  const kept: AuditEvent[] = [];
  for (let i = timeline.length - 1; i >= 0; i--) {
    const event = timeline[i];
    if (isNoiseStep(event, coveredCalls)) continue;
    const key = event.actor?.call
      ? `c:${event.actor.call}|${event.action}`
      : `${event.pageId ?? ''}|${event.action}`;
    if (event.status === 'success' || event.status === 'failure') {
      completed.set(key, (completed.get(key) ?? 0) + 1);
    } else if (event.status === 'started') {
      const count = completed.get(key) ?? 0;
      if (count > 0) { completed.set(key, count - 1); continue; }
      if (nowMs - Date.parse(event.timestamp) > 120_000) continue;
    }
    kept.push(event);
  }
  return kept.map(describeStep);
}
