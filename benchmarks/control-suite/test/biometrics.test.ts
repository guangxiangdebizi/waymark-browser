import assert from 'node:assert/strict';
import test from 'node:test';
import { keyPresses, measure, movements, resampled, shapeOf, type KeyEvent, type MoveEvent, type Recording } from '../biometrics.js';
import { order } from '../collect.js';
import { judge, METRICS, SOURCES } from '../human.js';
import { controlIsBlind, judgeArm, markdown, type ArmResult } from '../report.js';

const key = (t: number, code: string, down: boolean, repeat = false): KeyEvent => ({ t, code, down, ...(repeat ? { repeat } : {}) });

test('a key goes up with itself: rollover does not swap the holds', () => {
  const presses = keyPresses([key(0, 'KeyA', true), key(80, 'KeyB', true), key(110, 'KeyA', false), key(200, 'KeyB', false)]);
  assert.deepEqual(presses.map(press => [press.code, press.up - press.down, press.rollover]), [['KeyA', 110, false], ['KeyB', 120, true]]);
  // Pairing the first up with the first down would be right here by chance; in the other order it is not.
  const crossed = keyPresses([key(0, 'KeyA', true), key(80, 'KeyB', true), key(120, 'KeyB', false), key(200, 'KeyA', false)]);
  assert.deepEqual(crossed.map(press => press.up - press.down), [200, 40]);
});

test('Shift spans the keys it is for, is no keystroke and makes no rollover', () => {
  const events = [key(0, 'ShiftLeft', true), key(60, 'KeyT', true), key(160, 'KeyT', false), key(190, 'ShiftLeft', false), key(260, 'KeyH', true), key(350, 'KeyH', false)];
  assert.deepEqual(keyPresses(events).map(press => [press.code, press.up - press.down, press.rollover]), [['ShiftLeft', 190, false], ['KeyT', 100, false], ['KeyH', 90, false]]);
  const measured = measure({ moves: [], buttons: [], keys: events, wheel: [], trusted: 6, events: 6, targets: [] });
  assert.deepEqual([measured.keyHoldMs, measured.interKeyMs, measured.rolloverPercent.value], [{ value: 95, n: 2 }, { value: 200, n: 1 }, 0]);
});

test('a held key repeats and is one press; one that never came up is none', () => {
  assert.deepEqual(keyPresses([key(0, 'KeyA', true), key(500, 'KeyA', true, true), key(530, 'KeyA', true, true), key(600, 'KeyA', false), key(700, 'KeyB', true)]).map(press => [press.code, press.up - press.down]), [['KeyA', 600]]);
});

const target = { x: 400, y: 0, size: 30 };
const along = (steps: number, y: (part: number) => number, at: (part: number) => number = part => part): MoveEvent[] => Array.from({ length: steps + 1 }, (_, i) => ({ t: i * 25, x: 400 * at(i / steps), y: y(i / steps) }));

test('the shape of a path is measured against the straight line to the target', () => {
  const straight = shapeOf({ path: along(20, () => 0), target })!;
  assert.deepEqual([straight.error, straight.variability, straight.turns, straight.crossings, straight.ratio], [0, 0, 0, 0, 1]);
  const arc = shapeOf({ path: along(20, part => 40 * Math.sin(Math.PI * part)), target })!;
  assert.ok(arc.error > 20 && arc.error < 30 && arc.turns === 1 && arc.crossings === 0 && arc.ratio < 1, JSON.stringify(arc));
  const wave = shapeOf({ path: along(40, part => 20 * Math.sin(3 * Math.PI * part)), target })!;
  assert.deepEqual([wave.turns, wave.crossings], [3, 2]);
  // Fast at first and slow at the end, as people are.
  assert.ok(shapeOf({ path: along(20, () => 0, part => 1 - (1 - part) ** 3), target })!.slowing! > 90);
  assert.equal(shapeOf({ path: along(1, () => 0), target }), undefined);
  assert.deepEqual(resampled([{ t: 0, x: 0, y: 0 }, { t: 60, x: 60, y: 0 }]).map(point => point.x), [0, 25, 50, 60]);
});

test('a move begins after the last pause, so drifting before it does not count', () => {
  const drift = [{ t: 0, x: 10, y: 10 }, { t: 20, x: 12, y: 12 }], path = along(10, () => 0).map(point => ({ ...point, t: point.t + 1000 }));
  const recording: Recording = { moves: [...drift, ...path], buttons: [{ t: 1300, x: 402, y: 1, down: true, target: 0 }, { t: 1390, x: 402, y: 1, down: false, target: 0 }], keys: [], wheel: [], trusted: 1, events: 1, targets: [target] };
  const [moved] = movements(recording);
  assert.deepEqual([moved.path.length, moved.path[0].x, moved.path[0].t, moved.hold], [12, 12, 1000, 90]);
});

test('clicks without any path lie outside the ranges, and a measure without a published range is not judged', () => {
  const jump: Recording = { moves: [{ t: 0, x: 400, y: 0 }], buttons: [{ t: 1, x: 400, y: 0, down: true, target: 0 }, { t: 1, x: 400, y: 0, down: false, target: 0 }], keys: [], wheel: [], trusted: 3, events: 3, targets: [target] };
  const arm = judgeArm('x', 'X', measure(jump));
  for (const id of ['movementErrorPx', 'movementVariabilityPx', 'directionChanges', 'axisCrossings', 'decelerationPercent', 'keyHoldMs']) assert.equal(arm.verdicts[id], 'outside', id);
  assert.equal(arm.verdicts.speedCv, 'not judged');
  for (const spec of METRICS) {
    assert.ok(spec.human ? SOURCES[spec.human.source].year >= 1954 && spec.human.low < spec.human.high : spec.note, `${spec.id} has a source or says why not`);
    if (spec.human) assert.equal(judge(spec, (spec.human.low + spec.human.high) / 2), 'inside');
  }
  const text = markdown({ schema: 'wm-control-suite/1', manifest: {}, scenarios: [], stages: {}, arms: [arm] });
  assert.match(text, /Dhakal et al\. 2018/);
  assert.ok(!text.includes('undefined ms') && !text.includes('NaN'));
});

test('every click goes across the circle', () => {
  assert.deepEqual(order(1).slice(0, 6), [0, 8, 1, 9, 2, 10]);
  assert.equal(new Set(order(1).slice(0, 16)).size, 16);
});

test('a run in which Waymark does no better than Playwright alone says that it measured nothing', () => {
  const arm = (id: string, outside: number) => ({ id, outside: Array(outside).fill('x') }) as unknown as ArmResult;
  assert.deepEqual([[1, 7], [7, 7]].map(([own, control]) => controlIsBlind([arm('waymark', own), arm('playwright', control)])), [false, true]);
  assert.equal(controlIsBlind([]), false, 'without the part about input there is nothing to compare');
});
