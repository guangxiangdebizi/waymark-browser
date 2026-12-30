/**
 * Errors an agent can act on. A refusal whose cause Waymark knows carries a stable code and the data needed to go on
 * (the tabs to use instead, what to send), so the agent does not spend a round trip finding out. MCP results keep the
 * `error` string they always had; `code` and the data sit beside it. The CLI turns codes into exit codes
 * (cli/src/waymark_browser/client.py EXIT_CODES mirrors the table below).
 */
export const ERROR_CODES = [
  'USAGE', 'PAGE_REQUIRED', 'PAGE_CLOSED', 'PAGE_UNKNOWN', 'AMBIGUOUS_PAGE', 'STALE_REF',
  'TARGET_NOT_FOUND', 'AMBIGUOUS_TARGET',
  'PAUSED', 'CONTROL_CHANGED', 'HUMAN_TAKEOVER', 'CONNECTION_LOST', 'PAGE_SCRIPTS_OFF', 'TIMEOUT', 'NAVIGATION_FAILED',
  'TASK_STOPPED', 'TAB_OWNED_BY_OTHER_TASK', 'CLAIMED_BY_OTHER_TASK', 'CHANGED_BY_OTHER_TASK', 'BROWSER_DEGRADED', 'BROWSER_RESUMING', 'UNSUPPORTED', 'UPLOAD_PATH_DENIED',
  'EXIT_IN_USE', 'EGRESS_DEGRADED', 'SITE_PACED', 'SITE_ONE_PAGE', 'ENGINE_BUSY', 'HOST_STARVED', 'RESULT_TOO_LARGE',
  'SNAPSHOT_STALE', 'LAYOUT_CHANGED', 'TARGET_DRIFT', 'LOOP_DETECTED', 'CONFLICT', 'UNEXPECTED_DIALOG',
  'SECRET_STORE_UNAVAILABLE', 'NO_CHANNEL',
  'ACCESS_DENIED', 'TOKEN_REQUIRED', 'TOKEN_INVALID', 'TOKEN_REVOKED', 'TOKEN_EXPIRED',
  'ACTION_DENIED', 'CONFIRM_DENIED', 'CONFIRM_TIMEOUT', 'CONFIRM_UNAVAILABLE', 'USER_ABORTED',
  'PROFILE_BUSY', 'PROFILE_DIR_CHANGED',
  'PROFILE_SYNC_LOCKED', 'SYNC_CONFLICT', 'SYNC_OFFLINE', 'SYNC_NEEDS_PERSON'
] as const;
export type ErrorCode = typeof ERROR_CODES[number];

/** Process exit codes of the CLI for each error code (0 success, 1 any other failure, 3 is kept for expectations). */
export const EXIT_CODES: Record<ErrorCode, number> = {
  USAGE: 2, PAGE_REQUIRED: 2, AMBIGUOUS_PAGE: 2, AMBIGUOUS_TARGET: 2, PAGE_SCRIPTS_OFF: 2, RESULT_TOO_LARGE: 2,
  PAUSED: 4, HUMAN_TAKEOVER: 4, TASK_STOPPED: 4, TAB_OWNED_BY_OTHER_TASK: 4, EXIT_IN_USE: 4, CLAIMED_BY_OTHER_TASK: 4, UPLOAD_PATH_DENIED: 4,
  LOOP_DETECTED: 4, ACTION_DENIED: 4, CONFIRM_DENIED: 4, CONFIRM_TIMEOUT: 4, CONFIRM_UNAVAILABLE: 4, USER_ABORTED: 4,
  ACCESS_DENIED: 4, TOKEN_REQUIRED: 4, TOKEN_INVALID: 4, TOKEN_REVOKED: 4, TOKEN_EXPIRED: 4, PROFILE_BUSY: 4, PROFILE_DIR_CHANGED: 4,
  PROFILE_SYNC_LOCKED: 4, SYNC_NEEDS_PERSON: 4,
  PAGE_CLOSED: 5, PAGE_UNKNOWN: 5,
  STALE_REF: 6, TARGET_NOT_FOUND: 6, SNAPSHOT_STALE: 6, LAYOUT_CHANGED: 6, TARGET_DRIFT: 6, CONFLICT: 6, UNEXPECTED_DIALOG: 6, CONTROL_CHANGED: 6, CHANGED_BY_OTHER_TASK: 6, SITE_ONE_PAGE: 6, SYNC_CONFLICT: 6,
  CONNECTION_LOST: 7, BROWSER_DEGRADED: 7, BROWSER_RESUMING: 7, EGRESS_DEGRADED: 7, SITE_PACED: 7, ENGINE_BUSY: 7, HOST_STARVED: 7, SYNC_OFFLINE: 7,
  SECRET_STORE_UNAVAILABLE: 1, TIMEOUT: 1, NAVIGATION_FAILED: 1, UNSUPPORTED: 1, NO_CHANNEL: 1
};

export class WaymarkError extends Error {
  readonly code: ErrorCode;
  readonly data: Record<string, unknown>;
  constructor(code: ErrorCode, message: string, data: Record<string, unknown> = {}) {
    super(message);
    this.name = 'WaymarkError';
    this.code = code;
    this.data = data;
  }
}

/** A malformed call, with a corrected example when there is an obvious one. */
export function usage(message: string, example?: unknown): WaymarkError {
  return new WaymarkError('USAGE', message, example === undefined ? {} : { example });
}

/** A usage error the console says in the person's language: `reason` is what it looks up. */
export function refusal(reason: string, message: string, example?: unknown): WaymarkError {
  return new WaymarkError('USAGE', message, { reason, ...(example === undefined ? {} : { example }) });
}

export type ErrorPayload = { error: string; code?: ErrorCode } & Record<string, unknown>;

/** What a failed tool call returns: `error` (as before), `code` when known, then the code's data. */
export function errorPayload(failure: unknown): ErrorPayload {
  if (failure instanceof WaymarkError) {
    const payload: ErrorPayload = { error: failure.message, code: failure.code };
    for (const [key, value] of Object.entries(failure.data)) if (key !== 'error' && key !== 'code' && value !== undefined) payload[key] = value;
    return payload;
  }
  const message = failure instanceof Error ? failure.message : String(failure);
  // A page script that failed on a challenge page (src/browser/session/looking.ts), and an act that had sent something (unknownOnceSent).
  const seen = Object.fromEntries((['challenge', 'dispatched', 'clicks', 'fieldsDone'] as const).flatMap(key => { const value = (failure as Record<string, unknown> | undefined)?.[key]; return value ? [[key, value]] : []; }));
  // Playwright's own timeouts (locating an element, a navigation) are named TimeoutError.
  if (failure instanceof Error && failure.name === 'TimeoutError') return { error: message, code: 'TIMEOUT', ...seen };
  return { error: message, ...seen };
}
