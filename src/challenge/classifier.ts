import { pageScript } from './pageScripts.js';
import type { PageFacts } from './settle.js';
import { SIGNAL, STRONG_SIGNAL, WAIT } from './words.js';
export { SIGNAL, STRONG_SIGNAL } from './words.js';

/**
 * Is this page a check, or does it ask for a code or something else (#4)? Words say what to look for, and only something
 * to work or to look at is a check (#437): a form stays a form whatever its page mentions, and a check beside it is one
 * all the same. `pageFacts.js` looks at a document; what its answers mean is decided here.
 */

export const WIDGET = '[class*="captcha" i],[id*="captcha" i],[class*="geetest" i],[id*="geetest" i],[class*="yidun" i],[class*="nc_wrapper" i],[id^="nc_" i],[class*="slide-verify" i],[class*="slider-verify" i],[class*="verify-slider" i],[class*="verify-box" i],[class*="arkose" i],[class*="funcaptcha" i]';
export const KNOWN_FRAME = 'iframe[src*="captcha"],iframe[src*="recaptcha"],iframe[src*="hcaptcha"],iframe[src*="turnstile"],iframe[src*="geetest"],iframe[src*="arkose"],iframe[src*="funcaptcha"],iframe[src*="yidun"]';
export const INTERSTITIAL_SELECTOR = '.cf-turnstile, #cf-turnstile, iframe[src^="https://challenges.cloudflare.com/"]';
export const INTERSTITIAL_TITLE = new RegExp(`^\\s*(?:${WAIT})[\\s.!\u2026\u3002]*$`, 'i');

const SHORT_PAGE = 1000;
const TITLED_PAGE = 5000;
const NEARLY_EMPTY = 200;

export const FACTS = pageScript('pageFacts.js', { widget: WIDGET, knownFrame: KNOWN_FRAME, interstitial: INTERSTITIAL_SELECTOR });

export function titleNamesChallenge(title: string): boolean {
  const hit = new RegExp(SIGNAL, 'i').exec(title);
  return !!hit && title.replace(hit[0], '').replace(/[\s\p{P}\p{S}]/gu, '').length <= 8;
}

export function titleNamesStrongChallenge(title: string): boolean {
  const hit = new RegExp(STRONG_SIGNAL, 'i').exec(title);
  return !!hit && title.replace(hit[0], '').replace(/[\s\p{P}\p{S}]/gu, '').length <= 12;
}

export function tencentDragTemplate(url: string): boolean {
  try {
    const parsed = new URL(url);
    return /(^|\.)captcha\.gtimg\.com$/i.test(parsed.hostname) && /drag_ele/i.test(parsed.pathname);
  } catch { return false; }
}

export function challengeFrameUrl(url: string): boolean {
  return /captcha|recaptcha|hcaptcha|turnstile|geetest|arkose|funcaptcha|yidun/i.test(url);
}

/** A page that lets the visitor wait while it looks at the browser. Its title alone says so only as long as nothing else is known. */
export const waitingPage = (facts: PageFacts): boolean => Boolean(facts.interstitial) || (facts.waiting === undefined && INTERSTITIAL_TITLE.test(facts.title));

/** Something of a check stands there, to work or to look at. */
export const checkStands = (facts: PageFacts): boolean => waitingPage(facts) || facts.widget || Boolean(facts.captchaImage);

/** What is there to be filled in is no check: the words are then about that. */
export const ordinaryForm = (facts: PageFacts): boolean => Boolean(facts.otpForm || facts.otpOnly || facts.form);

export function challengePage(facts: PageFacts): boolean {
  if (checkStands(facts)) return true;
  if (ordinaryForm(facts)) return false;
  // Nothing to fill in and nothing that was recognised: a short page that speaks of a check is one that is still on its
  // way, or one whose parts are out of reach.
  const titled = titleNamesChallenge(facts.title);
  if (!facts.textSignal && !titled) return false;
  if (facts.length <= SHORT_PAGE) return true;
  return titled && facts.length <= TITLED_PAGE;
}

/**
 * The same for a frame. Where the page around it is empty, the frame is the page. Beside other content it has to show a
 * check or ask for one plainly: what a comment box or an advertisement mentions is its own business.
 */
export const challengeFrame = (facts: PageFacts, around?: PageFacts): boolean =>
  challengePage(facts) && (!around || around.length <= NEARLY_EMPTY || challengePage(around) || checkStands(facts) || Boolean(facts.strongSignal));

/** Fast gate before the full look at a page without an open job (#4). A frame is asked whatever stands around it (#437). */
export function worthChecking(facts: PageFacts): boolean {
  if (ordinaryForm(facts) && !facts.frames && !facts.knownFrame && !checkStands(facts) && !facts.strongSignal) return false;
  return checkStands(facts) || facts.knownFrame || facts.frames > 0 || facts.textSignal || facts.field || Boolean(facts.strongSignal) || titleNamesChallenge(facts.title);
}
