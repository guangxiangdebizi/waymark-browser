import { z } from 'zod';
import { openedByCaller } from '../../audit/Actor.js';
import { sessionKey } from '../../audit/AuditLog.js';
import type { PageRef } from '../../browser/PageRef.js';
import { usage } from '../../errors.js';
import { normalizeTabsAction } from '../normalize.js';
import { pageArg, type ToolContext } from './context.js';

const profileArg = z.string().min(1).max(32).optional();

export function registerTabs({ server, runtime, wrap, tasks }: ToolContext) {
  server.registerTool('tabs', {
    description: 'List tabs under mine, otherAgents and user. With groupId, list reconnects a previous task without opening a tab. Use open/new to create a tab; a failed open closes it unless keepOnError is true. Use close with page for one tab or filter for a batch. Use active/activate to show a specific tab. profile selects a profile when opening or listing tabs.',
    inputSchema: { action: z.enum(['list', 'new', 'close', 'active', 'open', 'activate']).optional(), page: pageArg, url: z.string().optional(), mine: z.boolean().optional(), profile: profileArg,
      groupId: z.string().max(80).optional(), keepOnError: z.boolean().optional(),
      filter: z.object({ task: z.literal('mine').optional(), error: z.literal(true).optional(), idleMinutes: z.number().min(0).optional() }).optional(),
      exceptPage: z.number().int().positive().optional() }
  }, wrap('tabs', async (args, actor) => {
    const action = normalizeTabsAction(args.action, args.url);
    if (args.filter && (action !== 'close' || args.page !== undefined || Object.keys(args.filter).length === 0)) throw usage('Batch close needs a nonempty filter and no page.');
    if (tasks && action === 'list') {
      const listed = await runtime.taskTabs(actor.taskId, args.profile, args.mine);
      if (!listed || typeof listed !== 'object' || Array.isArray(listed)) return listed;
      // The isolation facts whoami reports ride along, so a caller can tell whose task "mine" is without a second call.
      // Each tab keeps taskName; sessionLabel is the same name under the field whoami uses.
      const task = actor.taskId ? tasks.get(actor.taskId) : undefined;
      // Only the explicit shared-stateless mode (CLI or HTTP calls sending the same X-Waymark-Session) shares a task.
      const shared = actor.isolation === 'shared-stateless';
      return {
        ...listed, isolation: actor.isolation, taskId: actor.taskId, groupId: task?.groupId, taskName: task?.name,
        sessionLabel: runtime.audit.sessionLabel(sessionKey(actor)),
        ...(shared ? { sharedTask: true, isolationNote: 'Shared stateless mode: CLI or HTTP calls that send this same explicit session identifier (X-Waymark-Session) share this task. Initialize an MCP session for a task of your own.' } : {})
      };
    }
    const result = await runtime.tabs(action, args.page as PageRef | undefined, args.url, args);
    if (action !== 'list' || !args.mine) return result;
    return openedByCaller(result as Array<{ openedBy?: { agent: string; session?: string } }>, actor);
  }));
}
