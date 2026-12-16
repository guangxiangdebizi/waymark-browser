import { z } from 'zod';
import { TYPING_SPEED_TIERS } from '../../core/options.js';
import { normalizeActValue } from '../normalize.js';
import { expectSchema, pageArg, scalar, targetFields, type ToolContext } from './context.js';
import type { PageRef } from '../../browser/PageRef.js';

const stepSchema = z.object({
  kind: z.enum(['scroll', 'hover', 'wait', 'wait_jitter', 'click', 'fill', 'type', 'press', 'select', 'drag', 'navigate', 'snapshot', 'read', 'upload']),
  ref: z.string().optional(),
  ...targetFields,
  value: scalar.optional(),
  key: z.string().optional(),
  files: z.array(z.string().min(1).max(4096)).max(100).optional(),
  caret: z.enum(['end', 'start', 'keep']).optional(),
  direction: z.enum(['up', 'down', 'left', 'right']).optional(),
  amount: z.number().optional(),
  ms: z.number().min(0).max(30000).optional(),
  url: z.string().optional(),
  fields: z.union([z.array(z.object({ ref: z.string(), value: scalar })), z.record(z.string(), scalar)]).optional(),
  to: z.union([z.string(), z.object({ x: z.number(), y: z.number() })]).optional(),
  dx: z.number().optional(),
  dy: z.number().optional(),
  speed: z.enum(TYPING_SPEED_TIERS).optional(),
  typing: z.record(z.string(), z.unknown()).optional(),
  expect: expectSchema
});

export function registerBatch({ server, runtime, wrap }: ToolContext) {
  server.registerTool('batch', {
    description: 'Execute a short human micro-action sequence (e.g. scroll -> hover -> wait_jitter -> click -> upload) in one call with automatic log-normal reaction jitter, file chooser continuity, and zero-DOM-mutation isolated targeting.',
    inputSchema: {
      page: pageArg,
      steps: z.array(stepSchema).min(1).max(25),
      stopOnFailure: z.boolean().optional(),
      budgetMs: z.number().int().min(500).max(120000).optional()
    }
  }, wrap('batch', async args => runtime.batch({
    page: args.page as PageRef | undefined,
    steps: args.steps.map((s: any) => ({ ...s, ...normalizeActValue(s) })),
    stopOnFailure: args.stopOnFailure,
    budgetMs: args.budgetMs
  })));
}
