import type { Page } from 'playwright-core';
import { evalInIsolatedWorld } from './perception/isolatedTarget.js';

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
      const sel = ${JSON.stringify(spec.selector ?? null)};
      const el = sel ? document.querySelector(sel) : null;
      const st = el ? getComputedStyle(el) : null;
      const r = el ? el.getBoundingClientRect() : null;
      const selectorOk = Boolean(el && st && st.display !== 'none' && st.visibility !== 'hidden' && r && r.width > 0 && r.height > 0);
      return {
        url: String(location.href || ''),
        title: String(document.title || ''),
        text: String(document.body && document.body.innerText ? document.body.innerText : ''),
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

export async function evaluateExpect(page: Page, spec: ExpectSpec, openedCount = 0): Promise<ExpectReport> {
  const started = Date.now();
  const budget = Math.max(0, Math.min(30000, Number(spec.timeoutMs ?? 3000)));
  let lastChecks: ExpectCheckResult[] = [];
  for (;;) {
    lastChecks = await runChecksOnce(page, spec, openedCount).catch(() => [{ kind: 'page', passed: false }]);
    if (lastChecks.every(c => c.passed)) {
      return { passed: true, waitedMs: Date.now() - started, checks: lastChecks };
    }
    if (Date.now() - started >= budget) break;
    await new Promise(r => setTimeout(r, 100));
  }
  const url = page.url();
  const title = await page.title().catch(() => '');
  return { passed: false, waitedMs: Date.now() - started, checks: lastChecks, context: { url, title } };
}
