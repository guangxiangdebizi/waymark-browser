import { z } from 'zod';

const location = { rx: z.number().min(0).max(1), ry: z.number().min(0).max(1) };
const sample = z.intersection(z.object({ seq: z.int().nonnegative(), t: z.number().nonnegative() }), z.union([
  z.object({ type: z.enum(['pointerdown', 'pointermove', 'pointerup']), ...location, pressure: z.number().min(0).max(1),
    pointerId: z.int(), pointerType: z.enum(['mouse', 'touch', 'pen']), buttons: z.int().min(0).max(1) }),
  z.object({ type: z.literal('wheel'), ...location, dx: z.number().min(-10000).max(10000), dy: z.number().min(-10000).max(10000) }),
  z.object({ type: z.enum(['keydown', 'keyup']), key: z.string().min(1).max(16), code: z.string().max(40), isComposing: z.boolean(),
    /** The number older pages ask a key for. Only the person's own browser knows it for their keyboard. */
    keyCode: z.int().nonnegative().optional() }),
  z.object({ type: z.enum(['composition', 'text']), text: z.string().min(1).max(500) }),
  z.object({ type: z.literal('command'), key: z.enum(['Backspace', 'Enter']) })
]));
export type ManualSample = z.infer<typeof sample>;
export type ContactPoint = Extract<ManualSample, { pointerId: number }>;
export const streamChunk = z.object({
  kind: z.literal('human.stream'), id: z.string().regex(/^[a-zA-Z0-9-]{12,64}$/),
  chunk: z.int().nonnegative(), count: z.int().nonnegative(), samples: z.array(sample).max(128)
}).refine(p => p.count === p.samples.length);
const special = new Set(['Enter', 'Backspace', 'Tab', 'Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Delete', 'Shift']);

/** One complete contact, key group or explicit command per message. Validate before dispatching anything. */
export function readGesture(body: unknown): ManualSample[] | undefined {
  const parsed = z.object({ kind: z.literal('human.raw'), count: z.int(), samples: z.array(sample).min(1).max(4096) }).safeParse(body);
  if (!parsed.success || parsed.data.count !== parsed.data.samples.length) return;
  const { samples } = parsed.data;
  const first = samples[0], held = new Set<string>();
  for (const [i, s] of samples.entries()) {
    if (s.seq !== i || s.t < samples[i - 1]?.t || s.t - first.t > 15000) return;
    if ('pointerId' in s) {
      if (!('pointerId' in first) || s.pointerId !== first.pointerId || s.pointerType !== first.pointerType) return;
      const hover = first.type === 'pointermove';
      const expected = hover ? 'pointermove' : !i ? 'pointerdown' : i === samples.length - 1 ? 'pointerup' : 'pointermove';
      if ((!hover && samples.length < 2) || s.type !== expected || s.buttons !== Number(!hover && s.type !== 'pointerup')) return;
    } else if ('code' in s) {
      if (!('code' in first) || s.isComposing || !(special.has(s.key) || /^[\x20-\x7e]$/.test(s.key))) return;
      const id = s.code || s.key;
      if (s.type === 'keydown') held.add(id);
      else if (!held.delete(id)) return;
    } else {
      if (samples.length !== 1) return;
    }
  }
  return held.size ? undefined : samples;
}

export function inputCounts(samples: ManualSample[]) {
  return { samples: samples.length, characters: samples.reduce((n, s) => n + ('text' in s ? s.text.length :
    s.type === 'keydown' && s.key.length === 1 ? 1 : 0), 0) };
}
