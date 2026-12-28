import { z } from 'zod';
import { GUIDE_SHAPES } from '../../core/guideTypes.js';
import { POINTER_BUTTONS, TYPING_SPEED_TIERS } from '../../core/options.js';
import { normalizeActValue, normalizeFill, pickDeadline } from '../normalize.js';
import { changesField, deadlineFields, expectSchema, pageArg, point, scalar, targetFields, type ToolContext } from './context.js';
import type { PageRef } from '../../browser/PageRef.js';

const stepSchema = z.looseObject({
  kind: z.enum(['scroll', 'hover', 'wait', 'wait_jitter', 'click', 'fill', 'type', 'press', 'select', 'drag', 'guide', 'navigate', 'snapshot', 'read', 'upload']),
  shape: z.enum(GUIDE_SHAPES).optional(),
  color: z.string().max(32).optional(),
  ref: z.string().optional(),
  ...targetFields,
  value: scalar.optional(),
  key: z.string().optional(),
  files: z.array(z.string().min(1).max(4096)).optional(),
  caret: z.enum(['end', 'start', 'keep']).optional(),
  direction: z.enum(['up', 'down', 'left', 'right']).optional(),
  amount: z.number().optional(),
  ms: z.number().min(0).optional(),
  url: z.string().optional(),
  fields: z.union([z.array(z.object({ ref: z.string(), value: scalar })), z.record(z.string(), scalar)]).optional(),
  to: z.union([z.string(), point]).optional(),
  from: point.optional(),
  offset: point.optional(),
  position: point.optional(),
  at: point.optional(),
  button: z.enum(POINTER_BUTTONS).optional(),
  dx: z.number().optional(),
  dy: z.number().optional(),
  speed: z.enum(TYPING_SPEED_TIERS).optional(),
  typing: z.record(z.string(), z.unknown()).optional(),
  expect: expectSchema, onDialog: z.enum(['accept', 'dismiss']).optional(), promptText: z.string().max(2000).optional()
});

export function registerBatch({ server, runtime, wrap }: ToolContext) {
  server.registerTool('batch', {
    description: 'Execute a short human micro-action sequence (e.g. scroll -> hover -> wait_jitter -> click -> upload) in one call with automatic log-normal reaction jitter, file chooser continuity, and zero-DOM-mutation isolated targeting.',
    inputSchema: {
      page: pageArg,
      steps: z.array(stepSchema).min(1),
      stopOnFailure: z.boolean().optional(),
      budgetMs: z.number().int().min(500).optional(),
      ifSnapshot: z.string().max(80).optional(),
      dryRun: z.boolean().optional(),
      changes: changesField, ...deadlineFields
    }
  }, wrap('batch', async args => runtime.batch({
    page: args.page as PageRef | undefined,
    // The same forms as in act: {"e4": "Tom"}, or one field as ref and value.
    steps: args.steps.map((given: any) => { const step = { ...given, ...normalizeActValue(given) }; return step.kind === 'fill' ? { ...step, ...normalizeFill(step) } : step; }),
    stopOnFailure: args.stopOnFailure,
    budgetMs: args.budgetMs,
    ifSnapshot: args.ifSnapshot,
    dryRun: args.dryRun,
    changes: args.changes,
    ...pickDeadline(args)
  })));
}
