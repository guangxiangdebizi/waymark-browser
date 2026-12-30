import type { Page } from 'playwright-core';
import { FACTS } from '../../src/challenge/classifier.js';
import type { PageFacts } from '../../src/challenge/settle.js';
import { buildWidgetDetectJs } from '../../src/challenge/widgetDetector.js';

/**
 * What a run takes away from the runtime before it decides. Its own code then decides on what is left, so the difference
 * to a full run is what the missing signals are worth. Nothing in `src` knows of this.
 *
 * - `structure`: everything that is read off elements. Title, visible words, their amount and the number of frames stay.
 * - `code-form`: only the recognition of a form that asks for a one-time code (#4). Widgets and pictures are still found.
 */
export const WITHHELD = ['nothing', 'structure', 'code-form'] as const;
export type Withheld = typeof WITHHELD[number];

const CODE_FORM: Partial<PageFacts> = { otpForm: false, otpOnly: false, form: false };
const STRUCTURE: Partial<PageFacts> = { ...CODE_FORM, field: false, widget: false, knownFrame: false, frameCheck: false, interstitial: false, captchaImage: false, waiting: undefined, controls: undefined };

export const without = (facts: PageFacts, what: Withheld): PageFacts => what === 'nothing' ? facts : { ...facts, ...(what === 'structure' ? STRUCTURE : CODE_FORM) };

/** Every look of the runtime goes through `evaluate` of a frame: here its answer is cut down on the way back. Returns the way to undo it. */
export function withhold(page: Page, what: Withheld): () => void {
  if (what === 'nothing') return () => undefined;
  const frame = Object.getPrototypeOf(page.mainFrame()) as { evaluate(this: unknown, script: unknown, ...rest: unknown[]): Promise<unknown> }, asked = frame.evaluate, detectors = [buildWidgetDetectJs(false), buildWidgetDetectJs(true)];
  frame.evaluate = async function (script, ...rest) {
    if (what === 'structure' && detectors.includes(script as string)) return null;
    const said = await asked.call(this, script, ...rest);
    return script === FACTS && said ? without(said as PageFacts, what) : said;
  };
  return () => { frame.evaluate = asked; };
}
