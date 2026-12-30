import type { Page } from 'playwright-core';

/** How long a page that is busy may take to answer an input. The next one is sent all the same then, and gets there after it. */
const ANSWER_MS = 2000;
/** The same once a document of the page has been replaced or has gone. */
const GONE_MS = 250;

/** When a document of the page last went away. */
const gone = new WeakMap<Page, { at: number }>();
function goneFrom(page: Page): { at: number } {
  let last = gone.get(page);
  if (!last) {
    const own = last = { at: 0 }, note = () => { own.at = Date.now(); };
    gone.set(page, own);
    page.on?.('framenavigated', note);
    page.on?.('framedetached', note);
  }
  return last;
}

/**
 * Waits until the page has dealt with an input that was sent, as the next one must not run ahead of it, but not for ever
 * (#434). Chromium drops an event without an answer when the document it is for is just being replaced: a form in a frame
 * of another origin that sends itself with the last digit never answers the key that is let go after it. The input is out
 * in any case, and whatever follows reaches the page in the order it was sent. undefined: no answer came.
 */
export async function answered<T>(page: Page, sent: Promise<T>): Promise<T | undefined> {
  const last = goneFrom(page), began = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const silent = new Promise<undefined>(resolve => {
    timer = setInterval(() => {
      const now = Date.now(), left = last.at > began - ANSWER_MS ? Math.max(began, last.at) + GONE_MS : began + ANSWER_MS;
      if (now >= left) resolve(undefined);
    }, 25);
  });
  try { return await Promise.race([sent, silent]); } finally { clearInterval(timer); }
}
