import assert from 'node:assert/strict';
import test from 'node:test';
import { shift, Weave, type Unit } from '../src/browser/perception/weave.js';
import { alike, isBlank, nextAcross, nextDown, unite } from '../src/browser/perception/bands.js';
import type { Look, Piece } from '../src/browser/perception/scrollScripts.js';

// How the looks at a list that scrolls are put together again. In the browser: tests/whole_read.test.ts.

const unit = (key: string, y: number, more: Partial<Unit<string>> = {}): Unit<string> => ({ key, y, x: 0, top: y, data: key, ...more });
const mulberry = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

test('a list comes out whole from overlapping looks, for 300 lists of every kind', () => {
  for (let seed = 1; seed <= 300; seed++) {
    const random = mulberry(seed), int = (from: number, to: number) => from + Math.floor(random() * (to - from + 1));
    // From lists where every row reads the same to lists where none does; equal and different heights; heights that are only known once drawn.
    const kinds = int(1, 40), rows = Array.from({ length: int(5, 200) }, () => `row ${int(1, kinds)}`), even = random() < 0.4, learns = random() < 0.5;
    const height = rows.map(() => even ? 30 : int(18, 60)), known = height.map(h => learns ? 40 : h), view = int(150, 400), extra = int(0, 4);
    const total = () => known.reduce((a, b) => a + b, 0), weave = new Weave<string>();
    for (let at = 0, last = -1; at !== last;) {
      const look = () => {
        let y = 0, first = 0;
        while (first < rows.length - 1 && y + known[first] <= at) y += known[first++];
        for (let n = 0; n < extra && first; n++) y -= known[--first];
        const units: Unit<string>[] = [];
        for (let n = first, below = 0; n < rows.length && below <= extra; n++) { units.push(unit(rows[n], y, { top: y - at })); known[n] = height[n]; y += known[n]; if (y > at + view) below++; }
        return units;
      };
      // What is drawn learns its height, which moves the rest; the look is taken when that is over.
      if (learns) look();
      weave.add(look());
      last = at;
      at = Math.min(Math.max(0, total() - view), at + Math.floor(view * 0.8));
    }
    assert.deepEqual(weave.units, rows, `seed ${seed}`);
    assert.equal(weave.breaks, 0, `seed ${seed}`);
  }
});

test('equal rows stay as many as they are, and what moved as a whole is not new', () => {
  const same = new Weave<string>();
  same.add([0, 20, 40, 60, 80].map(y => unit('ok', y)));
  assert.equal(same.add([60, 80, 100, 120, 140].map(y => unit('ok', y))), 3);
  assert.equal(same.length, 8);

  // A picture above got its height: everything is 130 lower than before.
  const moved = new Weave<string>();
  moved.add(['a', 'b', 'c', 'd'].map((key, i) => unit(key, i * 20)));
  assert.equal(moved.add(['b', 'c', 'd', 'e'].map((key, i) => unit(key, i * 20 + 150))), 1);
  assert.deepEqual(moved.units, ['a', 'b', 'c', 'd', 'e']);

  // One in the middle of what both looks have grew.
  const grew = new Weave<string>();
  grew.add([unit('a', 0), unit('b', 20), unit('c', 40), unit('d', 60)]);
  grew.add([unit('b', 20), unit('c', 40), unit('d', 95), unit('e', 115)]);
  assert.deepEqual(grew.units, ['a', 'b', 'c', 'd', 'e']);
  assert.equal(shift([unit('a', 0), unit('b', 20)], [unit('a', 0), unit('b', 20)]), 0);
});

test('a placeholder becomes its text, what comes in between is put there, and what follows a list stays behind it', () => {
  const weave = new Weave<string>();
  weave.add([unit('a', 0), unit('Loading', 20), unit('Loading', 40), unit('the end', 60)]);
  weave.add([unit('a', 0), unit('b', 20), unit('c', 40), unit('d', 60), unit('the end', 80)]);
  assert.deepEqual(weave.units, ['a', 'b', 'c', 'd', 'the end']);
});

test('headings that stick to the top are taken once each, two of the same name in a row included', () => {
  const weave = new Weave<string>(), head = (key: string, y: number, top: number) => unit(key, y, { top, stuck: true });
  weave.add([head('Week 1', 0, 0), unit('a', 20, { top: 20 }), unit('b', 40, { top: 40 }), head('Week 1', 60, 60), unit('c', 80, { top: 80 })]);
  weave.add([head('Week 1', 40, 0), unit('b', 40, { top: 0 }), head('Week 1', 60, 20), unit('c', 80, { top: 40 }), unit('d', 100, { top: 60 })]);
  weave.add([head('Week 1', 90, 0), unit('d', 100, { top: 10 }), head('Week 2', 120, 30), unit('e', 140, { top: 50 })]);
  assert.deepEqual(weave.units, ['Week 1', 'a', 'b', 'Week 1', 'c', 'd', 'Week 2', 'e']);
});

test('looks with nothing in common are counted, and one text that is in both does not join them', () => {
  const weave = new Weave<string>();
  weave.add([unit('a', 0), unit('Total', 20)]);
  assert.equal(weave.add([unit('Total', 900), unit('z', 920)]), 2);
  assert.deepEqual([weave.units, weave.breaks], [['a', 'Total', 'Total', 'z'], 1]);
});

const piece = (text: string, y: number, more: Partial<Piece> = {}): Piece => ({ text, x: 0, y, w: 300, h: 20, gap: 1, ...more });
const look = (pieces: Piece[], more: Partial<Look> = {}): Look => ({ at: { x: 0, y: 0 }, reach: { top: 0, bottom: 900, left: 0, right: 0 }, view: { w: 300, h: 100 }, size: { w: 300, h: 1000 }, pieces, solid: [], canvas: 0, ...more });
const cells = (...list: Array<[text: string, x: number, held?: true]>): Partial<Piece> => ({ text: '', table: 1, cells: list.map(([text, x, held]) => ({ text, x, w: 100, ...(held ? { held } : {}) })) });

test('the next stop is as far as the content is there without a hole, and an empty window is waited for', () => {
  const rows = (count: number, from = 0) => Array.from({ length: count }, (_, n) => piece(`r${n}`, from + n * 20));
  assert.equal(nextDown(look(rows(5))), 80, 'only what is in view: most of a window');
  assert.equal(nextDown(look(rows(15))), 280, 'more is there already');
  assert.equal(nextDown(look([...rows(15), piece('footer', 980)])), 280, 'a footer far below is not next to it');
  assert.equal(nextDown(look(rows(50))), 900, 'all is there: to the end at once');
  assert.equal(nextDown(look(rows(5), { at: { x: 0, y: 900 } })), undefined);
  assert.deepEqual([isBlank(look(rows(5)), false), isBlank(look(rows(1)), false), isBlank(look([piece('a', 0)], { solid: [[20, 100]] }), false)], [false, true, false]);
  assert.equal(alike(look(rows(5)), look(rows(5))), true);
  assert.equal(alike(look(rows(30)), look([...rows(29), piece('12:01', 580)])), true, 'a clock does not count');
  assert.equal(alike(look(rows(5)), look(rows(5, 3))), false);
});

test('a row is one line whose columns come from several looks, pinned ones and a header beside it included', () => {
  const wide = { reach: { top: 0, bottom: 900, left: 0, right: 200 }, size: { w: 500, h: 1000 } };
  const first = look([piece('', 0, { ...cells(['A', 0], ['B', 100], ['C', 200]), outside: true }), piece('', 20, cells(['name', 0, true], ['1', 100], ['0', 200]))], wide);
  // Two cells of the second look read like cells of the first, one of them at the same place of the screen.
  const second = look([piece('', 0, { ...cells(['C', 0, true], ['D', 100, true], ['E', 200, true]), outside: true }), piece('', 20, cells(['name', 0, true], ['0', 100], ['0', 200]))], { ...wide, at: { x: 200, y: 0 } });
  first.pieces[0].cells!.forEach(cell => { cell.held = true; });
  assert.equal(nextAcross(first), 200);
  assert.equal(nextAcross(second), undefined);
  assert.deepEqual(unite([first, second]).map(({ text }) => text), ['A\tB\tC\tD\tE', 'name\t1\t0\t0\t0']);
});
