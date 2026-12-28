import assert from 'node:assert/strict';
import test from 'node:test';
import { reportOn, runClassifierSet, type ClassifiedPage } from '../classify.js';
import { CLASSES, classifierSet } from '../classifierSet.js';
import { gate, type Baseline } from '../gate.js';
import { confusion, scores, share, wilson } from '../metrics.js';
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
  const text = markdown({ schema: 'wm-challenge-bench/1', manifest: {}, classifier: reportOn([page('otp', true), page('otp', false), page('challenge', true), page('both', false), page('plain', false)], 's'), solvers: reportOnSolvers([solved], 's', 1) });
  assert.match(text, /taken for a challenge: 1\/2 = 50\.0%/);
  assert.match(text, /labels come from the generator; no person/);
  assert.match(text, /\| slider \| 0\/1 = 0\.0%/);
});

test('two templates run on the real runtime', { timeout: 300_000 }, async () => {
  const report = await runClassifierSet({ seed: 'waymark-150', templates: 2, headless: true, log: () => undefined });
  assert.equal(report.pages, 32);
  assert.equal(report.otpFlowBlocked.hits, 0, JSON.stringify(report.rows.filter(row => row.problem)));
  assert.ok(report.rows.filter(row => row.label === 'challenge').some(row => row.locked), 'a challenge is noticed');
});
