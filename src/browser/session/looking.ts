import type { Page } from 'playwright-core';
import type { ChallengeSummary } from '../../core/options.js';
import { WaymarkError } from '../../errors.js';
import { passkeyNotice, type PasskeyNotice } from '../input/passkeys.js';
import { lateAppLinks } from './appLinks.js';
import { isNoAnswer, usualPatience, whileAnswering } from './answering.js';
import { endedUnder } from './browserGone.js';
import { awaitedDocument, waitingFor, waitsFor } from './nextDocument.js';
import type { RuntimeState } from './RuntimeState.js';

/**
 * Every call that looks at a page says whether a challenge stands there (#222). A widget is often drawn after the
 * navigation has settled, and a client may only ever use one kind of look, so noticing belongs to looking itself and not
 * to some of the tools. The same goes for a page that waits for a passkey (#398). tests/issue_222_regression.test.ts lists the calls that enter a page without it, with the reason.
 */
export interface Look {
  /** What stood on the page when the call began. */
  challenge?: ChallengeSummary;
  /** For the pacing slot: how much of the page the caller has been shown. */
  shownLines?: number;
}
/** `patient`: it has a limit of its own, and the next document may be what it waits for. */
interface LookOptions { patient?: boolean }
type Looked<T> = T & PasskeyNotice & { challenge?: ChallengeSummary };

/** A call that took this long looks again before it answers: a wait, or a script that waits, is where a widget turns up. */
const AGAIN_AFTER_MS = 1000;
/** What a finished answer waits for a local solver that the second look started. The solver goes on without it. */
const AGAIN_PATIENCE_MS = 5000;

/** Holds the tab, notices a challenge, does the work and lets go. */
export async function looking<T extends object>(s: RuntimeState, pageId: number, work: (look: Look) => Promise<T>, options: LookOptions = {}): Promise<Looked<T>> {
  const look: Look = {};
  await s.claim(pageId);
  try { return await noticing(s, pageId, work, options, look); } finally { s.release(pageId, look.shownLines); }
}

/** The same for a call that does not hold the tab: a wait leaves it to others. */
export async function noticing<T extends object>(s: RuntimeState, pageId: number, work: (look: Look) => Promise<T>, { patient }: LookOptions = {}, look: Look = {}): Promise<Looked<T>> {
  const page = s.pages.get(pageId);
  try {
    return await whileAnswering(page, patient ? {} : usualPatience(s.timeout()), async () => {
      [look.challenge] = await Promise.all([s.recheckHook?.(pageId), lateAppLinks(page)]);
      const started = Date.now(), reply = await work(look);
      const challenge = Date.now() - started < AGAIN_AFTER_MS || awaitedDocument(page) ? look.challenge : await again(s, pageId) ?? look.challenge;
      return { ...reply, ...await passkeyNotice(s, pageId), ...(challenge ? { challenge } : {}) };
    });
  } catch (error) { throw tell(endedUnder(s, error, pageId) ?? whileWaiting(page, error, pageId), look.challenge); }
}

/** The challenge check beside a call: a page that does not answer it holds up nobody, and is looked at next time. */
export function besides<T, N>(s: Pick<RuntimeState, 'pages' | 'timeout'>, check: (pageId: number) => Promise<T>, nothing: N): (pageId: number) => Promise<T | N> {
  return async pageId => {
    const page = s.pages.get(pageId);
    if (awaitedDocument(page)) return nothing;
    return await whileAnswering(page, usualPatience(s.timeout()), () => check(pageId)).catch(error => { if (isNoAnswer(error)) return nothing; throw error; });
  };
}

async function again(s: RuntimeState, pageId: number): Promise<ChallengeSummary | undefined> {
  if (!s.recheckHook || !s.alive(pageId)) return undefined;
  // Held on its own: a solver may outlast the call, and nobody closes the tab under it or moves the pointer.
  const held = await s.claim(pageId).then(() => true, () => false);
  if (!held) return undefined;
  const found = s.recheckHook(pageId).catch(() => undefined).finally(() => s.release(pageId));
  let timer: NodeJS.Timeout | undefined;
  const late = Symbol('late');
  const first = await Promise.race([found, new Promise<typeof late>(resolve => { timer = setTimeout(() => resolve(late), AGAIN_PATIENCE_MS); })]).finally(() => clearTimeout(timer));
  // While the solver works, the next look only says so.
  return first === late ? await s.recheckHook(pageId).catch(() => undefined) : first;
}

/** A look that got nothing out of a tab that waits for its next document says that, not that the page is slow (#284). */
export function whileWaiting(page: Page | undefined, error: unknown, pageId: number): unknown {
  const next = awaitedDocument(page);
  if (!next || error instanceof WaymarkError && error.code !== 'TIMEOUT') return error;
  return new WaymarkError('TIMEOUT', `${waitsFor(next)}, and the page before it cannot be read meanwhile. Wait for it, or open another address, which works at once.`, { ...(error instanceof WaymarkError ? error.data : {}), page: pageId, waitingFor: waitingFor(next) });
}

/** A script that found another page than it was written for fails; why is worth more than its message. */
function tell(error: unknown, challenge: ChallengeSummary | undefined): unknown {
  if (challenge && error instanceof Error) {
    const data = (error as Error & { data?: Record<string, unknown> }).data;
    if (data) data.challenge ??= challenge; else Object.assign(error, { challenge });
  }
  return error;
}
