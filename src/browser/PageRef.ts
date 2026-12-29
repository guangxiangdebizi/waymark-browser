import { displayTitle } from '../core/displayTitle.js';
import { usage, WaymarkError } from '../errors.js';

/**
 * Which tab a call is about. A number is a tab id; the words name a tab relative to the caller (one agent session):
 *  - `current` (also: page left out) the tab this session worked in last
 *  - `opened`  the tab the session's last step opened (a target=_blank link, window.open, tabs new)
 *  - `active`  the tab shown in the window, the one a person is looking at
 *  - `url:...` the one tab this session opened whose address contains the text
 */
export type PageRef = number | `${number}` | 'current' | 'opened' | 'active' | `url:${string}`;

/** How a call's tab was found; results say so (pageFrom) whenever it was not given as a number. */
export type PageFrom = 'explicit' | 'session' | 'only-tab' | 'active' | 'new-tab' | 'opened' | 'url';

export type ParsedPageRef =
  | { kind: 'id'; id: number }
  | { kind: 'current' }
  | { kind: 'opened' }
  | { kind: 'active' }
  | { kind: 'url'; fragment: string };

export const PAGE_REF_HINT = 'page is a tab id such as 3, or "current", "opened", "active" or "url:<part of the address>"';

export function parsePageRef(value: unknown): ParsedPageRef {
  if (value === undefined || value === null) return { kind: 'current' };
  if (typeof value === 'number' && Number.isInteger(value)) return { kind: 'id', id: value };
  if (typeof value === 'string') {
    const text = value.trim();
    if (/^\d+$/.test(text)) return { kind: 'id', id: Number(text) };
    const word = text.toLowerCase();
    if (word === '' || word === 'current') return { kind: 'current' };
    if (word === 'opened' || word === 'active') return { kind: word };
    if (/^url:./i.test(text)) return { kind: 'url', fragment: text.slice(4) };
  }
  throw usage(`Invalid page ${JSON.stringify(value)}: ${PAGE_REF_HINT}.`, { page: 3 });
}

export type CloseCause = 'explicit' | 'tidy_on_finish' | 'tidy_on_idle' | 'stop_task' | 'evict' | 'tidy_by_person' | 'temporary' | 'browser_unresponsive' | 'browser_ended';

/** Why a tab went away. `key` (the closing caller's session key) stays inside the runtime. */
export interface CloseReason {
  kind: 'user' | 'agent' | 'page' | 'crash' | 'reconnect' | 'restart' | 'unknown';
  agent?: string;
  session?: string;
  window?: string;
  key?: string;
  cause?: CloseCause;
}

export interface Tombstone {
  page: number;
  closedAt: string;
  closedBy: CloseReason;
  lastUrl?: string;
  lastTitle?: string;
  openedBy?: { agent: string; session?: string; window?: string };
  /** Profile the tab was in, so a replacement opens in the same one. */
  profile?: string;
  shellId?: number;
}

/** Told once, with the next result of the session it concerns. */
export interface Notice {
  type: 'tab_closed' | 'tab_crashed' | 'tab_restored';
  page: number;
  at: string;
  by?: CloseReason['kind'];
  agent?: string;
  lastUrl?: string;
  title?: string;
}

/** The public part of a close reason (no session key). */
export function publicReason(reason: CloseReason): Omit<CloseReason, 'key'> {
  const { key: _key, ...rest } = reason;
  return Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined)) as Omit<CloseReason, 'key'>;
}

export function ago(fromIso: string, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(fromIso)) / 1000));
  if (seconds < 90) return `${seconds} s`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} min`;
  return `${Math.round(seconds / 360) / 10} h`;
}

/** "Unknown or closed page: 2. Tab 2 was closed by the user 3 min ago; it showed "Inbox" (https://...)." */
export function closedMessage(tomb: Tombstone, now = Date.now()): string {
  const by = tomb.closedBy;
  const autoCause = by.cause === 'tidy_on_idle' ? ' automatically (auto-closed by tidyOnIdle)'
    : by.cause === 'tidy_on_finish' ? ' automatically (auto-closed by tidyOnFinish)'
    : by.cause === 'stop_task' ? ' automatically (closed when its task was stopped)'
    : by.cause === 'evict' ? ' automatically (evicted by tab hygiene)'
    : by.cause === 'temporary' ? ' automatically (it was opened as temporary, and nobody had used it for that long)'
    : '';
  const who = by.kind === 'user' ? (by.cause === 'tidy_by_person' ? ' by the user, who tidied up the tabs of finished tasks' : ' by the user')
    : by.kind === 'agent' ? (autoCause || ` by ${by.agent && by.agent !== 'unknown' ? `agent ${by.agent}` : 'an agent'}`)
    : by.kind === 'page' ? ' by the page itself (window.close)'
    : by.kind === 'crash' ? (by.cause === 'browser_unresponsive' ? ' with its browser, which had stopped answering and was ended' : by.cause === 'browser_ended' ? ' because its browser ended' : ' after its page crashed')
    : by.kind === 'reconnect' ? ' while the browser connection was being restored (the tab was gone afterwards)'
    : by.kind === 'restart' ? ' when Waymark restarted (not reloaded because it showed a submission result or non-HTTP page)'
    : '';
  const title = displayTitle(tomb.lastTitle ?? '');
  const shown = title ? `; it showed ${JSON.stringify(title)}${tomb.lastUrl ? ` (${tomb.lastUrl})` : ''}` : tomb.lastUrl ? `; it showed ${tomb.lastUrl}` : '';
  return `Unknown or closed page: ${tomb.page}. Tab ${tomb.page} was closed${who} ${ago(tomb.closedAt, now)} ago${shown}.`;
}

/** Closed by this caller itself (its own tabs close): never swapped for another tab behind its back. */
export const closedByCaller = (tomb: Tombstone | undefined, key: string | undefined) => tomb?.closedBy.key !== undefined && tomb.closedBy.key === key;

/** The note on a call that got a new tab because the one it named had gone. */
export function replacedNote(tomb: Tombstone | undefined, gone: number, opened: number): string {
  return `${tomb ? closedMessage(tomb).replace(/^Unknown or closed page: \d+\. /, '') : `Tab ${gone} is gone.`} Opened tab ${opened} for this address instead.`;
}

/** PAGE_CLOSED for a tab that went away (closing: the address of a tab closed a moment ago), else PAGE_UNKNOWN. */
export function missingPageError(id: number, tomb: Tombstone | undefined, closing: { url: string; reason: CloseReason } | undefined, knownIds: number[]): WaymarkError {
  if (tomb) return new WaymarkError('PAGE_CLOSED', closedMessage(tomb), { page: id, closedBy: publicReason(tomb.closedBy), closedAt: tomb.closedAt, lastUrl: tomb.lastUrl, lastTitle: tomb.lastTitle });
  if (closing) return new WaymarkError('PAGE_CLOSED', `Unknown or closed page: ${id}. Tab ${id} has just been closed.`, { page: id, closedBy: publicReason(closing.reason), lastUrl: closing.url });
  return new WaymarkError('PAGE_UNKNOWN', `Unknown or closed page: ${id}. No tab has had this id since Waymark started; open tabs: ${knownIds.join(', ') || 'none'}.`, { page: id, knownIds });
}
