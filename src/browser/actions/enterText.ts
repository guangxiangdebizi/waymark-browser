import type { ElementHandle, JSHandle, Page } from 'playwright-core';
import { limitMs } from '../../core/deadline.js';
import type { KeyboardContext } from '../../core/options.js';
import { seenSecrets } from '../../core/secrets/seenSecrets.js';
import { outcomeLogs } from '../outcome/outcomeLog.js';
import { compiled } from '../perception/aimPoint.js';
import { DEEP_DOM_SOURCE } from '../perception/deepDom.js';
import { SPLIT_FIELD_SOURCE } from '../perception/splitFields.js';
import { prepareEditableSession, type BlurShield, type EditableSession } from './editableTarget.js';
import { acceptedValue, putValue } from './setValue.js';

/** How long a page may take to lead on to the next field: as long as a control may take to show what was typed. */
const LEADS_ON_MS = 400;

/** How much a field still takes of a text that goes on in the next one; null where the text ends with the field. */
const ROOM = compiled<[Element], { take: number; code: boolean } | null>(`el => {${DEEP_DOM_SOURCE}${SPLIT_FIELD_SOURCE}
    if (!partAfter(el)) return codeBox(el) ? { take: 0, code: true } : null;
    const chosen = el.selectionEnd === null ? 0 : el.selectionEnd - el.selectionStart, take = limitOf(el) - (el.value.length - chosen);
    return { take: Number.isFinite(take) ? Math.max(0, take) : 0, code: codeBox(el) };
  }`);

interface Lead { next: Promise<HTMLElement | null>; gone: boolean; stop(): void }
/**
 * Lets the focus go when the page itself moves it, as its answer to our key, from the full field to the empty one after
 * it. Whatever else takes the focus, the shield still takes it back: another field, another form, a person's click.
 */
const LEAD = compiled<[Element, BlurShield], Lead>(`(el, shield) => {${DEEP_DOM_SOURCE}${SPLIT_FIELD_SOURCE}
    let typed = false, found;
    const limit = limitOf(el), next = new Promise(resolve => { found = resolve; });
    const listeners = [...['keydown', 'beforeinput', 'input'].map(type => [el, type, event => { if (event.isTrusted) typed = event.key !== 'Tab'; }]),
      ...['pointerdown', 'mousedown', 'touchstart'].map(type => [window, type, event => { if (event.isTrusted) typed = false; }])];
    for (const [on, type, note] of listeners) on.addEventListener(type, note, true);
    shield.leads = event => {
      const to = event.relatedTarget, field = to && to.shadowRoot ? deepAll(to, lineField)[0] : to;
      // A page that handles the key itself moves on before the character is in the field.
      if (!typed || !field || field.value || field !== partAfter(el) || limit > 1 && el.value.length < limit) return false;
      way.gone = true;
      found(field);
      return true;
    };
    const way = { next, gone: false, stop() { shield.leads = undefined; for (const [on, type, note] of listeners) on.removeEventListener(type, note, true); } };
    return way;
  }`);

type Enter = (text: string, context: Pick<KeyboardContext, 'secret' | 'isContentEditable' | 'ensureFocus' | 'newlineKey'>) => Promise<void>;

/**
 * Types a text into a field and has it checked. Where the page takes the text in several fields and leads on from one to
 * the next by itself, the text goes on there (#250), by keys and by touch alike; the check then covers all of them.
 */
export async function typeIntoFields(page: Page, first: EditableSession, value: string, timeoutMs: number, type: Enter): Promise<{ repaired: boolean }> {
  const put = (text: string, field: EditableSession, secret?: true, lead?: JSHandle<Lead>) => type(text, {
    ...(secret ? { secret } : {}), isContentEditable: field.isContentEditable, newlineKey: () => field.newlineKey(),
    // Once the page has led on, the focus stays where it is.
    ensureFocus: async () => { if (!lead || !await lead.evaluate(way => way.gone).catch(() => false)) await field.ensureFocus(); }
  });
  if (first.whole) return await setIn(page, first, value, timeoutMs);
  const chars = Array.from(value), room = value && !value.includes('\n') ? await first.ask(ROOM) : undefined;
  if (!room || !room.code && (!room.take || room.take >= chars.length)) {
    await put(value, first);
    const check = await first.reconcile(value);
    await first.watch(value);
    return check;
  }
  // Written nowhere: the network record knows it by its value once the page sends it (#196).
  if (room.code) seenSecrets.note(value, 4);
  const fields: Array<{ field: EditableSession; text: string }> = [];
  try {
    for (let field = first, at = 0; ;) {
      const take = field === first ? room.take : (await field.ask(ROOM))?.take, rest = chars.slice(at).join('');
      if (!take || take >= chars.length - at) { fields.push({ field, text: rest }); await put(rest, field, true); break; }
      const part = chars.slice(at, at += take).join(''), lead = await field.lead(LEAD);
      fields.push({ field, text: part });
      await put(part, field, true, lead);
      const next = await nextField(lead);
      if (next) { field = await prepareEditableSession(page, { handle: next, clear: false, timeoutMs }); continue; }
      // The page does not lead on. The rest goes where it was meant to, and the check says what the field did with it.
      fields.at(-1)!.text += chars.slice(at).join('');
      await put(chars.slice(at).join(''), field, true);
      break;
    }
    // Never entered again: the page may have sent the first parts already.
    if (fields.length > 1) await watchFields(fields, value, room.code); else await first.watch(value);
    return { repaired: false };
  } finally { for (const { field } of fields.slice(1)) await field.dispose(); }
}

async function setIn(page: Page, field: EditableSession, value: string, timeoutMs: number): Promise<{ repaired: boolean }> {
  const control = await field.own();
  if (!control) throw new Error('The field is no longer on the page; take a snapshot.');
  try {
    const accepted = await acceptedValue(control, value);
    await putValue(page, control, accepted, timeoutMs);
    await field.watch(accepted);
    return { repaired: false };
  } finally { await control.dispose().catch(() => undefined); }
}

async function nextField(lead: JSHandle<Lead> | undefined): Promise<ElementHandle<HTMLElement> | undefined> {
  if (!lead) return undefined;
  try {
    const found = await lead.evaluateHandle((way, ms) => Promise.race([way.next, new Promise<null>(resolve => { setTimeout(() => resolve(null), ms); })]), limitMs(LEADS_ON_MS)).catch(() => undefined);
    const next = found?.asElement() as ElementHandle<HTMLElement> | null | undefined;
    if (!next) await found?.dispose().catch(() => undefined);
    return next ?? undefined;
  } finally {
    await lead.evaluate(way => { way.stop(); }).catch(() => undefined);
    await lead.dispose().catch(() => undefined);
  }
}

/** The parts are one value: it holds when every field ends with its own part. A code is compared in the page. */
async function watchFields(fields: Array<{ field: EditableSession; text: string }>, value: string, secret: boolean): Promise<void> {
  const log = outcomeLogs.getStore();
  if (!log) return;
  const parts = await Promise.all(fields.map(async ({ field, text }) => ({ handle: await field.own(), text })));
  log.watch({ check: 'text', want: value }, async () => {
    const read = await Promise.all(parts.map(({ handle, text }) => handle?.evaluate((el, arg) => {
      const held = (el as HTMLInputElement).value;
      return el.isConnected ? { same: held.toLowerCase().endsWith(arg.text.toLowerCase()), length: held.length, ...(arg.secret ? {} : { held }) } : undefined;
    }, { text, secret })));
    if (read.some(item => !item)) return undefined;
    const length = read.reduce((sum, item) => sum + item!.length, 0);
    return secret ? { secret, same: read.every(item => item!.same), length } : { value: read.map(item => item!.held ?? '').join('') };
  }, async () => { await Promise.all(parts.map(({ handle }) => handle?.dispose())); });
}
