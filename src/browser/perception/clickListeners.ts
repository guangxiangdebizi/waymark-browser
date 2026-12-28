import { pageInput } from '../input/device.js';
import type { Frame, Page } from 'playwright-core';
import type { FrameWorld } from '../../core/cdpPort.js';
import { framePool } from '../protocol/framePool.js';
import { bounded } from '../runtimeHelpers.js';
import { evalInRefWorld, HEARD_EVENT, REGISTRY_SOURCE } from './refWorld.js';

/** Events a control answers to. Touch-only surfaces are considered separately below. */
const PRESSES = new Set(['click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup']);
/** An element that listens for this many kinds of events hands them on to others: a framework's delegation root. */
const HUB_TYPES = 10;
const GROUP = 'waymark-listeners';
const BUDGET_MS = 1500;

interface Listener { type: string; backendNodeId?: number }

/** The elements that have a press listener of their own, from one answer of DOMDebugger.getEventListeners. */
export function pressedNodes(listeners: Listener[], touch = false): number[] {
  const types = new Map<number, Set<string>>();
  for (const { type, backendNodeId } of listeners) {
    if (!backendNodeId) continue;
    const known = types.get(backendNodeId);
    if (known) known.add(type); else types.set(backendNodeId, new Set([type]));
  }
  return [...types].filter(([, kinds]) => {
    if (kinds.size >= HUB_TYPES) return false;
    if ([...kinds].some(type => PRESSES.has(type))) return true;
    return touch && !kinds.has('touchmove') && !kinds.has('pointermove') && (kinds.has('touchstart') || kinds.has('touchend'));
  }).map(([id]) => id);
}

/** Says so to the world the refs live in, through an event whose name nobody else has; the page is not changed. */
const TELL = `function (...elements) { for (const el of elements) el.dispatchEvent(new Event(${JSON.stringify(HEARD_EVENT)}, { composed: true })); }`;

async function noteListeners({ session, worldId }: FrameWorld, listening: Promise<unknown>, touch: boolean): Promise<void> {
  try {
    const { result } = await session.send('Runtime.evaluate', { expression: 'document', objectGroup: GROUP });
    if (!result.objectId) return;
    // One call covers the document, its open shadow roots and the frames that share its process.
    const { listeners } = await session.send('DOMDebugger.getEventListeners', { objectId: result.objectId, depth: -1, pierce: true });
    const nodes = await Promise.all(pressedNodes(listeners, touch).map(backendNodeId =>
      session.send('DOM.resolveNode', { backendNodeId, executionContextId: worldId, objectGroup: GROUP }).then(({ object }) => object.objectId as string | undefined, () => undefined)));
    const elements = nodes.filter(id => id !== undefined);
    await listening;
    if (elements.length) await session.send('Runtime.callFunctionOn', { objectId: elements[0], functionDeclaration: TELL, arguments: elements.map(objectId => ({ objectId })) });
  } finally { await session.send('Runtime.releaseObjectGroup', { objectGroup: GROUP }).catch(() => undefined); }
}

/**
 * Tells the documents about to be captured which of their elements have a click listener (#91). Frameworks add them
 * with addEventListener, which a page script cannot see; DevTools can, without changing the page. Elements are noted in
 * the document's ref registry, where the capture script looks. Engines without CDP go by cursor and attributes alone.
 */
export async function noteClickListeners(page: Page, frames: Frame[]): Promise<void> {
  const listening = Promise.all([page.mainFrame(), ...frames].map(frame => evalInRefWorld(frame, `(() => {${REGISTRY_SOURCE} })()`).catch(() => undefined)));
  await bounded(framePool.using(page, async () => {
    const main = framePool.acquire(page, page.mainFrame());
    // Only frames in a process of their own have a session; the page's session covers the others.
    const own = frames.map(async frame => await framePool.session(page, frame) ? await framePool.acquire(page, frame) : undefined);
    await Promise.allSettled([main, ...own].map(async world => { const at = await world; if (at) await noteListeners(at, listening, pageInput(page) === 'touch'); }));
  }), BUDGET_MS).catch(() => undefined);
}
