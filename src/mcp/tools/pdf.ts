import { z } from 'zod';
import { pageArg, type ToolContext } from './context.js';

export function registerPdf({ server, runtime, wrap }: ToolContext) {
  server.registerTool('pdf', {
    description: 'Print the current tab to a PDF in the Waymark downloads directory. Returns the server-local file path and byte size. Use screenshot for the visual page, or download for a PDF the site already hosts.',
    inputSchema: z.strictObject({ page: pageArg, landscape: z.boolean().optional(), printBackground: z.boolean().optional(), pageSize: z.enum(['A4', 'Letter']).optional() })
  }, wrap('pdf', async ({ page, ...options }) => runtime.pdf(page, options)));
}
