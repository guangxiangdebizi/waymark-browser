import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { createCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker, FACTS, type PageFacts } from '../src/challenge/ChallengeBroker.js';
import { detectInFrames, detectWidgetOnTarget } from '../src/challenge/widgetDetector.js';
import { loadConfig } from '../src/config.js';

const otp = '<article>A public article visible without an account.</article><form role="dialog"><input type="tel" placeholder="&#35831;&#36755;&#20837;&#39564;&#35777;&#30721;"><button>Login</button></form>';
const frame = '<iframe width="300" height="200" src="/captcha/ui"></iframe>';
const slider = '<div role="slider" style="width:40px;height:40px">Test</div>';

test('#50: passive frames do not create help jobs; visible controls still require handoff', async t => {
  const site = createServer((req, res) => {
    const routes: Record<string, string> = {
      '/': otp + '<iframe width="0" height="0" src="/nocaptcha/sdk"></iframe>',
      '/nocaptcha/sdk': '',
      '/captcha/ui': slider,
      '/outer': frame,
      '/nested': otp + '<iframe style="opacity:0" src="/outer"></iframe>',
      '/clipped': otp + '<div style="overflow:hidden;height:0">' + frame + '</div>',
      '/offscreen': otp + '<div style="position:absolute;left:-600px">' + frame + '</div>',
      '/invisible': otp + '<div style="visibility:hidden">' + frame + '</div>',
      '/transparent': otp + '<div style="opacity:0">' + frame + '</div>',
      '/passive': otp + '<iframe src="/nocaptcha/sdk"></iframe>',
      '/mixed': otp + '<form><img width="100" height="40" alt="captcha"></form>'
    };
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', connection: 'close' });
    res.end('<!doctype html><title>Example</title>' + (routes[req.url ?? ''] ?? ''));
  });
  await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
  t.after(() => { site.closeAllConnections(); site.close(); });
  const base = 'http://127.0.0.1:' + (site.address() as { port: number }).port;
  const root = mkdtempSync(join(tmpdir(), 'wm-visible-'));
  const config = loadConfig('server', { quiet: true });
  Object.assign(config.browser, { headless: true, userDataDir: join(root, 'profile'), settleMs: 60, restoreWorkspace: false });
  Object.assign(config.audit, { directory: join(root, 'audit'), captureScreenshots: false });
  Object.assign(config.challenge, { ocrPrewarm: 'off', maxOcrAttempts: 0, maxAiAttempts: 0 });
  const caps = await createCapabilities(config);
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), caps);
  t.after(async () => { await runtime.close(); await caps.close(); });
  const broker = new ChallengeBroker(runtime, config, caps);
  let id: number | undefined;
  for (const path of ['/', '/nested', '/clipped', '/offscreen', '/invisible', '/transparent', '/passive']) {
    const result = await runtime.read(id, undefined, 'text', { url: base + path, newTab: !id });
    id = result.pageId;
    assert.equal(result.outcome, 'content', path);
    const page = await runtime.getPage(id);
    const facts = await page.evaluate(FACTS) as PageFacts;
    assert.equal(facts.knownFrame, path === '/passive', path);
    assert.equal(facts.field, false, path);
    assert.equal(await page.locator('[data-agent-challenge-input]').count(), 0, path);
    assert.equal(await broker.onSettled(id), null, path);
    assert.equal(broker.list().length, 0, path);
  }
  const page = await runtime.getPage(id!);
  await page.goto(base + '/mixed');
  assert.equal((await page.evaluate(FACTS) as PageFacts).field, false);
  assert.equal(await detectWidgetOnTarget(page), null);
  assert.equal(await page.locator('[data-agent-challenge-input]').count(), 0);
  await page.goto(base + '/nested');
  await page.locator('iframe').evaluate(el => { el.style.opacity = '1'; });
  const active = await broker.onSettled(id!);
  assert.equal(active?.kind, 'slider');
  assert.equal(active?.status, 'human_required');
  assert.equal(broker.list().length, 1);
  assert.equal((await runtime.read(id!)).outcome, 'challenge');
});

test('#50: cross-origin frame evaluation respects the whole embedding chain', async t => {
  const browser = await chromium.launch({ executablePath: resolveBrowserExecutable('auto'), headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('**/*', route => {
    const path = new URL(route.request().url()).pathname;
    const body = path === '/' ? otp + '<iframe style="opacity:0" src="https://outer.example.test/wrapper"></iframe>'
      : path === '/wrapper' ? '<iframe src="https://captcha.example.org/check"></iframe>' : slider;
    return route.fulfill({ contentType: 'text/html', body });
  });
  await page.goto('https://app.example.test/');
  assert.equal(page.frames().length, 3);
  const scan = () => detectInFrames(page, f => f.evaluate(FACTS) as Promise<PageFacts>, false);
  assert.equal(await scan(), null);
  await page.locator('iframe').evaluate(el => { el.style.opacity = '1'; });
  const leaf = page.frames().find(f => f.url().endsWith('/check'))!;
  await leaf.getByRole('slider').waitFor({ state: 'visible' });
  assert.equal((await scan())?.kind, 'slider');
  await leaf.setContent('<input type="checkbox">');
  await leaf.getByRole('checkbox').waitFor({ state: 'visible' });
  assert.equal((await scan())?.kind, 'interactive');
  await page.locator('iframe').evaluate(el => { el.hidden = true; });
  assert.equal(await scan(), null);
});
