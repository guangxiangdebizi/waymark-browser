import type { ElementHandle, JSHandle, Locator, Page } from 'playwright-core';
import { limitMs } from '../../core/deadline.js';
import { pageSeed } from '../../core/experiment.js';
import type { PointerInput } from '../../core/options.js';
import { WaymarkError, usage } from '../../errors.js';
import { AIM_IN_VIEW_SOURCE, compiled, type AimSpec } from '../perception/aimPoint.js';
import { DEEP_DOM_SOURCE, DEEP_TEXT_SOURCE } from '../perception/deepDom.js';
import { FOCUSED_SOURCE, TAKES_TEXT_SOURCE } from '../perception/fieldKind.js';
import { BOX_SOURCE } from '../perception/visibility.js';
import type { FieldWant } from '../outcome/fieldCheck.js';
import { afterClick, noteSending } from '../session/dispatchLog.js';
import { aimed, pointOfHandle, type Aimable } from './aimed.js';

/**
 * One way to pick an option across the three kinds of "dropdown" a page can use (#6): a native <select>, an editable
 * <input role="combobox"> with a filtered list, and a custom [role="combobox"] / [aria-haspopup="listbox"] widget whose
 * options live in a separate [role="listbox"]. Used by act(kind="select"), fillField, and dispatchTargetedAct so all
 * three behave the same, including when the list holds only the options that are in view.
 */
export interface ComboboxDeps {
  timeoutMs: number;
  pointerInvoke(input: PointerInput): Promise<void>;
  typeText(page: Page, text: string): Promise<void>;
}

/** An option: the name a person reads, what else it is known by, and the single texts in it. */
interface Option { name: string; also: string[]; parts: string[]; off?: boolean; on?: boolean }

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
/** Scripts that part words with a space, in which "US" is not a part of "Russia". */
const LETTER = String.raw`[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Arabic}\p{Script=Hebrew}\p{M}\p{N}]`;

/** The options that fit a value best: by their whole name, else one of their texts, else whole words of the name, else the beginning of one. */
function fitting(options: Option[], value: string): Option[] {
  const asked = oneLine(value), low = asked.toLowerCase(), same = (text: string) => text.toLowerCase() === low;
  if (!low) return options.filter(({ name, also }) => !name || also.includes(''));
  const words = (text: string, end: string) => new RegExp(`(?<!${LETTER})${low.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${end}`, 'u').test(text.toLowerCase());
  const ways: Array<(option: Option) => boolean> = [
    ({ name }) => name === asked, ({ name }) => same(name), ({ also }) => also.some(same), ({ parts }) => parts.some(same),
    ({ name }) => words(name, `(?!${LETTER})`), ({ name }) => words(name, '')
  ];
  for (const way of ways) { const found = options.filter(way); if (found.length) return found; }
  return [];
}

const SAID = 20;
const listed = (options: Option[]) => { const names = options.map(({ name }) => name).filter(Boolean); return names.slice(0, SAID).join(' | ') + (names.length > SAID ? ` | … ${names.length - SAID} more` : ''); };

/** The one option meant, or undefined. Part of a name is enough where only one option has it; else nothing is chosen. */
function optionFor(options: Option[], value: string): Option | undefined {
  const found = fitting(options, value), names = [...new Set(found.map(({ name }) => name.toLowerCase()))];
  if (names.length > 1) throw new WaymarkError('AMBIGUOUS_TARGET', `${names.length} options fit "${value}": ${listed(found)}. Nothing was chosen; give the whole name of one.`, { candidates: found.slice(0, 5).map(({ name }) => name) });
  const option = found.find(({ off }) => !off) ?? found[0];
  if (option?.off) throw usage(`The option "${option.name}" is switched off. Nothing was chosen.`);
  return option;
}

async function nativeSelect(control: ElementHandle<Element>, value: string, timeoutMs: number): Promise<Option> {
  const options: Array<Option & { at: number }> = await control.evaluate(el => Array.from((el as HTMLSelectElement).options, (option, at) => ({
    at, name: (option.label || option.text).replace(/\s+/g, ' ').trim(), also: [option.text.trim(), option.value], parts: [], off: option.disabled || Boolean((option.parentElement as HTMLOptGroupElement | null)?.disabled)
  })));
  const option = optionFor(options, value) as typeof options[number] | undefined;
  if (!option) throw new Error(`No option "${value}" in this select; options: ${listed(options)}`);
  await noteSending();
  await control.selectOption({ index: option.at }, { timeout: timeoutMs });
  return option;
}

/**
 * In the control's own document, open shadow roots included (#164).
 * - `popupOf(el, before)`: the open list that belongs to the control: the one it names, one inside it, or the nearest that
 *   was not there `before`; else what is around options that came without a list. A library may name a list for screen
 *   readers only, without a size; then it is what that one is in.
 * - `rowsOf(popup)`: its options. Where the roles are for screen readers only, the innermost things with a text.
 * - `through(popup, done, ms)`: goes through a list from its top, for one that holds only what is in view, until `done()`.
 */
const LIST_SOURCE = `${DEEP_DOM_SOURCE}${DEEP_TEXT_SOURCE}${BOX_SOURCE}
    const LISTS = '[role="listbox"],[role="menu"],[role="tree"]', ROWS = '[role="option"],[role="menuitem"],[role="menuitemradio"],[role="menuitemcheckbox"],[role="treeitem"]';
    const oneLine = text => String(text || '').replace(/\\s+/g, ' ').trim();
    const shown = el => { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none'; };
    const lists = () => deepAll(document, el => el.matches(LISTS) && shown(el));
    const loose = () => deepAll(document, el => el.matches(ROWS) && shown(el) && !closestDeep(el, LISTS));
    const around = rows => { let n = rows[0] || null; while (n && !rows.every(row => row !== n && inside(n, row))) n = composedParent(n); return n; };
    const popupOf = (el, before) => {
      const named = ['aria-controls', 'aria-owns'].flatMap(name => (el.getAttribute(name) || '').split(/\\s+/)).map(id => id && byId(el, id)).filter(n => n && n.getClientRects().length);
      for (const list of named) for (let n = list; n && n !== document.body && !inside(n, el); n = composedParent(n)) if (shown(n)) return n;
      const open = lists(), own = open.find(list => inside(el, list));
      if (own) return own;
      const at = el.getBoundingClientRect(), menu = /^(menu|tree)$/i.test(el.getAttribute('aria-haspopup') || '');
      const far = list => { const r = list.getBoundingClientRect(); return (list.getAttribute('role') === 'listbox' ? menu : !menu) * 1e6 + Math.hypot(Math.max(0, r.left - at.right, at.left - r.right), Math.max(0, r.top - at.bottom, at.top - r.bottom)); };
      return open.filter(list => !before || !before.lists.includes(list)).sort((a, b) => far(a) - far(b))[0] || around(loose().filter(row => !before || !before.rows.includes(row)));
    };
    const ownText = el => oneLine(Array.from(el.childNodes).filter(n => n.nodeType === 3).map(n => n.data).join(' '));
    // What a slot shows stands somewhere else in the document (#164).
    const heldBy = (popup, keep) => deepAll(popup, el => el.localName === 'slot').length ? deepAll(document, el => el !== popup && keep(el) && inside(popup, el)) : deepAll(popup, keep);
    const rowsOf = popup => { const rows = heldBy(popup, el => el.matches(ROWS) && shown(el)); return rows.length ? rows : heldBy(popup, el => ownText(el) && shown(el)); };
    const optionOf = row => {
      const text = oneLine(deepText(row)), label = oneLine(row.getAttribute('aria-label')), said = name => row.getAttribute(name) === 'true';
      return { name: text || label, also: [label, oneLine(row.getAttribute('title')), row.getAttribute('data-value') || ''].filter(Boolean), parts: [row, ...deepAll(row)].map(ownText).filter(Boolean),
        ...(said('aria-disabled') ? { off: true } : {}), ...((said('aria-selected') || said('aria-checked')) && closestDeep(row, '[aria-multiselectable="true"]') ? { on: true } : {}) };
    };
    const keyOf = option => [option.name, ...option.also].join('\\n');
    const drawn = () => new Promise(done => { const late = setTimeout(done, 80); requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(late); setTimeout(done); })); });
    const through = async (popup, done, ms) => {
      if (done()) return true;
      let box = rowsOf(popup)[0];
      while (box && !(/auto|scroll|overlay|hidden/.test(getComputedStyle(box).overflowY) && box.scrollHeight > box.clientHeight + 2 && box.clientHeight > 30)) { box = composedParent(box); if (box && inside(box, el)) box = null; }
      if (!box) return false;
      const until = performance.now() + ms, was = box.scrollTop;
      const to = async top => { box.scrollTop = top; await drawn(); return done(); };
      if (was && await to(0)) return true;
      for (let at = -1; box.scrollTop > at && performance.now() < until;) {
        at = box.scrollTop;
        // What is there already need not be passed page by page.
        const end = rowsOf(popup).reduce((most, row) => Math.max(most, row.getBoundingClientRect().bottom), 0) - box.getBoundingClientRect().top + at;
        if (await to(Math.max(at + box.clientHeight * 0.8, end - box.clientHeight * 0.2))) return true;
      }
      box.scrollTop = was;
      return false;
    };`;
/** What was there before the control was clicked. */
interface Before { lists: Element[]; rows: Element[]; focus: Element | null }
type Been = JSHandle<Before> | undefined;

const BEFORE = compiled<[Element], Before>(`el => {${LIST_SOURCE}${FOCUSED_SOURCE} return { lists: lists(), rows: loose(), focus: focused() }; }`);
const IS_OPEN = compiled<[Element], boolean>(`el => {${LIST_SOURCE} return el.getAttribute('aria-expanded') === 'true' || Boolean(popupOf(el, { lists: lists(), rows: loose() })); }`);
const IS_OFF = (el: Element) => el.matches(':disabled,[aria-disabled="true"]');
/** Every option of the list, or those up to the one that is asked for by its whole name; null when no list is open. */
const OPTIONS = compiled<[Element, { before?: Before; want: string; ms: number }], Promise<Option[] | null>>(`async (el, { before, want, ms }) => {${LIST_SOURCE}
    const popup = popupOf(el, before), seen = new Map();
    if (!popup) return null;
    await through(popup, () => {
      let there = false;
      for (const row of rowsOf(popup)) { const option = optionOf(row), key = keyOf(option); if (!seen.has(key)) seen.set(key, option); there ||= option.name.toLowerCase() === want; }
      return there;
    }, ms);
    return [...seen.values()];
  }`);
const LOOK_AT_OPTION = compiled<[Element, { before?: Before; key: string; spec: AimSpec; ms: number }], Promise<Aimable | null>>(`async (el, { before, key, spec, ms }) => {${LIST_SOURCE}
    const popup = popupOf(el, before), find = () => rowsOf(popup).find(row => keyOf(optionOf(row)) === key);
    if (!popup || !await through(popup, find, ms)) return null;
    // To bring a row into view can make the list draw itself anew.
    for (let turn = 0; turn < 3; turn++) {
      const row = find(), aim = row && (${AIM_IN_VIEW_SOURCE})(row, spec);
      if (!row) return null;
      if (!spec.at) await drawn();
      if (!row.isConnected || find() !== row) continue;
      const { x, y, width, height } = boundsOf(row);
      return { box: { x, y, width, height }, aim };
    }
    return null;
  }`);
/** Whether what is typed now narrows the choice: the focus is on a text field of the control, or on one that its click led to. What it holds is selected. */
const TAKES_SEARCH = compiled<[Element, Before | undefined], boolean>(`(el, before) => {${DEEP_DOM_SOURCE}${FOCUSED_SOURCE}${TAKES_TEXT_SOURCE}
    const field = focused();
    if (!field || !takesText(field) || !inside(el, field) && (!before || before.focus === field)) return false;
    if (field.select) field.select(); else getSelection().selectAllChildren(field);
    return true;
  }`);

/** How long it may take to go through a list that has only what is in view in the page: some thousand options. */
const THROUGH_MS = 20_000;
/** How long a list may take to open or to bring its options, which it often asks a server for, and how often it is looked at. */
const COMES_MS = 3000;
const AGAIN_MS = 60;
/** A list that has stayed the same for so long is complete. One that answers a search shows the old options until the new ones come. */
const SETTLED_MS = 150, SEARCHED_MS = 600;

/** The option meant, as soon as it is there; undefined when the list is complete without it. `searched`: a search for it has been typed. */
async function optionIn(control: ElementHandle<Element>, before: Been, value: string, timeoutMs: number, searched = false): Promise<{ option?: Option; options?: Option[] }> {
  const want = oneLine(value).toLowerCase(), end = Date.now() + Math.min(COMES_MS, timeoutMs);
  for (let last = '', since = Date.now(), options: Option[] | undefined; ;) {
    options = await control.evaluate(OPTIONS, { before, want, ms: limitMs(THROUGH_MS) } as never) ?? options;
    const exact = options?.find(({ name }) => name.toLowerCase() === want), state = JSON.stringify(options);
    if (exact) return { option: optionFor(options!, value), options };
    if (state !== last) { last = state; since = Date.now(); }
    const settled = options?.length && Date.now() - since >= (searched ? SEARCHED_MS : SETTLED_MS) && (!searched || fitting(options, value).length);
    if (settled || Date.now() >= end) return { option: options && optionFor(options, value), options };
    await new Promise(resolve => setTimeout(resolve, AGAIN_MS));
  }
}

async function clickOption(page: Page, control: ElementHandle<Element>, before: Been, { name, also }: Option, deps: ComboboxDeps): Promise<void> {
  const look = async (spec: AimSpec) => {
    const seen = await control.evaluate(LOOK_AT_OPTION, { before, key: [name, ...also].join('\n'), spec, ms: limitMs(THROUGH_MS) } as never);
    if (!seen) throw new WaymarkError('TARGET_DRIFT', `The option "${name}" was in the list and is not there any more. It was not clicked; take a snapshot.`, { reason: 'target_gone' });
    return seen;
  };
  const spec: AimSpec = { seed: pageSeed() };
  await deps.pointerInvoke({ page, ...await aimed(page, await control.ownerFrame() ?? undefined, spec, await look(spec), look) });
}

/** Opens a custom combobox and chooses. */
async function choose(page: Page, control: ElementHandle<Element>, value: string, deps: ComboboxDeps): Promise<Option> {
  let before: Been;
  try {
    if (!await control.evaluate(IS_OPEN)) {
      before = await control.evaluateHandle(BEFORE);
      await deps.pointerInvoke({ page, ...await pointOfHandle(page, control) });
      await afterClick();
    }
    let { option, options } = await optionIn(control, before, value, deps.timeoutMs);
    // A long list often comes from a server, and only for what is typed.
    if (!option && await control.evaluate(TAKES_SEARCH, before as never)) {
      await deps.typeText(page, value);
      ({ option, options } = await optionIn(control, before, value, deps.timeoutMs, true));
    }
    if (!option) throw new WaymarkError('TARGET_NOT_FOUND', options?.length ? `No option "${value}" in the open list; options: ${listed(options)}` : `No list with options opened for this control, so "${value}" was not chosen; take a snapshot to see what there is.`);
    if (!option.on) await clickOption(page, control, before, option, deps);
    return option;
  } finally { await before?.dispose().catch(() => undefined); }
}

/** Opens `given` (a <select>, an input combobox or a custom combobox), chooses the option that `value` names, and says what the control is to show then. */
export async function comboboxSelect(page: Page, given: Locator | ElementHandle<Element>, value: string, deps: ComboboxDeps): Promise<FieldWant> {
  const own = 'elementHandle' in given ? await given.elementHandle({ timeout: deps.timeoutMs }) as ElementHandle<Element> | null : undefined, control = own ?? given as ElementHandle<Element>;
  try {
    const native = own === null ? undefined : await control.evaluate(el => el.localName === 'select').catch(() => undefined);
    if (native === undefined) throw new WaymarkError('TARGET_NOT_FOUND', 'The select target is no longer on the page; take a snapshot.');
    if (await control.evaluate(IS_OFF)) throw usage('This choice is switched off on the page. Nothing was chosen.');
    const { name, also, parts } = native ? await nativeSelect(control, value, deps.timeoutMs) : await choose(page, control, value, deps);
    return { check: 'option', want: name, also: [...also, ...parts], asked: value };
  } finally { await own?.dispose().catch(() => undefined); }
}
