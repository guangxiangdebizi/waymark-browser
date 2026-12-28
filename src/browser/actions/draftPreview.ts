import type { Page } from 'playwright-core';
import { DRAFT_EDIT_LIMIT, DRAFT_SNIPPET, type DraftField, type ResolvedTargetFacts } from '../../core/safetyTypes.js';
import { WaymarkError } from '../../errors.js';
import { ACCESSIBLE_NAME_SOURCE } from '../perception/captureScript.js';
import { SPLIT_FIELD_SOURCE } from '../perception/splitFields.js';
import { DEEP_DOM_SOURCE, DEEP_TEXT_SOURCE } from '../perception/deepDom.js';
import { focusedFrame, frameOf as frameIn, hasTargetQuery, mergeTargetQuery } from '../perception/isolatedTarget.js';
import { evalInRefWorld, REGISTRY_SOURCE } from '../perception/refWorld.js';
import { RESOLVE_SOURCE, type TargetFactsSpec } from '../perception/targetFacts.js';
import { CONTROL_SOURCE, HIT_SOURCE, TARGET_POOL_SOURCE } from '../perception/targetPool.js';
import type { ActOn } from '../session/actTypes.js';
import type { Frame } from 'playwright-core';
import { insertText } from '../../capabilities/execution/CdpExecutor.js';

/**
 * What a person who is asked about "Publish" has to see: the text that would go (#102). Read when the question is put
 * and again when it is answered, so that what was approved is what is sent.
 */
export interface PageDraft { fields: DraftField[]; fingerprint: string; frame: Frame }

const MAX_FIELDS = 6;
/** Fields whose content a person is never shown and Waymark never repeats: the same ones the rest of Waymark hides. */
const SECRET = 'input[type="password" i],[autocomplete*="cc-" i],[autocomplete*="password" i],[autocomplete="one-time-code" i]';

/**
 * The filled fields that belong to a control: those of its form, else those of the smallest part of the page around it
 * that has any. The longest text is the draft itself and comes first. It lives on in Waymark's own world, out of the
 * page's sight, for the case that the person changes it.
 */
const draftExpr = (spec: TargetFactsSpec): string => `(() => {
    const S = ${JSON.stringify(spec)};
    ${REGISTRY_SOURCE}
    ${DEEP_DOM_SOURCE}
    ${DEEP_TEXT_SOURCE}
    ${ACCESSIBLE_NAME_SOURCE}
    ${SPLIT_FIELD_SOURCE}
    ${HIT_SOURCE}
    ${CONTROL_SOURCE}
    const EMBEDS = ['IFRAME', 'FRAME', 'OBJECT', 'EMBED'];
    ${RESOLVE_SOURCE}
    if (!el || el.nodeType !== 1) return { fields: [], print: '' };
    const NOT_TEXT = ['button', 'submit', 'reset', 'image', 'checkbox', 'radio', 'file', 'range', 'color', 'hidden'];
    const editable = n => n.localName === 'textarea' || n.localName === 'select' || n.localName === 'input' && !NOT_TEXT.includes(n.type) || n.isContentEditable && !(n.parentElement && n.parentElement.isContentEditable);
    const textOf = n => 'value' in n ? String(n.localName === 'select' ? (n.selectedOptions[0] || {}).label || '' : n.value) : String(n.innerText || '').replace(/\\n$/, '');
    const filled = root => deepAll(root, n => editable(n) && textOf(n).trim() && n.getClientRects().length);
    let scope = closestDeep(el, 'form') || el, found = filled(scope);
    if (editable(el) && textOf(el).trim() && !found.includes(el)) found.unshift(el);
    for (let up = scope; !found.length && up; ) {
      up = up.parentElement || (up.getRootNode() instanceof ShadowRoot ? up.getRootNode().host : null);
      if (up) found = filled(up);
    }
    const secret = n => n.matches(${JSON.stringify(SECRET)}) || codeBox(n);
    const weight = n => (secret(n) || n.localName === 'select' ? -1 : textOf(n).length);
    found.sort((a, b) => weight(b) - weight(a));
    let print = 0x811c9dc5;
    for (const n of found) { const s = textOf(n); for (let i = 0; i < s.length; i++) print = Math.imul(print ^ s.charCodeAt(i), 0x01000193); print = Math.imul(print ^ 31, 0x01000193); }
    globalThis.__waymarkDraft = found.length && weight(found[0]) >= 0 ? found[0] : undefined;
    return { print: found.length + ':' + (print >>> 0), fields: found.slice(0, ${MAX_FIELDS}).map((n, i) => {
      const s = textOf(n), hide = secret(n);
      return { fieldLabel: nameOf(n).slice(0, 80), charCount: s.length, snippet: hide ? '' : s.slice(0, ${DRAFT_SNIPPET}), ...(hide ? { masked: true } : {}),
        ...(i === 0 && !hide && n.localName !== 'select' && !n.readOnly && s.length <= ${DRAFT_EDIT_LIMIT} ? { text: s } : {}) };
    }) };
  })()`;

/** The draft on the page around the target of a click or a key. None there is no reason to refuse anything. */
export async function readPageDraft(page: Page, input: ActOn, frameOf?: (ref: string) => Frame | undefined): Promise<PageDraft | undefined> {
  const query = !input.ref && hasTargetQuery(input) ? mergeTargetQuery(input) : undefined;
  const focused = !input.ref && !query && !input.at;
  try {
    const where = focused ? await focusedFrame(page) : input.ref ? frameOf?.(input.ref) : query?.frame;
    const frame = frameIn(page, where), result = await evalInRefWorld<{ fields: DraftField[]; print: string }>(frame, draftExpr({ ref: input.ref, query, useActiveElement: focused, point: input.at, control: Boolean(input.at) }));
    return result.fields.length ? { fields: result.fields, fingerprint: result.print, frame } : undefined;
  } catch { return undefined; }
}

const drafted = (fieldLabel: string, value: string, masked: boolean): DraftField => ({
  fieldLabel, charCount: value.length, snippet: masked ? '' : value.slice(0, DRAFT_SNIPPET), ...(masked ? { masked } : value.length <= DRAFT_EDIT_LIMIT ? { text: value } : {})
});

/** What the call itself would enter. Only a single text can be edited: which of several fields a change is for would be a guess. */
export function draftOfCall(input: ActOn, targets: Array<{ input: ActOn; facts: ResolvedTargetFacts }>): DraftField[] | undefined {
  if (!['fill', 'type', 'paste', 'evaluate'].includes(input.kind)) return undefined;
  const parts = targets.filter(part => part.input.value !== undefined).slice(0, MAX_FIELDS).map(({ input: part, facts }) =>
    drafted(facts.accName || facts.name || facts.role || part.kind, part.value!, facts.inputType === 'password' || /cc-|password|one-time-code/i.test(facts.autocomplete ?? '')));
  // A page script is shown and never edited: the person would be writing code for a page they do not see.
  if (parts.length > 1 || (input.kind as string) === 'evaluate') for (const part of parts) delete part.text;
  return parts.length ? parts : undefined;
}

/** Enter the person's own wording in place of the draft on the page, through the browser's input, and make sure that it is there. */
export async function writePageDraft(page: Page, draft: PageDraft, value: string): Promise<void> {
  const run = async <T>(expression: string) => await evalInRefWorld<T>(draft.frame, expression);
  const ready = await run<boolean>(`(() => {
    const el = globalThis.__waymarkDraft;
    if (!el || !el.isConnected) return false;
    el.focus();
    if ('select' in el) el.select();
    else { const all = document.createRange(); all.selectNodeContents(el); const now = getSelection(); now.removeAllRanges(); now.addRange(all); }
    return true;
  })()`);
  if (ready) await insertText(page, value);
  const has = ready && await run<string>(`(() => { const el = globalThis.__waymarkDraft; return String('value' in el ? el.value : el.innerText || '').replace(/\\s+/g, ' ').trim(); })()`);
  if (has !== value.replace(/\s+/g, ' ').trim()) {
    throw new WaymarkError('TARGET_DRIFT', 'The user approved a changed text, but the page did not take it over. Nothing was sent; look at the field before trying again.', { reason: 'draft_not_applied' });
  }
}
