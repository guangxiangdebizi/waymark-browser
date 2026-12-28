import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AuditLog } from '../src/audit/AuditLog.js';
import { AuthProbe } from '../src/browser/AuthProbe.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { BUILTIN_RECIPES, sitePackRecipes, type AuthRecipe } from '../src/browser/authRecipes.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../src/config.js';
import { BUILTIN_SITE_PACKS } from '../src/core/plaza/builtinPacks.js';
import { packageHash, parseManifest, requiredPermissions } from '../src/core/plaza/manifest.js';
import { fillTemplate, readFields, routesFor, type SitePackRef } from '../src/core/plaza/sitePack.js';
import { KNOWN_UNIT, placeAndUnit, waysOfField } from '../src/core/plaza/values.js';
import { WaymarkError } from '../src/errors.js';
import { builtinSitePacks } from '../src/ecosystem/packTargets.js';
import { plazaOf } from '../src/ecosystem/plaza/service.js';

// #129: per-site knowledge lives in site packs, which are data. #139 supplied the bilibili and douyin drafts.

const person = { person: true, label: 'console' };
const ref = (id: string): SitePackRef => builtinSitePacks(id)!;

test('the built-in sign-in recipes come from site packs, unchanged', () => {
  const before = JSON.parse(readFileSync(new URL('./fixtures/builtinRecipes.json', import.meta.url), 'utf8')) as AuthRecipe[];
  assert.deepEqual(JSON.parse(JSON.stringify(BUILTIN_RECIPES)), before, 'same sites, order, addresses, matchers, cookies and verified flags as before #129');
  const signedIn = BUILTIN_SITE_PACKS.filter(pack => pack.sitePack!.signIn);
  assert.deepEqual(signedIn.map(pack => pack.id), before.map(recipe => `site.${recipe.site}`));
  assert.equal(sitePackRecipes().recipes, BUILTIN_RECIPES, 'until a pack is installed, auth_status uses the built-in packs');
  for (const pack of BUILTIN_SITE_PACKS) {
    assert.deepEqual(parseManifest(JSON.parse(JSON.stringify(pack)), pack.id), pack, `${pack.id} is a valid plaza package`);
    if (signedIn.includes(pack)) assert.equal(pack.version.startsWith('1.'), (pack.sitePack!.signIn as { verified: boolean }).verified, `${pack.id}: 1.x only once its probe was checked`);
    else assert.ok(Object.keys(pack.sitePack!.purposes!).length, `${pack.id} says how to read something`);
  }
});

test('a pack that somebody wrote for 0.38 goes on as it is, with words that mean nothing now, and its hash is the same', () => {
  const pack = { kind: 'site-pack', id: 'site.shop.example', version: '1.2.0', name: 'Shop', description: 'A shop of somebody', author: 'somebody', sitePack: {
    origins: ['https://shop.example'], lastVerified: '2026-12-20',
    purposes: { 'order.list': { inputs: { user: 'string' }, routes: [{ id: 'page', surface: 'page', open: 'https://shop.example/u/{user}', rows: { state: '__DATA__.orders', table: 'the second one', path: 'list' }, lastVerified: '2026-12-20' }],
      fields: { order_id: 'id', '价格': { source: 'price', unit: 'yuan' }, placed: 'at (unix s)', weight: 'grams (g)', none: null } } } } };
  const manifest = parseManifest(pack, 'shop');
  assert.equal(packageHash(manifest, {}), 'ef6b1c055e1f829469b4fbbfbe89906dbbe12a5cae4b7147bcf9bbc2f53a6e50', 'as 0.38.0 has it on record for whoever installed it');
  assert.deepEqual(readFields({ id: manifest.id, version: manifest.version, sitePack: manifest.sitePack! }, 'order.list', { id: 7, price: 129, at: 1_798_000_000, grams: 5 }), { order_id: 7, '价格': 129, placed: new Date(1_798_000_000_000).toISOString(), weight: 5, none: null });
});

test('a unit in a pack of ours is one that is read', () => {
  for (const { id, sitePack } of BUILTIN_SITE_PACKS) for (const { fields, routes } of Object.values(sitePack!.purposes ?? {})) for (const rules of [fields, ...routes.flatMap(route => [route.fields, route.about?.fields])]) {
    for (const [name, rule] of Object.entries(rules ?? {})) for (const way of waysOfField(rule)) {
      const said = typeof way === 'string' ? /^\S.*\s\(([^()]+)\)$/.exec(way)?.[1] : way.unit;
      assert.ok(said === undefined || KNOWN_UNIT.test(said), `${id} ${name}: ${said}`);
      if (typeof way === 'string' && said) assert.equal(placeAndUnit(way).unit, said);
    }
  }
});

test('every built-in pack reads its own offline sign-in fixture the way the probe reads a site', async () => {
  const answers = new Map<string, Array<Record<string, unknown>>>();
  const respond = (spec: Record<string, unknown>) => spec.location
    ? new Response(null, { status: spec.status as number, headers: { location: String(spec.location) } })
    : new Response(spec.json !== undefined ? JSON.stringify(spec.json) : String(spec.body ?? ''), { status: spec.status as number, headers: { 'content-type': spec.json !== undefined ? 'application/json' : 'text/html' } });
  // Each site's session cookie is there, as in a signed-in profile; the answer decides.
  const packs = BUILTIN_SITE_PACKS.filter(pack => pack.sitePack!.signIn), stored = packs.flatMap(pack => {
    const recipe = pack.sitePack!.signIn as unknown as AuthRecipe;
    return [recipe.site, ...recipe.aliases ?? []].flatMap(site => (recipe.sessionCookies ?? ['web_session']).map(name => ({ name, value: 'v', domain: `.${site}`, path: '/', expires: Math.floor(Date.now() / 1000) + 86400, httpOnly: true, secure: true, sameSite: 'Lax' as const })));
  });
  const jar = {
    cookies: async (urls?: string | string[]) => stored.filter(cookie => [urls ?? []].flat().some(url => { const host = new URL(url).hostname; return host === cookie.domain.slice(1) || host.endsWith(cookie.domain); })),
    addCookies: async () => undefined, clearCookies: async () => undefined
  };
  for (const side of ['signedIn', 'signedOut'] as const) {
    for (const pack of packs) {
      const recipe = pack.sitePack!.signIn as unknown as AuthRecipe, fixture = pack.sitePack!.fixture!.signIn!;
      for (const spec of fixture[side]) {
        answers.set(recipe.probe.url, [spec]);
        const fetcher = (async (input: string | URL | Request) => respond(answers.get(String(input))![0])) as typeof fetch;
        const result = await new AuthProbe({ jar: () => jar, userAgent: async () => 'Mozilla/5.0 WaymarkTest', restoreInfo: () => undefined, fetch: fetcher }).check({ sites: [recipe.site], refresh: true });
        assert.equal(result.sites[0].state, side === 'signedIn' ? 'logged_in' : 'logged_out', `${pack.id} ${side} ${JSON.stringify(spec)}`);
      }
    }
  }
});

test('#330 a pack from somebody else says every site it may open, those of its links too', () => {
  const asked = (id: string) => requiredPermissions(BUILTIN_SITE_PACKS.find(item => item.id === id)!).filter(item => item.startsWith('origin:'));
  assert.deepEqual(asked('site.bilibili.com').filter(item => /b23\.tv|\/\/bilibili\.com/.test(item)), ['origin:https://b23.tv', 'origin:https://bilibili.com']);
  for (const { id, sitePack } of BUILTIN_SITE_PACKS) for (const host of [...sitePack!.hosts ?? [], ...sitePack!.short ?? []]) assert.ok(asked(id).includes(`origin:https://${host}`), `${id} ${host}`);
});

test('a purpose lists its routes in order; a route robots.txt disallows is off unless the pack turns it on', () => {
  const bilibili = routesFor(ref('site.bilibili.com'), 'creator.works');
  assert.deepEqual(bilibili.map(choice => [choice.route.id, choice.enabled]), [['search-by-name', true], ['creator-page', false]], 'in a person\'s account');
  assert.equal(bilibili[1].why, 'only for the visitors of a strategy, which keep no sign-ins');
  assert.deepEqual(routesFor(ref('site.bilibili.com'), 'creator.works', true).map(choice => choice.enabled), [true, true], 'for the visitors of a strategy');
  assert.equal(bilibili[1].route.robots.result, 'disallowed');
  const disallowed = { ...ref('site.bilibili.com') };
  disallowed.sitePack = structuredClone(disallowed.sitePack);
  delete disallowed.sitePack.purposes!['creator.works'].routes[1].enabled;
  assert.deepEqual(routesFor(disallowed, 'creator.works')[1], { route: disallowed.sitePack.purposes!['creator.works'].routes[1], enabled: false, why: 'robots.txt disallows it (checked 2026-12-19)' });
  assert.equal(routesFor(ref('site.douyin.com'), 'creator.works')[0].why, 'robots.txt allows it');
  disallowed.sitePack.purposes!['creator.works'].routes[1].robots = { result: 'unchecked' };
  assert.equal(routesFor(disallowed, 'creator.works')[1].why, 'robots.txt unchecked', 'an unchecked route says so');
  for (const pack of BUILTIN_SITE_PACKS) for (const [purpose, { routes }] of Object.entries(pack.sitePack!.purposes ?? {})) for (const route of routes) {
    assert.ok(route.robots.result !== 'unchecked' || route.open === '{url}', `${pack.id} ${purpose} ${route.id} says what robots.txt says`);
    if (route.robots.result === 'disallowed') assert.ok(route.enabled === false || route.enabled === 'visitors', `${pack.id} ${purpose} ${route.id} is no way for a person's account`);
  }
  assert.equal(fillTemplate(bilibili[0].route.open, { creatorName: '某 UP&主', creatorId: '2' }), 'https://search.bilibili.com/video?keyword=%E6%9F%90%20UP%26%E4%B8%BB&order=pubdate');
  assert.throws(() => fillTemplate(bilibili[0].route.open, {}), /needs the input "creatorName". Nothing was opened/);
  assert.throws(() => routesFor(ref('site.github.com'), 'creator.works'), /has no purpose "creator.works"/);
  const row = (id: string) => readFields(ref(id), 'creator.works', ref(id).sitePack.fixture!.rows!['creator.works']);
  assert.deepEqual(row('site.bilibili.com'), { id: 'BV1xx411c7mD', title: '示例作品', published: '2025-12-19T00:00:00.000Z', duration: '3:21', views: 1520, likes: 88, favourites: 12, comments: 9, danmaku: 31, url: 'https://www.bilibili.com/video/BV1xx411c7mD', author: null });
  assert.deepEqual(row('site.douyin.com'), { id: '7450000000000000001', title: '示例作品', published: '2025-12-19T00:00:00.000Z', duration: 15300, likes: 340, comments: 21, shares: 5, favourites: 17, views: null, url: 'https://www.douyin.com/video/7450000000000000001', author: null });
});

function lab(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-sitepack-'));
  const config = { ...loadConfig('server', { quiet: true }) };
  Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), restoreWorkspace: false, settleMs: 60, showAgentPointer: false });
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
  const install = (id: string) => {
    const item = plaza.registry.search().find(entry => entry.manifest.id === id)!;
    return plaza.registry.install(id, { grant: item.permissions }, person);
  };
  return { folder, plaza, install };
}

test('a site redesign is repaired by updating only the site pack; a missing target names the pack and fails at once', async t => {
  const { folder, plaza, install } = lab(t);
  let design = 1, published = 0;
  const server = createServer((req, res) => {
    if (req.url === '/published') { published++; return void res.writeHead(204).end(); }
    const button = design === 1
      ? '<button id="publish" onclick="fetch(\'/published\')">Publish</button>'
      : '<div class="toolbar"><span class="cta" tabindex="0" onclick="fetch(\'/published\')">Post now</span></div>';
    res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>Studio</title><main><h1>New work</h1>${button}<p>${'Draft text. '.repeat(30)}</p></main>`);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const pack = (version: string, ways: unknown[]) => writeFileSync(join(folder, 'studio.waymark.json'), JSON.stringify({
    kind: 'site-pack', id: 'site.studio.test', version, description: 'The local studio page.',
    sitePack: { origins: [origin], lastVerified: '2026-12-23', targets: { 'publish button': ways }, pageNotes: ['Publishing needs no dialog on this page.'] }
  }));
  pack('1.0.0', [{ role: 'button', name: 'Publish' }, { selector: '#publish' }]);
  writeFileSync(join(folder, 'publish.waymark.json'), JSON.stringify({
    kind: 'automation', id: 'studio.publish', version: '1.0.0', description: 'Publishes the open draft.',
    automation: { format: 'workflow', effects: 'write', pack: 'site.studio.test', guardrails: { dwellMsRange: [1, 2] }, steps: [
      { track: 'write', kind: 'navigate', url: `${origin}/studio` }, { track: 'write', kind: 'act', actKind: 'click', target: 'publish button' }] }
  }));
  install('site.studio.test');
  install('studio.publish');
  const recipeHash = plaza.registry.installed().find(entry => entry.id === 'studio.publish')!.hash;

  const first = await plaza.runAutomation('studio.publish') as { ok: boolean; traces: Array<{ detail: { target?: unknown } }> };
  assert.equal(first.ok, true);
  assert.deepEqual(first.traces[1].detail.target, { pack: 'site.studio.test', version: '1.0.0', name: 'publish button', way: 0 });
  await new Promise(r => setTimeout(r, 300));
  assert.equal(published, 1);

  design = 2;
  const started = Date.now();
  const missing = await plaza.runAutomation('studio.publish').then(() => undefined, (error: unknown) => error);
  assert.ok(missing instanceof WaymarkError && missing.code === 'TARGET_NOT_FOUND', String(missing));
  assert.match(missing.message, /Target "publish button" of site pack site\.studio\.test 1\.0\.0 is not on this page: none of its 2 ways matched .*Nothing was done on the page/);
  assert.ok(Date.now() - started < 15_000, `failed in ${Date.now() - started} ms, not by waiting out a timeout`);
  await new Promise(r => setTimeout(r, 300));
  assert.equal(published, 1);

  pack('1.1.0', [{ text: 'Post now' }, { role: 'button', name: 'Publish' }, { selector: '#publish' }]);
  assert.deepEqual(plaza.registry.diff('site.studio.test').changed, ['sitePack.targets']);
  install('site.studio.test');
  const repaired = await plaza.runAutomation('studio.publish') as { ok: boolean; traces: Array<{ detail: { target?: unknown } }> };
  assert.equal(repaired.ok, true);
  assert.deepEqual(repaired.traces[1].detail.target, { pack: 'site.studio.test', version: '1.1.0', name: 'publish button', way: 0 });
  await new Promise(r => setTimeout(r, 300));
  assert.equal(published, 2);
  assert.equal(plaza.registry.installed().find(entry => entry.id === 'studio.publish')!.hash, recipeHash, 'the recipe itself was not touched');

  plaza.registry.rollback('site.studio.test', person);
  await assert.rejects(plaza.runAutomation('studio.publish'), /site pack site\.studio\.test 1\.0\.0/);
});

test('an installed site pack replaces a built-in sign-in probe without a release, and a rollback brings it back', t => {
  const { folder, plaza, install } = lab(t);
  const zhihu = structuredClone(BUILTIN_SITE_PACKS.find(pack => pack.id === 'site.zhihu.com')!);
  zhihu.version = '0.3.0';
  (zhihu.sitePack!.signIn as { probe: { url: string } }).probe.url = 'https://www.zhihu.com/api/v4/me?include=name';
  writeFileSync(join(folder, 'zhihu.waymark.json'), JSON.stringify(zhihu));
  const probe = () => new AuthProbe({ jar: () => ({ cookies: async () => [], addCookies: async () => undefined, clearCookies: async () => undefined }), restoreInfo: () => undefined });
  const before = probe();
  install('site.zhihu.com');
  assert.equal(before.recipes.find(recipe => recipe.site === 'zhihu.com')!.probe.url, 'https://www.zhihu.com/api/v4/me?include=name', 'a probe made before the install follows it');
  assert.deepEqual(probe().recipes.map(recipe => recipe.site), BUILTIN_RECIPES.map(recipe => recipe.site), 'same sites in the same order');
  writeFileSync(join(folder, 'zhihu.waymark.json'), JSON.stringify({ ...zhihu, version: '0.3.1' }));
  install('site.zhihu.com');
  plaza.registry.rollback('site.zhihu.com', person);
  plaza.registry.remove('site.zhihu.com', person);
  assert.equal(probe().recipes.find(recipe => recipe.site === 'zhihu.com')!.probe.url, 'https://www.zhihu.com/api/v4/me');
});
