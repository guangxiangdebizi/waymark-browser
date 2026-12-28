import { insertText } from './execution/CdpExecutor.js';
import type { ElementHandle, Page } from 'playwright-core';

/**
 * Exactly-once paste (#73). Whether a paste took effect is never judged by comparing the field with the payload: rich
 * editors turn newlines into blocks and add trailing <br> or zero-width characters, and many take the text in their own
 * time without calling preventDefault. Instead the focused element is watched from before the paste, and the text is
 * typed in only when the page neither claimed the paste nor changed anything.
 */
interface Watch { taken(): boolean; stop(): void }

/** Page code kept as source: a bundler may put helpers into a compiled function that do not exist in the page. */
const inPage = <A extends unknown[], R>(source: string) => new Function(`return (${source})`)() as (...args: A) => R;

const focusedIn = inPage<[], Element | null>(`() => {
  let el = document.activeElement;
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  return el;
}`);

const watchTarget = inPage<[Node], Watch>(`el => {
  let root = el;
  while (root.isContentEditable && root.parentElement && root.parentElement.isContentEditable) root = root.parentElement;
  const value = () => 'value' in el ? String(el.value) : undefined;
  const before = value();
  let paste, applied = false;
  const onPaste = event => { paste = event; };
  // Any inserting edit (the browser's own, or an editor's execCommand), or whatever this field itself reports.
  const onInput = event => {
    const path = event.composedPath();
    if (String(event.inputType || '').startsWith('insert') || path.includes(el) || path.includes(root)) applied = true;
  };
  const added = record => record.type === 'characterData' ? record.target.data !== record.oldValue
    : [...record.addedNodes].some(node => /[^\\s\\u200b\\ufeff]/.test(node.textContent || ''));
  const observer = new MutationObserver(records => { if (records.some(added)) applied = true; });
  if (root.isContentEditable) observer.observe(root, { subtree: true, childList: true, characterData: true, characterDataOldValue: true });
  addEventListener('paste', onPaste, true);
  addEventListener('beforeinput', onInput, true);
  addEventListener('input', onInput, true);
  return {
    // defaultPrevented is read afterwards: it stays set on the event even when the handler stopped its propagation.
    taken: () => applied || Boolean(paste && paste.defaultPrevented) || value() !== before || !el.isConnected || observer.takeRecords().some(added),
    stop: () => { observer.disconnect(); removeEventListener('paste', onPaste, true); removeEventListener('beforeinput', onInput, true); removeEventListener('input', onInput, true); }
  };
}`);

const firePaste = inPage<[Node, string], void>(`(el, text) => {
  const transfer = new DataTransfer();
  transfer.setData('text/plain', text);
  el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true, composed: true }));
}`);

const POLL_MS = 15;

/** The element that has keyboard focus, inside open shadow roots and frames. */
async function focusedElement(page: Page): Promise<ElementHandle | undefined> {
  let frame = page.mainFrame();
  for (;;) {
    const element = (await frame.evaluateHandle(focusedIn)).asElement();
    const child = await element?.contentFrame();
    if (!child) return element ?? undefined;
    frame = child;
  }
}

/** Give the focused element a paste event carrying `text`, as a paste from the browser would. */
export const dispatchPaste = (text: string) => async (target: ElementHandle): Promise<void> => {
  await target.evaluate(firePaste, text);
};

/** Run `paste` on the focused element, then insert `text` only if nothing took it within `settleMs`. */
export async function pasteOnce(page: Page, text: string, settleMs: number, paste: (target: ElementHandle) => Promise<void>): Promise<void> {
  const target = await focusedElement(page);
  if (!target) return await insertText(page, text);
  const watch = await target.evaluateHandle(watchTarget);
  try {
    await paste(target);
    const deadline = Date.now() + settleMs;
    for (;;) {
      // A document that went away (the paste opened another page) took the paste with it.
      if (await watch.evaluate(w => w.taken()).catch(() => true)) return;
      const left = deadline - Date.now();
      if (left <= 0) break;
      await new Promise(resolve => setTimeout(resolve, Math.min(POLL_MS, left)));
    }
  } finally {
    await watch.evaluate(w => w.stop()).catch(() => undefined);
    await Promise.all([watch.dispose(), target.dispose()]).catch(() => undefined);
  }
  await insertText(page, text);
}
