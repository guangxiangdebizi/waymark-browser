/**
 * The one abort-code taxonomy of the step executor (review r6 §2.6), the same for a single act, a batch and a replay
 * script. A step ends its call (the steps after it are recorded not dispatched, zero dispatches) when the harness's
 * own observation of the browser after the step says the following steps were written for a state that is gone, or
 * the attempt is over. Codes, with what the step itself reports:
 */
export const ABORT_CODES = Object.freeze({
  DEADLINE: 'the attempt deadline had passed before the step, or passed while it ran (late: its effect stays, its result is not adopted)',
  ABORT_DOWNLOAD: 'the step started a download: the page the next steps were written for did not change into what they expect',
  ABORT_NEW_PAGE: 'the step opened another page or tab, which the protocol does not follow (its requests are blocked)',
  ABORT_STALE_TARGET: 'the step targets a ref from a document that is no longer the tab\'s document (page generation changed earlier in the call); not dispatched',
  CHALLENGE: 'the step met a blocking challenge (human or AI recovery required)'
} as const);
export type AbortCode = keyof typeof ABORT_CODES;

/** What the harness reads of the browser around a step (backend.pageState). */
export interface PageState { document: string; pages: number; downloads: number }
