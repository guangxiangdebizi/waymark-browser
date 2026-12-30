import assert from 'node:assert/strict';
import test from 'node:test';
import { CLASSES } from '../classifierSet.js';
import { reportOnLayers, runLayeredSet, saidOf, type LayeredRow } from '../layered.js';
import { armsMarkdown, difference, layeredMarkdown } from '../layeredReport.js';
import { fingerprint, FROZEN_SEED, LAYERS, layeredSet, structureOf } from '../layeredSet.js';
import { LAYERED_LANGUAGES, LAYERED_WORDS, PLAIN_FORMS } from '../layeredWords.js';
import { inClusters, none } from '../metrics.js';
import { answersOf, compare, form, kappa } from '../people.js';
import { stateOf } from '../takeover.js';
import { without } from '../withhold.js';

const pages = layeredSet(FROZEN_SEED);
/** The set that the published numbers are about. Another number here is another set: give it another seed name and measure again. */
const FROZEN = '61b37d3c3a9bce92594f7bc9e3e3f5531346297c46fa05b7549087f4e730673d';

test('the layered set is 4 classes x 25 templates x 4 languages, five templates to a layer, and stays as it was frozen', () => {
  assert.equal(pages.length, 400);
  assert.equal(new Set(pages.map(page => page.id)).size, 400);
  assert.equal(fingerprint(pages), FROZEN);
  assert.notEqual(fingerprint(layeredSet('another')), FROZEN);
  for (const label of CLASSES) for (const layer of LAYERS) for (const language of LAYERED_LANGUAGES) assert.equal(pages.filter(page => page.label === label && page.layer === layer && page.language === language).length, 5, `${label} ${layer} ${language}`);
});

test('another seed builds its pages in another way, and keeps what the set is about', () => {
  const other = layeredSet('another'), builds = (set: typeof pages, label: string) => set.filter(page => page.label === label && page.language === 'en').map(structureOf);
  for (const label of CLASSES) assert.ok(builds(other, label).filter(build => builds(pages, label).includes(build)).length <= 5, `${label}: most templates are new`);
  for (const label of CLASSES) for (const layer of LAYERS) assert.equal(other.filter(page => page.label === label && page.layer === layer).length, 20, `${label} ${layer}`);
  assert.deepEqual(new Set(other.map(page => page.widget.split('+').at(-1))), new Set(pages.map(page => page.widget.split('+').at(-1))));
  assert.equal(other.filter(page => page.label === 'otp' && page.traits.length).length, 60);
});

test('no two templates of a class are built alike, and the languages of one differ in words only', () => {
  for (const pages of [layeredSet(FROZEN_SEED), layeredSet('another'), layeredSet('a third')]) for (const label of CLASSES) {
    const own = pages.filter(page => page.label === label);
    for (const language of LAYERED_LANGUAGES) assert.equal(new Set(own.filter(page => page.language === language).map(structureOf)).size, 25, `${label} ${language}`);
    for (let template = 0; template < 25; template++) assert.equal(new Set(own.filter(page => page.template === template).map(structureOf)).size, 1, `${label} ${template}`);
  }
});

test('each language says everything, and in its own words', () => {
  const count = (value: unknown): unknown => Array.isArray(value) ? value.length : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([name, inside]) => [name, count(inside)])) : 1;
  for (const language of LAYERED_LANGUAGES) {
    assert.deepEqual(count(LAYERED_WORDS[language]), count(LAYERED_WORDS.en), language);
    for (const form of PLAIN_FORMS) if (language !== 'en') assert.notEqual(LAYERED_WORDS[language].plain[form].text, LAYERED_WORDS.en.plain[form].text);
  }
});

test('a layer is what it says: frames, foreign frames, parts, and what comes later', () => {
  for (const page of pages) {
    const documents = Object.values(page.documents), all = documents.join('');
    if (page.layer === 'nested') assert.ok(documents.length === (page.framing === 'nested frame' ? 3 : 2) && !all.includes('%OTHER%'), page.id);
    if (page.layer === 'cross-origin') assert.ok(documents.length === 2 && page.documents[''].includes(`src="%OTHER%/set/${page.id}/inner"`), page.id);
    if (page.layer === 'top' || page.layer === 'split') assert.deepEqual([documents.length, all.includes('<iframe')], [1, false], page.id);
    if (page.layer === 'split' && page.widget !== 'one field over six cells' && !page.widget.startsWith('one field')) assert.ok((all.match(/<input[^>]*maxlength/g) ?? []).length >= 2, page.id);
    assert.equal(/setTimeout\(\(\)=>\{/.test(page.documents['']), page.layer === 'mounted', page.id);
  }
});

test('a page that only asks for a code has no check in it, whatever it shares with one', () => {
  for (const page of pages.filter(item => item.label === 'otp')) {
    const markup = Object.values(page.documents).join('');
    assert.doesNotMatch(markup, /(?:class|id|name)=\\?"[^"]*(?:captcha|slider|verify)/i, page.id);
    assert.ok(page.entry!.fields.length > 0 && page.traits.length <= 1);
  }
  const hard = pages.filter(page => page.label === 'otp' && page.language === 'en' && page.traits.length);
  assert.equal(hard.length, 15);
  assert.deepEqual([...new Set(hard.map(page => page.traits[0]))].map(name => hard.filter(page => page.traits[0] === name).length), [3, 3, 3, 3, 3]);
});

const row = (label: LayeredRow['label'], template: number, locked: boolean, codeForm: boolean, language = 'en'): LayeredRow => ({ id: `${label}-${template}-${language}`, label, language, template, layer: 'top', widget: 'image', framing: 'page', shell: 'bare', traits: [], locked, early: locked, codeForm, said: saidOf(locked, codeForm), ...(label === 'otp' ? { flow: true } : {}) });

test('the report counts pages, templates, and what is still possible when nothing went wrong', () => {
  const report = reportOnLayers([row('otp', 0, true, false), row('otp', 0, true, false, 'zh'), row('otp', 1, false, true), row('otp', 1, false, true, 'zh'), row('challenge', 0, true, false), row('challenge', 1, false, true), row('both', 0, true, true), row('plain', 0, false, false)], 's', 'x'.repeat(64), 'nothing');
  assert.deepEqual([report.codeHeldUp.hits, report.codeHeldUp.n, report.codeHeldUp.templates, report.codeHeldUp.upperIfNone], [2, 4, 1, undefined]);
  assert.deepEqual([report.accuracy.hits, report.accuracy.n, report.missed.hits, report.bothMissed.hits], [5, 8, 1, 0]);
  assert.deepEqual(report.matrix.otp, { otp: 2, challenge: 2, both: 0, plain: 0 });
  assert.match(layeredMarkdown(report).join('\n'), /held up as a check: 2\/4 = 50\.0%, in 1 of 2 templates/);
  const clean = reportOnLayers(Array.from({ length: 100 }, (_, i) => row('otp', i, false, true)), 's', 'x', 'nothing');
  assert.equal(clean.codeHeldUp.upperIfNone!.toFixed(4), '0.0295');
  assert.equal(none(100).toFixed(4), '0.0295');
});

test('four languages of one template are one case and not four', () => {
  const alike = Array.from({ length: 100 }, (_, i) => ({ cluster: Math.floor(i / 4), hit: i < 20 })), apart = Array.from({ length: 100 }, (_, i) => ({ cluster: i, hit: i < 20 }));
  const [low, high] = inClusters(alike, 's'), [closeLow, closeHigh] = inClusters(apart, 's');
  assert.ok(high - low > 1.5 * (closeHigh - closeLow), `${low} to ${high}, ${closeLow} to ${closeHigh}`);
  assert.deepEqual(inClusters(alike, 's'), [low, high]);
  const [down, up] = difference(Array.from({ length: 40 }, (_, i) => ({ cluster: i % 10, by: i % 10 < 5 ? 1 : 0 })), 's');
  assert.ok(down > 0.1 && up < 0.9);
});

test('arms are compared on the same pages only', () => {
  const arm = (name: string, locked: boolean, set = 'one') => ({ name, manifest: {}, report: reportOnLayers([row('otp', 0, locked, !locked), row('otp', 1, false, true), row('challenge', 0, true, false), row('challenge', 1, !locked, false)], 's', set, 'nothing') });
  const text = armsMarkdown([arm('new', false), arm('old', true)]);
  assert.match(text, /old, codes held up: \+50\.0 points .* 1 pages more, 0 fewer/);
  assert.match(text, /old, checks not noticed: \+50\.0 points/);
  assert.throws(() => armsMarkdown([arm('new', false), arm('old', true, 'two')]), /another set/);
});

test('what is withheld is gone, and the rest is as it was', () => {
  const facts = { title: 'T', length: 5, textSignal: true, field: true, widget: true, knownFrame: true, frames: 2, captchaImage: true, strongSignal: true, otpForm: true, otpOnly: true, controls: true };
  assert.equal(without(facts, 'nothing'), facts);
  assert.deepEqual(without(facts, 'code-form'), { ...facts, otpForm: false, otpOnly: false, form: false });
  const words = without(facts, 'structure');
  assert.deepEqual([words.title, words.length, words.textSignal, words.strongSignal, words.frames], ['T', 5, true, true, 2]);
  assert.deepEqual([words.field, words.widget, words.knownFrame, words.captchaImage, words.otpForm, words.controls], [false, false, false, false, false, undefined]);
});

test('two people: agreement beyond chance, what they differ in, and what a third one settles', () => {
  assert.equal(kappa([['yes', 'yes'], ['no', 'no'], ['yes', 'no'], ['no', 'yes']]).kappa, 0);
  assert.equal(kappa([['yes', 'yes'], ['no', 'no']]).kappa, 1);
  const key = { set: 's', seed: 's', pages: { '001': { id: 'otp-0-en', label: 'otp' as const, language: 'en', template: 0, layer: 'top' }, '002': { id: 'plain-0-en', label: 'plain' as const, language: 'en', template: 0, layer: 'top' }, '003': { id: 'both-0-en', label: 'both' as const, language: 'en', template: 0, layer: 'top' } } };
  const a = answersOf('page,code,check,act,at\n001,yes,no,asks,x\n002,no,no,alone,x\n003,yes,yes,person,x\n'), b = answersOf('page,code,check,act,at\r\n001,yes,yes,asks,x\r\n002,no,no,alone,x\r\n003,yes,,person,x\r\n');
  const open = compare(key, a, b);
  assert.deepEqual([open.pages, open.open, open.split.map(item => [item.id, item.question])], [2, ['003'], [['otp-0-en', 'check']]]);
  assert.deepEqual([open.madeAs.otp.unclear, open.madeAs.plain.plain, open.against], [1, 1, ['otp-0-en']]);
  assert.deepEqual(compare(key, a, b, answersOf('page,code,check,act\n001,,no,\n')).against, []);
  for (const language of ['en', 'zh'] as const) assert.doesNotMatch(form(language, { '001': 'data:,' }, 's', [{ picture: 'data:,', said: { code: 'yes', check: 'no', act: 'asks' } }]), /otp|challenge|plain|captcha/i);
});

test('the real runtime on one template of each layer, with and without structure', { timeout: 300_000 }, async () => {
  const run = (what: 'nothing' | 'structure') => runLayeredSet({ seed: 'waymark-e5a-1', templates: 5, languages: ['es'], without: what, headless: true, log: () => undefined }), full = await run('nothing'), words = await run('structure');
  assert.deepEqual([full.pages, words.pages, full.set === words.set], [20, 20, true]);
  assert.equal(full.codeBlocked.hits, 0, JSON.stringify(full.rows.filter(item => item.flow === false)));
  assert.ok(full.missed.hits < words.missed.hits, 'a Spanish page says nothing that the word list knows');
  assert.ok(words.rows.every(item => !item.codeForm && (item.kind ?? 'interactive') === 'interactive'));
});

test('ten takeover rounds start from ten different states', () => {
  assert.equal(new Set(Array.from({ length: 10 }, (_, i) => stateOf(i))).size, 10);
  assert.equal(stateOf(10), stateOf(0));
});
