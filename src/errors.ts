/**
 * Errors an agent can act on. A refusal whose cause Waymark knows carries a stable code and the data needed to go on
 * (the tabs to use instead, what to send), so the agent does not spend a round trip finding out. MCP results keep the
 * `error` string they always had; `code` and the data sit beside it. The CLI turns codes into exit codes
 * (cli/src/waymark_browser/client.py EXIT_CODES mirrors the table below).
 */
export const ERROR_CODES = [
  'USAGE', 'PAGE_REQUIRED', 'PAGE_CLOSED', 'PAGE_UNKNOWN', 'AMBIGUOUS_PAGE', 'STALE_REF',
  'TARGET_NOT_FOUND', 'AMBIGUOUS_TARGET',
  'PAUSED', 'HUMAN_TAKEOVER', 'CONNECTION_LOST', 'PAGE_SCRIPTS_OFF', 'TIMEOUT', 'NAVIGATION_FAILED',
  'TASK_STOPPED', 'TAB_OWNED_BY_OTHER_TASK', 'BROWSER_DEGRADED', 'BROWSER_RESUMING', 'UNSUPPORTED', 'UPLOAD_PATH_DENIED',
  'ENGINE_BUSY'
] as const;
export type ErrorCode = typeof ERROR_CODES[number];

/** Process exit codes of the CLI for each error code (0 success, 1 any other failure, 3 is kept for expectations). */
export const EXIT_CODES: Record<ErrorCode, number> = {
  USAGE: 2, PAGE_REQUIRED: 2, AMBIGUOUS_PAGE: 2, AMBIGUOUS_TARGET: 2, PAGE_SCRIPTS_OFF: 2,
  PAUSED: 4, HUMAN_TAKEOVER: 4, TASK_STOPPED: 4, TAB_OWNED_BY_OTHER_TASK: 4, UPLOAD_PATH_DENIED: 4,
  PAGE_CLOSED: 5, PAGE_UNKNOWN: 5,
  STALE_REF: 6, TARGET_NOT_FOUND: 6,
  CONNECTION_LOST: 7, BROWSER_DEGRADED: 7, BROWSER_RESUMING: 7, ENGINE_BUSY: 7,
  TIMEOUT: 1, NAVIGATION_FAILED: 1, UNSUPPORTED: 1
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

export type ErrorPayload = { error: string; code?: ErrorCode } & Record<string, unknown>;

/** What a failed tool call returns: `error` (as before), `code` when known, then the code's data. */
export function errorPayload(failure: unknown): ErrorPayload {
  if (failure instanceof WaymarkError) {
    const payload: ErrorPayload = { error: failure.message, code: failure.code };
    for (const [key, value] of Object.entries(failure.data)) if (key !== 'error' && key !== 'code' && value !== undefined) payload[key] = value;
    return payload;
  }
  const message = failure instanceof Error ? failure.message : String(failure);
  // Playwright's own timeouts (locating an element, a navigation) are named TimeoutError.
  if (failure instanceof Error && failure.name === 'TimeoutError') return { error: message, code: 'TIMEOUT' };
  return { error: message };
}
