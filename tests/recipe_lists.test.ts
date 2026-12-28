import assert from 'node:assert/strict';
import test from 'node:test';
import { listOf, validateInputs, type RecipeInputs } from '../src/core/plaza/recipe.js';

// #381: a list is typed the way people type one, whatever it comes through: a shell, two shells, a tool call, a page.
const inputs = {
  type: 'object', required: ['sites'], order: ['sites', 'links', 'limits', 'words'],
  properties: {
    sites: { type: 'array', title: 'Where to look', items: { type: 'string', enum: ['youtube.com', 'bilibili.com', 'news.google.com'] } },
    links: { type: 'array', title: 'Links', items: { type: 'string', format: 'url' } },
    limits: { type: 'array', title: 'Limits', items: { type: 'number' } }, words: { type: 'string', title: 'Words' }
  }
} as unknown as RecipeInputs;
const given = (values: Record<string, unknown>) => validateInputs(inputs, { sites: ['youtube.com'], ...values });
const refused = (values: Record<string, unknown>): string => { try { given(values); } catch (error) { return (error as Error).message; } throw new Error('it was taken'); };

test('#381 text for a list is taken apart at commas and line ends', () => {
  for (const said of ['bilibili.com, news.google.com', 'bilibili.com,news.google.com', 'bilibili.com\nnews.google.com', ' bilibili.com ,\r\n news.google.com, ', 'bilibili.com，news.google.com', '["bilibili.com","news.google.com"]'])
    assert.deepEqual(given({ sites: said }).sites, ['bilibili.com', 'news.google.com'], JSON.stringify(said));
  assert.deepEqual(given({ sites: 'youtube.com' }).sites, ['youtube.com']);
  assert.deepEqual(given({ limits: '3, 4.5' }).limits, [3, 4.5]);
  assert.equal(given({ words: 'rail, metro' }).words, 'rail, metro', 'text stays text');
});

test('#381 an address keeps the comma that is its own', () => {
  const one = 'https://www.163.com/v/a,b,c.html', two = 'https://shop.test/p/1?x=1,2';
  for (const said of [`${one}, ${two}`, `${one},${two}`, `${one}\n${two}`]) assert.deepEqual(given({ links: said }).links, [one, two], said);
  assert.deepEqual(listOf(one, true), [one]);
});

test('#381 a refusal says how a list is written, with entries that are allowed', () => {
  assert.match(refused({ sites: 7 }), /Where to look is a list, for example \["youtube\.com","bilibili\.com"\] or youtube\.com, bilibili\.com/);
  assert.match(refused({ sites: 'youtube.com, vimeo.com' }), /Where to look\[2\] is one of youtube\.com, bilibili\.com, news\.google\.com/);
  assert.match(refused({ limits: true }), /Limits is a list, for example \[1,2\] or 1, 2/);
  assert.match(refused({ sites: ' , ' }), /Where to look is required/);
});
