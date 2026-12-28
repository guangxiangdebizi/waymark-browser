import type { Page } from 'playwright-core';
import { WaymarkError } from '../../errors.js';
import { keepSignInsOfLastTab } from '../hygiene/ProfileParking.js';
import { evalInIsolatedWorld } from '../perception/isolatedTarget.js';
import { bounded } from '../runtimeHelpers.js';
import { awaitedDocument, waitingFor, waitsFor } from './nextDocument.js';
import type { RuntimeState } from './RuntimeState.js';

/** What is left of `within` once the page has answered. A page that hangs has not been given the script then. */
export async function pageAnswers(s: RuntimeState, pageId: number, page: Page, within: number): Promise<number> {
  const asked = Date.now();
  let silent = false;
  // Any answer will do, also that the document has just gone.
  await bounded(evalInIsolatedWorld(page, undefined, '1'), within, () => { silent = true; return new Error('silent'); }).catch(() => undefined);
  if (!silent) return Math.max(100, within - (Date.now() - asked));
  const next = awaitedDocument(page);
  if (next) throw new WaymarkError('TIMEOUT', `${waitsFor(next)}, so the script was not started. Wait for the page, or open another address, which works at once.`, { page: pageId, started: false, waitingFor: waitingFor(next) });
  void s.externalEngines.answers(page);
  throw new WaymarkError('TIMEOUT', `Tab ${pageId} did not answer within ${within} ms, so the script was not started. The page may be busy or hang: try again with a larger timeoutMs, or close the tab and open its address again.`, { page: pageId, started: false });
}

/** Closes a tab of a browser that is not the desktop window. One whose browser hangs is closed with that browser. */
export async function closeExternalTab(s: RuntimeState, pageId: number, page: Page): Promise<void> {
  const closing = keepSignInsOfLastTab(s, pageId, page).then(stays => page.close().catch(error => { stays(); throw error; }));
  let late = false;
  await bounded(closing, s.tabCloseWaitMs, () => { late = true; return new Error('late'); }).catch(error => { if (!late) throw error; });
  if (late) await s.externalEngines.answers(page);
}
