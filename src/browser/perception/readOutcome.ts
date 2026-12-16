import type { ContentScoreResult, RiskAssessResult } from '../../core/options.js';
import type { ReadOutcomeKind } from '../../core/readTypes.js';
import type { TypedNavFailure } from '../network/navError.js';
import { type IdentityVerdict, pendingJsRedirect } from './identityRegistry.js';
export type { ReadOutcomeKind };

/**
 * The typed outcome of a read (issue #13). One structural look at the live DOM, plus the protocol facts of the
 * navigation (HTTP status, typed failure), the challenge broker's verdict, the discriminator.risk and
 * discriminator.content slots and the identity registry, decide what the page is. Nothing here names a site and
 * nothing matches page wording: the signals are elements, attributes, sizes and status codes.
 */

export interface ReadImage { src: string; alt: string; width: number; height: number }
export interface ReadDomProbe {
  canonical: string | null;
  images: ReadImage[];
  imageCount: number;
  mediaElementCount: number;
  textLength: number;
  paragraphTextLength: number;
  sample: string;
  structuralAuth: { hasPasswordInput: boolean; hasAuthForm: boolean; authModalBlocking: boolean };
  structuralUnavailable: { hasErrorStatusMeta: boolean; semanticGoneAttr: boolean; alertCount: number; articleTagCount: number; paragraphCount: number };
}

export const EMPTY_PROBE: ReadDomProbe = {
  canonical: null, images: [], imageCount: 0, mediaElementCount: 0, textLength: 0, paragraphTextLength: 0, sample: '',
  structuralAuth: { hasPasswordInput: false, hasAuthForm: false, authModalBlocking: false },
  structuralUnavailable: { hasErrorStatusMeta: false, semanticGoneAttr: false, alertCount: 0, articleTagCount: 0, paragraphCount: 0 }
};

/**
 * The structural probe, run once in the page. Visible means laid out with area, not hidden, not transparent. A
 * paragraph is a visible <p> outside any form with at least 20 characters. Tombstone markers are attribute values
 * (data-status / data-state) and status meta tags, the ways pages declare their own state to machines.
 */
export const READ_PROBE_SCRIPT = `(() => {
  const visible = el => { const r = el.getBoundingClientRect(); if (r.width <= 0 || r.height <= 0) return false; const s = getComputedStyle(el); return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.01; };
  const absolute = value => { try { return value ? new URL(value, location.href).href : null; } catch { return null; } };
  const link = document.querySelector('link[rel~="canonical" i][href]'), og = document.querySelector('meta[property="og:url" i][content]');
  const canonical = link ? absolute(link.getAttribute('href')) : og ? absolute(og.getAttribute('content')) : null;
  const imgs = [...document.images].filter(img => visible(img) && (img.naturalWidth >= 64 || img.width >= 64));
  const images = imgs.slice(0, 50).map(img => ({ src: String(img.currentSrc || img.src || '').slice(0, 2048), alt: String(img.alt || '').slice(0, 200), width: img.naturalWidth || img.width, height: img.naturalHeight || img.height }));
  const large = imgs.filter(img => img.width * img.height >= 40000).length;
  const mediaElementCount = [...document.querySelectorAll('video, canvas, audio')].filter(el => el.tagName === 'AUDIO' || visible(el)).length + large;
  const passwords = [...document.querySelectorAll('input[type="password" i]')].filter(visible);
  const authForms = [...document.querySelectorAll('form')].filter(form => visible(form) && form.querySelector('input[type="password" i], input[autocomplete~="current-password" i], input[autocomplete~="one-time-code" i]'));
  const covering = el => { for (let node = el; node && node !== document.body; node = node.parentElement) { const s = getComputedStyle(node); if (s.position === 'fixed' || s.position === 'sticky') { const r = node.getBoundingClientRect(); if (r.width * r.height >= innerWidth * innerHeight * 0.5) return true; } } return false; };
  const dialogs = [...document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]')].filter(visible);
  const authModalBlocking = dialogs.some(d => d.querySelector('input[type="password" i]')) || passwords.some(covering);
  const hasErrorStatusMeta = [...document.querySelectorAll('meta[name], meta[http-equiv]')].some(m => /^(prerender-status-code|status|http-status|render:status_code)$/i.test(m.getAttribute('name') || m.getAttribute('http-equiv') || '') && Number(m.getAttribute('content')) >= 400);
  const semanticGoneAttr = [...document.querySelectorAll('[data-status], [data-state]')].some(el => /^(deleted|removed|unavailable|gone|not[-_]?found|404|410)$/i.test(el.getAttribute('data-status') || el.getAttribute('data-state') || ''));
  const alertCount = [...document.querySelectorAll('[role="alert"], [role="status"]')].filter(visible).length;
  const paragraphs = [...document.querySelectorAll('p')].filter(p => !p.closest('form') && visible(p) && p.innerText.trim().length >= 20);
  const text = String(document.body ? document.body.innerText : '').trim();
  return {
    canonical, images, imageCount: imgs.length, mediaElementCount, textLength: text.length,
    paragraphTextLength: paragraphs.reduce((n, p) => n + p.innerText.trim().length, 0), sample: text.slice(0, 8000),
    structuralAuth: { hasPasswordInput: passwords.length > 0, hasAuthForm: authForms.length > 0, authModalBlocking },
    structuralUnavailable: { hasErrorStatusMeta, semanticGoneAttr, alertCount, articleTagCount: [...document.querySelectorAll('article')].filter(visible).length, paragraphCount: paragraphs.length }
  };
})()`;

export interface ReadSignals {
  final: string;
  httpStatus?: number;
  navFailure?: TypedNavFailure;
  challenge?: { kind: string; status: string };
  risk?: Pick<RiskAssessResult, 'state'>;
  content?: Pick<ContentScoreResult, 'quality' | 'allowAction'>;
  identity: IdentityVerdict;
  dom: ReadDomProbe;
}
export interface ReadVerdict { outcome: ReadOutcomeKind; challengeKind?: string; reason: string }

/** A challenge job that still stands between the agent and the page. */
const ACTIVE_CHALLENGE = new Set(['detected', 'ocr_running', 'ai_recovery_required', 'human_required', 'human_takeover']);
export const isActiveChallengeStatus = (status: string): boolean => ACTIVE_CHALLENGE.has(status);
/** Main text below which a page that asks for a password is the sign-in, not an article with a sign-in box. */
const GATED_TEXT = 240;

/** The first rule that holds, in the order of issue #13: network, challenge, login_wall, unavailable, identity, media, empty. */
export function classifyReadOutcome(signals: ReadSignals): ReadVerdict {
  const { dom, httpStatus: status, navFailure } = signals;
  const body = dom.structuralUnavailable, auth = dom.structuralAuth, text = dom.textLength;
  const articleBody = body.articleTagCount > 0 || body.paragraphCount >= 2;
  if (/^(?:chrome-error:|about:neterror)/.test(signals.final)) return { outcome: 'network', reason: 'the tab shows the browser\'s network error page' };
  if (navFailure && (navFailure.layer !== 'page' || text < 12)) return { outcome: 'network', reason: `the navigation failed at the ${navFailure.layer} layer (${navFailure.netError})` };
  if ((status === 502 || status === 503 || status === 504) && !articleBody) return { outcome: 'network', reason: `HTTP ${status} without an article body` };
  if (signals.challenge && ACTIVE_CHALLENGE.has(signals.challenge.status)) return { outcome: 'challenge', challengeKind: signals.challenge.kind, reason: `challenge ${signals.challenge.kind} is ${signals.challenge.status}` };
  // A page that carries a full article is not a block page, whatever the risk discriminator read in its text.
  const risk = signals.risk?.state;
  if ((risk === 'captcha' || risk === 'soft_block') && (text < 2000 || status === 429)) return { outcome: 'challenge', challengeKind: risk, reason: `discriminator.risk: ${risk}` };
  if (status === 401 || (status === 403 && auth.hasAuthForm)) return { outcome: 'login_wall', reason: `HTTP ${status}${auth.hasAuthForm ? ' with a sign-in form' : ''}` };
  if (auth.authModalBlocking || (auth.hasPasswordInput && dom.paragraphTextLength < GATED_TEXT)) return { outcome: 'login_wall', reason: auth.authModalBlocking ? 'a sign-in dialog covers the page' : 'a password field gates the page' };
  if (status === 404 || status === 410 || status === 451) return { outcome: 'unavailable', reason: `HTTP ${status}` };
  const lowContent = !signals.content || !signals.content.allowAction || signals.content.quality < 0.5;
  if (lowContent && !articleBody && !signals.identity.match && text < GATED_TEXT && pendingJsRedirect(signals.final)) {
    return { outcome: 'challenge', challengeKind: 'javascript', reason: 'a JavaScript verification redirect has no readable item yet' };
  }
  const tombstone = body.semanticGoneAttr || body.hasErrorStatusMeta || (body.alertCount > 0 && lowContent);
  if (tombstone && body.articleTagCount === 0 && body.paragraphCount === 0 && text < 200) return { outcome: 'unavailable', reason: body.semanticGoneAttr ? 'the page marks itself deleted or unavailable' : body.hasErrorStatusMeta ? 'a status meta tag reports an error' : 'only a short notice is shown' };
  if (!signals.identity.match) return { outcome: 'identity_mismatch', reason: signals.identity.reason ?? 'the page is not the item the request named' };
  if (text < 40 && (dom.imageCount > 0 || dom.mediaElementCount > 0)) return { outcome: 'media_only', reason: `${dom.imageCount} image(s), ${dom.mediaElementCount} media element(s), ${text} characters of text` };
  if (text < 12 && dom.imageCount === 0 && dom.mediaElementCount === 0) return { outcome: 'empty', reason: 'no text and no media' };
  return { outcome: 'content', reason: 'readable content' };
}
