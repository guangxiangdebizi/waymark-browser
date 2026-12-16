import type { Locator, Page } from 'playwright-core';
import { WaymarkError, usage } from '../../errors.js';

/**
 * One way to pick an option across the three kinds of "dropdown" a page can use (#6): a native <select>, an editable
 * <input role="combobox"> with a filtered list, and a custom [role="combobox"] / [aria-haspopup="listbox"] widget whose
 * options live in a separate [role="listbox"]. Used by act(kind="select"), fillField, and dispatchTargetedAct so all
 * three behave the same, including when the listbox is virtualized and the wanted option is not mounted until scrolled to.
 */

export interface ComboboxDeps {
  timeoutMs: number;
  pointerInvoke(input: { page: Page; x: number; y: number }): Promise<void>;
  typeText(page: Page, text: string): Promise<void>;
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

/** Finds the best-matching open option, marks it, scrolls it to centre; a second read returns its fresh viewport box. */
const MARK_JS = (value: string) => `(() => {
  const want = ${JSON.stringify(value)}.trim();
  const low = want.toLowerCase();
  const norm = s => (s || '').replace(/\\s+/g, ' ').trim();
  const open = Array.from(document.querySelectorAll('[role="listbox"],[role="menu"],[role="tree"]'))
    .filter(l => { const r = l.getBoundingClientRect(); const s = getComputedStyle(l); return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none'; });
  const roots = open.length ? open : [document];
  const opts = [];
  for (const root of roots) for (const el of root.querySelectorAll('[role="option"],[role="menuitem"],[role="treeitem"]')) opts.push(el);
  const strings = el => [el.getAttribute('aria-label'), el.getAttribute('data-value'), el.textContent].map(norm).filter(Boolean);
  const score = el => Math.max(0, ...strings(el).map(s => s === want ? 4 : s.toLowerCase() === low ? 3 : low && s.toLowerCase().startsWith(low) ? 2 : low && s.toLowerCase().includes(low) ? 1 : 0));
  let best = null, bestScore = 0;
  for (const el of opts) { const s = score(el); if (s > bestScore) { best = el; bestScore = s; } }
  document.querySelectorAll('[data-wm-combo]').forEach(el => el.removeAttribute('data-wm-combo'));
  if (!best) return false;
  best.setAttribute('data-wm-combo', '1');
  best.scrollIntoView({ block: 'center', inline: 'nearest' });
  return true;
})()`;

const BOX_JS = `(() => {
  const el = document.querySelector('[data-wm-combo]');
  if (!el) return null;
  el.removeAttribute('data-wm-combo');
  const r = el.getBoundingClientRect();
  return r.width > 1 && r.height > 1 && r.bottom > 0 && r.top < innerHeight ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
})()`;

/** Scrolls the open listbox (or the nearest scrollable container holding options) by step px; step 0 returns to the top. */
const SCROLL_JS = (step: number) => `(() => {
  const vis = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const lists = Array.from(document.querySelectorAll('[role="listbox"],[role="menu"],[role="tree"]')).filter(vis);
  let box = lists.find(l => l.scrollHeight > l.clientHeight + 2);
  if (!box) { const opt = document.querySelector('[role="option"],[role="menuitem"]'); for (let n = opt; n; n = n.parentElement) { const s = getComputedStyle(n); if (/auto|scroll/.test(s.overflowY + s.overflow) && n.scrollHeight > n.clientHeight + 2) { box = n; break; } } }
  if (!box) box = lists[0];
  if (!box) return { scrolled: false, atEnd: true, clientHeight: 0 };
  if (${step} === 0) { const was = box.scrollTop; box.scrollTop = 0; return { scrolled: was !== 0, atEnd: false, clientHeight: box.clientHeight }; }
  const before = box.scrollTop;
  box.scrollTop = Math.min(box.scrollHeight, box.scrollTop + ${step});
  return { scrolled: box.scrollTop !== before, atEnd: box.scrollTop + box.clientHeight >= box.scrollHeight - 1, clientHeight: box.clientHeight };
})()`;

async function waitForPopup(page: Page, maxMs: number): Promise<void> {
  const cap = Math.min(OPEN_MS, Math.max(60, maxMs));
  for (const start = Date.now(); Date.now() - start < cap;) {
    const ready = await page.evaluate(`!!document.querySelector('[role="option"],[role="menuitem"],[role="listbox"]')`).catch(() => false);
    if (ready) return;
    await page.waitForTimeout(25);
  }
}

/** Clicks the matching option if present in the DOM now; returns whether it clicked. */
async function clickIfPresent(page: Page, value: string, deps: ComboboxDeps): Promise<boolean> {
  if (!await page.evaluate(MARK_JS(value)).catch(() => false)) return false;
  await page.waitForTimeout(30); // let scrollIntoView settle before reading the box
  const box = await page.evaluate(BOX_JS).catch(() => null) as { x: number; y: number; width: number; height: number } | null;
  if (!box) return false;
  await deps.pointerInvoke({ page, x: box.x + box.width * (0.3 + Math.random() * 0.4), y: box.y + box.height / 2 });
  return true;
}

/** Picks an option from an already-open popup, scrolling a virtualized list in 0.8*clientHeight steps until it mounts. */
export async function pickOpenOption(page: Page, value: string, deps: ComboboxDeps): Promise<void> {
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

async function nativeSelect(control: Locator, value: string, timeoutMs: number): Promise<void> {
  const options = await control.evaluate(el => Array.from((el as HTMLSelectElement).options).map(o => ({ label: (o.label || o.text).trim(), value: o.value })));
  const wanted = value.trim().toLowerCase();
  const match = options.find(o => o.label.toLowerCase() === wanted || o.value.toLowerCase() === wanted) ?? (wanted ? options.find(o => o.label.toLowerCase().includes(wanted)) : undefined);
  if (!match) throw new Error(`No option "${value}" in this select; options: ${options.map(o => o.label).filter(Boolean).slice(0, 20).join(' | ')}`);
  await control.selectOption({ value: match.value }, { timeout: timeoutMs });
}

/** Open `control` (a Locator for a <select>, input combobox or custom combobox) and choose the option matching `value`. */
export async function comboboxSelect(page: Page, control: Locator, value: string, deps: ComboboxDeps): Promise<void> {
  const meta = await control.evaluate(readMeta).catch(() => null) as ComboMeta | null;
  if (!meta) throw new WaymarkError('TARGET_NOT_FOUND', 'The select target is no longer on the page; take a snapshot.');
  if (meta.tag === 'SELECT') return await nativeSelect(control, value, deps.timeoutMs);
  await control.scrollIntoViewIfNeeded({ timeout: deps.timeoutMs }).catch(() => undefined);
  if (meta.expanded !== 'true') {
    const box = await control.boundingBox({ timeout: deps.timeoutMs });
    if (!box) throw usage('The combobox is not visible; take a snapshot to see what is on screen.');
    await deps.pointerInvoke({ page, x: box.x + box.width * (0.3 + Math.random() * 0.4), y: box.y + box.height / 2 });
  }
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
