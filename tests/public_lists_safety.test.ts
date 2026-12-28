import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { feedOfPage, listedFeeds } from '../src/browser/network/feedIndex.js';
import { withoutIntruders } from '../src/browser/network/outside.js';
import { connectionOf, nodeOf, parseFeed, parseSubscription, type PoolNode } from '../src/browser/network/subscriptions.js';
import { clash, poolLab, type PoolLab } from './fixtures/poolLab.js';

// A list for everybody is written by anybody. What it says must not lead into the person's network, nor put words into a
// request, nor take the person's own nodes down with it, nor keep the program busy (#320, #321, #322).

const OWN = 'https://provider.example/sub?token=t1', LIST = 'https://nodes.example/list.yaml';
type Proxy = Record<string, unknown>;
const list = (...proxies: Proxy[]) => JSON.stringify({ proxies: proxies.map((proxy, i) => ({ name: `N${i}`, type: 'http', server: `n${i}.example`, port: 80, ...proxy })) });
const serversOf = (s: { config: () => { proxies?: Proxy[] } }) => (s.config().proxies ?? []).map(proxy => proxy.server);
const both = { subscriptions: [OWN], publicLists: [{ url: LIST }] };

test('#321 no node of a public list leads into this computer or its network, however the address is written', async () => {
  const inside = ['127.0.0.1', '127.1', '0x7f000001', '2130706433', '10.0.0.1', '192.168.1.1', '172.16.3.4', '100.64.0.1', '169.254.169.254', '0.0.0.0', '::1', '[::1]', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '64:ff9b::7f00:1',
    'localhost', 'router', 'nas.local', 'printer.lan', 'box.home.arpa', 'vault.internal', 'x.localhost', 'NAS.LOCAL', 'nas.local.'];
  const web = { [OWN]: clash('Mine|10.0.0.9', 'Paid|paid.example'), [LIST]: list(...inside.map(server => ({ server })), { server: '203.0.113.7' }, { server: 'free.example' }, { server: '2606:4700::7' },
    { type: 'tuic', server: 'tuic.example', ip: '127.0.0.1', uuid: 'u', password: 'p' }, { type: 'vless', server: 'back.example', uuid: 'u', network: 'xhttp', 'xhttp-opts': { path: '/', 'download-settings': { server: '192.168.1.1', port: 80 } } }) };
  const s = await poolLab(both, [['account', 'auto'], ['anon-1', 'public']], { web });
  try {
    await Promise.all([s.pool.endpoint('account'), s.pool.endpoint('anon-1')]);
    assert.deepEqual(serversOf(s), ['10.0.0.9', 'paid.example', '203.0.113.7', 'free.example', '2606:4700::7'], 'the person\'s own may be in their network');
    const alone = await poolLab({}, [], { web: { [LIST]: list({ server: '127.0.0.1' }, { server: 'router' }) } });
    try { await assert.rejects(alone.pool.readPublic({ url: LIST }), /No supported nodes/); } finally { await alone.done(); }
  } finally { await s.done(); }
});

test('#321 names of public nodes are looked up by the core with a filter for the own network, and those of the person\'s nodes without', async () => {
  const web: PoolLab['web'] = { [OWN]: clash('Paid|Paid.example', 'Number|198.51.100.4'), [LIST]: clash('Free|free.example', 'Same server|paid.example') };
  const s = await poolLab(both, [['account', 'auto'], ['anon-1', 'public']], { web });
  try {
    await Promise.all([s.pool.endpoint('account'), s.pool.endpoint('anon-1')]);
    const { dns } = s.config() as { dns?: Record<string, unknown> };
    const filter = dns?.['fallback-filter'] as { ipcidr: string[] };
    assert.deepEqual([dns?.nameserver, dns?.fallback, dns?.['fallback-lazy-query'], dns?.['use-system-hosts']], [['system'], ['rcode://name_error'], true, false]);
    for (const range of ['127.0.0.0/8', '10.0.0.0/8', '192.168.0.0/16', '169.254.0.0/16', '100.64.0.0/10', '::1/128', 'fc00::/7', '64:ff9b::7f00:0/104']) assert.ok(filter.ipcidr.includes(range), range);
    assert.deepEqual(dns?.['nameserver-policy'], { 'paid.example': ['system'] }, 'a private address behind the person\'s own name is their business');
    assert.deepEqual(serversOf(s), ['Paid.example', '198.51.100.4', 'free.example'], 'and nobody else has a say in how that name is looked up');
    await s.set({ subscriptions: [OWN] });
    assert.equal(s.config().dns, undefined, 'without public nodes the core looks names up as it always did');
  } finally { await s.done(); }
});

test('#321 no list writes its own words into the head of a request, not even the person\'s own', () => {
  const method = 'GET / HTTP/1.1\r\nHost: 192.168.1.1\r\nX: ', tcp = { network: 'http', type: 'vmess', uuid: 'u', cipher: 'auto' };
  const taken = (more: Proxy) => parseSubscription(list(more, {})).map(node => node.name);
  for (const bad of [{ ...tcp, 'http-opts': { method } }, { ...tcp, 'http-opts': { method: 'GET /admin' } }, { ...tcp, 'http-opts': { method: ['GET'] } }, { ...tcp, 'http-opts': { path: ['/a\r\nb'] } }, { ...tcp, 'http-opts': { headers: { Host: ['a\nb'] } } }, { ...tcp, 'http-opts': { headers: { 'X\r\nY': ['a'] } } },
    { ...tcp, network: 'ws', 'ws-opts': { path: '/\r\nX: y' } }, { ...tcp, network: 'ws', 'ws-opts': { headers: { Host: 'a\r\nX: y' } } }, { ...tcp, network: 'h2', 'h2-opts': { host: ['a\0b'] } }, { ...tcp, network: 'xhttp', 'xhttp-opts': { 'uplink-http-method': 'PUT x' } }]) {
    assert.deepEqual(taken(bad), ['N1'], JSON.stringify(bad));
  }
  assert.deepEqual(taken({ ...tcp, 'http-opts': { method: 'PUT', path: ['/a b', '/ü'], headers: { Host: ['h.example'] } } }), ['N0', 'N1']);
});

test('#320 what is no node is left out by itself, and never an error for the nodes beside it', () => {
  let deep: unknown = 'x';
  for (let n = 0; n < 4000; n++) deep = { a: deep };
  const odd: unknown[] = [null, 7, 'x', [], {}, { name: 'a' }, { name: { a: 1 }, type: 'http', server: 'a.example', port: 1 }, { name: 'a', type: 'http', server: { a: 1 }, port: 1 }, { name: 'a', type: 'constructor', server: 'a.example', port: 1 },
    { name: 'a', type: 'http', server: 'a.example', port: 1, password: '\udc00' }, { name: 'a', type: 'http', server: 'a.example', port: 1, 'ws-opts': deep }, { name: 'x'.repeat(161), type: 'http', server: 'a.example', port: 1 }];
  for (const item of odd) assert.equal(nodeOf(item, {}), undefined);
  // Facts that are no text make no two nodes one, and stop nothing.
  const [one, other] = [['/a'], ['/b']].map(path => nodeOf({ name: 'a', type: 'vmess', server: 'a.example', port: 1, uuid: { toString: null }, network: 'http', 'http-opts': { path } }, {})!);
  assert.notEqual(connectionOf(one), connectionOf(other));
  assert.deepEqual(withoutIntruders([{ ...one, shared: true }]).length, 1);
  assert.deepEqual(parseSubscription('proxies: [{ name: A, type: http, server: a.example, port: 1, port: 2 }, { name: B, type: http, server: b.example, port: 1, password: "\\ud83d" }, { name: C, type: http, server: c.example, port: 1 }]').map(node => node.name), ['A', 'C']);
});

test('#322 a web address is a proxy only where it looks like one', () => {
  const lines = ['https://t.me/some_channel', 'https://nodes.example/', 'https://nodes.example', 'https://nodes.example/list.txt?x=1#Name', 'http://nodes.example?x=1', 'https://github.com/#readme',
    'http://203.0.113.9:8080', 'https://proxy.example:443', 'http://user:pw@login.example', 'https://named.example#Tokyo', 'http://slash.example:3128/'];
  assert.deepEqual(parseSubscription(lines.join('\n')).map(node => [node.proxy.server, node.proxy.port]), [['203.0.113.9', 8080], ['proxy.example', 443], ['login.example', 80], ['named.example', 443], ['slash.example', 3128]]);
});

test('#322 addresses are found in every way that a page, a feed and a post in a feed write them', () => {
  const at = 'https://blog.example/', want = 'https://files.example/sub/a.yaml?x=1&y=2';
  const item = (body: string) => `<?xml version="1.0"?><rss><channel><item><description>${body}</description></item></channel></rss>`;
  for (const text of [`<a href="${want.replace('&', '&amp;')}">`, `<a href='https:&#47;&#x2F;files.example/sub/a.yaml?x=1&#38;y=2'>`, `see ${want}.`,
    item(`&lt;a href=&quot;${want.replace('&', '&amp;amp;')}&quot;&gt;x&lt;/a&gt;`), item(`<![CDATA[<a href="${want.replace('&', '&amp;')}">x</a>]]>`), item(want.replace('&', '&amp;'))]) {
    assert.deepEqual(listedFeeds(text, at), [want], text);
  }
  assert.deepEqual(listedFeeds('<a href="https://files.example/a.txt?q=%26amp%3B&amp;amp;b">', at), ['https://files.example/a.txt?q=%26amp%3B&amp;b'], 'a page is read once: what it shows as &amp; stays that');
  assert.equal(feedOfPage('<link rel="alternate" type="application/rss+xml" href="https:&#x2F;&#x2F;blog.example/feed?a=1&#38;b=2">', at), 'https://blog.example/feed?a=1&b=2');
});

test('#321 an address among the subscriptions and among the public lists is a public list', async () => {
  const s = await poolLab({ subscriptions: [LIST], publicLists: [{ url: LIST }] }, [['account', 'auto'], ['anon-1', 'auto']], { web: { [LIST]: clash('Free|free.example') } });
  try {
    await Promise.all([s.pool.endpoint('account'), s.pool.endpoint('anon-1')]);
    assert.deepEqual([s.at('account'), s.at('anon-1').slice(0, 6)], ['REJECT', 'Free #']);
    assert.deepEqual(s.pool.nodes().map(({ subscription, publicList }) => [subscription, publicList]), [[undefined, 1]]);
    assert.equal(s.asked.length, 1, 'and is read once');
  } finally { await s.done(); }
});

/** How many proxies the core had to read, over all it was given. */
const work = (read: number[]) => read.reduce((sum, count) => sum + count, 0);

test('#320 a node that the core refuses without saying which one costs that node, and no more', async () => {
  const count = 240, bad = new Set([17, 130, 239]), refuses = (proxy: Proxy) => proxy.password === 'nope' && 'silently';
  for (const [what, settings, web] of [
    ['on a public list', both, { [OWN]: clash('Paid|paid.example'), [LIST]: list(...Array.from({ length: count }, (_, i) => bad.has(i) ? { password: 'nope' } : {})) }],
    ['on the person\'s own', { subscriptions: [OWN] }, { [OWN]: list(...Array.from({ length: count }, (_, i) => bad.has(i) ? { password: 'nope' } : {})) }]
  ] as const) {
    const s = await poolLab(settings, [['account', 'auto'], ['anon-1', 'auto']], { web, refuses });
    try {
      await Promise.all([s.pool.endpoint('account'), s.pool.endpoint('anon-1')]);
      assert.equal(s.pool.status().state, 'running', what);
      assert.equal(s.pool.nodes().length, count - bad.size + (settings === both ? 1 : 0), what);
      assert.ok(work(s.read) < 8 * count, `${what}: the core read ${work(s.read)} nodes`);
      assert.deepEqual(s.log.filter(({ action }) => action === 'network.node_refused').map(({ detail }) => detail.nodes), [bad.size]);
      const { length } = s.read;
      await s.pool.start();
      assert.equal(s.read.length, length, 'and once: the next round knows them');
    } finally { await s.done(); }
  }
});

test('#320 hundreds of bad nodes cost the core a few readings of the list and not one for each', async () => {
  const count = 600, s = await poolLab(both, [['account', 'auto']], {
    web: { [OWN]: clash('Paid|paid.example'), [LIST]: list(...Array.from({ length: count }, (_, i) => i % 3 ? {} : { cipher: 'nope' })) }, refuses: proxy => proxy.cipher === 'nope'
  });
  try {
    await s.pool.endpoint('account');
    await s.settled();
    assert.equal(s.pool.nodes().length, 1 + count * 2 / 3);
    assert.ok(work(s.read) < 6 * count, `the core read ${work(s.read)} nodes in ${s.read.length} configs`);
  } finally { await s.done(); }
});

test('#320 where the core refuses all of them although each is good, the person\'s own nodes go on until the lists change', async () => {
  let much = 3;
  const web: PoolLab['web'] = { [OWN]: clash('Paid|paid.example'), [LIST]: clash('A|a.example', 'B|b.example', 'C|c.example') };
  const s = await poolLab(both, [['account', 'auto'], ['anon-1', 'auto']], { web, refusesAll: ({ proxies = [], listeners }) => Boolean(listeners) && proxies.length > much });
  try {
    await Promise.all([s.pool.endpoint('account'), s.pool.endpoint('anon-1')]);
    await s.settled();
    assert.deepEqual([s.pool.nodes().map(node => node.name), s.at('account'), s.starts()], [['Paid'], 'Paid', 1], 'at once, with the core that runs');
    const { length } = s.read;
    await s.pool.start();
    assert.equal(s.read.length, length, 'the same lists are not tried again');
    web[LIST] = clash('A|a.example', 'B|b.example');
    await s.set(both, false);
    assert.equal(s.pool.nodes().length, 1, 'they are not read before their time');
    await s.set(both);
    assert.equal(s.pool.nodes().length, 3, 'others are');
    // The same with a core that has nothing else.
    much = 0;
    const alone = await poolLab({ publicLists: [{ url: LIST }] }, [['anon-1', 'auto']], { web, refusesAll: ({ proxies = [], listeners }) => Boolean(listeners) && proxies.length > much, times: { retryMs: 20 } });
    try {
      await alone.pool.endpoint('anon-1');
      assert.equal(alone.pool.status().state, 'failed');
      much = 9;
      await alone.pool.endpoint('anon-1');
      assert.match(alone.at('anon-1'), /^A #/, 'there it is tried again');
    } finally { await alone.done(); }
  } finally { await s.done(); }
});

test('#320 a core that gives no answer, or that ends twice, goes on with the person\'s own nodes', async () => {
  const web = { [OWN]: clash('Paid|paid.example'), [LIST]: clash('A|a.example', 'B|b.example') };
  const mute = await poolLab(both, [['account', 'auto']], { web, mute: proxies => proxies > 1, times: { retryMs: 20 } });
  try {
    await mute.pool.endpoint('account');
    if (mute.at('account') !== 'Paid') await sleep(200);
    assert.deepEqual([mute.pool.status().state, mute.at('account'), mute.starts()], ['running', 'Paid', 2], 'nobody knows what the first one has, so it was ended');
  } finally { await mute.done(); }

  const s = await poolLab(both, [['account', 'auto']], { web, times: { retryMs: 20 } });
  try {
    await s.pool.endpoint('account');
    await s.settled();
    const nodes: number[] = [];
    for (let n = 0; n < 3; n++) { s.crash(); await sleep(150); await s.pool.endpoint('account'); await s.settled(); nodes.push(s.pool.nodes().length); }
    assert.deepEqual(nodes, [3, 1, 1], 'once can be anything; twice with the same lists is one time too many');
    assert.equal(s.at('account'), 'Paid');
  } finally { await s.done(); }
});

test('#320 a text of 2 MB is read once from its beginning to its end, whatever is in it', () => {
  const size = 2 * 1024 * 1024, fill = (unit: string) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size), at = 'https://blog.example/';
  const texts = { 'empty lines': `a: b${fill('\n')}c`, 'spaces': `a${fill(' ')}b`, 'words': fill('a'), 'a name of spaces': JSON.stringify([{ name: `a${fill(' ')}b`, type: 'http', server: 'a.example', port: 1 }]), 'schemes': fill('http://'), 'exclamation marks': `https://a.example/${fill('!')}x`,
    'open tags': fill('<link rel=alternate '), 'open quotes': fill('href="'), 'open sections': `<rss>${fill('<![CDATA[')}`, 'ampersands': fill('&'), 'numbers': fill('&#1') };
  for (const [what, text] of Object.entries(texts)) {
    const started = Date.now();
    if (what !== 'words') { listedFeeds(text, at); feedOfPage(text, at); }
    // The reader of YAML is not ours; what it takes long for is ended from outside (the next test).
    if (['empty lines', 'spaces', 'words', 'a name of spaces', 'schemes', 'exclamation marks'].includes(what)) parseFeed(text, {}, true);
    // One that begins again at each character takes hours; the reader of YAML alone takes seconds on a busy computer.
    assert.ok(Date.now() - started < 30_000, `${what}: ${Date.now() - started} ms`);
  }
});

test('#320 a list that keeps the reader busy keeps nobody else waiting, and is given up', async () => {
  const s = await poolLab({ subscriptions: [OWN], publicLists: [{ url: LIST }] }, [['account', 'auto']], { web: { [OWN]: clash('Paid|paid.example'), [LIST]: `proxies: [${','.repeat(1024 * 1024)}` } });
  const reading = s.pool.readPublic({ url: LIST }).then(() => 'read', () => 'given up');
  try {
    let longest = 0;
    for (let n = 0, last = Date.now(); n < 60; n++, last = Date.now()) { await sleep(20); longest = Math.max(longest, Date.now() - last); }
    assert.ok(longest < 5000, `everybody waited ${longest} ms`);
    await s.pool.endpoint('account');
    assert.equal(s.at('account'), 'Paid');
  } finally { const started = Date.now(); await s.done(); assert.equal(await reading, 'given up'); assert.ok(Date.now() - started < 5000, 'its thread ends at once'); }
});
