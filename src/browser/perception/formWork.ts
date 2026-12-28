import type { Frame, Page } from 'playwright-core';
import { currentActor } from '../../audit/Actor.js';
import type { Work } from '../../core/sharedWork.js';
import type { ActOn } from '../session/actTypes.js';
import { ACCESSIBLE_NAME_SOURCE } from './captureScript.js';
import { DEEP_DOM_SOURCE, DEEP_TEXT_SOURCE } from './deepDom.js';
import { focusedFrame, frameOf as frameIn, hasTargetQuery, mergeTargetQuery } from './isolatedTarget.js';
import { evalInRefWorld, REGISTRY_SOURCE } from './refWorld.js';
import { RESOLVE_SOURCE, type TargetFactsSpec } from './targetFacts.js';
import { CONTROL_SOURCE, HIT_SOURCE, TARGET_POOL_SOURCE } from './targetPool.js';

/**
 * Reading what a form is and whether it holds input that the site has not got yet (#187). What a form came with is noted
 * in the world the refs live in, out of the page's sight, when a task first writes to it.
 */
const FORM_SOURCE = `
    ${DEEP_DOM_SOURCE}
    ${DEEP_TEXT_SOURCE}
    const NOT_TEXT = ['button', 'submit', 'reset', 'image', 'checkbox', 'radio', 'file', 'range', 'color', 'hidden', 'search'];
    const editable = n => n.localName === 'textarea' || n.localName === 'select' || n.localName === 'input' && !NOT_TEXT.includes(n.type) || n.isContentEditable && !(n.parentElement && n.parentElement.isContentEditable);
    const textOf = n => n.localName === 'select' ? String((n.selectedOptions[0] || {}).label || '') : 'value' in n ? String(n.value) : String(n.innerText || '').replace(/\\n$/, '');
    const cameWith = n => n.localName === 'select' ? String((Array.from(n.options).find(o => o.defaultSelected) || n.options[0] || {}).label || '') : 'defaultValue' in n ? String(n.defaultValue) : '';
    const hash = parts => { let h = 0x811c9dc5; for (const part of parts) { for (let i = 0; i < part.length; i++) h = Math.imul(h ^ part.charCodeAt(i), 0x01000193); h = Math.imul(h ^ 31, 0x01000193); } return parts.length + ':' + (h >>> 0); };
    const fieldsOf = scope => deepAll(scope, n => editable(n) && n.getClientRects().length);
    const formOf = (scope, fields) => [scope.localName === 'form' ? scope.getAttribute('action') || '' : '', ...fields.map(n => n.getAttribute('name') || n.getAttribute('aria-label') || n.localName)].join('|').slice(0, 300);
    const has = (fields, read) => fields.some(n => n.localName !== 'select' && read(n).trim());
    const state = scope => {
      const fields = fieldsOf(scope), noted = known.get(scope);
      const came = noted ? noted.came : hash(fields.map(cameWith)), full = noted ? noted.full : has(fields, cameWith);
      return { shape: full ? 'object' : 'new', form: formOf(scope, fields), came, now: hash(fields.map(textOf)) };
    };
    const known = globalThis[Symbol.for("waymark.forms")] ||= new Map();`;

/** The form or entry a control belongs to. `note` keeps what the form says at this moment as what it came with. */
const workExpr = (spec: TargetFactsSpec, note: boolean): string => `(() => {
    const S = ${JSON.stringify(spec)};
    ${REGISTRY_SOURCE}
    ${FORM_SOURCE}
    ${ACCESSIBLE_NAME_SOURCE}
    ${HIT_SOURCE}
    ${CONTROL_SOURCE}
    const EMBEDS = ['IFRAME', 'FRAME', 'OBJECT', 'EMBED'];
    ${RESOLVE_SOURCE}
    if (!el || el.nodeType !== 1) return { shape: 'page', form: '', came: '', now: '' };
    const form = closestDeep(el, 'form'), up = n => n.parentElement || (n.getRootNode() instanceof ShadowRoot ? n.getRootNode().host : null);
    // A field without a form is one with the fields around it: the smallest part of the page that has a control to finish with.
    let scope = form || (editable(el) ? el : null);
    while (!form && scope && up(scope) && !deepAll(scope, n => n.localName === 'button' || n.getAttribute('role') === 'button' || n.type === 'submit').length) scope = up(scope);
    if (scope && fieldsOf(scope).length && !(form && (form.getAttribute('method') || 'get').toLowerCase() === 'get' && form.getAttribute('action') !== null && !deepAll(form, n => n.isContentEditable).length)) {
      if (${note} && !known.has(scope)) { const fields = fieldsOf(scope); known.set(scope, { came: hash(fields.map(textOf)), full: has(fields, textOf) }); }
      return state(scope);
    }
    // The button of a form that is none in HTML, as script pages have them.
    if (!form) for (const other of known.keys()) if (other.isConnected && inside(other, el)) return state(other);
    const entry = closestDeep(el, 'tr,li,[role="row"],[role="listitem"],article');
    if (entry) { const text = hash([deepText(entry).replace(/\\s+/g, ' ').trim(), ...deepAll(entry, n => n.localName === 'input' && n.type === 'hidden' && n.value.length < 20).map(n => n.value)]); return { shape: 'item', form: '', came: text, now: text }; }
    return { shape: 'page', form: '', came: '', now: '' };
  })()`;

const OPEN_EXPR = `(() => {${FORM_SOURCE}
    const forms = new Set([...known.keys()].filter(n => n.isConnected));
    for (const n of deepAll(document, editable)) forms.add(closestDeep(n, 'form') || n);
    return [...forms].map(state).filter(work => work.now !== work.came);
  })()`;

const NOTHING: Work = { shape: 'page', form: '', came: '', now: '' };

function incomplete() {
  const warnings = currentActor()?.warnings;
  const note = 'A document did not answer the unsaved form check. Check the open drafts before saving.';
  if (warnings && !warnings.includes(note)) warnings.push(note);
}

export async function readWork(page: Page, input: ActOn, note: boolean, frameOf?: (ref: string) => Frame | undefined): Promise<Work> {
  const query = !input.ref && hasTargetQuery(input) ? mergeTargetQuery(input) : undefined, ref = input.ref ?? input.fields?.[0]?.ref;
  const focused = !ref && !query && !input.at;
  try {
    const where = focused ? await focusedFrame(page) : ref ? frameOf?.(ref) : query?.frame;
    return await evalInRefWorld<Work>(frameIn(page, where), workExpr({ ref, query: ref ? undefined : query, useActiveElement: focused, point: input.at, control: Boolean(input.at) }, note));
  } catch { incomplete(); return NOTHING; }
}

/** Inspect the same documents that can own refs. One slow frame must not hide a draft in another. */
export async function openForms(page: Page, limitMs = 400): Promise<Work[]> {
  if (page.isClosed()) return [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const done: Work[] = [];
  const late = new Promise<void>(resolve => { timer = setTimeout(() => { incomplete(); resolve(); }, limitMs); timer.unref?.(); });
  const checks = page.frames().map(async frame => {
    try { done.push(...await evalInRefWorld<Work[]>(frame, OPEN_EXPR, limitMs)); }
    catch { if (!frame.isDetached()) incomplete(); }
  });
  try { await Promise.race([Promise.all(checks), late]); return done.slice(); }
  finally { clearTimeout(timer); }
}
