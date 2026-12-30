import type { Frame, Page } from 'playwright-core';
import { redactUrl } from '../../audit/AuditLog.js';
import { appAddress, WEB_SCHEMES } from '../../core/appAddress.js';
import { WaymarkError } from '../../errors.js';
import { framePool } from '../protocol/framePool.js';
import { bounded } from '../runtimeHelpers.js';
import { awaitedDocument } from './nextDocument.js';

/**
 * Links that need an app: `intent:`, `tel:`, `mailto:` (#497). There is no page behind them, so nothing shows when one is
 * opened, and an agent that hears only that its click was sent clicks again. Whoever asked, a click or the page by itself,
 * the next reply names it.
 */
export interface AppLink { scheme: string; url: string; note: string }
interface Asked { count: number; news?: { url: string; kept: boolean }; heard: Set<() => void> }
const asked = new WeakMap<Page, Asked>();
const recordOf = (page: Page): Asked => { let record = asked.get(page); if (!record) asked.set(page, record = { count: 0, heard: new Set() }); return record; };

/** False: an address of the web. `kept`: Waymark has kept the browser from asking about it. */
export function noteAppLink(page: Page, address: string, kept = false): boolean {
  const url = appAddress(address);
  if (!url) return false;
  const record = recordOf(page);
  record.count++;
  record.news = { url, kept };
  for (const tell of record.heard) tell();
  return true;
}

/** Chromium names every address a frame is on its way to, also behind a redirect. A window that would open is told of by watchWindows. */
export function followAppLinks(page: Page): void { page.on('request', request => { if (request.isNavigationRequest()) noteAppLink(page, request.url()); }); }

/** How often this page has asked for an app so far. */
export const appLinksAsked = (page: Page): number => asked.get(page)?.count ?? 0;

const NOTE = 'needs a program of the computer. Waymark opens web pages only and has started none. Do not repeat it: look for a way on the page that stays in the browser, or open the address of the web page.';
/** With a program for the scheme, Chrome asks over the tab, and takes no click in it before it has the answer or the tab shows another site. */
const MAY_ASK = ' If this computer has a program for it, the browser now asks the person whether to start it, and clicks in this tab do nothing until that is answered or the tab has opened another site.';

/** What a reply says of it, once. */
export function appLinkNotice(page: Page | undefined): { appLink?: AppLink } {
  const record = page && asked.get(page), news = record?.news;
  if (!news) return {};
  record.news = undefined;
  const { protocol } = new URL(news.url);
  return { appLink: { scheme: protocol.slice(0, -1), url: redactUrl(news.url), note: `${protocol} ${NOTE}${news.kept ? '' : MAY_ASK}` } };
}

/** An address that was opened and turned out to lead to an app. `before`: `appLinksAsked` from when it was opened. */
export function ledToApp(page: Page, before: number): WaymarkError | undefined {
  const { appLink } = appLinksAsked(page) > before ? appLinkNotice(page) : {};
  return appLink && new WaymarkError('NAVIGATION_FAILED', `This address leads to an app and not to a page: ${appLink.note}`, { appLink });
}

/** Resolves when the page goes to an app while it is still being read. Chrome ends the document there, and says neither DOMContentLoaded nor load of it. */
export function cutOffByApp(page: Page): { done: Promise<void>; stop(): void } {
  const { heard } = recordOf(page);
  let tell = () => {};
  const done = new Promise<void>(resolve => {
    tell = () => { void page.evaluate('document.readyState').then(state => { if (state === 'complete') resolve(); }, () => undefined); };
  });
  heard.add(tell);
  return { done, stop: () => { heard.delete(tell); } };
}

/** How long a page may still use a click for something that needs one: Chrome's time for it. */
const CLICK_COUNTS_MS = 5000;
/** Longer than any act takes. A guard whose Waymark is gone ends by itself. */
const ACT_MS = 60_000;
/** A page that hangs is not waited for: what it kept is told with the next reply. */
const ANSWER_MS = 500;
const GUARD = 'globalThis[Symbol.for("waymark.apps")]';

/**
 * Without this, a click on such a link leaves a question of the browser over the tab when the computer has a program for
 * the scheme: nobody at the screen may ever answer it, no click arrives in the tab before that, a reload does not end it, and
 * where the person once said "always", the program starts. So for as long as the agent's own press counts, the document
 * does not go to such an address. It is decided in the world the page cannot see. A press that no act has announced is a
 * person's, and ends it.
 */
const ARM = `(() => {
  const guard = ${GUARD} ??= (() => {
    const guard = { acting: false, until: 0 };
    for (const type of ['pointerdown', 'keydown']) addEventListener(type, () => { if (!guard.acting) guard.until = 0; }, true);
    globalThis.navigation?.addEventListener('navigate', event => {
      if (performance.now() > guard.until || !event.cancelable || ${WEB_SCHEMES}.test(event.destination.url)) return;
      guard.kept = event.destination.url;
      event.preventDefault();
    });
    return guard;
  })();
  const kept = guard.kept ?? null;
  guard.kept = undefined;
  guard.acting = true;
  guard.until = performance.now() + ${ACT_MS};
  return kept;
})()`;
const TAKE = `(() => {
  const guard = ${GUARD}, kept = guard?.kept ?? null;
  if (guard) guard.kept = undefined;
  return kept;
})()`;
const END = `(() => {
  const guard = ${GUARD};
  if (guard) { guard.acting = false; guard.until = performance.now() + ${CLICK_COUNTS_MS}; }
  return ${TAKE};
})()`;

const guarded = new WeakMap<Page, { frames: Frame[]; until: number }>();
/** Runs one of the scripts above in the frames, and notes what was kept there. */
async function tell(page: Page, frames: Frame[], script: string): Promise<void> {
  const answers = Promise.all(frames.map(frame => framePool.evaluate<string | null>(page, frame, script).then(reply => { if (reply?.value) noteAppLink(page, reply.value, true); }, () => undefined)));
  // While a document is on its way Chrome holds this back, and does it if the page stays after all.
  if (!awaitedDocument(page)) await bounded(answers, ANSWER_MS).catch(() => undefined);
}

/** Goes before a press. The answer ends the press; afterwards the page may still act on it for a moment. */
export async function keepAppsClosed(page: Page, frames: Iterable<Frame>): Promise<() => Promise<void>> {
  const here = [...new Set(frames)].filter(frame => !frame.isDetached());
  await tell(page, here, ARM);
  let ended: Promise<void> | undefined;
  return () => ended ??= (guarded.set(page, { frames: here, until: Date.now() + CLICK_COUNTS_MS }), tell(page, here, END));
}

/** Goes before a look: a page may have used the last press only after the reply to it. */
export async function lateAppLinks(page: Page | undefined): Promise<void> {
  const guard = page && guarded.get(page);
  if (!guard) return;
  if (Date.now() > guard.until) guarded.delete(page);
  await tell(page, guard.frames.filter(frame => !frame.isDetached()), TAKE);
}
