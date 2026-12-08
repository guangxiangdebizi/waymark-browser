import { z } from 'zod';
import { pageArg, type ToolContext } from './context.js';

export function registerUpload({ server, runtime, wrap }: ToolContext) {
  server.registerTool('upload', {
    description: 'Select files from the Waymark server filesystem using a file input or upload button ref. Omit ref to complete your pending picker from act. An empty files array clears the selection. This does not submit the form.',
    inputSchema: { page: pageArg, ref: z.string().regex(/^e\d+$/).optional(), files: z.array(z.string().min(1).max(4096)).max(100) }
  }, wrap('upload', async ({ page, ref, files }) => runtime.upload(page, ref, files)));
}
