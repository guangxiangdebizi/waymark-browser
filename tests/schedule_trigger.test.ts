import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../src/config.js';
import { recipeInputsSchema, type InputValues } from '../src/core/plaza/recipe.js';
import { pluginsOf } from '../src/ecosystem/PluginRuntime.js';
import { recipesOf } from '../src/ecosystem/recipes/service.js';
import { checkPlaces, filledInputs, knownInputs } from '../src/ecosystem/recipes/triggered.js';
import { createModuleRunner } from '../src/schedules/module.js';
import type { ScheduleRefused } from '../src/schedules/plan.js';
import { Scheduler } from '../src/schedules/scheduler.js';
import { NO_MODULES, scheduleService } from '../src/schedules/service.js';
import { ScheduleStore } from '../src/schedules/store.js';
import type { RunBefore } from '../src/schedules/trigger.js';

// What set a run off reaches recipes in their inputs ({{before.…}}, {{files}}) and scripts as the file WAYMARK_BEFORE.
const after = { after: { schedule: 'x', on: 'success' as const } }, arrives = { arrives: { folder: '/in' } };
const rules = recipeInputsSchema.parse({ properties: {
  links: { type: 'array', title: 'Links', items: { type: 'string', format: 'url' } }, title: { type: 'string', title: 'Title' }, video: { type: 'string', format: 'file' }, pictures: { type: 'array', items: { type: 'string', format: 'file' } },
  count: { type: 'integer' }, key: { type: 'string', format: 'secret' }
}, required: ['links'] });
const before: RunBefore = { schedule: 's', name: 'Prices', run: 'r', status: 'succeeded', message: 'm', summary: '2 are cheaper', startedAt: '2026-12-28T01:00:00.000Z', rows: [{ link: 'https://a.example/1', price: 3 }, { link: 'https://a.example/2' }, { price: 4 }], result: { total: 2 }, files: ['/runs/r/list.csv'] };

test('the inputs of a run are filled in with what the run before brought, or with the files that came', () => {
  const filled = (inputs: InputValues, more = {}) => filledInputs(rules, inputs, after, { before: { ...before, ...more } });
  assert.deepEqual(filled({ links: '{{before.rows|map:link}}', title: '{{before.name}}: {{before.summary}}', count: '{{before.result.total}}', pictures: ['{{before.files}}', '/own.jpg'], key: '{{before.summary}}' }), {
    inputs: { links: ['https://a.example/1', 'https://a.example/2'], title: 'Prices: 2 are cheaper', count: 2, pictures: ['/runs/r/list.csv', '/own.jpg'], key: '{{before.summary}}' }
  }, 'rows without a link are left out, and in a password braces are signs');
  assert.deepEqual(filled({ links: 'https://b.example/\n{{before.rows|map:link}}', title: '{{before.rows|map:price|join:" / "}}' }).inputs, { links: ['https://b.example/', 'https://a.example/1', 'https://a.example/2'], title: '3 /  / 4' });
  assert.deepEqual(filled({ links: '{{before.rows|map:link}}' }, { rows: [] }), { inputs: { links: [] }, empty: 'Links' });
  assert.equal(filled({ links: ['https://a.example/'], title: '{{before.rows.0.link}} {{before.code}}' }).inputs.title, 'https://a.example/1 ');
  const files = (inputs: InputValues, came: string[]) => filledInputs(rules, inputs, arrives, { files: came });
  assert.deepEqual(files({ links: 'https://a.example/', video: '{{files}}', pictures: '{{files}}', title: '{{files.0|basename}}' }, ['/in/a.mp4']).inputs, { links: 'https://a.example/', video: '/in/a.mp4', pictures: ['/in/a.mp4'], title: 'a.mp4' });
  assert.throws(() => files({ links: 'https://a.example/', video: '{{files}}' }, ['/in/a.mp4', '/in/b.mp4']), (error: ScheduleRefused) => error.code === 'SEVERAL_VALUES' && /takes one value, and \{\{files\}\} gave 2/.test(error.message));
  assert.throws(() => filledInputs(rules, { links: '{{before.rows|map:link}}' }, after, {}), (error: ScheduleRefused) => error.code === 'NOTHING_BEFORE');
  assert.deepEqual(filledInputs(rules, { title: '{{before.summary}}' }, {}, {}).inputs, { title: '{{before.summary}}' }, 'by the clock, nothing is filled in');
});

test('a slip in a placeholder is refused when the schedule is saved', () => {
  const refused = (inputs: InputValues, plan: object, words: RegExp) => assert.throws(() => checkPlaces(rules, inputs, plan), (error: ScheduleRefused) => error.code === 'NO_SUCH_PLACE' && words.test(error.message), JSON.stringify(inputs));
  refused({ title: '{{before.sumary}}' }, after, /a run has summary, message/);
  refused({ title: '{{before}}' }, after, /a run has/);
  refused({ title: '{{before.summary.x}}' }, after, /a run has/);
  refused({ title: '{{befor.summary}}' }, after, /there is \{\{before\.…\}\}/);
  refused({ title: '{{files}}' }, after, /this schedule runs after another one/);
  refused({ title: '{{before.summary}}' }, arrives, /this schedule runs when files arrive/);
  refused({ title: '{{files.name}}' }, arrives, /\{\{files\.0\}\} the first one/);
  refused({ links: '{{before.rows|pluck:link}}' }, after, /is no filter/);
  refused({ title: '{{before.summary}}' }, {}, /nothing comes before a schedule that goes by the clock/);
  // What stands on a page does not choose which file of this computer goes out.
  refused({ video: '{{before.rows.0.path}}' }, after, /a file comes from \{\{before\.files\}\}/);
  refused({ pictures: ['{{before.summary}}'] }, after, /a file comes from/);
  for (const [inputs, plan] of [[{ links: '{{before.rows|map:link}}', video: '{{before.files.0}}', title: '{{before.result.a.b}}', key: '{{whatever}}' }, after], [{ pictures: '{{files}}', title: '{{files|map:x|join:", "}}' }, arrives], [{ title: 'Vue says {{ name }}' }, {}]] as Array<[InputValues, object]>) checkPlaces(rules, inputs, plan);
  assert.deepEqual(knownInputs(rules, { links: '{{before.rows|map:link}}', title: 'x' }), [{ ...rules, required: [] }, { title: 'x' }]);
});

const SCRIPTS = {
  first: 'console.log(JSON.stringify({ summary: "2 orders", rows: [{ link: "https://a.example/1" }, { link: "https://a.example/2" }], total: 2 }));',
  // Says what it was told, as its result.
  told: `import { readFileSync } from 'node:fs';
const told = process.env.WAYMARK_BEFORE ? JSON.parse(readFileSync(process.env.WAYMARK_BEFORE, 'utf8')) : null;
console.log(JSON.stringify({ summary: 'links ' + (process.env.WAYMARK_INPUT_LINKS ?? '').split('\\n').join(' '), rows: [], told }));
// waymark input links (list)`
};

function lab(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-trigger-')), config = { ...loadConfig('server', { quiet: true }) }, clock = { now: Date.now() };
  Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), restoreWorkspace: false });
  Object.assign(config.audit, { directory: join(dir, 'audit'), captureScreenshots: false });
  Object.assign(config.challenge, { ocrPrewarm: 'off', maxOcrAttempts: 0 });
  config.settingsFile = join(dir, 'settings.json');
  config.uiLanguage = 'en';
  const capabilities = createLocalCapabilities(config), runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities), challenges = new ChallengeBroker(runtime, config, capabilities), recipes = recipesOf(runtime, challenges);
  const store = new ScheduleStore(join(dir, 'schedules.sqlite'));
  const scheduler = new Scheduler(store, async () => { throw new Error('no pages'); }, undefined, () => true, () => clock.now, undefined, {}, createModuleRunner(runtime, pluginsOf(runtime, challenges).runtime));
  const schedules = scheduleService(scheduler, { scripts: async () => [], profiles: () => [{ name: 'default' }], modules: NO_MODULES, now: () => clock.now, zone: () => 'UTC' });
  recipes.useScheduler(scheduler, schedules);
  t.after(async () => { await scheduler.stop(); await runtime.close(); await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }); });
  const add = async (name: keyof typeof SCRIPTS) => {
    // The comments have to stand near the top.
    const content = SCRIPTS[name].split('\n').reverse().join('\n').includes('// waymark') ? `// waymark input links (list)\n${SCRIPTS[name]}` : SCRIPTS[name];
    const file = join(dir, `${name}.mjs`); writeFileSync(file, content);
    return (await recipes.mounted.add(await recipes.mounted.inspect({ path: file }), { person: true, label: 'console' })).id;
  };
  const plan = async (recipe: string, body: object) => ((await recipes.schedule(recipe, body, { person: true, label: 'console', via: 'console' })) as { id: string; said: string }).id;
  const settled = async (id: string, count = 1) => { for (let tries = 0; tries < 800; tries++) { const runs = store.history(id); if (runs.length >= count && runs[0].status !== 'running') return runs[0] as unknown as Record<string, any>; await new Promise(resolve => setTimeout(resolve, 25)); } throw new Error('the run did not end'); };
  return { dir, recipes, store, scheduler, schedules, clock, add, plan, settled };
}

test('a script that comes after another automation gets its result as a file, and its rows in its inputs', async t => {
  const { add, plan, settled, scheduler, store } = lab(t);
  const first = await plan(await add('first'), { name: 'Orders', when: 'every day at 3:00' });
  const second = await plan(await add('told'), { name: 'Tell', when: 'after "Orders"', inputs: { links: '{{before.rows|map:link}}' } });
  assert.deepEqual(store.get(second).after, { schedule: first, on: 'success' });
  scheduler.run(first);
  const run = await settled(first), end = await settled(second);
  assert.equal(end.status, 'succeeded', end.message);
  assert.equal(end.message, 'links https://a.example/1 https://a.example/2');
  const { told } = end.result;
  assert.deepEqual([told.schedule, told.name, told.run, told.status, told.summary, told.rows.length, told.result.total], [first, 'Orders', run.run, 'succeeded', '2 orders', 2, 2]);
  assert.deepEqual(end.startedBy, { by: 'after', schedule: first, run: run.run, name: 'Orders' });
});

test('where the run before found nothing, the one after it ends well with nothing to do', async t => {
  const { dir, add, plan, settled, scheduler, recipes } = lab(t), first = await plan(await add('first'), { name: 'Orders', when: 'every day at 3:00' });
  writeFileSync(join(dir, 'first.mjs'), 'console.log(JSON.stringify({ summary: "nothing new", rows: [] }))');
  const told = await add('told'), draft = recipes.mounted.draft(told);
  await recipes.mounted.add({ ...draft, inputs: { ...draft.inputs, required: ['links'] } }, { person: true, label: 'console' });
  const second = await plan(told, { name: 'Tell', when: 'after "Orders"', inputs: { links: '{{before.rows|map:link}}' } });
  scheduler.run(first);
  const end = await settled(second);
  assert.deepEqual([end.status, end.rows, end.message], ['succeeded', 0, 'Nothing to do: “links” is empty.']);
  // An automation added after a run does not fire retroactively. By hand it takes the last result.
  const alone = await plan(told, { name: 'Alone', when: `after ${second}`, inputs: { links: '{{before.rows|map:link}}' } });
  scheduler.run(alone);
  assert.equal((await settled(alone)).status, 'succeeded', 'a manual run reads the last result');
  await assert.rejects(plan(told, { name: 'Slip', when: 'after "Orders"', inputs: { links: '{{before.row|map:link}}' } }), /a run has summary/);
  const waiting = await plan(told, { name: 'Waiting', when: `after ${alone}`, inputs: { links: '{{before.rows|map:link}}' } });
  const early = await plan(told, { name: 'Early', when: `after ${waiting}`, inputs: { links: '{{before.rows|map:link}}' } });
  scheduler.run(early);
  assert.equal((await settled(early)).status, 'failed', 'a manual run cannot invent a missing result');
});

test('a script that waits for files gets the list of them', async t => {
  const { dir, add, plan, settled, scheduler, clock } = lab(t), inbox = join(dir, 'inbox');
  mkdirSync(inbox);
  writeFileSync(join(inbox, 'old.csv'), '');
  const id = await plan(await add('told'), { name: 'Inbox', when: `when *.csv arrive in "${inbox}"`, inputs: { links: '{{files|join:"+"}}' } });
  writeFileSync(join(inbox, 'a.csv'), 'a'); writeFileSync(join(inbox, 'b.csv'), 'b');
  for (let i = 0; i < 3; i++) { clock.now += 11_000; scheduler.tick(); while (scheduler.arrivals.looking) await new Promise(resolve => setTimeout(resolve, 10)); }
  const end = await settled(id), files = [join(inbox, 'a.csv'), join(inbox, 'b.csv')];
  assert.deepEqual([end.status, end.message, end.result.told, end.arrived], ['succeeded', `links ${files.join('+')}`, { files }, files]);
});

test('a script that takes its files as words gets as many as a command line holds, and the next run the others', async t => {
  const { dir, recipes, store, plan, scheduler, clock } = lab(t), inbox = join(dir, 'inbox'), told = join(dir, 'told.txt'), count = 700;
  mkdirSync(inbox);
  const file = join(dir, 'each.mjs');
  writeFileSync(file, `// waymark input files (list, file, $)\nimport { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(told)}, process.argv.slice(2).join('\\n') + '\\n');`);
  const { id: recipe } = await recipes.mounted.add(await recipes.mounted.inspect({ path: file }), { person: true, label: 'console' });
  const id = await plan(recipe, { name: 'Each', when: `when a file arrives in "${inbox}"`, inputs: { files: '{{files}}' } }), names = Array.from({ length: count }, (_, n) => join(inbox, `an order of the day ${String(n).padStart(5, '0')}.csv`));
  for (const name of names) writeFileSync(name, '');
  const runs = () => store.history(id) as Array<Record<string, any>>;
  for (let i = 0; i < 60 && runs().filter(run => run.status !== 'running').reduce((sum, run) => sum + run.arrived.length, 0) < count; i++) {
    clock.now += 11_000; scheduler.tick();
    do await new Promise(resolve => setTimeout(resolve, 20)); while (scheduler.arrivals.looking || scheduler.running());
  }
  assert.deepEqual(runs().map(run => [run.status, run.message]).filter(([status]) => status !== 'succeeded'), []);
  assert.deepEqual(readFileSync(told, 'utf8').trim().split('\n').sort(), names);
});
