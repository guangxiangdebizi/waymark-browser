import type { CDPSession, Page } from 'playwright-core';
import { abortableSleep, throwIfUserAborted } from '../../core/abortRegistry.js';
import type { KeyboardContext, PointerButton, TypingStep } from '../../core/options.js';
import type { InputPlan, KeysPlan, Point, PointerPlan, WaitPlan } from '../../core/inputPlan.js';
import { guardComposition } from '../../core/composition.js';
import { assertInput, pageInput } from '../../core/pageInput.js';
import { WaymarkError } from '../../errors.js';
import { primaryModifier } from '../../platform.js';
import { answered } from './answered.js';

/**
 * Mouse and keys of a page through DevTools (#202). A page that takes a finger refuses the mouse here, once for every
 * caller: fingers go through src/browser/input/TouchExecutor.ts, a person's own input through ReplayExecutor.ts beside it.
 */
export const buttonDown = async (page: Page) => { assertInput(page, 'mouse'); await answered(page, page.mouse.down()); };
/** Lets go. Where there is no mouse no button is down, and a release would be the page's first mouse event. */
export const buttonUp = async (page: Page) => { if (pageInput(page) === 'mouse') await answered(page, page.mouse.up()); };
export const keyDown = (page: Page, key: string) => answered(page, page.keyboard.down(key));
export const keyUp = (page: Page, key: string) => answered(page, page.keyboard.up(key));

/**
 * One key, or several that are held together: "Control+Shift+K". Not Playwright's own press: when a key is not answered or
 * there is no key of that name, that one leaves the others down, and every later click and key has them held.
 */
export async function press(page: Page, keys: string, { delay = 0 }: { delay?: number } = {}): Promise<void> {
  const down: string[] = [];
  try {
    for (const key of keys.split(/\+(?!$)/)) { await keyDown(page, key); down.push(key); }
    if (delay > 0) await page.waitForTimeout(delay);
  } finally { for (const key of down.reverse()) await keyUp(page, key).catch(() => undefined); }
}

/**
 * Text as an input method enters it: composed, then committed. Both go out together, as whatever happens in the page in
 * between ends the composition, which commits it. That the commit then enters nothing is for guardComposition to see to.
 */
async function composeText(cdp: CDPSession, text: string): Promise<void> {
  const composed = cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length }).catch(() => undefined);
  try { await cdp.send('Input.insertText', { text }); }
  catch (error) {
    await cdp.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 }).catch(() => undefined);
    throw error;
  } finally { await composed; }
}

/** What the browser itself does on an editing shortcut, by its letter. */
const EDITING: Record<string, string> = { a: 'selectAll', c: 'copy', x: 'cut', v: 'paste', z: 'undo' };

/** Command or Control, by the system the page believes to be on. A profile can show another one than this computer. */
async function shownModifier(page: Page): Promise<'Meta' | 'Control'> {
  let platform: unknown;
  try { platform = await page.evaluate('navigator.platform'); } catch { /* a page that is going away */ }
  return typeof platform !== 'string' ? primaryModifier() : /^(?:Mac|iP)/.test(platform) ? 'Meta' : 'Control';
}

/**
 * A shortcut with the main modifier: `a` for select all, `Shift+z` for redo. Two listen to it. An editor in the page goes
 * by the system the page sees, the browser by the computer it runs on. Where these differ the page gets its modifier, and
 * the event carries the command for the browser, which carries it out unless the page took the key for itself (#207).
 */
export async function pressShortcut(page: Page, keys: string): Promise<void> {
  const own = primaryModifier(), shown = await shownModifier(page), command = EDITING[keys.toLowerCase()];
  if (shown === own || !command) return await press(page, `${shown}+${keys}`);
  const cdp = await sessionOf(page);
  if (!cdp) return await press(page, `${own}+${keys}`);
  const letter = keys.toUpperCase(), key = { key: keys, code: `Key${letter}`, windowsVirtualKeyCode: letter.charCodeAt(0), modifiers: shown === 'Meta' ? 4 : 2 };
  await keyDown(page, shown);
  try {
    await answered(page, cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key, commands: [command] }));
    await answered(page, cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key }));
  } finally {
    await keyUp(page, shown);
    await cdp.detach().catch(() => undefined);
  }
}

async function sessionOf(page: Page): Promise<CDPSession | undefined> {
  try { return await page.context().newCDPSession(page); }
  catch { return undefined; } // not Chromium
}

/**
 * Text that no key wrote: by an input method, on a phone, or all at once. The page gets the key event that input methods
 * give for it (229, "a key, wait for the text"), as many pages do their work when a key is let go: suggestions, counters,
 * a button that wakes up. Without it such a page has the text and does not know (#207).
 */
export async function enterText(page: Page, text: string, { session, composed = /[^\x00-\x7f]/.test(text) }: { session?: CDPSession; composed?: boolean } = {}): Promise<void> {
  if (!text) return;
  const cdp = session ?? await sessionOf(page);
  if (!cdp) return await insertText(page, text); // Firefox
  const key = (type: 'rawKeyDown' | 'keyUp') => answered(page, cdp.send('Input.dispatchKeyEvent', { type, key: pageInput(page) === 'touch' ? 'Unidentified' : 'Process', code: '', windowsVirtualKeyCode: 229 }));
  try {
    if (composed) await guardComposition(page, text);
    await key('rawKeyDown');
    try { await answered<unknown>(page, composed ? composeText(cdp, text) : cdp.send('Input.insertText', { text })); }
    finally { await key('keyUp').catch(() => undefined); }
  } finally { if (!session) await cdp.detach().catch(() => undefined); }
}
export const wheel = async (page: Page, dx: number, dy: number) => { assertInput(page, 'mouse'); await answered(page, page.mouse.wheel(dx, dy)); };
export const insertText = async (page: Page, text: string): Promise<void> => { await answered(page, page.keyboard.insertText(text)); };
/** A character with its key, held for `delay` ms, where an American keyboard has one. */
export const typeKey = (page: Page, char: string, delay: number): Promise<void> => /^[\x20-\x7e\r\n]$/.test(char) ? press(page, char, { delay }) : insertText(page, char);

/**
 * How long a mouse move may take to be answered. A tab that is not on screen paints about once a second, and Chromium
 * answers many of its moves only after painting, although the page has had them all along: waiting for every answer made
 * one click there take 10 s and more, with a second between moves. They reach the page in the order they were sent.
 */
const MOVE_ANSWER_MS = 50;

/** Move the pointer with no button held. (A drag waits for every answer: Playwright looks for a native drag there.) */
export async function movePointer(page: Page, x: number, y: number): Promise<void> {
  assertInput(page, 'mouse');
  let timer: NodeJS.Timeout | undefined;
  try { await Promise.race([page.mouse.move(x, y), new Promise<void>(resolve => { timer = setTimeout(resolve, MOVE_ANSWER_MS); })]); }
  finally { clearTimeout(timer); }
}

/** Click at (x, y). Not page.mouse.click: that waits for the answer to a move of its own. */
export async function clickPointer(page: Page, x: number, y: number, holdMs: number, button: PointerButton = 'left'): Promise<void> {
  await movePointer(page, x, y);
  await answered(page, page.mouse.down({ button }));
  try { if (holdMs > 0) await page.waitForTimeout(holdMs); } finally { await answered(page, page.mouse.up({ button })); }
}

export async function executePlan(page: Page, plan: PointerPlan | KeysPlan | WaitPlan, context?: KeyboardContext, place?: (point: Point) => void): Promise<void> {
  const signal = context?.signal;
  if (plan.kind === 'keys') return executeTypingSteps(page, plan.steps, context);
  if (plan.kind === 'wait') return abortableSleep(plan.ms, signal);
  if ((plan as InputPlan).kind !== 'pointer') throw new WaymarkError('UNSUPPORTED', `A ${(plan as InputPlan).kind} plan is not for the mouse.`);
  assertInput(page, 'mouse');
  for (const { x, y, dt, restMs } of plan.points) {
    if (plan.mode === 'drag') throwIfUserAborted(signal);
    if (signal?.aborted) {
      if (signal.reason instanceof WaymarkError) throw signal.reason;
      return;
    }
    if (plan.mode === 'drag' || plan.mode === 'nudge') await answered(page, page.mouse.move(x, y));
    else await movePointer(page, x, y);
    place?.({ x, y });
    if (plan.mode === 'plugin' || plan.mode === 'nudge') {
      if (dt) await page.waitForTimeout(dt);
    } else {
      try { await abortableSleep(dt, signal); }
      catch (error) { if (!signal?.aborted || signal.reason instanceof WaymarkError || plan.mode === 'drag') throw error; }
      if (restMs) await abortableSleep(restMs, signal);
    }
  }
}

/** Execute planned `TypingStep[]` against a Playwright `Page`, guarding focus across async editor re-renders. */
export async function executeTypingSteps(page: Page, steps: TypingStep[], context?: KeyboardContext): Promise<void> {
  if (!steps.length) return;
  const signal = context?.signal;
  throwIfUserAborted(signal);
  await context?.ensureFocus?.();
  let sinceCheck = 0;
  for (let index = 0; index < steps.length;) {
    throwIfUserAborted(signal);
    if (sinceCheck >= 20) { await context?.ensureFocus?.(); sinceCheck = 0; }
    const roll = overlappingKeys(steps, index);
    sinceCheck += roll.length || 1;
    // The focus is only looked at between rolls, when no key is down.
    const waited = roll.length > 1 ? await pressOverlapping(page, roll, signal) : await runOneStep(page, steps[index], context, signal);
    index += roll.length || 1;
    if (waited >= 80) { await context?.ensureFocus?.(); sinceCheck = 0; }
  }
}

type KeyStep = Extract<TypingStep, { kind: 'key' }>;
/** A longer roll is cut here, so that the focus is looked at again. */
const LONGEST_ROLL = 20;

/** The keys from `start` on that overlap one another: each but the last has its next key go down before it is up. */
function overlappingKeys(steps: TypingStep[], start: number): KeyStep[] {
  const roll: KeyStep[] = [];
  for (let index = start; index < steps.length && roll.length < LONGEST_ROLL; index++) {
    const step = steps[index], next = steps[index + 1];
    if (step.kind !== 'key') break;
    roll.push(step);
    // Letters and spaces only, whatever a plugin planned: other characters may share a key or need Shift. A key that is
    // down cannot go down again either: the same one twice is a repeat, not two characters.
    if (step.gapMs >= 0 || next?.kind !== 'key' || !/^[a-z ]{2}$/i.test(step.char + next.char) || roll.some(held => held.char.toLowerCase() === next.char.toLowerCase())) break;
  }
  return roll;
}

/** Presses keys that overlap, each at its own time. Whatever is still down is let go when the call is stopped. */
async function pressOverlapping(page: Page, roll: KeyStep[], signal?: AbortSignal): Promise<number> {
  const events: Array<{ at: number; char: string; down: boolean }> = [];
  let at = 0;
  for (const [index, { char, dwellMs, gapMs }] of roll.entries()) {
    events.push({ at, char, down: true }, { at: at + dwellMs, char, down: false });
    if (index < roll.length - 1) at += Math.max(1, dwellMs + gapMs);
  }
  events.sort((a, b) => a.at - b.at);
  const held = new Set<string>();
  let now = 0;
  try {
    for (const event of events) {
      await sleep(event.at - now, signal);
      now = event.at;
      if (event.down) { throwIfUserAborted(signal); held.add(event.char); await keyDown(page, event.char); }
      else { held.delete(event.char); await keyUp(page, event.char).catch(() => undefined); }
    }
  } finally { for (const char of held) await keyUp(page, char).catch(() => undefined); }
  const last = Math.max(0, roll.at(-1)!.gapMs);
  await sleep(last, signal);
  return last;
}

async function runOneStep(page: Page, step: TypingStep, context: KeyboardContext | undefined, signal?: AbortSignal): Promise<number> {
  if (step.kind === 'insert') {
    await enterText(page, step.text);
    await sleep(step.pauseMs, signal);
    return step.pauseMs;
  }
  if (step.kind === 'newline') {
    const key = await context?.newlineKey?.() ?? 'Enter';
    await pressKey(page, key, 22, signal);
    await sleep(step.pauseMs, signal);
    return step.pauseMs;
  }
  if (step.kind === 'typo') {
    const fixGap = step.backspaceGapMs ?? step.gapMs;
    await pressKey(page, step.wrong, step.dwellMs, signal);
    await sleep(fixGap, signal);
    await pressKey(page, 'Backspace', step.dwellMs, signal);
    await sleep(fixGap, signal);
    await pressKey(page, step.char, step.dwellMs, signal);
    await sleep(step.gapMs, signal);
    return step.gapMs;
  }
  await pressKey(page, step.char, step.dwellMs, signal);
  await sleep(step.gapMs, signal);
  return step.gapMs;
}

async function pressKey(page: Page, key: string, dwellMs: number, signal?: AbortSignal): Promise<void> {
  throwIfUserAborted(signal);
  if (key.length > 1 && key.includes('+')) return await press(page, key, { delay: Math.max(4, Math.round(dwellMs)) });
  await keyDown(page, key);
  try {
    // Touch-typing rollover: sub-12ms holds yield once without paying a full 15.6ms Windows timer tick before keyUp.
    if (dwellMs <= 12) await new Promise<void>(resolve => setImmediate(resolve));
    else await sleep(dwellMs, signal);
  } finally {
    await keyUp(page, key).catch(() => undefined);
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> { return ms > 0 ? abortableSleep(ms, signal) : Promise.resolve(); }
