import type { Page } from 'playwright-core';
import { timeLeft } from '../core/deadline.js';
import { DEEP_DOM_SOURCE, DEEP_TEXT_SOURCE } from './perception/deepDom.js';
import { evalInIsolatedWorld } from './perception/isolatedTarget.js';
import { bounded } from './runtimeHelpers.js';

export interface ExpectSpec {
  url?: string;
  title?: string;
  text?: string;
  noText?: string;
  selector?: string;
  opened?: boolean;
  timeoutMs?: number;
}

export interface ExpectCheckResult {
  kind: string;
  passed: boolean;
  actual?: string;
}

export interface ExpectReport {
  passed: boolean;
  waitedMs: number;
  checks: ExpectCheckResult[];
  context?: { url: string; title: string };
  /** The screen it was checked on, for a step that does nothing else. */
  view?: { width: number; height: number; pointer: 'fine' | 'coarse' };
}

function regexOrContains(actual: string, expected: string): boolean {
  const m = /^\/(.+)\/([a-z]*)$/.exec(expected);
  if (m) {
    try { return new RegExp(m[1], m[2].replace(/[gy]/g, '')).test(actual); } catch { return false; }
  }
  return actual.toLowerCase().includes(expected.toLowerCase());
}

async function runChecksOnce(page: Page, spec: ExpectSpec, openedCount: number): Promise<ExpectCheckResult[]> {
  const checks: ExpectCheckResult[] = [];
  const { result: snap } = await evalInIsolatedWorld<{ url: string; title: string; text: string; selectorOk: boolean }>(
    page,
    undefined,
    `(() => {
      ${DEEP_DOM_SOURCE}
      ${DEEP_TEXT_SOURCE}
      const sel = ${JSON.stringify(spec.selector ?? null)};
      const shows = el => {
        if (!el) return false;
        const st = getComputedStyle(el), r = el.getBoundingClientRect();
        return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0 && r.height > 0;
      };
      // As in a target query, a selector is matched within the document and within each open shadow root (#164).
      const selectorOk = Boolean(sel) && openRoots(document).some(root => shows(root.querySelector(sel)));
      return {
        url: String(location.href || ''),
        title: String(document.title || ''),
        text: document.body ? deepText(document.body) : '',
        selectorOk
      };
    })()`
  );
  if (spec.url !== undefined) checks.push({ kind: 'url', passed: regexOrContains(snap.url, spec.url), actual: snap.url });
  if (spec.title !== undefined) checks.push({ kind: 'title', passed: regexOrContains(snap.title, spec.title), actual: snap.title });
  if (spec.text !== undefined) checks.push({ kind: 'text', passed: snap.text.toLowerCase().includes(spec.text.toLowerCase()) });
  if (spec.noText !== undefined) checks.push({ kind: 'noText', passed: !snap.text.toLowerCase().includes(spec.noText.toLowerCase()) });
  if (spec.selector !== undefined) checks.push({ kind: 'selector', passed: snap.selectorOk });
  if (spec.opened !== undefined) checks.push({ kind: 'opened', passed: spec.opened ? openedCount > 0 : openedCount === 0, actual: String(openedCount) });
  return checks;
}

/** How long a check goes on when nobody says otherwise. */
export const EXPECT_MS = 3000;
/** What one look may take although the time is up: a check without any time is still made once. */
const LAST_LOOK_MS = 500;

export async function evaluateExpect(page: Page, spec: ExpectSpec, openedCount = 0): Promise<ExpectReport> {
  const started = Date.now();
  const budget = Math.max(0, Math.min(Number(spec.timeoutMs ?? EXPECT_MS), timeLeft()));
  let lastChecks: ExpectCheckResult[] = [];
  for (;;) {
    // A page that does not answer is a check that did not pass, and not a reason to go past the time (#284).
    lastChecks = await bounded(runChecksOnce(page, spec, openedCount), Math.max(LAST_LOOK_MS, budget - (Date.now() - started))).catch(() => [{ kind: 'page', passed: false }]);
    if (lastChecks.every(c => c.passed)) {
      return { passed: true, waitedMs: Date.now() - started, checks: lastChecks };
    }
    if (Date.now() - started >= budget) break;
    await new Promise(r => setTimeout(r, 100));
  }
  const url = page.url();
  const title = await bounded(page.title(), LAST_LOOK_MS).catch(() => '');
  return { passed: false, waitedMs: Date.now() - started, checks: lastChecks, context: { url, title } };
}

/** What a step that does not act expects: an address that was opened, a wait, a look at the page. */
export async function expectOn(page: Page, spec: ExpectSpec): Promise<ExpectReport> {
  const report = await evaluateExpect(page, spec);
  const view = await bounded(evalInIsolatedWorld<ExpectReport['view']>(page, undefined, `({ width: innerWidth, height: innerHeight, pointer: matchMedia('(pointer: coarse)').matches ? 'coarse' : 'fine' })`), LAST_LOOK_MS).catch(() => undefined);
  return { ...report, ...(view?.result ? { view: view.result } : {}) };
}
