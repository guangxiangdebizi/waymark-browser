import type { PageFacts } from './settle.js';
import { besideField, checkPicture, relatedField, visibleSurface } from './surface.js';

/**
 * Pure structural, language-agnostic CAPTCHA vs credential/OTP form classifier (#4).
 * Uses DOM/frame/control topology instead of localized natural-language word lists so email, SMS,
 * and authenticator code prompts in any language never misclassify as interactive anti-bot locks.
 */

export const SIGNAL = 'captcha|\u4eba\u673a\u9a8c\u8bc1|\u5b89\u5168\u9a8c\u8bc1|\u9a8c\u8bc1\u7801|\u5b8c\u6210\u9a8c\u8bc1|verify you are human|security check';
export const STRONG_SIGNAL = 'human verification|verify you are human|verify you are a human|are you a robot|security check|slide to verify|drag the slider|slide right to|graphic captcha|image captcha|press and hold|arkose|funcaptcha|turnstile|geetest|hcaptcha|px-captcha|\u4eba\u673a\u9a8c\u8bc1|\u5b89\u5168\u9a8c\u8bc1|\u5b8c\u6210\u9a8c\u8bc1|\u6ed1\u52a8\u9a8c\u8bc1|\u62d6\u52a8\u6ed1\u5757|\u5411\u53f3\u6ed1\u52a8|\u56fe\u5f62\u9a8c\u8bc1\u7801|\u4f9d\u6b21\u70b9\u51fb|\u6309\u987a\u5e8f\u70b9\u51fb|\u70b9\u51fb\u9a8c\u8bc1|\u62fc\u56fe';
export const WIDGET = '[class*="captcha" i],[id*="captcha" i],[class*="geetest" i],[id*="geetest" i],[class*="yidun" i],[class*="nc_wrapper" i],[id^="nc_" i],[class*="slide-verify" i],[class*="slider-verify" i],[class*="verify-slider" i],[class*="verify-box" i],[class*="arkose" i],[class*="funcaptcha" i]';
export const KNOWN_FRAME = 'iframe[src*="captcha"],iframe[src*="recaptcha"],iframe[src*="hcaptcha"],iframe[src*="turnstile"],iframe[src*="geetest"],iframe[src*="arkose"],iframe[src*="funcaptcha"],iframe[src*="yidun"]';
export const INTERSTITIAL_SELECTOR = '.cf-turnstile, #cf-turnstile, iframe[src^="https://challenges.cloudflare.com/"]';
export const INTERSTITIAL_TITLE = /^\s*(?:just a moment|\u8bf7\u7a0d\u5019)[\s.!\u2026\u3002]*$/i;

const SHORT_PAGE = 1000;
const TITLED_PAGE = 5000;
const NEARLY_EMPTY = 200;

export const FACTS = `(() => {
  const strong = /${STRONG_SIGNAL}/i;
  const text = document.body ? document.body.innerText || '' : '';
  const body = text.slice(0, 50000);
  const title = (document.title || '').slice(0, 200);
  const visible = ${visibleSurface.toString()}, besideField = ${besideField.toString()},
    related = ${relatedField.toString()}, pictured = ${checkPicture.toString()};
  const shown = el => { const box = el.getBoundingClientRect(); return box.width > 20 && box.height > 10 && visible(el); };
  const elsewhere = link => /^https?:$/.test(link.protocol) && link.href.split('#')[0] !== location.href.split('#')[0];
  const known = Array.from(document.querySelectorAll(${JSON.stringify(KNOWN_FRAME)}));
  // Something to work. A component of its own may keep what it has in a closed root. Links lead elsewhere.
  const worked = el => el.matches('input:not([type="hidden" i]),button,select,textarea,canvas,iframe,frame,[role="button" i],[role="checkbox" i],[role="slider" i],[tabindex],[onclick]')
    || el.localName.includes('-') || (/^(?:pointer|grab|move)$/.test(getComputedStyle(el).cursor) && !el.closest('a[href]'));
  const within = root => [root, ...Array.from(root.querySelectorAll('*')).slice(0, 500)];
  const wide = el => { const box = el.getBoundingClientRect(); return box.width >= 50 && box.height >= 18; };
  // A box named after a check is one when there is something in it to look at or to work. A line of words is not, nor is
  // a field for a code that comes by message; and a known frame inside it answers for itself.
  const asks = box => {
    const parts = within(box).filter(part => !known.includes(part) && visible(part));
    return parts.some(part => part.matches('iframe,frame,input[type="checkbox" i],[role="checkbox" i],[role="slider" i]') || part.localName.includes('-')
      || (wide(part) && (part.matches('img,svg,canvas') || getComputedStyle(part).backgroundImage !== 'none')))
      || (parts.some(worked) && !parts.some(part => part.matches('input:not([type="button" i]):not([type="submit" i]),textarea')));
  };
  const widget = Array.from(document.querySelectorAll(${JSON.stringify(WIDGET)})).slice(0, 20)
    .some(el => !el.matches('iframe,frame,input,textarea') && shown(el) && asks(el))
    || Array.from(document.querySelectorAll('[class*="vcode" i],[id*="vcode" i]')).slice(0, 10)
      .some(el => shown(el) && (el.matches('img,canvas') || Array.from(el.querySelectorAll('img,canvas,[role="slider"]')).some(shown)));
  const knownFrame = known.some(shown);
  const interstitial = Array.from(document.querySelectorAll(${JSON.stringify(INTERSTITIAL_SELECTOR)})).some(shown);
  const strongSignal = strong.test(body);
  const strongTitle = strong.test(title) || ${INTERSTITIAL_TITLE}.test(title);
  const visibleInputs = Array.from(document.querySelectorAll('input:not([type="hidden"])')).filter(el => {
    const t = (el.getAttribute('type') || el.type || 'text').toLowerCase();
    return !el.disabled && !['button', 'submit', 'reset', 'image', 'checkbox', 'radio', 'file'].includes(t) && shown(el);
  });
  const images = Array.from(document.images).slice(0, 60).filter(img => pictured(img) && shown(img)
    && visibleInputs.some(field => related(field, img)));
  // A canvas has no name to go by. Drawn characters are about as high as the field; a chart or a signature pad is not.
  const captchaImage = images.length > 0 || Array.from(document.querySelectorAll('form canvas')).slice(0, 12).some(canvas => {
    const box = canvas.getBoundingClientRect();
    return box.width >= 50 && box.height >= 18 && shown(canvas) && visibleInputs.some(field => related(field, canvas) && besideField(field, canvas) && box.height <= 3 * field.getBoundingClientRect().height);
  });
  const hasCaptchaNamedInput = visibleInputs.some(el =>
    el.matches('[name*="captcha" i],[id*="captcha" i],[placeholder*="captcha" i],[placeholder*="\u9a8c\u8bc1\u7801"]')
    && images.some(img => related(el, img)));
  const splitBoxes = visibleInputs.filter(el => el.getAttribute('maxlength') === '1');
  const otpAttr = /(?:^|[-_])(otp|totp|2fa|mfa|pin|passcode|sms|email[-_]?code|verification[-_]?code|confirmation[-_]?code|auth[-_]?code|security[-_]?code|vcode|approvals[-_]?code|code)(?:$|[-_])/i;
  const hasOtpField = visibleInputs.some(el => el.matches('[autocomplete~="one-time-code" i]'))
    || (splitBoxes.length >= 2 && splitBoxes.length <= 8)
    || visibleInputs.some(el => {
      const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
      const im = (el.getAttribute('inputmode') || '').toLowerCase();
      const t = (el.getAttribute('type') || '').toLowerCase();
      const ml = Number(el.getAttribute('maxlength') || 0);
      const attrs = [el.getAttribute('name'), el.getAttribute('id'), el.getAttribute('data-testid'), ac].filter(Boolean).join(' ');
      return im === 'numeric' || im === 'decimal' || t === 'tel' || t === 'number' || (ml >= 4 && ml <= 8) || otpAttr.test(attrs);
    })
    || (visibleInputs.length > 0 && visibleInputs.length <= 3 && !strongSignal && !strongTitle);
  const otpForm = hasOtpField && !strongSignal && !strongTitle && !widget && !captchaImage && !interstitial && !/captcha/i.test(body);
  const frameCheck = window !== window.top && !visibleInputs.length
    && Array.from(document.querySelectorAll('input[type="checkbox" i]:enabled,[role="checkbox"]:not([aria-disabled="true"])')).some(visible);
  // The words of a link are about the page it leads to.
  const mentions = words => (words.match(/${SIGNAL}/gi) || []).length;
  const told = mentions(body);
  const linked = !told ? 0 : Array.from(document.links).filter(link => mentions(link.textContent || '') && elsewhere(link) && visible(link))
    .reduce((sum, link) => sum + mentions(link.innerText || ''), 0);
  // Nor does the name of something to press ask for anything: it says what pressing it leads to, such as another way to
  // sign in ("by a code we send you"). In Chinese the same word stands for that code and for a captcha. A page that
  // is pressable as a whole says nothing about its words, and what plainly asks for a proof counts wherever it stands.
  const named = () => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let sum = 0;
    for (let n = 0; n < 20000 && walker.nextNode(); n++) {
      const words = walker.currentNode.data.trim(), box = walker.currentNode.parentElement;
      if (!words || words.length > 40 || !mentions(words) || strong.test(words) || !box || box.closest('a[href],label,script,style,noscript') || !visible(box)) continue;
      if (box.closest('button,[role="button" i],[role="tab" i],[role="link" i],[onclick]') || getComputedStyle(box).cursor === 'pointer') sum += mentions(words);
    }
    return sum;
  };
  const pressed = told > linked && getComputedStyle(document.body).cursor !== 'pointer' ? named() : 0;
  const controls = document.body ? within(document.body).some(el => worked(el) && visible(el)) : false;
  return {
    title, length: text.length, textSignal: told > linked + pressed, controls,
    field: hasCaptchaNamedInput,
    widget, knownFrame, frameCheck, interstitial, captchaImage, strongSignal, otpForm, otpOnly: otpForm,
    frames: Array.from(document.querySelectorAll('iframe,frame')).filter(visible).length
  };
})()`;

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

/** True only when structural DOM/frame evidence or explicit non-OTP human-proof signals a CAPTCHA (#4). */
export function challengePage(facts: PageFacts): boolean {
  if (facts.interstitial || INTERSTITIAL_TITLE.test(facts.title)) return true;
  if (facts.widget || facts.captchaImage) return true;
  if (facts.otpForm || facts.otpOnly) return false;
  const titled = titleNamesChallenge(facts.title);
  if (!facts.textSignal && !titled) return false;
  if (facts.length <= SHORT_PAGE) return true;
  return titled && facts.length <= TITLED_PAGE;
}

/** Fast gate before running full DOM widget scanning on pages without an open challenge job (#4). */
export function worthChecking(facts: PageFacts): boolean {
  if ((facts.otpForm || facts.otpOnly) && !facts.knownFrame && !facts.widget && !facts.interstitial && !facts.captchaImage && !facts.strongSignal) {
    return false;
  }
  return Boolean(
    facts.interstitial || INTERSTITIAL_TITLE.test(facts.title)
    || facts.widget || facts.knownFrame || facts.captchaImage
    || facts.strongSignal || titleNamesChallenge(facts.title)
    || facts.textSignal || facts.field
    || (facts.length <= NEARLY_EMPTY && facts.frames > 0)
  );
}
