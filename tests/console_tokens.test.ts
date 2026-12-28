import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { CONSOLE_CSS } from '../src/web/console.js';
import { tokensCss } from '../src/web/tokensCss.js';

// #240: a size of type, a corner and a colour of text are chosen once, in src/web/tokensCss.ts. Every other style names
// one, so the console cannot grow 24 sizes again, and what changes with the density changes everywhere.
const ROUND = String.raw`var\(--(?:r-s|r|r-l|round)\)|50%|0|inherit`;
const RULES: [what: string, found: RegExp, allowed: RegExp][] = [
  ['font size', /font-size\s*[:=]\s*([^;}"'`]+)/g, /^(?:var\(--fs-(?:xs|s|m|l|xl|fig)\)|inherit)(?:\s*!important)?$/],
  ['font', /(?<![\w-])font\s*:\s*([^;}`]+)/g, /^(?:inherit$|var\(--fs-(?:xs|s|m|l|xl|fig)\)\/[\d.]+ )/],
  ['corner', /border-radius\s*:\s*([^;}"'`]+)/g, new RegExp(`^(?:(?:${ROUND})(?: |$))+$`)]
];
/** Where a letter fills a picture, its size follows the picture. */
const PICTURES = /^\$\{Math\.round\(size \* 0\.\d+\)$/;

test('no style outside the token block says a size of type or a corner as a number', () => {
  assert.ok(CONSOLE_CSS.includes(tokensCss), 'the token block is part of the page');
  const sources: [string, string][] = [['the styles of the console', CONSOLE_CSS.replace(tokensCss, '')]];
  for (const name of readdirSync('src/app/shell')) if (/^(?:console.*|charts|clients|labels)\.js$/.test(name)) sources.push([name, readFileSync(`src/app/shell/${name}`, 'utf8')]);
  assert.ok(sources.length > 15);
  const wrong = sources.flatMap(([where, text]) => RULES.flatMap(([what, found, allowed]) => [...text.matchAll(found)]
    .filter(([, value]) => !allowed.test(value.trim()) && !PICTURES.test(value.trim())).map(([whole]) => `${where}: ${what} ${whole.slice(0, 60)}`)));
  assert.deepEqual(wrong, [], 'use var(--fs-…), var(--r-s), var(--r), var(--r-l) or var(--round) of src/web/tokensCss.ts');
});

test('six sizes of type and three corners', () => {
  const values = (name: string) => [...tokensCss.matchAll(new RegExp(`--${name}:([^;}]+)`, 'g'))].map(([, value]) => value);
  assert.deepEqual(values('fs-[a-z]+'), ['12px', '13px', '14px', '16px', '20px', '28px']);
  assert.deepEqual(values('r(?:-[sl])?'), ['4px', '8px', '12px']);
});

test('compact makes everything that has room smaller, and a finger keeps its 44 px', () => {
  const block = (from: string) => { const at = tokensCss.indexOf(from), body = tokensCss.slice(at + from.length, tokensCss.indexOf('}', at)); return new Map([...body.matchAll(/--([\w-]+):([\d.]+)px/g)].map(([, name, value]) => [name, Number(value)])); };
  const wide = block(':root{'), compact = block('html[data-density=compact]{');
  assert.deepEqual([wide.get('row'), compact.get('row')], [44, 36]);
  for (const name of ['row', 'row-2', 'cell', 'gap', 'pad', 'pad-x', 'page', 'page-x', 'sec', 'under', 'tool-pad']) assert.ok(compact.get(name)! < wide.get(name)!, `${name}: ${compact.get(name)} is not less than ${wide.get(name)}`);
  const finger = tokensCss.slice(tokensCss.indexOf('@media(pointer:coarse)'));
  for (const [, value] of finger.matchAll(/--(?:row|tool):(\d+)px/g)) assert.ok(Number(value) >= 44, finger);
  assert.ok(compact.get('row-2')! >= 44);
});

test('text can be read on every surface it stands on, in light and dark', () => {
  const light = (hex: string) => {
    const full = hex.length === 4 ? [...hex.slice(1)].map(c => c + c).join('') : hex.slice(1);
    const [r, g, b] = [0, 2, 4].map(at => parseInt(full.slice(at, at + 2), 16) / 255).map(part => part <= 0.03928 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a: string, b: string) => { const [high, low] = [light(a), light(b)].sort((x, y) => y - x); return (high + 0.05) / (low + 0.05); };
  const PLAIN = ['bg', 'glow', 'surface', 'surface-2', 'surface-3', 'accent-soft'];
  const ON: Record<string, string[]> = { text: PLAIN, 'text-2': PLAIN, 'text-3': PLAIN, 'accent-text': PLAIN, ok: [...PLAIN, 'ok-soft'], warn: [...PLAIN, 'warn-soft'], bad: [...PLAIN, 'bad-soft'], 'on-fill': ['accent', 'accent-hover', 'bad'] };
  const themes = { light: tokensCss.slice(0, tokensCss.indexOf('@media')), dark: tokensCss.slice(tokensCss.indexOf('html[data-theme=dark]')) };
  const poor: string[] = [];
  for (const [theme, css] of Object.entries(themes)) {
    const colour = (name: string) => new RegExp(`--${name}:(#[0-9a-f]{3,6})`).exec(css)?.[1] ?? assert.fail(`${theme} has no --${name}`);
    for (const [ink, surfaces] of Object.entries(ON)) for (const surface of surfaces) {
      const found = ratio(colour(ink), colour(surface));
      if (found < 4.5) poor.push(`${theme}: --${ink} on --${surface} ${found.toFixed(2)}:1`);
    }
  }
  assert.deepEqual(poor, []);
});
