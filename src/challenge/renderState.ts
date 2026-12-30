import type { Page } from 'playwright-core';
import { challengePage } from './classifier.js';
import { answerOf, type PageFacts } from './settle.js';
import { framesInSight } from './widgetDetector.js';

/**
 * What a document has drawn, as a few counts (#170). A challenge is often recognised by its words before its widget is
 * there. The top document's facts do not move when a widget appears inside a frame, so a job without a known widget is
 * looked at again when these counts change.
 */
export const DRAWN = `(() => {
  const roots = [document];
  let count = 0, boxes = 0;
  for (const root of roots) for (const el of root.querySelectorAll('*')) {
    if (el.shadowRoot) roots.push(el.shadowRoot);
    if (count++ < 2000) { const box = el.getBoundingClientRect(); if (box.width > 2 && box.height > 2) boxes++; }
  }
  return [document.readyState, count, boxes, document.body ? document.body.innerText.length : 0].join(' ');
})()`;

/** Which frames are in sight with the counts of each, and of the top document when that is the challenge; a frame that does not answer reads "?". */
export async function renderState(page: Page, facts: PageFacts): Promise<string> {
  const main = page.mainFrame(), { frames } = facts.frames || page.frames().length > 1 ? await framesInSight(page, facts.sight) : { frames: [] };
  const looked = challengePage(facts) ? [main, ...frames] : frames;
  return [facts.sight, ...await Promise.all(looked.map(async frame => `${frame === main ? '' : frame.url()} ${await answerOf(frame, frame.evaluate(DRAWN)).catch(() => '?')}`))].join('\n');
}

/** Every frame in sight has answered, so that the same state means the same frames with the same in them. */
export const allAnswered = (state: string): boolean => !/ \?$/m.test(state);
