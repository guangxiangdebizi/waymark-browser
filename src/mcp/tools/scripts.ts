import { z } from 'zod';
import { pageArg, type ToolContext } from './context.js';
import type { ManageScriptsInput } from '../../browser/DeclarativeScripts.js';
import type { PageRef } from '../../browser/PageRef.js';

/** The fields of a batch step. The store checks them, and names the kind it does not take. */
const stepSchema = z.looseObject({ kind: z.string() });

export function registerScripts({ server, runtime, wrap }: ToolContext) {
  server.registerTool('scripts', {
    description: 'Repeat a task without reading pages. synthesize {name}: a script from sessions that did the same work; what differed becomes an input. run {name, inputs}: a draft proves itself first, for real, on a new tab. If the page changed, it stops and returns the steps left; validate clears it.',
    inputSchema: {
      action: z.enum(['list', 'get', 'save', 'delete', 'synthesize', 'validate', 'run']).optional(),
      name: z.string().max(64).optional(),
      description: z.string().max(200).optional(),
      steps: z.array(stepSchema).min(1).optional(),
      session: z.union([z.string().max(120), z.array(z.string().max(120)).min(1)]).optional(),
      inputs: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
      expect: z.looseObject({}).optional().describe('As for act.'),
      page: pageArg,
      budgetMs: z.number().int().min(500).optional()
    }
  }, wrap('scripts', async args => await runtime.manageScripts({
    action: args.action ?? 'list',
    name: args.name,
    description: args.description,
    steps: args.steps as unknown as ManageScriptsInput['steps'],
    session: args.session,
    inputs: args.inputs,
    expect: args.expect as ManageScriptsInput['expect'],
    page: args.page as PageRef | undefined,
    budgetMs: args.budgetMs
  })));
}
