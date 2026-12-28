'use strict';

/** Something Waymark refused, or a call that did not get through. `code` is stable, `hint` says what to do next: the
 * words of Waymark where it gave some, else those of the class. */
class WaymarkError extends Error {
  constructor(message, code, data = {}) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.data = data;
    this.hint = [data.hint, data.howToFix].find(hint => typeof hint === 'string') ?? new.target.hint;
  }
}
/** No Waymark answers at the address. Nothing was sent. */
class NotRunningError extends WaymarkError { static hint = 'Start it with `waymark start`, or pass the url of the one that runs.'; }
/** A person has paused the AI or has taken over. Trying again does not help until they give control back. */
class PausedError extends WaymarkError { static hint = 'Wait until the person resumes in Waymark, then take a new snapshot.'; }
/** The page is not as it was in the snapshot the call relied on. Take a new snapshot. */
class StaleRefError extends WaymarkError { static hint = 'Take a new snapshot and use its refs.'; }
/** The tab is closed, or was never there. `data.tabs` may name the open ones. */
class PageClosedError extends WaymarkError { static hint = 'List the open tabs with tabs(), or open the page again.'; }
/** The token is missing, wrong or does not allow this. */
class AccessError extends WaymarkError { static hint = 'Pass a token with the rights this needs, as token or WAYMARK_TOKEN (waymark tokens create).'; }
/** No complete answer in time, or the connection broke. The action may have happened: look before repeating it. */
class UncertainError extends WaymarkError { static hint = 'Look at the page before repeating the action.'; }

const CLASS_OF = {
  NOT_RUNNING: NotRunningError,
  PAUSED: PausedError, HUMAN_TAKEOVER: PausedError,
  STALE_REF: StaleRefError, SNAPSHOT_STALE: StaleRefError, TARGET_DRIFT: StaleRefError,
  PAGE_CLOSED: PageClosedError, PAGE_UNKNOWN: PageClosedError,
  ACCESS_DENIED: AccessError, TOKEN_REQUIRED: AccessError, TOKEN_INVALID: AccessError, TOKEN_REVOKED: AccessError, TOKEN_EXPIRED: AccessError,
  TIMEOUT: UncertainError, CONNECTION_LOST: UncertainError
};
/** The error of the class its code stands for; WaymarkError for every other code. */
const errorOf = (message, code, data) => new (Object.hasOwn(CLASS_OF, code ?? '') ? CLASS_OF[code] : WaymarkError)(message, code, data ?? undefined);

module.exports = { WaymarkError, NotRunningError, PausedError, StaleRefError, PageClosedError, AccessError, UncertainError, errorOf };
