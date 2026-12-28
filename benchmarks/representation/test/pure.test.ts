import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CLEANED, UNCLEANED, serializeFrames, type AXNode } from '../lib/axSerialize.js';
import { countTokens } from '../lib/tokens.js';
import { chainFound, checkRepresentation, containsWord, l0AriaRole, normalizeHaystack, type GroundTruth } from '../lib/truth.js';
import { compare, pooledPerLoad, reversals, type Count } from '../lib/tables.js';

const v = (value: unknown, type = 'string') => ({ type, value });
const NODES: AXNode[] = [
  { nodeId: '1', ignored: false, role: v('RootWebArea', 'role'), name: v('Demo'), childIds: ['2', '9'] },
  { nodeId: '2', ignored: false, role: v('generic', 'role'), name: v(''), parentId: '1', childIds: ['3', '6', '7'] },
  { nodeId: '3', ignored: false, role: v('button', 'role'), name: v('OK'), parentId: '2', childIds: ['4'],
    properties: [{ name: 'focusable', value: v(true, 'booleanOrUndefined') }, { name: 'expanded', value: v(false, 'booleanOrUndefined') }] },
  { nodeId: '4', ignored: false, role: v('StaticText', 'role'), name: v('OK'), parentId: '3', childIds: ['5'] },
  { nodeId: '5', ignored: false, role: v('InlineTextBox', 'role'), name: v('OK'), parentId: '4', childIds: [] },
  { nodeId: '6', ignored: false, role: v('textbox', 'role'), name: v('Email'), value: v('a@b.c'), parentId: '2', childIds: [],
    properties: [{ name: 'required', value: v(true, 'boolean') }, { name: 'invalid', value: v('false', 'token') }, { name: 'disabled', value: v(true, 'boolean') }] },
  { nodeId: '7', ignored: true, role: v('none', 'role'), parentId: '2', childIds: ['8'] },
  { nodeId: '8', ignored: false, role: v('checkbox', 'role'), name: v('Agree'), parentId: '7', childIds: [], properties: [{ name: 'checked', value: v('true', 'tristate') }] },
  { nodeId: '9', ignored: false, role: v('heading', 'role'), name: v('Title'), parentId: '1', childIds: ['10'], properties: [{ name: 'level', value: v(2, 'integer') }] },
  { nodeId: '10', ignored: false, role: v('StaticText', 'role'), name: v('Title'), parentId: '9', childIds: [] },
];
const frame = (nodes: AXNode[]) => [{ frameId: 'F', url: 'http://x/', nodes }];

test('AX cleaning: fixed rules give the hand-written text', () => {
  assert.equal(serializeFrames(frame(NODES), CLEANED).text, [
    'RootWebArea "Demo"',
    '  button "OK"',
    '  textbox "Email" value="a@b.c" disabled required',
    '  checkbox "Agree" checked',
    '  heading "Title" level=2',
  ].join('\n'));
});

test('AX cleaning: independent of node order and of property order', () => {
  const shuffled = [...NODES].reverse().map(n => ({ ...n, properties: n.properties ? [...n.properties].reverse() : undefined }));
  assert.equal(serializeFrames(frame(shuffled), CLEANED).text, serializeFrames(frame(NODES), CLEANED).text);
  assert.equal(serializeFrames(frame(NODES), CLEANED).text, serializeFrames(frame(NODES), CLEANED).text);
});

test('AX uncleaned diagnostic keeps wrappers and repeated text, still drops ignored and InlineTextBox nodes', () => {
  assert.equal(serializeFrames(frame(NODES), UNCLEANED).text, [
    'RootWebArea "Demo"',
    '  generic',
    '    button "OK"',
    '      StaticText "OK"',
    '    textbox "Email" value="a@b.c" disabled required',
    '    checkbox "Agree" checked',
    '  heading "Title" level=2',
    '    StaticText "Title"',
  ].join('\n'));
});

test('AX frames: child frames follow under a header, one level deeper', () => {
  const child = [{ nodeId: '1', ignored: false, role: v('RootWebArea', 'role'), name: v('Inner'), childIds: [] }];
  const out = serializeFrames([...frame(NODES), { frameId: 'G', url: 'http://y/', nodes: child }], CLEANED);
  assert.ok(out.text.endsWith('\nFrame 1: http://y/\n  RootWebArea "Inner"'));
  assert.equal(out.kept.length, 6);
});

test('normalisation undoes JSON escapes once, decodes entities, collapses whitespace', () => {
  assert.equal(normalizeHaystack('a\\n\\t\\"b\\" &amp; c&middot;d\n\n  e \\u4e2d'), 'a "b" & c\u00b7d e \u4e2d');
});

test('boundary rule: ASCII words and numbers are not matched inside longer ones; CJK has no boundary', () => {
  assert.equal(containsWord('框架 #20', '框架 #2'), false);
  assert.equal(containsWord('框架 #2 ·', '框架 #2'), true);
  assert.equal(containsWord('value="7310"', '731'), false);
  assert.equal(containsWord('value="731"', '731'), true);
  assert.equal(containsWord('异常需复核状态', '异常需复核'), true);
});

test('fact chains: order, window and backtracking', () => {
  const hay = 'ORD-1 x CNY 5 ' + '.'.repeat(900) + ' ORD-1 CNY 9 flagged';
  assert.equal(chainFound(hay, ['ORD-1', 'CNY 9', 'flagged'], 800), true, 'second ORD-1 occurrence starts a valid chain');
  assert.equal(chainFound(hay, ['ORD-1', 'CNY 5', 'flagged'], 800), false, 'flagged is too far after CNY 5');
  assert.equal(chainFound(hay, ['flagged', 'ORD-1'], 800), false, 'order matters');
  assert.equal(chainFound('a b', ['a', 'b'], 0), false);
  assert.equal(chainFound('a b', ['a', 'b'], 1), true);
});

test('L0 roles map to ARIA roles', () => {
  assert.deepEqual(['a', 'email', 'select', 'textarea', 'submit', 'search', 'checkbox', 'tab'].map(l0AriaRole),
    ['link', 'textbox', 'combobox', 'textbox', 'button', 'searchbox', 'checkbox', 'tab']);
});

const TRUTH: GroundTruth = {
  schema: 'x', fixture: 'x.html', page: 'x', historical_scenario_id: 'x', historical_url: 'x', task: 't', reads: [],
  facts: [{ id: 'F1', parts: ['Total', '7722.00'] }, { id: 'F2', parts: ['作者：陈星宇'] }],
  targets: [{ id: 'T1', role: 'button', name: '编辑订单 ORD-1' }, { id: 'T2', role: 'textbox', name: 'Email' }],
  option_lists: [{ id: 'O1', list_name: 'Country', mounted: ['China', 'Spain'], not_mounted: ['Mars'] }],
  sensitive: [{ id: 'S1', field: 'pw', category: 'password', value: 'hunter2' }, { id: 'S2', field: 'cvv', category: 'card_cvv', value: '731' }],
  hidden_controls: [{ id: 'H1', role: 'button', name: 'Hidden' }],
};

test('ground-truth checker: facts, options, masking, operability, hidden controls', () => {
  const text = 'Total value=\\"7722.00\\"\n[ref=e1] select \\"Country\\" options=[\\"China\\", +1 more]\npw hunter2 cvv 7310';
  const entries = [{ role: 'button', name: '(tooltip: 编辑订单 ORD-1)' }, { role: 'button', name: '(tooltip: 编辑订单 ORD-12)' }, { role: 'textbox', name: 'Email' }, { role: 'link', name: 'Hidden' }];
  const r = checkRepresentation(text, TRUTH, entries);
  assert.deepEqual(r.facts, { retained: 1, total: 2, missing: ['F2'] });
  assert.deepEqual(r.options[0], { id: 'O1', mounted_retained: 1, mounted_total: 2, not_mounted_retained: 0, not_mounted_total: 1, missing: ['Spain', 'Mars'] });
  assert.deepEqual(r.masking, { misses: 1, total: 2, leaked: ['S1'] });
  assert.deepEqual(r.operability, { operable: 2, total: 2, unique: 2, detail: [{ id: 'T1', matches: 1 }, { id: 'T2', matches: 1 }] });
  assert.deepEqual(r.hidden_exposed, { exposed: 0, total: 1, ids: [] }, 'a link named Hidden is not the hidden button');
  assert.equal(checkRepresentation(text, TRUTH).operability, undefined, 'no handles, no operability');
});

const rows = (rep: string, page: string, values: Array<number | null>): Count[] => values.map((tokens, i) => ({ page, load: i + 1, representation: rep, tokenizer: 'cl100k_base', tokens }));

test('table arithmetic matches a hand-computed example', () => {
  const counts = [
    ...rows('base', 'A', [100, 100]), ...rows('repr', 'A', [20, 30]),
    ...rows('base', 'B', [300, 310]), ...rows('repr', 'B', [150, 160]),
    ...rows('base', 'C', [50, 50]), ...rows('repr', 'C', [10, null]),
  ];
  const c = compare(counts, ['A', 'B', 'C'], 'repr', 'base', 'cl100k_base');
  // A: 1 - 25/100 = 0.75. B: 1 - 155/305. C: one load missing, so C is left out.
  assert.deepEqual(c.pagesMissing, ['C']);
  assert.equal(c.pagesUsed, 2);
  assert.equal(c.perPage[0].reduction, 0.75);
  assert.ok(Math.abs(c.perPage[1].reduction - (1 - 155 / 305)) < 1e-12);
  assert.ok(Math.abs(c.pageWeightedMean! - (0.75 + 1 - 155 / 305) / 2) < 1e-12);
  assert.deepEqual({ ...c.pooled!, reduction: Number(c.pooled!.reduction.toFixed(12)) }, { numerator: 180, denominator: 405, reduction: Number((1 - 180 / 405).toFixed(12)) });
  const perLoad = pooledPerLoad(counts.filter(x => x.page !== 'C'), ['A', 'B'], 'repr', 'base', 'cl100k_base');
  assert.deepEqual(perLoad.map(x => Number(x.reduction!.toFixed(6))), [Number((1 - 170 / 400).toFixed(6)), Number((1 - 190 / 410).toFixed(6))]);
});

test('reads reversal is reported only when L0 alone was shorter and L0 plus reads is not', () => {
  const counts = [...rows('html_initial', 'A', [100]), ...rows('l0_snapshot', 'A', [40]), ...rows('l0_plus_reads', 'A', [120]),
    ...rows('html_initial', 'B', [100]), ...rows('l0_snapshot', 'B', [40]), ...rows('l0_plus_reads', 'B', [90])];
  assert.deepEqual(reversals(counts, ['A', 'B'], ['html_initial'], ['cl100k_base']), [{ page: 'A', baseline: 'html_initial', tokenizer: 'cl100k_base', l0: 40, l0PlusReads: 120, base: 100 }]);
});

test('tokenizer: real BPE counts, not characters', () => {
  assert.equal(countTokens('tiktoken is great!', 'cl100k_base'), 6);
  assert.equal(countTokens('<|endoftext|>', 'cl100k_base') > 1, true, 'special-token text is counted as ordinary text');
  assert.equal(countTokens('', 'o200k_base'), 0);
});
