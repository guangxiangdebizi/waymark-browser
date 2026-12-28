import assert from 'node:assert/strict';
import test from 'node:test';
import { agoOf, atPath, countOf, fieldSchema, having, inUnit, placeAndUnit, priceOf, questionsOf, readAnswers, readObject } from '../src/core/plaza/values.js';

const NOW = Date.parse('2026-12-26T04:00:00Z');

test('numbers as sites write them', () => {
  const cases: Array<[unknown, number | undefined]> = [['1.2万', 12000], ['3.4K', 3400], ['1,234', 1234], ['12.345.678', 12345678], ['1,2 M', 1200000], ['1.5亿', 1.5e8], ['播放 23.4 万次', 234000], ['12 comments', 12], ['5 minutes', 5], ['2 b', 2e9], ['none', undefined], [77, 77], ['0', 0], ['4.7 千', 4700], ['1 234', 1234]];
  for (const [said, wanted] of cases) assert.equal(countOf(said), wanted, String(said));
  const prices: Array<[string, number | undefined]> = [['$1,299.00', 1299], ['1.299,00 €', 1299], ['¥399', 399], ['19.99 - 29.99', 19.99], ['399 元', 399], ['US$ 1,299', 1299], ['kr 1 299,50', 1299.5], ['free', undefined], ['1 299 kr', 1299], ['2 for 599', 2], ['0.0000123 BTC', 0.0000123], ['3 499 499 ₽', 3499499], ["CHF 1'299.50", 1299.5], ['0,99', 0.99]];
  for (const [said, wanted] of prices) assert.equal(priceOf(said), wanted, said);
  assert.deepEqual(['USD 12', '12 €', '$12', '12 元'].map(said => inUnit(said, 'currency')), ['USD', 'EUR', '$', 'CNY']);
  assert.deepEqual([inUnit('97%', 'share'), inUnit('0.97', 'share'), inUnit('4,6 von 5', 'number')], [0.97, 0.97, 4.6]);
});

test('times as sites write them', () => {
  assert.equal(inUnit(1766102400, 'unix s'), '2025-12-19T00:00:00.000Z');
  assert.equal(inUnit('2026-12-26 10:00', 'time +8'), '2026-12-26T02:00:00.000Z');
  assert.equal(inUnit('2026-12-26T10:00:00+0800', 'time'), '2026-12-26T02:00:00.000Z');
  assert.equal(inUnit('2026年12月6日', 'time +8'), '2026-12-05T16:00:00.000Z');
  assert.equal(inUnit('soon', 'time'), undefined);
  const ago: Array<[string, number]> = [['3 hours ago', 3 * 36e5], ['2 天前', 2 * 864e5], ['5分钟前', 5 * 6e4], ['昨天 12:30', 864e5], ['Streamed 1 month ago', 2592e6], ['4 个月前', 4 * 2592e6], ['刚刚', 0], ['2 weeks ago', 14 * 864e5]];
  for (const [said, before] of ago) assert.equal(agoOf(said, NOW), new Date(NOW - before).toISOString(), said);
  const to = (said: string) => readObject({ said }, { published: [{ path: 'said', match: '(\\d+ \\w+ ago)', unit: 'ago' }, 'said (ago)'] }, NOW);
  assert.deepEqual(['3y ago', '4 months ago', '2 weeks ago', '昨天', '5 hours ago', '2026-12-01'].map(said => to(said).publishedTo), ['year', 'month', 'day', 'day', undefined, undefined], 'and it is told how exact that is (#373)');
  assert.deepEqual(readAnswers({ 'published~1': '8 years ago' }, { published: [null as never, '.age (ago)'].filter(Boolean) as string[] }, {}, NOW), { published: null }, 'the answer of another way is not taken');
  assert.deepEqual(readAnswers({ published: '8 years ago' }, { published: '.age (ago)' }, {}, NOW), { published: new Date(NOW - 8 * 31_536e6).toISOString(), publishedTo: 'year' });
  assert.equal(inUnit('1871234567890123456', 'x id'), new Date(Number((1871234567890123456n >> 22n) + 1288834974657n)).toISOString());
  assert.match(String(inUnit('7452345678901234567', 'tiktok id')), /^202[4-6]-/);
});

test('paths into a site\'s data', () => {
  const data = { stat: { view: 5 }, 'webapp.user-detail': { userInfo: { name: 'n' } }, list: [{ type: 'follows', count: '3' }, { type: 'fans', count: '1.2万' }], title: { runs: [{ text: 'a' }, { text: 'b' }] } };
  assert.deepEqual(atPath(data, 'stat.view'), [5]);
  assert.deepEqual(atPath(data, '"webapp.user-detail".userInfo.name'), ['n']);
  assert.deepEqual(atPath(data, 'list[type=fans].count'), ['1.2万']);
  assert.deepEqual(atPath(data, 'list.0.type'), ['follows']);
  assert.deepEqual(atPath(data, 'list[].count'), ['3', '1.2万']);
  assert.deepEqual(atPath(data, 'list.count'), ['3', '1.2万'], 'a name asked of a list is asked of all in it');
  assert.deepEqual([{ offers: { price: 5 } }, { offers: [{ price: 5 }] }].map(shop => atPath(shop, 'offers.price')), [[5], [5]], 'one, or a list of one');
  assert.deepEqual(atPath(data, 'nothing.there'), []);
  const loop: Record<string, unknown> = { deep: { deeper: [{ id: 1, score: null }, { id: 2, score: 4, inner: { id: 3, score: 5 } }] } }; loop.self = loop;
  assert.deepEqual(having(loop, 'id,score').map(item => item.id), [2, 3], 'the outer ones first, and round in circles never');
});

test('fields of an object: the first way that gives something, cut and in its unit', () => {
  const row = { bvid: 'BV1x', stat: { view: 0 }, desc: '12 likes, 3 comments - nasa on December 24, 2026: Hello', reactions: { a: 2, b: 3 }, owner: { deep: { nick: 'N', fans: '1.2万' } }, words: [{ t: 'x' }, { t: 'y' }] };
  const fields = {
    id: 'bvid', url: { template: 'https://www.bilibili.com/video/{bvid}' }, views: ['play (count)', 'stat.view (count)'], likes: { path: 'desc', match: '^([\\d,.]+) likes?', unit: 'count' }, date: { path: 'desc', match: ' on ([^:]+):', unit: 'time' },
    all: { path: 'reactions[]', sum: true }, fans: { find: 'nick,fans', path: 'fans', unit: 'count' }, words: { path: 'words[].t', join: ' ' }, none: null, missing: 'not.there', broken: { template: 'https://x/{not}' }
  };
  for (const rule of Object.values(fields)) fieldSchema.parse(rule);
  assert.deepEqual(readObject(row, fields), { id: 'BV1x', url: 'https://www.bilibili.com/video/BV1x', views: 0, likes: 12, date: new Date(Date.parse('December 24, 2026')).toISOString(), all: 5, fans: 12000, words: 'x y', none: null, missing: null, broken: null });
  assert.throws(() => fieldSchema.parse({ path: 'a', select: 'b' }));
  assert.throws(() => fieldSchema.parse({ path: 'a', match: '(' }));
  // A unit nobody knows is a note of whoever wrote the pack.
  assert.deepEqual(readObject({ a: ' 5  l ' }, { one: fieldSchema.parse({ path: 'a', unit: 'litres' }), two: 'a (litres)' }), { one: '5 l', two: '5 l' });
});

test('fields of an element: one question for each way, and the answers read back', () => {
  const fields = { title: ['h3', '@title'], url: 'a:not(.ad)@href', likes: '.like (count)', all: { select: '.reaction', sum: true, unit: 'count' }, name: { page: 'title' as const, match: '^(.*) / X$' }, link: { template: 'https://t.me/{title}' } };
  for (const rule of Object.values(fields)) fieldSchema.parse(rule);
  assert.deepEqual(placeAndUnit('a:not(.ad)'), { place: 'a:not(.ad)' });
  assert.deepEqual(questionsOf(fields), { title: { selector: 'h3', optional: true }, 'title~1': { attr: 'title', optional: true }, url: { selector: 'a:not(.ad)', attr: 'href', optional: true }, likes: { selector: '.like', optional: true }, all: { selector: '.reaction', all: true, optional: true } });
  assert.deepEqual(readAnswers({ title: null, 'title~1': 'durov/12', url: 'https://x/1', likes: '3.4K', all: ['5', '1.2K'] }, fields, { title: 'NASA / X' }), { title: 'durov/12', url: 'https://x/1', likes: 3400, all: 1205, name: 'NASA', link: 'https://t.me/durov/12' });
});

test('#330 stock: the words shops use for other programs, and signs that are only there when a thing can be bought', () => {
  assert.deepEqual(['https://schema.org/InStock', 'http://schema.org/OutOfStock', 'in stock', 'preorder', 'Discontinued', 'Only 3 left'].map(said => inUnit(said, 'stock')), [true, false, true, true, false, undefined]);
  const fields = { available: ['#buy@id (true)', '#outOfStock@id (false)'] };
  assert.deepEqual([{ available: 'buy' }, { 'available~1': 'outOfStock' }, {}].map(answers => readAnswers(answers, fields).available), [true, false, null]);
});
