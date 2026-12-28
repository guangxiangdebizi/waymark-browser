import { existsSync, readFileSync } from 'node:fs';
import type { Frame, Page } from 'playwright-core';
import { redactUrl } from '../audit/AuditLog.js';
import { readDeclaredControls } from '../browser/declaredControls.js';
import type { ChallengeJob } from '../types.js';
import { bounded, type PageFacts } from './settle.js';
import { besideField, checkPicture, frameVisibility, relatedField, visibleSurface } from './surface.js';
import {
  challengeFrameUrl, challengePage, FACTS, INTERSTITIAL_SELECTOR, INTERSTITIAL_TITLE, KNOWN_FRAME,
  SIGNAL, STRONG_SIGNAL, tencentDragTemplate, titleNamesChallenge, titleNamesStrongChallenge, WIDGET, worthChecking
} from './classifier.js';
export {
  challengeFrameUrl, challengePage, FACTS, INTERSTITIAL_SELECTOR, INTERSTITIAL_TITLE, KNOWN_FRAME,
  SIGNAL, STRONG_SIGNAL, tencentDragTemplate, titleNamesChallenge, titleNamesStrongChallenge, WIDGET, worthChecking
};

export interface Detection {
  kind: ChallengeJob['kind'];
  hasImage: boolean;
  hasInput: boolean;
  hasSubmit: boolean;
  detail: string;
  tokens?: string[];
  frame?: Frame;
  local?: false;
  /** A frame did not answer whether it has a widget: `interactive` is then a guess, to be checked on the next look. */
  unread?: true;
}

export const MARKS = ['image', 'input', 'submit', 'handle', 'bg', 'piece', 'prompt', 'canvas', 'confirm'];

/** Vanilla browser script loaded directly from .js so regexes stay in JS AST without template escaping or tsx __name helpers (#30). */
const DOM_DETECT_SOURCE = (() => {
  const local = new URL('./widgetDetectDom.js', import.meta.url);
  const url = existsSync(local) ? local : new URL('../../src/challenge/widgetDetectDom.js', import.meta.url);
  return readFileSync(url, 'utf8').trim().replace(/;+$/, '');
})();

export const buildWidgetDetectJs = (inside: boolean): string =>
  `(besideField => (${DOM_DETECT_SOURCE})(${JSON.stringify({
    inside,
    marks: MARKS.map(m => 'data-agent-challenge-' + m),
    signal: SIGNAL
  })}, ${visibleSurface.toString()}, ${relatedField.toString()}, ${checkPicture.toString()}))(${besideField.toString()})`;

export async function detectWidgetOnTarget(target: Page | Frame, inside = false): Promise<Detection | null> {
  return (await target.evaluate(buildWidgetDetectJs(inside))) as Detection | null;
}

const isDescendantOf = (frame: Frame, ancestor: Frame): boolean => {
  for (let cur = frame.parentFrame?.(); cur; cur = cur.parentFrame?.()) if (cur === ancestor) return true;
  return false;
};

export async function detectInFrames(page: Page, factsOf: (frame: Frame) => Promise<PageFacts>, pageIsChallenge: boolean): Promise<Detection | null | undefined> {
  const frames = page.frames().filter(f => f !== page.mainFrame() && !f.isDetached()).slice(0, 12);
  const visible = frameVisibility(page.mainFrame());
  const rendered = await Promise.all(frames.map(frame => bounded(visible(frame), 1500).catch(() => undefined)));
  const seen = await Promise.all(frames.filter((_, i) => rendered[i]).map(async frame => ({
    frame, facts: await bounded(factsOf(frame), 1500).catch(() => undefined)
  })));
  // An unreadable frame cannot establish that an existing handoff is over.
  const absent = rendered.includes(undefined) || seen.some(hit => !hit.facts) ? undefined : null;
  const directHits = seen.filter(({ frame, facts }) => challengeFrameUrl(frame.url()) || (facts && challengePage(facts)));
  if (!directHits.length && !pageIsChallenge) return absent;
  const candidates = new Set<Frame>();
  for (const hit of directHits) {
    if (tencentDragTemplate(hit.frame.url()) && await bounded(detectWidgetOnTarget(hit.frame, true), 1500).catch(() => null)) {
      const where = redactUrl(hit.frame.url()).slice(0, 200);
      return { kind: 'slider', hasImage: true, hasInput: false, hasSubmit: false, local: false, frame: hit.frame,
        detail: `Tencent captcha drag_ele puzzle inside a frame (${where}): two cut-outs on a generated picture, which local gap matching does not solve. Look at it with a screenshot, then drag the piece with act {"kind": "drag", "ref": "<handle ref>", "dx": <pixels>} or {"kind": "drag", "from": {"x": ..., "y": ...}, "to": {"x": ..., "y": ...}}; or hand it to a person with human_start` };
    }
    for (const entry of seen) if (isDescendantOf(entry.frame, hit.frame)) candidates.add(entry.frame);
    candidates.add(hit.frame);
  }
  if (pageIsChallenge) for (const entry of seen) candidates.add(entry.frame);
  let unread = false;
  for (const frame of candidates) {
    const inside = challengeFrameUrl(frame.url()) || directHits.some(h => h.frame === frame || isDescendantOf(frame, h.frame));
    const widget = await bounded(detectWidgetOnTarget(frame, inside), 1500).catch(() => { unread = true; return null; });
    if (widget) return { ...widget, frame, detail: `${widget.detail} inside a frame (${redactUrl(frame.url()).slice(0, 200)})` };
  }
  if (typeof page.context === 'function') {
    const declared = await readDeclaredControls(page, 1200).catch(() => undefined);
    if (declared?.available && (declared.main.controls.slider || declared.subdocuments.controls.slider)) {
      for (const frame of candidates) {
        const w = await bounded(detectWidgetOnTarget(frame, true), 1500).catch(() => null);
        if (w) return { ...w, frame, detail: `${w.detail} inside a frame (${redactUrl(frame.url()).slice(0, 200)})` };
      }
    }
  }
  // Provider URLs prioritize inspection. They are not, on their own, evidence of a prompt.
  // Nor are words alone, unless they ask for it plainly while the widget is still on its way (#170): the badge of a check
  // that runs unseen names itself and has nothing in it to work.
  const primary = directHits.find(hit => hit.facts && ((challengePage(hit.facts) && (hit.facts.controls !== false || hit.facts.strongSignal)) || hit.facts.frameCheck));
  if (!primary) return absent;
  return { kind: 'interactive', hasImage: false, hasInput: !!primary.facts?.field, hasSubmit: false, ...(unread ? { unread } : {}), detail: `Challenge inside a frame (${redactUrl(primary.frame.url()).slice(0, 200)})` };
}
