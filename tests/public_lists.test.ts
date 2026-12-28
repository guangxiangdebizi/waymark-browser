import assert from 'node:assert/strict';
import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { listedFeeds, feedOfPage } from '../src/browser/network/feedIndex.js';
import { networkSettings } from '../src/core/networkSettings.js';
import { distinctNodes, parseFeed, parseSubscription } from '../src/browser/network/subscriptions.js';
import { clash, poolLab, waitFor, type Served } from './fixtures/poolLab.js';

const OWN = 'https://provider.example/sub?token=t1', PAGE = 'https://nodes.example/feed';
const file = (day: number, end = 'yaml') => `https://files.nodes.example/202612/12${day}x${day * 7}.${end}`;
const post = (day: number) => `<item><title>12-${day}</title><link>https://nodes.example/${day}.html</link><content:encoded><![CDATA[<p>v2ray <a href="${file(day, 'txt')}">${file(day, 'txt')}</a><br>clash ${file(day)}</p>]]></content:encoded></item>`;
const rss = (...days: number[]) => `<?xml version="1.0"?><rss><channel><link>https://nodes.example</link>${days.map(post).join('')}</channel></rss>`;

test('#320 a node the core will not have is left out, the others serve, and the next round starts nothing over', async () => {
  const s = await poolLab({ subscriptions: [OWN], nodes: ['http://u:p@mine.example:1#Mine'] }, [['p', 'auto']], {
    web: { [OWN]: clash('A|a.example', 'Bad one|b.example|cipher: nope', 'C|c.example', 'Bad two|d.example|cipher: nope') }, refuses: proxy => proxy.cipher === 'nope'
  });
  try {
    await s.pool.endpoint('p');
    assert.equal(s.pool.status().state, 'running');
    assert.deepEqual(s.pool.nodes().map(node => node.name), ['Mine', 'A', 'C']);
    assert.deepEqual(s.log.filter(event => event.action === 'network.node_refused').map(event => event.detail), [{ nodes: 2, subscription: 1 }]);
    assert.ok(!JSON.stringify(s.log).includes('b.example'), 'the ledger names no host');
    const loads = s.loads();
    await s.pool.start();
    assert.equal(s.loads(), loads, 'nothing to load again');
    assert.equal(s.log.filter(event => event.action === 'network.node_refused').length, 1, 'said once');
  } finally { await s.done(); }
});

test('#321 a list for everybody serves profiles without sign-ins, and an account never', async () => {
  const web: Record<string, string> = { [OWN]: clash('Paid|paid.example'), [PAGE]: clash('US free|free.example') };
  let paid: number | undefined = 300;
  const s = await poolLab({ subscriptions: [OWN], publicLists: [{ url: PAGE }] }, [['account', 'auto'], ['anon-1', 'auto']], { web, delays: name => name === 'Paid' ? paid : 20 });
  try {
    await Promise.all([s.pool.endpoint('account'), s.pool.endpoint('anon-1')]);
    assert.equal(s.at('account'), 'Paid', 'although the other is faster');
    assert.match(s.at('anon-1'), /^US free #[0-9a-f]{4}$/);
    paid = undefined;
    await s.pool.start();
    assert.equal(s.at('account'), 'Paid', 'its own node, although it does not answer now');
    assert.equal(await s.pool.reroute('account', 'auto', true), undefined, 'a rotation finds nothing for it');
    const free = s.at('anon-1');
    assert.equal(await s.pool.reroute('account', free), undefined, 'nor by name');
    assert.equal(s.pool.has(free), false);
    assert.equal(s.pool.has(free, true), true);
    delete web[OWN];
    await s.set({ publicLists: [{ url: PAGE }] });
    assert.equal(s.at('account'), 'REJECT', 'closed rather than through somebody else\'s node');
    s.pool.setRoute('anon-2', 'public');
    await assert.rejects(s.pool.endpoint('anon-2'), { code: 'EXIT_IN_USE' });
    await s.set({ publicLists: [{ url: PAGE }], maxProfilesPerExit: 2, sharingPurpose: 'Check public node eligibility with two visitors' });
    await s.pool.endpoint('anon-2');
    assert.equal(s.at('anon-2'), free);
    s.pool.setRoute('second', 'public');
    await s.pool.endpoint('second');
    assert.equal(s.at('second'), 'REJECT', 'asking for a public node does not make an account one that may have it');
  } finally { await s.done(); }
});

test('#321 an older Waymark finds nothing of public lists where it looks for subscriptions, and its cache has none of their nodes', async () => {
  const settings = networkSettings({ subscriptions: [OWN], publicLists: [{ url: PAGE, latest: 3 }, PAGE, { url: 'https://other.example/list.txt' }] });
  assert.deepEqual(settings.subscriptions, [OWN]);
  assert.deepEqual(settings.publicLists, [{ url: PAGE }, { url: 'https://other.example/list.txt' }], 'one address is one list');
  assert.throws(() => networkSettings({ publicLists: [{ url: 'ssh://secret.example/x' }] }), error => /publicLists\[0\]\.url/.test(String(error)) && !String(error).includes('secret.example'));
  assert.throws(() => networkSettings({ publicLists: [{ url: PAGE, latest: 0 }] }), /latest/);
});

test('#322 a page that names a new list every day is followed; what stays the same is not sent twice', async () => {
  const web: Record<string, Served | undefined> = {
    [PAGE]: rss(26, 25), [file(26)]: { body: clash('US(nodes.example) (1)|a.example', 'US(nodes.example) (2)|b.example', 'JP(nodes.example)|c.example', 'DE(nodes.example)|d.example', 'DE(nodes.example) (2)|e.example'), etag: '"26"' },
    [file(26, 'txt')]: ['US|a', '巴西|f', 'JP|c', 'DE|d', 'DE|e'].map(item => { const [name, host] = item.split('|'); return `http://${host}.example:80#${name}(nodes.example)`; }).join('\n'),
    [file(25)]: { body: clash('US|old.example', 'Germany|a.example'), etag: '"25"' }
  };
  const s = await poolLab({ publicLists: [{ url: PAGE }] }, [['anon-1', 'auto']], { web });
  try {
    await s.pool.endpoint('anon-1');
    const names = s.pool.nodes().map(node => node.name.replace(/[0-9a-f]{4}$/, ''));
    assert.deepEqual(names, ['US #', '巴西 #', 'JP #', 'DE #', 'DE #', 'US #', 'US #'], 'each server once, without the advertising, in the order of the page');
    assert.deepEqual(s.pool.nodes().map(node => node.region), ['US', 'BR', 'JP', 'DE', 'DE', 'US', 'US']);
    assert.equal(s.pool.listsOf(PAGE), 3, 'one of the four could not be read');
    assert.equal(s.pool.nodes()[0].publicList, 1);
    const id = s.pool.nodes().find(node => node.usedBy.includes('anon-1'))!.id;
    // The next day: another post, the oldest one gone, and yesterday's first server under another name.
    web[PAGE] = rss(27, 26); web[file(27)] = clash('NL(nodes.example)|new.example', 'France(nodes.example)|a.example'); web[file(25)] = undefined;
    s.asked.length = 0;
    await s.set({ publicLists: [{ url: PAGE }] });
    await s.settled();
    assert.deepEqual(s.asked.filter(({ url }) => url === file(26)), [{ url: file(26), tag: '"26"', status: 304 }]);
    assert.ok(!s.asked.some(({ url }) => url === file(25)));
    assert.equal(s.pool.nodes().find(node => node.usedBy.includes('anon-1'))?.id, id, 'the same server is the same node, and the profile stays on it');
    // The site is away: what was read stays.
    web[PAGE] = undefined;
    const before = s.pool.nodes().length;
    await s.set({ publicLists: [{ url: PAGE }] });
    assert.equal(s.pool.nodes().length, before);
    assert.ok(s.log.some(event => event.action === 'network.subscription_failed' && event.detail.publicList === 1));
  } finally { await s.done(); }
});

test('#322 only addresses on the internet are followed, and only what looks like a list', () => {
  const text = `<a href="/today/list.txt">x</a> <a href="https://nodes.example/robots.txt">r</a> http://192.168.1.1/admin.txt http://127.0.0.1:9563/api.yaml http://router.lan/x.txt
    https://user:pw@evil.example/a.txt https://cdn.example/logo.png https://cdn.example/a.yaml?x=1&amp;y=2, https://nodes.example/post.html`;
  assert.deepEqual(listedFeeds(text, 'https://nodes.example/'), ['https://nodes.example/today/list.txt', 'https://cdn.example/a.yaml?x=1&y=2']);
  assert.deepEqual(listedFeeds('get https://api.example/v1/client/subscribe?token=x or https://github.com/a/ClashSomething/releases', 'https://t.example/'), ['https://api.example/v1/client/subscribe?token=x'], 'no file: what is called a subscription');
  assert.equal(feedOfPage('<link rel="stylesheet" href="/a.css"><link rel="alternate" type="application/rss+xml" title="x" href="/feed?a=1&amp;b=2">', 'https://nodes.example/'), 'https://nodes.example/feed?a=1&b=2');
  assert.equal(feedOfPage('<link rel="alternate" type="application/rss+xml" href="http://10.0.0.1/feed">', 'https://nodes.example/'), undefined);
});

test('#322 a site\'s front page is enough: its feed is found, also where it has moved to', async () => {
  const front = 'https://nodes.example/', mirror = 'https://mirror.example/a.yaml';
  const site = { [front]: '<html><a href="/26.html">12-26</a></html>', 'https://nodes.example/feed': { moved: '/feed/' }, 'https://nodes.example/feed/': rss(26), [mirror]: clash('A|a.example') };
  /** What comes of a site whose list of today has moved there. */
  const read = async (moved: string, address = front) => {
    const s = await poolLab({}, [], { web: { ...site, [file(26)]: { moved } } });
    try { return { found: await (address === front ? s.pool.readPublic({ url: front }) : s.pool.readFeed(address)).catch(() => undefined), asked: s.asked.map(({ url }) => url) }; } finally { await s.done(); }
  };
  const { found } = await read(mirror);
  assert.deepEqual([found?.nodes.map(node => node.name), found?.lists], [['A'], 1]);
  const inside = await read('http://192.168.0.1/a.yaml');
  assert.deepEqual([inside.found, inside.asked.some(url => url.includes('192.168'))], [undefined, false], 'a redirect leads nowhere inside');
  assert.equal((await read(file(26))).found, undefined, 'round and round');
  assert.equal((await read(mirror, file(26))).found, undefined, 'the address of a subscription is a key and goes nowhere else');
});

test('#322 #335 after a restart the nodes of yesterday serve at once, and folders of runs that ended by force are gone', async () => {
  const kept: { cache?: string; lists?: string } = {}, caches = { cache: { read: () => kept.cache, write: (text: string) => { kept.cache = text; } }, lists: { read: () => kept.lists, write: (text: string) => { kept.lists = text; } } };
  const web: Record<string, Served> = { [OWN]: clash('Paid|paid.example'), [PAGE]: rss(26), [file(26)]: clash('A|a.example', 'B|b.example') }, settings = { subscriptions: [OWN], publicLists: [{ url: PAGE }] };
  const first = await poolLab(settings, [['anon-1', 'public']], { web, caches });
  await first.pool.endpoint('anon-1');
  assert.ok(kept.cache?.includes('paid.example') && !kept.cache.includes('a.example'), 'apart from each other: an older Waymark reads only the first');
  assert.ok(kept.lists?.includes('a.example') && !kept.lists.includes('paid.example'));
  await first.done(true);
  await mkdir(join(first.dir, 'run-abc123')); await mkdir(join(first.dir, 'v1.2.3'));
  web[file(26)] = clash('A|a.example', 'C|c.example');
  const s = await poolLab(settings, [['anon-1', 'public']], { web, caches, dir: first.dir, slow: 400 });
  try {
    const started = Date.now();
    await s.pool.endpoint('anon-1');
    assert.ok(Date.now() - started < 1100, `${Date.now() - started} ms: page, list and subscription take 400 ms each, and only the last is waited for`);
    assert.match(s.at('anon-1'), /^[AB] #/);
    await waitFor(() => s.pool.nodes().some(node => node.name.startsWith('C #')), 'the list of today');
    assert.deepEqual((await readdir(s.dir)).filter(name => !/^run-(?!abc123)/.test(name)).sort(), ['assignments.json', 'v1.2.3']);
  } finally { await s.done(); }
});

test('#359 after a start with a bad line the nodes of yesterday stay beside what came, and the rest is asked for again soon', async t => {
  const web: Record<string, Served | undefined> = { [PAGE]: rss(27, 26, 25), [file(27)]: clash('US|a.example'), [file(26)]: clash('JP|b.example'), [file(25)]: clash('DE|c.example') };
  let kept = '';
  const caches = { lists: { read: () => kept || undefined, write: (nodes: string) => { kept = nodes; } } };
  const start = () => poolLab({ publicLists: [{ url: PAGE }] }, [['anon-1', 'auto']], { web, caches, times: { retryMs: 20, healthMs: 20 } });
  const regions = (s: Awaited<ReturnType<typeof start>>) => s.pool.nodes().map(node => node.region).sort();
  const first = await start();
  try { await first.pool.endpoint('anon-1'); await first.settled(); assert.deepEqual(regions(first), ['DE', 'JP', 'US']); } finally { await first.done(); }

  // Two of the three do not answer; the third has another node today.
  web[file(27)] = clash('FR|new.example'); web[file(26)] = { error: 503 }; web[file(25)] = { error: 503 };
  const second = await start();
  try {
    await second.pool.endpoint('anon-1');
    await second.settled();
    assert.deepEqual([regions(second), second.pool.listsOf(PAGE)], [['DE', 'FR', 'JP', 'US'], 1], 'nobody knows yet which of the old ones are gone');
    web[file(26)] = clash('JP|b.example'); web[file(25)] = clash('DE|c.example');
    await waitFor(() => second.pool.listsOf(PAGE) === 3, 'the other two are read when they are back');
    await second.settled();
    assert.deepEqual(regions(second), ['DE', 'FR', 'JP'], 'and what no list has any more goes');
  } finally { await second.done(); }

  // A file that is not there is not waited for, and one that never comes is not waited for longer than an interval.
  web[file(26)] = undefined; web[file(25)] = undefined;
  const third = await start();
  try {
    await third.pool.endpoint('anon-1');
    await third.settled();
    assert.deepEqual(regions(third), ['FR'], 'HTTP 404');
    const now = Date.now();
    web[file(28)] = { error: 503 }; web[PAGE] = rss(28, 27);
    await third.set({ publicLists: [{ url: PAGE }] });
    await third.settled();
    web[file(27)] = clash('NL|other.example');
    await third.set({ publicLists: [{ url: PAGE }] });
    await third.settled();
    assert.deepEqual(regions(third), ['FR', 'NL']);
    t.mock.method(Date, 'now', () => now + 61 * 60_000);
    await third.set({ publicLists: [{ url: PAGE }] });
    await third.settled();
    assert.deepEqual(regions(third), ['NL']);
  } finally { await third.done(); }
});

test('#322 a name on the page that leads into the own network is not followed', async () => {
  const s = await poolLab({ publicLists: [{ url: PAGE }] }, [['anon-1', 'auto']], { web: { [PAGE]: rss(26), [file(26)]: clash('A|a.example') } });
  try {
    (s.pool as unknown as { feeds: { resolve: unknown } }).feeds.resolve = async () => [{ address: '192.168.1.1' }];
    await assert.rejects(s.pool.readPublic({ url: PAGE }));
    assert.deepEqual(s.asked.map(({ url }) => url), [PAGE]);
  } finally { await s.done(); }
});

test('#323 a region is where nodes leave, and two profiles get two addresses', async () => {
  const leaves: Record<string, { ip: string; country: string }> = { 'US 1': { ip: '198.51.100.1', country: 'DE' }, 'US 2': { ip: '198.51.100.2', country: 'US' }, 'JP 1': { ip: '198.51.100.2', country: 'US' }, 'SG 1': { ip: '198.51.100.4', country: 'SG' } };
  const delays: Record<string, number> = { 'US 1': 10, 'JP 1': 20, 'US 2': 30, 'SG 1': 40 };
  const s = await poolLab({ subscriptions: [OWN] }, [['account', 'region:US']], { web: { [OWN]: clash('US 1|a.example', 'US 2|b.example', 'JP 1|c.example', 'SG 1|d.example') }, delays: name => delays[name], leaves: name => leaves[name] });
  try {
    await s.pool.endpoint('account');
    assert.equal(s.at('account'), 'US 1', 'nothing is measured yet, so the name counts');
    await s.settled();
    assert.equal(s.at('account'), 'US 1', 'an account stays, wherever its node turns out to be');
    s.pool.setRoute('anon-1', 'region:US');
    await s.pool.endpoint('anon-1');
    assert.equal(s.at('anon-1'), 'JP 1', 'the fastest of those that do leave there, whatever they are called');
    assert.deepEqual(s.pool.nodes().map(({ name, region, label, measured }) => [name, region, label, measured]), [['US 1', 'DE', 'US', true], ['US 2', 'US', undefined, true], ['JP 1', 'US', 'JP', true], ['SG 1', 'SG', undefined, true]]);
    s.pool.setRoute('anon-2', 'auto');
    await s.pool.endpoint('anon-2');
    assert.equal(s.at('anon-2'), 'SG 1', 'US 2 is faster and leaves from the address anon-1 has');
    const kept = JSON.stringify(s.memory());
    assert.ok(!kept.includes('198.51.100'), 'no address on the disk');
    s.checked.length = 0;
    const again = await poolLab({ subscriptions: [OWN] }, [['anon-1', 'region:US']], { web: { [OWN]: clash('US 1|a.example', 'US 2|b.example', 'JP 1|c.example', 'SG 1|d.example') }, delays: name => delays[name], memory: s.memory() });
    try { await again.pool.endpoint('anon-1'); assert.equal(again.at('anon-1'), 'JP 1', 'known from the start after a restart'); } finally { await again.done(); }
  } finally { await s.done(); }
});

test('#323 without sign-ins a profile follows what was measured; an address counts for a day', async () => {
  const s = await poolLab({ subscriptions: [OWN] }, [['anon-1', 'region:US']], { web: { [OWN]: clash('US 1|a.example', 'JP 1|c.example') }, delays: name => name === 'US 1' ? 10 : 20, leaves: name => name === 'US 1' ? { ip: '198.51.100.1', country: 'DE' } : { ip: '198.51.100.2', country: 'US' } });
  try {
    await s.pool.endpoint('anon-1');
    assert.equal(s.at('anon-1'), 'US 1');
    await s.settled();
    assert.equal(s.at('anon-1'), 'JP 1', 'a region means the region');
    const [first] = s.pool.nodes(), seen = s.book.node(first.id)!;
    assert.ok(Date.now() - seen.at < 5000);
    s.book.noteNodes([{ node: first.id, ip: '198.51.100.1' }]);
    assert.equal(s.book.node(first.id)?.country, 'DE', 'an answer without a country takes nothing away');
    s.book.noteNodes([{ node: first.id, ip: '198.51.100.9' }]);
    assert.equal(s.book.node(first.id)?.country, undefined, 'another address is another place');
    s.book.noteNodes([{ node: 'node-new', ip: '198.51.100.3', country: 'FR' }], Date.now() + 31 * 86_400_000);
    assert.equal(s.book.node(first.id), undefined, 'nodes that nobody has seen for a month are forgotten');
  } finally { await s.done(); }
});

test('#325 the first page does not wait for the last of many nodes', async () => {
  const names = Array.from({ length: 200 }, (_, i) => `N${i}`), dead = (name: string) => Number(name.slice(1)) % 2 === 1;
  const s = await poolLab({ subscriptions: [OWN] }, [['p', 'auto']], { web: { [OWN]: clash(...names.map((name, i) => `${name}|n${i}.example`)) }, delays: name => dead(name) ? undefined : 50 + Number(name.slice(1)), takes: name => dead(name) ? 400 : 5 });
  try {
    const started = Date.now();
    await s.pool.endpoint('p');
    assert.ok(Date.now() - started < 2500, `waited ${Date.now() - started} ms; all nodes take over 3 s`);
    assert.ok(s.checked.length < 100);
    assert.match(s.at('p'), /^N\d*[02468]$/);
    const first = s.at('p');
    await s.settled();
    assert.equal(s.checked.length >= 200, true, 'the rest is checked behind it');
    assert.equal(s.at('p'), first, 'and does not move it');
  } finally { await s.done(); }
});

test('#326 when its node is gone, auto is any node for a profile without sign-ins, and stays closed for an account', async () => {
  const web = { [OWN]: clash('A|a.example', 'B|b.example') };
  const s = await poolLab({ subscriptions: [OWN] }, [['anon-1', 'auto'], ['account', 'auto']], { web });
  try {
    await Promise.all([s.pool.endpoint('anon-1'), s.pool.endpoint('account')]);
    web[OWN] = clash('C|c.example', 'D|d.example');
    await s.set({ subscriptions: [OWN] });
    await s.seated();
    assert.match(s.at('anon-1'), /^[CD]$/);
    assert.equal(s.at('account'), 'REJECT');
  } finally { await s.done(); }
});

test('#330 a visitor without sign-ins goes on through another exit; an account never does', async t => {
  const leaves: Record<string, { ip: string; country: string }> = { 'US 1': { ip: '198.51.100.1', country: 'US' }, 'US 2': { ip: '198.51.100.1', country: 'US' }, 'HK 1': { ip: '198.51.100.3', country: 'HK' }, 'JP 1': { ip: '198.51.100.4', country: 'JP' }, 'DE 1': { ip: '198.51.100.5', country: 'DE' } };
  const delays: Record<string, number | undefined> = { 'US 1': 10, 'US 2': 20, 'HK 1': 30, 'JP 1': 40, 'DE 1': 50 };
  const s = await poolLab({ subscriptions: [OWN] }, [['anon-1', 'auto'], ['account', 'JP 1']], { web: { [OWN]: clash('US 1|a.example', 'US 2|b.example', 'HK 1|c.example', 'JP 1|d.example', 'DE 1|e.example') }, delays: name => delays[name], leaves: name => leaves[name] });
  try {
    await Promise.all([s.pool.endpoint('anon-1'), s.pool.endpoint('account')]);
    await s.settled();
    assert.deepEqual([s.at('anon-1'), s.at('account')], ['US 1', 'JP 1']);
    const seen: Array<string | undefined> = [];
    assert.equal((await s.pool.move('anon-1', ({ country }) => { seen.push(country); return 0; }))?.country, 'HK', 'US 2 is faster, and is the address it has');
    assert.deepEqual(seen, ['HK', 'JP', 'DE']);
    assert.equal((await s.pool.move('anon-1', ({ country }) => country === 'DE' ? 1 : 0))?.country, 'DE', 'what is worth more goes before what is faster');
    assert.equal(await s.pool.move('anon-1', ({ country }) => country === 'JP' ? 0 : undefined), undefined, 'the account leaves there');
    assert.equal(await s.pool.move('account', () => 0), undefined);
    assert.deepEqual([s.at('anon-1'), s.at('account')], ['DE 1', 'JP 1'], 'and both are where they were');
    delays['US 1'] = delays['US 2'] = undefined;
    const now = Date.now();
    t.mock.method(Date, 'now', () => now + 6 * 60_000);
    assert.equal((await s.pool.move('anon-1', () => 0))?.country, 'HK', 'the fastest of an old check are asked again, and answer no more');
    await s.pool.start();
    assert.equal(s.at('anon-1'), 'HK 1', 'the next round leaves it there');
  } finally { await s.done(); }
});

test('#330 another exit is found just after a start, when most nodes were not asked yet, and while the lists bring others', async t => {
  const list = (letter: string) => clash(...Array.from({ length: 12 }, (_v, i) => `${letter}${i}|${letter.toLowerCase()}${i}.example`)), web = { [OWN]: list('N') };
  const s = await poolLab({ subscriptions: [OWN] }, [['anon-1', 'auto']], { web, delays: () => 20, takes: name => Number(name.slice(1)) < 5 ? 1 : 400 });
  try {
    await s.pool.endpoint('anon-1');
    const nameOf = (id: string) => s.pool.nodes().find(node => node.id === id)?.name ?? '';
    assert.ok(s.pool.nodes().some(({ delay }) => delay === undefined), 'the check goes on behind it');
    const moved = await s.pool.move('anon-1', ({ node }) => Number(nameOf(node).slice(1)) >= 5 ? 0 : undefined);
    assert.ok(moved && Number(s.at('anon-1').slice(1)) >= 5, s.at('anon-1'));
    await s.settled();
    const now = Date.now();
    t.mock.method(Date, 'now', () => now + 6 * 60_000);
    web[OWN] = list('M');
    const [other] = await Promise.all([s.pool.move('anon-1', ({ node }) => Number(nameOf(node).slice(1)) >= 5 ? 1 : 0), s.set({ subscriptions: [OWN] })]);
    assert.ok(other, 'it is given one either way');
    await s.settled();
    assert.match(s.at('anon-1'), /^M/, 'and is on one of the new list when that is read');
  } finally { await s.done(); }
});

test('#331 pages that open while the pool starts leave an account on the node it had', async () => {
  const web = { [OWN]: clash('US A|a.example', 'US B|b.example', 'JP A|c.example') };
  const first = await poolLab({ subscriptions: [OWN] }, [['account', 'auto']], { web, delays: name => name === 'US A' ? 10 : 90 });
  await first.pool.endpoint('account');
  assert.equal(first.at('account'), 'US A');
  await first.done(true);
  const s = await poolLab({ subscriptions: [OWN] }, [['account', 'auto']], { web, dir: first.dir, delays: name => name === 'US A' ? 900 : 10, takes: name => name === 'US A' ? 250 : 5 });
  try {
    const opening = [s.pool.endpoint('account')];
    await waitFor(() => s.checked.length > 0, 'the check begins');
    opening.push(s.pool.endpoint('account'), s.pool.endpoint('account'));
    await Promise.all(opening);
    assert.equal(s.at('account'), 'US A');
    assert.ok(!s.log.some(event => event.action === 'network.node_changed'));
  } finally { await s.done(); }
});

test('#324 share links of every kind, as v2rayN writes them', () => {
  const vmess = Buffer.from(JSON.stringify({ ps: 'VM', add: 'vm.example', port: '8443', id: 'u', net: 'ws', tls: 'tls', host: 'h.example', path: '/x', fp: 'chrome', scy: '' })).toString('base64');
  const links = [
    `vmess://${vmess}`,
    'vless://u@x.example:443?security=tls&type=xhttp&path=%2Fconnect&host=h.example&mode=packet-up&alpn=h2,http/1.1&fp=chrome&sni=s.example#XH',
    'vless://u@r.example:443?security=reality&type=tcp&pbk=key&sid=ab&fp=firefox&sni=s.example#RE',
    'vless://u@g.example:443?security=reality&type=grpc&serviceName=svc&pbk=key#GR',
    'vless://u@up.example:443?security=tls&type=httpupgrade&path=%2Fu&host=h.example#UP',
    'wireguard://cHJpdmF0ZQ%3D%3D@203.0.113.7:2408?publickey=cHVibGlj&address=172.16.0.2/32,2606:4700::1/128&mtu=1280&reserved=1,2,3#WG',
    `socks://${Buffer.from('me:pw:x').toString('base64')}@203.0.113.8:1080#SO`, 'socks5://me:pw@203.0.113.9:1080#S5',
    'tuic://uuid:pw@t.example:443?congestion_control=bbr&alpn=h3&sni=s.example#TU', 'anytls://pw@a.example:443?sni=s.example#AN', 'unknown://x@y:1#no', 'vmess://not-base64'
  ];
  const nodes = parseSubscription(Buffer.from(links.join('\n')).toString('base64')), by = (name: string) => nodes.find(node => node.name === name)!.proxy;
  assert.equal(nodes.length, 10);
  assert.deepEqual([by('VM')['ws-opts'], by('VM')['client-fingerprint'], by('VM').cipher], [{ path: '/x', headers: { Host: 'h.example' } }, 'chrome', 'auto']);
  assert.deepEqual([by('XH').network, by('XH')['xhttp-opts'], by('XH').alpn, by('XH')['client-fingerprint']], ['xhttp', { path: '/connect', host: 'h.example', mode: 'packet-up' }, ['h2', 'http/1.1'], 'chrome']);
  assert.deepEqual(by('RE')['reality-opts'], { 'public-key': 'key', 'short-id': 'ab' });
  assert.deepEqual(by('GR')['grpc-opts'], { 'grpc-service-name': 'svc' });
  assert.deepEqual([by('UP').network, by('UP')['ws-opts']], ['ws', { path: '/u', headers: { Host: 'h.example' }, 'v2ray-http-upgrade': true }]);
  const { name: _name, ...wg } = by('WG');
  assert.deepEqual(wg, { type: 'wireguard', server: '203.0.113.7', port: 2408, 'private-key': 'cHJpdmF0ZQ==', 'public-key': 'cHVibGlj', ip: '172.16.0.2', ipv6: '2606:4700::1', udp: true, reserved: [1, 2, 3], mtu: 1280 });
  assert.deepEqual([by('SO').username, by('SO').password, by('S5').password], ['me', 'pw:x', 'pw']);
  assert.deepEqual([by('TU')['congestion-controller'], by('AN').password], ['bbr', 'pw']);
});

test('names give a country without a flag, and what every name has in brackets is left out only where it says nothing', () => {
  const region = (name: string) => parseSubscription(clash(`${name}|a.example`))[0].region;
  assert.deepEqual(['US美国 03', '巴西', 'DE德国-1', '印度尼西亚 2', 'South Korea 1', 'Frankfurt 2', '🇺🇲 x', 'IPLC 03', 'Premium'].map(region), ['US', 'BR', 'DE', 'ID', 'KR', 'DE', 'US', undefined, undefined]);
  const few = parseFeed(clash('A (fast)|a.example', 'B (fast)|b.example'), {}, true).nodes;
  assert.deepEqual(few.map(node => node.name), ['A (fast)', 'B (fast)']);
  const shared = (name: string, host: string) => ({ ...parseSubscription(clash(`${name}|${host}`))[0], shared: true as const });
  const nodes = distinctNodes([shared('US', 'a.example'), shared('US', 'b.example'), shared('JP', 'a.example')]);
  assert.equal(nodes.length, 2);
  assert.notEqual(nodes[0].name, nodes[1].name);
});
