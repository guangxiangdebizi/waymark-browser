import type { Page } from 'playwright-core';
import { callSignal } from '../../core/callSignal.js';
import { newTurn, type InputLanes, type InputNeeds, type InputTurn } from '../InputMutex.js';
import { meters, type InputLock } from '../session/inputMeter.js';
import { emulatesFocus } from './focusEmulation.js';
import { usesSystemClipboard, type ClipboardAct } from './systemClipboard.js';

/** The part of RuntimeState that says what an act on a page shares with acts on other pages. */
export interface InputTabs {
  readonly inputLanes: InputLanes;
  readonly driver?: unknown;
  readonly externalEngines: { has(page: Page): boolean };
  readonly clipboard: { manifest: { id: string } };
}

/**
 * Run one act's input when its turn has come (#182). `send` gets `takeFocus`, which brings the page to the front if this act
 * needs the real window focus and does nothing otherwise, so a tab in the background stays there and the person's window
 * keeps the focus. The reply says how long the act waited for others, if it did; the ledger also which lanes it held.
 */
export async function inputTurn<T extends object>(
  s: InputTabs, page: Page, act: ClipboardAct & { page: number }, send: (takeFocus: () => Promise<void>) => Promise<T>
): Promise<T & { inputLock?: InputLock }> {
  const turn = newTurn();
  const takeFocus = async () => { if (turn.lanes.includes('focus')) await page.bringToFront().catch(() => undefined); };
  try {
    const sent = await s.inputLanes.run(act.page, needsOf(s, page, act), () => send(takeFocus), { signal: callSignal(), turn });
    return Object.keys(turn.waitedMs).length ? { ...sent, inputLock: lockOf(turn) } : sent;
  } finally { noteInLedger(turn); }
}

function needsOf(s: InputTabs, page: Page, act: ClipboardAct): InputNeeds {
  // The desktop window's own tabs take DevTools input without any focus, and must never be given it (#21).
  const shellTab = Boolean(s.driver) && !s.externalEngines.has(page);
  return { clipboard: usesSystemClipboard(act, s.clipboard.manifest.id), focus: shellTab ? undefined : async () => !await emulatesFocus(page) };
}

const lockOf = ({ lanes, waitedMs }: InputTurn): InputLock => ({ lanes: lanes.join('+'), ...(Object.keys(waitedMs).length ? { waitedMs } : {}) });

/** The ledger entry of the act carries its meter. An act that had its tab to itself and waited for nobody adds nothing. */
function noteInLedger(turn: InputTurn): void {
  const meter = meters.getStore();
  if (meter && (turn.lanes.length > 1 || Object.keys(turn.waitedMs).length)) Object.assign(meter, { lock: lockOf(turn) });
}
