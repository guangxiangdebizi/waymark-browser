import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import type { Site } from './fixtures/perception.js';
import { waymarkHarness, type WaymarkHarness } from './fixtures/waymarkServer.js';

const WORK = '<body><h1 class="title">Bread at night</h1><p class="plays">4,711 plays</p><p>Baked by hand, in the oven of the village, with a crust that cracks.</p></body>';
const PAGES: Record<string, { html: string; status?: number }> = {
  '/work': { html: WORK },
  '/gone': { status: 404, html: '<body><h1>Nothing here</h1><p>The work was taken away by its author, or the address is wrong.</p></body>' },
  '/failed': { status: 500, html: '<body><h1>Oh dear</h1><p>Something went wrong on our side. Please come back a little later.</p></body>' },
  '/sign-in': { html: '<body><h1>Welcome back</h1><form><input name="user"><input type="password" name="word"><button>Sign in</button></form></body>' },
  '/new-look': { html: '<body><article><h2 class="headline">Bread at night</h2><p>Baked by hand, in the oven of the village, with a crust that cracks.</p><p>4,711 people have seen it so far, and most of them to its end.</p></article></body>' }
};
const site: Site = ({ url }) => PAGES[url.split('?')[0]] ?? { status: 404, html: '<body></body>' };
const FIELDS = { title: '.title', plays: '.plays' };

let h: WaymarkHarness;
before(async () => { h = await waymarkHarness(site, config => { config.browser.inputRules = undefined; }); });
after(async () => { await h.close(); });

test('#271: one read with fields tells a page that is gone, a sign-in and a new look apart', async () => {
  const agent = await h.agent('collector');
  const read = async (path: string, request: Record<string, unknown> = { fields: FIELDS }) => (await agent.call('read', { url: h.base + path, newTab: true, ...request })).data;
  const seen = async (path: string, request?: Record<string, unknown>) => { const { code, reason, outcome, httpStatus, url } = await read(path, request); return [code, reason, outcome, httpStatus, url]; };
  assert.equal((await read('/work')).items[0].values.title, 'Bread at night');

  assert.deepEqual(await seen('/gone'), ['LAYOUT_CHANGED', 'no_field', 'unavailable', 404, `${h.base}/gone`]);
  assert.deepEqual(await seen('/failed'), ['LAYOUT_CHANGED', 'no_field', 'content', 500, `${h.base}/failed`]);
  assert.deepEqual(await seen('/sign-in'), ['LAYOUT_CHANGED', 'no_field', 'login_wall', 200, `${h.base}/sign-in`]);
  assert.deepEqual(await seen('/new-look'), ['LAYOUT_CHANGED', 'no_field', 'content', 200, `${h.base}/new-look`]);
  assert.deepEqual(await seen('/gone', { each: 'li', fields: FIELDS }), ['LAYOUT_CHANGED', 'no_items', 'unavailable', 404, `${h.base}/gone`]);

  // What is said first is what the page is; advice about selectors only where they are to blame.
  assert.equal((await read('/gone')).error, 'The page answered 404. title, plays: in none of the 1 items. The selectors may well be right.');
  assert.match((await read('/sign-in')).error, /^The page asks for a sign-in \(a password field gates the page\)\. title, plays: in none of the 1 items\. The selectors may well be right\.$/);
  assert.equal((await read('/new-look')).error, 'title, plays: in none of the 1 items. The page is made differently, or the selector is wrong; optional: true accepts a field that may be missing everywhere.');

  // Nothing is missed where every field may be missing, but the status is told.
  const optional = Object.fromEntries(Object.entries(FIELDS).map(([name, selector]) => [name, { selector, optional: true }]));
  assert.deepEqual([(await read('/gone', { fields: optional })).httpStatus, (await read('/work', { fields: optional })).httpStatus], [404, undefined]);
});

test('#271: what was saved by name is not to be saved anew for a page that is gone', async () => {
  const agent = await h.agent('collector'), read = async (path: string, more: object) => (await agent.call('read', { url: h.base + path, newTab: true, as: 'work', ...more })).data;
  assert.equal((await read('/work', { fields: FIELDS })).saved.name, 'work');
  const gone = await read('/gone', {}), changed = await read('/new-look', {});
  assert.deepEqual([gone.httpStatus, gone.extraction.name, /Find the values again/.test(gone.error)], [404, 'work', false]);
  assert.match(changed.error, /Find the values again and read them with fields and as: "work"/);
});
