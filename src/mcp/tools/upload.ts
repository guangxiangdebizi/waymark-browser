import { z } from 'zod';
import { pageArg, targetFields, type ToolContext } from './context.js';

export function registerUpload({ server, runtime, wrap }: ToolContext) {
  server.registerTool('upload', {
    description: 'Select files from the Waymark server filesystem using a file input/upload button ref, a zero-DOM target query ({selector, text, role, name, find, target}), or omit both to complete a pending file chooser from act/batch. Styled hidden file inputs inside active drop zones work directly; of several matching inputs, the one whose accept suits the files is used. An empty files array clears selection without submitting.',
    inputSchema: {
      page: pageArg,
      ref: z.string().regex(/^e\d+$/).optional(),
      files: z.array(z.string().min(1).max(4096)),
      ...targetFields
    }
  }, wrap('upload', async ({ page, ref, files, ...query }) => runtime.upload(page, ref, files, query)));
}
