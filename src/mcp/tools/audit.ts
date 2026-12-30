import { z } from 'zod';
import type { AuditEvent } from '../../audit/AuditLog.js';
import { historyVisibleInAudit } from '../../browser/history.js';
import { RECORD_ACTIONS, type RecordArgs } from '../../browser/netlog/recordActions.js';
import { pageArg, profileArg, type ToolContext } from './context.js';

const LEDGER = 'Read the local action ledger and the snapshot basis for a traced action.';
const ledgerFields = { id: z.string().optional(), limit: z.number().int().min(1).optional() };

/** What sites received and answered (#196, #140). `full` stays word for word what it was, so there the CLI (waymark requests) does it. */
const RECORD = `${LEDGER} (list, get). Also what sites received from this browser and answered. requests: by page, profile, url, visit, refused, or the id of an act for what it set off. request {id}: headers, what was sent, a refused or kept answer; path takes one field of a JSON answer. site {url or visit}: who got which data and which values of this device; compare: another visit. har: a file. keep {url: hosts such as *.example.com, page or profile, types, days}: keep the answers a page loads, to parse them later without another visit; days 0 ends it. keep {profile, reads}: record what scripts read from the browser, anonymous profiles only.`;
const recordFields = {
  page: pageArg, profile: profileArg, url: z.string().max(500).optional(), visit: z.string().max(80).optional(), compare: z.string().max(80).optional(), refused: z.boolean().optional(),
  path: z.string().max(300).optional(), offset: z.number().int().min(0).optional(), types: z.array(z.string().max(40)).max(10).optional(), days: z.number().min(0).max(365).optional(), reads: z.boolean().optional()
};

export function registerAudit({ server, runtime, wrap, fullList }: ToolContext) {
  const visibleTo = (taskId?: string) => (event: AuditEvent) => historyVisibleInAudit(event, taskId, runtime.taskSettings?.forbidCrossTask ?? false);
  server.registerTool('audit', {
    description: fullList ? LEDGER : RECORD,
    inputSchema: fullList ? { action: z.enum(['list', 'get']), ...ledgerFields } : { action: z.enum(['list', 'get', ...RECORD_ACTIONS]), ...ledgerFields, ...recordFields }
  }, wrap('audit', async (args, actor) => {
    const visible = visibleTo(actor.taskId);
    if (args.action === 'list') return await runtime.audit.latest(args.limit, visible);
    if (args.action !== 'get') return await runtime.record(args as RecordArgs, { task: actor.taskId });
    const event = await runtime.audit.get(args.id ?? '');
    return event && visible(event.event) ? event : { error: 'Audit event not found' };
  }));
}
