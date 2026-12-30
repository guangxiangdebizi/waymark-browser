import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { reportOn, runClassifierSet, type ClassifiedPage } from '../classify.js';
import { CLASSES, classifierSet } from '../classifierSet.js';
import { gate, gateLayers, gateSolvers, layerCounts, type Baseline, type LayersInput } from '../gate.js';
import { joined } from '../join.js';
import { confusion, scores, share, wilson } from '../metrics.js';
import { mine, partOf } from '../part.js';
import { markdown } from '../report.js';
import { reportOnSolvers, type SolvedSample } from '../solve.js';
import { sample, SOLVER_KINDS } from '../solverSets.js';

test('a seed makes the same pages again, another seed others', () => {
  const pages = classifierSet('a'), again = classifierSet('a');
  assert.deepEqual(pages, again);
  assert.notDeepEqual(pages, classifierSet('b'));
  assert.equal(pages.length, 4 * 25 * 4);
  assert.equal(new Set(pages.map(page => page.id)).size, pages.length);
  for (const label of CLASSES) {
    const own = pages.filter(page => page.label === label);
    assert.equal(own.length, 100);
    assert.equal(new Set(own.map(page => page.framing)).size, 3, `${label}: in the page, a frame, a nested frame`);
    assert.ok(label === 'plain' || new Set(own.map(page => page.widget)).size >= 5);
  }
  // No two templates of a class have the same document.
  for (const label of CLASSES) assert.equal(new Set(pages.filter(page => page.label === label && page.language === 'en').map(page => JSON.stringify(page.documents).replaceAll(page.id, ''))).size, 25, label);
});

test('a page that is only a one-time code has nothing of a challenge in it', () => {
  for (const page of classifierSet('a').filter(item => item.label === 'otp')) {
    const text = Object.values(page.documents).join('');
    assert.doesNotMatch(text, /class="[^"]*captcha|<canvas|slider|<img/, page.id);
    assert.match(text, /data-role="continue"/);
  }
});

test('the answers of the samples are judged by their pixels, not by luck', () => {
  for (const kind of SOLVER_KINDS) {
    assert.deepEqual(sample('s', kind, 7).html, sample('s', kind, 7).html);
    assert.notEqual(sample('s', kind, 7).html, sample('s', kind, 8).html);
  }
  const slider = sample('s', 'slider', 1), gap = Number(/drawImage\(b, (\d+)/.exec(slider.html)![1]);
  assert.deepEqual([slider.judge(String(gap + 5)), slider.judge(String(gap + 6)), slider.miss!(String(gap - 9))], [true, false, -9]);
  const text = sample('s', 'text_image', 0), letters = [...text.html.matchAll(/"char":"(.)"/g)].map(hit => hit[1]).join('');
  assert.deepEqual([text.judge(letters.toLowerCase()), text.judge(letters.slice(1))], [true, false]);
  const clicks = sample('s', 'click_sequence', 0), points = [...clicks.html.matchAll(/"char":"(.)","x":(\d+),"y":(\d+)/g)].map(hit => [Number(hit[2]), Number(hit[3])]).slice(0, 3);
  assert.deepEqual([clicks.judge(JSON.stringify(points)), clicks.judge(JSON.stringify([...points].reverse())), clicks.judge(JSON.stringify(points.slice(1)))], [true, false, false]);
});

test('shares, intervals and scores', () => {
  const [low, high] = wilson(8, 10)!;
  assert.deepEqual([low.toFixed(3), high.toFixed(3)], ['0.490', '0.943']);
  assert.deepEqual(share(0, 0), { hits: 0, n: 0 });
  const rows = [{ truth: 'a', said: 'a' }, { truth: 'a', said: 'b' }, { truth: 'b', said: 'b' }];
  assert.deepEqual(confusion(rows, ['a', 'b'], ['a', 'b']), { a: { a: 1, b: 1 }, b: { a: 0, b: 1 } });
  const { classes, macroF1 } = scores(rows, ['a', 'b']);
  assert.deepEqual([classes.a.precision, classes.a.recall, classes.b.precision, classes.b.recall, macroF1.toFixed(4)], [1, 0.5, 0.5, 1, '0.6667']);
  assert.equal(scores([{ truth: 'a', said: 'b' }], ['a', 'b']).classes.a.f1, 0);
});

const baseline: Baseline = { seed: 's', templates: 25, measured: { version: '1', commit: 'c' }, otpMisLock: { hits: 2, n: 100 }, otpFlowBlocked: { hits: 0, n: 100 } };
test('the gate shuts when one more one-time-code page is held up, and does not compare different sets', () => {
  const now = (misLock: number, blocked = 0) => ({ seed: 's', templates: 25, otpMisLock: share(misLock, 100), otpFlowBlocked: share(blocked, 100) });
  assert.deepEqual(gate(now(2), baseline), []);
  assert.deepEqual(gate(now(0), baseline), []);
  assert.match(gate(now(3), baseline)[0], /3 of 100, and 2 of 100 at 1 \(c\)/);
  assert.match(gate(now(2, 1), baseline)[0], /did not reach the site/);
  assert.match(gate({ ...now(0), seed: 'x' }, baseline)[0], /baseline is for seed s/);
});

test('the report names numerator and denominator and where the labels come from', () => {
  const page = (label: ClassifiedPage['label'], locked: boolean): ClassifiedPage => ({ id: `${label}${locked}`, label, language: 'en', template: 0, widget: 'image', framing: 'page', locked, otpForm: label === 'otp', ...(label === 'otp' ? { flow: !locked } : {}) });
  const solved: SolvedSample = { kind: 'slider', index: 0, level: 'few shapes', right: false, answered: true, handedOff: true, ms: 900, status: 'ai_recovery_required' };
  const text = markdown({ schema: 'wm-challenge-bench/1', manifest: {}, classifier: reportOn([page('otp', true), page('otp', false), page('challenge', true), page('both', false), page('plain', false)], 's'), solvers: reportOnSolvers([solved], 's', 1, 'ddddocr 0') });
  assert.match(text, /taken for a challenge: 1\/2 = 50\.0%/);
  assert.match(text, /labels come from the generator; no person/);
  assert.match(text, /\| slider \| 0\/1 = 0\.0%/);
  assert.match(text, /read with ddddocr 0/);
});

test('the gate shuts when a solver has got worse, and not when one sample went the other way (#418)', () => {
  const before: Baseline['solvers'] = { seed: 's', measured: { version: '1', commit: 'c' }, library: 'ddddocr 1.6.1', kinds: { slider: { hits: 285, n: 300 } } }, now = (hits: number, n: number) => gateSolvers({ slider: { firstTry: share(hits, n) } }, before);
  assert.deepEqual([now(284, 300), now(27, 30), gateSolvers({ text_image: { firstTry: share(0, 30) } }, before), gateSolvers({ slider: { firstTry: share(0, 30) } }, undefined)], [[], [], [], []]);
  assert.match(now(0, 30)[0], /slider, right at the first try: 0 of 30, and 285 of 300 at 1 \(c, ddddocr 1\.6\.1\)/);
  assert.equal(now(240, 300).length, 1);
});

test('the layered set has a gate of its own, for the pages that its numbers are about', () => {
  const zero = share(0, 100), now = (more: Partial<LayersInput> = {}): LayersInput => ({ set: 'one', withheld: 'nothing', codeHeldUp: share(2, 100), codeBlocked: zero, plainHeldUp: zero, missed: share(5, 100), bothMissed: zero, ...more });
  const before = { set: 'one', measured: { version: '1', commit: 'c' }, counts: layerCounts(now()) };
  assert.deepEqual([gateLayers(now(), before), gateLayers(now({ missed: share(4, 100) }), before), gateLayers(now({ missed: share(40, 100), set: 'two' }), before), gateLayers(now({ missed: share(40, 100), withheld: 'structure' }), before)], [[], [], [], []]);
  assert.match(gateLayers(now({ codeHeldUp: share(3, 100) }), before)[0], /One-time-code pages held up: 3 of 100, and 2 of 100/);
});

test('parts of a run make the whole again, and nothing may be missing or counted twice', t => {
  assert.deepEqual([partOf(undefined), partOf('2/3'), partOf('0/3'), partOf('4/3'), partOf('2'), partOf('a/b')], [{ number: 1, of: 1 }, { number: 2, of: 3 }, undefined, undefined, undefined, undefined]);
  assert.deepEqual([1, 2, 3].map(number => [0, 1, 2, 3, 4, 5, 6].filter(i => mine({ number, of: 3 }, i))), [[0, 3, 6], [1, 4], [2, 5]]);
  const dir = mkdtempSync(join(tmpdir(), 'wm-join-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const row = (index: number, right: boolean): SolvedSample => ({ kind: 'slider', index, level: 'few shapes', right, answered: true, handedOff: !right, ms: 900, status: 'resolved_unverified' });
  const run = (name: string, number: number, rows: SolvedSample[], commit = 'c') => { mkdirSync(join(dir, name)); writeFileSync(join(dir, name, 'result.json'), JSON.stringify({ schema: 'wm-challenge-bench/1', manifest: { version: '1', commit, part: { number, of: 2 }, startedAt: `2026-01-0${number}`, finishedAt: `2026-01-0${number + 1}` }, solvers: reportOnSolvers(rows, 's', 4, 'ddddocr 1') })); return join(dir, name); };
  const one = run('one', 1, [row(0, true), row(2, false)]), two = run('two', 2, [row(1, true), row(3, true)]), whole = joined([one, two]);
  assert.deepEqual([whole.solvers!.kinds.slider.firstTry.hits, whole.solvers!.kinds.slider.firstTry.n, whole.manifest.parts, whole.manifest.startedAt, whole.manifest.finishedAt], [3, 4, 2, '2026-01-01', '2026-01-03']);
  assert.throws(() => joined([one]), /Part 2 of 2 is missing/);
  assert.throws(() => joined([one, two, two]), /more than one part/);
  assert.throws(() => joined([one, run('other', 2, [row(1, true)], 'd')]), /differ in commit/);
});

test('two templates run on the real runtime', { timeout: 300_000 }, async () => {
  const report = await runClassifierSet({ seed: 'waymark-150', templates: 2, headless: true, log: () => undefined });
  assert.equal(report.pages, 32);
  assert.equal(report.otpFlowBlocked.hits, 0, JSON.stringify(report.rows.filter(row => row.problem)));
  assert.ok(report.rows.filter(row => row.label === 'challenge').some(row => row.locked), 'a challenge is noticed');
});
