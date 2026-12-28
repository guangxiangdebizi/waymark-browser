import type { Page } from 'playwright-core';
import { evalInIsolatedWorld } from '../perception/isolatedTarget.js';

/**
 * Names the document in the main frame: every load has its own time origin, and a history entry or fragment within
 * one document keeps it. Read where page scripts cannot change it. Undefined when the page cannot answer.
 */
export async function documentIdOf(page: Page): Promise<string | undefined> {
  return await evalInIsolatedWorld<number>(page, undefined, 'performance.timeOrigin').then(({ result }) => String(result), () => undefined);
}
