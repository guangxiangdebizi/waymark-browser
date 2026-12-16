import type { Frame, Page } from 'playwright-core';
import { WaymarkError } from '../../errors.js';

export interface TargetQuery {
  selector?: string;
  text?: string;
  role?: string;
  name?: string;
  exact?: boolean;
  frame?: number;
  nth?: number;
}

export interface IsolatedTargetMatch {
  x: number;
  y: number;
  box: { x: number; y: number; width: number; height: number };
  tag: string;
  type: string;
  role: string;
  checked: boolean;
  href?: string;
  label: string;
  frame?: number;
}

interface RawMatch {
  box: { x: number; y: number; width: number; height: number };
  tag: string;
  type: string;
  role: string;
  checked: boolean;
  href?: string;
  label: string;
  exactHit: boolean;
}

export function hasTargetQuery(input: Partial<TargetQuery> & { find?: TargetQuery; target?: TargetQuery }): boolean {
  const q = input.find ?? input.target ?? input;
  return Boolean(q.selector || q.text || q.role || q.name);
}

export function mergeTargetQuery(input: Partial<TargetQuery> & { find?: TargetQuery; target?: TargetQuery }): TargetQuery {
  const f = input.find ?? input.target ?? {};
  return {
    selector: f.selector ?? input.selector,
    text: f.text ?? input.text,
    role: f.role ?? input.role,
    name: f.name ?? input.name,
    exact: f.exact ?? input.exact,
    frame: f.frame ?? input.frame,
    nth: f.nth ?? input.nth
  };
}

/**
 * Evaluate an expression inside a Chromium CDP isolated world (Page.createIsolatedWorld) when available so page
 * prototype tampering and MutationObserver hooks see zero footprint; falls back to frame.evaluate on BiDi/Firefox.
 */
export async function evalInIsolatedWorld<T>(page: Page, frameIndex: number | undefined, expression: string): Promise<{ result: T; frame: Frame }> {
  const frames = page.frames().filter(f => f !== page.mainFrame() && !f.isDetached());
  const frame = frameIndex && frameIndex >= 1 ? frames[frameIndex - 1] : page.mainFrame();
  if (!frame || frame.isDetached()) throw new WaymarkError('TARGET_NOT_FOUND', `Frame ${frameIndex} does not exist on this page`);
  try {
    const cdp = await page.context().newCDPSession(page);
    try {
      const tree = await cdp.send('Page.getFrameTree') as { frameTree: any };
      const allIds: string[] = [];
      const walk = (node: any) => { if (node?.frame?.id) allIds.push(node.frame.id); for (const c of node?.childFrames ?? []) walk(c); };
      walk(tree?.frameTree);
      const frameId = frame === page.mainFrame() ? allIds[0] : (allIds[frameIndex ?? 1] ?? allIds[0]);
      if (frameId) {
        const world = await cdp.send('Page.createIsolatedWorld', { frameId, worldName: '__waymark_isolated_probe', grantUniveralAccess: true });
        const evalRes = await cdp.send('Runtime.evaluate', { contextId: world.executionContextId, expression, returnByValue: true, awaitPromise: false });
        if (!evalRes.exceptionDetails) return { result: evalRes.result.value as T, frame };
      }
    } finally {
      await cdp.detach().catch(() => undefined);
    }
  } catch { /* non-CDP engine (Firefox/Camoufox) or detached frame: run read-only query in frame */ }
  return { result: await frame.evaluate(`(${expression})`) as T, frame };
}

function buildProbeExpression(query: TargetQuery, scrollNth?: number): string {
  const qJson = JSON.stringify({ ...query, scrollNth });
  return `(() => {
    const Q = ${qJson};
    const norm = s => String(s || '').replace(/\\s+/g, ' ').trim();
    const isVis = el => {
      if (!el || el.nodeType !== 1) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 1 && r.height > 1;
    };
    const roleOf = el => {
      const explicit = (el.getAttribute('role') || '').toLowerCase();
      if (explicit) return explicit;
      const tag = el.tagName.toLowerCase();
      if (tag === 'a' && el.hasAttribute('href')) return 'link';
      if (tag === 'button' || (tag === 'input' && ['button', 'submit', 'reset'].includes((el.type || '').toLowerCase()))) return 'button';
      if (tag === 'select') return 'combobox';
      if (tag === 'textarea') return 'textbox';
      if (tag === 'input') {
        const t = (el.type || 'text').toLowerCase();
        return t === 'checkbox' ? 'checkbox' : t === 'radio' ? 'radio' : 'textbox';
      }
      return tag;
    };
    const labelOf = el => {
      const aria = el.getAttribute('aria-label');
      if (aria) return norm(aria);
      if (el.labels && el.labels.length) return norm(el.labels[0].innerText);
      const title = el.getAttribute('title') || el.getAttribute('placeholder') || el.getAttribute('alt');
      if (title) return norm(title);
      return norm(el.innerText || el.textContent || el.value || '');
    };
    const candidates = Q.selector
      ? Array.from(document.querySelectorAll(Q.selector))
      : Array.from(document.querySelectorAll('a[href],button,input,select,textarea,[role],[onclick],div,span,li,label'));
    const wantedText = norm(Q.name || Q.text || '').toLowerCase();
    const wantedRole = Q.role ? String(Q.role).toLowerCase() : '';
    const hits = [];
    for (const el of candidates) {
      if (!isVis(el)) continue;
      if (wantedRole && roleOf(el) !== wantedRole) continue;
      const lbl = labelOf(el);
      let exactHit = !wantedText;
      if (wantedText) {
        const low = lbl.toLowerCase();
        if (low === wantedText) exactHit = true;
        else if (Q.exact || !low.includes(wantedText)) continue;
        // Skip large wrapper containers when an interactive descendant already carries the label.
        if (!Q.selector && (el.tagName === 'DIV' || el.tagName === 'SPAN') && el.children.length > 3 && lbl.length > wantedText.length * 3) continue;
      }
      const r = el.getBoundingClientRect();
      hits.push({ el, box: { x: r.x, y: r.y, width: r.width, height: r.height }, tag: el.tagName, type: String(el.type || '').toLowerCase(), role: roleOf(el), checked: Boolean(el.checked), href: el.closest('a[href],area[href]')?.href || undefined, label: lbl.slice(0, 120), exactHit });
    }
    const exacts = hits.filter(h => h.exactHit);
    const pool = exacts.length ? exacts : hits;
    if (typeof Q.scrollNth === 'number' && pool[Q.scrollNth]) {
      pool[Q.scrollNth].el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const r = pool[Q.scrollNth].el.getBoundingClientRect();
      pool[Q.scrollNth].box = { x: r.x, y: r.y, width: r.width, height: r.height };
    }
    return pool.map(({ el: _el, ...rest }) => rest);
  })()`;
}

export async function resolveIsolatedTarget(page: Page, query: TargetQuery, _timeoutMs = 5000): Promise<IsolatedTargetMatch> {
  const { result: matches } = await evalInIsolatedWorld<RawMatch[]>(page, query.frame, buildProbeExpression(query));
  if (!matches.length) {
    throw new WaymarkError('TARGET_NOT_FOUND', `No visible element matched ${JSON.stringify(query)}.`, { query });
  }
  const index = query.nth ?? 0;
  if (query.nth === undefined && matches.length > 1) {
    throw new WaymarkError('AMBIGUOUS_TARGET', `${matches.length} visible elements matched ${JSON.stringify(query)}; pass nth (0-based) or a narrower selector.`, {
      query,
      candidates: matches.slice(0, 5).map((m, i) => ({ nth: i, tag: m.tag, role: m.role, label: m.label }))
    });
  }
  if (index < 0 || index >= matches.length) {
    throw new WaymarkError('TARGET_NOT_FOUND', `Match index nth=${index} out of range (found ${matches.length}).`, { query, found: matches.length });
  }
  const { result: scrolled, frame } = await evalInIsolatedWorld<RawMatch[]>(page, query.frame, buildProbeExpression(query, index));
  const picked = scrolled[index] ?? matches[index];
  let offsetX = 0;
  let offsetY = 0;
  if (frame !== page.mainFrame()) {
    const frameEl = await frame.frameElement().catch(() => null);
    const frameBox = frameEl ? await frameEl.boundingBox().catch(() => null) : null;
    if (frameBox) { offsetX = frameBox.x; offsetY = frameBox.y; }
  }
  const box = { x: picked.box.x + offsetX, y: picked.box.y + offsetY, width: picked.box.width, height: picked.box.height };
  return {
    x: box.x + box.width * (0.35 + Math.random() * 0.3),
    y: box.y + box.height * (0.35 + Math.random() * 0.3),
    box,
    tag: picked.tag,
    type: picked.type,
    role: picked.role,
    checked: picked.checked,
    href: picked.href,
    label: picked.label,
    ...(query.frame ? { frame: query.frame } : {})
  };
}
