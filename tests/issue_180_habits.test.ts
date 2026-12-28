import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium, type Page } from 'playwright-core';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { closeProfileStores } from '../src/browser/session/ProfileLifecycle.js';
import { habitsOf, personOf, typingSpeedOf } from '../src/browser/session/profileHabits.js';
import { executeTypingSteps } from '../src/capabilities/execution/CdpExecutor.js';
import { createCapabilities } from '../src/capabilities/local.js';
import { InputActor } from '../src/capabilities/providers/InputActor.js';
import { difficulty, planPointerPath, SHIPPED_PATH } from '../src/capabilities/providers/pointerPlan.js';
import { planTypingSteps, resolveCadenceOptions, TYPING_TIER_PRESETS, wordsPerMinute } from '../src/capabilities/providers/typingCadence.js';
import { loadConfig } from '../src/config.js';
import { publicProfileSettings } from '../src/http/profileApi.js';
import { COMMON_HABITS, drawHabits, HABIT_LIMITS, pageHabits, seededDraws, setPageHabits, TYPING_STUDY } from '../src/core/profileHabits.js';
import type { AppConfig, TypingStep } from '../src/core/options.js';
import { ProfileStore } from '../src/core/profileStore.js';
import { removeDir } from './fixtures/removeDir.js';

const temp = (name: string) => mkdtempSync(join(tmpdir(), `wm-180-${name}-`));
const drop = (root: string) => { closeProfileStores(); try { removeDir(root); } catch { /* a helper of the closed browser can hold a file */ } };
const median = (values: number[]) => [...values].sort((a, b) => a - b)[values.length >> 1];
const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
const TEXT = 'please check the prices and the delivery times for every item before friday';
const chrome = findEngineExecutable('chrome');

test('#180: a profile keeps its habits across restarts, another one has others, and they leave only with the profile', () => {
  const root = temp('store'), file = join(root, 'profiles.sqlite');
  try {
    // A store of the release before: it has no habits, and nothing else in it may change.
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const first = new ProfileStore(file);
    first.register('shop', { group: 'eu', externalId: 'crm-1' });
    first.close();
    const old = new DatabaseSync(file); old.exec('DROP TABLE profile_habits'); old.close();
    const store = new ProfileStore(file), before = store.get('shop');
    const seeds = [store.habitSeed('shop'), store.habitSeed('home')];
    assert.notEqual(seeds[0], seeds[1]);
    assert.notDeepEqual(drawHabits(seeds[0]), drawHabits(seeds[1]));
    assert.deepEqual(store.get('shop'), before);
    store.close();
    const again = new ProfileStore(file);
    assert.deepEqual([again.habitSeed('shop'), again.habitSeed('home')], seeds);
    assert.deepEqual(drawHabits(again.habitSeed('shop')), drawHabits(seeds[0]));
    again.trash({ name: 'shop', options: {}, dir: join(root, 'shop') });
    again.untrash('shop');
    assert.equal(again.habitSeed('shop'), seeds[0], 'the trash and back');
    again.trash({ name: 'shop', options: {}, dir: join(root, 'shop') });
    again.purge('shop');
    assert.notEqual(again.habitSeed('shop'), seeds[0], 'a new profile of the same name is somebody else');
    again.close();
  } finally { drop(root); }
});

test('#180: habits are spread as people are, within their limits, and nobody types slower than Waymark did', () => {
  const people = Array.from({ length: 4000 }, (_, seed) => drawHabits(seed + 1));
  for (const [name, [low, high]] of Object.entries(HABIT_LIMITS) as Array<[keyof typeof HABIT_LIMITS, readonly [number, number]]>) {
    const values = people.map(person => person[name]);
    assert.ok(Math.min(...values) >= low && Math.max(...values) <= high, name);
    assert.ok(new Set(values).size > 1500, `${name} differs between profiles`);
  }
  // Faster typists overlap more, as in the study (r = 0.73 before the slowest and fastest are left out).
  const fast = people.filter(person => person.wordsPerMinute > 65), slow = people.filter(person => person.wordsPerMinute < 50);
  assert.ok(mean(fast.map(person => person.overlap)) > mean(slow.map(person => person.overlap)) + 0.1);
  assert.ok(Math.abs(mean(people.map(person => person.holdMs)) - TYPING_STUDY.holdMs.mean) < 5);
  // The default tier as it was before profiles had habits.
  const before = wordsPerMinute({ ...TYPING_TIER_PRESETS.slow, overlap: 0 });
  assert.ok(before < HABIT_LIMITS.wordsPerMinute[0], `${before} words a minute`);
  for (const person of people.slice(0, 40)) {
    const made = wordsPerMinute(resolveCadenceOptions({}, undefined, undefined, person));
    assert.ok(Math.abs(made - person.wordsPerMinute) < 2.5, `${person.wordsPerMinute} words a minute came out as ${made}`);
  }
});

test('#180: settings made by hand win over habits, and a tier someone asked for keeps its numbers', () => {
  const person = drawHabits(7), own = resolveCadenceOptions({}, undefined, undefined, person);
  assert.notEqual(own.gapMedianMs, TYPING_TIER_PRESETS.slow.gapMedianMs);
  assert.equal(resolveCadenceOptions({ gapMedianMs: 210 }, undefined, undefined, person).gapMedianMs, 210, 'browser.typing');
  assert.equal(resolveCadenceOptions({ gapMedianMs: 210 }, undefined, { gapMedianMs: 90, overlap: 0 }, person).gapMedianMs, 90, 'a call or a profile');
  assert.equal(resolveCadenceOptions({}, undefined, { overlap: 0 }, person).overlap, 0);
  assert.deepEqual(resolveCadenceOptions({}, 'normal', undefined, person), TYPING_TIER_PRESETS.normal);
  assert.deepEqual(resolveCadenceOptions({ tier: 'fast' }, undefined, undefined, person), TYPING_TIER_PRESETS.fast);
  const root = temp('speed');
  try {
    const config = { ...loadConfig('server', { quiet: true }), settingsFile: join(root, 'settings.json'), profiles: { a: {}, b: {}, set: { typing: 'normal' } } } as unknown as AppConfig;
    assert.notEqual(typingSpeedOf(config, 'a'), typingSpeedOf(config, 'b'));
    // One person in a hundred holds keys so long that no gap brings them to their speed; what is shown is what is typed then, too.
    const off = [...Array(20).keys()].map(seed => { const drawn = drawHabits(seed + 1); return Math.abs(wordsPerMinute(resolveCadenceOptions({}, undefined, undefined, drawn)) - drawn.wordsPerMinute); });
    assert.ok(off.every(words => words < 2.5), off.join());
    assert.ok(Math.abs(typingSpeedOf(config, 'a') - habitsOf(config, 'a')!.wordsPerMinute) < 12);
    assert.equal(typingSpeedOf(config, 'set'), wordsPerMinute(TYPING_TIER_PRESETS.normal), 'the speed shown is the one that is typed');
  } finally { drop(root); }
});

test('#180: the listing says in plain facts what device a profile is and how fast it types, and writes nothing else', () => {
  const root = temp('person');
  try {
    const base = { ...loadConfig('server', { quiet: true }), settingsFile: join(root, 'settings.json') } as unknown as AppConfig;
    base.browser = { ...base.browser, userDataDir: join(root, 'user'), profilesRoot: join(root, 'profiles') } as never;
    const phone = (input: string) => ({ cookies: { anonymous: true }, device: { form: 'phone', model: 'Pixel 7', input } });
    base.profiles = { plain: { persona: 'off' }, windows: { persona: 'on', personaOs: 'windows', allowCrossOs: true }, touch: phone('touch'), compare: phone('mouse') } as never;
    const speed = (name: string) => Math.round(typingSpeedOf(base, name));
    assert.deepEqual(personOf(base, 'plain'), { device: { computer: 'host' }, typing: speed('plain') });
    assert.deepEqual(personOf(base, 'windows'), { device: { computer: 'windows' }, typing: speed('windows') });
    assert.deepEqual(personOf(base, 'touch'), { device: { phone: 'Pixel 7' }, typing: 'at-once' }, 'a finger has no typing speed here, so none is claimed');
    assert.deepEqual(personOf(base, 'compare'), { device: { phone: 'Pixel 7' }, typing: speed('compare') });
    assert.deepEqual(personOf({ ...base, capabilities: { ...base.capabilities, keyboard: 'action.keyboard.mine' } }, 'plain'), { device: { computer: 'host' } }, 'nobody knows how fast a plugin types');
    const listed = publicProfileSettings(base);
    assert.deepEqual(Object.fromEntries(listed.map(item => [item.name, item.person])), Object.fromEntries(listed.map(item => [item.name, personOf(base, item.name)])));
    assert.deepEqual([existsSync(join(root, 'user')), existsSync(join(root, 'profiles'))], [false, false]);
  } finally { drop(root); }
});

test('#180: key overlap is a parameter: the share asked for, never the same key twice, and none when it is 0', () => {
  for (const overlap of [0, 0.25, 0.5]) {
    let pairs = 0, over = 0;
    for (let seed = 1; seed <= 60; seed++) {
      const steps = planTypingSteps(TEXT, { ...TYPING_TIER_PRESETS.slow, overlap, typoChance: 0 }, false, seededDraws(seed)) as Array<Extract<TypingStep, { kind: 'key' }>>;
      assert.equal(steps.map(step => step.char).join(''), TEXT);
      steps.forEach((step, index) => {
        if (index === steps.length - 1) { assert.ok(step.gapMs >= 0, 'nothing follows the last key'); return; }
        pairs++;
        if (step.gapMs >= 0) return;
        over++;
        assert.notEqual(step.char, steps[index + 1].char);
        assert.ok(-step.gapMs < step.dwellMs, 'the next key goes down after this one did');
      });
    }
    assert.ok(Math.abs(over / pairs - overlap) < 0.04, `asked for ${overlap}, got ${over / pairs}`);
  }
});

test('#180: a pointer move takes time and samples from distance and target size; steps set by hand stay', async () => {
  const path = (distance: number, size: number, person = COMMON_HABITS, options = SHIPPED_PATH) => Array.from({ length: 400 }, (_, seed) =>
    planPointerPath({ x: 0, y: 0 }, { x: distance, y: 0 }, options, seededDraws(seed + 1), { ...person, target: { width: size, height: size } }));
  const time = (paths: ReturnType<typeof path>) => median(paths.map(points => points.reduce((sum, point) => sum + point.dt, 0)));
  const samples = (paths: ReturnType<typeof path>) => median(paths.map(points => points.length));
  assert.ok(time(path(1200, 16)) > 1.6 * time(path(300, 40)) && time(path(300, 40)) > 1.6 * time(path(60, 60)), 'farther and smaller takes longer');
  assert.ok(samples(path(1200, 16)) > 1.6 * samples(path(300, 40)));
  assert.ok(time(path(300, 40, { ...COMMON_HABITS, bitsPerSecond: 3.7 })) > time(path(300, 40, { ...COMMON_HABITS, bitsPerSecond: 4.9 })), 'the profile matters');
  assert.equal(difficulty(480, { width: 200, height: 32 }), 4, 'the smaller side counts');
  const byHand = path(1200, 16, COMMON_HABITS, { ...SHIPPED_PATH, minSteps: 30, maxSteps: 30 });
  assert.ok(byHand.every(points => points.length === 30));
  // Not slower than before: any move took 8 to 20 samples of 4 to 14 ms. Even the slowest pointer's usual move is within that.
  const random = seededDraws(1), whole = (min: number, max: number) => Math.floor(min + random() * (max - min + 1));
  const before = median(Array.from({ length: 4000 }, () => Array.from({ length: whole(8, 20) }, () => whole(4, 14)).reduce((a, b) => a + b, 0)));
  assert.ok(time(path(400, 40, { ...COMMON_HABITS, bitsPerSecond: 3.7 })) <= before, `before ${before} ms`);
  // The actor hands the target of a call and the habits of the tab on to the plan.
  const moves: number[] = [];
  const page = { mouse: { move: async () => { moves.push(Date.now()); } } } as unknown as Page, actor = new InputActor(SHIPPED_PATH);
  const count = async (size: number) => { actor.place(page, { x: 0, y: 0 }); moves.length = 0; await actor.move({ page, x: 900, y: 500, target: { width: size, height: size } }); return moves.length; };
  setPageHabits(page, { ...COMMON_HABITS, bitsPerSecond: 3.7 });
  assert.ok(await count(8) > await count(400));
});

test('#180: overlapping keys in Chrome: events interleave, the text is right, and a stopped call leaves no key down', { skip: !chrome && 'no Chrome on this machine' }, async () => {
  const browser = await chromium.launch({ executablePath: chrome!, headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent('<input autofocus><script>window.log=[];for(const n of ["keydown","keyup"])addEventListener(n,e=>log.push([n,e.key,e.repeat,performance.now()]),true)</script>');
    await page.focus('input');
    const key = (char: string, dwellMs: number, gapMs: number): TypingStep => ({ kind: 'key', char, dwellMs, gapMs });
    // T over h, h over e; the two l's of a plan that asks for the impossible come one after the other.
    await executeTypingSteps(page, [key('T', 90, -40), key('h', 90, -30), key('e', 60, 20), key('l', 60, -30), key('l', 60, 10), key('1', 50, -20), key('!', 50, 0)]);
    const log = await page.evaluate('log') as Array<[string, string, boolean, number]>;
    assert.equal(await page.inputValue('input'), 'Thell1!');
    assert.deepEqual(log.slice(0, 6).map(([name, char]) => `${name === 'keydown' ? '+' : '-'}${char}`), ['+T', '+h', '-T', '+e', '-h', '-e']);
    assert.deepEqual(log.slice(6).map(([name, char]) => `${name === 'keydown' ? '+' : '-'}${char}`), ['+l', '-l', '+l', '-l', '+1', '-1', '+!', '-!']);
    assert.ok(log.every(([, , repeat]) => !repeat));
    await page.evaluate('log.length = 0');
    const stop = new AbortController();
    const typing = executeTypingSteps(page, [key('a', 300, -200), key('b', 300, -200), key('c', 300, 0)], { signal: stop.signal });
    setTimeout(() => stop.abort(new Error('stopped')), 180);
    await assert.rejects(typing);
    const cut = await page.evaluate('log') as Array<[string, string]>;
    assert.deepEqual(cut.map(([name, char]) => name + char), ['keydowna', 'keydownb', 'keyupa', 'keyupb'], 'both keys come up, and the third never goes down');
  } finally { await browser.close(); }
});

test('#180: two profiles in one Waymark type and point as two people, each the same after a restart', { skip: !chrome && 'no Chrome on this machine' }, async () => {
  const root = temp('live');
  const site = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<!doctype html><title>Form</title><input aria-label="Name"><script>window.keys=[];for(const n of ["keydown","keyup"])addEventListener(n,e=>keys.push([n,e.key]),true)</script>'); }).listen(0, '127.0.0.1');
  await once(site, 'listening');
  const config = { ...loadConfig('server', { quiet: true }), settingsFile: join(root, 'settings.json') };
  config.profiles = { one: {}, two: { typing: { overlap: 0 } } };
  config.browser = { ...config.browser, headless: true, userDataDir: join(root, 'user'), profilesRoot: join(root, 'profiles'), restoreWorkspace: false, persona: 'off' } as never;
  config.browser.ambientMouse = { ...config.browser.ambientMouse, enabled: false };
  // This site is on this computer, where input is brisk unless a rule says otherwise (#101).
  config.browser.inputRules = [{ origin: '*', tier: 'standard_web' }];
  config.network = { ...config.network, checkEgress: false } as never;
  config.audit = { ...config.audit, directory: join(root, 'audit') };
  const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
  const run = async () => {
    const capabilities = await createCapabilities(config), runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities);
    try {
      return await Promise.all(['one', 'two'].map(async profile => {
        const { id } = await runtime.tabs('new', undefined, url, { profile }) as { id: number }, page = await runtime.getPage(id);
        await runtime.act({ page: id, kind: 'fill', selector: 'input', value: TEXT } as never);
        assert.equal(await page.inputValue('input'), TEXT);
        const keys = await page.evaluate('keys') as Array<[string, string]>;
        let down = 0, most = 0;
        for (const [name] of keys) { down += name === 'keydown' ? 1 : -1; most = Math.max(most, down); }
        return { habits: pageHabits(page), most, down };
      }));
    } finally { await runtime.close(); await capabilities.close?.(); closeProfileStores(); }
  };
  try {
    const [one, two] = await run();
    assert.ok(one.habits && two.habits);
    assert.notDeepEqual(one.habits, two.habits);
    assert.ok(one.most >= 2, 'keys overlap by default');
    assert.equal(two.most, 1, 'and not where the profile says so');
    assert.deepEqual([one.down, two.down], [0, 0]);
    assert.deepEqual((await run()).map(item => item.habits), [one.habits, two.habits]);
  } finally { site.close(); drop(root); }
});
