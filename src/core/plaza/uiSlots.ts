import { z } from 'zod';

/**
 * Cards a package adds to the console as data only (#122): a read-only metric bound to a GET endpoint, a settings form
 * whose answers Waymark keeps for the package, or a link. The console draws them with DOM text nodes under
 * `script-src 'self'`: no HTML, script or style from a package reaches the page, and a card cannot call anything but
 * a local GET or its own settings.
 */

const text = z.string().min(1).max(160);
/** A local read: an /api path of this Waymark, nothing absolute, no query tricks. */
const endpoint = z.string().regex(/^\/api\/[a-z0-9][a-z0-9/_-]{0,120}$/, 'a local GET endpoint such as /api/summary');
const field = z.object({
  name: z.string().regex(/^[a-zA-Z][\w-]{0,40}$/), label: text,
  type: z.enum(['text', 'number', 'toggle', 'select']),
  options: z.array(z.object({ value: z.string().max(80), label: text })).optional(),
  default: z.union([z.string().max(400), z.number(), z.boolean()]).optional()
}).strict();

export const uiSlotCardSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/),
  /** Where it appears. The capability page is the first host; more places can be added without changing a package. */
  place: z.enum(['capabilities']).default('capabilities'),
  /** A group heading of its own, like a nav group. */
  group: text.optional(),
  title: text,
  kind: z.enum(['metric', 'form', 'link']),
  metric: z.object({ endpoint, field: z.string().regex(/^[\w.]{1,80}$/), unit: z.string().max(20).optional() }).strict().optional(),
  form: z.object({ fields: z.array(field).min(1) }).strict().optional(),
  link: z.object({ href: z.string().regex(/^#\/[a-z][\w/?=&-]{0,120}$/, 'a console route such as #/settings'), label: text }).strict().optional()
}).strict().refine(card => Boolean(card[card.kind]), 'a card needs the part its kind names (metric, form or link)');
export type UiSlotCard = z.infer<typeof uiSlotCardSchema>;

/** The cards of the installed packages, each marked with its package. */
export function uiSlotCards(manifests: Array<{ id: string; ui?: UiSlotCard[] }>): Array<UiSlotCard & { package: string }> {
  return manifests.flatMap(manifest => (manifest.ui ?? []).map(card => ({ ...card, package: manifest.id })));
}

/** A form's answers, checked against its fields: unknown names are dropped, types must match. */
export function checkFormValues(card: UiSlotCard, values: Record<string, unknown>): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const item of card.form?.fields ?? []) {
    const value = values[item.name];
    if (value === undefined) continue;
    const ok = item.type === 'toggle' ? typeof value === 'boolean' : item.type === 'number' ? typeof value === 'number' && Number.isFinite(value)
      : typeof value === 'string' && value.length <= 400 && (item.type !== 'select' || (item.options ?? []).some(option => option.value === value));
    if (!ok) throw new Error(`${item.label}: not a valid ${item.type}`);
    out[item.name] = value as string | number | boolean;
  }
  return out;
}
