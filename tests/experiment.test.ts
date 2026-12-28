import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { bend, judge, keyTimes, SIGNS, type Visit } from '../src/app/experiment/detector.js';
import { BUILT_IN, conditionsOf, schedule, settingsOf } from '../src/app/experiment/matrix.js';
import { fisher, summarize, table } from '../src/app/experiment/report.js';
import { inputSequence, runExperiment, type ResultRow } from '../src/app/experiment/run.js';
import { checkTarget } from '../src/app/experiment/target.js';
import { launchArgs, FACTORS, layer, randomFrom, resetExperiment, startExperiment, EXPERIMENT_MARK } from '../src/core/experiment.js';
import { applyPersonaCdpOverrides, buildEngineInitScript } from '../src/browser/persona/PersonaInjector.js';
import { loadOrCreatePersona } from '../src/browser/persona/PersonaCatalog.js';
import { ReplayModel } from '../src/capabilities/providers/ExperimentPointers.js';
import { installed } from './fixtures/netRuntime.js';
import { removeDir } from './fixtures/removeDir.js';

// #199 (OS-01): every layer has a switch of its own, runs can be repeated, and nobody's sign-in is asked twice.
const folder = (t: TestContext) => { const root = mkdtempSync(join(tmpdir(), 'wm-expt-')); t.after(() => removeDir(root)); return root; };
function switches(t: TestContext, factors: Record<string, string>, seed?: number): void {
  process.env.WAYMARK_EXPERIMENT = JSON.stringify({ factors, seed });
  resetExperiment();
  t.after(() => { delete process.env.WAYMARK_EXPERIMENT; resetExperiment(); });
}

test('without an experiment every layer is in place, and switches need a folder made for them', t => {
  resetExperiment();
  assert.ok(FACTORS.every(factor => layer(factor.id)) && FACTORS.every(factor => factor.values.includes(factor.usual)));
  const args = ['--disable-sync', '--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling', '--window-size=1440,900', '--other'];
  assert.equal(launchArgs(args), args);
  const home = folder(t), config = { settingsFile: join(home, 'settings.json') }, chance = Math.random;
  switches(t, { 'launch.sync': 'off' }, 5);
  assert.throws(() => startExperiment(config), /protect a signed-in browser.*is not one/);
  assert.equal(Math.random, chance);
  writeFileSync(join(home, EXPERIMENT_MARK), '{}');
  t.after(() => { Math.random = chance; });
  startExperiment(config);
  const drawn = [Math.random(), Math.random()], again = randomFrom(5);
  assert.deepEqual(drawn, [again(), again()]);
  switches(t, { 'no.such': 'off' });
  assert.throws(() => layer('launch.sync'), /not in the table/);
});

test('a switch takes out its layer and leaves the others', async t => {
  switches(t, { 'launch.sync': 'off', 'launch.feature.occlusion': 'off', 'launch.window-size': 'off' });
  assert.deepEqual(launchArgs(['--disable-sync', '--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling', '--window-size=1440,900', '--other']), ['--disable-features=IntensiveWakeUpThrottling', '--other']);
  const persona = { ...loadOrCreatePersona('x', folder(t), { region: 'US' }), gpu: undefined } as never;
  const sent = async () => { const methods: string[] = []; await applyPersonaCdpOverrides(async method => { methods.push(method.replace('Emulation.set', '')); }, persona); return methods.sort(); };
  const all = await sent(), parts: Record<string, string> = { 'persona.user-agent': 'UserAgentOverride', 'persona.timezone': 'TimezoneOverride', 'persona.locale': 'LocaleOverride', 'persona.cores': 'HardwareConcurrencyOverride', 'persona.geolocation': 'GeolocationOverride', 'persona.screen': 'DeviceMetricsOverride' };
  assert.deepEqual(all, Object.values(parts).sort());
  for (const [id, method] of Object.entries(parts)) { switches(t, { [id]: 'off' }); assert.deepEqual(await sent(), all.filter(item => item !== method), id); assert.match(buildEngineInitScript(persona), /getParameter/); }
  switches(t, { 'persona.webgl': 'off' });
  assert.deepEqual([await sent(), buildEngineInitScript(persona)], [all, '']);
  // #213: by itself Waymark shows the computer's own card, so the script for another one is what an experiment adds.
  const card = FACTORS.find(item => item.id === 'persona.webgl')!;
  assert.deepEqual([card.usual, card.plain, card.values], ['off', 'off', ['on', 'off']]);
});

test('a matrix changes one thing at a time, says what it cannot run, and is shuffled the same way for a seed', () => {
  const { conditions, skipped } = conditionsOf(BUILT_IN.subtract), [base, ...rest] = conditions;
  assert.ok(rest.length >= 25 && rest.every(item => Object.keys(item.changed).length === 1));
  assert.ok(rest.every(item => Object.entries(item.factors).filter(([id, value]) => base.factors[id] !== value).length === 1));
  assert.deepEqual(skipped.map(item => `${item.factor}=${item.value}`), ['input.route=system', 'input.model=replay', 'takeover.route=raw']);
  const plain = conditionsOf(BUILT_IN.add).conditions, zone = plain.find(item => item.label === 'persona.timezone=on')!;
  assert.deepEqual([plain[0].factors['launch.sync'], plain[0].factors['cdp.proxy'], plain[0].factors.persona], ['off', 'on', 'off'], 'where a plain browser has nothing to compare, Waymark\'s own stays');
  assert.deepEqual([zone.factors.persona, zone.factors['persona.timezone'], zone.factors['persona.cores']], ['on', 'on', 'off'], 'one part of a Persona by itself');
  const order = (seed: number) => schedule(conditions, 3, seed).map(run => `${run.repeat} ${run.condition.label} ${run.seed}`);
  assert.deepEqual(order(4), order(4));
  assert.notDeepEqual(order(4), order(5));
  for (const round of [0, 1, 2]) assert.equal(new Set(order(4).filter(line => line.startsWith(`${round} `))).size, conditions.length, 'every round has each condition once');
  assert.deepEqual(settingsOf({ ...base.factors, engine: 'edge', 'challenge.first': 'person' }).challenge, { maxOcrAttempts: 0, maxAiAttempts: 0 });
  assert.throws(() => conditionsOf({ name: 'x', base: 'waymark', factors: [], fixed: { 'input.route': 'system' } }), /cannot be run: needs the system input channel/);
});

test('somebody else\'s sign-in is opened once at most, and other sites only when named', () => {
  checkTarget({ url: 'http://127.0.0.1:8080/login' }, 500);
  assert.throws(() => checkTarget({ url: 'https://example.com/' }, 1), /not this computer.*Nothing was run/);
  checkTarget({ url: 'https://example.com/', allow: ['example.com'] }, 20);
  assert.throws(() => checkTarget({ url: 'https://example.com/', allow: ['*'] }, 100), /too many/);
  assert.throws(() => checkTarget({ url: 'https://example.com/api/auth/verify', allow: ['example.com'] }, 2), /opened once.*Nothing was run/s);
  checkTarget({ url: 'https://example.com/login', allow: ['example.com'] }, 1);
});

const visit = (change: Partial<Visit> = {}): Visit => ({
  look: { userAgent: 'Mozilla/5.0 Chrome/159.0.0.0', languages: 'en-US,en', locale: 'en-US', cores: 8, timezone: 'UTC', worker: { ua: 'Mozilla/5.0 Chrome/159.0.0.0', cores: 8, languages: 'en-US,en', timezone: 'UTC' }, window: '1200x800', screen: '1920x1080', getParameter: 'function getParameter() { [native code] }', renderer: 'ANGLE (NVIDIA, …)', webgpu: 'nvidia blackwell', brands: 'Google Chrome 159', platformVersion: '19.0.0', frame: '16x95' },
  events: [['pointermove', 1, 0, 0, 1], ['pointermove', 9, 40, 30, 1], ['pointermove', 20, 100, 50, 1], ['pointerdown', 40, 100, 50, 1, 0], ...[90, 140, 77, 120, 101, 133].flatMap((held, i) => [['keydown', 100 + i * 170 + i * i * 9, 'a', `K${i}`, 1], ['keyup', 100 + i * 170 + i * i * 9 + held, 'a', `K${i}`, 1]])] as Visit['events'],
  focused: true, visible: 'visible', headers: { 'user-agent': 'Mozilla/5.0 Chrome/159.0.0.0', 'accept-language': 'en-US,en;q=0.9', 'sec-ch-ua': '"Google Chrome";v="159"' }, ...change
});

test('the detector of the test site sees each sign by itself and nothing in an ordinary visit', () => {
  const rules = { challengeAt: 1, refuseAt: 2 }, look = visit().look, events = visit().events;
  assert.deepEqual(judge(visit(), rules), { status: 200, challenge: false, signs: [] });
  const cases: Record<string, Partial<Visit>> = {
    'runtime-domain': { look: { ...look, runtimeDomain: true } }, webdriver: { look: { ...look, webdriver: true } }, 'replaced-function': { look: { ...look, getParameter: 'function () { [native code] }' } },
    'headers-differ': { headers: { ...visit().headers, 'accept-language': 'zh-CN' } }, 'worker-differs': { look: { ...look, worker: { ...look.worker, cores: 4 } } }, 'locale-differs': { look: { ...look, locale: 'de' } }, 'window-beyond-screen': { look: { ...look, screen: '800x600' } },
    'warning-bar': { look: { ...look, frame: '16x151' } }, 'empty-hints': { look: { ...look, platformVersion: '' } },
    'cards-differ': { look: { ...look, webgpu: 'intel xe' } }, unfocused: { focused: false }, 'untrusted-input': { events: events.map(event => event[0] === 'pointerdown' ? ['pointerdown', 40, 100, 50, 0, 0] : event) },
    'click-without-way': { events: events.filter((event, i) => event[0] !== 'pointermove' || i < 1) }, 'straight-way': { events: events.map(event => event[0] === 'pointermove' ? ['pointermove', event[1], Number(event[2]), Number(event[2]) / 2, 1] : event) },
    'even-keys': { events: events.map((event, i) => event[0].startsWith('key') ? [event[0], 100 + Math.floor((i - 4) / 2) * 50 + (event[0] === 'keyup' ? 8 : 0), ...event.slice(2)] : event) as Visit['events'] }, 'no-input': { events: [] },
    headless: { look: { ...look, userAgent: 'HeadlessChrome/159', worker: undefined }, headers: { ...visit().headers, 'user-agent': 'HeadlessChrome/159' } }
  };
  assert.deepEqual(Object.keys(cases).sort(), SIGNS.map(sign => sign.id).sort());
  for (const [sign, change] of Object.entries(cases)) assert.deepEqual(judge(visit(change), rules).signs, [sign]);
  assert.deepEqual(judge(visit({ look: { ...look, frame: '16x128' } }), rules).signs, [], 'a bar of bookmarks');
  assert.equal(judge(visit({ focused: false, look: { ...look, webdriver: true } }), rules).status, 403);
  assert.deepEqual(judge(visit({ focused: false }), { ...rules, ignore: ['unfocused'] }).signs, []);
  assert.deepEqual([keyTimes(events).held.length, Math.round(bend([{ x: 0, y: 0 }, { x: 5, y: 5 }, { x: 10, y: 0 }]))], [6, 5]);
});

test('the report holds each condition against the base, with counts and the odds of chance', () => {
  const row = (condition: string, repeat: number, challenge: boolean, look: object, failed?: string): ResultRow => ({ v: 1, experiment: 'e', at: '', ms: 1, order: 0, repeat, seed: 1, condition, changed: {}, factors: {}, release: '1', exit: '', target: 'test site',
    ...(failed ? { failed } : { outcome: { challenge, statuses: { 200: 1, ...(challenge ? { 403: 1 } : {}) }, refused: [], signs: challenge ? ['webdriver'] : [], look, input: { hash: `h${repeat}`, events: 1, points: 1, bendPx: 1, keyHeldMs: 1, keySpreadMs: 1 } } }) });
  const rows = Array.from({ length: 10 }, (_, i) => [row('base', i, true, { a: { b: 1 }, same: 2, cores: i, screen: i }), row('x=off', i, false, { a: { b: 3 }, same: 2, cores: 16, screen: i }), row('y=off', i, i > 0, { a: { b: 1 }, same: i }, i === 9 ? 'it broke' : undefined)]).flat();
  const [base, x, y] = summarize(rows);
  assert.deepEqual([base.challenged, x.challenged, y.challenged, y.failed], [10, 0, 8, 1]);
  // Every round has a device of its own, so a run is held against the base of its round: `screen` is no difference.
  assert.deepEqual([x.differs, x.input!.sameAsBase, x.p! < 0.001, y.p! > 0.2], [{ 'a.b': { base: '1', here: '3' }, cores: { base: 'varies', here: '16' } }, 10, true, true]);
  assert.ok(Math.abs(fisher(3, 4, 1, 4) - 0.4857) < 0.001);
  assert.match(table(rows, [{ factor: 'f', value: 'v', why: 'because' }]), /\| x=off \| 10 \| 0 \(0%\) \| <0\.0001 \| 10 of 10 \|.*\n[^]*9 \(\+1 failed\)[^]*f=v: because/);
});

test('a recorded way ends where it should and keeps its shape', () => {
  const points = [0, 1, 2, 3, 4].map(i => ({ x: i * 25, y: i === 2 ? 20 : 0, dt: 8 })), way = new ReplayModel([{ points }]).trajectory({ from: { x: 10, y: 10 }, to: { x: 10, y: 210 }, purpose: 'click' });
  assert.deepEqual([Math.round(way.at(-1)!.x), Math.round(way.at(-1)!.y), way.length, way[0].dt], [10, 210, 4, 8]);
  assert.ok(Math.abs(bend([{ x: 10, y: 10 }, ...way]) - 40) < 0.01, 'twice as long, twice as bent');
  assert.throws(() => new ReplayModel([]), /record some/);
});

test('the same matrix and seed give the same factors and the same input; a switch shows on the page (#199)', { timeout: 240_000, skip: !installed.includes('chrome') }, async t => {
  const out = folder(t), file = join(out, 'experiments', 'r.jsonl');
  const run = async (factors: string[]) => (await runExperiment({ matrix: { name: 'same', base: 'waymark', fixed: { window: 'headless', 'input.idle': 'off' }, factors }, repeat: 1, seed: 11, file, parallel: 2 })).rows.sort((a, b) => a.order - b.order);
  const [first, second] = [await run(['cdp.proxy']), await run(['cdp.proxy'])];
  assert.deepEqual(first.concat(second).map(row => row.failed), [undefined, undefined, undefined, undefined]);
  assert.deepEqual(second.map(row => [row.condition, row.factors, row.seed]), first.map(row => [row.condition, row.factors, row.seed]));
  assert.deepEqual(new Set(first.concat(second).map(row => row.outcome!.input!.hash)).size, 1, 'the same points and keys in every run of the seed');
  const by = (condition: string) => first.find(row => row.condition === condition)!.outcome!;
  assert.deepEqual([by('base').look!.runtimeDomain, by('cdp.proxy=off').look!.runtimeDomain], [false, true]);
  assert.ok(by('base').input!.points > 20 && inputSequence([['keydown', 5, 'a', 'KeyA', 1]]).length === 1);
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 4);
});
