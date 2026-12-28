import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium, type Page } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { importOptions, installLink, setupConfig } from '../src/tasks/clientSetup.js';
import { clients, clientTargets } from '../src/tasks/clients.js';
import { removeDir } from './fixtures/removeDir.js';
import { consoleHtml } from '../src/web/console.js';
import { shellAsset } from './fixtures/shellAsset.js';

// Load the actual console with an isolated client directory. No application is launched or configured.
const origin = 'http://127.0.0.1:9561', mcp = origin + '/mcp?profile=extended';
const other = 'http://127.0.0.1:9562/mcp';
const screen = async (page: Page, name: string) => {
  const folder = process.env.WAYMARK_E2E_SHOTS;
  if (!folder) return;
  mkdirSync(folder, { recursive: true });
  await page.screenshot({ path: join(folder, `client-ui-${name}.png`) });
};
const fits = async (page: Page) => assert.deepEqual(await page.evaluate(() => {
  const box = document.querySelector('#layer:not([hidden]) .dialog')?.getBoundingClientRect();
  return [document.documentElement.scrollWidth <= innerWidth + 1, !box || (box.left >= -1 && box.right <= innerWidth + 1 && box.top >= -1)];
}), [true, true]);

async function fixture(t: TestContext, phone = false) {
  const browser = await chromium.launch({ executablePath: resolveBrowserExecutable('auto'), headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: phone ? { width: 390, height: 844 } : { width: 1366, height: 850 }, isMobile: phone, hasTouch: phone });
  page.setDefaultTimeout(10_000);
  const address = phone ? 'http://waymark.test' : origin, language = phone ? 'zh-CN' : 'en';
  const errors: string[] = [], posts: unknown[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(`Object.defineProperty(navigator, 'clipboard', {value: {writeText: async text => { window.copied = text; }}})`);
  const home = mkdtempSync(join(tmpdir(), 'wm-client-ui-'));
  t.after(() => removeDir(home));
  const installed = clients({ ordered: () => [] } as never, mcp, clientTargets(home, {}, 'linux'))
    .map(item => ({ ...item, installUrl: installLink(item.kind, mcp, false) }));
  for (const client of installed) {
    client.configPath = '/example/' + client.kind + '/settings';
    client.installed = ['codex', 'claude-code', 'cursor', 'gemini-cli', 'qwen-code'].includes(client.kind);
    if (client.kind === 'claude-code') Object.assign(client, { active: true, connected: true, configured: true, lastSeen: '2026-01-01T12:00:00Z' });
    if (client.kind === 'cursor') client.configured = client.connected = true;
  }
  const codex = installed.find(client => client.kind === 'codex')!;
  const directory = {
    mcp, clients: installed, manual: setupConfig('other', 'mcpServers', mcp, false),
    imports: importOptions(mcp, false).map(entry => ({ ...entry, active: false, installed: false, connected: false, lastSeen: null }))
  };
  const state = { reads: 0, next: undefined as Promise<void> | undefined, result: 'save' };
  await page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname;
    if (url.origin !== address) return route.abort();
    if (path === '/home') return route.fulfill({ contentType: 'text/html', body: consoleHtml(language, { mcp }) });
    if (path.startsWith('/assets/')) return route.fulfill(shellAsset(path));
    if (path === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': connected\n\n' });
    if (path === '/api/settings') return route.fulfill({ json: { theme: 'light', uiLanguage: language, profiles: [] } });
    if (path === '/api/clients') {
      state.reads++;
      const reply = structuredClone(directory), wait = state.next;
      state.next = undefined;
      if (wait) await wait;
      return route.fulfill({ json: reply });
    }
    if (path.startsWith('/api/clients/') && request.method() === 'POST') {
      posts.push([path, request.postDataJSON()]);
      const saved = { ok: true, changed: true, path: codex.configPath, backup: codex.configPath + '.bak' };
      if (state.result === 'conflict') {
        Object.assign(codex, { elsewhere: other });
        return route.fulfill({ json: { ...saved, changed: false, elsewhere: other, backup: null, message: 'Nothing was changed.' } });
      }
      if (state.result === 'save') Object.assign(codex, { configured: true, connected: true, elsewhere: undefined });
      return route.fulfill({ json: saved });
    }
    if (path === '/api/notifications' || path === '/api/state') return route.fulfill({ contentType: 'application/json', body: 'null' });
    return route.fulfill({ json: ['/api/human-help', '/api/skills'].includes(path) ? [] : {} });
  });
  await page.goto(address + '/home#/agents');
  const connect = page.locator('[data-act=connect][data-kind=codex]'), dialog = page.locator('#layer:not([hidden]) .dialog');
  await connect.waitFor();
  return { page, connect, dialog, directory, codex, state, posts, errors };
}

test('a conflicting address discovered during setup is not reported as a successful connection', async t => {
  const { page, connect, dialog, state, posts, errors } = await fixture(t);
  state.result = 'conflict';
  await connect.click();
  await dialog.waitFor();
  await screen(page, 'conflict');
  assert.equal(await dialog.locator('.cx-problem').count(), 1, await dialog.innerText());
  assert.equal(await dialog.locator('.cx-ready').count(), 0);
  assert.ok((await dialog.innerText()).includes(other));
  await page.keyboard.press('Escape');
  await page.locator('[data-client=codex] .cx-problem').waitFor();
  await connect.click();
  await dialog.locator('.cx-path').waitFor();
  await page.keyboard.press('Escape');
  assert.deepEqual(posts, [['/api/clients/codex/connect', {}]], 'cancel leaves the other address alone');
  state.result = 'save';
  await connect.click();
  await dialog.locator('.btn.primary').click();
  await dialog.locator('.cx-ready').waitFor();
  assert.deepEqual(posts.at(-1), ['/api/clients/codex/connect', { move: true }]);
  await screen(page, 'verified');
  assert.deepEqual(errors, []);
});

test('a posted change must be confirmed by the current directory before reporting success', async t => {
  const { page, connect, dialog, state, codex, errors } = await fixture(t);
  state.result = 'unverified';
  await connect.click();
  await dialog.locator('.cx-problem').waitFor();
  await page.keyboard.press('Escape');
  state.result = 'save';
  const wait = Promise.withResolvers<void>();
  state.next = wait.promise;
  const read = page.waitForRequest('**/api/clients');
  await connect.click();
  const old = await read;
  try {
    assert.equal(await dialog.isVisible(), false, 'still reading back the change');
    Object.assign(codex, { configured: false, connected: false, setupIssue: 'disabled' });
    await page.locator('[data-act=client-refresh]').click();
    await page.locator('[data-client=codex] .cx-problem').waitFor();
  } finally { wait.resolve(); }
  await (await old.response())!.finished();
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.equal(await dialog.locator('.cx-ready').count(), 0, 'a stale verification cannot report success');
  assert.ok(await page.locator('[data-client=codex] .cx-problem').isVisible());
  assert.deepEqual(errors, []);
});

test('refresh only asks once and cannot repaint a different page', async t => {
  const { page, state, errors } = await fixture(t);
  const refresh = page.locator('[data-act=client-refresh]'), wait = Promise.withResolvers<void>();
  state.next = wait.promise;
  const reads = state.reads, response = page.waitForResponse('**/api/clients'), read = page.waitForRequest('**/api/clients');
  try {
    await refresh.click();
    await read;
    assert.ok(await refresh.isDisabled());
    assert.equal(state.reads, reads + 1);
    await page.evaluate(() => { location.hash = '#/skills'; });
    await page.locator('[data-act=manual-skill]').waitFor();
  } finally { wait.resolve(); }
  await (await response).finished();
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.ok(await page.locator('[data-act=manual-skill]').isVisible());
  assert.deepEqual(errors, []);
});

for (const phone of [false, true]) test(`search and copy a manual import on the ${phone ? 'phone' : 'desktop'}`, async t => {
  const { page, directory, posts, dialog, errors } = await fixture(t, phone);
  const name = phone ? 'phone' : 'desktop', search = page.locator('#client-search');
  await search.waitFor();
  assert.equal(await page.locator('#cx-list .client').count(), directory.clients.length + directory.imports.length);
  await fits(page);
  await screen(page, name);
  const choose = page.locator('#client-filter');
  for (const [mode, kind] of [['active', 'claude-code'], ['configured', 'cursor']]) {
    await choose.selectOption(mode);
    assert.deepEqual(await page.locator('#cx-list .client').evaluateAll(cards => cards.map(card => card.getAttribute('data-client'))), [kind]);
  }
  await choose.selectOption('import');
  assert.equal(await page.locator('[data-client=codex]').count(), 0);
  await search.fill('cHerRy studio');
  assert.equal(await page.locator('#cx-list .client').count(), 1);
  const entry = directory.imports.find(item => item.kind === 'cherry-studio')!;
  await page.locator('[data-client=cherry-studio] [data-act=client-import]').click();
  assert.equal(await dialog.locator('pre').first().innerText(), entry.setupConfig);
  const link = dialog.locator('.cx-install');
  if (phone) assert.equal(await link.count(), 0, 'a remote reader cannot launch the app on the host');
  else assert.equal(await link.getAttribute('href'), entry.installUrl);
  await fits(page);
  await screen(page, name + '-import');
  await dialog.locator('.cx-actions [data-act=copy]').click();
  assert.equal(await page.evaluate('window.copied'), entry.setupConfig);
  await page.keyboard.press('Escape');
  await search.fill(phone ? '千问' : 'Qwen Work');
  await page.locator('[data-client=qwen-work] [data-act=client-import]').click();
  const work = directory.imports.find(item => item.kind === 'qwen-work')!;
  assert.equal(await dialog.locator('pre').first().innerText(), work.setupConfig);
  assert.equal(await page.evaluate('window.copied'), work.setupConfig);
  assert.equal(await dialog.locator('.cx-install').count(), 0);
  await screen(page, name + '-qwen');
  await page.keyboard.press('Escape');
  await search.fill('not-a-client');
  await page.locator('[data-act=client-clear]').click();
  assert.equal(await search.inputValue(), '');
  assert.equal(await choose.inputValue(), 'all');
  assert.ok(await page.locator('[data-client=codex]').isVisible());
  if (phone) {
    await page.setViewportSize({ width: 320, height: 760 });
    await page.locator('[data-act=client-generic]').click();
    assert.equal(await dialog.locator('pre').first().innerText(), directory.manual);
    await fits(page);
  }
  assert.deepEqual(posts, [], 'no application or configuration was changed');
  assert.deepEqual(errors, []);
});

test('copy failures expose selectable text instead of reporting a successful copy', async t => {
  const { page, dialog, directory, posts, errors } = await fixture(t, true);
  await page.evaluate(`navigator.clipboard.writeText = async () => { throw Error('clipboard unavailable'); };
    document.execCommand = () => false;`);
  await page.locator('.mcp-card [data-act=copy]').click();
  assert.equal(await dialog.locator('pre').innerText(), mcp);
  await page.keyboard.press('Escape');
  await page.locator('[data-client=qwen-work] [data-act=client-import]').click();
  const work = directory.imports.find(item => item.kind === 'qwen-work')!;
  assert.equal(await dialog.locator('pre').first().innerText(), work.setupConfig);
  assert.equal(await page.evaluate('window.getSelection().toString()'), work.setupConfig);
  assert.deepEqual(posts, []);
  assert.deepEqual(errors, []);
});
