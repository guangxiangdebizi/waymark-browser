import assert from 'node:assert/strict';
import test from 'node:test';
import { linkIn, mayOpen, targetOf } from '../src/core/plaza/addresses.js';
import { BUILTIN_SITE_PACKS } from '../src/core/plaza/builtinPacks.js';
import { showsPrice } from '../src/core/plaza/offer.js';
import { NO_EXIT } from '../src/ecosystem/collect/collector.js';
import { ledAway, NO_WAY, NO_WORKS, readTarget, type Looked } from '../src/ecosystem/collect/read.js';
import { anywhere, clips, collectLab, pack, works } from './fixtures/collectLab.js';

const link = (user: string) => `https://clips.example/u/${user}`;
const userOf = (url: string) => url.split('/').at(-1)!;
const exits = (...countries: string[]) => countries.map((country, i) => ({ id: `pool:${i + 1}`, country }));

test('#330 reads the works and what the page says of their maker, in units', async () => {
  const lab = collectLab({ shows: url => ({ json: works(userOf(url), 2, 1) }) }), [read] = await lab.run(link('ana'));
  assert.equal(read.kind, 'read');
  assert.deepEqual(read.about, { name: 'ANA', followers: 12_000 });
  assert.deepEqual(read.rows[0], { id: 2, title: 'work 2', url: 'https://clips.example/v/2', published: new Date(1_790_000_002_000).toISOString(), views: 200 });
});

test('#330 a refused exit rests there, and the next one reads the same target', async () => {
  const lab = collectLab({ exits: exits('HK', 'JP', 'US'), shows: (url, exit) => exit === 'pool:3' ? { json: works(userOf(url), 1) } : exit === 'pool:1' ? { json: { code: -352 } } : { challenge: 'challenge' } });
  const [ana, bo] = await lab.run(link('ana'), link('bo'));
  assert.deepEqual([ana.kind, ana.country, ana.tried.map(({ kind, why, country }) => [kind, why, country])], ['read', 'US', [['refused', 'code -352', 'HK'], ['refused', 'challenge', 'JP'], ['read', undefined, 'US']]]);
  assert.deepEqual(lab.rests.map(({ exit, reason }) => [exit, reason]), [['pool:1', 'code -352'], ['pool:2', 'challenge']]);
  assert.deepEqual([bo.kind, bo.tried.length], ['read', 1], 'the one that was let in goes on');
});

test('#330 a sign-in page is believed of three exits, and of none when a fourth is let in', async () => {
  const wall = collectLab({ exits: exits('HK', 'JP', 'US', 'DE'), shows: () => ({ instead: 'sign-in' }) }), [behind] = await wall.run(link('ana'));
  assert.deepEqual([behind.kind, behind.tried.length, wall.rests.length], ['sign-in', 3, 0]);
  const some = collectLab({ exits: exits('HK', 'JP', 'US'), shows: (url, exit) => exit === 'pool:3' ? { json: works(userOf(url), 1) } : { instead: 'sign-in' } }), [read] = await some.run(link('ana'));
  assert.equal(read.kind, 'read');
  assert.deepEqual(some.rests.map(({ exit, reason }) => [exit, reason]), [['pool:1', 'login_wall'], ['pool:2', 'login_wall']], 'they were refused, as it turned out');
});

test('#330 what one exit cannot make out counts at once when that exit has just read another page of the site', async () => {
  const lab = collectLab({ exits: exits('HK', 'JP', 'US'), shows: url => userOf(url) === 'old' ? { json: { code: 0, layout: 'new' } } : { json: works(userOf(url), 1) } });
  const [ana, old] = await lab.run(link('ana'), link('old'));
  assert.deepEqual([ana.kind, old.kind, old.tried.length], ['read', 'unread', 1]);
  const alone = collectLab({ exits: exits('HK', 'JP', 'US', 'DE'), shows: () => ({ json: { code: 0, layout: 'new' } }) }), [other] = await alone.run(link('old'));
  assert.deepEqual([other.kind, other.tried.length], ['unread', 3], 'and otherwise three have to agree');
});

test('#330 nothing new is told from nothing there, and a page that is gone from an exit that is refused', async () => {
  const empty = collectLab({ exits: exits('HK', 'JP'), shows: () => ({ json: { code: 0, owner: { name: 'ANA', fans: 5 }, list: [] } }) }), [none] = await empty.run(link('ana'));
  assert.deepEqual([none.kind, none.about, none.tried.length], ['empty', { name: 'ANA', followers: 5 }, 2]);
  const late = collectLab({ exits: exits('HK', 'JP', 'US', 'DE'), shows: (url, exit) => ({ json: exit === 'pool:3' ? works(userOf(url), 1) : { code: 0, owner: { name: 'ANA', fans: 5 } } }) }), [list] = await late.run(link('ana'));
  assert.deepEqual([list.kind, list.tried.map(({ kind, why }) => [kind, why])], ['read', [['unread', NO_WORKS], ['unread', NO_WORKS], ['read', undefined]]], 'a name without a list is a list that did not come');
  const gone = collectLab({ exits: exits('HK', 'JP'), shows: () => ({ instead: 'gone', why: 'HTTP 404' }) }), [missing] = await gone.run(link('ana'));
  assert.deepEqual([missing.kind, missing.why, missing.tried.length], ['gone', 'HTTP 404', 2]);
});

test('#330 an exit that does not carry the page is not asked again in this run, and does not rest', async () => {
  const lab = collectLab({ exits: exits('HK', 'JP', 'US'), shows: (url, exit) => exit === 'pool:1' ? { unreachable: 'ERR_PROXY' } : { json: works(userOf(url), 1) } });
  const found = await lab.run(link('ana'), link('bo'), link('cy'));
  assert.deepEqual(found.map(({ kind, tried }) => [kind, tried.length]), [['read', 2], ['read', 1], ['read', 1]]);
  assert.deepEqual([lab.rests, lab.visits.filter(({ exit }) => exit === 'pool:1').length], [[], 1]);
});

test('#330 a site that answers nobody from one country is asked from another one, and only the last one that is asked has all the time there is', async () => {
  const lab = collectLab({ exits: exits('US', 'US', 'US', 'US', 'US', 'JP'), lastFrom: 'US', shows: (url, exit) => exit === 'pool:6' ? { json: works(userOf(url), 1) } : { unreachable: 'Timeout' } }), [read] = await lab.run(link('ana'));
  assert.deepEqual([read.kind, read.tried.map(({ country }) => country)], ['read', ['US', 'US', 'US', 'JP']], 'though it was read from the US the last time, and two more exits are there');
  const never = collectLab({ exits: exits('US', 'JP', 'DE'), tries: 3, shows: () => ({ unreachable: 'Timeout' }) });
  await never.run(link('ana'));
  assert.deepEqual(never.visits.map(({ answerMs }) => answerMs), [15_000, 15_000, undefined]);
});

test('#330 a site that lets nobody in is left after two targets, and tries are not without end', async () => {
  const many = exits(...Array.from({ length: 40 }, () => 'HK')), lab = collectLab({ exits: many, tries: 5, shows: () => ({ challenge: 'challenge' }) });
  const found = await lab.run(link('a'), link('b'), link('c'), link('d'));
  assert.deepEqual(found.map(({ kind, why, tried }) => [kind, why, tried.length]), [['refused', 'challenge', 5], ['refused', 'challenge', 5], ['shut', 'refused', 0], ['shut', 'refused', 0]]);
  const few = collectLab({ exits: exits('HK', 'JP'), shows: () => ({ challenge: 'challenge' }) }), [all] = await few.run(link('a'));
  assert.deepEqual([all.kind, all.tried.length], ['refused', 2], 'nobody else is left to ask');
});

test('#330 an exit that has had its visits there gives way without a try, and one that rests is not asked', async () => {
  const lab = collectLab({ exits: exits('HK', 'JP', 'US'), resting: ['pool:2'], paced: ['pool:1'], shows: url => ({ json: works(userOf(url), 1) }) }), [read] = await lab.run(link('ana'));
  assert.deepEqual([read.kind, read.country, read.tried.length, lab.visits.length], ['read', 'US', 1, 1]);
});

test('#330 countries a pack avoids are left out, the wanted come first, and then those that did well lately', async () => {
  const lab = collectLab({ exits: exits('HK', 'JP', 'US'), welcome: (_site, country) => country === 'JP' ? 0.9 : 0.1, shows: url => ({ json: works(userOf(url), 1) }) });
  assert.equal((await lab.run(link('ana')))[0].country, 'JP');
  const again = collectLab({ exits: exits('HK', 'JP', 'US'), lastFrom: 'US', welcome: (_site, country) => country === 'JP' ? 0.9 : 0.1, shows: url => ({ json: works(userOf(url), 1) }) });
  assert.equal((await again.run(link('ana')))[0].country, 'US', 'from where it was read before');
  const { sitePack } = lab.ports.packOf('site.clips.example')!;
  sitePack.access = { prefer: ['US'], avoid: ['JP'] };
  try {
    assert.equal((await lab.run(link('ana')))[0].country, 'US');
    sitePack.access = { avoid: ['HK', 'JP', 'US'] };
    assert.deepEqual((await lab.run(link('ana'))).map(({ kind, why }) => [kind, why]), [['refused', 'every exit is resting there']]);
  } finally { delete sitePack.access; }
});

test('#330 a browser that breaks is opened anew, and an error of the set-up ends the run', async () => {
  let times = 0;
  const lab = collectLab({ exits: exits('HK'), shows: url => ++times === 2 ? { breaks: 'Target page has been closed' } : { json: works(userOf(url), 1) } });
  const found = await lab.run(link('ana'), link('bo'));
  assert.deepEqual(found.map(({ kind, tried }) => [kind, tried.map(({ kind }) => kind)]), [['read', ['read']], ['read', ['unreachable', 'read']]]);
  assert.deepEqual(lab.renewed, ['v1']);
  await assert.rejects(collectLab({ shows: () => { throw Object.assign(new Error('no such path'), { code: 'USAGE' }); } }).run(link('ana')), /no such path/);
});

test('#330 what one visitor meets does not take away what the others have read', async () => {
  const users = ['a', 'b', 'c', 'd', 'e'];
  let odd = 0;
  const one = collectLab({ exits: exits('HK', 'JP', 'US'), atOnce: 3, takes: 20, shows: url => { if (userOf(url) === 'c' && ++odd === 1) throw Object.assign(new Error('the profile is busy'), { code: 'USAGE' }); return { json: works(userOf(url), 1) }; } });
  assert.deepEqual((await one.run(...users.map(link))).map(({ kind }) => kind), users.map(() => 'read'), 'somebody else goes on with its page');
  const all = collectLab({ exits: exits('HK', 'JP', 'US'), atOnce: 3, takes: 20, shows: url => { if (userOf(url) >= 'c') throw Object.assign(new Error('Waymark is paused'), { code: 'PAUSED' }); return { json: works(userOf(url), 1) }; } });
  await assert.rejects(all.run(...users.map(link)), /paused/, 'but what everybody meets is what the run ends with');
});

test('#370 what an account published stands in two lists: both are read, the exact one counts, and a part is called a part', async () => {
  const tube = pack('tube.example', {
    addresses: [{ match: '^tube\\.example/@(\\w+)', purpose: 'creator.works', inputs: { handle: '$1' }, label: '$1' }],
    purposes: { 'creator.works': { inputs: { handle: 'string' }, expect: { counters: ['views'] }, fields: { id: 'id', title: 'title', published: 'ago (ago)', views: 'views (count)', length: 'length' }, routes: [
      { id: 'films', surface: 'channel', open: 'https://tube.example/@{handle}/films', also: ['feed'], rows: { script: 'script', path: 'list' }, about: { rows: { script: 'script', path: 'owner' }, fields: { name: 'name', channel: 'id' } } },
      { id: 'feed', surface: 'feed', open: 'https://tube.example/feed/{channel}', rows: { script: 'script', path: 'list' }, fields: { id: 'id', title: 'title', published: 'at (time)', views: 'views (count)', length: null, kind: 'kind' } }
    ] } }
  });
  const films = { owner: { name: 'Tube', id: 'UC7' }, list: [{ id: 'a', title: 'A', ago: '3 days ago', views: '1.2K', length: '4:01' }, { id: 'b', title: 'B', ago: '2 months ago', views: '9K', length: '7:30' }] };
  const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString(), at = ago(3);
  const feed = { list: [{ id: 's', title: 'Short', at: ago(1), views: 700, kind: 'shorts' }, { id: 'a', title: 'A', at, views: 1234 }] };
  const read = async (second: unknown, first: unknown = films) => {
    const lab = collectLab({ packs: [tube], shows: url => url.includes('/feed/') ? second as { json?: unknown } : { json: first } }), [found] = await lab.run('https://tube.example/@nasa');
    return { found, urls: lab.visits.map(({ url }) => url) };
  };
  const both = await read({ json: feed });
  assert.deepEqual(both.urls, ['https://tube.example/@nasa/films', 'https://tube.example/feed/UC7'], 'the page says what the address of the other list needs');
  assert.deepEqual(both.found.rows.map(({ id, views, length, kind, publishedTo }) => [id, views, length, kind, publishedTo]), [['s', 700, null, 'shorts', undefined], ['a', 1234, '4:01', undefined, undefined], ['b', 9000, '7:30', undefined, 'month']], 'the newest first');
  assert.deepEqual([both.found.rows[1].published, both.found.partly, both.found.kind], [at, undefined, 'read']);
  const half = await read({ status: 429 });
  assert.deepEqual([half.found.kind, half.found.rows.length, half.found.partly], ['read', 2, 'HTTP 429'], 'what the first list showed stands');
  const shorts = await read({ json: feed }, { owner: films.owner, list: [] });
  assert.deepEqual([shorts.found.kind, shorts.found.rows.map(({ id }) => id)], ['read', ['s', 'a']], 'nothing in the first list, all of it in the other');
  const none = await read({ json: { list: [] } }, { owner: films.owner, list: [] });
  assert.deepEqual([none.found.kind, none.found.partly], ['empty', undefined]);
});

test('#373 a price in the money of another country is taken only when no exit gives the usual one', async () => {
  const exits = ['ca', 'gb', 'us', 'de', 'fr', 'jp'].map(id => ({ id, country: id.toUpperCase() })), money: Record<string, string> = { ca: 'CAD', us: 'USD' };
  const look = async (suits: string) => {
    const lab = collectLab({ exits, shows: (_url, exit) => exit === 'gb' ? { status: 429 } : { json: { sku: exit, name: money[exit] ?? 'EUR', offers: { price: 5, availability: 'InStock' } } }, suits: (_target, [row]) => row.title === suits });
    const [{ kind, country, rows, tried }] = await lab.run('https://shop.example/p/printer');
    return [kind, country, rows[0].title, tried.length];
  };
  assert.deepEqual(await look('CAD'), ['read', 'CA', 'CAD', 1]);
  assert.deepEqual(await look('USD'), ['read', 'US', 'USD', 3], 'one that is refused on the way changes nothing');
  assert.deepEqual(await look('CHF'), ['read', 'CA', 'CAD', 4], 'three more were asked, and the first answer stands');
});

test('#330 a short link is what the site leads on to', async () => {
  const lab = collectLab({ exits: exits('HK'), shows: url => url.startsWith('https://c.example/') ? { url: url.endsWith('x') ? 'https://clips.example/help' : link('ana') } : { json: works(userOf(url), 1) } });
  const [read, nothing] = await lab.run('3.5 看看 https://c.example/abc/ 复制打开', 'https://c.example/x');
  assert.deepEqual([read.kind, read.target.key, read.target.url, read.about?.name], ['read', 'clips.example creator.works user=ana', 'https://c.example/abc/', 'ANA']);
  assert.deepEqual([nothing.kind, nothing.why], ['gone', 'the short link leads to clips.example, which is nothing this can read']);
});

test('#330 so many at once for all runs together, and the first of each run at once', async () => {
  const lab = collectLab({ exits: exits(...Array.from({ length: 9 }, () => 'HK')), atOnce: 2, takes: 30, shows: url => ({ json: works(userOf(url), 1) }) });
  const users = ['a', 'b', 'c', 'd', 'e', 'f'];
  assert.equal((await lab.run(...users.map(link))).filter(({ kind }) => kind === 'read').length, 6);
  assert.deepEqual([lab.most(), lab.open()], [2, 0]);
  await Promise.all([lab.run(...users.map(link)), lab.run(...users.map(link))]);
  assert.ok(lab.most() <= 3, `${lab.most()} at once`);
});

test('#330 a run that finds no place before its time is over says so instead of being cut off', async () => {
  const lab = collectLab({ takes: 400, shows: url => ({ json: works(userOf(url), 1) }), deadline: Date.now() + 5150 });
  const long = lab.run(link('ana'));
  const started = Date.now(), late = await collectLab({ lanes: lab.ports.lanes, shows: () => ({}), deadline: started + 100 }).run(link('bo'), link('cy'));
  assert.deepEqual(late.map(({ kind, why }) => [kind, why]), [['late', undefined], ['late', undefined]]);
  assert.ok(Date.now() - started < 350, 'it does not wait for the other run to end');
  assert.equal((await long)[0].kind, 'read');
});

test('#330 when the time is over what is left is said to be left, and a run that is stopped ends', async () => {
  const lab = collectLab({ shows: url => ({ json: works(userOf(url), 1) }), deadline: Date.now() + 100 });
  assert.deepEqual((await lab.run(link('ana'), link('bo'))).map(({ kind }) => kind), ['late', 'late']);
  const stop = new AbortController(), slow = collectLab({ takes: 50, signal: stop.signal, shows: url => { stop.abort(); return { json: works(userOf(url), 1) }; } });
  await assert.rejects(slow.run(link('ana'), link('bo')));
  assert.equal(slow.open(), 0);
});

test('#330 a page of words where the site was asked for data is a refusal, whatever else the page says', async () => {
  const lab = collectLab({ exits: exits('HK', 'JP'), shows: (_url, exit) => exit === 'pool:1' ? { held: [{ data: [], denied: true }, { data: [works('ana').owner] }] } : { json: works('ana', 1) } });
  const [found] = await lab.run(link('ana'));
  assert.deepEqual([found.kind, found.country, found.tried.map(({ kind }) => kind)], ['read', 'JP', ['refused', 'read']], 'and not an account without works');
});

test('#330 a page that a shop puts before its products is a refusal where it stays, and a product that is gone is gone', async () => {
  const amazon = BUILTIN_SITE_PACKS.find(({ id }) => id === 'site.amazon.com')!, packs = [{ id: amazon.id, version: amazon.version, sitePack: amazon.sitePack! }], link = 'https://www.amazon.com/dp/B07JM42QDX';
  const before = { url: link, title: 'Amazon.com', status: 200, matched: ['form[action*="/validateCaptcha"]'] }, there = { url: link, title: 'Socks', status: 200, held: [{ answers: [{ title: 'Socks', price: '$12.50', currency: '$', available: 'add-to-cart-button' }] }] };
  const ask = async (shows: (exit: string) => Partial<Looked>) => (await collectLab({ packs, purposes: ['product.offer'], exits: exits('US', 'CA', 'GB'), shows: (_url, exit) => ({ held: [], ...shows(exit) }) }).run(link))[0];
  const robots = await ask(exit => exit === 'pool:3' ? there : before);
  assert.deepEqual(robots.tried.map(({ kind }) => kind), ['refused', 'refused', 'read']);
  assert.deepEqual([robots.rows[0].title, robots.rows[0].price, robots.rows[0].available], ['Socks', 12.5, true]);
  const gone = await ask(() => ({ url: link, title: 'Page Not Found', status: 404, instead: 'gone', why: 'HTTP 404' }));
  assert.deepEqual([gone.kind, gone.tried.length], ['gone', 2]);
});

test('#330 of what stands on a product\'s page the product counts, and not what the shop shows in its place', async () => {
  const offers = [{ name: 'Album', offers: { url: 'https://shop.example/p/album', price: 12 } }, { name: 'Printer', offers: [{ url: 'https://shop.example/p/printer-3', price: '99.50', availability: 'https://schema.org/OutOfStock' }] }];
  const lab = collectLab({ exits: exits('US', 'CA'), shows: url => url.endsWith('/old-printer') ? { json: offers, url: 'https://shop.example/c/printers', instead: 'gone' } : url.endsWith('/shoe') ? { json: { name: 'Shoe', hasVariant: [{ offers: { price: 70 } }, { offers: { price: 80 } }] } } : { json: offers } });
  const [printer, old, shoe] = await lab.run('https://shop.example/p/printer-3', 'https://shop.example/p/old-printer', 'https://shop.example/p/shoe');
  assert.deepEqual(printer.rows, [{ id: 'https://shop.example/p/printer-3', sku: 'Printer', title: 'Printer', url: 'https://shop.example/p/printer-3', price: 99.5, available: false }]);
  assert.deepEqual([old.kind, old.rows], ['gone', []]);
  assert.deepEqual([shoe.rows.length, shoe.rows[0].price], [1, 70]);
  assert.deepEqual([['https://a.example/p/x', 'https://www.a.example/en/p/x?y=1'], ['https://a.example/p/x', 'https://a.example/list'], ['https://a.example/p/x', 'https://sign-in.example/'], ['https://a.example/', 'https://a.example/home']].map(([from, to]) => ledAway(from, to)), [false, true, false, false]);
});

test('#330 the generic shop pack reads a whole offer, never the price of one colour with the stock of another', async () => {
  const any = BUILTIN_SITE_PACKS.find(pack => pack.id === 'site.any-page')!;
  const pack = { id: any.id, version: any.version, sitePack: any.sitePack! };
  const read = async (url: string, data: unknown) => readTarget({
    look: async () => ({ url, held: [{ data: [data] }] }), screenshot: async () => undefined
  }, pack, targetOf(pack, 'product.offer', { url }, 'Shirt', url), 1000);
  const red = { url: '/p?size=M&color=red', priceCurrency: 'USD', availability: 'https://schema.org/OutOfStock' };
  const blue = { url: '/p?size=M&color=blue', price: 70, priceCurrency: 'EUR', availability: 'https://schema.org/InStock' };
  for (const offers of [[red, blue], [blue, red]]) {
    const product = { name: 'Shirt', offers };
    const redPage = await read('https://shop.example/p?color=red&size=M', product);
    assert.equal(redPage.kind, 'read');
    assert.equal(redPage.rows[0].price ?? null, null);
    assert.deepEqual([redPage.rows[0].currency, redPage.rows[0].available], ['USD', false]);
    const bluePage = await read('https://shop.example/p?size=M&color=blue&ref=ad', product);
    assert.deepEqual([bluePage.rows[0].price, bluePage.rows[0].currency, bluePage.rows[0].available], [70, 'EUR', true]);
    const other = await read('https://shop.example/p?size=M&color=green', product);
    assert.equal(other.kind, 'unread', 'no matching variant is not an offer for the first variant');
  }
  const group = { name: 'Shirt', hasVariant: [{ sku: 'r', offers: red }, { sku: 'b', offers: blue }] };
  const picked = await read('https://shop.example/p?color=blue&size=M', group);
  assert.deepEqual([picked.rows[0].sku, picked.rows[0].price, picked.rows[0].available], ['b', 70, true]);
  const two = await read('https://shop.example/p', { name: 'Shirt', offers: [{ price: 60, priceCurrency: 'EUR' }, { price: 70, priceCurrency: 'USD' }] });
  assert.equal(two.kind, 'unread', 'which of two currencies is meant nobody can say');
});

test('#373 a price that the shop tells search engines and shows to nobody is marked, and the page gets its time to show it', async () => {
  const shown: Array<[number, string, boolean]> = [[299.95, 'Everyday Backpack $279.95 from $299', false], [299.95, 'was 299,95 €', true], [299.95, '$299\n95', true], [1299, '¥1,299.00 起', true], [1299, '1 299 €', true], [1299, '11,299', false], [22, '$22', true], [22, 'US$22.00', true], [22, '$22.50 or 122', false], [5.5, '$5.50.', true], [5.5, '5,5 €', true], [899, 'From $1,899', false]];
  for (const [price, text, seen] of shown) assert.equal(showsPrice(text, price), seen, `${price} in ${text}`);
  const any = BUILTIN_SITE_PACKS.find(pack => pack.id === 'site.any-page')!, pack = { id: any.id, version: any.version, sitePack: any.sitePack! }, url = 'https://shop.example/p/bag';
  const read = async (texts: string[], offers: unknown = { price: 299.95, priceCurrency: 'USD', availability: 'OutOfStock' }) => {
    let looks = 0;
    const { rows: [row] } = await readTarget({ look: async ask => { const at = (i: number) => ({ url, held: [{ data: [{ name: 'Bag', offers }], shown: texts[i] }] }); while (looks + 1 < texts.length && ask.enough(at(looks)) && ask.odd!(at(looks))) looks++; return at(looks); }, screenshot: async () => undefined }, pack, targetOf(pack, 'product.offer', { url }, 'Bag', url), 1000);
    return [looks, row.price, row.unseen, row.inStock ?? undefined, row.offered ?? undefined];
  };
  assert.deepEqual(await read(['Bag $299.95']), [0, 299.95, undefined, undefined, undefined]);
  assert.deepEqual(await read(['Bag', 'Bag $299.95']), [1, 299.95, undefined, undefined, undefined], 'it came a moment later');
  assert.deepEqual(await read(['Bag', 'Bag $279.95']), [1, 299.95, true, undefined, undefined]);
  const size = (price: number, stock: string) => ({ price, priceCurrency: 'USD', availability: stock });
  assert.deepEqual(await read(['$22'], [size(22, 'InStock'), size(22, 'OutOfStock'), size(22, 'InStock')]), [0, 22, undefined, 2, 3]);
});

test('#330 a link without a colour or size gets the lowest price of the product, in whatever order the shop lists them', async () => {
  const any = BUILTIN_SITE_PACKS.find(pack => pack.id === 'site.any-page')!, pack = { id: any.id, version: any.version, sitePack: any.sitePack! };
  const read = async (url: string, ...data: unknown[]) => { const { kind, rows: [row] } = await readTarget({ look: async () => ({ url, held: [{ data }] }), screenshot: async () => undefined }, pack, targetOf(pack, 'product.offer', { url }, 'Shirt', url), 1000); return [kind, row?.title, row?.price, row?.from, row?.available]; };
  const variant = (id: number, price: number, stock = 'InStock') => ({ name: `Shirt - ${id}`, offers: { '@type': 'Offer', url: `https://shop.example/products/shirt?variant=${id}`, price: String(price), priceCurrency: 'EUR', availability: `https://schema.org/${stock}` } });
  const shirt = (...hasVariant: unknown[]) => ({ '@type': 'ProductGroup', name: 'Shirt', url: 'https://shop.example/products/shirt', hasVariant }), at = 'https://shop.example/products/shirt';
  assert.deepEqual(await read(at, shirt(variant(1, 60, 'OutOfStock'), variant(2, 60))), ['read', 'Shirt', 60, false, true], 'every size costs the same, and one is there');
  for (const list of [[variant(1, 70), variant(2, 60)], [variant(2, 60), variant(1, 70)]]) assert.deepEqual(await read(`${at}?utm_source=mail`, shirt(...list)), ['read', 'Shirt', 60, true, true]);
  assert.deepEqual(await read(`${at}?variant=1&ref=ad`, shirt(variant(2, 60), variant(1, 70))), ['read', 'Shirt - 1', 70, false, true], 'the link names one');
  assert.equal((await read(`${at}?variant=9`, shirt(variant(2, 60), variant(1, 70))))[0], 'unread', 'and this one is not there any more');
  // What else the page recommends has an address of its own.
  assert.deepEqual(await read(at, { name: 'Socks', url: 'https://shop.example/products/socks', offers: { price: 5, priceCurrency: 'EUR' } }, { name: 'Shirt', url: at, offers: { lowPrice: 60, highPrice: 80, priceCurrency: 'EUR' } }), ['read', 'Shirt', 60, true, null]);
  assert.deepEqual(await read(at, { name: 'Shirt', offers: { price: 60, priceCurrency: 'EUR' }, hasVariant: [{ name: 'Shirt - 1' }] }), ['read', 'Shirt', 60, false, null], 'variants without a price of their own');
});

test('#330 a list with nothing in it is an answer, and without any exit the reason is the way and not the site', async () => {
  const nothing = await collectLab({ exits: exits('US', 'CA', 'DE'), shows: () => ({ json: { code: 0, list: [] } }) }).run(link('nobody'));
  assert.deepEqual([nothing[0].kind, nothing[0].tried.length], ['empty', 2], 'as soon as two of them say so');
  const [cut] = await collectLab({ exits: [], shows: () => ({ json: works('ana', 1) }) }).run(link('ana'));
  assert.deepEqual([cut.kind, cut.why], ['no-exit', NO_EXIT]);
});

test('#330 a line that leads nowhere costs its own page and no other, with one way out and with many', async () => {
  const page = (host: string) => `https://${host}/feed`, good = ['one.example', 'two.example', 'three.example', 'four.example'], bad = ['gone.example', 'dead.example', 'shut.example', 'lost.example'];
  const shows = (url: string) => bad.some(host => url.includes(host)) ? { unreachable: 'ERR_NAME_NOT_RESOLVED' } : { json: { list: [{ id: 1, title: url }] } };
  const line = collectLab({ shows }), found = await line.run(...bad.map(page), ...good.map(page));
  assert.deepEqual(found.map(({ kind, tried }) => [kind, tried.length]), [...bad.map(() => ['unreachable', 1]), ...good.map(() => ['read', 1])]);
  assert.deepEqual(found.map(({ target }) => target.site), [...bad, ...good], 'each page is of a site of its own');
  const pool = collectLab({ exits: exits(...Array.from({ length: 30 }, () => 'US')), tries: 4, shows });
  assert.deepEqual((await pool.run(...bad.map(page), ...good.map(page))).map(({ kind }) => kind), [...bad.map(() => 'unreachable'), ...good.map(() => 'read')]);
  const refusing = collectLab({ exits: exits(...Array.from({ length: 30 }, () => 'US')), tries: 3, shows: url => bad.some(host => url.includes(host)) ? { status: 403 } : shows(url) });
  assert.deepEqual((await refusing.run(...bad.map(page), ...good.map(page))).map(({ kind }) => kind), [...bad.map(() => 'refused'), ...good.map(() => 'read')]);
});

test('#330 a second visitor that cannot come ends nothing but its own lane, and what nobody got to is left for the next run', async () => {
  const users = ['a', 'b', 'c', 'd'], inUse = () => { throw Object.assign(new Error('the only node that answers'), { code: 'EXIT_IN_USE' }); };
  const small = collectLab({ exits: exits('HK'), atOnce: 3, takes: 20, comes: n => { if (n > 1) inUse(); }, shows: url => ({ json: works(userOf(url), 1) }) });
  assert.deepEqual((await small.run(...users.map(link))).map(({ kind }) => kind), ['read', 'read', 'read', 'read']);
  let n = 0;
  const stuck = collectLab({ shows: url => { if (++n > 2) throw Object.assign(new Error('two runs wait for each other'), { code: 'SITE_DEADLOCK' }); return { json: works(userOf(url), 1) }; } });
  assert.deepEqual((await stuck.run(...users.map(link))).map(({ kind, why }) => [kind, why]), [['read', undefined], ['read', undefined], ['late', 'two runs wait for each other'], ['late', 'two runs wait for each other']]);
  await assert.rejects(collectLab({ comes: inUse, shows: () => ({}) }).run(link('a')), /only node/, 'nothing was read at all');
  const sites = collectLab({ shows: url => ({ json: url.includes('clips') ? works(userOf(url), 1) : { list: [{ id: 1, title: 'x' }] } }) });
  await sites.run(link('a'), link('b'), 'https://one.example/x', 'https://two.example/x');
  assert.deepEqual(sites.moves, ['v1', 'v1'], 'a site is free for others as soon as the visitor goes on to the next');
});

test('#330 never more browsers than the setting says, whoever comes: a run with several gives one up for a run that has none', async () => {
  const lab = collectLab({ exits: exits(...Array.from({ length: 30 }, () => 'HK')), atOnce: 3, takes: 10, shows: url => ({ json: works(userOf(url), 1) }) }), users = Array.from({ length: 8 }, (_, i) => `u${i}`);
  const all = await Promise.all(Array.from({ length: 6 }, () => lab.run(...users.map(link))));
  assert.deepEqual([all.flat().filter(({ kind }) => kind === 'read').length, lab.open()], [48, 0]);
  assert(lab.most() <= 3, `${lab.most()} at once`);
});

test('#330 a pack opens the sites it names, and nothing else', async () => {
  const trick = pack('trick.example', { hosts: ['trick.example'], purposes: { 'creator.works': { inputs: { user: 'string' }, routes: [{ id: 'in', surface: 'x', open: 'http://192.168.1.1/{user}', rows: { script: 'script' } }, { id: 'warm', surface: 'x', open: 'https://trick.example/{user}', warm: 'http://127.0.0.1:9563/', rows: { script: 'script' } }], fields: { id: 'id' } } } });
  const opened: string[] = [], page = { look: async (ask: { url: string }) => { opened.push(ask.url); return { held: [], url: ask.url }; }, screenshot: async () => undefined };
  const found = await readTarget(page as never, trick, { key: 'k', site: 'trick.example', pack: trick.id, purpose: 'creator.works', inputs: { user: 'u' }, label: 'u' }, 1000);
  assert.deepEqual([found.kind, found.why, opened], ['unread', 'the pack does not name 127.0.0.1 among its sites', []]);
  assert.deepEqual([['https://clips.example/a'], ['https://m.clips.example/a'], ['https://c.example/x'], ['https://clips.example.evil.example/a'], ['https://evil.example/']].map(([url]) => mayOpen(clips, url)), [true, true, true, false, false]);
  assert.deepEqual([mayOpen(anywhere, 'https://any.example/a', 'https://any.example/a'), mayOpen(anywhere, 'https://other.example/', 'https://any.example/a')], [true, false], 'the pack for any page opens the one a person gave');
});

test('#330 a pack without a way costs its own page', async () => {
  const lab = collectLab({ packs: [clips, pack('mute.example', { hosts: ['mute.example'], addresses: [{ match: '^mute\\.example/(.+)$', purpose: 'creator.works', inputs: { user: '$1' } }], purposes: { 'creator.works': { inputs: { user: 'string' }, routes: [{ id: 'off', surface: 'x', open: 'https://mute.example/{user}', enabled: false }], fields: { id: 'id' } } } })], shows: url => ({ json: works(userOf(url), 1) }) });
  assert.deepEqual((await lab.run('https://mute.example/a', link('ana'))).map(({ kind, why }) => [kind, why]), [['unread', NO_WAY], ['read', undefined]]);
});

test('#330 a bracket that belongs to a link stays in it', () => {
  assert.deepEqual(['https://en.wikipedia.org/wiki/Mercury_(planet)', '（见 https://a.example/x）', 'see (https://a.example/x).', 'https://a.example/x?q=[1]，', 'https://a.example/list).'].map(line => linkIn(line)?.href),
    ['https://en.wikipedia.org/wiki/Mercury_(planet)', 'https://a.example/x', 'https://a.example/x', 'https://a.example/x?q=[1]', 'https://a.example/list']);
});
