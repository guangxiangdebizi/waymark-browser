import { z } from 'zod';
import { pageArg, type ToolContext } from './context.js';
import { searchLines } from '../../browser/perception/searchLines.js';

export function registerGrep({ server, runtime, wrap }: ToolContext) {
  server.registerTool('grep', {
    description: 'Search a tab without returning the whole page. Use over=ax for snapshot lines with actionable refs, or over=content for visible text. Returns numbered lines, optional context and the total number of matches before the limit.',
    inputSchema: {
      page: pageArg, pattern: z.string().min(1).max(1000), over: z.enum(['ax', 'content']).default('ax'),
      regex: z.boolean().optional(), caseSensitive: z.boolean().optional(),
      context: z.number().int().min(0).max(5).optional(), limit: z.number().int().min(1).max(100).optional()
    }
  }, wrap('grep', async ({ page, over, ...options }) => {
    const source = await runtime.grepSource(page, over);
    const found = await searchLines(source.text, options);
    const target = { page: source.page, pageFrom: source.pageFrom, url: source.url, title: source.title, challenge: source.challenge };
    runtime.audit.record({ pageId: target.page, action: 'grep', status: 'success', after: { title: source.title, url: source.url },
      detail: { over, total: found.total, truncated: found.truncated } });
    return { ...target, over, ...found };
  }));
}
