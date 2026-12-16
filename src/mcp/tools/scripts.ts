import { z } from 'zod';
import { pageArg, type ToolContext } from './context.js';
import type { PageRef } from '../../browser/PageRef.js';

const stepSchema = z.object({ kind: z.enum(['scroll', 'hover', 'wait', 'wait_jitter', 'click', 'fill', 'type', 'press', 'select', 'drag', 'navigate', 'snapshot', 'read']) }).passthrough();

export function registerScripts({ server, runtime, wrap }: ToolContext) {
  server.registerTool('scripts', {
    description: 'Manage or replay zero-JS declarative micro-action scripts distilled from repeated sessions or batch flows.',
    inputSchema: {
      action: z.enum(['list', 'get', 'save', 'delete', 'synthesize', 'run']).optional(),
      name: z.string().max(64).optional(),
      description: z.string().max(200).optional(),
      steps: z.array(stepSchema).min(1).max(25).optional(),
      session: z.string().max(120).optional(),
      page: pageArg,
      budgetMs: z.number().int().min(500).max(120000).optional()
    }
  }, wrap('scripts', async args => await runtime.manageScripts({
    action: args.action ?? 'list',
    name: args.name,
    description: args.description,
    steps: args.steps as any,
    session: args.session,
    page: args.page as PageRef | undefined,
    budgetMs: args.budgetMs
  })));
}
