import { z } from 'zod';
import type { ToolContext } from './context.js';

export function registerInstance({ server, runtime, wrap }: ToolContext) {
  server.registerTool('instance', {
    description: 'This Waymark, read only. stored: what it keeps on disk (accounts, cookies, proxies, schedules, skills...), where, how many at countedAt (ask again while counting) and at start, and past upgrades. health: browser, tabs and processes.',
    inputSchema: { action: z.enum(['stored', 'health']).default('stored') }
  }, wrap('instance', async ({ action }) => action === 'health' ? await runtime.health() : runtime.stored()));
}
