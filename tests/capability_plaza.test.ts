import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium } from 'playwright-core';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../src/config.js';
import { uiSlotCardSchema } from '../src/core/plaza/uiSlots.js';
import type { PacingModel } from '../src/core/options.js';
import { plazaOf } from '../src/ecosystem/plaza/service.js';

// #126: the capability plaza on the #125 base. #122: plugin cards are data and cannot run anything.

const person = { person: true, label: 'console' }, agent = { person: false, label: 'mcp' };
const pacingContext = { kind: 'click', sinceObservedMs: 0, shownLines: 10, commit: true };

function lab(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-capplaza-'));
  const config = { ...loadConfig('server', { quiet: true }) };
  Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), restoreWorkspace: false });
  config.browser.ambientMouse.enabled = false;
  Object.assign(config.audit, { directory: join(dir, 'audit'), captureScreenshots: false });
  Object.assign(config.challenge, { ocrPrewarm: 'off', maxOcrAttempts: 0 });
  const folder = join(dir, 'packages');
  mkdirSync(folder);
  config.ecosystem = { plazaFolders: [folder] };
  const capabilities = createLocalCapabilities(config);
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities);
  const plaza = plazaOf(runtime, new ChallengeBroker(runtime, config, capabilities));
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }); });
  const provider = (id: string, version: string, body: string) => {
    mkdirSync(join(folder, id), { recursive: true });
    writeFileSync(join(folder, id, 'p.mjs'), `export default { manifest: { id: 'action.pacing.${id}', version: '${version}' }, delay(context) { ${body} } };\n`);
    writeFileSync(join(folder, id, 'waymark-package.json'), JSON.stringify({ kind: 'capability', id: `pacing.${id}`, version, description: `Pacing ${id}`, files: ['p.mjs'], capability: { slot: 'pacing', provider: `action.pacing.${id}`, dataEgress: 'local-only', module: 'p.mjs' } }));
  };
  const install = (id: string) => {
    const item = plaza.registry.search().find(entry => entry.manifest.id === id)!;
    return plaza.registry.install(id, { grant: item.permissions, trust: item.hash }, person);
  };
  return { dir, folder, config, runtime, plaza, provider, install };
}

test('a provider from examples/plugins is installed, tried, activated and rolled back without editing JSON or restarting', async t => {
  const { runtime, plaza, provider, install } = lab(t);
  const slot = () => plaza.slots().find(item => item.slot === 'pacing')!;
  const offered = slot().packages.map(item => item.id);
  assert.ok(offered.includes('pacing.fixed'), 'the example providers are seeded');
  install('pacing.fixed');
  await plaza.reload('pacing.fixed');
  const tried = await plaza.tryOut('pacing.fixed');
  assert.deepEqual([tried.ok, tried.slot, tried.provider], [true, 'pacing', 'action.pacing.fixed']);
  assert.match(tried.summary, /^waits \d+ ms$/);
  assert.equal(runtime.slots().pacing.active, 'action.pacing.human', 'trying does not activate');
  await assert.rejects(plaza.activate('pacing.fixed', agent), /Only a person/);
  await plaza.activate('pacing.fixed', person);
  assert.equal(runtime.slots().pacing.active, 'action.pacing.fixed');
  assert.ok(slot().packages.find(item => item.id === 'pacing.fixed')!.active);

  provider('steady', '1.0.0', 'return 111;');
  install('pacing.steady');
  await plaza.activate('pacing.steady', person);
  assert.equal(await runtime.slotProvider<PacingModel>('pacing').delay(pacingContext), 111);
  provider('steady', '2.0.0', 'return 222;');
  const update = plaza.registry.diff('pacing.steady');
  assert.deepEqual([update.from, update.to, update.files, update.codeChanged], ['1.0.0', '2.0.0', ['p.mjs'], true]);
  install('pacing.steady');
  await plaza.reload('pacing.steady');
  assert.equal(await runtime.slotProvider<PacingModel>('pacing').delay(pacingContext), 222, 'the new version answers without a restart');
  await plaza.rollback('pacing.steady', person);
  assert.equal(runtime.slots().pacing.active, 'action.pacing.steady', 'rollback keeps the slot');
  assert.equal(await runtime.slotProvider<PacingModel>('pacing').delay(pacingContext), 111);
  plaza.deactivate('pacing', person);
  assert.equal(runtime.slots().pacing.active, 'action.pacing.human');
});

test('a provider that sends data elsewhere says so before installing, and installing it does not make it active', async t => {
  const { runtime, plaza, install } = lab(t);
  const remote = plaza.slots().find(item => item.slot === 'discriminator.content')!.packages.find(item => item.id === 'discriminator.content.local-llm')!;
  assert.equal(remote.dataEgress, 'remote');
  assert.match(remote.egressNote!, /WAYMARK_LOCAL_LLM_URL/);
  assert.ok(remote.permissions.includes('egress:remote'));
  assert.throws(() => plaza.registry.install(remote.id, { grant: remote.permissions.filter(item => item !== 'egress:remote'), trust: remote.hash }, person), /needs egress:remote/);
  install(remote.id);
  await plaza.reload(remote.id);
  assert.equal(runtime.slots()['discriminator.content'].active, 'discriminator.content.heuristic');
  const local = plaza.slots().find(item => item.slot === 'pointer')!.packages.find(item => item.id === 'pointer.minimum-jerk')!;
  assert.equal(local.dataEgress, 'local-only');
  assert.ok(!local.permissions.includes('egress:remote'));
});

test('a crashing provider falls back to the built-in one, and the page says so', async t => {
  const { runtime, plaza, provider, install } = lab(t);
  provider('broken', '1.0.0', "throw new Error('model file is missing');");
  install('pacing.broken');
  await plaza.activate('pacing.broken', person);
  const tried = await plaza.tryOut('pacing.broken');
  assert.equal(tried.ok, true, 'the try-out sees the built-in answer, and the failure is recorded');
  const builtin = await runtime.capabilities.get<unknown, number>('action.pacing.human').invoke(pacingContext as never);
  const answered = await runtime.slotProvider<PacingModel>('pacing').delay(pacingContext);
  assert.equal(typeof answered, 'number');
  assert.ok(Math.abs(answered - builtin) < 5000, 'the built-in pacing answered');
  const shown = plaza.slots().find(item => item.slot === 'pacing')!;
  assert.equal(shown.fallback?.package, 'pacing.broken');
  assert.match(shown.fallback!.last.message, /model file is missing/);
  assert.ok(runtime.audit.root);
});

test('plugin cards are data: markup in them is text and runs nothing, and only local reads and console links are allowed', async t => {
  assert.equal(uiSlotCardSchema.safeParse({ id: 'm', title: 'x', kind: 'metric', metric: { endpoint: 'https://evil.example/api', field: 'a' } }).success, false);
  assert.equal(uiSlotCardSchema.safeParse({ id: 'l', title: 'x', kind: 'link', link: { href: 'javascript:alert(1)', label: 'go' } }).success, false);
  assert.equal(uiSlotCardSchema.safeParse({ id: 'f', title: 'x', kind: 'form' }).success, false);
  assert.equal(uiSlotCardSchema.safeParse({ id: 'm', title: 'x', kind: 'metric', metric: { endpoint: '/api/summary', field: 'todayActions' } }).success, true);

  const browser = await chromium.launch({ executablePath: resolveBrowserExecutable('auto'), headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`<!doctype html><meta http-equiv="Content-Security-Policy" content="script-src 'self' 'unsafe-inline'"><div id="cards"></div>`);
  await page.addScriptTag({ content: readFileSync('src/app/shell/console-slots.js', 'utf8') });
  const html = '<img src=x onerror="window.__ran=1">';
  // A script string: a function would carry tsx's helpers into the page.
  const result = await page.evaluate(`(async () => {
    const evil = ${JSON.stringify(html)};
    const api = { get: async () => ({ deep: { value: evil } }), post: async () => ({}) };
    const cards = [
      { id: 'a', package: 'pkg', title: evil, group: evil, kind: 'metric', metric: { endpoint: '/api/summary', field: 'deep.value' } },
      { id: 'b', package: 'pkg', title: 'Form', kind: 'form', form: { fields: [{ name: 'n', label: evil, type: 'select', options: [{ value: 'v', label: evil }] }] } },
      { id: 'c', package: 'pkg', title: 'Link', kind: 'link', link: { href: 'javascript:window.__ran=2', label: evil } }
    ];
    const target = document.getElementById('cards');
    target.append(window.WaymarkSlots.render(cards, { api, t: key => key }));
    await new Promise(resolve => setTimeout(resolve, 50));
    return { ran: window.__ran, images: target.querySelectorAll('img').length, text: target.textContent, href: target.querySelector('a').getAttribute('href') };
  })()`) as { ran?: number; images: number; text: string; href: string };
  assert.equal(result.ran, undefined);
  assert.equal(result.images, 0);
  assert.ok(result.text!.includes(html), 'the markup is shown as text');
  assert.equal(result.href, '#/');
});
