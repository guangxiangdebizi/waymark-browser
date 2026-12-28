import type { Page } from 'playwright-core';
import { challengePage } from './classifier.js';
import { bounded, type PageFacts } from './settle.js';

/**
 * What a document has drawn, as a few counts (#170). A challenge is often recognised by its words before its widget is
 * there. The top document's facts do not move when a widget appears inside a frame, so a job without a known widget is
 * looked at again when these counts change.
 */
export const DRAWN = `(() => {
  const all = document.querySelectorAll('*');
  let boxes = 0;
  for (let i = 0; i < all.length && i < 2000; i++) { const box = all[i].getBoundingClientRect(); if (box.width > 2 && box.height > 2) boxes++; }
  return [document.readyState, all.length, boxes, document.body ? document.body.innerText.length : 0].join(' ');
})()`;

/** Counts of every frame, and of the top document when that is the challenge; a frame that does not answer reads "?". */
export async function renderState(page: Page, facts: PageFacts): Promise<string> {
  const main = page.mainFrame();
  const frames = page.frames().filter(frame => frame !== main && !frame.isDetached()).slice(0, 12);
  const looked = challengePage(facts) ? [main, ...frames] : frames;
  return (await Promise.all(looked.map(async frame => `${frame === main ? '' : frame.url()} ${await bounded(frame.evaluate(DRAWN), 1500).catch(() => '?')}`))).join('\n');
}
