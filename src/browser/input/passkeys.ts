import type { Frame, Page } from 'playwright-core';
import { DEEP_DOM_SOURCE } from '../perception/deepDom.js';
import { VISIBLE_SOURCE } from '../perception/visibility.js';
import { framePool } from '../protocol/framePool.js';
import { bounded } from '../runtimeHelpers.js';
import { awaitedDocument } from '../session/nextDocument.js';

/** What an agent is told while a page waits for a passkey. */
const PASSKEY = { note: 'The site asks for a passkey and waits for the answer. The question stands in a window of the system on the computer itself, or nowhere while its screen is locked, and no tool here can see or answer it. Go on another way on the page (a password, a code, "try another way"), or hand over to the person at the computer with request_human_help.' } as const;
export interface PasskeyNotice { passkey?: typeof PASSKEY }

/** A page that has this in its way answers late, and the reply does not wait for it. */
const ANSWER_MS = 500;

/**
 * Whether a document waits for a passkey (#398). A document has one such request at a time, and Chromium refuses a second
 * one, "already pending", before it looks at it. So this one, whose site name is none, ends at once either way: nothing
 * is shown, sent or cancelled. It is made in the world the page cannot see, and leaves nothing it could find, not even
 * after it was left and brought back. DevTools has no word for a request, and its virtual keys would answer instead of
 * the person's. A page that asks within the same third of a millisecond is told to ask again.
 *
 * A request that offers passkeys among the suggestions of a field waits as long as the page is open and keeps nobody from
 * the form. Such a field says so itself.
 */
const WAITS = `(async () => {
    if (!navigator.credentials || !globalThis.PublicKeyCredential) return false;
    const refused = await navigator.credentials.get({ publicKey: { challenge: new Uint8Array(1), rpId: 'a:1' } }).then(() => null, error => error);
    if (!refused || refused.name !== 'OperationError') return false;
    ${DEEP_DOM_SOURCE}${VISIBLE_SOURCE}
    return !deepAll(document, el => el.localName === 'input' && /(^|\\s)webauthn(\\s|$)/i.test(el.getAttribute('autocomplete') || '')).some(visible);
  })()`;

/** The part of RuntimeState that says which documents an agent is at. */
interface Tabs { pages: ReadonlyMap<number, Page>; refFrames: ReadonlyMap<number, ReadonlyMap<string, Frame>> }

/** For a reply about a tab: whether its page, or a frame the caller has been shown controls of, waits for a passkey. Only Chromium is asked; others take a second request for the end of the first. */
export async function passkeyNotice(s: Tabs, pageId: number): Promise<PasskeyNotice> {
  const page = s.pages.get(pageId);
  if (!page || page.isClosed() || !/^https?:/i.test(page.url()) || awaitedDocument(page)) return {};
  const frames = new Set([page.mainFrame(), ...s.refFrames?.get(pageId)?.values() ?? []].filter(frame => !frame.isDetached()));
  const waits = await Promise.all([...frames].map(frame => bounded(framePool.evaluate<boolean>(page, frame, WAITS, { awaited: true }), ANSWER_MS).then(reply => reply?.value === true, () => false)));
  return waits.includes(true) ? { passkey: PASSKEY } : {};
}
