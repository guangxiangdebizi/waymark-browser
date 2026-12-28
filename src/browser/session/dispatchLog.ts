import { AsyncLocalStorage } from 'node:async_hooks';
import type { Page } from 'playwright-core';
import { throwIfUserAborted } from '../../core/abortRegistry.js';
import { callSignal } from '../../core/callSignal.js';
import type { DispatchReport } from '../../core/deadline.js';
import { pageTurn } from '../input/pageTurn.js';

/** What one action has sent so far, so that a call that runs out of time can say what may have taken effect (#154). */
export class DispatchLog {
  started = false;
  complete = false;
  pending = 0;
  clicks = 0;
  fields = 0;
  /** Where the last click went, until the page has had its turn. */
  clicked?: Page;

  /** `single`: one click is all there is to it. Then it is out with the click, whatever is still asked of the page. */
  constructor(private readonly single = false) {}

  report(): DispatchReport {
    const dispatched = this.complete || this.single && this.clicks && !this.pending ? 'all' : this.pending ? 'unknown' : this.started ? 'part' : 'none';
    return { dispatched, ...(this.clicks ? { clicks: this.clicks } : {}), ...(this.fields ? { fieldsDone: this.fields } : {}) };
  }
}
export const dispatchLogs = new AsyncLocalStorage<DispatchLog>();

/**
 * What a click sets off in the page has happened before the action goes on (#244). A field may select its text or open an
 * editor in a timer; keys, a paste or a second click that come before that meet another field than the person's would.
 * Goes before anything that builds on a click: `noteSending` and `sendClick` do it for all input, a look at the page
 * that the next input depends on does it itself. Costs nothing when this action has not clicked.
 */
export async function afterClick(): Promise<void> {
  const log = dispatchLogs.getStore(), page = log?.clicked;
  if (!log || !page) return;
  log.clicked = undefined;
  await pageTurn(page);
}

/** Goes right before input or a request leaves for the page: nothing is sent for a call that has been cancelled or ran out of time. */
export async function noteSending(): Promise<void> {
  await afterClick();
  throwIfUserAborted(callSignal());
  const log = dispatchLogs.getStore();
  if (log) log.started = true;
}

/** Everything the action had to send is out; what follows only observes. */
export function noteSent(): void {
  const log = dispatchLogs.getStore();
  if (log) log.started = log.complete = true;
}

/** One click. A provider that is stopped on the way there throws, and then nothing was pressed. */
export async function sendClick(page: Page, press: () => Promise<void>): Promise<void> {
  await afterClick();
  throwIfUserAborted(callSignal());
  const log = dispatchLogs.getStore();
  if (log) log.pending++;
  try {
    await press();
    if (log) { log.started = true; log.clicks++; log.clicked = page; }
  } finally { if (log) log.pending--; }
}
