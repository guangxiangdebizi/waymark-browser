import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { ExitBook } from '../src/browser/network/exits.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../src/config.js';
import { useSecretStore } from '../src/core/secrets/instance.js';
import { pluginsOf } from '../src/ecosystem/PluginRuntime.js';
import { recipesOf } from '../src/ecosystem/recipes/service.js';
import { createTranslator } from '../src/i18n.js';
import { changesText, changeText, contextOf, differences, epochsOf, planContext, type RunContext } from '../src/schedules/context.js';
import { createModuleRunner } from '../src/schedules/module.js';
import { planSchema, type Plan } from '../src/schedules/plan.js';
import { Scheduler } from '../src/schedules/scheduler.js';
import { NO_MODULES, scheduleService } from '../src/schedules/service.js';
import { ScheduleStore } from '../src/schedules/store.js';
import { fakeSecretStore } from './fixtures/secretStores.js';

// What a run was made with, and where the history of a schedule falls into parts that may be compared.

const day = (n: number) => new Date(Date.UTC(2026, 11, 1 + n, 8)).toISOString();
const history = (...contexts: Array<RunContext | undefined>) => contexts.map((context, n) => ({ at: day(n), ...(context ? { context } : {}) }));
const english = createTranslator('en'), words = { t: english.t, locale: 'en' };
const said = (runs: ReturnType<typeof history>) => epochsOf(runs).map(({ since, changed, runs: own }) => [since.slice(8, 10), own.length, changesText(changed, words)]);

test('when it runs is no part of how: another time, a longer way to it or a pause begin no new part of the history', () => {
  const plan = planSchema.parse({ name: 'Prices', enabled: true, url: 'https://shop.example/', time: '08:00', timezone: 'UTC', days: [1, 2, 3, 4, 5, 6, 7] }), { inputs } = planContext(plan);
  for (const more of [{ time: '21:30', days: [1] }, { interval: { unit: 'hours', every: 6, anchor: '2026-12-01T08:00:00Z' } }, { enabled: false }, { name: 'Prices of the shop', timezone: 'Asia/Shanghai', limitMinutes: 9 }] as Array<Partial<Plan>>) assert.equal(planContext({ ...plan, ...more }).inputs, inputs);
  // Three weeks off because of a clock that was ahead, a run that waited for the network, one that was missed: the context is the same.
  const made = { ...planContext(plan), exit: 'US' };
  assert.equal(epochsOf([{ at: day(0), context: made }, { at: day(21), context: made }, { at: day(22) }, { at: day(23), context: made }]).length, 1);
});

test('a new epoch begins where the method changed, and says in words what did', () => {
  const recipe = (version: string, hash?: string) => ({ recipe: { id: 'watch.prices', version, ...(hash ? { hash } : {}) }, inputs: 'a' });
  assert.deepEqual(said(history(recipe('1.2.0', 'x'), recipe('1.2.0', 'x'), recipe('1.3.0', 'y'), { ...recipe('1.3.0', 'y'), exit: 'US' }, { ...recipe('1.3.0', 'y'), exit: 'DE' })),
    [['01', 2, ''], ['03', 2, 'automation 1.2.0 to 1.3.0'], ['05', 1, 'exit United States to Germany']]);
  assert.deepEqual(said(history(recipe('1.0.0', 'x'), recipe('1.0.0', 'z'), { ...recipe('1.0.0', 'z'), inputs: 'b' })), [['01', 1, ''], ['02', 1, 'automation edited (still version 1.0.0)'], ['03', 1, 'inputs changed']]);
  const script = (sha256: string, file = 'stock.py') => ({ ...recipe('1.0.0', 'x'), programs: { run: { file, sha256 } } });
  assert.deepEqual(said(history(script('1'), script('2'), script('3', 'shops.py'))).map(row => row[2]), ['', 'script stock.py edited', 'script stock.py to shops.py']);
  const page = (more: RunContext) => ({ script: { name: '' }, profile: 'default', inputs: 'a', ...more });
  assert.deepEqual(said(history(page({}), page({ script: { name: 'daily', sha256: '1' } }), page({ script: { name: 'daily', sha256: '2' }, profile: 'shop-de' }), page({ script: { name: '' } }))).map(row => row[2]),
    ['', 'script daily added', 'script daily edited, account default to shop-de', 'script daily no longer used, account shop-de to default']);
  assert.deepEqual(said(history({ module: { id: 'kit-trends', sha256: '1' } }, { module: { id: 'kit-trends', sha256: '2' } }, { module: { id: 'kit-asin', sha256: '3' } })).map(row => row[2]), ['', 'module kit-trends edited', 'module kit-trends to kit-asin']);
  assert.deepEqual(said(history({ ...recipe('1.0.0'), packs: { 'site.github.com': '1.0.0', 'site.x.com': '2.0.0' } }, { ...recipe('1.0.0'), packs: { 'site.github.com': '1.1.0' } })).map(row => row[2]), ['', 'site pack github.com: 1.0.0 to 1.1.0']);
});

test('what is not known is no change: runs of 0.41, a run that failed early, a browser or a Waymark that is newer', () => {
  const known: RunContext = { waymark: '0.42.0', browser: 'chrome 159', recipe: { id: 'a', version: '1.0.0', hash: 'x' }, programs: { run: { file: 'a.py', sha256: '1' } }, packs: { 'site.x.com': '1' }, exit: 'US', inputs: 'i' };
  assert.equal(epochsOf([{ at: day(0), version: '0.41.0', moduleHash: 'old' }, { at: day(1), version: '0.41.0', moduleHash: 'other' }, { at: day(2), context: known }]).length, 1);
  // It never came to its program or its pages, so it knows less than the run before, and the one after knows the same as that.
  assert.equal(epochsOf(history(known, { waymark: '0.42.0', recipe: { id: 'a', version: '1.0.0' } }, undefined, known)).length, 1);
  assert.equal(epochsOf(history(known, { ...known, browser: 'chrome 160', waymark: '0.43.0' })).length, 1);
  // The last value that was known holds until another one is.
  assert.deepEqual(said(history(known, { ...known, exit: undefined }, { ...known, exit: 'DE' })), [['01', 2, ''], ['03', 1, 'exit United States to Germany']]);
  // A new version that does the same, or a copy of a recipe under another name, is the same method.
  assert.equal(epochsOf(history(known, { ...known, recipe: { id: 'a', version: '1.1.0', hash: 'x' } }, { ...known, recipe: { id: 'b', version: '1.0.0', hash: 'x' } })).length, 1);
  assert.deepEqual(epochsOf([]), []);
});

test('runs may come newest first, as the store has them, and a cause is looked for in the browser and Waymark too', () => {
  const runs = history({ inputs: 'a' }, { inputs: 'b' }, { inputs: 'b' });
  assert.deepEqual(epochsOf([...runs].reverse()).map(({ number, runs }) => [number, runs.map(({ at }) => at)]), [[1, [day(0)]], [2, [day(1), day(2)]]]);
  assert.equal(changesText(differences({ browser: 'chrome 159', exit: 'US' }, { browser: 'chrome 160', exit: 'US' }), words), 'browser chrome 159 to chrome 160');
  assert.equal(changesText(differences(contextOf({ version: '0.41.0' }), { waymark: '0.42.0', inputs: 'a' }), words), 'Waymark 0.41.0 to 0.42.0');
  const chinese = createTranslator('zh-CN');
  assert.equal(changeText({ part: 'exit', from: 'US', to: 'DE' }, { t: chinese.t, locale: 'zh-CN' }), '出口从美国换到德国');
  assert.equal(changeText({ part: 'profile', from: 'default', to: 'shop-de' }, { ...words, profile: name => name === 'shop-de' ? 'Shop Germany' : 'Default account' }), 'account Default account to Shop Germany');
});

const page: Plan = planSchema.parse({ enabled: false, name: 'Daily', time: '07:40', days: [1, 2, 3, 4, 5, 6, 7], timezone: 'UTC', url: 'https://example.org/a' });
const ended = async (store: ScheduleStore, id: string, count: number): Promise<Array<Record<string, any>>> => { for (let tries = 0; tries < 400; tries++) { const runs = store.history(id); if (runs.length >= count && runs.every(({ status }) => status !== 'running')) return runs; await new Promise(resolve => setTimeout(resolve, 10)); } throw new Error('the runs did not end'); };

test('the record of a page has its context whether the run went well or not, with the country of the exit and never its address', async t => {
  const book = new ExitBook({ profiles: {}, proxy: { default: 'direct' } } as never), store = new ScheduleStore(':memory:', plan => book.keyOf(plan.profile ?? 'default', plan.url));
  store.visits.exits = book;
  let fails = false;
  const scheduler = new Scheduler(store, async (plan, _signal, made) => {
    Object.assign(made!, { browser: 'chrome 159.0.1', script: { name: plan.script ?? '', sha256: 'steps' } });
    if (fails) throw new Error('gone');
    return { text: 'Hello', title: 'x', url: plan.url };
  });
  t.after(() => scheduler.stop());
  const id = store.save(page, Date.now());
  scheduler.run(id);
  await ended(store, id, 1);
  book.note('default', { international: { ip: '203.0.113.7', country: 'DE' } } as never);
  fails = true;
  scheduler.run(id);
  const [bad, good] = await ended(store, id, 2);
  assert.equal(bad.status, 'failed');
  assert.deepEqual([good.context.exit, bad.context.exit], [undefined, 'DE'], 'known once a browser start has measured it');
  assert.deepEqual({ ...bad.context, waymark: '', inputs: '' }, { waymark: '', inputs: '', script: { name: '', sha256: 'steps' }, profile: 'default', browser: 'chrome 159.0.1', exit: 'DE' });
  assert.ok(!JSON.stringify(bad).includes('203.0.113'));
  // Another address is another method; another name is not.
  store.save({ ...page, name: 'Renamed' }, Date.now(), id, store.list()[0].revision);
  scheduler.run(id);
  await ended(store, id, 3);
  store.save({ ...page, url: 'https://example.org/b' }, Date.now(), id, store.list()[0].revision);
  scheduler.run(id);
  assert.deepEqual(epochsOf(await ended(store, id, 4) as never).map(({ changed, runs }) => [changesText(changed, words), runs.length]), [['', 3], ['inputs changed', 1]]);
});

test('a plan whose pages leave from two countries has no exit, and a skipped time has no context', () => {
  const store = new ScheduleStore(':memory:', ({ url }) => new URL(url).hostname);
  store.visits.exits = { group: key => [key], idOf: key => key, countryOf: key => ({ 'a.example': 'DE', 'b.example': 'DE', 'c.example': 'US' })[key] };
  const list = (...hosts: string[]) => planSchema.parse({ ...page, url: undefined, items: hosts.map(host => ({ name: host, url: `https://${host}/` })), visits: 2 });
  assert.deepEqual([list('a.example', 'b.example'), list('a.example', 'c.example'), list('a.example', 'd.example')].map(plan => store.exitCountry(plan)), ['DE', undefined, undefined]);
  const now = Date.parse('2026-12-28T08:00Z'), id = store.save({ ...page, enabled: true }, now - 86_400_000);
  store.skip(id, now, { code: 'NOTHING_NEW', message: 'nothing_new' });
  assert.equal(store.history(id)[0].context, undefined);
  store.close();
});

function lab(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-context-')), config = { ...loadConfig('server', { quiet: true }) };
  config.settingsFile = join(dir, 'settings.json');
  useSecretStore(fakeSecretStore(dir, join(dir, 'test-keys')).store);
  Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), restoreWorkspace: false });
  Object.assign(config.audit, { directory: join(dir, 'audit'), captureScreenshots: false });
  Object.assign(config.challenge, { ocrPrewarm: 'off', maxOcrAttempts: 0 });
  const capabilities = createLocalCapabilities(config), runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities), challenges = new ChallengeBroker(runtime, config, capabilities), recipes = recipesOf(runtime, challenges);
  const store = new ScheduleStore(join(dir, 'schedules.sqlite')), scheduler = new Scheduler(store, async () => { throw new Error('no pages'); }, undefined, () => true, Date.now, undefined, {}, createModuleRunner(runtime, pluginsOf(runtime, challenges).runtime));
  recipes.useScheduler(scheduler, scheduleService(scheduler, { scripts: async () => [], profiles: () => [{ name: 'default' }], modules: NO_MODULES, now: Date.now }));
  t.after(async () => { await scheduler.stop(); await runtime.close(); await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }); });
  return { dir, recipes, store, scheduler };
}

test('a script that was edited between two runs is named, also when the run after it failed; what it was told stays out', async t => {
  const { dir, recipes, store, scheduler } = lab(t), person = { person: true, label: 'console', via: 'console' as const }, file = join(dir, 'stock.mjs');
  const write = (more = '') => writeFileSync(file, `// waymark input shop (text): Shop\n// waymark input key (secret): Key\nconsole.log(JSON.stringify({ rows: [{ a: 1 }] }));${more}`);
  write();
  const { id } = await recipes.mounted.add(await recipes.mounted.inspect({ path: file }), person) as { id: string };
  const { id: schedule } = await recipes.schedule(id, { inputs: { shop: 'corner shop', key: 'hunter2' }, enabled: false }, person) as { id: string };
  scheduler.run(schedule);
  await ended(store, schedule, 1);
  write(' process.exit(3);');
  scheduler.run(schedule);
  const [bad, good] = await ended(store, schedule, 2);
  assert.deepEqual([good.status, bad.status], ['succeeded', 'failed'], bad.message);
  assert.equal(changesText(differences(good.context, bad.context), words), 'script stock.mjs edited');
  assert.equal(good.context.profile, undefined, 'it opens no page');
  assert.ok(!JSON.stringify([good.context, bad.context]).match(/hunter2|corner shop|wm-context/), JSON.stringify(good.context));
  // The run has the same in its own record, for who looks at it there or started it by hand.
  const receipt = recipes.receipt(String(good.recipeRun ?? good.result.recipeRun));
  assert.deepEqual(receipt.context, good.context);
  // Another key asks the same of the shop; another shop does not.
  const inputsOf = async (inputs: Record<string, unknown>) => (await recipes.run(id, { inputs }, person)).context!.inputs;
  const first = await inputsOf({ shop: 'a', key: '1111' });
  assert.equal(await inputsOf({ shop: 'a', key: '2222' }), first);
  assert.notEqual(await inputsOf({ shop: 'b', key: '1111' }), first);
});

test('a strategy names the site packs it read by, and no exit: its visitors change theirs on purpose', async t => {
  const { recipes } = lab(t), person = { person: true, label: 'console', via: 'console' as const };
  recipes.collecting.collect = async () => ({ summary: 'nothing new', blocks: [], hits: [], counts: { asked: 2, read: 2, rows: 0 } });
  const { context } = await recipes.run('watch.hot-lists', { inputs: { sites: ['github.com', 'weibo.com'] } }, person);
  assert.deepEqual(Object.keys(context!.packs!).sort(), ['site.github.com', 'site.weibo.com']);
  assert.deepEqual([context!.exit, context!.profile, context!.browser, context!.recipe!.id], [undefined, undefined, undefined, 'watch.hot-lists']);
  assert.match(context!.packs!['site.github.com'], /^\d+\.\d+/);
});
