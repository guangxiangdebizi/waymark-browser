import { z } from 'zod';
import { pageArg, type ToolContext } from './context.js';
import { searchLines } from '../../browser/perception/searchLines.js';

const REGEX_META = /[|^$[\]().*+?\\]/;

export function registerGrep({ server, runtime, wrap }: ToolContext) {
  server.registerTool('grep', {
    description: 'Search a tab without returning the whole page. pattern is matched as a literal substring by default (regex defaults to false; pass regex:true for regular expressions). Use over=ax for snapshot lines with actionable refs, or over=content for visible text. Returns numbered lines, optional context and the total number of matches before the limit.',
    inputSchema: {
      page: pageArg,
      pattern: z.string().min(1).max(1000).describe('Literal substring to match by default; pass regex:true for regular expression matching.'),
      over: z.enum(['ax', 'content']).default('ax'),
      regex: z.boolean().optional().describe('Interpret pattern as a regular expression (default: false, literal substring match).'),
      caseSensitive: z.boolean().optional(),
      context: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).optional()
    }
  }, wrap('grep', async ({ page, over, ...options }) => {
    const source = await runtime.grepSource(page, over);
    const found = await searchLines(source.text, options);
    const target = { page: source.page, pageFrom: source.pageFrom, url: source.url, title: source.title, ...(source.passkey ? { passkey: source.passkey } : {}), challenge: source.challenge };
    runtime.audit.record({ pageId: target.page, action: 'grep', status: 'success', after: { title: source.title, url: source.url },
      detail: { over, total: found.total, truncated: found.truncated } });
    const literal = !options.regex && found.total === 0 && REGEX_META.test(options.pattern)
      ? 'No literal matches found; grep matches literal substrings by default (regex: false). Pass regex: true if you intended a regular expression.'
      : undefined, note = [literal, source.note?.replace('whole: true goes', 'read with whole: true and grep goes')].filter(Boolean).join(' ');
    return { ...target, over, ...found, ...(note ? { note } : {}) };
  }));
}
