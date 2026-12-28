import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import { CircuitBreaker } from '../src/ecosystem/CircuitBreaker.js';
import { runtimeDriver, type RecipeGuard } from '../src/ecosystem/recipes/runtimeDriver.js';
import { AutomationRunner } from '../src/ecosystem/runner.js';
import type { WaymarkError } from '../src/errors.js';
import { removeDir } from './fixtures/removeDir.js';

// #139 and #94 on the real browser: a list is read from the rendered page's state or from the page's own response,
// with no code from the recipe and no request of Waymark's own; a recipe's act passes the one runner's guardrails.
// Every request is answered here: no real site is contacted.

const BILI = [1, 2, 3].map(i => ({ bvid: `BV${i}`, mid: 100, title: `work ${i}`, pubdate: 1766102400 - i * 86400, play: 1000 + i }));
const AWEME = [1, 2].map(i => ({ aweme_id: String(i), desc: `clip ${i}`, create_time: 1766102400, statistics: { digg_count: i } }));
const PAGES: Record<string, { type: string; body: string }> = {
  'https://search.bilibili.com/video': { type: 'text/html', body: `<title>search</title><p>results</p><script>setTimeout(() => { window.__pinia = { searchTypeResponse: { searchTypeResponse: { result: ${JSON.stringify(BILI)} } } }; }, 300)</script>` },
  'https://www.douyin.com/user/MS4w0': { type: 'text/html', body: `<title>creator</title><script>fetch('/aweme/v1/web/aweme/post/?sec_user_id=MS4w0&count=18').then(r => r.json())</script>` },
  'https://www.douyin.com/aweme/v1/web/aweme/post/': { type: 'application/json', body: JSON.stringify({ status_code: 0, aweme_list: AWEME }) },
  'https://www.douyin.com/user/blocked': { type: 'text/html', body: '<title>验证码</title><div id="captcha_container">slide</div>' },
  'https://studio.example/form': { type: 'text/html', body: '<title>form</title><label>Title <input id="title"></label>' }
};

async function lab(t: test.TestContext, guard?: RecipeGuard) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-listread-'));
  const config = { ...loadConfig('server', { quiet: true }) };
  Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), restoreWorkspace: false });
  config.browser.ambientMouse.enabled = false;
  Object.assign(config.audit, { directory: join(dir, 'audit'), captureScreenshots: false });
  Object.assign(config.challenge, { ocrPrewarm: 'off', maxOcrAttempts: 0 });
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), createLocalCapabilities(config));
  t.after(async () => { await runtime.close(); await removeDir(dir); });
  const page = await runtimeDriver(runtime, guard).open('default') as Awaited<ReturnType<ReturnType<typeof runtimeDriver>['open']>> & { id: number };
  const asked: string[] = [], elsewhere: string[] = [];
  await (await runtime.getPage(page.id)).context().route('**/*', async route => {
    const url = new URL(route.request().url()), key = url.origin + url.pathname, found = PAGES[key];
    if (!found) { elsewhere.push(route.request().url()); await route.abort(); return; }
    asked.push(route.request().url());
    await route.fulfill({ status: 200, contentType: found.type, body: found.body });
  });
  return { runtime, page, asked, elsewhere };
}

test('a list is read from the page\'s state and from its own response, bounded, and a refusal on the page is seen', async t => {
  const { page, asked, elsewhere } = await lab(t);
  const state = await page.readRows('https://search.bilibili.com/video?keyword=x&order=pubdate', { state: '__pinia.searchTypeResponse.searchTypeResponse.result' }, { timeoutMs: 15_000, max: 2 });
  assert.deepEqual(state.rows.map(row => (row as { bvid: string }).bvid), ['BV1', 'BV2'], 'rendered state, at most max rows');
  const own = await page.readRows('https://www.douyin.com/user/MS4w0', { response: '/aweme/v1/web/aweme/post/', path: 'aweme_list' }, { timeoutMs: 15_000, max: 50 });
  assert.deepEqual(own.rows.map(row => (row as { aweme_id: string }).aweme_id), ['1', '2'], 'the page\'s own response while it loads');
  assert.equal(asked.filter(url => url.includes('/aweme/v1/web/aweme/post/')).length, 1, 'the page asked once; Waymark asked nothing itself');
  const refused = await page.readRows('https://www.douyin.com/user/blocked', { response: '/aweme/v1/web/aweme/post/', path: 'aweme_list' }, { timeoutMs: 2_000, max: 50, selectors: ['#captcha_container'] });
  assert.deepEqual([refused.rows.length, refused.matched], [0, ['#captcha_container']]);
  await assert.rejects(page.readRows('https://search.bilibili.com/video', { state: 'window["x"]; fetch("/")' }, { timeoutMs: 1_000, max: 5 }), /no path into the page's state/);
  assert.deepEqual(elsewhere.filter(url => !url.endsWith('/favicon.ico')), [], 'nothing went anywhere else');
});

test('a recipe\'s act passes the one runner\'s guardrails: a blocked write is not done', async t => {
  const writes: Array<{ profile: string; kind: string; content?: unknown }> = [];
  let block = true;
  const guard: RecipeGuard = {
    guardWrite: async (profile, act) => { writes.push({ profile, kind: act.kind, ...(act.content ? { content: act.content } : {}) }); if (block) throw new Error('blocked: test'); },
    guardAfter: async () => undefined
  };
  const { runtime, page } = await lab(t, guard);
  await page.navigate('https://studio.example/form', 15_000);
  await assert.rejects(page.act('fill', { selector: '#title' }, 'Coast', 30_000, true), /blocked: test/);
  const input = (await runtime.getPage(page.id)).locator('#title');
  assert.equal(await input.inputValue(), '', 'the gate said no, so nothing was typed');
  block = false;
  await page.act('fill', { selector: '#title' }, 'Coast', 30_000);
  assert.equal(await input.inputValue(), 'Coast');
  assert.deepEqual(writes, [{ profile: 'default', kind: 'fill', content: { text: 'Coast', field: '#title' } }, { profile: 'default', kind: 'fill' }], 'only a text that the recipe calls one is shown to the guard');
});

test('#278: what goes into the fields of a form is typed as given, and only a text for readers is judged', { timeout: 120_000 }, async t => {
  const guard: { now?: RecipeGuard } = {}, late: RecipeGuard = { guardWrite: (...args) => guard.now!.guardWrite(...args), guardAfter: (...args) => guard.now!.guardAfter(...args) };
  const { runtime, page } = await lab(t, late), judged: string[] = [];
  const slot = runtime.slotProvider.bind(runtime);
  runtime.slotProvider = ((name: string) => name !== 'discriminator.content' ? slot(name as never)
    : { invoke: (input: { text: string }) => { judged.push(input.text); return (slot('discriminator.content' as never) as { invoke: (input: unknown) => unknown }).invoke(input); } }) as never;
  guard.now = new AutomationRunner(runtime, { list: () => [] } as never, new CircuitBreaker(runtime.audit));
  await page.navigate('https://studio.example/form', 15_000);
  const input = (await runtime.getPage(page.id)).locator('#title'), way = { role: 'textbox', name: 'Title' };
  for (const value of ['701.5', '2026-12-25', '好', '7', '']) {
    await page.act('fill', way, value, 30_000);
    assert.equal(await input.inputValue(), value);
  }
  assert.deepEqual(judged, [], 'a password or a phone number is nobody\'s business but the site\'s');
  await page.act('fill', way, '谢谢', 30_000, true);
  assert.equal(await input.inputValue(), '谢谢', 'how short a text may be is for the form of the recipe to say');
  await assert.rejects(page.act('fill', way, "Delve into this tapestry in today's fast-paced world #a #b #c #d #e", 30_000, true), (error: WaymarkError) => {
    assert.deepEqual([error.code, error.data.reason, error.data.field], ['ACTION_DENIED', 'CONTENT_REFUSED', 'Title']);
    assert.match(error.message, /The text for "Title" was not entered; the content check has something against it: ai-slop markers/);
    return /^Change the text for "Title"/.test(String(error.data.next)) && !/again to continue/.test(String(error.data.next));
  });
  assert.equal(await input.inputValue(), '谢谢', 'nothing was typed');
  assert.equal(judged.length, 2);
});

test('the one runner\'s guard counts a recipe\'s writes, keeps the hourly cap and refuses while the breaker is open', async t => {
  const { runtime } = await lab(t);
  const breaker = new CircuitBreaker(runtime.audit);
  const runner = new AutomationRunner(runtime, {} as never, breaker);
  await runner.guardWrite('studio', { kind: 'click', url: 'https://studio.example/form' }, { maxWritesPerHour: 2 });
  await runner.guardWrite('studio', { kind: 'click', url: 'https://studio.example/form' }, { maxWritesPerHour: 2 });
  assert.equal(breaker.canWrite('studio').writesLastHour, 2);
  await assert.rejects(runner.guardWrite('studio', { kind: 'click' }, { maxWritesPerHour: 2 }), (error: WaymarkError) => error.code === 'ACTION_DENIED' && error.data?.reason === 'WRITE_GUARDRAIL');
  breaker.trip('other', 'Risk state captcha on other', ['captcha']);
  await assert.rejects(runner.guardWrite('other', { kind: 'click' }), /Nothing more was done on other/);
});
