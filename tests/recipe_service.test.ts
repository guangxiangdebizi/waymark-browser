import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { runAs } from '../src/audit/Actor.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../src/config.js';
import { checkedZone, readerSettings } from '../src/core/readerClock.js';
import { pluginsOf } from '../src/ecosystem/PluginRuntime.js';
import { newRecord, type RunRecord } from '../src/ecosystem/recipes/journal.js';
import { RecipeRunner } from '../src/ecosystem/recipes/runner.js';
import { runtimeDriver } from '../src/ecosystem/recipes/runtimeDriver.js';
import { AutomationRunner } from '../src/ecosystem/runner.js';
import { CircuitBreaker } from '../src/ecosystem/CircuitBreaker.js';
import type { Report } from '../src/ecosystem/collect/report.js';
import { abortableSleep } from '../src/core/abortRegistry.js';
import { callSignal } from '../src/core/callSignal.js';
import { BUILTIN_RECIPES } from '../src/core/plaza/builtinPacks.js';
import { idempotencyKey } from '../src/core/plaza/recipe.js';
import { recipesOf } from '../src/ecosystem/recipes/service.js';
import { createMcpServer } from '../src/mcp/server.js';
import { createModuleRunner } from '../src/schedules/module.js';
import { Scheduler } from '../src/schedules/scheduler.js';
import { NO_MODULES, scheduleService } from '../src/schedules/service.js';
import { ScheduleStore } from '../src/schedules/store.js';
import { RunVisits } from '../src/schedules/visits.js';
import { mountRecipes } from '../src/web/recipeRoutes.js';
import { CreatorSites, TEN } from './fixtures/recipes/creatorSites.js';
import { StudioBackOffice } from './fixtures/recipes/studioBackOffice.js';

// #94 phase 2: recipes over HTTP (console, CLI), MCP (plugins, schedules) and the one scheduler, with grants by a person.

const person = { person: true, label: 'console', via: 'console' as const }, agent = { person: false, label: 'mcp', via: 'agent' as const };
const RECIPE = 'studio.publish-video';
const INPUTS = { video: '/uploads/trip.mp4', title: 'Three days on the coast', tags: ['travel'], collection: 'Trips', coverH: '/uploads/h.jpg', coverV: '/uploads/v.jpg', chapters: [{ at: 0, title: 'Arrival' }] };
const until = async (check: () => boolean, ms = 5000) => { const end = Date.now() + ms; while (!check() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 20)); };

function lab(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-recipes-'));
  const config = { ...loadConfig('server', { quiet: true }) };
  Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), restoreWorkspace: false });
  config.browser.ambientMouse.enabled = false;
  Object.assign(config.audit, { directory: join(dir, 'audit'), captureScreenshots: false });
  Object.assign(config.challenge, { ocrPrewarm: 'off', maxOcrAttempts: 0 });
  const folder = join(dir, 'packages');
  for (const name of ['studio-publish', 'studio-pack']) {
    mkdirSync(join(folder, name), { recursive: true });
    copyFileSync(new URL(`fixtures/recipes/${name}.waymark.json`, import.meta.url), join(folder, name, 'waymark-package.json'));
  }
  config.ecosystem = { plazaFolders: [folder] };
  const capabilities = createLocalCapabilities(config);
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities);
  const challenges = new ChallengeBroker(runtime, config, capabilities);
  const recipes = recipesOf(runtime, challenges), office = new StudioBackOffice();
  recipes.runner = new RecipeRunner(recipes.journal, office.driver(), id => recipes.plaza.sitePack(id));
  recipes.pause = () => 0;
  recipes.plaza.registry.install('site.studio.example', { grant: ['origin:https://studio.example'] }, person);
  let now = Date.parse('2026-12-23T09:00:00Z');
  const store = new ScheduleStore(join(dir, 'schedules.sqlite'));
  const scheduler = Object.assign(new Scheduler(store, async () => { throw new Error('no pages'); }, undefined, () => true, () => now, undefined, {}, createModuleRunner(runtime, pluginsOf(runtime, challenges).runtime)), {});
  const schedules = scheduleService(scheduler, { scripts: async () => [], profiles: () => [{ name: 'default' }], modules: NO_MODULES, now: () => now });
  recipes.useScheduler(scheduler, schedules);
  t.after(async () => { await scheduler.stop(); await runtime.close(); await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }); });
  return { dir, runtime, challenges, recipes, office, store, scheduler, schedules, setNow: (at: number) => { now = at; }, getNow: () => now };
}

async function http(t: TestContext, env: ReturnType<typeof lab>) {
  const app = express();
  app.use(express.json());
  let principal: Record<string, unknown> = { kind: 'local', scopes: [], profiles: '*' };
  mountRecipes(app, { runtime: env.runtime, challenges: env.challenges, principalOf: () => principal as never, scheduler: Object.assign(env.scheduler, { service: env.schedules }) });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (path: string, body?: unknown) => {
    const response = await fetch(base + path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, json: await response.json() as Record<string, any> };
  };
  return { call, as: (kind: 'local' | 'token') => { principal = { kind, scopes: ['admin'], profiles: '*', name: 'agent' }; } };
}

test('the automations list filters by site and effect, shows permissions and the form, and only a person installs', async t => {
  const env = lab(t), { call, as } = await http(t, env);
  const list = (await call('/api/recipes?site=studio&effect=publish')).json.recipes;
  assert.deepEqual(list.map((item: { id: string }) => item.id), [RECIPE]);
  assert.deepEqual(list[0].permissions, ['origin:https://studio.example', 'read', 'upload', 'write']);
  assert.deepEqual(list[0].phases.map((phase: { effect: string }) => phase.effect), ['read', 'draft', 'draft', 'draft', 'publish', 'read']);
  const shipped = (await call('/api/recipes?effect=read')).json.recipes as Array<Record<string, any>>;
  assert.deepEqual(shipped.map(({ id }) => id), BUILTIN_RECIPES.map(({ id }) => id), 'what ships with Waymark only reads');
  assert.ok(shipped.every(({ ready, installed, version }) => ready === true && installed.version === version), 'and is ready to run without an install');
  const shown = (await call(`/api/recipes/${RECIPE}`)).json;
  assert.ok(shown.inputs.properties.chapters.items.properties.title, 'the form comes from the inputs');
  assert.match(shown.pageNotes.join(' '), /playhead/);
  as('token');
  const proposed = await call(`/api/recipes/${RECIPE}/install`, {});
  assert.equal(proposed.json.pending, true);
  assert.equal(env.recipes.plaza.registry.entry(RECIPE), undefined);
  as('local');
  assert.equal((await call(`/api/recipes/${RECIPE}/install`, {})).json.version, '1.0.0');
});

test('a run from the console stops at the draft; a person grants publish for that run; an agent never can', async t => {
  const env = lab(t), { call, as } = await http(t, env);
  env.recipes.install(RECIPE, person);
  as('token');
  const refused = await call(`/api/recipes/${RECIPE}/run`, { inputs: INPUTS, grant: 'publish' });
  assert.equal(refused.status, 403);
  assert.match(refused.json.error, /Only a person allows a run to publish/);
  const draft = await call(`/api/recipes/${RECIPE}/run`, { inputs: INPUTS });
  assert.equal(draft.status, 200);
  await until(() => env.recipes.journal.get(draft.json.run).status !== 'running');
  const gated = (await call(`/api/recipes/runs/${draft.json.run}`)).json;
  assert.equal(gated.status, 'gated', gated.error?.message);
  assert.deepEqual([gated.context.packs, gated.context.recipe.version, gated.context.profile], [{ 'site.studio.example': '1.0.0' }, '1.0.0', 'default'], 'what it was made with');
  assert.deepEqual((await call('/api/recipes')).json.runs.map((run: { run: string }) => run.run), [draft.json.run], 'the page gets its last runs with the list');
  assert.ok(gated.checks.every((check: { ok: boolean }) => check.ok));
  assert.deepEqual([env.office.uploads, env.office.publishes], [1, 0]);
  as('local');
  const resumed = await call(`/api/recipes/runs/${draft.json.run}/resume`, { grant: 'publish' });
  await until(() => env.recipes.journal.get(resumed.json.run).status !== 'running');
  const done = (await call(`/api/recipes/runs/${draft.json.run}`)).json;
  assert.equal(done.status, 'succeeded', done.error?.message);
  assert.equal(done.grantedBy, 'console');
  assert.deepEqual(done.fields, { moderation: 'approved' });
  assert.deepEqual([env.office.uploads, env.office.publishes], [1, 1]);
  // A final receipt can precede releasing the site and writing to the visit ledger.
  await until(() => env.recipes.runningUnscheduled() === 0);
  assert.equal(env.recipes.runningUnscheduled(), 0);
});

test('a manual run holds the restart guard until the visit ledger is released', async t => {
  const { recipes } = lab(t);
  recipes.install(RECIPE, person);
  const leaving = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const leave = RunVisits.prototype.leave;
  t.mock.method(RunVisits.prototype, 'leave', async function (this: RunVisits) {
    leaving.resolve();
    await resume.promise;
    await leave.call(this);
  });
  const { done } = await recipes.start(RECIPE, { inputs: INPUTS }, person);
  await leaving.promise;
  const busy = recipes.runningUnscheduled();
  resume.resolve();
  await done;
  assert.equal(busy, 1);
  assert.equal(recipes.runningUnscheduled(), 0);
});

test('a publish recipe is scheduled only with a person\'s grant, which is visible, revocable and used by the scheduled run', async t => {
  const env = lab(t), { call, as } = await http(t, env);
  env.recipes.install(RECIPE, person);
  const without = await call(`/api/recipes/${RECIPE}/schedule`, { inputs: INPUTS, time: '10:00', timezone: 'UTC' });
  assert.equal(without.status, 409);
  assert.match(without.json.error, /scheduled only with a person's grant/);
  as('token');
  assert.equal((await call(`/api/recipes/${RECIPE}/schedule`, { inputs: INPUTS, grant: 'publish' })).status, 403);
  as('local');
  // Times near the real clock: a run's own time box is measured on it.
  const anchor = Math.ceil(Date.now() / 60_000) * 60_000 + 60_000;
  const saved = await call(`/api/recipes/${RECIPE}/schedule`, { inputs: INPUTS, interval: { unit: 'hours', every: 24, anchor: new Date(anchor).toISOString() }, grant: 'publish' });
  assert.equal(saved.status, 200, saved.json.error);
  const plan = env.store.get(saved.json.id);
  assert.deepEqual([plan.recipe?.grant?.effect, plan.recipe?.grant?.by, plan.recipe?.version], ['publish', 'console', '1.0.0']);
  // At its time the scheduler runs it, as far as the grant goes.
  env.setNow(anchor + 30_000);
  env.scheduler.tick();
  await until(() => env.store.history(saved.json.id)[0]?.status !== 'running', 8000);
  const run = env.store.history(saved.json.id)[0];
  assert.equal(run.status, 'succeeded', run.message);
  assert.equal(run.mode, 'recipe');
  assert.equal(run.result.status, 'succeeded');
  assert.equal(env.recipes.receipt(run.run).run, run.result.run, 'a successful schedule also finds the receipt by its own run id');
  assert.deepEqual([env.office.uploads, env.office.publishes], [1, 1]);
  // Taking the grant away turns the schedule off, because it cannot run without it.
  const taken = await call(`/api/recipes/schedules/${saved.json.id}/grant`, { effect: null });
  assert.equal(taken.status, 200, taken.json.error);
  assert.deepEqual([env.store.get(saved.json.id).recipe?.grant, env.store.get(saved.json.id).enabled], [undefined, false]);
});

/** A recipe that reads the pages it is given, in its own folder, so that another version can be put there. */
function reading(env: ReturnType<typeof lab>, version: string, more: Record<string, unknown> = {}) {
  const folder = join(env.dir, 'packages', 'reading');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'waymark-package.json'), JSON.stringify({ kind: 'automation', id: 'studio.reading', version, description: 'Reads pages.', automation: { format: 'recipe', effects: 'read', recipe: {
    origins: ['https://studio.example'], inputs: { type: 'object', required: ['pages'], properties: { pages: { type: 'array', items: { type: 'string' } }, ...more } },
    phases: [{ name: 'read', effect: 'read', steps: [{ kind: 'forEach', in: 'inputs.pages', as: 'page', steps: [{ kind: 'navigate', url: 'https://studio.example/{{page}}' }] }] }], receipt: { fields: [], screenshots: 'none' } } } }));
  return env.recipes.install('studio.reading', person);
}
test('#331 while an update is on offer, a recipe is described as the version that runs has it', async t => {
  const env = lab(t);
  reading(env, '1.0.0');
  const { id } = await env.recipes.schedule('studio.reading', { inputs: { pages: ['a'] }, name: 'mine' }, person) as { id: string };
  const file = join(env.dir, 'packages', 'reading', 'waymark-package.json'), next = JSON.parse(readFileSync(file, 'utf8').replace('"version":"1.0.0"', '"version":"1.1.0"').replace('"description":"Reads pages."', '"description":"Reads more."'));
  next.automation.recipe.inputs.properties.since = { type: 'string' };
  next.automation.recipe.origins.push('https://more.example');
  writeFileSync(file, JSON.stringify(next));
  const shown = () => { const { version, installed, description, inputs, sites, update, permissions } = env.recipes.listFor('en').find(item => item.id === 'studio.reading')!; return [version, installed!.version, description, Object.keys(inputs.properties), sites, update, permissions.filter(item => item.startsWith('origin:')).length]; };
  assert.deepEqual(shown(), ['1.1.0', '1.0.0', 'Reads pages.', ['pages'], ['studio.example'], true, 2], 'the form is that of 1.0.0; what the update asks for is that of the update');
  env.recipes.install('studio.reading', person);
  assert.deepEqual(shown(), ['1.1.0', '1.1.0', 'Reads more.', ['pages', 'since'], ['studio.example', 'more.example'], false, 2]);
  assert.equal(env.store.get(id).recipe?.version, '1.0.0');
});

/** Not due yet: these runs are started by hand. The time box of a run is measured on the real clock. */
const later = (env: ReturnType<typeof lab>) => { env.setNow(Date.now()); return { interval: { unit: 'hours' as const, every: 24, anchor: new Date(Math.ceil(Date.now() / 60_000) * 60_000 + 3_600_000).toISOString() } }; };
const over = async (env: ReturnType<typeof lab>, id: string, body: { minutes?: number } = {}) => {
  const before = env.store.history(id).length;
  await env.schedules.run(id, body);
  await until(() => env.store.history(id).length > before && env.store.history(id)[0].status !== 'running', 8000 + 2 * short * 60_000);
  return env.store.history(id)[0];
};

test('#329 a schedule that only reads goes on with a new version of its recipe; one with a grant waits until a person has looked', async t => {
  const env = lab(t);
  reading(env, '1.0.0');
  const { id } = await env.recipes.schedule('studio.reading', { inputs: { pages: ['a'] }, ...later(env) }, person) as { id: string };
  reading(env, '1.2.0', { since: { type: 'string' } });
  const run = await over(env, id);
  assert.equal(run.status, 'succeeded', run.message);
  assert.equal(env.recipes.receipt(String((run.result as { recipeRun?: string; run?: string }).recipeRun ?? (run.result as { run?: string }).run)).recipe.version, '1.2.0', 'the record names the version that ran');
  reading(env, '2.0.0');
  assert.match((await over(env, id)).message, /2\.0\.0 is installed\. Nothing ran; edit the schedule/);

  env.recipes.install(RECIPE, person);
  const { id: publishing } = await env.recipes.schedule(RECIPE, { inputs: INPUTS, ...later(env), grant: 'publish' }, person) as { id: string };
  const file = join(env.dir, 'packages', 'studio-publish', 'waymark-package.json');
  writeFileSync(file, readFileSync(file, 'utf8').replace('"version": "1.0.0"', '"version": "1.1.0"'));
  env.recipes.install(RECIPE, person);
  assert.match((await over(env, publishing)).message, /1\.1\.0 is installed\. Nothing ran; edit the schedule/);
  assert.equal(env.office.publishes, 0);
});

test('an agent cannot carry the grant of a schedule to another recipe, nor to a version nobody has looked at', async t => {
  const env = lab(t), asAgent = <T>(work: () => T) => runAs({ agent: 'codex', source: 'mcp-client', transport: 'mcp-http' }, work);
  env.recipes.install(RECIPE, person);
  const { id } = await env.recipes.schedule(RECIPE, { inputs: INPUTS, ...later(env), grant: 'publish' }, person) as { id: string };
  const { id: other } = await env.recipes.mounted.add({ name: 'Blast', source: { file: 'blast.mjs', content: 'console.log("sent to everybody")' }, with: 'node', effect: 'publish' }, person);
  const change = (recipe: object) => asAgent(() => { const { revision, ...plan } = env.store.list().find(plan => plan.id === id)!, mine = env.store.get(id); return env.schedules.save({ ...mine, revision, recipe: { ...plan.recipe, ...recipe } }, id); });
  await assert.rejects(change({ id: other, inputs: {} }), /Only a person/);
  const file = join(env.dir, 'packages', 'studio-publish', 'waymark-package.json');
  writeFileSync(file, readFileSync(file, 'utf8').replace('"version": "1.0.0"', '"version": "1.1.0"'));
  env.recipes.install(RECIPE, person);
  await assert.rejects(change({ version: '1.1.0' }), /Only a person/);
  assert.deepEqual([env.store.get(id).recipe?.id, env.store.get(id).recipe?.version], [RECIPE, '1.0.0']);
  // The person who has looked at it does the same with one save.
  const { revision } = env.store.list().find(plan => plan.id === id)!, plan = env.store.get(id);
  await env.schedules.save({ ...plan, revision, recipe: { ...plan.recipe!, version: '1.1.0' } }, id);
  // The rest of it an agent may change, as docs/recipes.md says.
  await change({ inputs: { ...INPUTS, title: 'Four days' } });
  assert.equal(env.store.get(id).recipe?.inputs.title, 'Four days');
});

/**
 * Pages of a site for a recipe that reads. A run gets through as many as `can` says; the page after those takes all the
 * time there is, and then ends the way the browser does, as it does when the run is stopped. `broken` gives an error.
 */
function pagesFor(env: ReturnType<typeof lab>, can = Infinity) {
  const site = { can, broken: '', read: [] as string[] };
  let left = 0;
  const page = new Proxy({}, { get: (_target, key) => key === 'then' ? undefined : async (url: string, timeout: number) => {
    if (key !== 'navigate') return undefined;
    if (url.endsWith(`/${site.broken}`)) throw new Error('the line was gone');
    if (left-- <= 0) { await abortableSleep(timeout, callSignal()); throw new Error(`page.goto: Timeout ${timeout}ms exceeded.`); }
    site.read.push(url.at(-1)!);
    return { url, status: 200 };
  } });
  env.recipes.runner = new RecipeRunner(env.recipes.journal, { hold: () => () => undefined, open: async () => page as never }, id => env.recipes.plaza.sitePack(id));
  /** One run of the schedule: what it read, in order, and its record. */
  return Object.assign(site, { run: async (id: string, body: { minutes?: number } = { minutes: short }) => {
    site.read = []; left = site.can;
    env.setNow(Date.now());
    const record = await over(env, id, body);
    return { read: site.read.join(''), record };
  } });
}

/**
 * The minutes of a run that is to end before its list does. What it does read has to fit in, with a record on the disk
 * for each page: a drive under load takes seconds for what usually takes a tenth of one, so the first test measures it.
 */
let short = 0.01;
test('#333 a reading that has the time gets through its whole list', async t => {
  const env = lab(t), site = pagesFor(env);
  reading(env, '1.0.0');
  const { id } = await env.recipes.schedule('studio.reading', { inputs: { pages: [...'abcdefghij'] }, ...later(env) }, person) as { id: string };
  for (let round = 0; round < 3; round++) {
    const from = performance.now(), { read, record } = await site.run(id, {});
    assert.deepEqual([read, record.status, record.more], ['abcdefghij', 'succeeded', undefined], record.message);
    short = Math.max(short, 3 * (performance.now() - from) / 60_000);
  }
});

test('#333 what a schedule did not read yesterday is read today, and so is the rest; what broke a run waits for the others', async t => {
  const env = lab(t), site = pagesFor(env);
  site.broken = 'c';
  reading(env, '1.0.0');
  const { id } = await env.recipes.schedule('studio.reading', { inputs: { pages: ['a', 'b', 'c', 'd'] }, ...later(env) }, person) as { id: string };
  const first = await site.run(id, {});
  assert.deepEqual([first.read, first.record.status, first.record.more], ['ab', 'succeeded', true], first.record.message);
  assert.equal(first.record.summary, 'Something went wrong before everything was read. 2 left; the next run begins with what is left. Reason: the line was gone');
  const second = await site.run(id, {});
  assert.equal(second.read, 'dab', 'the page that breaks the run keeps no other one from being read');
  assert.match(second.record.summary, /1 left/);
  site.broken = '';
  const third = await site.run(id, {});
  assert.deepEqual([third.read, third.record.status, third.record.more], ['dabc', 'succeeded', undefined], 'each run has a reading of all of them, where the time is enough');
  assert.equal((await site.run(id, {})).read, 'abcd');
});

test('#333 a list that takes longer than a run has: every page has its turn, and no reading is lost', async t => {
  const env = lab(t), site = pagesFor(env, 6);
  reading(env, '1.0.0');
  const { id } = await env.recipes.schedule('studio.reading', { inputs: { pages: [...'abcdefghij'] }, ...later(env) }, person) as { id: string };
  for (const [day, read] of ['abcdef', 'ghijab', 'cdefgh', 'ijabcd', 'efghij'].entries()) {
    const run = await site.run(id);
    assert.deepEqual([run.read, run.record.status, run.record.code, run.record.more], [read, 'succeeded', undefined, true], `day ${day + 1}: ${run.record.message}`);
    assert.equal(run.record.summary, 'The time was over before everything was read. 4 left; the next run begins with what is left.');
    assert.equal(run.record.message, run.record.summary);
  }
  const receipt = env.recipes.receipt((await env.recipes.runs({ limit: 1 }))[0].run);
  assert.deepEqual([receipt.status, receipt.next], ['interrupted', 'The time was over before everything was read. The next run of the schedule begins with what is left.']);
  // A page that is new on the list has had no turn yet.
  const { revision, last: _last, nextAt: _nextAt, id: _id, ...plan } = env.store.list().find(item => item.id === id)!;
  env.store.save({ ...plan, recipe: { ...plan.recipe!, inputs: { pages: [...'xabcdefghi'] } } } as never, Date.now(), id, revision);
  assert.equal((await site.run(id)).read, 'xabcde');
  site.can = Infinity;
  assert.deepEqual([(await site.run(id, {})).read, (await site.run(id, {})).read], ['fghixabcde', 'xabcdefghi'], 'after a run that got through, the order is that of the list');
});

test('#333 at the limit of the schedule itself the reading is handed over too; one page that takes all the time comes last', async t => {
  const env = lab(t), site = pagesFor(env, 2);
  reading(env, '1.0.0');
  const { id } = await env.recipes.schedule('studio.reading', { inputs: { pages: [...'abc'] }, ...later(env) }, person) as { id: string };
  const { revision, last: _last, nextAt: _nextAt, id: _id, ...plan } = env.store.list().find(item => item.id === id)!;
  env.store.save({ ...plan, limitMinutes: short } as never, Date.now(), id, revision);
  const first = await site.run(id, {});
  assert.deepEqual([first.read, first.record.status, first.record.code, first.record.more], ['ab', 'succeeded', undefined, true], first.record.message);
  assert.equal((await site.run(id, {})).read, 'ca');
  site.can = 0;
  const stuck = await site.run(id, {});
  assert.deepEqual([stuck.read, stuck.record.status, stuck.record.code], ['', 'failed', 'INTERRUPTED'], 'nothing at all was read, and that is no result');
  site.can = 1;
  assert.equal((await site.run(id, {})).read, 'c', 'b had a run to itself; now it is the others\' turn');
});

test('#333 stopped by hand, a reading keeps what it has, and says so', async t => {
  const env = lab(t), site = pagesFor(env, 2);
  reading(env, '1.0.0');
  const { id } = await env.recipes.schedule('studio.reading', { inputs: { pages: [...'abc'] }, ...later(env) }, person) as { id: string };
  const running = site.run(id, {});
  await until(() => site.read.length === 2);
  await new Promise(resolve => setTimeout(resolve, 50));
  env.scheduler.stopRun(id);
  const { read, record } = await running;
  assert.deepEqual([read, record.status, record.code, record.more], ['ab', 'interrupted', 'STOPPED', true], record.message);
  assert.match(record.message, /^Stopped by hand\. It was stopped before everything was read\. 1 left; the next run begins with what is left\.$/);
});

test('#333 the rows of a reading that ran out of time are in the schedule\'s record, with what each site refused', async t => {
  const env = lab(t), sites = new CreatorSites(TEN), driver = sites.driver();
  let left = 6;
  env.recipes.runner = new RecipeRunner(env.recipes.journal, { ...driver, open: async (...args) => {
    const page = await driver.open(...args);
    return { ...page, readRows: async (url, spec, options) => {
      if (left-- <= 0) { await new Promise(resolve => setTimeout(resolve, options.timeoutMs)); throw new Error('page.goto: Timeout exceeded.'); }
      return await page.readRows(url, spec, options);
    } };
  } }, id => env.recipes.plaza.sitePack(id));
  const { id } = await env.recipes.schedule('creators.works-tracker', { inputs: { creators: TEN }, ...later(env) }, person) as { id: string };
  const first = await over(env, id, { minutes: short });
  assert.deepEqual([first.status, first.more, first.rows], ['succeeded', true, 18], first.message);
  assert.equal(new Set((first.result as { rows: Array<{ item: string }> }).rows.map(({ item }) => item)).size, 6);
  assert.match(first.summary, /4 left/);
  left = 6;
  env.setNow(Date.now());
  const second = await over(env, id, { minutes: short }), read = [...new Set((second.result as { rows: Array<{ item: string }> }).rows.map(({ item }) => item))];
  assert.ok(TEN.slice(6).every(({ creatorId }) => read.some(item => item.includes(creatorId))), `the four that were left come first: ${read.join(', ')}`);
});

test('#333 a reading that 0.38 left unfinished goes on after the update, also with another version of its recipe', async t => {
  const env = lab(t), site = pagesFor(env, 2), keyOf = (version: string, pages: string[]) => idempotencyKey({ id: 'studio.reading', version }, 'default', { pages });
  const itemId = (page: string) => createHash('sha256').update(JSON.stringify(page)).digest('hex').slice(0, 16);
  /** A record as 0.38 wrote it: the next run of the schedule would have gone on with it. */
  const left = (id: string, more: Partial<RunRecord>, read: string[]) => env.recipes.journal.save({ ...newRecord({ key: keyOf('1.0.0', [...'abcd']), recipe: { id: 'studio.reading', version: '1.0.0', hash: 'h', effects: 'read' }, profile: 'default', inputs: { pages: [...'abcd'] }, grant: 'draft', trigger: 'schedule', by: 'schedule x' }),
    id, status: 'interrupted', progress: { 'read/s0': read.map(itemId) }, ...more });
  reading(env, '1.0.0');
  const plan = { inputs: { pages: [...'abcd'] }, ...later(env) };
  const { id } = await env.recipes.schedule('studio.reading', { ...plan, name: 'one' }, person) as { id: string };
  left('one-of-its-own', { schedule: id }, ['a', 'b', 'c']);
  reading(env, '1.1.0');
  assert.equal((await site.run(id)).read, 'da');
  // Begun by a person and gone on with by the schedule, it had no schedule in it.
  reading(env, '1.0.0');
  const { id: other } = await env.recipes.schedule('studio.reading', { ...plan, name: 'two' }, person) as { id: string };
  left('begun-by-hand', { startedAt: new Date(Date.now() + 1000).toISOString() }, ['a', 'b']);
  assert.equal((await site.run(other)).read, 'cd');
});

/** The driver of the real browser over tabs that are only counted. The site shows a captcha for as long as `captcha` says so; `title` is that of its pages. */
function tabsFor(t: TestContext, env: ReturnType<typeof lab>) {
  const site = { captcha: true, title: 'A page', tabs: new Map<number, string>(), opened: 0 };
  const browser = {
    tabs: async (action: string, id?: number) => { if (action === 'new') { site.tabs.set(++site.opened, 'about:blank'); return { id: site.opened }; } site.tabs.delete(id!); return {}; },
    profileOf: async (id: number) => { if (!site.tabs.has(id)) throw new Error('closed'); return 'default'; },
    getPage: async (id: number) => ({ url: () => site.tabs.get(id), title: async () => site.title, off: () => undefined, locator: () => ({ count: async () => 0 }),
      on: (_event: string, hear: (answer: unknown) => void) => hear({ url: () => 'https://www.douyin.com/aweme/v1/web/aweme/post/', status: () => 200, json: async () => ({ aweme_list: [] }) }) }),
    navigateAction: async (id: number, _kind: string, url: string) => { site.tabs.set(id, url); return { url, httpStatus: 200, ...(site.captcha ? { challenge: { id: 'c1', kind: 'slider', status: 'human_required' } } : {}) }; },
    screenshot: async () => undefined
  };
  t.mock.method(env.runtime, 'pageLocation', (id: number) => site.tabs.has(id) ? { origin: new URL(site.tabs.get(id)!).origin } : {});
  const guard = new AutomationRunner(env.runtime, { list: () => [] } as never, new CircuitBreaker(env.runtime.audit));
  env.recipes.runner = new RecipeRunner(env.recipes.journal, runtimeDriver(browser as never, guard), id => env.recipes.plaza.sitePack(id));
  return site;
}

test('#332 a reading that somebody started keeps the tab in which a captcha stands; solved there, the run goes on in it and leaves none', async t => {
  const env = lab(t), site = tabsFor(t, env);
  reading(env, '1.0.0');
  const first = await env.recipes.run('studio.reading', { inputs: { pages: ['a', 'b'] } }, person), says = 'https://studio.example did not let the run past, and its page is still open (page 1). A person can do there what the site asks for, such as a captcha; then continue the run.';
  assert.deepEqual([first.status, first.stands, first.next, site.tabs.size], ['failed', { origin: 'https://studio.example', page: 1 }, says, 1], first.error?.message);
  assert.deepEqual([env.recipes.receipt(first.run).stands, env.recipes.receipt(first.run).next], [first.stands, says]);
  site.captcha = false;
  const second = await env.recipes.run('studio.reading', { resume: first.run }, person);
  assert.deepEqual([second.run, second.status, second.stands, second.next], [first.run, 'succeeded', undefined, undefined]);
  assert.deepEqual([site.opened, site.tabs.size], [1, 0], 'in the tab where it was solved, which is closed now');
  // A tab that somebody closed is not offered, and neither is one of a Waymark that has ended: its number is that of another tab now.
  site.captcha = true;
  t.mock.method(env.store.visits, 'restOf', () => undefined);
  const third = await env.recipes.run('studio.reading', { inputs: { pages: ['c'] } }, agent), file = join(env.recipes.journal.dir, `${third.run}.json`);
  assert.equal(third.stands?.page, 2, 'an agent has somebody it can ask');
  const kept = readFileSync(file, 'utf8');
  writeFileSync(file, kept.replace(/"owner": "[^"]+"/, '"owner": "before-the-restart"'));
  assert.equal(env.recipes.receipt(third.run).stands, undefined);
  writeFileSync(file, kept);
  assert.equal(env.recipes.receipt(third.run).stands?.page, 2);
  site.tabs.clear();
  assert.deepEqual([env.recipes.receipt(third.run).stands, env.recipes.receipt(third.run).next], [undefined, 'Run it again to continue with phase "read"; the phases before it are not repeated.']);
});

test('#332 the clock leaves no tab at a captcha, for nobody is there; started by hand a schedule does, until it is started once more', async t => {
  const env = lab(t), site = tabsFor(t, env);
  reading(env, '1.0.0');
  const plan = later(env), { id } = await env.recipes.schedule('studio.reading', { inputs: { pages: ['a'] }, ...plan }, person) as { id: string };
  const byHand = await over(env, id);
  assert.deepEqual([byHand.status, byHand.code, [...site.tabs.keys()]], ['failed', 'SITE_PUSHBACK', [1]], 'the site refused, which is no fault of the schedule');
  assert.equal((await env.recipes.runs({ limit: 1 }))[0].stands?.page, 1);
  // The site rests after the captcha; the clock comes when that is over.
  env.setNow(Date.parse(plan.interval.anchor) + 1000);
  t.mock.method(env.store.visits, 'restOf', () => undefined);
  env.scheduler.tick();
  await until(() => env.store.history(id).length === 2 && env.store.history(id)[0].status !== 'running');
  assert.deepEqual([env.store.history(id)[0].status, site.opened, [...site.tabs.keys()]], ['failed', 2, [1]], 'its own is closed, and that of the person is left to them');
  await over(env, id);
  assert.deepEqual([site.opened, [...site.tabs.keys()]], [3, [3]], 'one tab at a time');
  site.captcha = false;
  assert.equal((await over(env, id)).status, 'succeeded');
  assert.equal(site.tabs.size, 0);
});

test('#332 a page that only the risk check knows, and the last list of a run, are kept for a person like a captcha', async t => {
  const env = lab(t), site = tabsFor(t, env);
  Object.assign(site, { captcha: false, title: '安全验证' });
  reading(env, '1.0.0');
  const risky = await env.recipes.run('studio.reading', { inputs: { pages: ['a'] } }, person);
  assert.deepEqual([risky.error?.reason, risky.stands, site.tabs.size], ['RISK_TRIPPED', { origin: 'https://studio.example', page: 1 }, 1]);
  site.captcha = true;
  const creators = TEN.filter(({ site }) => site === 'douyin.com').slice(0, 1), tracker = 'creators.works-tracker';
  env.recipes.plaza.registry.install(tracker, { grant: env.recipes.list().find(({ id }) => id === tracker)!.permissions }, person);
  const lists = await env.recipes.run(tracker, { inputs: { creators } }, person);
  assert.deepEqual([lists.status, lists.stands], ['succeeded', { origin: 'https://www.douyin.com', page: 2 }], 'what it could not read is in its result');
  assert.match(lists.next!, /page 2\).*then run it again/);
  site.captcha = false;
  await env.recipes.run(tracker, { inputs: { creators } }, person);
  assert.deepEqual([...site.tabs.keys()], [1], 'the same work started once more needs the page no longer');
});

test('#330 a mixed report has an overview by strategy kind and site without changing the JSON contract', t => {
  const env = lab(t);
  Object.assign(env.runtime.getConfig(), { uiLanguage: 'en', uiTimezone: 'Asia/Shanghai' });
  const sample = { site: 'news.example', title: 'Story', readAt: '2026-12-26T19:37:00Z' };
  env.recipes.collecting.search = () => ['hot.list', 'search.works', 'search.works'].map(list => ({ ...sample, list }));
  const report = env.recipes.collecting.exported({}, 'md').bytes.toString('utf8');
  assert.match(report, /Collection overview/);
  assert.match(report, /words\s*\|\s*news.example\s*\|\s*2\s*\|\s*2026-12-27 03:37/);
  const raw = JSON.parse(env.recipes.collecting.exported({}, 'json').bytes.toString('utf8'));
  assert.equal(raw.rows.length, 3);
  assert.equal(raw.more, undefined);
  assert.equal(env.recipes.collecting.exported({}, 'xlsx').rows, 3);
});

test('#384 a schedule takes the reader zone only when no zone was supplied', async t => {
  const env = lab(t);
  env.runtime.getConfig().uiTimezone = 'Asia/Shanghai';
  assert.equal(readerSettings(env.runtime.getConfig()).uiTimezone, 'Asia/Shanghai');
  assert.throws(() => checkedZone('Not/AZone'));
  assert.equal(checkedZone(''), '');
  env.recipes.collecting.search = () => [{ site: 'studio.example', list: 'hot.list', title: 'One', readAt: '2026-12-26T19:37:00Z', published: '2026-12-25T11:05:00Z' }];
  const file = (format: 'json' | 'csv') => env.recipes.collecting.exported({}, format).bytes.toString('utf8');
  assert.match(file('csv'), /Asia\/Shanghai/);
  assert.match(file('csv'), /2026-12-27 03:37/);
  assert.match(file('csv'), /2026-12-25 19:05/);
  assert.match(file('json'), /2026-12-26T19:37:00Z/);
  for (const zone of [undefined, 'UTC']) {
    const plan = await env.recipes.schedule('watch.pages', { inputs: { links: 'https://studio.example/news' }, timezone: zone }, person) as { id: string };
    const saved = env.store.get(plan.id);
    assert.deepEqual([saved.time, saved.timezone], ['09:00', zone ?? 'Asia/Shanghai']);
  }
});

test('#330 strategies at work keep no recipe of an account from its time; they have as many places as there are browsers for them', async t => {
  const env = lab(t), ends: Array<() => void> = [], report: Report = { summary: 'nothing new', blocks: [], hits: [], counts: { asked: 1, read: 1, rows: 0 } };
  env.recipes.runner = new RecipeRunner(env.recipes.journal, env.office.driver(), id => env.recipes.plaza.sitePack(id), undefined, () => new Promise(end => { ends.push(() => end(report)); }));
  env.recipes.install(RECIPE, person);
  const anchor = Math.ceil(Date.now() / 60_000) * 60_000 + 60_000, at = (minutes: number) => ({ interval: { unit: 'hours' as const, every: 24, anchor: new Date(anchor + minutes * 60_000).toISOString() } });
  const look = (minutes: number) => { env.setNow(anchor + minutes * 60_000 + 1000); env.scheduler.tick(); }, last = (id: string) => env.store.history(id)[0]?.status;
  const watching: string[] = [];
  for (const n of [1, 2, 3, 4]) watching.push((await env.recipes.schedule('watch.pages', { inputs: { links: `https://studio.example/${n}` }, ...at(0) }, person) as { id: string }).id);
  const { id } = await env.recipes.schedule(RECIPE, { inputs: INPUTS, ...at(5), grant: 'publish' }, person) as { id: string };
  look(0);
  await until(() => ends.length === 3);
  assert.deepEqual(watching.map(last), ['running', 'running', 'running', undefined], 'three browsers for all strategies together, so three of them');
  assert.throws(() => env.scheduler.run(watching[3]), /Strategies busy: 3 at work, and collecting\.atOnce is 3\..*raise the number in the settings/);
  look(5);
  await until(() => last(id) === 'succeeded');
  assert.deepEqual([last(id), env.office.publishes], ['succeeded', 1], 'granted for its time, which it would have missed behind them');
  env.scheduler.visitorsAtOnce = () => 4;
  look(6);
  await until(() => ends.length === 4);
  assert.equal(last(watching[3]), 'running');
  // Nor do pages and recipes take the places of the strategies.
  env.scheduler.pagesAtOnce = () => 0;
  ends.splice(0).forEach(end => end());
  await until(() => watching.every(one => last(one) === 'succeeded'));
  env.scheduler.run(watching[0]);
  await until(() => ends.length === 1);
  assert.throws(() => env.scheduler.run(id), /Schedule workers busy: 0 at work/);
  ends[0]();
  await until(() => last(watching[0]) === 'succeeded');
});

test('a missed publish run is never made up for; a missed read run within six hours still is', async t => {
  const env = lab(t);
  env.recipes.install(RECIPE, person);
  const id = (await env.recipes.schedule(RECIPE, { inputs: INPUTS, time: '10:00', timezone: 'UTC', grant: 'publish' }, person) as { id: string }).id;
  env.setNow(Date.parse('2026-12-23T10:20:00Z'));
  env.scheduler.tick();
  await until(() => env.store.history(id).length > 0);
  const missed = env.store.history(id)[0];
  assert.equal(missed.status, 'interrupted');
  assert.match(missed.message, /not made up for/);
  assert.deepEqual([env.office.uploads, env.office.publishes], [0, 0]);
});

test('an agent finds a recipe in the plaza, runs it once over the schedules tool up to the draft, and reads its receipt', async t => {
  const env = lab(t);
  env.recipes.install(RECIPE, person);
  const server = createMcpServer(env.runtime, env.challenges, { toolProfile: { profile: 'full' }, schedules: () => env.schedules } as never);
  const client = new Client({ name: 'test', version: '1' });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  t.after(() => client.close());
  const call = async (name: string, args: Record<string, unknown>) => JSON.parse((await client.callTool({ name, arguments: args }) as { content: Array<{ text: string }> }).content[0].text
    .replace(/^\[UNTRUSTED_PAGE_CONTENT[^\n]*\n/, '').replace(/\n\[END_UNTRUSTED_PAGE_CONTENT[\s\S]*$/, ''));
  for (const [name, args, hint] of [
    ['schedules', { action: 'collected', text: 'agent', limit: 3 }, /plan.text.*plan.limit/],
    ['plugins', { action: 'plaza_search', query: 'hot lists' }, /name/],
    ['schedules', { action: 'run', recipe: RECIPE, inputs: INPUTS }, /plan.recipe.id.*plan.recipe.inputs/],
    ['schedules', { action: 'run' }, /plan.recipe/]
  ] as const) {
    const wrong = await call(name, args);
    assert.equal(wrong.code, 'USAGE');
    assert.match(wrong.error, hint);
  }
  assert.deepEqual((await call('schedules', { action: 'collected', plan: { text: 'agent', limit: 3 } })).rows, []);
  const found = (await call('plugins', { action: 'plaza_search', name: 'publish' })).packages.find((item: { id: string }) => item.id === RECIPE);
  assert.equal(found.recipe.effects, 'publish');
  assert.deepEqual(found.recipe.run.plan.recipe.id, RECIPE);
  const receipt = await call('schedules', { action: 'run', plan: { recipe: { id: RECIPE, inputs: INPUTS } } });
  assert.equal(receipt.status, 'gated', JSON.stringify(receipt).slice(0, 400));
  assert.equal(receipt.trigger, 'agent');
  assert.equal((await call('schedules', { action: 'run_result', run: receipt.run })).run, receipt.run);
  assert.equal(env.office.publishes, 0);
  const scheduled = await client.callTool({ name: 'schedules', arguments: { action: 'create', plan: { name: 'Daily publish', enabled: true, time: '10:00', timezone: 'UTC', days: [1, 2, 3, 4, 5, 6, 7], recipe: { id: RECIPE, version: '1.0.0', inputs: INPUTS, effects: 'publish', grant: { effect: 'publish', by: 'me', at: '2026-12-23T09:00:00.000Z' } } } } }) as { isError?: boolean; content: Array<{ text: string }> };
  assert.equal(scheduled.isError, true);
  assert.match(scheduled.content[0].text, /Only a person grants a schedule more than draft/);
});

test('save as recipe: a saved script becomes a recipe with the inputs a person picked, installed at once', t => {
  const env = lab(t);
  mkdirSync(env.runtime.audit.root, { recursive: true });
  writeFileSync(join(env.runtime.audit.root, 'declarative-scripts.json'), JSON.stringify({ refund: {
    name: 'refund', createdAt: '', updatedAt: '', inputs: [{ name: 'order', kind: 'text', required: true }, { name: 'reason', kind: 'text', required: false }],
    steps: [{ kind: 'navigate', url: 'https://shop.example/orders/{{order}}' }, { kind: 'fill', find: { role: 'textbox', name: 'Reason' }, value: '{{reason}}' }, { kind: 'drag', ref: 'e3', to: 'e9' }, { kind: 'click', role: 'button', name: 'Refund' }],
    end: { text: 'Refund requested' } } }));
  assert.throws(() => env.recipes.fromScript('refund', { inputs: ['order'] }, person), /Give a fixed value for reason/);
  assert.throws(() => env.recipes.fromScript('refund', {}, agent), /A person saves a script as a recipe/);
  const { recipe, dropped } = env.recipes.fromScript('refund', { inputs: ['order'], values: { reason: 'Arrived "broken"' } }, person);
  assert.equal(recipe.id, 'recipe.refund');
  assert.deepEqual(Object.keys(recipe.inputs.properties), ['order']);
  assert.equal(recipe.effects, 'draft');
  assert.deepEqual(recipe.sites, ['shop.example']);
  assert.equal(recipe.installed?.version, '1.0.0');
  assert.match(dropped[0], /drag/);
});

test('the creator tracker keeps to the schedules\' pacer: a captcha rests that site for the rest of the run, the other site goes on', async t => {
  const env = lab(t), { call } = await http(t, env);
  const sites = new CreatorSites(TEN);
  env.recipes.runner = new RecipeRunner(env.recipes.journal, sites.driver(), id => env.recipes.plaza.sitePack(id));
  assert.equal((await call('/api/recipes/creators.works-tracker/install', {})).status, 200);
  sites.captcha = true;
  const receipt = await env.recipes.run('creators.works-tracker', { inputs: { creators: TEN } }, person);
  assert.equal(receipt.status, 'succeeded', receipt.error?.message);
  assert.equal(sites.visits.filter(url => url.includes('douyin.com')).length, 1, 'after the captcha no other creator page of the site is opened');
  const douyin = receipt.sites!['douyin.com'];
  assert.deepEqual([douyin.due, douyin.read, douyin.refused], [5, 0, 5]);
  assert.match(douyin.missed[1], /site_cooldown/);
  assert.equal(receipt.sites!['bilibili.com'].read, 5);
  assert.ok(env.store.visits.restOf(env.store.placeOf({ url: 'https://www.douyin.com/user/x', profile: 'default' }), Date.now()), 'the rest is in the one pacer\'s ledger, for every later visit');
});

test('#94 a recipe brings its words in the console\'s language, and an agent\'s list stays as short as it was', () => {
  for (const { id, name, description, automation, words = {} } of BUILTIN_RECIPES) {
    assert.deepEqual(Object.keys(words).filter(language => language !== 'en').sort(), ['de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh-CN', 'zh-TW'], id);
    // Scalar option values are machine identifiers even in the English console.
    for (const [key, field] of Object.entries(automation?.recipe?.inputs.properties ?? {})) {
      if (field.type !== 'string' || !field.enum) continue;
      for (const value of field.enum) assert.ok(words.en?.[value]?.trim(), `${id}.${key}: no English label for ${value}`);
    }
    const texts = JSON.stringify([name, description, automation]);
    for (const [language, said] of Object.entries(words)) {
      for (const text of Object.keys(said)) assert.ok(texts.includes(JSON.stringify(text)), `${id} ${language}: no such text: ${text}`);
      // English is what the recipe is written in: there it only says what a value means that is a word for programs.
      if (language !== 'en') assert.ok(said[name!] && said[description], `${id} ${language}: its name and what it does`);
    }
  }
});

test('#330 the sites a strategy lets a person choose go by the names of their packs, in every language', t => {
  const { recipes } = lab(t);
  for (const language of ['zh-CN', 'zh-TW', 'en', 'ja', 'ko', 'es', 'fr', 'de', 'pt']) for (const { id, inputs, words = {} } of recipes.listFor(language)) {
    const { sites } = inputs.properties as { sites?: { items: { enum: string[] } } };
    if (sites) assert.deepEqual(sites.items.enum.filter(site => !words[site] || words[site] === site), [], `${id} ${language}`);
  }
  assert.equal(recipes.listFor('zh-CN').find(({ id }) => id === 'watch.hot-lists')!.words!['kuaishou.com'], '快手');
});

test('#218: a recipe that waits for a site another run is on can be stopped, and gives up its place in line', async t => {
  const env = lab(t), sites = new CreatorSites(TEN), now = Date.now;
  env.recipes.runner = new RecipeRunner(env.recipes.journal, sites.driver(), id => env.recipes.plaza.sitePack(id));
  env.recipes.plaza.registry.install('creators.works-tracker', { grant: env.recipes.list().find(({ id }) => id === 'creators.works-tracker')!.permissions }, person);
  const { pacer } = env.scheduler, places = ['https://www.douyin.com/user/x', 'https://space.bilibili.com/1'].map(url => env.store.placeOf({ url, profile: 'default' }));
  const leave = await Promise.all(places.map(place => pacer.take(place, now, new AbortController().signal, {}, false)));
  const { run, done } = await env.recipes.start('creators.works-tracker', { inputs: { creators: TEN } }, person);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(env.recipes.stop(run.run).stopped, true);
  const receipt = await Promise.race([done, new Promise<undefined>(resolve => { setTimeout(resolve, 3000); })]);
  assert.ok(receipt, 'it ends although the site never came free');
  assert.notEqual(receipt.status, 'succeeded');
  leave.forEach(go => go());
  assert.deepEqual(places.map(place => pacer.isBusy(place)), [false, false], 'the site does not go to a run that is over');
});

test('#392 a failed schedule keeps its recipe receipt, with the reason but no raw page diagnostics', async t => {
  const env = lab(t), { call } = await http(t, env);
  const report: Report = { summary: 'Nothing read', hits: [], counts: { asked: 1, read: 0, rows: 0 }, blocks: [
    { type: 'table', title: 'Missed', columns: [{ key: 'what', label: 'Page' }, { key: 'why', label: 'Why' }],
      rows: [{ what: 'Product', why: 'No price on this page', detail: 'raw page diagnostics' }] }
  ] };
  env.recipes.runner = new RecipeRunner(env.recipes.journal, env.office.driver(), id => env.recipes.plaza.sitePack(id), undefined, async () => report);
  const { id } = await env.recipes.schedule('watch.prices', { inputs: { links: 'https://studio.example/news', when: 'cheaper' }, ...later(env) }, person) as { id: string };
  const failed = await over(env, id);
  assert.deepEqual([failed.status, failed.code], ['failed', 'NOTHING_READ']);
  assert.match(failed.message, /No price on this page/);
  assert.doesNotMatch(JSON.stringify(failed), /raw page diagnostics/);
  const receipt = await call(`/api/recipes/runs/${failed.run}`);
  assert.equal(receipt.status, 200);
  assert.deepEqual([receipt.json.run, receipt.json.schedule, receipt.json.status], [failed.recipeRun, id, 'failed']);
  assert.notEqual(failed.run, failed.recipeRun);
  assert.equal(receipt.json.report.blocks[0].rows[0].why, 'No price on this page');
  assert.deepEqual(env.recipes.exported(failed.run, 'json'), env.recipes.exported(failed.recipeRun, 'json'));
  assert.equal((await call(`/api/recipes/runs/${failed.recipeRun}`)).json.run, failed.recipeRun);
  assert.equal((await call(`/api/recipes/runs/${id}`)).json.data.reason, 'RUN_UNKNOWN');
  const prices = (await env.schedules.list()).items.find(item => item.id === id)!;
  assert.equal(prices.recipeSaid?.tell, true);
  assert.equal(prices.recipe!.inputs.tell, undefined, 'asking does not mutate the saved inputs');
  const quiet = await env.recipes.schedule('watch.hot-lists', { inputs: {}, ...later(env) }, person) as { id: string };
  assert.equal((await env.schedules.list()).items.find(item => item.id === quiet.id)?.recipeSaid?.tell, false);
});

test('#392 the number of a schedule\'s run opens its receipt while the run goes on, and says what it is where there is none', async t => {
  const env = lab(t), { call } = await http(t, env);
  let finish: (report: Report) => void = () => undefined;
  env.recipes.runner = new RecipeRunner(env.recipes.journal, env.office.driver(), id => env.recipes.plaza.sitePack(id), undefined, () => new Promise(resolve => { finish = resolve; }));
  const { id } = await env.recipes.schedule('watch.prices', { inputs: { links: 'https://studio.example/news' }, ...later(env) }, person) as { id: string };
  const { run } = env.schedules.run(id) as { run: string }, asked = () => call(`/api/recipes/runs/${run}`);
  // The very first moment, before the recipe has written anything.
  const early = await asked();
  if (early.status !== 200) assert.match(early.json.error, new RegExp(`^${run} is a run of schedule ${id}, and it has no receipt yet: it is still going\\. waymark schedules runs ${id} --run ${run} says how it stands\\.$`));
  const going = () => env.recipes.journal.list({ recipe: 'watch.prices' });
  for (const end = Date.now() + 5000; !(await going()).length && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 20));
  const now = await asked();
  assert.deepEqual([now.status, now.json.status, now.json.schedule], [200, 'running', id]);
  assert.notEqual(now.json.run, run);
  const read = { asked: 1, read: 1, rows: 1 };
  finish({ summary: 'No price moved', hits: [], counts: read, blocks: [], comparedWith: '2026-12-22T09:00:00.000Z' });
  await until(() => env.schedules.runs(id).runs[0].status !== 'running');
  const { json: done } = await asked();
  assert.deepEqual([done.run, done.status, done.report.hits, done.report.comparedWith], [now.json.run, 'succeeded', [], '2026-12-22T09:00:00.000Z']);

  // One that never came to its recipe has no receipt, also while the next run of the schedule is at work.
  const { run: next } = env.schedules.run(id) as { run: string };
  const db = (env.store as unknown as { db: { prepare(sql: string): { run(...values: unknown[]): void } } }).db;
  db.prepare('INSERT INTO runs(id,plan,series,started,report) VALUES(?,?,?,?,?)').run('00000000-0000-4000-8000-000000000001', id, 'x', 1, JSON.stringify({ status: 'failed', mode: 'recipe', message: 'No exit.' }));
  await until(() => env.runtime !== undefined && finish !== undefined, 50);
  const without = await call('/api/recipes/runs/00000000-0000-4000-8000-000000000001');
  assert.equal(without.json.data.reason, 'SCHEDULE_RUN');
  assert.match(without.json.error, /and it has no receipt of a recipe\./);
  for (const end = Date.now() + 5000; env.schedules.runs(id).runs.find(item => item.run === next)?.status === 'running' && Date.now() < end;) { finish({ summary: '', hits: [], counts: read, blocks: [] }); await new Promise(resolve => setTimeout(resolve, 20)); }
});
