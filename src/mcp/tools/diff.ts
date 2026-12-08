import { pageArg, type ToolContext } from './context.js';

export function registerDiff({ server, runtime, wrap }: ToolContext) {
  server.registerTool('diff', {
    description: 'Compare this tab with its last capture. Returns added, removed and changed snapshot lines with refs. Without a baseline, returns a full snapshot and establishes one. Use snapshot instead to inspect all current controls.',
    inputSchema: { page: pageArg }
  }, wrap('diff', async ({ page }) => runtime.diff(page)));
}
