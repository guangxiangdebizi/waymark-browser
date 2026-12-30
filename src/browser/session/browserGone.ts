import { WaymarkError } from '../../errors.js';
import { redactUrl } from '../../audit/AuditLog.js';
import type { Tombstone } from '../PageRef.js';
import { dispatchLogs } from './dispatchLog.js';

export const CONNECTION_LOST = 'The browser connection was lost while this step ran (the computer slept, or the browser stopped answering)';
export const CRASHED = 'The page crashed, and its tab is closed. Open its address again.';
/** A start under way is waited for by the next call itself, so that one may come at once. */
const AT_ONCE_MS = 1000;

/** The part of RuntimeState that knows about the connection. */
interface Connection { reconnecting?: Promise<void>; connectionFailed?: string; nextRecoveryAt?: number }
interface Ended {
  readonly tombstones: ReadonlyMap<number, Tombstone>;
  readonly parked?: ReadonlyMap<number, { url: string; browserEnded?: boolean; notRestored?: string }>;
}

/** The browser is being started again, or will be. Says when a call has a chance again (#283). */
export function degradedError({ reconnecting, connectionFailed, nextRecoveryAt }: Connection): WaymarkError {
  const cause = connectionFailed ?? 'The browser is still reconnecting', data = { degraded: true, mayHaveTakenEffect: false };
  if (!reconnecting && nextRecoveryAt === undefined) return new WaymarkError('BROWSER_DEGRADED', `${cause}. Nothing was sent.`, data);
  const retryAfterMs = reconnecting ? AT_ONCE_MS : Math.max(AT_ONCE_MS, nextRecoveryAt! - Date.now());
  const then = reconnecting ? 'It is being started now: call again, and the call waits for it.' : `Waymark starts it again in ${Math.ceil(retryAfterMs / 1000)} s; call again then.`;
  return new WaymarkError('BROWSER_DEGRADED', `${cause}. Nothing was sent. ${then}`, { ...data, retryAfterMs });
}

/** What a step hears whose browser ended under it. Undefined: the browser is not the reason. */
export function endedUnder(s: Ended, error: unknown, pageId: number): WaymarkError | undefined {
  const tomb = s.tombstones.get(pageId), parked = s.parked?.get(pageId);
  if (!parked?.browserEnded && tomb?.closedBy.cause !== 'browser_ended') return undefined;
  if (error instanceof WaymarkError && !['PAGE_CLOSED', 'PAGE_UNKNOWN', 'TIMEOUT'].includes(error.code)) return undefined;
  const sent = dispatchLogs.getStore()?.report().dispatched, effect = sent === undefined ? {} : { mayHaveTakenEffect: sent !== 'none' };
  const told = sent === undefined ? '' : sent === 'none' ? ' Nothing was sent.' : ' The step may or may not have taken effect: look before you do it again.';
  const lastUrl = parked ? redactUrl(parked.url) : tomb?.lastUrl;
  const next = parked && !parked.notRestored ? 'Read the same tab number to reopen its address.' : 'Open a new tab.';
  return new WaymarkError('CONNECTION_LOST', `The browser of page ${pageId} ended while this step ran.${told} ${next}`, {
    page: pageId, ...effect, ...(lastUrl ? { lastUrl } : {})
  });
}

/** The error of a step, or that its connection was cut off. `epoch`: how often that had happened when the step began. */
export function cutOffStep(s: Ended & { disconnects: number }, error: unknown, epoch: number, pageId: number): unknown {
  const ended = endedUnder(s, error, pageId);
  if (ended || s.disconnects === epoch) return ended ?? error;
  return new WaymarkError('CONNECTION_LOST', `${CONNECTION_LOST}. Waymark reconnected but did not repeat the step, which may or may not have taken effect: take a snapshot of page ${pageId} before doing it again.`, { page: pageId, mayHaveTakenEffect: true });
}
