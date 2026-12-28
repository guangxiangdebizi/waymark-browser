import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { insightsHtml } from '../src/web/insights.js';
import { consoleLoad, serveConsole } from './fixtures/consoleLoad.js';

const labels = ['Codex', 'Claude Code', 'Cursor', 'Gemini', 'Qwen Code', 'Cherry Studio', 'Zed', 'JetBrains', 'VS Code'];
function report(agent: string, days: number) {
  const agents = labels.map((label, i) => ({ label, agent: 'a' + i, calls: 9 - i, identity: {}, sessions: 1, actions: 8 - i, successRate: 100, tokensPerSession: 100 }))
    .filter(a => !agent || a.agent === agent && (agent !== 'a0' || days !== 1));
  const calls = agents.reduce((n, a) => n + a.calls, 0), actions = agents.reduce((n, a) => n + a.actions, 0);
  const values = { calls, actions, sessions: agents.length, agents: agents.length, tabs: agents.length, failures: 0,
    successRate: actions ? 100 : 0, tokensSavedBatch: 12 * calls, tokensBrowserIo: 100 * agents.length, tokensReported: 0 };
  return {
    metrics: Object.entries(values).map(([id, value]) => ({ id, value })), agents,
    range: { days, from: '2026-12-01T00:00:00Z', to: '2026-12-08T00:00:00Z' },
    daily: [{ day: '2026-12-07', calls, actions, agents: Object.fromEntries(agents.map(a => [a.agent, a.calls])) }],
    tools: [], sites: [], recommendations: [], assumptions: {}, repetition: { urls: [], sequences: [] },
    failures: { byCategory: [], recent: [] }, heatmap: Array.from({ length: 7 }, () => Array(24).fill(0))
  };
}

test('the console and full screen keep totals, filters and drill-downs on the same report', async t => {
  const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') });
  t.after(() => browser.close());
  for (const phone of [false, true]) await t.test(phone ? 'phone' : 'desktop', async t => {
    const page = await browser.newPage({ viewport: { width: phone ? 390 : 1440, height: 900 }, hasTouch: phone, isMobile: phone });
    t.after(() => page.close());
    await serveConsole(page, consoleLoad(1));
    await page.route('**/legacy/insights?*', route => route.fulfill({ contentType: 'text/html', body: insightsHtml('en') }));
    const slow = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
    await page.route('**/api/insights?*', async route => {
      const q = new URL(route.request().url()).searchParams;
      if (q.get('days') === '30') { started.resolve(); await slow.promise; }
      return route.fulfill({ json: report(q.get('agent') ?? '', Number(q.get('days'))) });
    });
    await page.goto('http://waymark.test/home#/');
    await page.locator('.hm-row').first().waitFor();
    await page.goto('http://waymark.test/home#/insights');
    const kpi = page.locator('.ins-kpi .v'), agent = page.locator('#ins-agent');
    assert.equal(await kpi.first().innerText(), '45');
    const hit = page.locator('#ins-trend .hit');
    if (phone) await hit.tap(); else await hit.hover();
    assert.deepEqual(await page.locator('.viz-tip .row.total b').allTextContents(), ['45']);
    await page.locator('#ins-legend [data-agent="a0"]').click();
    await page.waitForFunction('document.querySelector("#ins-agent")?.value === "a0" && document.querySelector(".ins-kpi .v")?.textContent === "9"');
    assert.equal(await page.locator('#view .saved').count(), 0, 'no 812,000-token global summary');
    assert.equal(await kpi.last().innerText(), '108');
    await page.locator('[aria-controls="ins-savings"]').click();
    assert.equal(await page.evaluate('document.activeElement.id'), 'ins-savings');
    assert.equal(await page.locator('.viz-tip:visible').count(), 0);
    const link = new URL((await page.locator('.ins-head a').first().getAttribute('href'))!, page.url());
    assert.deepEqual([link.searchParams.get('agent'), link.searchParams.get('days')], ['a0', '7']);
    assert.equal(await page.evaluate('document.documentElement.scrollWidth > innerWidth'), false);
    await page.locator('#ins-range [data-days="30"]').click();
    await started.promise;
    assert.ok(await page.locator('#ins-export').isDisabled());
    await page.locator('#ins-range [data-days="1"]').click();
    const empty = page.locator('#ins-report .empty');
    await empty.waitFor();
    const response = page.waitForResponse(r => r.url().includes('insights?days=30'));
    slow.resolve();
    await (await response).finished();
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.ok(await empty.isVisible(), 'a late result did not replace the newer period');
    await page.locator('#ins-clear').click();
    await page.waitForFunction('document.querySelector(".ins-kpi .v")?.textContent === "45"');
    assert.equal(await agent.inputValue(), '');
    await agent.selectOption('a8');
    await page.waitForFunction('document.querySelector(".ins-kpi .v")?.textContent === "1"');
    assert.equal(await page.locator('.ins-hero .ring').count(), 0);
    await page.goto(link.href);
    await page.locator('.hero .card').first().waitFor();
    assert.equal(await page.locator('#agent').inputValue(), 'a0');
    assert.equal(await page.evaluate('document.documentElement.scrollWidth > innerWidth'), false);
  });
});
