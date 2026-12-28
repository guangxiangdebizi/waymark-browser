import { normalizeKeyChord } from '../actions/pressAction.js';

/** The provider that keeps its text in this process and gives it to the page directly. Any other one may use the system's. */
const VIRTUAL_CLIPBOARD = 'action.clipboard.virtual';

export interface ClipboardAct { kind: string; key?: string; value?: string; ref?: string }

/**
 * Whether an act reads or writes the clipboard of the operating system, which all tabs, browsers and programs share.
 * Two such acts at once paste each other's text. By act:
 *  - press: the browser itself copies, cuts or pastes, whatever provider is chosen.
 *  - copy, and paste without a text: through the provider, so only when that is not the virtual one.
 *  - paste with a text into a ref: the system provider writes the text and presses Ctrl+V. Into a selector or text target
 *    it is inserted (`insertText`), and no clipboard is involved.
 *  - fill, type and every other act insert text or press keys that no clipboard is involved in.
 */
export function usesSystemClipboard(act: ClipboardAct, provider: string): boolean {
  if (act.kind === 'press') return isClipboardChord(act.key ?? '');
  if (provider === VIRTUAL_CLIPBOARD) return false;
  return act.kind === 'copy' || act.kind === 'paste' && (act.value === undefined || Boolean(act.ref));
}

/** Ctrl+C, Ctrl+X, Ctrl+V, Ctrl+Insert, Shift+Insert, Shift+Delete, read the way `press` sends them (Ctrl and Cmd are aliases). */
function isClipboardChord(rawKey: string): boolean {
  const keys = normalizeKeyChord(rawKey).chord.toLowerCase().split('+'), key = keys.pop()!.replace(/^key(?=.$)/, '');
  const held = (name: RegExp) => keys.some(item => name.test(item));
  return held(/^(control|meta)/) && /^([cvx]|insert)$/.test(key) || held(/^shift/) && /^(insert|delete)$/.test(key);
}
