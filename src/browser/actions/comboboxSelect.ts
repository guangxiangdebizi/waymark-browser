import type { Page } from 'playwright-core';
import type { PointerInput } from '../../core/options.js';
import { WaymarkError, usage } from '../../errors.js';
import { nearCentre } from '../perception/aimPoint.js';
import { DEEP_DOM_SOURCE, DEEP_TEXT_SOURCE } from '../perception/deepDom.js';
import { afterClick, noteSending } from '../session/dispatchLog.js';

/**
 * One way to pick an option across the three kinds of "dropdown" a page can use (#6): a native <select>, an editable
 * <input role="combobox"> with a filtered list, and a custom [role="combobox"] / [aria-haspopup="listbox"] widget whose
 * options live in a separate [role="listbox"]. Used by act(kind="select"), fillField, and dispatchTargetedAct so all
 * three behave the same, including when the listbox is virtualized and the wanted option is not mounted until scrolled to.
 */

export interface ComboboxDeps {
  timeoutMs: number;
  pointerInvoke(input: PointerInput): Promise<void>;
  typeText(page: Page, text: string): Promise<void>;
}

/** What a Locator (from a ref) and an ElementHandle (from a query) both offer. */
export interface ChoiceControl {
  evaluate<R>(read: (el: Element) => R): Promise<R>;
  scrollIntoViewIfNeeded(options: { timeout: number }): Promise<void>;
  boundingBox(options: { timeout: number }): Promise<{ x: number; y: number; width: number; height: number } | null>;
  selectOption(values: { value: string }, options: { timeout: number }): Promise<unknown>;
}

const OPEN_MS = 250;        // longest wait for the listbox/options to appear after opening
const SCROLL_STEPS = 30;    // most 0.8*clientHeight scrolls before giving up on a virtualized list

/** The control's shape, read once so the caller can open and route it correctly. */
interface ComboMeta { tag: string; role: string; expanded: string | null; haspopup: boolean; editable: boolean }

/** Read on the control element itself (a Locator.evaluate takes a real function, unlike the page-level string evals). */
const readMeta = (el: Element): ComboMeta => ({
  tag: el.tagName,
  role: (el.getAttribute('role') || '').toLowerCase(),
  expanded: el.getAttribute('aria-expanded'),
  haspopup: (el.getAttribute('aria-haspopup') || '').toLowerCase() === 'listbox',
  editable: (el.tagName === 'INPUT' && !['button', 'submit', 'reset', 'checkbox', 'radio', 'image'].includes(((el as HTMLInputElement).type || '').toLowerCase())) || (el as HTMLElement).isContentEditable === true
});

/** Popups and options wherever a page keeps them, open shadow roots included (#164): a list may be laid out around slotted options. */
const POPUP_SOURCE = `
  ${DEEP_DOM_SOURCE}
  const LISTS = '[role="listbox"],[role="menu"],[role="tree"]', OPTIONS = '[role="option"],[role="menuitem"],[role="treeitem"]';
  const shown = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const openLists = () => deepAll(document, el => el.matches(LISTS)).filter(shown);`;

/** Returns the best-matching open option, scrolled to the centre, or null. Nothing is written into the page. */
const FIND_JS = (value: string) => `(() => {
  ${POPUP_SOURCE}
  ${DEEP_TEXT_SOURCE}
  const want = ${JSON.stringify(value)}.trim();
  const low = want.toLowerCase();
  const norm = s => (s || '').replace(/\\s+/g, ' ').trim();
  const open = openLists();
  const opts = deepAll(document, el => el.matches(OPTIONS) && (!open.length || open.some(list => inside(list, el))));
  const strings = el => [el.getAttribute('aria-label'), el.getAttribute('data-value'), el.textContent, deepText(el)].map(norm).filter(Boolean);
  const score = el => Math.max(0, ...strings(el).map(s => s === want ? 4 : s.toLowerCase() === low ? 3 : low && s.toLowerCase().startsWith(low) ? 2 : low && s.toLowerCase().includes(low) ? 1 : 0));
  let best = null, bestScore = 0;
  for (const el of opts) { const s = score(el); if (s > bestScore) { best = el; bestScore = s; } }
  if (best) best.scrollIntoView({ block: 'center', inline: 'nearest' });
  return best;
})()`;

/** Where an option is in the viewport; null when it is not in view. */
const readBox = (el: Element) => {
  const r = el.getBoundingClientRect();
  return r.width > 1 && r.height > 1 && r.bottom > 0 && r.top < innerHeight ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
};

/** Scrolls the open listbox (or the nearest scrollable container holding options) by step px; step 0 returns to the top. */
const SCROLL_JS = (step: number) => `(() => {
  ${POPUP_SOURCE}
  const lists = openLists();
  let box = lists.find(l => l.scrollHeight > l.clientHeight + 2);
  if (!box) { for (let n = deepAll(document, el => el.matches(OPTIONS))[0]; n; n = composedParent(n)) { const s = getComputedStyle(n); if (/auto|scroll/.test(s.overflowY + s.overflow) && n.scrollHeight > n.clientHeight + 2) { box = n; break; } } }
  if (!box) box = lists[0];
  if (!box) return { scrolled: false, atEnd: true, clientHeight: 0 };
  if (${step} === 0) { const was = box.scrollTop; box.scrollTop = 0; return { scrolled: was !== 0, atEnd: false, clientHeight: box.clientHeight }; }
  const before = box.scrollTop;
  box.scrollTop = Math.min(box.scrollHeight, box.scrollTop + ${step});
  return { scrolled: box.scrollTop !== before, atEnd: box.scrollTop + box.clientHeight >= box.scrollHeight - 1, clientHeight: box.clientHeight };
})()`;

const POPUP_THERE_JS = `(() => { ${DEEP_DOM_SOURCE} return openRoots(document).some(root => root.querySelector('[role="option"],[role="menuitem"],[role="listbox"]')); })()`;

async function waitForPopup(page: Page, maxMs: number): Promise<void> {
  const cap = Math.min(OPEN_MS, Math.max(60, maxMs));
  for (const start = Date.now(); Date.now() - start < cap;) {
    const ready = await page.evaluate(POPUP_THERE_JS).catch(() => false);
    if (ready) return;
    await page.waitForTimeout(25);
  }
}

/** Clicks the matching option if present in the DOM now; returns whether it clicked. */
async function clickIfPresent(page: Page, value: string, deps: ComboboxDeps): Promise<boolean> {
  const found = await page.evaluateHandle<Element | null>(FIND_JS(value)).catch(() => undefined), option = found?.asElement();
  if (!option) { await found?.dispose().catch(() => undefined); return false; }
  await page.waitForTimeout(30); // let scrollIntoView settle before reading the box
  const box = await option.evaluate(readBox).catch(() => null);
  await option.dispose().catch(() => undefined);
  if (!box) return false;
  await deps.pointerInvoke({ page, x: box.x + nearCentre(box.width), y: box.y + box.height / 2, target: { width: box.width, height: box.height } });
  return true;
}

/** Picks an option from an already-open popup, scrolling a virtualized list in 0.8*clientHeight steps until it mounts. */
async function pickOpenOption(page: Page, value: string, deps: ComboboxDeps): Promise<void> {
  if (await clickIfPresent(page, value, deps)) return;
  const top = await page.evaluate(SCROLL_JS(0)).catch(() => null) as { clientHeight: number } | null;
  const step = Math.max(40, Math.floor((top?.clientHeight || 200) * 0.8));
  for (let i = 0; i < SCROLL_STEPS; i++) {
    if (await clickIfPresent(page, value, deps)) return;
    const scrolled = await page.evaluate(SCROLL_JS(step)).catch(() => null) as { scrolled: boolean; atEnd: boolean } | null;
    await page.waitForTimeout(30);
    if (!scrolled || !scrolled.scrolled || scrolled.atEnd) break;
  }
  if (await clickIfPresent(page, value, deps)) return;
  throw new WaymarkError('TARGET_NOT_FOUND', `No option matching "${value}" appeared in the open list; take a snapshot to read the options.`);
}

async function nativeSelect(control: ChoiceControl, value: string, timeoutMs: number): Promise<void> {
  const options = await control.evaluate(el => Array.from((el as HTMLSelectElement).options).map(o => ({ label: (o.label || o.text).trim(), value: o.value })));
  const wanted = value.trim().toLowerCase();
  const match = options.find(o => o.label.toLowerCase() === wanted || o.value.toLowerCase() === wanted) ?? (wanted ? options.find(o => o.label.toLowerCase().includes(wanted)) : undefined);
  if (!match) throw new Error(`No option "${value}" in this select; options: ${options.map(o => o.label).filter(Boolean).slice(0, 20).join(' | ')}`);
  await noteSending();
  await control.selectOption({ value: match.value }, { timeout: timeoutMs });
}

/** Open `control` (a Locator or handle for a <select>, input combobox or custom combobox) and choose the option matching `value`. */
export async function comboboxSelect(page: Page, control: ChoiceControl, value: string, deps: ComboboxDeps): Promise<void> {
  const meta = await control.evaluate(readMeta).catch(() => null) as ComboMeta | null;
  if (!meta) throw new WaymarkError('TARGET_NOT_FOUND', 'The select target is no longer on the page; take a snapshot.');
  if (meta.tag === 'SELECT') return await nativeSelect(control, value, deps.timeoutMs);
  await control.scrollIntoViewIfNeeded({ timeout: deps.timeoutMs }).catch(() => undefined);
  if (meta.expanded !== 'true') {
    const box = await control.boundingBox({ timeout: deps.timeoutMs });
    if (!box) throw usage('The combobox is not visible; take a snapshot to see what is on screen.');
    await deps.pointerInvoke({ page, x: box.x + nearCentre(box.width), y: box.y + box.height / 2, target: { width: box.width, height: box.height } });
  }
  await afterClick();
  await waitForPopup(page, OPEN_MS);
  try { return await pickOpenOption(page, value, deps); }
  catch (error) {
    // An editable combobox may only mount matching options once its filter text is typed.
    if (!meta.editable) throw error;
    await deps.typeText(page, value);
    await waitForPopup(page, OPEN_MS);
    return await pickOpenOption(page, value, deps);
  }
}
