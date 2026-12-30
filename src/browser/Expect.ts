import type { Page } from 'playwright-core';
import { timeLeft } from '../core/deadline.js';
import { evalInIsolatedWorld } from './perception/isolatedTarget.js';
import { holds, LAST_LOOK_MS, looksAt } from './perception/onShow.js';
import { framesNote } from './perception/shownFrames.js';
import { bounded, grepMatcher } from './runtimeHelpers.js';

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

const placeMatchers = ({ url, title }: ExpectSpec) => ({ url: url === undefined ? undefined : grepMatcher(url, 'expect.url'), title: title === undefined ? undefined : grepMatcher(title, 'expect.title') });
/** A pattern that is none is refused before anything is sent. Afterwards it would look like an act that did not work. */
export function checkExpect(spec: ExpectSpec | undefined): void { if (spec) placeMatchers(spec); }

/** Tabs opened so far, asked at every look: a page may ask its server first and open the tab with the answer. */
export type OpenedSoFar = () => number | Promise<number>;

async function runChecksOnce(page: Page, spec: ExpectSpec, opened: OpenedSoFar, withinMs: number): Promise<ExpectCheckResult[]> {
  const { text, noText, selector } = spec, place = placeMatchers(spec), checks: ExpectCheckResult[] = [];
  const settled: Parameters<typeof looksAt>[2] = main => (text === undefined || holds(main, text)) && (noText === undefined || holds(main, noText)) && (selector === undefined || main[0].found || main[0].wrongSelector);
  const { looks, silent } = await looksAt(page, selector, settled, withinMs), [{ url, title, wrongSelector }] = looks;
  // What was not found may be in a frame that said nothing.
  const unknown = silent.length ? { actual: framesNote(silent) } : {}, found = looks.some(look => look.found);
  if (place.url) checks.push({ kind: 'url', passed: place.url(url), actual: url });
  if (place.title) checks.push({ kind: 'title', passed: place.title(title), actual: title });
  if (text !== undefined) checks.push({ kind: 'text', passed: holds(looks, text), ...(holds(looks, text) ? {} : unknown) });
  if (noText !== undefined) checks.push({ kind: 'noText', passed: !holds(looks, noText) && !silent.length, ...(holds(looks, noText) ? {} : unknown) });
  if (selector !== undefined) checks.push({ kind: 'selector', passed: found, ...(wrongSelector ? { actual: `${JSON.stringify(selector)} is not a CSS selector` } : found ? {} : unknown) });
  if (spec.opened !== undefined) { const count = await opened(); checks.push({ kind: 'opened', passed: spec.opened ? count > 0 : count === 0, actual: String(count) }); }
  return checks;
}

/** How long a check goes on when nobody says otherwise. */
export const EXPECT_MS = 3000;

export async function evaluateExpect(page: Page, spec: ExpectSpec, opened: OpenedSoFar = () => 0): Promise<ExpectReport> {
  const started = Date.now();
  const budget = Math.max(0, Math.min(Number(spec.timeoutMs ?? EXPECT_MS), timeLeft()));
  let lastChecks: ExpectCheckResult[] = [];
  for (;;) {
    // A page that does not answer is a check that did not pass, and not a reason to go past the time (#284).
    const within = Math.max(LAST_LOOK_MS, budget - (Date.now() - started));
    lastChecks = await bounded(runChecksOnce(page, spec, opened, within), within).catch(() => [{ kind: 'page', passed: false }]);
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
