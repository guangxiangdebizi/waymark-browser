import type { ElementHandle, Frame, Page } from 'playwright-core';
import { pageSeed } from '../../core/experiment.js';
import { usage } from '../../errors.js';
import { revealTouchTarget } from '../input/phone.js';
import { AIM_IN_VIEW_SOURCE, type Aim, type AimSpec } from '../perception/aimPoint.js';
import { DEEP_DOM_SOURCE } from '../perception/deepDom.js';
import { FIELD_SOURCE, type FieldFacts } from '../perception/fieldKind.js';
import { evalInRefWorld, REGISTRY_SOURCE } from '../perception/refWorld.js';
import { BOX_SOURCE } from '../perception/visibility.js';
import type { RuntimeState, ViewportPoint } from '../session/RuntimeState.js';
import { aimed, type Aimable, type AimedPoint } from './aimed.js';

/** What an act has to know about the element a ref names, from one look at it (#101). */
export interface RefLook { tag: string; type: string; field: FieldFacts; box: Aimable['box'] | null; aim?: Aim }

/** How long an element that a page is just putting back may take, and how often it is looked for. */
const BACK_MS = 400;
const AGAIN_MS = 20;

const whereOf = (s: RuntimeState, pageId: number, ref: string): Page | Frame => {
  if (!s.refs.get(pageId)?.has(ref)) throw s.ops.staleRef(pageId, ref);
  const frame = s.refFrames.get(pageId)?.get(ref);
  if (frame?.isDetached()) throw s.ops.staleRef(pageId, ref, true);
  return frame ?? s.page(pageId);
};
const elementOf = (ref: string) => `${REGISTRY_SOURCE}
    const el = registry.at.get(${JSON.stringify(ref)})?.deref();
    if (!el || !el.isConnected) return null;`;

/** `spec`: also find the point to aim at, and bring it into view first when nothing can be hit where the element is now. */
async function look(where: Page | Frame, ref: string, timeout: number, spec?: AimSpec): Promise<RefLook | null> {
  return await evalInRefWorld<RefLook | null>(where, `(() => {${elementOf(ref)}
    ${DEEP_DOM_SOURCE}${FIELD_SOURCE}${BOX_SOURCE}
    const spec = ${JSON.stringify(spec ?? null)}, aim = spec && boxesOf(el).length ? (${AIM_IN_VIEW_SOURCE})(el, spec) : undefined;
    const r = boundsOf(el), shown = r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
    return { tag: el.tagName, type: el.type || '', field: fieldFacts(el), box: shown ? { x: r.left, y: r.top, width: r.width, height: r.height } : null, ...(aim ? { aim } : {}) };
  })()`, timeout);
}

export async function lookAtRef(s: RuntimeState, pageId: number, ref: string, spec?: AimSpec): Promise<RefLook> {
  const where = whereOf(s, pageId, ref);
  for (const end = Date.now() + BACK_MS; ;) {
    const seen = await look(where, ref, s.timeout(), spec);
    if (seen) return seen;
    if (Date.now() >= end) throw s.ops.staleRef(pageId, ref, true);
    await new Promise(resolve => setTimeout(resolve, AGAIN_MS * 2));
  }
}

/**
 * Where to point at a ref, in the page's viewport: a hit-tested point near its middle, exactly `offset` from its top left
 * corner, or `at`, a point of its own document, where that hits it. The element has to be on show and to stand still,
 * that is, to be in the same place in two looks; `at` was only just measured, and is looked at again on arrival.
 */
export async function pointOfRef(s: RuntimeState, pageId: number, ref: string, { offset, at }: Pick<AimSpec, 'offset' | 'at'> = {}): Promise<AimedPoint> {
  // One draw for the call, however many looks it takes, so that a run of an experiment can be repeated (#199).
  const end = Date.now() + s.timeout(), spec: AimSpec = { offset, at, seed: pageSeed() };
  let seen = await lookAtRef(s, pageId, ref, spec), last: RefLook | undefined;
  // A phone's keyboard covers part of what the page takes for visible.
  await revealTouchTarget(s.ops.locator(pageId, ref));
  const still = () => last?.box && seen.box && (['x', 'y', 'width', 'height'] as const).every(side => last!.box![side] === seen.box![side]);
  while (!at && !still() && Date.now() < end && !(seen.tag === 'INPUT' && seen.type === 'file' && !seen.box)) {
    await new Promise(resolve => setTimeout(resolve, AGAIN_MS));
    last = seen;
    seen = await lookAtRef(s, pageId, ref, spec);
  }
  const { box, aim, type } = seen, look = async (how: AimSpec) => shown(ref, await lookAtRef(s, pageId, ref, how));
  if (type === 'file' && !(box && aim)) throw usage(`Target ${ref} is a hidden file input; select files directly with upload {"ref": "${ref}", "files": ["/path/to/file"]} (CLI: waymark upload --ref ${ref} FILE).`, { ref, files: ['/path/to/file'] });
  return await aimed(s.page(pageId), s.refFrames.get(pageId)?.get(ref), spec, shown(ref, seen), look, { page: pageId, ref });
}

/** Where to let something go that is dragged: nothing is scrolled for it, as what is dragged would move away. */
export async function dropPointOf(s: RuntimeState, pageId: number, ref: string): Promise<ViewportPoint> {
  const spec: AimSpec = { still: true, seed: pageSeed() }, look = async (how: AimSpec) => shown(ref, await lookAtRef(s, pageId, ref, how)), seen = await look(spec);
  // Off screen; the caller says so.
  if (!seen.aim.inView) return { x: seen.box.x + seen.aim.x, y: seen.box.y + seen.aim.y };
  return await aimed(s.page(pageId), s.refFrames.get(pageId)?.get(ref), spec, seen, look, { page: pageId, ref });
}

/** Nothing is sent to an element that cannot be seen. */
function shown(ref: string, { box, aim }: RefLook): Aimable {
  if (!box || !aim) throw new Error(`Target ${ref} is not visible; take a snapshot to see what is on screen`);
  return { box, aim };
}
