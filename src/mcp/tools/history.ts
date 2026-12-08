import { z } from 'zod';
import { type ToolContext } from './context.js';
import { searchHistory } from '../../browser/history.js';

export function registerHistory({ server, runtime, wrap }: ToolContext) {
  server.registerTool('history', {
    description: 'Search recorded HTTP(S) visits in this Waymark instance, including closed tabs. Filters by a title/URL substring and an inclusive time range. Returns newest visits first. This does not navigate, change history or read another browser profile database.',
    inputSchema: {
      query: z.string().max(500).optional(), since: z.iso.datetime({ offset: true }).optional(),
      until: z.iso.datetime({ offset: true }).optional(), limit: z.number().int().min(1).max(500).optional()
    }
  }, wrap('history', async args => {
    const result = await searchHistory(runtime.audit, args);
    runtime.audit.record({ action: 'history', status: 'success', detail: { total: result.total, returned: result.visits.length } });
    return result;
  }));
}
