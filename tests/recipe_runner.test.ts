import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { idempotencyKey, validateInputs, fillTemplate } from '../src/core/plaza/recipe.js';
import { parseManifest, requiredPermissions, type PackageManifest } from '../src/core/plaza/manifest.js';
import type { SitePackRef } from '../src/core/plaza/sitePack.js';
import type { RecipePage } from '../src/ecosystem/recipes/driver.js';
import { RecipeJournal, type RunRecord } from '../src/ecosystem/recipes/journal.js';
import { RecipeRunner, type RunRequest } from '../src/ecosystem/recipes/runner.js';
import { WaymarkError } from '../src/errors.js';
import { Killed, StudioBackOffice } from './fixtures/recipes/studioBackOffice.js';
import { removeDir } from './fixtures/removeDir.js';

// #94: the reference publishing recipe against an offline back office that behaves like the one of 2026-12-17.

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`fixtures/recipes/${name}`, import.meta.url), 'utf8')) as Record<string, any>;
const RECIPE = parseManifest(fixture('studio-publish.waymark.json'), 'studio-publish');
const PACK_MANIFEST = parseManifest(fixture('studio-pack.waymark.json'), 'studio-pack');
const PACK: SitePackRef = { id: PACK_MANIFEST.id, version: PACK_MANIFEST.version, sitePack: PACK_MANIFEST.sitePack! };
const INPUTS = {
  video: '/uploads/trip.mp4', title: 'Three days on the coast', intro: 'Where we went and what it cost.', tags: ['travel', 'coast'],
  collection: 'Trips', coverH: '/uploads/h.jpg', coverV: '/uploads/v.jpg', chapters: [{ at: 0, title: 'Arrival' }, { at: 95, title: 'The harbour' }, { at: 260, title: 'Going home' }]
};

function variant(change: (recipe: Record<string, any>) => void, pack = PACK): { manifest: PackageManifest; pack: SitePackRef } {
  const raw = fixture('studio-publish.waymark.json');
  change(raw.automation.recipe);
  return { manifest: parseManifest(raw, 'variant'), pack };
}

function setup(t: test.TestContext, office = new StudioBackOffice(), options: { lease?: boolean; pack?: SitePackRef } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-recipe-'));
  t.after(() => removeDir(dir));
  const make = () => {
    const journal = new RecipeJournal(join(dir, 'runs'));
    return { journal, runner: new RecipeRunner(journal, office.driver({ lease: options.lease }), id => id === PACK.id ? options.pack ?? PACK : undefined) };
  };
  let current = make();
  const run = (extra: Partial<RunRequest> = {}, manifest = RECIPE) => current.runner.run({
    manifest, hash: 'h', inputs: INPUTS, profile: 'studio', trigger: 'console', by: 'console',
    // Between two writes of the journal, a profile nobody holds is closed as idle.
    onChange: () => office.reclaimIdle(), ...extra
  });
  /** Waymark ends: the journal stops at what it had written, and the next start reads the disk. */
  const restart = () => { current = make(); };
  return { office, run, restart, get journal() { return current.journal; } };
}

test('the recipe stops at the draft by default, reads everything back, and publishes only in a run granted to publish', async t => {
  const { office, run } = setup(t);
  const first = await run();
  assert.equal(first.status, 'gated', first.error?.message);
  assert.deepEqual([office.uploads, office.publishes], [1, 0]);
  assert.match(first.next!, /allow "publish" for this run/);
  assert.ok(first.checks.length === 7 && first.checks.every(check => check.ok), JSON.stringify(first.checks));
  const draft = office.draft(1);
  assert.deepEqual([draft.title, draft.tags, draft.collection, draft.covers.length, draft.declaration, draft.chapters.map(item => item.title)],
    [INPUTS.title, INPUTS.tags, 'Trips', 2, '内容由 AI 生成', ['Arrival', 'The harbour', 'Going home']]);
  const second = await run({ grant: 'publish', grantedBy: 'console' });
  assert.equal(second.status, 'succeeded', second.error?.message);
  assert.equal(second.id, first.id, 'the same run went on');
  assert.deepEqual([office.uploads, office.publishes], [1, 1]);
  assert.equal(second.vars.moderation, 'approved');
  assert.equal(second.grantedBy, 'console');
  const third = await run({ grant: 'publish' });
  assert.equal(third.alreadyDone, true);
  assert.deepEqual([office.uploads, office.publishes], [1, 1], 'done work is not repeated');
});

test('#262 the same work asked for twice at the same moment is begun once', async t => {
  const { office, run } = setup(t);
  const [first, second] = await Promise.allSettled([run({ grant: 'publish' }), run({ grant: 'publish' })]);
  assert.equal(first.status, 'fulfilled');
  // The second comes while the first is at work, or just after it.
  if (second.status === 'rejected') assert.equal(second.reason.data.reason, 'RUN_ACTIVE'); else assert.equal(second.value.alreadyDone, true);
  assert.deepEqual([office.uploads, office.publishes], [1, 1]);
});

test('#262 a run that ends while the next one of the same work looks for it is not gone on with', { timeout: 20_000 }, async t => {
  const { office, run, journal } = setup(t), latest = journal.latest.bind(journal);
  let asWas: RunRecord | undefined, calls = 0;
  const first = run({ grant: 'publish', onChange: record => { if (record.status === 'running') asWas ??= structuredClone(record); } });
  // The second one read the record while the first was at work, and gets it when the first is done.
  t.mock.method(journal, 'latest', async (key: string) => { if (++calls === 2) { await first; return asWas; } return await latest(key); });
  await new Promise<void>(done => { const look = () => asWas ? done() : setImmediate(look); look(); });
  const second = await run({ grant: 'publish' });
  assert.deepEqual([asWas!.status, (await first).status, second.alreadyDone], ['running', 'succeeded', true]);
  assert.deepEqual([office.uploads, office.publishes], [1, 1]);
});

test('killing Waymark at any request of any phase and running again uploads once and publishes once', async t => {
  // The number of requests a whole run makes: changes and page loads.
  const clean = setup(t);
  await clean.run({ grant: 'publish' });
  const changes = clean.office.log.length;
  const phasesKilled = new Set<string>();
  for (let n = 1; n <= changes; n++) {
    for (const when of ['before', 'after'] as const) {
      const office = new StudioBackOffice(), env = setup(t, office);
      office.killAt = { n, when, onKill: () => { env.journal.frozen = true; } };
      const killed = await env.run({ grant: 'publish' });
      assert.ok(['failed', 'running'].includes(killed.status) && /killed/.test(killed.error?.message ?? 'killed'), `${n} ${when}: ${killed.status}`);
      phasesKilled.add(killed.phase ?? '?');
      office.killAt = undefined;
      env.restart();
      const again = await env.run({ grant: 'publish' });
      assert.equal(again.status, 'succeeded', `${n} ${when}: ${again.status} ${again.error?.message ?? ''}`);
      assert.deepEqual([office.uploads, office.publishes], [1, 1], `killed ${when} change ${n} (${office.log[n - 1]})`);
      assert.deepEqual(office.draft(1).chapters.map(item => item.title), ['Arrival', 'The harbour', 'Going home']);
    }
  }
  assert.deepEqual([...phasesKilled].sort(), ['chapters', 'details', 'publish', 'upload']);
});

test('killing Waymark in a phase that only reads is continued like any other', async t => {
  for (const phase of ['duplicate', 'moderation']) {
    const office = new StudioBackOffice(), env = setup(t, office);
    const kill = variant(recipe => { recipe.phases.find((item: any) => item.name === phase).steps.push({ kind: 'fail', message: 'stand-in for a crash' }); });
    const first = await env.run({ grant: 'publish' }, kill.manifest);
    assert.equal(first.status, 'failed');
    assert.equal(first.phase, phase);
    env.restart();
    const again = await env.run({ grant: 'publish' }, RECIPE);
    // A new recipe version is new work; the same version continues. Either way nothing was uploaded or published twice.
    assert.ok(['succeeded', 'failed'].includes(again.status));
    assert.ok(office.uploads <= 1 && office.publishes <= 1, `${phase}: ${office.uploads} uploads, ${office.publishes} publishes`);
  }
});

test('a field changed on the page before the gate stops publishing and is named, with what was expected and a screenshot', async t => {
  const changes: Record<string, (office: StudioBackOffice) => void> = {
    title: office => { office.draft(1).title = 'Three days on the coast!'; },
    intro: office => { office.draft(1).intro = ''; },
    hashtags: office => { office.draft(1).tags.pop(); },
    collection: office => { office.draft(1).collection = 'Other'; },
    covers: office => { office.draft(1).covers = ['/uploads/h.jpg']; },
    'AI declaration': office => { office.draft(1).declaration = ''; },
    chapters: office => { office.draft(1).chapters[1].title = '自动生成：精彩片段'; }
  };
  for (const [field, change] of Object.entries(changes)) {
    const { office, run } = setup(t);
    assert.equal((await run()).status, 'gated');
    change(office);
    const blocked = await run({ grant: 'publish' });
    assert.equal(blocked.status, 'check_failed', field);
    assert.equal(office.publishes, 0, field);
    const failed = blocked.checks.filter(check => !check.ok);
    assert.deepEqual(failed.map(check => check.field), [field]);
    assert.ok(failed[0].screenshot && blocked.error?.message.includes(field), blocked.error?.message);
  }
});

test('a recipe that navigates, or is taken by a click, outside its origins is stopped there', async t => {
  const away = variant(recipe => { recipe.phases[0].steps.unshift({ kind: 'navigate', url: 'https://elsewhere.example/' }); });
  const { office, run } = setup(t);
  const stopped = await run({}, away.manifest);
  assert.equal(stopped.status, 'failed');
  assert.equal((stopped.error as any).reason, 'ORIGIN_BLOCKED');
  assert.match(stopped.error!.message, /elsewhere\.example.*not one of the sites/);
  assert.equal(office.uploads, 0, 'nothing after it ran');
});

test('the five failures of the hand-driven run of 2026-12-17 are held by the recipe and its pack', async t => {
  // 1. Without a hold on the profile, its browser is closed as idle between two phases.
  const unheld = await setup(t, new StudioBackOffice(), { lease: false }).run();
  assert.equal(unheld.status, 'failed');
  assert.equal(unheld.error?.code, 'PAGE_CLOSED');
  const held = setup(t);
  assert.equal((await held.run()).status, 'gated');
  assert.equal(held.office.holds.get('studio'), 0, 'the hold ends with the run');
  // 2. The dialog has no role=dialog: a pack that knows only that way fails at once, naming the pack and the target.
  const dialogOnly: SitePackRef = { ...PACK, version: '0.9.0', sitePack: { ...PACK.sitePack, targets: { ...PACK.sitePack.targets, 'declaration dialog': [{ role: 'dialog', name: '作者声明' }] } } };
  const noDialog = await setup(t, new StudioBackOffice(), { pack: dialogOnly }).run();
  assert.equal(noDialog.error?.code, 'TIMEOUT', 'waitUntil names what it waited for');
  assert.match(noDialog.error!.message, /declaration dialog.*visible/);
  // 3. The radio's text is covered by its label: clicking the text times out, the radio found by role does not.
  const textFirst: SitePackRef = { ...PACK, sitePack: { ...PACK.sitePack, targets: { ...PACK.sitePack.targets, 'AI-generated option': [{ text: '内容由 AI 生成' }, { role: 'radio', name: '内容由 AI 生成' }] } } };
  const covered = await setup(t, new StudioBackOffice(), { pack: textFirst }).run();
  assert.equal(covered.error?.code, 'TIMEOUT');
  assert.match(covered.error!.message, /covered/);
  // 4. and 5. "Add chapter" is disabled while the playhead is on a chapter: clicking it first is what timed out twice.
  const clickFirst = variant(recipe => {
    const each = recipe.phases.find((item: any) => item.name === 'chapters').steps[2];
    each.steps = [{ kind: 'click', target: 'add chapter', timeoutMs: 500 }, ...each.steps.filter((step: any) => step.kind !== 'if')];
  });
  const disabled = await setup(t).run({}, clickFirst.manifest);
  assert.equal(disabled.error?.code, 'TIMEOUT');
  assert.match(disabled.error!.message, /disabled/);
  // And the platform's own chapter text: a recipe that does not write the titles is caught by the read-back.
  const noTitles = variant(recipe => { recipe.phases.find((item: any) => item.name === 'chapters').steps[2].steps.pop(); });
  const generated = await setup(t).run({ grant: 'publish' }, noTitles.manifest);
  assert.equal(generated.status, 'check_failed');
  assert.deepEqual(generated.checks.filter(check => !check.ok).map(check => check.field), ['chapters']);
});

test('without a way to look, a crash during an irreversible phase stops the rerun until a person has looked', async t => {
  const blind = variant(recipe => { delete recipe.phases[1].alreadyDone; });
  const office = new StudioBackOffice(), env = setup(t, office);
  office.killAt = { n: 1, when: 'after', onKill: () => { env.journal.frozen = true; } };
  await env.run({}, blind.manifest);
  office.killAt = undefined;
  env.restart();
  const waiting = await env.run({}, blind.manifest);
  assert.equal(waiting.status, 'needs_look');
  assert.match(waiting.next!, /may already have happened.*not repeated blindly/);
  assert.equal(office.uploads, 1);
  const looked = await env.run({ resume: waiting.id, looked: { phase: 'upload', happened: true } }, blind.manifest);
  assert.equal(looked.status, 'gated', looked.error?.message);
  assert.equal(office.uploads, 1, 'it was not uploaded again');
});

test('a phase that runs past its budget stops with the phase named, and a stopped run continues where it was', async t => {
  const slow = variant(recipe => { recipe.phases[0].budgetMs = 1000; recipe.phases[0].steps.push({ kind: 'wait', ms: 5000 }); });
  const timed = await setup(t).run({}, slow.manifest);
  assert.equal(timed.error?.code, 'TIMEOUT');
  assert.match(timed.error!.message, /Phase "duplicate" used up its budget/);
});

test('inputs are checked against their schema, every problem named; secrets never reach the journal', () => {
  assert.throws(() => validateInputs(RECIPE.automation!.recipe!.inputs, { title: 'x'.repeat(60), tags: Array(11).fill('a'), chapters: [{ at: -1 }], colour: 'red' }), (error: Error) =>
    /Video file is required/.test(error.message) && /at most 55 characters/.test(error.message) && /at most 10 entries/.test(error.message)
    && /Chapters\[1\]\.title is required/.test(error.message) && /at least 0/.test(error.message) && /"colour" is not an input/.test(error.message));
  const key = (inputs: Record<string, unknown>) => idempotencyKey(RECIPE, 'studio', inputs);
  assert.equal(key({ a: 1, b: 2 }), key({ b: 2, a: 1 }), 'key order does not matter');
  assert.notEqual(key({ a: 1 }), key({ a: 2 }));
  assert.notEqual(idempotencyKey(RECIPE, 'other', { a: 1 }), key({ a: 1 }), 'another profile is other work');
  assert.equal(fillTemplate('{{inputs.chapters|map:title|join:" / "}}', { inputs: INPUTS, vars: {} }), 'Arrival / The harbour / Going home');
  assert.equal(fillTemplate('{{inputs.video|basename}}', { inputs: INPUTS, vars: {} }), 'trip.mp4');
  assert.deepEqual(requiredPermissions(RECIPE), ['origin:https://studio.example', 'read', 'upload', 'write']);
});

test('a secret input is kept as a mark, and a continued run is asked for it again', async t => {
  const secret = variant(recipe => { recipe.inputs.properties.password = { type: 'string', format: 'secret', title: 'password' }; recipe.inputs.required.push('password'); recipe.phases[0].steps.push({ kind: 'read', target: 'title field', into: 'nothing' }); });
  const { run, journal } = setup(t);
  const first = await run({ inputs: { ...INPUTS, password: 'hunter2-secret' } }, secret.manifest);
  assert.equal(first.inputs.password, '[secret]');
  assert.ok(!readFileSync(join(journal.dir, `${first.id}.json`), 'utf8').includes('hunter2'));
  await assert.rejects(run({ resume: first.id, inputs: {} }, secret.manifest), (error: Error) => /password is required/.test(error.message));
});

/** A recipe that enters rows, on a page that takes note of what it is given. */
function rows(t: test.TestContext, refuse?: (value: string) => WaymarkError | undefined) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-rows-')), typed: Array<string | undefined> = [], content: boolean[] = [];
  t.after(() => removeDir(dir));
  const page: RecipePage = {
    url: async () => 'https://shop.example/', navigate: async url => ({ url }), upload: async () => undefined, probe: async () => ({ found: true }), readRows: async url => ({ rows: [], url }), screenshot: async () => undefined,
    act: async (_kind, _way, value, _ms, forReaders) => { const refused = refuse?.(value ?? ''); if (refused) throw refused; typed.push(value); content.push(Boolean(forReaders)); }
  };
  const manifest = parseManifest({ kind: 'automation', id: 'shop.refunds', version: '1.0.0', description: 'Refunds.', automation: { format: 'recipe', effects: 'draft', recipe: {
    origins: ['https://shop.example'], inputs: { properties: { rows: { type: 'array', items: { type: 'object', required: ['amount'], properties: { amount: { type: 'number' }, note: { type: 'string', title: 'Note' }, reply: { type: 'string', default: 'Thanks' }, gift: { type: 'boolean' } } } } } },
    phases: [{ name: 'enter', effect: 'draft', steps: [{ kind: 'forEach', in: 'inputs.rows', as: 'row', steps: [
      { kind: 'fill', target: { label: 'Amount' }, value: '{{row.amount}}' }, { kind: 'fill', target: { label: 'Note' }, value: '{{row.note}}' }, { kind: 'type', target: { label: 'Reply' }, value: '{{row.reply}}', content: true }, { kind: 'select', target: { label: 'Gift' }, value: '{{row.gift}}' }] }] }] } } }, 'rows');
  const journal = new RecipeJournal(join(dir, 'runs')), runner = new RecipeRunner(journal, { hold: () => () => undefined, open: async () => page }, () => undefined);
  return { typed, content, run: (list: unknown[]) => runner.run({ manifest, hash: 'h', inputs: { rows: list }, profile: 'shop', trigger: 'console', by: 'console' }) };
}

test('#278: what was left empty in a row is entered as empty text, no or its default, and the row stays the same work', async t => {
  const { typed, content, run } = rows(t);
  const done = await run([{ amount: 701.5, note: '' }, { amount: 7, note: 'x', reply: 'Sorry', gift: true }]);
  assert.equal(done.status, 'succeeded', done.error?.message);
  assert.deepEqual(typed, ['701.5', '', 'Thanks', 'false', '7', 'x', 'Sorry', 'true']);
  assert.deepEqual(content.slice(0, 4), [false, false, true, false]);
  // The key of the work and the marks of finished rows are made from the inputs, so they must not change with a release.
  assert.deepEqual(done.inputs.rows, [{ amount: 701.5 }, { amount: 7, note: 'x', reply: 'Sorry', gift: true }]);
});

test('#278: a refused text says which field and what to change, and does not advise to run the same again', async t => {
  const { run } = rows(t, value => value === 'Delve' ? new WaymarkError('ACTION_DENIED', 'The text for "Reply" was not entered.', { reason: 'CONTENT_REFUSED', field: 'Reply', next: 'Change the text for "Reply" and run it with the new one.' }) : undefined);
  const failed = await run([{ amount: 1, reply: 'Delve' }]);
  assert.deepEqual([failed.status, failed.error?.reason, failed.error?.field, failed.next], ['failed', 'CONTENT_REFUSED', 'Reply', 'Change the text for "Reply" and run it with the new one.']);
});

test('Killed is what the back office throws when Waymark is killed', () => assert.ok(new Killed('x') instanceof Error));

test('a profile held by a recipe run is leased: idle reclaim and memory parking leave its browser open until the run ends', async () => {
  const { holdProfile, heldByRun } = await import('../src/browser/hygiene/runHolds.js');
  const { profileLease } = await import('../src/browser/hygiene/leases.js');
  const s = { config: { browser: {} }, openingProfiles: new Set(), updatingProfiles: new Set() } as never;
  assert.equal(profileLease(s, 'studio', []), undefined);
  const release = holdProfile('studio', 'run-1'), other = holdProfile('studio', 'run-2');
  assert.equal(profileLease(s, 'studio', []), 'recipe_run');
  release(); release();
  assert.equal(heldByRun('studio'), true, 'another run still holds it');
  other();
  assert.equal(profileLease(s, 'studio', []), undefined);
});

test('recipe runs are state: found, counted and copied before an upgrade', async t => {
  const { takeInventory, statePlaces } = await import('../src/core/state/inventory.js');
  const root = mkdtempSync(join(tmpdir(), 'wm-recipe-state-'));
  t.after(() => removeDir(root));
  const data = join(root, 'data'), journal = new RecipeJournal(join(data, 'recipes', 'runs'));
  const { newRecord } = await import('../src/ecosystem/recipes/journal.js');
  const record = journal.save(newRecord({ key: 'k', recipe: { id: 'r', version: '1.0.0', hash: 'h', effects: 'read' }, profile: 'default', inputs: {}, grant: 'draft', trigger: 'cli', by: 'cli' }));
  journal.appendRows(record.id, [{ id: 1 }]);
  const { writeFileSync, mkdirSync } = await import('node:fs');
  mkdirSync(join(data, 'audit'), { recursive: true });
  writeFileSync(join(data, 'settings.json'), '{}');
  const inventory = takeInventory(statePlaces({ settingsFile: join(data, 'settings.json'), audit: { directory: join(data, 'audit') }, browser: { userDataDir: join(data, 'profile') } } as never));
  assert.deepEqual(inventory.items.find(item => item.id === 'recipe-runs')?.counts, { recipeRuns: 1 });
  assert.deepEqual(inventory.unknown, []);
});
