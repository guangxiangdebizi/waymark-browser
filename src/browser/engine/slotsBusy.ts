import { WaymarkError } from '../../errors.js';

/** A browser that has a slot, seen from a call that got none. */
export interface SlotHolder { key: string; state: 'starting' | 'open' | 'idle' | 'closing'; since: number }
/** What is known about the use of a browser. Without it the caller may not know whose it is. */
export interface SlotUse { profile: string; engine: string; tabs?: number; /** Why it stays, in words. */ doing?: string; by?: string; idleMs?: number; yours?: boolean }
export interface SlotWait {
  key: string; holders: SlotHolder[]; cap: number;
  /** It did not wait for a slot, but for the browser before it in its own folder. */
  folder: boolean;
  waitedMs: number; waiting: number; retryAfterMs: number;
}

/** ENGINE_BUSY for reasons that lie in the settings and the other tabs, not in a slow computer. */
export const SLOTS_BUSY = 'external_browser_slots';

export const callerGone = (signal?: AbortSignal): WaymarkError => signal?.reason instanceof WaymarkError ? signal.reason
  : new WaymarkError('ENGINE_BUSY', 'The caller gave up while waiting for a browser. Nothing was opened.', { reason: 'caller_gone', intent: 'open' });

const seconds = (ms: number) => ms < 10_000 ? `${Math.round(ms / 100) / 10} s` : `${Math.round(ms / 1000)} s`;
const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? '' : 's'}`;

function holderText({ state, since }: SlotHolder, use: SlotUse | undefined): string {
  const facts = [state === 'open' ? `open since ${new Date(since).toISOString()}` : `${state} (started ${new Date(since).toISOString()})`,
    use?.tabs ? plural(use.tabs, 'tab') : '', use?.doing ?? '', use?.by ? `used by ${use.by}${use.yours ? ' (you)' : ''}` : '', use?.idleMs !== undefined ? `last used ${seconds(use.idleMs)} ago` : ''];
  return `${use ? `${use.profile} (${use.engine})` : 'a profile you have no access to'}: ${facts.filter(Boolean).join(', ')}`;
}

/** The end of a wait for a browser: who has the slots, since when, and when to try again. */
export function slotsBusy(wait: SlotWait, useOf: (key: string) => SlotUse | undefined = key => ({ profile: key.slice(0, key.lastIndexOf(':')), engine: key.slice(key.lastIndexOf(':') + 1) })): WaymarkError {
  const { cap, folder, waitedMs, waiting, retryAfterMs } = wait, own = useOf(wait.key);
  const holders = wait.holders.map(holder => ({ holder, use: useOf(holder.key) }));
  const list = holders.map(({ holder, use }) => holderText(holder, use)).join('; ');
  const message = folder
    ? `The browser that ${own?.profile ?? 'this profile'} had before is still shutting down; its folder was not free within ${seconds(waitedMs)}. Nothing was opened. Try again shortly.`
    : `${cap === 1 ? 'The one external browser that may run at once is' : `All ${cap} external browsers that may run at once are`} in use (browser.hygiene.maxConcurrentExternalBrowsers), and none became free within ${seconds(waitedMs)}. ${list}. Nothing was opened. Close the tabs of one of them, or raise the limit.`;
  return new WaymarkError('ENGINE_BUSY', message, {
    reason: folder ? 'external_browser_closing' : SLOTS_BUSY, intent: 'open', waitedMs, retryAfterMs, retryAfter: retryAfterMs,
    ...(folder ? {} : { maxConcurrentExternalBrowsers: cap, waiting: waiting - 1 }),
    holders: holders.map(({ holder: { state, since }, use }) => ({ state, since: new Date(since).toISOString(), ...use }))
  });
}
