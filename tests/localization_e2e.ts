import { loadConfig } from '../src/config.js';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Page } from 'playwright-core';
import { createTranslator, languageCodes } from '../src/i18n.js';
import { startWaymark } from '../src/app/start.js';
import { removeDir } from './fixtures/removeDir.js';

const directory = mkdtempSync(join(tmpdir(), 'waymark-languages-'));
const output = resolve('.research/readme-en');
mkdirSync(output, { recursive: true });
const fixture = createServer((req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(readFileSync('tests/fixtures/basic.html', 'utf8'));
});
await new Promise<void>(done => fixture.listen(0, '127.0.0.1', done));
const fixturePort = (fixture.address() as { port: number }).port;
const probe = createServer();
await new Promise<void>(done => probe.listen(0, '127.0.0.1', done));
const port = (probe.address() as { port: number }).port;
await new Promise<void>(done => probe.close(() => done()));
const config = loadConfig('desktop', { form: './config/electron.json', quiet: true });
config.server.port = port;
config.settingsFile = join(directory, 'settings.json');
config.taskDirectory = join(directory, 'tasks');
config.uiLanguage = 'en';
config.browser.userDataDir = join(directory, 'profile');
config.audit.directory = join(directory, 'audit');
config.challenge.pythonCommand = process.platform === 'win32' ? 'python' : 'python3';
config.challenge.ocrPrewarm = 'off';
const configFile = join(directory, 'config.json');
writeFileSync(configFile, JSON.stringify(config));
process.env.WAYMARK_CONFIG = configFile;
const base = `http://127.0.0.1:${port}`;
const post = async (path: string, body: unknown) => fetch(base + path, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
});
let app = await startWaymark();
const errors: string[] = [];
function trackErrors() {
  app.electronApp.context().on('page', page => page.on('pageerror', error => errors.push(error.message)));
  for (const page of app.electronApp.context().pages()) page.on('pageerror', error => errors.push(error.message));
}
async function shot(page: Page, name: string) {
  const session = await page.context().newCDPSession(page);
  try {
    const { data } = await session.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    writeFileSync(join(output, name), Buffer.from(data, 'base64'));
  } finally { await session.detach(); }
}
trackErrors();
try {
  let shell = await app.electronApp.firstWindow();
  await shell.waitForFunction(() => document.getElementById('mcp-state')?.textContent?.includes('MCP online'));
  async function openConsole(route: string) {
    await shell.evaluate(route => (window as any).agentShell.openConsole(route), route);
    const console = app.electronApp.context().pages().find(page => page.url().startsWith(base + '/home'));
    assert.ok(console);
    return console;
  }
  let home = await openConsole('settings?section=appearance');
  async function selectLanguage(locale: string) {
    await home.locator('#language').selectOption(locale);
    await home.waitForFunction(locale => document.documentElement.lang === locale && (document.getElementById('language') as HTMLSelectElement)?.value === locale, locale);
    await shell.waitForFunction(locale => document.documentElement.lang === locale, locale);
    assert.equal(JSON.parse(readFileSync(config.settingsFile, 'utf8')).uiLanguage, locale);
  }
  assert.equal((await fetch(base + '/audit', { redirect: 'manual' })).headers.get('location'), '/home#/history');
  const auditTab = await app.runtime.tabs('new', undefined, base + '/legacy/audit') as { id: number };
  const audit = await app.runtime.getPage(auditTab.id);
  for (const locale of languageCodes) {
    // Selecting the already active locale does not fire a change event.
    if (await home.locator('#language').inputValue() === locale) {
      assert.equal(await home.locator('html').getAttribute('lang'), locale);
      assert.equal(await shell.locator('html').getAttribute('lang'), locale);
    } else await selectLanguage(locale);
    const translator = createTranslator(locale);
    assert.equal(await home.locator('#language').getAttribute('aria-label'), translator.t('\u8bed\u8a00'));
    await shell.waitForFunction(text => document.getElementById('mcp-state')?.textContent?.startsWith(text), translator.t('MCP \u5728\u7ebf \u00b7 {0}', ['']).trim());
    await audit.reload();
    assert.equal(await audit.locator('html').getAttribute('lang'), locale);
    assert.equal(await audit.locator('header .title b').textContent(), translator.t('\u6eaf\u6e90\u8bb0\u5f55'));
    console.log(`UI LANGUAGE PASS: ${locale}`);
  }
  const invalid = await post('/api/settings', { uiLanguage: 'unsupported' });
  assert.equal(invalid.status, 400);
  assert.equal(JSON.parse(readFileSync(config.settingsFile, 'utf8')).uiLanguage, 'pt');

  await selectLanguage('zh-CN');
  await app.runtime.close();
  await app.closed;
  app = await startWaymark();
  trackErrors();
  shell = await app.electronApp.firstWindow();
  await shell.waitForFunction(() => document.documentElement.lang === 'zh-CN' && document.getElementById('mcp-state')?.textContent?.includes('MCP \u5728\u7ebf'));
  home = await openConsole('settings?section=appearance');
  await home.waitForFunction(() => document.documentElement.lang === 'zh-CN' && (document.getElementById('language') as HTMLSelectElement)?.value === 'zh-CN');
  assert.equal(app.config.uiLanguage, 'zh-CN');
  console.log('LANGUAGE PERSISTENCE PASS: full app restart');
  await selectLanguage('en');
  await shot(home, 'models.png');
  home = await openConsole('');
  await home.locator('.hm .wl-top').waitFor();

  app.runtime.audit.setSession('README demo');
  const demo = await app.runtime.tabs('new', undefined, `http://127.0.0.1:${fixturePort}/`) as { id: number };
  const snapshot = await app.runtime.snapshot(demo.id);
  const refs = Object.values(snapshot.refs);
  const input = refs.find(ref => ref.name === 'Search value')!;
  const button = refs.find(ref => ref.name === 'Run search')!;
  await app.runtime.act({ page: demo.id, kind: 'fill', fields: [{ ref: input.ref, value: 'Waymark' }] });
  await app.runtime.act({ page: demo.id, kind: 'click', ref: button.ref });
  const read = await app.runtime.read(demo.id);
  assert.ok(read.text.includes('hello Waymark'));
  await app.runtime.tabs('close', demo.id);
  await shot(home, 'main.png');

  const auditPage = await app.runtime.tabs('new', undefined, base + '/legacy/audit') as { id: number };
  const page = await app.runtime.getPage(auditPage.id);
  await page.locator('#events .row').first().waitFor();
  await shot(page, 'audit.png');
  console.log('LIVE LOCALIZED ACTIONS PASS: fill, click, read, and legacy audit');
  for (const width of [320, 768, 1024, 1440]) {
    for (const surface of [page, home]) {
      await surface.setViewportSize({ width, height: 900 });
      const overflow = await surface.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
      assert.equal(overflow, false, `${surface.url()} overflows at ${width}px`);
    }
  }
  assert.deepEqual(errors, [], 'renderer JavaScript errors');
  console.log('LOCALIZATION E2E PASS: eight languages, persistence, invalid locale, live actions, English screenshots');
} finally {
  await app.runtime.close();
  await app.closed;
  await new Promise<void>(done => fixture.close(() => done()));
  removeDir(directory);
}
