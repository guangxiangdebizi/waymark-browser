import type { Frame, Page } from 'playwright-core';
import { redactUrl } from '../audit/AuditLog.js';
import { readDeclaredControls } from '../browser/declaredControls.js';
import type { ChallengeJob } from '../types.js';
import { pageScript } from './pageScripts.js';
import { answerOf, bounded, type PageFacts } from './settle.js';
import { frameVisibility } from './surface.js';
import {
  challengeFrame, challengeFrameUrl, challengePage, checkStands, FACTS, INTERSTITIAL_SELECTOR, INTERSTITIAL_TITLE, KNOWN_FRAME, ordinaryForm,
  SIGNAL, STRONG_SIGNAL, tencentDragTemplate, titleNamesChallenge, titleNamesStrongChallenge, waitingPage, WIDGET, worthChecking
} from './classifier.js';
export {
  challengeFrame, challengeFrameUrl, challengePage, checkStands, FACTS, INTERSTITIAL_SELECTOR, INTERSTITIAL_TITLE, KNOWN_FRAME, ordinaryForm,
  SIGNAL, STRONG_SIGNAL, tencentDragTemplate, titleNamesChallenge, titleNamesStrongChallenge, waitingPage, WIDGET, worthChecking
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

const DETECT = [false, true].map(inside => pageScript('widgetDetectDom.js', { inside, marks: MARKS.map(name => 'data-agent-challenge-' + name) }));
export const buildWidgetDetectJs = (inside: boolean): string => DETECT[Number(inside)]!;

export async function detectWidgetOnTarget(target: Page | Frame, inside = false): Promise<Detection | null> {
  return (await target.evaluate(buildWidgetDetectJs(inside))) as Detection | null;
}

const isDescendantOf = (frame: Frame, ancestor: Frame): boolean => {
  for (let cur = frame.parentFrame?.(); cur; cur = cur.parentFrame?.()) if (cur === ancestor) return true;
  return false;
};

/** Frames that a look asks. Those out of sight are none of them, and the frames of known makers come first. */
const FRAMES_ASKED = 12;
interface InSight { frames: Frame[]; /** One did not say whether it is in sight. */ unsure: boolean }
const lastSight = new WeakMap<Page, InSight & { sight: string; all: Frame[] }>();
/**
 * Which frames a person sees now. To ask each one takes several messages to the browser, and most looks find the page as
 * it was: with `sight`, the page's own word on it, the last answer holds until that changes or a frame comes or goes.
 */
export async function framesInSight(page: Page, sight?: string): Promise<InSight> {
  const visible = frameVisibility(page.mainFrame()), all = page.frames().filter(frame => frame !== page.mainFrame() && !frame.isDetached()), last = lastSight.get(page);
  if (last && !last.unsure && sight !== undefined && last.sight === sight && last.all.length === all.length && last.all.every((frame, i) => frame === all[i])) return last;
  const seen = await Promise.all(all.map(frame => bounded(visible(frame), 1500).catch(() => undefined)));
  const frames = all.filter((_, i) => seen[i]).sort((a, b) => Number(challengeFrameUrl(b.url())) - Number(challengeFrameUrl(a.url()))).slice(0, FRAMES_ASKED), found = { frames, unsure: seen.includes(undefined) };
  if (sight !== undefined) lastSight.set(page, { ...found, sight, all });
  return found;
}

/** `around`: what the page around the frames says of itself, when that is known. */
export async function detectInFrames(page: Page, factsOf: (frame: Frame) => Promise<PageFacts>, pageIsChallenge: boolean, around?: PageFacts): Promise<Detection | null | undefined> {
  // What a frame shows of the frames in it is not in the word of the page.
  const nested = page.frames().some(frame => frame !== page.mainFrame() && frame.parentFrame() !== page.mainFrame());
  const { frames, unsure } = await framesInSight(page, nested ? undefined : around?.sight);
  const seen = await Promise.all(frames.map(async frame => ({ frame, facts: await answerOf(frame, factsOf(frame)).catch(() => undefined) })));
  // An unreadable frame cannot establish that an existing handoff is over.
  const absent = unsure || seen.some(hit => !hit.facts) ? undefined : null;
  // A document that only says it, and what it speaks of is a form in one of its own frames.
  const answered = (frame: Frame, facts: PageFacts) => !checkStands(facts) && seen.some(other => other.facts && ordinaryForm(other.facts) && isDescendantOf(other.frame, frame));
  const directHits = seen.filter(({ frame, facts }) => challengeFrameUrl(frame.url()) || (facts && challengeFrame(facts, around) && !answered(frame, facts)));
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
