import { z } from 'zod';
import { type ToolContext } from './context.js';
import { searchHistory } from '../../browser/history.js';

export function registerHistory({ server, runtime, tasks, wrap }: ToolContext) {
  server.registerTool('history', {
    description: 'Search recorded HTTP(S) visits on tabs belonging to this task, including closed tabs (scope: mine, the default). Set scope: all for this instance only when cross-task access is allowed. Filters by a title/URL substring and an inclusive time range. Newest visits first.',
    inputSchema: {
      query: z.string().max(500).optional(), since: z.iso.datetime({ offset: true }).optional(),
      until: z.iso.datetime({ offset: true }).optional(), limit: z.number().int().min(1).optional(),
      scope: z.enum(['mine', 'all']).optional()
    }
  }, wrap('history', async (args, actor) => {
    const result = await searchHistory(runtime.audit, args, actor.taskId, runtime.taskSettings.forbidCrossTask, actor.taskId ? tasks?.get(actor.taskId)?.startedAt : undefined);
    runtime.audit.record({ action: 'history', status: 'success', detail: { scope: args.scope ?? 'mine', total: result.total, returned: result.visits.length } });
    return result;
  }));
}
