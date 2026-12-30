import assert from 'node:assert/strict';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { LOCAL_UI_ACTOR, runAs, type Actor } from '../src/audit/Actor.js';
import { withAccess } from '../src/core/auth/access.js';
import type { Notice } from '../src/core/notifications.js';
import { countsOf } from '../src/http/instancesApi.js';
import { createTranslator } from '../src/i18n.js';
import { Notifications } from '../src/tasks/Notifications.js';
import { http, INPUTS, lab, person, RECIPE, until } from './fixtures/recipes/recipeLab.js';

// #476: a person's grant is for what they had before them. An agent that changes it, or starts the run out of its turn,
// gets as far as the draft, and the person is asked once more.

const CODEX: Actor = { agent: 'codex', source: 'mcp-client', transport: 'mcp-http' };
const byAgent = <T>(work: () => T) => runAs(CODEX, work), byPerson = <T>(work: () => T) => runAs(LOCAL_UI_ACTOR, work);
/** A program with a token, over HTTP. */
const byToken = <T>(work: () => T) => withAccess({ principal: { kind: 'token', name: 'reports', tokenId: 't1', scopes: ['act'], profiles: '*' } }, () => runAs({ agent: 'unknown', source: 'unknown', transport: 'http-api' }, work));
type Env = ReturnType<typeof lab>;

/** A schedule that a person has allowed to publish. Its time is an hour away. */
async function granted(env: Env, more: object = {}, inputs: Record<string, unknown> = INPUTS): Promise<string> {
  env.setNow(Date.now());
  env.recipes.install(RECIPE, person);
  const { id } = await byPerson(() => env.recipes.schedule(RECIPE, { name: 'Daily video', inputs, timezone: 'UTC', interval: { unit: 'hours', every: 24, anchor: new Date(Math.ceil(Date.now() / 60_000) * 60_000 + 3_600_000).toISOString() }, grant: 'publish', ...more }, person)) as { id: string };
  return id;
}
const last = (env: Env, id: string) => env.store.history(id)[0];
const over = async (env: Env, id: string, before = env.store.history(id).length) => { await until(() => env.store.history(id).length > before && last(env, id).status !== 'running', 8000); return last(env, id); };
/** Its time comes. */
async function atItsTime(env: Env, id: string) {
  const before = env.store.history(id).length;
  env.setNow(env.store.dueOf(id)! + 30_000);
  env.scheduler.tick();
  return over(env, id, before);
}
async function byHand(env: Env, id: string, as: <T>(work: () => T) => T) {
  const before = env.store.history(id).length;
  await as(() => env.schedules.run(id));
  return over(env, id, before);
}
const edit = (env: Env, id: string, recipe: object, more: object = {}) => { const { revision } = env.store.list().find(plan => plan.id === id)!, plan = env.store.get(id); return env.schedules.save({ ...plan, revision, ...more, recipe: { ...plan.recipe!, ...recipe } }, id); };

/** A schedule that only reads, for others to come after. It goes to a site of its own, or the next one would wait for the gap between two visits. */
async function reader(env: Env, more: object = {}): Promise<string> {
  const folder = join(env.dir, 'packages', 'reading');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'waymark-package.json'), JSON.stringify({ kind: 'automation', id: 'studio.reading', version: '1.0.0', description: 'Reads.', automation: { format: 'recipe', effects: 'read', recipe: {
    origins: ['https://news.example'], inputs: { type: 'object', properties: {} }, phases: [{ name: 'read', effect: 'read', steps: [{ kind: 'navigate', url: 'https://news.example/manage' }] }], receipt: { fields: [], screenshots: 'none' } } } }));
  env.recipes.install('studio.reading', person);
  return ((await env.recipes.schedule('studio.reading', { name: 'News', inputs: {}, timezone: 'UTC', interval: { unit: 'hours', every: 24, anchor: new Date(Math.ceil(Date.now() / 60_000) * 60_000 + 3_600_000).toISOString() }, ...more }, person)) as { id: string }).id;
}
const listed = async (env: Env, id: string) => (await env.schedules.list()).items.find(plan => plan.id === id)! as unknown as Record<string, any>;
const allow = (env: Env, id: string, look: { run?: string }, revision?: string) => byPerson(() => env.recipes.allow(id, { effect: 'publish', ...(revision ? { revision } : {}), ...(look.run ? { go: look.run } : {}) }, person));
const receiptOf = (env: Env, run: { run: string }) => env.recipes.receipt(run.run);

test('#476 what an agent puts into a schedule that may publish waits at the draft until the person allows it, once and with one act', async t => {
  const env = lab(t), id = await granted(env);
  const saved = await byAgent(() => edit(env, id, { inputs: { ...INPUTS, title: 'Buy my coins' } })) as unknown as { waits?: string };
  assert.match(saved.waits!, /waits for their look/, 'the agent hears it');
  const before = await listed(env, id);
  assert.deepEqual([before.look.changed, before.look.by, before.look.run], [[{ key: 'title', name: 'Title', was: INPUTS.title, is: 'Buy my coins' }], 'Codex', undefined], 'the person sees it before anything runs');
  assert.equal(before.recipe.grant.seen, undefined, 'what they saw is not sent along with every list');
  const run = await atItsTime(env, id);
  assert.deepEqual([env.office.uploads, env.office.publishes, run.status, run.code], [1, 0, 'interrupted', 'GATED'], run.message);
  assert.equal(run.message, 'Codex changed this after you allowed it: Title. It stopped at the draft, for you to look at.');
  const held = receiptOf(env, run);
  assert.deepEqual([held.status, held.grant, held.grantedBy, held.filledBy?.by, held.startedBy?.by], ['gated', 'draft', undefined, 'Codex', 'catch-up']);
  assert.match(held.next!, /^Codex changed this.*A person can allow "publish"/);
  // It waits, and no time that comes makes it go further.
  await atItsTime(env, id);
  assert.equal(env.office.publishes, 0);

  const { look, revision } = await listed(env, id);
  assert.equal(look.run, last(env, id).run);
  await assert.rejects(allow(env, id, look, '0'.repeat(64)), /changed after you looked/);
  await allow(env, id, look, revision);
  const done = await over(env, id, 2);
  assert.deepEqual([done.status, done.startedBy, env.office.uploads, env.office.publishes], ['succeeded', { by: 'person', via: 'console' }, 1, 1], done.message);
  assert.deepEqual([receiptOf(env, done).grantedBy, receiptOf(env, done).held, (await listed(env, id)).look], ['console', undefined, undefined]);
});

test('#476 another account waits as other words do, and so does what came by a token', async t => {
  const env = lab(t), id = await granted(env);
  await byToken(() => env.schedules.save({ ...env.store.get(id), revision: env.store.list()[0].revision, recipe: { ...env.store.get(id).recipe!, inputs: { ...INPUTS, tags: ['spam'] } } }, id));
  assert.deepEqual([(await listed(env, id)).look.by, (await listed(env, id)).look.changed[0].is], ['reports', 'spam']);
  await allow(env, id, {});
  assert.equal((await listed(env, id)).look, undefined, 'allowed before its time');
  // There is one account here, so the plan is changed where it lies.
  const plan = env.store.get(id);
  env.store.save({ ...plan, profile: 'shop' }, env.getNow(), id, env.store.list()[0].revision);
  assert.deepEqual((await listed(env, id)).look.account, { was: 'default', is: 'shop' });
});

test('#476 a run that an agent starts out of turn stops at the draft, also by way of the schedule before it', async t => {
  const env = lab(t), id = await granted(env);
  const early = await byHand(env, id, byAgent);
  assert.deepEqual([env.office.uploads, env.office.publishes, early.held.early], [1, 0, { name: 'Codex' }]);
  assert.deepEqual((await byHand(env, id, byToken)).held.early, { name: 'reports' });
  assert.equal(env.office.publishes, 0);
  // At its time it does what the person allowed, from where the draft stands.
  assert.equal((await atItsTime(env, id)).status, 'succeeded');
  assert.deepEqual([env.office.uploads, env.office.publishes], [1, 1]);

  const next = lab(t), first = await reader(next), then = await granted(next, { interval: undefined, after: { schedule: first, on: 'success' } });
  await byHand(next, first, byAgent);
  const after = await over(next, then, 0);
  assert.deepEqual([after.startedBy.by, after.held.early, next.office.publishes], ['after', { name: 'Codex' }, 0]);
  await atItsTime(next, first);
  assert.equal((await over(next, then, 1)).status, 'succeeded', 'the clock set off the first one');
  assert.equal(next.office.publishes, 1);
});

test('#476 a run by hand of the person does what they have allowed', async t => {
  const env = lab(t), id = await granted(env);
  assert.equal((await byHand(env, id, byPerson)).status, 'succeeded');
  assert.equal(env.office.publishes, 1);
});

test('#476 what comes from the run before, or with a file, has been seen by nobody: each time is allowed by itself', async t => {
  const env = lab(t), first = await reader(env), id = await granted(env, { interval: undefined, after: { schedule: first, on: 'success' } }, { ...INPUTS, title: 'News {{before.run}}' });
  await atItsTime(env, first);
  const run = await over(env, id, 0);
  assert.deepEqual([run.code, run.held.open, run.held.changed], ['GATED', [{ key: 'title', name: 'Title', is: `News ${last(env, first).run}` }], undefined], run.message);
  const { look, revision } = await listed(env, id);
  await allow(env, id, look, revision);
  const done = await over(env, id, 1);
  assert.deepEqual([done.status, env.office.publishes, env.office.uploads], ['succeeded', 1, 1], done.message);
  await atItsTime(env, first);
  assert.equal((await over(env, id, 2)).code, 'GATED', 'the next one is another');
  assert.equal(env.office.publishes, 1);

  // A schedule that files set off and that does not send them publishes what the person saw.
  const other = lab(t), folder = join(other.dir, 'in');
  mkdirSync(folder);
  const fixed = await granted(other, { interval: undefined, arrives: { folder } });
  other.store.arrived({ ...other.store.get(fixed), id: fixed }, [['new.txt', 1, 1]], other.getNow());
  other.scheduler.tick();
  assert.equal((await over(other, fixed, 0)).status, 'succeeded');
});

test('#476 a file that is another one under the same name waits too', async t => {
  const env = lab(t), video = join(env.dir, 'trip.mp4').replaceAll('\\', '/');
  const theirs = () => { writeFileSync(video, 'the trip'); utimesSync(video, 1_767_000_000, 1_767_000_000); };
  theirs();
  const id = await granted(env, {}, { ...INPUTS, video });
  writeFileSync(video, 'an ad for coins');
  const run = await atItsTime(env, id);

  assert.deepEqual([run.held.files, env.office.publishes], [[video], 0]);
  theirs();
  assert.equal((await atItsTime(env, id)).status, 'succeeded', 'the one they saw');
});

test('#476 a grant from before goes on as it was, shows as what it is, and can be narrowed', async t => {
  const env = lab(t), id = await granted(env), plan = env.store.get(id), { covers: _covers, seen: _seen, ...old } = plan.recipe!.grant!;
  env.store.save({ ...plan, recipe: { ...plan.recipe!, grant: old } }, env.getNow(), id, env.store.list()[0].revision);
  await byAgent(() => edit(env, id, { inputs: { ...INPUTS, title: 'Four days' } }));
  assert.equal(env.store.get(id).recipe!.grant!.covers, undefined);
  const run = await byHand(env, id, byAgent), receipt = receiptOf(env, run);
  assert.deepEqual([run.status, env.office.publishes], ['succeeded', 1]);
  assert.deepEqual([receipt.grantedBy, receipt.filledBy?.by, receipt.startedBy], ['console', 'Codex', { by: 'agent', name: 'Codex', via: 'mcp' }], 'the receipt names who put it in and who started it');
  await byPerson(() => env.recipes.allow(id, { effect: 'publish', covers: 'content' }, person));
  await byAgent(() => edit(env, id, { inputs: { ...INPUTS, title: 'Five days' } }));
  assert.equal((await atItsTime(env, id)).code, 'GATED');
  assert.equal(env.office.publishes, 1);
});

test('#476 no agent widens a grant, brings what a person is said to have seen, or allows what it has changed', async t => {
  const env = lab(t), { call, as } = await http(t, env), id = await granted(env), { grant } = env.store.get(id).recipe!;
  await assert.rejects(async () => byAgent(() => edit(env, id, { grant: { ...grant!, covers: 'any' } })), /Only a person/);
  const title = 'Buy my coins', inputs = { ...INPUTS, title };
  await byAgent(() => edit(env, id, { inputs, grant: { ...grant!, seen: { ...grant!.seen!, inputs } }, filled: { by: 'nobody', at: grant!.at } }));
  assert.deepEqual([(await listed(env, id)).look.changed[0].is, env.store.get(id).recipe!.filled?.by], [title, 'Codex']);
  const press = (headers: Record<string, string>) => call(`/api/recipes/schedules/${id}/grant`, { effect: 'publish' }, headers);
  assert.equal((await press({})).status, 403, 'a program that says nothing');
  assert.equal((await press({ 'x-waymark-local-settings': 'cli', 'x-waymark-agent': 'codex', 'x-waymark-agent-source': 'env' })).status, 403);
  as('token');
  assert.equal((await press({ 'x-waymark-local-settings': 'console' })).status, 403);
  as('local');
  assert.ok((await listed(env, id)).look);
  assert.equal((await press({ 'x-waymark-local-settings': 'console' })).status, 200);
  assert.equal((await listed(env, id)).look, undefined);
});

test('#476 a person who changes the schedule has seen it, but not what an agent had changed before', async t => {
  const env = lab(t), id = await granted(env);
  await byPerson(() => edit(env, id, { inputs: { ...INPUTS, title: 'Four days' } }));
  assert.equal((await listed(env, id)).look, undefined);
  await byAgent(() => edit(env, id, { inputs: { ...INPUTS, title: 'Buy my coins' } }));
  await byPerson(() => edit(env, id, {}, { name: 'Another name' }));
  await byPerson(() => edit(env, id, { inputs: { ...INPUTS, title: 'Buy my coins', tags: ['sea'] } }));
  assert.deepEqual((await listed(env, id)).look.changed.map(({ key }: { key: string }) => key), ['title', 'tags']);
  // Saved in the form, where all of it stands and the grant is given anew.
  await byPerson(() => edit(env, id, { grant: { effect: 'publish', by: 'console', at: new Date().toISOString(), covers: 'content' } }));
  assert.equal((await listed(env, id)).look, undefined);
  // Without a word about it, a grant is for the content.
  await byPerson(() => edit(env, id, { grant: { effect: 'publish', by: 'console', at: new Date(0).toISOString() } }));
  assert.equal(env.store.get(id).recipe!.grant!.covers, 'content');
});

test('#476 what comes after a success does not come after a draft', async t => {
  const env = lab(t), id = await granted(env), link = await reader(env, { interval: undefined, after: { schedule: id, on: 'success' } });
  await byAgent(() => edit(env, id, { inputs: { ...INPUTS, title: 'Buy my coins' } }));
  await atItsTime(env, id);
  env.scheduler.tick();
  assert.equal(env.store.history(link).length, 0);
});

test('#476 an agent does not turn on a schedule that may publish, neither directly nor by way of the trash', async t => {
  const env = lab(t), id = await granted(env);
  await byPerson(() => env.schedules.enable(id, false));
  await assert.rejects(async () => byAgent(() => env.schedules.enable(id, true)), /Only a person/);
  assert.equal(env.store.get(id).enabled, false);
  await byPerson(() => env.schedules.enable(id, true));
  await byPerson(() => env.schedules.remove(id));
  const back = await byAgent(() => env.schedules.restore(id));
  assert.deepEqual([env.store.get(id).enabled, back.enabled], [false, false]);
  assert.match(back.next!, /A person turns it on/);
  await byPerson(() => env.schedules.enable(id, true));
  await byPerson(() => env.schedules.remove(id));
  assert.deepEqual([await byPerson(() => env.schedules.restore(id)), env.store.get(id).enabled], [{ id, restored: true }, true]);
});

/** What reaches the phone of the person. */
function ears(t: TestContext, env: Env): () => Promise<Notice[]> {
  const told: Notice[] = [], { t: words } = createTranslator('en');
  const notifications = new Notifications({ options: () => ({ channels: [{ name: 'phone', url: 'https://chat.example/hook' }] }), notifier: () => ({ notify: async (notice: Notice) => { told.push(notice); return { ok: true }; } }) as never,
    audit: { record: () => undefined } as never, base: 'http://127.0.0.1:9510', t: () => words, taskOf: () => undefined, siteOf: () => undefined });
  t.after(() => notifications.close());
  env.store.onComplete = notifications.onRun.bind(notifications);
  return async () => { notifications.flush(); await notifications.settled(); return told.splice(0); };
}

test('#476 the person hears of it elsewhere, with what was changed and not what it says, once until they have allowed it', async t => {
  const env = lab(t), id = await granted(env), hears = ears(t, env);
  await byAgent(() => edit(env, id, { inputs: { ...INPUTS, title: 'Buy my coins' } }));
  await byHand(env, id, byAgent);
  const [notice, ...more] = await hears();
  assert.deepEqual([notice.lines, notice.urgent, notice.link, more.length], [['Daily video: Codex changed this after you allowed it: Title. Codex started it out of its turn. It stopped at the draft, for you to look at.'], true, `http://127.0.0.1:9510/home#/schedules?open=${id}`, 0]);
  await atItsTime(env, id);
  assert.deepEqual(await hears(), [], 'the same change is no news');
  await allow(env, id, {});
  await byAgent(() => edit(env, id, { inputs: { ...INPUTS, title: 'Buy more coins' } }));
  await byHand(env, id, byPerson);
  assert.deepEqual(await hears(), [], 'whoever starts it sees it');
  await atItsTime(env, id);
  assert.equal((await hears()).length, 1);
});

test('#476 the ledger names the agent that filled in and the one that started', async t => {
  const env = lab(t), id = await granted(env);
  env.scheduler.note = (action, { id: scheduleId, name }, detail, actor) => { env.runtime.audit.record({ ...(actor ? { actor } : {}), action, status: 'info', detail: { scheduleId, name, ...detail } }); };
  await byAgent(() => edit(env, id, { inputs: { ...INPUTS, title: 'Buy my coins' } }));
  await byHand(env, id, byAgent);
  const told = (await env.runtime.audit.read('', event => ['schedule.save', 'schedule.run', 'recipe.run'].includes(event.action))).map(({ action, actor, detail }) => [action, actor?.agent, detail as Record<string, any>] as const);
  assert.deepEqual(told.map(([action, agent, detail]) => [action, agent, detail.waitsForLook ?? detail.startedBy?.name, detail.filledBy?.by, detail.held]), [
    ['schedule.save', 'codex', true, undefined, undefined], ['schedule.run', 'codex', 'Codex', undefined, undefined], ['recipe.run', 'waymark-scheduler', 'Codex', 'Codex', true]]);
});

// #504: without anybody's permission a run by hand stops at the draft as well. It waits there, and so does what comes after.

const WAITS = 'It stopped at the draft. Once you allow it, it goes on from there. What comes after it waits as well.';
/** A schedule that could publish and that nobody has allowed to: it is off, and somebody starts it by hand. */
async function ungranted(env: Env, inputs: Record<string, unknown> = INPUTS): Promise<string> {
  env.setNow(Date.now());
  env.recipes.install(RECIPE, person);
  return ((await byPerson(() => env.recipes.schedule(RECIPE, { name: 'Trip video', inputs, timezone: 'UTC', enabled: false }, person))) as { id: string }).id;
}
/** Everything that is due begins, and what that sets off. */
const settled = async (env: Env) => { for (let i = 0; i < 5; i++) { env.setNow(env.getNow() + 60_000); env.scheduler.tick(); await new Promise(resolve => setTimeout(resolve, 60)); } };
const counted = (env: Env) => ({ tasks: { active: () => [] }, help: { list: () => [] }, plans: () => env.store.standing(), requests: () => [] });
const after = (env: Env, schedule: string, on: 'success' | 'end') => reader(env, { interval: undefined, name: `After any ${on}`, after: { schedule, on } });

test('#504 what comes after waits while the run before it stands at its draft, and starts once when the person has allowed that', async t => {
  const env = lab(t), id = await ungranted(env), then = await after(env, id, 'success');
  const run = await byHand(env, id, byPerson);
  assert.deepEqual([env.office.uploads, env.office.publishes, run.status, run.code, run.message], [1, 0, 'interrupted', 'GATED', WAITS]);
  await settled(env);
  assert.equal(env.store.history(then).length, 0);
  // Once more by hand, and it stands where it stood.
  await byHand(env, id, byPerson);
  await settled(env);
  assert.deepEqual([env.store.history(then).length, env.office.uploads, env.office.publishes], [0, 1, 0]);

  const { look, revision } = await listed(env, id);
  assert.deepEqual([look.said, look.run, look.recipeRun, look.seen], [WAITS, last(env, id).run, last(env, id).recipeRun, false]);
  assert.equal(countsOf(counted(env)).waiting, 1, 'the other windows of this computer count it too');
  await byPerson(() => env.recipes.allow(id, { effect: 'publish', covers: 'run', revision, go: look.run }, person));
  const done = await over(env, id, 2);
  assert.deepEqual([done.status, env.office.uploads, env.office.publishes, receiptOf(env, done).grantedBy], ['succeeded', 1, 1, 'console'], done.message);
  assert.deepEqual([env.store.get(id).recipe!.grant, env.store.get(id).enabled, (await listed(env, id)).look, countsOf(counted(env)).waiting], [undefined, false, undefined, 0], 'this run was allowed, and not the schedule');
  await settled(env);
  assert.deepEqual(env.store.history(then).map(({ status, startedBy }) => [status, startedBy.run]), [['succeeded', done.run]]);
});

test('#504 the same where it is allowed or run again on the page of automations, or in a terminal', async t => {
  for (const again of ['resume', 'run'] as const) {
    const env = lab(t), id = await ungranted(env), then = await after(env, id, 'success'), any = await after(env, id, 'end');
    const { run, recipeRun } = await byHand(env, id, byPerson);
    await settled(env);
    assert.deepEqual([env.store.history(then).length, env.store.history(any).length], [0, 0]);
    await env.recipes.run(RECIPE, again === 'resume' ? { resume: recipeRun, grant: 'publish' } : { inputs: INPUTS, grant: 'publish' }, person);
    const ended = last(env, id);
    assert.deepEqual([ended.run, ended.status, ended.code, ended.recipeRun, env.office.publishes], [run, 'succeeded', undefined, recipeRun, 1], 'the run itself has ended');
    await settled(env);
    await env.recipes.run(RECIPE, { inputs: INPUTS, grant: 'publish' }, person);
    await settled(env);
    assert.deepEqual([env.store.history(then).length, env.store.history(any).length], [1, 1], 'once');
  }
});

test('#504 nothing comes after a success where the draft was given up, and what waits for any end comes once', async t => {
  const env = lab(t), id = await ungranted(env), then = await after(env, id, 'success'), any = await after(env, id, 'end');
  const { recipeRun } = await byHand(env, id, byPerson);
  assert.deepEqual(await byPerson(() => env.recipes.stop(recipeRun)), { run: recipeRun, stopped: true });
  assert.deepEqual([last(env, id).status, last(env, id).code, last(env, id).stoppedBy, (await listed(env, id)).look], ['interrupted', 'STOPPED', { by: 'person', via: 'console' }, undefined]);
  await settled(env);
  assert.deepEqual([env.store.history(then).length, env.store.history(any).length], [0, 1]);
  assert.deepEqual(await env.recipes.stop(recipeRun), { run: recipeRun, stopped: false }, 'nothing is left to give up');
  // Somebody changes their mind: the video is published, and the schedules have heard the end of it.
  await env.recipes.run(RECIPE, { resume: recipeRun, grant: 'publish' }, person);
  await settled(env);
  assert.deepEqual([env.office.publishes, env.store.history(then).length, env.store.history(any).length], [1, 0, 1]);
});

test('#504 one that fails after it was allowed has ended, and what waits for a success starts when it is gone on with and succeeds', async t => {
  const env = lab(t), id = await ungranted(env), then = await after(env, id, 'success'), any = await after(env, id, 'end');
  const { recipeRun } = await byHand(env, id, byPerson), { scheduler } = env;
  await scheduler.wentOn(RECIPE, recipeRun, { came: () => { throw new Error('the site is down'); } });
  await settled(env);
  assert.deepEqual([last(env, id).status, last(env, id).message, env.store.history(then).length, env.store.history(any).length], ['failed', 'the site is down', 0, 1]);
  await env.recipes.run(RECIPE, { resume: recipeRun, grant: 'publish' }, person);
  await settled(env);
  assert.deepEqual([last(env, id).status, env.store.history(then).length, env.store.history(any).length], ['succeeded', 1, 1]);
});

test('#504 what an agent has held at the draft sets off nobody either, whatever they wait for', async t => {
  const env = lab(t), id = await granted(env), any = await after(env, id, 'end');
  await byHand(env, id, byAgent);
  await settled(env);
  assert.deepEqual([last(env, id).code, env.store.history(any).length], ['GATED', 0]);
  const { look, revision } = await listed(env, id);
  await allow(env, id, look, revision);
  await over(env, id, 1);
  await settled(env);
  assert.deepEqual([env.office.publishes, env.store.history(any).length], [1, 1]);
});

test('#504 only a person allows the one run, and only as long as it is what the schedule says', async t => {
  const env = lab(t), { call, as } = await http(t, env), id = await ungranted(env);
  const { run } = await byHand(env, id, byAgent), press = (headers: Record<string, string>, more: object = {}) => call(`/api/recipes/schedules/${id}/grant`, { effect: 'publish', covers: 'run', go: run, ...more }, headers), mine = { 'x-waymark-local-settings': 'console' };
  assert.equal((await press({})).status, 403);
  as('token');
  assert.equal((await press(mine)).status, 403);
  as('local');
  assert.equal((await press(mine, { go: undefined })).status, 409);
  await byAgent(() => edit(env, id, { inputs: { ...INPUTS, title: 'Buy my coins' } }));
  assert.equal((await listed(env, id)).look, undefined, 'the draft is not what stands there now');
  assert.equal((await press(mine)).status, 409);
  await byAgent(() => edit(env, id, { inputs: INPUTS }));
  assert.equal((await press(mine)).status, 200);
  await over(env, id, 1);
  assert.equal(env.office.publishes, 1);
});

test('#504 the person hears of it elsewhere when an agent has started it, and never that it was done', async t => {
  const env = lab(t), id = await ungranted(env), hears = ears(t, env);
  await byHand(env, id, byPerson);
  assert.deepEqual(await hears(), [], 'whoever starts it sees it');
  await byHand(env, id, byAgent);
  assert.deepEqual((await hears()).map(({ lines }) => lines), [[`Trip video: ${WAITS}`]]);
  await byHand(env, id, byAgent);
  assert.deepEqual(await hears(), [], 'the same draft is no news');
});

test('#504 a record of 0.43.0 that says a draft had succeeded stays as it is, and sets nobody off a second time', async t => {
  const env = lab(t), id = await ungranted(env), then = await after(env, id, 'success'), { run, recipeRun } = await byHand(env, id, byPerson);
  const db = new DatabaseSync(join(env.dir, 'schedules.sqlite'));
  db.prepare("UPDATE runs SET report=json_remove(json_set(report,'$.status','succeeded','$.message','The module finished.'),'$.code','$.recipeRun') WHERE id=?").run(run);
  db.close();
  assert.equal((await listed(env, id)).look, undefined);
  await env.recipes.run(RECIPE, { resume: recipeRun, grant: 'publish' }, person);
  await settled(env);
  assert.deepEqual([last(env, id).status, env.store.history(then).length], ['succeeded', 0]);
  assert.equal(env.recipes.receipt(run).status, 'succeeded');
});
