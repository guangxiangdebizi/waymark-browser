import type { Page } from 'playwright-core';
import { setComposeGuard } from '../../core/composition.js';
import { evalInIsolatedWorld, focusedFrame } from '../perception/isolatedTarget.js';

/**
 * A text is composed and then committed, as an input method does it. A page can end the composition in between: it writes
 * its field anew on every input, moves on to the next field, or takes the focus away. The text is in the page by then,
 * and the commit would enter it a second time. Only the page can tell: the commit of an open composition arrives as
 * composition text again, and as plain text where none is open any more.
 */
const ONCE = `text => {
  globalThis.waymarkCompose?.();
  const heard = [], hear = (type, act) => { const listen = event => { if (event.isTrusted) act(event); }; window.addEventListener(type, listen, true); heard.push([type, listen]); };
  const stop = globalThis.waymarkCompose = () => { for (const [type, listen] of heard.splice(0)) window.removeEventListener(type, listen, true); };
  const ours = (event, type) => event.inputType === type && event.data === text;
  let given = 0;
  hear('input', event => { if (ours(event, 'insertCompositionText')) given++; });
  hear('beforeinput', event => { if (given && ours(event, 'insertText')) { event.preventDefault(); event.stopImmediatePropagation(); stop(); } });
  // Without the focus a text still goes to where the caret was, and no beforeinput tells of it. So the caret goes too, once
  // the page has done what it does on a blur, and comes back with the focus. An input keeps its own.
  hear('blur', ({ target: field, relatedTarget }) => {
    if (given !== 1 || relatedTarget || field === window) return;
    queueMicrotask(() => {
      const caret = getSelection(), at = caret.rangeCount && caret.getRangeAt(0);
      if (!at || !heard.length || document.activeElement !== document.body) return;
      caret.removeAllRanges();
      if (field.isContentEditable) field.addEventListener('focus', () => { if (field.contains(at.startContainer)) { caret.removeAllRanges(); caret.addRange(at); } }, { capture: true, once: true });
    });
  });
  hear('keyup', stop);
}`;

export async function composeOnce(page: Page, text: string): Promise<void> {
  await evalInIsolatedWorld(page, await focusedFrame(page), `(${ONCE})(${JSON.stringify(text)})`);
}
setComposeGuard(composeOnce);
