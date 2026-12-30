import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { LOCAL_UI_ACTOR, runAs } from '../src/audit/Actor.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../src/config.js';
import { abortableSleep } from '../src/core/abortRegistry.js';
import { callSignal } from '../src/core/callSignal.js';
import { pluginsOf } from '../src/ecosystem/PluginRuntime.js';
import { RecipeRunner } from '../src/ecosystem/recipes/runner.js';
import { recipesOf } from '../src/ecosystem/recipes/service.js';
import { createModuleRunner } from '../src/schedules/module.js';
import { Scheduler } from '../src/schedules/scheduler.js';
import { NO_MODULES, scheduleService } from '../src/schedules/service.js';
import { ScheduleStore } from '../src/schedules/store.js';
import { Notifications } from '../src/tasks/Notifications.js';
import { removeDir } from './fixtures/removeDir.js';

// A run of an automation that belongs to a schedule has a stop button on two pages: with the schedule and with the automation.
const SITE = 'https://studio.example', person = { person: true, label: 'console', via: 'console' as const };
const until = async (holds: () => boolean, what: string) => { for (const end = Date.now() + 10_000; !holds(); await new Promise(done => setTimeout(done, 10))) assert.ok(Date.now() < end, what); };

function lab(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-stopped-')), config = { ...loadConfig('server', { quiet: true }) }, folder = join(dir, 'packages', 'reading');
  Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), restoreWorkspace: false });
  config.audit = { directory: join(dir, 'audit'), captureScreenshots: false };
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'waymark-package.json'), JSON.stringify({ kind: 'automation', id: 'studio.reading', version: '1.0.0', description: 'Reads.', automation: { format: 'recipe', effects: 'read', recipe: {
    origins: [SITE], inputs: { type: 'object', properties: {} }, phases: [{ name: 'read', effect: 'read', budgetMs: 60_000, steps: [{ kind: 'navigate', url: `${SITE}/` }] }] } } }));
  config.ecosystem = { plazaFolders: [join(dir, 'packages')] };
  const capabilities = createLocalCapabilities(config), runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities), challenges = new ChallengeBroker(runtime, config, capabilities);
  const recipes = recipesOf(runtime, challenges), store = new ScheduleStore(join(dir, 'schedules.sqlite'));
  // The site takes all the time there is, until the run is stopped.
  const page = { url: async () => `${SITE}/`, screenshot: async () => undefined, navigate: async () => { await abortableSleep(60_000, callSignal()); } };
  recipes.runner = new RecipeRunner(recipes.journal, { hold: () => () => undefined, open: async () => page as never }, () => undefined);
  recipes.install('studio.reading', person);
  const scheduler = new Scheduler(store, async () => { throw new Error('no pages'); }, undefined, () => true, Date.now, undefined, {}, createModuleRunner(runtime, pluginsOf(runtime, challenges).runtime));
  recipes.useScheduler(scheduler, scheduleService(scheduler, { scripts: async () => [], profiles: () => [{ name: 'default' }], modules: NO_MODULES, now: Date.now }));
  t.after(async () => { await scheduler.stop(); await runtime.close(); removeDir(dir); });
  return { recipes, store, scheduler };
}
const running = async ({ recipes }: ReturnType<typeof lab>) => (await recipes.recent()).find(({ status }) => status === 'running')?.run;

test('a scheduled run that is stopped with its automation is stopped for its schedule too, and is no failure', async t => {
  const env = lab(t), { recipes, store, scheduler } = env;
  const { id } = await recipes.schedule('studio.reading', { interval: { unit: 'hours', every: 24, anchor: new Date(Math.ceil(Date.now() / 60_000) * 60_000 + 3_600_000).toISOString() } }, person) as { id: string };
  for (let time = 1; time <= 3; time++) {
    scheduler.run(id);
    let run: string | undefined;
    for (const end = Date.now() + 10_000; !run && Date.now() < end; await new Promise(done => setTimeout(done, 10))) run = await running(env);
    assert.deepEqual(await runAs(LOCAL_UI_ACTOR, () => recipes.stop(run!)), { run, stopped: true });
    await until(() => !scheduler.running(), 'the run is over');
    const { status, code, message, stoppedBy } = store.history(id)[0];
    assert.deepEqual([status, code, message, stoppedBy?.by], ['interrupted', 'STOPPED', 'Stopped by hand.', 'person'], `time ${time}`);
    assert.equal(recipes.receipt(run!).status, 'stopped');
  }
});

test('a run that belongs to no schedule is stopped as ever', async t => {
  const { recipes } = lab(t), { run, done } = await recipes.start('studio.reading', {}, person);
  assert.deepEqual(await recipes.stop(run.run), { run: run.run, stopped: true });
  assert.equal((await done).status, 'stopped');
  assert.deepEqual(await recipes.stop(run.run), { run: run.run, stopped: false });
});

test('nobody is told that a schedule failed when somebody stopped it, or when its time box was over', async () => {
  const sent: string[] = [], it = new Notifications({ options: () => ({ channels: [{ name: 'me', type: 'generic', url: 'https://hook.example/' }] }) as never, notifier: () => ({ notify: async ({ lines }: { lines: string[] }) => { sent.push(...lines); return { ok: true }; } }) as never,
    audit: { record: () => undefined } as never, base: 'http://127.0.0.1:1', t: () => text => text, taskOf: () => undefined, siteOf: () => undefined });
  const ended = async (id: string, status: string, code: string) => { it.onRun({ id, name: id, module: 'job' } as never, { run: 'r', at: '', status, code, trigger: 'scheduled', message: 'x' }); it.flush(); await it.settled(); };
  await ended('stopped', 'interrupted', 'STOPPED');
  await ended('box', 'interrupted', 'TIME_BOX');
  assert.deepEqual(sent, []);
  await ended('killed', 'interrupted', 'DIED');
  assert.equal(sent.length, 1);
  it.close();
});
