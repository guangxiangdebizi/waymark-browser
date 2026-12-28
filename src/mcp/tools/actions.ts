import { z } from 'zod';
import type { ChallengeBroker } from '../../challenge/ChallengeBroker.js';
import type { PageRef } from '../../browser/PageRef.js';
import { GUIDE_SHAPES } from '../../core/guideTypes.js';
import { POINTER_BUTTONS, TYPING_SPEED_TIERS } from '../../core/options.js';
import { usage, WaymarkError } from '../../errors.js';
import { rejectUnknown } from '../../browser/actions/actArgs.js';
import { channelsOf } from '../../channels/Channels.js';
import { normalizeActValue, normalizeFill, normalizeWait, pickDeadline } from '../normalize.js';
import { withDeadline, limitMs, untilDeadline } from '../../core/deadline.js';
import { changesField, deadlineFields, expectSchema, onDialogField, pageArg, point, scalar, targetFields, type ToolContext } from './context.js';

const actShape = {
  page: pageArg, kind: z.enum(['click', 'fill', 'press', 'scroll', 'hover', 'paste', 'copy', 'select', 'type', 'drag', 'guide']),
  ref: z.string().optional(), ...targetFields, expect: expectSchema, value: scalar.optional(),
  ifSnapshot: z.string().max(80).optional().describe('Optimistic snapshot lock: snapshotId or "last".'),
  dryRun: z.boolean().optional().describe('Preview resolved target, safety verdict, and highlight without mutating the page.'),
  onDialog: onDialogField, promptText: z.string().max(2000).optional(),
  changes: changesField, ...deadlineFields,
  shape: z.enum(GUIDE_SHAPES).optional().describe('guide: box | ring | arrow | label | clear.'),
  color: z.string().max(32).optional().describe('guide: optional CSS accent color.'),
  to: z.union([z.string(), point]).optional().describe('drag: where to let go, a ref or {x, y} (viewport CSS pixels).'),
  from: point.optional().describe('drag without ref: where to press, {x, y} (viewport CSS pixels).'),
  dx: z.number().optional().describe('scroll: exact CSS pixels to the right (negative: left). drag: let go this many CSS pixels right of the start.'),
  dy: z.number().optional().describe('scroll: exact CSS pixels down (negative: up); replaces direction and amount. With ref or a query, scrolls inside that element. drag: let go this many CSS pixels below the start.'),
  offset: point.optional().describe('click/hover: the exact point to hit, {x, y} in CSS pixels from the top left corner of the target (ref or query).'),
  position: point.optional().describe('Same as offset.'),
  at: point.optional().describe('click/hover without a target: an exact viewport point, {x, y} in CSS pixels as in a screenshot at scale 1.'),
  button: z.enum(POINTER_BUTTONS).optional().describe('click: left (default), or right to open the page\'s context menu. Take a snapshot to see the menu; choosing from it is a click of its own.'),
  fields: z.union([z.array(z.object({ ref: z.string(), value: scalar })), z.record(z.string(), scalar)]).optional(),
  key: z.string().optional(), direction: z.enum(['up', 'down', 'left', 'right']).optional(), amount: z.number().optional(),
  caret: z.enum(['end', 'start', 'keep']).optional().describe('type/press caret placement in editable fields: end (default), start, or keep (#46).'),
  speed: z.enum(TYPING_SPEED_TIERS).optional().describe('type/fill speed tier: slow, normal, fast, burst-paste, or instant (#14).'),
  typing: z.record(z.string(), z.unknown()).optional().describe('optional custom typing cadence parameters overlaying the selected speed tier (#14).')
};

export function registerActionTools({ server, runtime, wrap }: ToolContext, challenges: ChallengeBroker) {
  server.registerTool('act', {
    description: 'Execute a browser action (or kind:"guide" visual annotation without mutating the page) using ref or isolated target query, with optional ifSnapshot optimistic lock, dryRun zero-side-effect preview, and expect assertion.',
    // Loose: the handler answers unknown names with USAGE; a plain shape would strip them before it sees them.
    inputSchema: z.looseObject(actShape)
  }, wrap('act', async args => {
    const raw = args as Record<string, unknown>;
    if ('confirmed' in raw || 'skipSafety' in raw || 'bypassSafety' in raw) {
      throw new WaymarkError('ACTION_DENIED', 'Safety confirmation cannot be self-granted via MCP arguments.');
    }
    rejectUnknown('act', raw, Object.keys(actShape), 'For a point use offset (inside the target) or at (in the viewport). ');
    const norm = { ...args, ...normalizeActValue(args) };
    return channelsOf(runtime).act(norm.page, { ...norm, ...normalizeFill(norm) });
  }));

  server.registerTool('wait', {
    description: 'Wait for one thing: {ms} (a duration), {text} (visible text), {noText} (text gone), {selector} (CSS) or {url} (the address contains it, or /regex/), each with an optional timeout (default 10000). page is optional (the tab this session used last). The older {for, value} form still works. The result has matched, waitedMs and the page\'s url and title.',
    inputSchema: {
      page: pageArg, ms: z.number().min(0).optional(), text: z.string().optional(), noText: z.string().optional(), selector: z.string().optional(), url: z.string().optional(),
      for: z.enum(['text', 'selector', 'time', 'noText', 'url']).optional(), value: z.union([z.string(), z.number()]).optional(), timeout: z.number().int().min(0).optional(),
      challenge: z.literal('passed').optional(), ...deadlineFields
    }
  }, wrap('wait', async (args, _actor, extra) => {
    if (args.challenge) {
      if (['ms', 'text', 'noText', 'selector', 'url', 'for', 'value'].some(key => args[key] !== undefined)) throw usage('wait takes only one condition.');
      await runtime.launch();
      const target = await runtime.resolvePage(args.page as PageRef | undefined, 'read');
      return withDeadline(pickDeadline(args), () => untilDeadline(() => challenges.waitPassed(target.id, limitMs(args.timeout ?? 10_000), extra?.signal), () => ({ dispatched: 'none' })));
    }
    return runtime.wait(args.page as PageRef | undefined, normalizeWait(args));
  }));
}
