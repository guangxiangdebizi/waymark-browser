import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import type { DeclarativeScript } from '../src/browser/scripts/script.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../src/config.js';
import { BUILTIN_RECIPES, BUILTIN_SITE_PACKS } from '../src/core/plaza/builtinPacks.js';
import { FOREIGN_LIMITS, beyondForeignLimits, repeatsWithinRepeat } from '../src/core/plaza/foreignLimits.js';
import { parseManifest } from '../src/core/plaza/manifest.js';
import { PlazaRegistry } from '../src/ecosystem/plaza/registry.js';
import { plazaOf } from '../src/ecosystem/plaza/service.js';
import { folderPackages, MANIFEST_FILE } from '../src/ecosystem/plaza/sources.js';
import { recipeFromScript } from '../src/ecosystem/recipes/fromScript.js';
import { newRecord, RecipeJournal } from '../src/ecosystem/recipes/journal.js';
import type { RecipePage } from '../src/ecosystem/recipes/driver.js';
import { RecipeRunner, type RunRequest } from '../src/ecosystem/recipes/runner.js';
import { scriptNames } from '../src/schedules/browser.js';
import { planSchema, type Capture, type Plan } from '../src/schedules/plan.js';
import { assertRounds, visitRound } from '../src/schedules/rounds.js';
import { DEFAULT_PACE } from '../src/schedules/pace.js';
import { SitePacer } from '../src/schedules/pacing.js';
import { Scheduler } from '../src/schedules/scheduler.js';
import { NO_MODULES, scheduleService } from '../src/schedules/service.js';
import { ScheduleStore } from '../src/schedules/store.js';
import { removeDir } from './fixtures/removeDir.js';

// Issue #220, last part: the formats of recipes, site packs and schedules held one's own work to numbers that were meant
// for a stranger's package, or for nobody. A stranger's stays bounded, with the reason; one's own does not.

const person = { person: true, label: 'console' };
const folder = (t: TestContext) => { const dir = mkdtempSync(join(tmpdir(), 'wm-220f-')); t.after(() => removeDir(dir)); return dir; };
/** `close`: the test closes nothing itself. The folder goes after the file in it is closed. */
function storeOf(t: TestContext, close = true) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-220s-')), store = new ScheduleStore(join(dir, 's.sqlite'));
  t.after(() => { if (close) store.close(); removeDir(dir); });
  return store;
}
const wait = { kind: 'wait', ms: 1 };
const phase = (more: Record<string, unknown> = {}) => ({ name: 'read', effect: 'read', steps: [wait], ...more });
const recipe = (more: Record<string, unknown> = {}, id = 'mine.large') => ({ kind: 'automation', id, version: '1.0.0', description: 'A recipe', automation: { format: 'recipe', effects: 'read', recipe: { phases: [phase()], ...more } } });
const pack = (more: Record<string, unknown>) => ({ kind: 'site-pack', id: 'site.a.example', version: '1.0.0', description: 'A site', sitePack: { lastVerified: '2026-12-25', ...more } });
const many = <T>(count: number, of: (index: number) => T) => Array.from({ length: count }, (_, index) => of(index));

/** One package for each rule, just above it. */
const ABOVE: Record<string, unknown> = {
  permissions: { ...recipe(), permissions: many(41, n => `origin:https://s${n}.example`) },
  sites: recipe({ origins: many(21, n => `https://s${n}.example`) }),
  'parts of a command': { kind: 'capability', id: 'ocr.long', version: '1.0.0', description: 'OCR', capability: { slot: 'ocr', provider: 'p', dataEgress: 'local-only', command: many(17, n => `a${n}`) } },
  files: { ...recipe(), files: many(51, n => `f${n}.txt`) },
  milliseconds: { kind: 'capability', id: 'ocr.slow', version: '1.0.0', description: 'OCR', capability: { slot: 'ocr', provider: 'p', dataEgress: 'local-only', command: ['a'], timeoutMs: 120_001 } },
  cards: { ...recipe(), ui: many(9, n => ({ id: `c${n}`, title: 'T', kind: 'link', link: { href: '#/settings', label: 'S' } })) },
  fields: { ...recipe(), ui: [{ id: 'c', title: 'T', kind: 'form', form: { fields: many(13, n => ({ name: `f${n}`, label: 'L', type: 'text' })) } }] },
  steps: { kind: 'automation', id: 'long.batch', version: '1.0.0', description: 'Steps', automation: { format: 'batch', steps: many(201, () => ({ kind: 'read' })) } },
  phases: recipe({ phases: many(21, n => phase({ name: `p${n}` })) }),
  'milliseconds for one phase': recipe({ phases: [phase({ budgetMs: 30 * 60_000 + 1 })] }),
  checks: recipe({ checks: many(41, n => ({ field: `f${n}`, target: 'x', expect: 'y', before: 'read' })) }),
  'rounds of a repeat': recipe({ phases: [phase({ steps: [{ kind: 'if', when: { var: 'x', empty: true }, then: [{ kind: 'repeat', times: 21, steps: [wait] }] }] })] }),
  'rows of a list': recipe({ phases: [phase({ steps: [{ kind: 'readList', purpose: 'a.list', into: 'rows', max: 2001 }] })] }),
  'routes for one purpose': pack({ purposes: { 'a.list': { routes: many(9, n => ({ id: `r${n}`, surface: 's', open: 'https://a.example/' })) } } })
};

test('#220: each rule for a package from somebody else says its reason, and one\'s own package has none of them', () => {
  assert.deepEqual(Object.keys(ABOVE).sort(), FOREIGN_LIMITS.map(({ of }) => of).sort(), 'every rule is tried');
  for (const { of, most, why } of FOREIGN_LIMITS) {
    assert.throws(() => parseManifest(ABOVE[of], 'theirs'), (error: Error) => {
      assert.ok(error.message.includes(` ${of}, and a package from somebody else may have ${most}: ${why}`), `${of}: ${error.message}`);
      assert.match(error.message, /a copy of it in the folder recipes\/local counts as yours/);
      return true;
    }, of);
    assert.equal(parseManifest(ABOVE[of], 'mine', { own: true }).kind, (ABOVE[of] as { kind: string }).kind, of);
  }
  const long = recipe({ phases: [phase({ steps: many(9000, () => ({ kind: 'fail', message: 'x'.repeat(60) })) })] });
  assert.throws(() => parseManifest(long, 'theirs'), /the manifest has \d+ characters, and one from somebody else may have 524288: Waymark reads/);
  assert.equal(parseManifest(long, 'mine', { own: true }).automation!.recipe!.phases[0].steps.length, 9000);
  // What is no size of work is checked for everybody.
  assert.throws(() => parseManifest(recipe({ phases: [phase({ budgetMs: 10 })] }), 'mine', { own: true }), /budgetMs/);
  for (const own of [...BUILTIN_RECIPES, ...BUILTIN_SITE_PACKS]) assert.deepEqual(beyondForeignLimits(own), [], own.id);
});

test('#330: a pattern of somebody else that could stand still is refused, wherever it stands', () => {
  for (const pattern of ['(a+)+$', '(?:a*)*', '((a+)b)+', '(a+){2,5}', '(a{2,})+', '(?:x|y+)*', '([a-z]+)*\\d']) assert.equal(repeatsWithinRepeat(pattern), true, pattern);
  for (const pattern of ['a+b+', '(?:a|b)+', '[(+]+', '\\(a+\\)+', '(a+)?', '(a+){0,1}', '(?:,\\d{3})+', '(a+)(b+)', 'a{', 'www\\.a\\.example/([^/]+)/?$']) assert.equal(repeatsWithinRepeat(pattern), false, pattern);
  const bad = '(a+)+$', route = { id: 'r', surface: 's', open: 'https://a.example/{user}' }, theirs = (more: Record<string, unknown>) => () => parseManifest(pack(more), 'theirs');
  for (const more of [{ addresses: [{ match: bad, purpose: 'a.list' }] }, { doors: [{ at: bad, press: 'button' }] }, { purposes: { 'a.list': { routes: [{ ...route, when: { user: bad } }] } } }, { purposes: { 'a.list': { routes: [route], fields: { id: { path: 'id', match: bad } } } } }]) {
    assert.throws(theirs(more), /a repeat within a repeat, and the pattern of a package from somebody else may have none/, JSON.stringify(more));
    assert.equal(parseManifest(pack(more), 'mine', { own: true }).kind, 'site-pack');
  }
  assert.throws(() => parseManifest(recipe({ inputs: { properties: { user: { type: 'string', pattern: bad } } } }), 'theirs'), /inputs\.properties\.user\.pattern: a repeat within a repeat/);
});

test('#220: a recipe in the person\'s own folder is offered, installed and read back whatever its size; the same one in a plaza folder is not', t => {
  const dir = folder(t), large = recipe({ phases: many(25, n => phase({ name: `p${n}`, budgetMs: 4 * 3600_000 })) });
  mkdirSync(join(dir, 'packages', 'large'), { recursive: true });
  writeFileSync(join(dir, 'packages', 'large', MANIFEST_FILE), JSON.stringify(large));
  const theirs = folderPackages(join(dir, 'packages')), mine = folderPackages(join(dir, 'packages'), 'folder', true);
  assert.deepEqual([theirs.packages.length, mine.packages.length], [0, 1]);
  assert.match(theirs.skipped[0].reason, /25 phases, and a package from somebody else may have 20: each may hold the profile/);
  const registry = new PlazaRegistry(join(dir, 'plaza'), () => mine.packages);
  registry.install('mine.large', { grant: ['read'] }, person);
  const again = new PlazaRegistry(join(dir, 'plaza'), () => []);
  assert.equal(again.load('mine.large').manifest.automation!.recipe!.phases.length, 25, 'also at the next start');
});

function runtimeLab(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-220p-')), config = { ...loadConfig('server', { quiet: true }) };
  Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), restoreWorkspace: false });
  config.browser.ambientMouse.enabled = false;
  Object.assign(config.audit, { directory: join(dir, 'audit'), captureScreenshots: false });
  Object.assign(config.challenge, { ocrPrewarm: 'off', maxOcrAttempts: 0 });
  const capabilities = createLocalCapabilities(config), runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }); });
  return { runtime, plaza: plazaOf(runtime, new ChallengeBroker(runtime, config, capabilities)) };
}

test('#220: a long saved script stays on offer and may run on a schedule, and one that cannot be offered hides no other', async t => {
  const { runtime, plaza } = runtimeLab(t), at = { createdAt: '', updatedAt: '' };
  mkdirSync(runtime.audit.root, { recursive: true });
  writeFileSync(join(runtime.audit.root, 'declarative-scripts.json'), JSON.stringify({
    long: { name: 'long', ...at, steps: [{ kind: 'navigate', url: 'https://a.example/' }, ...many(300, () => ({ kind: 'read' }))] },
    slow: { name: 'slow', ...at, steps: [...many(40, () => ({ kind: 'scroll', direction: 'down' })), { kind: 'wait', ms: 90_000 }] },
    broken: { name: 'broken', ...at, description: 'x'.repeat(700), steps: [{ kind: 'read' }] }
  }));
  const { packages, skipped } = plaza.sources(), offered = packages.map(item => item.manifest.id).filter(id => id.startsWith('script.'));
  assert.deepEqual(offered, ['script.long', 'script.slow']);
  assert.match(skipped.find(item => item.where === 'saved:broken')?.reason ?? '', /description/);
  assert.deepEqual(await scriptNames(runtime), ['broken', 'long', 'slow']);
});

test('#220: a recipe made from a script waits as long as the script does, and has the time for it', () => {
  const steps = [{ kind: 'navigate', url: 'https://a.example/' }, { kind: 'wait', ms: 180_000 }, ...many(20, n => ({ kind: 'click', role: 'button', name: `B${n}` }))];
  const { manifest } = recipeFromScript({ name: 'slow', steps, createdAt: '', updatedAt: '' } as unknown as DeclarativeScript);
  const [made] = parseManifest(manifest, 'made', { own: true }).automation!.recipe!.phases;
  assert.deepEqual(made.steps[1], { kind: 'wait', ms: 180_000 });
  assert.equal(made.budgetMs, 60_000 + 180_000 + 20 * 15_000);
});

/** A run whose forEach goes over a list; each entry takes `each` ms. */
async function listRun(t: TestContext, entries: number, each: number, more: Partial<RunRequest>) {
  const dir = folder(t), page: Partial<RecipePage> = { url: async () => 'about:blank', screenshot: async () => undefined };
  const manifest = parseManifest(recipe({ inputs: { properties: { who: { type: 'array', items: { type: 'string' } } } },
    phases: [phase({ budgetMs: 1000, steps: [{ kind: 'forEach', in: 'inputs.who', as: 'one', steps: [{ kind: 'wait', ms: each }] }] }), phase({ name: 'after', budgetMs: 1000 })] }), 'list');
  const runner = new RecipeRunner(new RecipeJournal(join(dir, 'runs')), { hold: () => () => undefined, open: async () => page as RecipePage }, () => undefined);
  return await runner.run({ manifest, hash: 'h', inputs: { who: many(entries, String) }, profile: 'default', trigger: 'cli', by: 'cli', ...more });
}

test('#220: a list may be as long as the person makes it, and the time somebody gave the run is there for it', { timeout: 60_000 }, async t => {
  const cut = await listRun(t, 40, 100, {});
  assert.deepEqual([cut.status, cut.error?.reason], ['failed', 'PHASE_BUDGET'], 'the budget of the phase holds where nobody said more');
  const whole = await listRun(t, 40, 100, { deadline: Date.now() + 30_000, extend: true });
  assert.equal(whole.status, 'succeeded', whole.error?.message);
  const scheduled = await listRun(t, 40, 100, { deadline: Date.now() + 30_000 });
  assert.equal(scheduled.status, 'failed', 'a schedule for which nobody named a time keeps the budgets');
  const boxed = await listRun(t, 40, 100, { deadline: Date.now() + 2500, extend: true });
  assert.equal(boxed.status, 'interrupted', 'the time of the run ends it, with the rest for the next');
  assert.ok(boxed.progress['read/s0'].length > 5);
  const long = await listRun(t, 800, 0, { deadline: Date.now() + 60_000, extend: true });
  assert.deepEqual([long.status, long.progress['read/s0'].length], ['succeeded', 800]);
});

const base = { enabled: true, time: '00:00', timezone: 'UTC', days: [1, 2, 3, 4, 5, 6, 7] };
const plan = (more: Partial<Plan>) => planSchema.parse({ ...base, name: 'job', ...more });

test('#220: a plan may name more pages, visits, days and members than before, and what cannot be done is still refused', t => {
  const store = storeOf(t);
  const items = many(5000, n => ({ name: `i${n}`, url: `https://s${n % 100}.example/${n}` })), now = Date.parse('2026-12-25T00:00:00Z');
  const wide = plan({ items, visits: 400, maxAgeDays: 120, interval: { unit: 'days', every: 7, anchor: '2026-12-25T00:00:00.000Z' } }) as Parameters<typeof assertRounds>[1];
  assert.doesNotThrow(() => assertRounds(store, wide, DEFAULT_PACE, now));
  assert.throws(() => assertRounds(store, { ...wide, visits: 100 }, DEFAULT_PACE, now), /5000 items need as many visits within maxAgeDays \(120\); this schedule makes 1700: 17 rounds of 100\. Raise visits to 295/);
  // Hourly for 200 days are 4800 rounds; the old count stopped at 2500 and refused what fits.
  assert.doesNotThrow(() => assertRounds(store, plan({ items: items.slice(0, 4000), visits: 1, maxAgeDays: 200, interval: { unit: 'hours', every: 1, anchor: '2026-12-25T00:00:00.000Z' } }) as typeof wide, DEFAULT_PACE, now));
  assert.equal(plan({ url: 'https://a.example/', interval: { unit: 'days', every: 182, anchor: '2026-12-25T00:00:00.000Z' } }).interval!.every, 182);
  assert.throws(() => plan({ url: 'https://a.example/', interval: { unit: 'days', every: 36_500, anchor: '2026-12-25T00:00:00.000Z' } }));

  const service = scheduleService(new Scheduler(store, (async () => { throw new Error('no page'); }) as Capture, undefined, () => true, () => now), { scripts: async () => [], profiles: () => [{ name: 'default' }], modules: NO_MODULES, now: () => now });
  return (async () => {
    const pool = { cohort: 'g', metric: 'views', take: 260, timezone: 'UTC', interval: { unit: 'hours', every: 12, anchor: '2026-12-25T00:00:00.000Z' }, members: many(300, n => ({ name: `m${n}`, url: `https://one.example/${n}` })) };
    const made = await service.pool({ pool, enable: true });
    assert.equal(made.preview, false);
    await assert.rejects(service.pool({ pool: { ...pool, cohort: 'h', interval: { ...pool.interval, every: 1 } }, enable: true }), /300 members; at most \d+ fit/, 'a site gets one visit a minute');
    const [track] = service.tracks().items as unknown as Array<{ id: string; size: number; take: number }>;
    assert.deepEqual([track.size, track.take], [300, 260]);
    assert.equal((service.trackResult(track.id, 20_000) as { round: number }).round, 20_000);
    assert.throws(() => service.trackResult(track.id, 1e15), /too far away to have a date/);
    assert.equal(service.pace({ sites: many(80, n => `s${n}.example`) }).sites.length, 80);
  })();
});

test('#220: a round over thousands of pages chooses in time', { timeout: 60_000 }, async t => {
  const store = storeOf(t);
  let now = Date.parse('2026-12-25T00:00:00Z');
  const items = many(5000, n => ({ name: `i${n}`, url: `https://s${n % 20}.example/${n}` }));
  const wide = plan({ items, visits: 60, maxAgeDays: 365, interval: { unit: 'hours', every: 1, anchor: '2026-12-25T00:00:00.000Z' } }), job = { ...wide, id: store.save(wide, now) } as Parameters<typeof visitRound>[0];
  const began = performance.now(), posts = many(100, n => new Date(now - (n + 1) * 3600_000).toISOString());
  const round = await visitRound(job, { store, pacer: new SitePacer(store.visits), now: () => (now += 5000), signal: new AbortController().signal, deadline: now + 1e9, claim: { job, run: 'r', started: now },
    capture: async ({ url }) => ({ title: 't', text: 'words', url, listing: { published: posts } }) });
  const each = (performance.now() - began) / 60;
  assert.equal(round.visits.length, 60);
  t.diagnostic(`${each.toFixed(0)} ms for each choice among 5000`);
  assert.ok(each < 1000, `${each} ms`);
});

test('#220: the time of a page and the number of pages at once are the owner\'s', async t => {
  const store = storeOf(t, false), limits: number[] = [], ends: Array<() => void> = [];
  const capture: Capture = async ({ url }) => { await new Promise<void>(end => ends.push(end)); return { title: 't', text: 'words', url }; };
  const scheduler = new Scheduler(store, capture, undefined, () => true, Date.now);
  const claim = store.claim.bind(store);
  store.claim = (id, at, manual, limit) => { limits.push(limit); return claim(id, at, manual, limit); };
  const ids = many(4, n => store.save(plan({ url: `https://s${n}.example/`, ...(n === 1 ? { limitMinutes: 45 } : {}), profile: `p${n}` }), Date.now()));
  scheduler.run(ids[0]);
  scheduler.run(ids[1]);
  assert.deepEqual(limits, [180_000, 45 * 60_000]);
  assert.throws(() => scheduler.run(ids[2]), /2 at work, and schedules\.pagesAtOnce is 2\..*raise the number in the settings/);
  scheduler.pagesAtOnce = () => 4;
  scheduler.run(ids[2]);
  scheduler.run(ids[3]);
  assert.equal(scheduler.running(), 4);
  for (const end of ends) end();
  await scheduler.stop();
});

test('#220: old recipe runs go, but no schedule loses its newest rows and no irreversible work its record', async t => {
  const journal = new RecipeJournal(join(folder(t), 'runs'));
  const add = (n: number, more: Partial<Parameters<typeof newRecord>[0]> = {}) => {
    const record = newRecord({ key: `k${n}`, recipe: { id: 'r', version: '1.0.0', hash: 'h', effects: 'read' }, profile: 'p', inputs: {}, grant: 'draft', trigger: 'schedule', by: 's', startedAt: new Date(Date.parse('2026-01-01') + n * 1000).toISOString(), status: 'succeeded', ...more });
    record.rows = { count: 1, file: journal.appendRows(record.id, [{ n }]) };
    return journal.save(record).id;
  };
  const weekly = add(1, { schedule: 'weekly' }), published = add(2, { schedule: 'daily', intents: { publish: { at: '', state: 'done' } } }), old = add(3, { schedule: 'daily' });
  const fresh = many(12, n => add(10 + n, { schedule: 'daily' }));
  await journal.prune(10);
  assert.deepEqual(journal.rows(weekly), [{ n: 1 }], 'the newest run of its schedule');
  assert.deepEqual([journal.get(published).key, journal.rows(published)], ['k2', []], 'what it published is still known, its rows are gone');
  assert.throws(() => journal.get(old), /no recipe run/);
  assert.equal(existsSync(join(journal.dir, old)), false);
  assert.deepEqual(fresh.map(id => { try { return journal.get(id).key; } catch { return '-'; } }).filter(key => key === '-').length, 3, 'ten runs stay, and nine of them are of the one that runs the most');
});

test('an automation that runs every five minutes takes nothing away from the others', async t => {
  const journal = new RecipeJournal(join(folder(t), 'runs'));
  const add = (n: number, id: string, more: Partial<Parameters<typeof newRecord>[0]> = {}) => {
    const record = newRecord({ key: `${id} ${n}`, recipe: { id, version: '1.0.0', hash: 'h', effects: 'draft' }, profile: 'p', inputs: {}, grant: 'draft', trigger: 'console', by: 's', startedAt: new Date(Date.parse('2026-01-01') + n * 1000).toISOString(), status: 'succeeded', ...more });
    writeFileSync(join(journal.filesOf(record).folder(), 'report.xlsx'), `${n}`);
    return journal.save(record).id;
  };
  const byHand = many(3, n => add(n, 'mine.report')), often = many(40, n => add(100 + n, 'mine.look', { schedule: 'often' })), daily = many(6, n => add(50 + n, 'mine.daily', { schedule: 'daily' }));
  const left = (ids: string[]) => ids.filter(id => existsSync(join(journal.dir, id, 'files', 'report.xlsx')) && journal.asItIs(id)).length;
  await journal.prune(20);
  assert.deepEqual([left(byHand), left(daily), left(often)], [3, 6, 11]);
  // Where all of them have much, each keeps as much as the others.
  await journal.prune(9);
  assert.deepEqual([left(byHand), left(daily), left(often)], [3, 3, 3]);
  assert.ok(journal.asItIs(often.at(-1)!) && journal.asItIs(daily.at(-1)!), 'the newest ones');
  await journal.prune(1);
  assert.deepEqual([left(byHand), left(daily), left(often)], [1, 1, 1], 'the newest run of each stays in any case');
});
