import { z } from 'zod';
import type { ChallengeBroker } from '../../challenge/ChallengeBroker.js';
import type { PageRef } from '../../browser/PageRef.js';
import { TYPING_SPEED_TIERS } from '../../core/options.js';
import { usage } from '../../errors.js';
import { normalizeActValue, normalizeFill, normalizeWait } from '../normalize.js';
import { expectSchema, pageArg, point, scalar, targetFields, type ToolContext } from './context.js';

export function registerActionTools({ server, runtime, wrap }: ToolContext, challenges: ChallengeBroker) {
  server.registerTool('act', {
    description: 'Execute a semantic browser action with ref or zero-DOM-mutation target query ({selector, text, find, target, frame, nth}) and optional expect assertion.',
    inputSchema: {
      page: pageArg, kind: z.enum(['click', 'fill', 'press', 'scroll', 'hover', 'paste', 'copy', 'select', 'type', 'drag']),
      ref: z.string().optional(), ...targetFields, expect: expectSchema, value: scalar.optional(),
      to: z.union([z.string(), point]).optional().describe('drag: where to let go, a ref or {x, y} (viewport CSS pixels).'),
      from: point.optional().describe('drag without ref: where to press, {x, y} (viewport CSS pixels).'),
      dx: z.number().optional().describe('drag: let go this many CSS pixels right of the start (negative: left).'),
      dy: z.number().optional().describe('drag: let go this many CSS pixels below the start (negative: above).'),
      fields: z.union([z.array(z.object({ ref: z.string(), value: scalar })), z.record(z.string(), scalar)]).optional(),
      key: z.string().optional(), direction: z.enum(['up', 'down', 'left', 'right']).optional(), amount: z.number().optional(),
      caret: z.enum(['end', 'start', 'keep']).optional().describe('type/press caret placement in editable fields: end (default), start, or keep (#46).'),
      speed: z.enum(TYPING_SPEED_TIERS).optional().describe('type/fill speed tier: slow, normal, fast, burst-paste, or instant (#14).'),
      typing: z.record(z.string(), z.unknown()).optional().describe('optional custom typing cadence parameters overlaying the selected speed tier (#14).')
    }
  }, wrap('act', async args => {
    const norm = { ...args, ...normalizeActValue(args) };
    return runtime.act({ ...norm, page: norm.page as PageRef | undefined, typing: norm.typing as any, ...normalizeFill(norm) });
  }));

  server.registerTool('wait', {
    description: 'Wait for one thing: {ms} (a duration, at most 30000), {text} (visible text), {noText} (text gone), {selector} (CSS) or {url} (the address contains it, or /regex/), each with an optional timeout (default 10000). page is optional (the tab this session used last). The older {for, value} form still works. The result has matched, waitedMs and the page\'s url and title.',
    inputSchema: {
      page: pageArg, ms: z.number().min(0).optional(), text: z.string().optional(), noText: z.string().optional(), selector: z.string().optional(), url: z.string().optional(),
      for: z.enum(['text', 'selector', 'time', 'noText', 'url']).optional(), value: z.union([z.string(), z.number()]).optional(), timeout: z.number().int().min(0).max(30000).optional(),
      challenge: z.literal('passed').optional()
    }
  }, wrap('wait', async (args, _actor, extra) => {
    if (args.challenge) {
      if (['ms', 'text', 'noText', 'selector', 'url', 'for', 'value'].some(key => args[key] !== undefined)) throw usage('wait takes only one condition.');
      await runtime.launch();
      const target = await runtime.resolvePage(args.page as PageRef | undefined, 'read');
      return challenges.waitPassed(target.id, args.timeout, extra?.signal);
    }
    return runtime.wait(args.page as PageRef | undefined, normalizeWait(args));
  }));
}
