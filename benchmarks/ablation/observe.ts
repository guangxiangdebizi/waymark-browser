import type { CDPSession, Frame, Page } from 'playwright-core';
import type { DomCounts } from './types.js';

/**
 * DOM change observer (#103) and the full accessibility tree used by arm R.
 *
 * The observer is a MutationObserver injected into every document of the tab (init script for documents yet to come,
 * evaluate for those already there), reporting each batch of records through a CDP binding. It changes no DOM. It also
 * observes shadow roots: open ones found at install and in added subtrees, and every root created later (it wraps
 * Element.prototype.attachShadow, which page scripts can notice). Records are counted from markStart() to cutoff():
 * all attribute changes, data-agent-ref attribute changes, nodes added and nodes removed. Not counted: text node edits
 * in place, property-only changes (an input's value), closed shadow roots created before install. Frames where it is not
 * running, at the start or at the cutoff, are listed as not covered; frames that went away in between are listed as
 * partially covered (changes after their last report are missing), never counted as zero.
 */

const BINDING = '__wmAblationObserve';
const REF_ATTR = 'data-agent-ref';

const OBSERVER_SOURCE = `(() => {
  const key = Symbol.for('wm.ablation.observer');
  if (window[key]) return;
  const doc = Math.random().toString(36).slice(2) + Date.now().toString(36);
  const tally = { attributes_all: 0, attributes_ref: 0, nodes_added: 0, nodes_removed: 0, shadow_roots: 0 };
  const opts = { attributes: true, childList: true, subtree: true };
  const roots = new WeakSet();
  let observer;
  const watch = root => { if (!root || roots.has(root)) return; roots.add(root); tally.shadow_roots++; observer.observe(root, opts); scan(root); };
  const scan = node => {
    if (!node || !node.querySelectorAll) return;
    if (node.shadowRoot) watch(node.shadowRoot);
    for (const el of node.querySelectorAll('*')) if (el.shadowRoot) watch(el.shadowRoot);
  };
  const add = list => {
    for (const m of list) {
      if (m.type === 'attributes') { tally.attributes_all++; if (m.attributeName === ${JSON.stringify(REF_ATTR)}) tally.attributes_ref++; }
      else if (m.type === 'childList') { tally.nodes_added += m.addedNodes.length; tally.nodes_removed += m.removedNodes.length; for (const n of m.addedNodes) scan(n); }
    }
  };
  const report = () => { try { window[${JSON.stringify(BINDING)}](JSON.stringify({ doc, tally })); } catch {} };
  observer = new MutationObserver(list => { add(list); report(); });
  observer.observe(document, opts);
  const original = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (init) { const root = original.call(this, init); try { watch(root); } catch {} return root; };
  scan(document);
  addEventListener('pagehide', () => { add(observer.takeRecords()); report(); });
  Object.defineProperty(window, key, { value: { pull: () => { add(observer.takeRecords()); return { doc, tally: { ...tally } }; } }, enumerable: false });
})()`;

type Tally = Pick<DomCounts, 'attributes_all' | 'attributes_ref' | 'nodes_added' | 'nodes_removed'>;
const KEYS: Array<keyof Tally> = ['attributes_all', 'attributes_ref', 'nodes_added', 'nodes_removed'];
const ZERO = (): Tally => ({ attributes_all: 0, attributes_ref: 0, nodes_added: 0, nodes_removed: 0 });
type FrameNote = { url: string; reason: string };

/**
 * Each document reports its cumulative tally under a random document id. Tallies only grow, so late or reordered
 * reports are harmless (the largest value per field wins); the count is the sum over documents of
 * (latest tally - tally at markStart).
 */
export class DomObserver {
  private readonly latest = new Map<string, Tally>();
  private baseline = new Map<string, Tally>();
  private readonly detached: FrameNote[] = [];
  private startUncovered: FrameNote[] = [];
  private shadowRoots = 0;
  private started = false;
  private open = true;

  private constructor(private readonly page: Page) {}

  /** Attach before the start page loads so the page's own changes are seen from the first document on. */
  static async attach(page: Page): Promise<DomObserver> {
    const observer = new DomObserver(page);
    await page.exposeBinding(BINDING, (_source: { frame: Frame }, raw: string) => observer.record(raw));
    await page.addInitScript(OBSERVER_SOURCE);
    for (const frame of page.frames()) await frame.evaluate(OBSERVER_SOURCE).catch(() => undefined);
    page.on('framedetached', frame => { if (observer.started && observer.open) observer.detached.push({ url: frame.url(), reason: 'frame removed before cutoff: changes after its last report are not counted' }); });
    return observer;
  }

  private record(raw: string | { doc: string; tally: Tally & { shadow_roots?: number } }): void {
    if (!this.open) return;
    try {
      const { doc, tally } = typeof raw === 'string' ? JSON.parse(raw) as { doc: string; tally: Tally & { shadow_roots?: number } } : raw;
      const prev = this.latest.get(doc) ?? ZERO();
      this.latest.set(doc, Object.fromEntries(KEYS.map(k => [k, Math.max(prev[k], Number(tally[k]) || 0)])) as unknown as Tally);
      this.shadowRoots = Math.max(this.shadowRoots, Number(tally.shadow_roots) || 0);
    } catch { /* not from our script */ }
  }

  private async pullAll(): Promise<{ covered: string[]; uncovered: FrameNote[] }> {
    const covered: string[] = [], uncovered: FrameNote[] = [];
    for (const frame of this.page.frames()) {
      const url = frame.url();
      try {
        const got = await frame.evaluate(() => {
          const handle = (window as unknown as Record<symbol, { pull(): unknown } | undefined>)[Symbol.for('wm.ablation.observer')];
          return handle ? handle.pull() : null;
        }) as { doc: string; tally: Tally } | null;
        if (!got) { uncovered.push({ url, reason: 'observer not installed in this document' }); continue; }
        this.record(got);
        covered.push(url);
      } catch (err) {
        uncovered.push({ url, reason: `not reachable: ${(err as Error).message.split('\n')[0].slice(0, 120)}` });
      }
    }
    return { covered, uncovered };
  }

  /** Initial state reached: changes are counted from here. Frames not covered now are reported at cutoff too. */
  async markStart(): Promise<void> {
    this.startUncovered = (await this.pullAll()).uncovered.map(note => ({ ...note, reason: `at start: ${note.reason}` }));
    this.baseline = new Map([...this.latest].map(([doc, tally]) => [doc, { ...tally }]));
    this.started = true;
  }

  /** Action cutoff: pull every reachable document, stop counting and report. */
  async cutoff(): Promise<DomCounts> {
    const { covered, uncovered } = await this.pullAll();
    this.open = false;
    const totals = ZERO();
    for (const [doc, tally] of this.latest) {
      const base = this.baseline.get(doc) ?? ZERO();
      for (const k of KEYS) totals[k] += tally[k] - base[k];
    }
    return { ...totals, frames_covered: covered, frames_uncovered: [...this.startUncovered, ...uncovered], frames_partial: [...this.detached], shadow_roots_observed: this.shadowRoots };
  }
}

interface AxNode {
  nodeId: string; ignored?: boolean; role?: { value?: string }; name?: { value?: string }; value?: { value?: unknown };
  properties?: Array<{ name: string; value?: { value?: unknown } }>; childIds?: string[]; backendDOMNodeId?: number; parentId?: string;
}

interface DomNode { backendNodeId: number; nodeName?: string; frameId?: string; attributes?: string[]; children?: DomNode[]; contentDocument?: DomNode; shadowRoots?: DomNode[] }

const SKIP_ROLES = new Set(['none', 'generic', 'InlineTextBox', 'LineBreak', 'presentation']);
const STATE_PROPS = ['checked', 'selected', 'expanded', 'disabled', 'required', 'pressed', 'readonly', 'invalid'];
const MAX_FRAMES = 10;

function domIndex(root: DomNode): { attrs: Map<number, Map<string, string>>; frames: Array<{ frameId: string; url: string; inProcess: boolean }> } {
  const attrs = new Map<number, Map<string, string>>(), frames: Array<{ frameId: string; url: string; inProcess: boolean }> = [];
  const walk = (node: DomNode) => {
    const own = new Map<string, string>();
    for (let i = 0; i + 1 < (node.attributes?.length ?? 0); i += 2) own.set(node.attributes![i], node.attributes![i + 1]);
    if (own.size) attrs.set(node.backendNodeId, own);
    if (node.frameId && (node.nodeName === 'IFRAME' || node.nodeName === 'FRAME')) frames.push({ frameId: node.frameId, url: own.get('src') ?? '', inProcess: Boolean(node.contentDocument) });
    for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? []), ...(node.contentDocument ? [node.contentDocument] : [])]) walk(child);
  };
  walk(root);
  return { attrs, frames };
}

function lineOf(node: AxNode, attrs: Map<string, string> | undefined): { line?: string; ref?: string } {
  const role = node.role?.value ?? '';
  const name = String(node.name?.value ?? '').replace(/\s+/g, ' ').trim();
  if (node.ignored || (SKIP_ROLES.has(role) && !name) || role === 'InlineTextBox') return {};
  if (role === 'StaticText' && !name) return {};
  const parts = [role === 'StaticText' ? 'text' : role];
  if (name) parts.push(JSON.stringify(name.slice(0, 180)));
  const ref = attrs?.get(REF_ATTR);
  if (ref) parts.push(`[ref=${ref}]`);
  const secret = attrs?.get('type') === 'password';
  const value = node.value?.value;
  if (value !== undefined && value !== '' && role !== 'StaticText') parts.push(secret ? 'value=(hidden)' : `value=${JSON.stringify(String(value).slice(0, 60))}`);
  for (const prop of node.properties ?? []) if (STATE_PROPS.includes(prop.name) && prop.value?.value !== undefined && prop.value.value !== false && prop.value.value !== 'false') parts.push(prop.value.value === true || prop.value.value === 'true' ? prop.name : `${prop.name}=${String(prop.value.value)}`);
  return { line: parts.join(' '), ...(ref ? { ref } : {}) };
}

/**
 * What a ref means to the model (review r8 §1): Chromium's role and accessible name of the node it sits on, its state
 * (the AX states the tree shows and its value), and its target (the attributes that decide where an action goes).
 * Compared between the two captures of arm R; two equal fingerprints say the ref names the same thing in both.
 */
export interface RefSemantics { role: string; name: string; ignored: boolean; state: string; target: string }
const TARGET_ATTRS = ['href', 'action', 'formaction', 'for', 'form', 'type', 'src', 'target'];

function semanticsOf(node: AxNode, attrs: Map<string, string>): RefSemantics {
  const state = (node.properties ?? []).filter(p => STATE_PROPS.includes(p.name) && p.value?.value !== undefined).map(p => `${p.name}=${String(p.value!.value)}`).sort();
  const value = node.value?.value;
  if (value !== undefined && value !== '') state.push(`value=${JSON.stringify(String(value))}`);
  return {
    role: node.role?.value ?? '', name: String(node.name?.value ?? '').replace(/\s+/g, ' ').trim(), ignored: Boolean(node.ignored),
    state: state.join(' '), target: TARGET_ATTRS.filter(a => attrs.has(a)).map(a => `${a}=${JSON.stringify(attrs.get(a))}`).join(' ')
  };
}

export const sameSemantics = (a: RefSemantics, b: RefSemantics) => a.role === b.role && a.name === b.name && a.ignored === b.ignored && a.state === b.state && a.target === b.target;

interface Rendered { lines: string[]; refs: string[]; refNodes: Record<string, number>; semantics: Record<string, RefSemantics> }

function renderTree(nodes: AxNode[], attrs: Map<number, Map<string, string>>, depth0: number, out: Rendered): void {
  const byId = new Map(nodes.map(node => [node.nodeId, node]));
  // Every node that carries a ref gets its fingerprint, shown in the tree or not (ignored nodes included).
  for (const node of nodes) {
    const own = node.backendDOMNodeId === undefined ? undefined : attrs.get(node.backendDOMNodeId), ref = own?.get(REF_ATTR);
    if (ref && own && (!out.semantics[ref] || out.semantics[ref].ignored)) out.semantics[ref] = semanticsOf(node, own);
  }
  const walk = (node: AxNode, depth: number) => {
    const { line, ref } = lineOf(node, node.backendDOMNodeId === undefined ? undefined : attrs.get(node.backendDOMNodeId));
    if (line) out.lines.push(`${'  '.repeat(depth)}- ${line}`);
    if (ref) { out.refs.push(ref); out.refNodes[ref] = node.backendDOMNodeId!; }
    for (const id of node.childIds ?? []) { const child = byId.get(id); if (child) walk(child, line ? depth + 1 : depth); }
  };
  for (const root of nodes.filter(node => !node.parentId)) walk(root, depth0);
}

export interface AxCapture { tree: string; nodes: number; refs: string[]; ref_nodes: Record<string, number>; ref_semantics: Record<string, RefSemantics>; dom_ref_nodes: Record<string, number>; frames_included: string[]; frames_not_included: string[] }

/**
 * The cleaned full accessibility tree of the main frame and of every same-process child frame (up to 10, the frames a
 * compact snapshot can reach), with Waymark refs joined on through data-agent-ref. Out-of-process frames are listed as
 * not included. ref_nodes: the DOM node (backend node id) each shown ref sits on; dom_ref_nodes: the node every
 * data-agent-ref of the DOM sits on (shown or not); ref_semantics: each ref's fingerprint (RefSemantics).
 */
export async function fullAccessibilityTree(page: Page): Promise<AxCapture> {
  return await withCdp(page, async cdp => {
    const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true }) as { root: DomNode };
    const { attrs, frames } = domIndex(root);
    const out: Rendered = { lines: [], refs: [], refNodes: {}, semantics: {} }, included: string[] = [], notIncluded: string[] = [];
    const { nodes } = await cdp.send('Accessibility.getFullAXTree', {}) as { nodes: AxNode[] };
    renderTree(nodes, attrs, 0, out);
    for (const [index, frame] of frames.entries()) {
      if (index >= MAX_FRAMES || !frame.inProcess) { notIncluded.push(frame.url); continue; }
      try {
        const sub = await cdp.send('Accessibility.getFullAXTree', { frameId: frame.frameId } as never) as { nodes: AxNode[] };
        out.lines.push(`- frame ${included.length + 1} ${JSON.stringify(frame.url)}`);
        renderTree(sub.nodes, attrs, 1, out);
        included.push(frame.url);
      } catch { notIncluded.push(frame.url); }
    }
    const domRefNodes: Record<string, number> = {};
    for (const [node, own] of attrs) { const ref = own.get(REF_ATTR); if (ref) domRefNodes[ref] = node; }
    return { tree: out.lines.join('\n'), nodes: out.lines.length, refs: out.refs, ref_nodes: out.refNodes, ref_semantics: out.semantics, dom_ref_nodes: domRefNodes, frames_included: included, frames_not_included: notIncluded };
  });
}

/**
 * A document version for arm R (review r8 §1): a MutationObserver in every frame of the tab counts attribute, child list
 * and text (characterData) changes, except the data-agent-ref attributes a snapshot writes. Installed before the compact
 * snapshot and read after the full tree: `changed` is true when any counted change happened in between, when a frame
 * that had the counter lost it (it navigated), or when the counter could not be installed in the main frame (unknown is
 * never "unchanged"). Observing changes nothing in the page. Page sources are strings (no bundler helper reaches the
 * page).
 */
export async function documentVersion(page: Page): Promise<{ changed(): Promise<boolean> }> {
  const key = JSON.stringify(`wm.ablation.version.${Math.random().toString(36).slice(2)}`);
  const counted = `(m => !(m.type === 'attributes' && m.attributeName === ${JSON.stringify(REF_ATTR)}))`;
  const install = `(() => { let count = 0; const ok = ${counted}; const o = new MutationObserver(list => { for (const m of list) if (ok(m)) count++; });
    o.observe(document, { attributes: true, childList: true, characterData: true, subtree: true });
    Object.defineProperty(window, Symbol.for(${key}), { value: { read: () => { for (const m of o.takeRecords()) if (ok(m)) count++; o.disconnect(); return count; } }, configurable: true });
    return true; })()`;
  const read = `(() => { const h = window[Symbol.for(${key})]; return h ? h.read() : null; })()`;
  const main = page.mainFrame();
  const frames: Frame[] = [];
  let mainInstalled = false;
  for (const frame of page.frames()) {
    if (await frame.evaluate(install).catch(() => false)) { frames.push(frame); if (frame === main) mainInstalled = true; }
  }
  return {
    changed: async () => {
      if (!mainInstalled) return true;
      let total = 0;
      for (const frame of frames) {
        const n = await frame.evaluate(read).catch(() => null) as number | null;
        if (n === null) return true;
        total += n;
      }
      return total > 0;
    }
  };
}

async function withCdp<T>(page: Page, work: (cdp: CDPSession) => Promise<T>): Promise<T> {
  let cdp: CDPSession;
  try { cdp = await page.context().newCDPSession(page); } catch (err) { throw new Error(`Full AX tree needs a Chromium DevTools session: ${(err as Error).message}`); }
  try { return await work(cdp); } finally { await cdp.detach().catch(() => undefined); }
}
