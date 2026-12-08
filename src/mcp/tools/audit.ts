import { z } from 'zod';
import type { AuditEvent } from '../../audit/AuditLog.js';
import { historyVisibleInAudit } from '../../browser/history.js';
import type { ToolContext } from './context.js';

export function registerAudit({ server, runtime, wrap }: ToolContext) {
  server.registerTool('audit', {
    description: 'Read the local action ledger and the snapshot basis for a traced action.',
    inputSchema: { action: z.enum(['list', 'get']), id: z.string().optional(), limit: z.number().int().min(1).max(500).optional() }
  }, wrap('audit', async (args, actor) => {
    const visible = (event: AuditEvent) => historyVisibleInAudit(event, actor.taskId, runtime.taskSettings?.forbidCrossTask ?? false);
    if (args.action === 'list') return runtime.audit.list(args.limit, visible);
    const event = runtime.audit.get(args.id ?? '');
    return event && visible(event.event) ? event : { error: 'Audit event not found' };
  }));
}
