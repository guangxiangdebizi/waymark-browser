import type { CDPSession, Frame, Page } from 'playwright-core';

/**
 * What a page declares about its controls, as the browser itself exposes it (its accessibility tree: native elements
 * mapped by HTML-AAM, explicit ARIA roles), for the person who has taken over a challenge in the Waymark window.
 *
 * This is not challenge detection. A volume <input type=range> and a role="slider" verification handle are both
 * "slider" here, and a page that only shows a canvas, an image or a frame Waymark cannot read declares nothing: it is
 * reported as such, never guessed into a kind of challenge. Only counts leave this module: no names, values, refs,
 * selectors, coordinates or images, so nothing here can be used to locate or operate an element.
 *
 * Reading is passive: CDP Page.getFrameTree, DOMSnapshot.captureSnapshot and Accessibility.getFullAXTree, in sessions of
 * their own that are detached afterwards. No script runs in the page, nothing is focused, scrolled or clicked, and the
 * challenge broker is not involved (no recheck, no job).
 */

/** Widget roles of WAI-ARIA 1.2 (and the browser's names for native controls), reported under the browser's own name. */
export const CONTROL_ROLES = ['slider', 'checkbox', 'switch', 'radio', 'button', 'textbox', 'searchbox', 'combobox', 'listbox',
  'spinbutton', 'link', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tree', 'grid', 'scrollbar'] as const;
const CONTROL = new Set<string>(CONTROL_ROLES);
// Never counted as an undeclared control even when focusable: the document itself, frame hosts, and the items of a list,
// tree or grid (a <select> has an option node per entry; the control is the combobox or listbox that holds them).
const STRUCTURE = new Set(['RootWebArea', 'WebArea', 'Iframe', 'IframePresentational', 'option', 'MenuListOption', 'MenuListPopup', 'treeitem', 'row', 'gridcell', 'cell', 'columnheader', 'rowheader']);

export interface ControlCounts {
  /** Declared control roles, by the browser's role name (only roles present are listed). */
  controls: Record<string, number>;
  /** Focusable nodes the browser gives no control role (a div with tabindex, a scroll container). */
  focusableWithoutRole: number;
  /** Rendered <canvas> and <img> elements: a picture says nothing about what it is for. */
  canvas: number;
  images: number;
}

export interface DeclaredControls {
  available: true;
  readAt: string;
  main: ControlCounts;
  /** Every frame document below the page, added up: frames found (by the frame hosts in the tree), read, and not read. */
  subdocuments: ControlCounts & { found: number; read: number; unreadable: number };
}

export interface ControlsUnavailable { available: false; readAt: string; reason: string }

interface AXNode { ignored?: boolean; role?: { type?: string; value?: unknown }; properties?: Array<{ name: string; value?: { value?: unknown } }> }
interface FrameTree { frame: { id: string }; childFrames?: FrameTree[] }

const empty = (): ControlCounts => ({ controls: {}, focusableWithoutRole: 0, canvas: 0, images: 0 });

/** Count an accessibility tree (Accessibility.getFullAXTree nodes): declared controls, unnamed focusables, frame hosts. */
export function countAxNodes(nodes: AXNode[], into: ControlCounts = empty()): { counts: ControlCounts; frames: number } {
  let frames = 0;
  for (const node of nodes) {
    if (node.ignored) continue;
    const role = typeof node.role?.value === 'string' ? node.role.value : '';
    if (role === 'Iframe' || role === 'IframePresentational') frames++;
    if (node.role?.type === 'role' && CONTROL.has(role)) { into.controls[role] = (into.controls[role] ?? 0) + 1; continue; }
    if (STRUCTURE.has(role)) continue;
    if (node.properties?.some(property => property.name === 'focusable' && property.value?.value === true)) into.focusableWithoutRole++;
  }
  return { counts: into, frames };
}

/** Rendered canvas and img elements per frame, from DOMSnapshot.captureSnapshot (only nodes with a layout box count). */
export function countPictures(snapshot: { documents?: Array<{ frameId?: number | string; nodes?: { nodeName?: number[] }; layout?: { nodeIndex?: number[] } }>; strings?: string[] }): Map<string, { canvas: number; images: number }> {
  const strings = snapshot.strings ?? [];
  const byFrame = new Map<string, { canvas: number; images: number }>();
  for (const document of snapshot.documents ?? []) {
    const frameId = typeof document.frameId === 'number' ? strings[document.frameId] : document.frameId;
    if (!frameId) continue;
    const counts = { canvas: 0, images: 0 };
    for (const index of new Set(document.layout?.nodeIndex ?? [])) {
      const name = strings[document.nodes?.nodeName?.[index] ?? -1];
      if (name === 'CANVAS') counts.canvas++;
      else if (name === 'IMG') counts.images++;
    }
    byFrame.set(frameId, counts);
  }
  return byFrame;
}

const add = (into: ControlCounts, from: ControlCounts) => {
  for (const [role, count] of Object.entries(from.controls)) into.controls[role] = (into.controls[role] ?? 0) + count;
  into.focusableWithoutRole += from.focusableWithoutRole;
  into.canvas += from.canvas;
  into.images += from.images;
};

const flatten = (tree: FrameTree): string[] => [tree.frame.id, ...(tree.childFrames ?? []).flatMap(flatten)];

/**
 * Read the page's declared controls. The page's own session reaches its document and the frames rendered in its
 * process; each frame of another site (out of process) has a session of its own. A frame that cannot be read in time
 * or at all is counted as unreadable, never as empty.
 */
export async function readDeclaredControls(page: Page, budgetMs = 4000): Promise<DeclaredControls | ControlsUnavailable> {
  const readAt = new Date().toISOString();
  const deadline = Date.now() + budgetMs;
  const within = <T>(work: Promise<T>) => new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out')), Math.max(1, deadline - Date.now()));
    work.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
  if (page.isClosed()) return { available: false, readAt, reason: 'page_closed' };
  const sessions: CDPSession[] = [];
  try {
    const context = page.context();
    // A session that only arrives after the budget is spent is detached as soon as it does: none is left on the page.
    const open = async (target: Page | Frame) => {
      const pending = context.newCDPSession(target);
      try { return await within(pending); }
      catch (error) { void pending.then(session => session.detach()).catch(() => undefined); throw error; }
    };
    const own = await open(page);
    sessions.push(own);
    // Frames of other sites run in processes of their own: only those get a separate session (others throw).
    for (const frame of page.frames().slice(1, 31)) {
      if (frame.isDetached()) continue;
      const session = await open(frame).catch(() => undefined);
      if (session) sessions.push(session);
    }
    const main = empty();
    const sub = { ...empty(), found: 0, read: 0, unreadable: 0 };
    let mainRead = false;
    const seen = new Set<string>();
    for (const [index, session] of sessions.entries()) {
      const tree = await within(session.send('Page.getFrameTree') as Promise<{ frameTree: FrameTree }>).catch(() => undefined);
      if (!tree) continue;
      // Without the snapshot, canvas and img are unknown: the frames of this session then stay unread, not "none".
      const snapshot = await within(session.send('DOMSnapshot.captureSnapshot', { computedStyles: [] }) as Promise<Parameters<typeof countPictures>[0]>).catch(() => undefined);
      if (!snapshot) continue;
      const pictures = countPictures(snapshot);
      for (const frameId of flatten(tree.frameTree)) {
        if (seen.has(frameId) || seen.size >= 40 || Date.now() >= deadline) continue;
        const isMain = index === 0 && frameId === tree.frameTree.frame.id;
        const ax = await within(session.send('Accessibility.getFullAXTree', { frameId }) as Promise<{ nodes: AXNode[] }>).catch(() => undefined);
        // The page's own tree also lists out-of-process frames it cannot read: those are left for their own session (#85).
        if (!ax) continue;
        seen.add(frameId);
        const { counts, frames } = countAxNodes(ax.nodes);
        const drawn = pictures.get(frameId);
        if (drawn) { counts.canvas = drawn.canvas; counts.images = drawn.images; }
        if (isMain) { add(main, counts); mainRead = true; } else { add(sub, counts); sub.read++; }
        sub.found += frames;
      }
    }
    if (!mainRead) return { available: false, readAt, reason: 'not_readable' };
    sub.unreadable = Math.max(0, sub.found - sub.read);
    return { available: true, readAt, main, subdocuments: sub };
  } catch {
    return { available: false, readAt, reason: page.isClosed() ? 'page_closed' : 'not_readable' };
  } finally {
    for (const session of sessions) void session.detach().catch(() => undefined);
  }
}

/**
 * The takeover card's request (GET /api/challenges/:id/controls). Answered only while a person holds the job
 * (human_takeover): the tab is then closed to automation, and the counts are for that person in the Waymark window.
 * They are not part of the job, MCP or the CLI. A page that cannot be read is reported as unavailable, never as an
 * error that could disturb the takeover. `statusNow` is the job's status when the read completes: if the person has
 * handed the job back (or it ended) meanwhile, the counts are discarded.
 */
export async function controlsForTakeover(job: { status: string; pageId: number }, getPage: (pageId: number) => Promise<Page>, statusNow: () => string | undefined = () => job.status): Promise<{ status: number; body: DeclaredControls | ControlsUnavailable | { error: string } }> {
  const notHeld = { status: 409, body: { error: 'Control information is shown only while a person has taken over this challenge' } };
  if (job.status !== 'human_takeover') return notHeld;
  const page = await getPage(job.pageId).catch(() => undefined);
  const body: DeclaredControls | ControlsUnavailable = page ? await readDeclaredControls(page) : { available: false, readAt: new Date().toISOString(), reason: 'page_closed' };
  return statusNow() === 'human_takeover' ? { status: 200, body } : notHeld;
}
