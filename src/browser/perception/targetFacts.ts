import { ACCESSIBLE_NAME_SOURCE } from './captureScript.js';
import { DEEP_DOM_SOURCE, DEEP_TEXT_SOURCE } from './deepDom.js';
import type { TargetQuery } from './isolatedTarget.js';
import { REGISTRY_SOURCE } from './refWorld.js';
import { ROW_SOURCE } from './rowContext.js';
import { CONTROL_SOURCE, HIT_SOURCE, TARGET_POOL_SOURCE } from './targetPool.js';

export interface TargetFactsSpec {
  ref?: string; query?: TargetQuery; useActiveElement?: boolean; point?: { x: number; y: number };
  /** The action lands on this exact point of the element, so what is there is assessed instead of the whole. */
  offset?: { x: number; y: number };
  /** Assess the control the element at `point` belongs to. */
  control?: boolean;
}

/** Sets `host` (the addressed element), `el` (the one the facts describe) and `covered` from the spec `S`. */
export const RESOLVE_SOURCE = `
    const resolveEl = () => {
      if (S.ref) { const own = registry.at.get(S.ref)?.deref(); return own && own.isConnected ? own : null; }
      // Same candidate list and 0-based nth as the executor (resolveIsolatedTarget), so assess == act.
      if (S.query) return ((${TARGET_POOL_SOURCE})(S.query)[S.query.nth ?? 0] || {}).el || null;
      if (S.point) {
        const hit = hitAt(S.point.x, S.point.y);
        if (!S.control) return hit;
        return hit && !EMBEDS.includes(hit.tagName) ? controlOf(hit) : hit;
      }
      if (S.useActiveElement) {
        let a = document.activeElement;
        while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
        return a && a !== document.body ? a : null;
      }
      return null;
    };
    const host = resolveEl();
    let el = host, covered = false;
    if (S.offset && host) {
      const b = host.getBoundingClientRect(), x = b.left + S.offset.x, y = b.top + S.offset.y;
      const holds = n => { const q = n.getBoundingClientRect(); return x >= q.left && y >= q.top && x < q.right && y < q.bottom; };
      // Off screen there is nothing to hit: the last descendant around the point is the innermost, topmost one.
      const inView = x >= 0 && y >= 0 && x < innerWidth && y < innerHeight;
      const hit = inView ? hitAt(x, y) : deepAll(host, holds).pop() || host;
      covered = !hit || !within(host, hit) && !Array.from(host.labels || []).some(label => within(label, hit));
      if (S.offset.x < 0 || S.offset.y < 0 || S.offset.x >= b.width || S.offset.y >= b.height) el = null;
      else if (!covered) el = EMBEDS.includes(hit.tagName) ? hit : controlOf(hit);
    }`;

/** The caller of a ref has been told what stands in its row by now. */
export const toldRowExpr = (ref: string): string => `(() => {${REGISTRY_SOURCE}${DEEP_DOM_SOURCE}${ROW_SOURCE} const el = registry.at.get(${JSON.stringify(ref)})?.deref(); if (el) toldRow(el); })()`;

/** What the safety policy and the drift checks work from, read in the world the refs live in and without touching the page. */
export function buildTargetFactsExpr(spec: TargetFactsSpec): string {
  return `(() => {
    const S = ${JSON.stringify(spec)};
    ${REGISTRY_SOURCE}
    const norm = s => String(s || '').replace(/\\s+/g, ' ').trim();
    ${DEEP_DOM_SOURCE}
    ${DEEP_TEXT_SOURCE}
    ${ACCESSIBLE_NAME_SOURCE}
    ${HIT_SOURCE}
    ${CONTROL_SOURCE}
    const EMBEDS = ['IFRAME', 'FRAME', 'OBJECT', 'EMBED'];
    ${RESOLVE_SOURCE}
    ${ROW_SOURCE}
    if (!el || el.nodeType !== 1) return { found: false, documentId: registry.document, frameOrigin: location.origin };
    const r = el.getBoundingClientRect();
    const tag = el.tagName.toLowerCase();
    const inputType = tag === 'input' ? String(el.getAttribute('type') || 'text').toLowerCase() : undefined;
    const role = el.getAttribute('role') || (tag === 'input' ? inputType : tag);
    const visibleText = norm(deepText(el) || (tag === 'input' && ['submit','button'].includes(inputType) ? el.value : ''));
    const ariaLabel = norm(el.getAttribute('aria-label') || '');
    const name = visibleText || ariaLabel || norm(el.getAttribute('placeholder') || el.getAttribute('title') || '');
    const labelMismatch = Boolean(visibleText && ariaLabel && visibleText.toLowerCase() !== ariaLabel.toLowerCase() && !visibleText.toLowerCase().includes(ariaLabel.toLowerCase()) && !ariaLabel.toLowerCase().includes(visibleText.toLowerCase()));
    const form = closestDeep(el, 'form');
    const formHasSensitiveField = Boolean(form && deepAll(form).some(field => field.matches('input[type="password" i],input[autocomplete*="cc-" i],input[autocomplete*="password" i],input[autocomplete="one-time-code" i]')));
    const isSubmit = (tag === 'button' || tag === 'input') && (el.type === 'submit' || el.type === 'image');
    const inDialog = Boolean(closestDeep(el, 'dialog[open],[role="dialog"],[role="alertdialog"],[aria-modal="true"]'));
    const isMultiline = tag === 'textarea' || el.isContentEditable || role === 'textbox' && el.getAttribute('aria-multiline') === 'true';
    const isEditable = tag === 'input' && !['button','submit','reset','checkbox','radio','file','hidden','image'].includes(inputType) || isMultiline;
    const accName = nameOf(el);
    const stableName = stableNameOf(el);
    const isTerminalLike = Boolean(closestDeep(el, '.xterm,.terminal,[data-terminal],[aria-label*="terminal" i]'));
    let occluded = covered;
    // Only a target already fully in view is clicked where it stands; anything else is scrolled first, so a sticky
    // bar over its current position says nothing about the point that will actually be clicked.
    if (!S.offset && !S.control && r.width > 0 && r.height > 0 && r.top >= 0 && r.left >= 0 && r.bottom <= window.innerHeight && r.right <= window.innerWidth) {
      const cx = Math.min(window.innerWidth - 1, Math.max(0, r.left + r.width / 2));
      const cy = Math.min(window.innerHeight - 1, Math.max(0, r.top + r.height / 2));
      // Hit-test the way the click will land: down through open shadow roots, and compare ancestry across them.
      const hit = hitAt(cx, cy);
      if (hit && hit !== el && !within(el, hit) && !within(hit, el)) {
        const lbl = el.labels && el.labels[0];
        // A bar that stays where it is lies over what is scrolled under it. An act brings its target into the middle of the window, clear of the bar.
        const pinned = node => { for (let n = node; n; n = composedParent(n)) if (/fixed|sticky/.test(getComputedStyle(n).position)) return n; return null; };
        const bar = pinned(hit), b = bar && !pinned(el) && bar.getBoundingClientRect();
        const passed = b && !(b.left <= innerWidth / 2 && b.right >= innerWidth / 2 && b.top <= innerHeight / 2 && b.bottom >= innerHeight / 2);
        if (!passed && (!lbl || (hit !== lbl && !lbl.contains(hit)))) occluded = true;
      }
    }
    return {
      found: true, tag, role, inputType,
      ref: registry.of.get(el), row: S.ref ? otherRow(host) : undefined,
      host: host !== el ? { accName: nameOf(host), stableName: stableNameOf(host), visibleText: norm(deepText(host)), isEditable: Boolean(host.isContentEditable) } : undefined,
      autocomplete: el.getAttribute('autocomplete') || undefined,
      name, accName, stableName, visibleText, ariaLabel, labelMismatch,
      inForm: Boolean(form), formAction: form ? String(form.getAttribute('action') || '') : undefined,
      formMethod: form ? String((isSubmit && el.getAttribute('formmethod')) || form.getAttribute('method') || 'get').toLowerCase() : undefined,
      enterKeyHint: el.getAttribute('enterkeyhint') || undefined,
      formHasSensitiveField, isSubmit, inDialog, isEditable, isMultiline, isTerminalLike, occluded,
      box: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
      documentId: registry.document,
      frameOrigin: location.origin,
      frameUrl: location.href
    };
  })()`;
}
