import assert from 'node:assert/strict';
import test from 'node:test';
import { asChrome, asPicture, AskedHints, clientHints } from '../src/app/requestHeaders.js';
import { hostUserAgentOverride } from '../src/browser/persona/engineUa.js';

// #502: the engine of the desktop window gives its headers in this order; what is sent is what an ordinary Chrome sends.
const metadata = hostUserAgentOverride('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.8078.96 Safari/537.36', undefined, 'win32', 'x64', '19.0.0')!.userAgentMetadata;
const hints = clientHints(metadata), ASKED = new Set(['sec-ch-ua-platform-version', 'sec-ch-ua-full-version-list']), ALL = new Set([...ASKED, 'sec-ch-ua-arch', 'sec-ch-ua-bitness', 'sec-ch-ua-model']);
/** The names, with CH for sec-ch-ua, up to where Chrome and the engine agree anyway. */
const order = (given: string, options: Parameters<typeof asChrome>[2], sent = hints) =>
  Object.keys(asChrome(Object.fromEntries(given.replaceAll('CH', 'sec-ch-ua').split(' ').map(name => [name, name])), sent, options)).join(' ').replaceAll('sec-ch-ua', 'CH');
const page = { document: false }, document = { document: true };

test('a request for a document has the hints first and the languages last', () => {
  const given = 'Upgrade-Insecure-Requests User-Agent Accept-Language Accept Sec-Fetch-Site Referer Accept-Encoding Cookie';
  assert.equal(order(given, document), 'CH CH-mobile CH-platform Upgrade-Insecure-Requests User-Agent Accept Sec-Fetch-Site Referer Accept-Encoding Accept-Language Cookie');
  assert.equal(order(given, { ...document, asked: ALL }),
    'CH CH-mobile CH-arch CH-platform CH-platform-version CH-model CH-bitness CH-full-version-list Upgrade-Insecure-Requests User-Agent Accept Sec-Fetch-Site Referer Accept-Encoding Accept-Language Cookie');
  assert.equal(order('Cache-Control Upgrade-Insecure-Requests Content-Type User-Agent Origin Accept-Language Accept Sec-Fetch-Site Accept-Encoding', document),
    'Cache-Control CH CH-mobile CH-platform Upgrade-Insecure-Requests Content-Type User-Agent Origin Accept Sec-Fetch-Site Accept-Encoding Accept-Language', 'a form that posts');
  assert.equal(order(given, document, new Map()), 'Upgrade-Insecure-Requests User-Agent Accept Sec-Fetch-Site Referer Accept-Encoding Accept-Language Cookie', 'no hints without HTTPS');
});

test('the requests of a page keep the order of its own table, which is another one with more in it', () => {
  const given = 'CH-platform User-Agent CH Accept-Language CH-mobile Accept Sec-Fetch-Site Referer Accept-Encoding Cookie', rest = 'Sec-Fetch-Site Referer Accept-Encoding Accept-Language Cookie';
  assert.equal(order(given, page), `CH-platform User-Agent CH CH-mobile Accept ${rest}`);
  assert.equal(order(given, { ...page, asked: ASKED }), `CH-full-version-list CH-platform User-Agent CH CH-mobile CH-platform-version Accept ${rest}`);
  assert.equal(order(given, { ...page, asked: ALL }), `CH-full-version-list CH-platform CH CH-bitness CH-model CH-mobile CH-arch User-Agent CH-platform-version Accept ${rest}`);
  assert.equal(order('CH-platform User-Agent CH content-type CH-mobile Accept-Language Accept Origin Accept-Encoding', { ...page, asked: ALL }),
    'CH-full-version-list CH-platform CH CH-bitness CH-model CH-mobile CH-arch User-Agent content-type CH-platform-version Accept Origin Accept-Encoding Accept-Language');
  assert.equal(order('Pragma Cache-Control CH-platform User-Agent Accept CH Accept-Language CH-mobile Sec-Fetch-Site Accept-Encoding', { ...page, asked: ASKED }),
    'Pragma Cache-Control CH-full-version-list CH-platform User-Agent Accept CH CH-mobile CH-platform-version Sec-Fetch-Site Accept-Encoding Accept-Language', 'an event stream names what it accepts itself');
  assert.equal(order('Origin CH-platform User-Agent CH Accept-Language CH-mobile Accept Accept-Encoding', { ...page, asked: ASKED }),
    'Origin CH-platform CH-full-version-list User-Agent CH CH-mobile CH-platform-version Accept Accept-Encoding Accept-Language', 'a font or a module, which is asked for across sites');
  const own = order('CH-platform User-Agent x-one CH Accept-Language CH-mobile x-two Accept Accept-Encoding', { ...page, asked: ALL });
  assert.deepEqual(own.split(' ').sort(), 'CH-platform User-Agent x-one CH Accept-Language CH-mobile x-two Accept Accept-Encoding CH-platform-version CH-full-version-list CH-arch CH-bitness CH-model'.split(' ').sort(), 'nothing is lost');
});

test('workers and sockets send no hints, and the script of a worker names the browser last', () => {
  assert.equal(order('Accept User-Agent Accept-Language Sec-Fetch-Site Referer Accept-Encoding Cookie', { ...page, asked: ALL }), 'Accept Sec-Fetch-Site Referer User-Agent Accept-Encoding Accept-Language Cookie');
  assert.equal(order('User-Agent Accept-Language Accept Sec-Fetch-Site Accept-Encoding', page), 'User-Agent Accept Sec-Fetch-Site Accept-Encoding Accept-Language');
  assert.equal(order('User-Agent Accept-Language Upgrade Origin Sec-WebSocket-Version Accept-Encoding Cookie', page), 'User-Agent Upgrade Origin Sec-WebSocket-Version Accept-Encoding Accept-Language Cookie');
  assert.equal(order('X-Only', page), 'X-Only');
});

test('a hint always has the value of the account, also in the last report of a page that has lost it', () => {
  const sent = asChrome({ 'sec-ch-ua': '"Chromium";v="156"', 'Sec-CH-UA-Platform': '"Linux"', Accept: '*/*' }, hints, page);
  assert.deepEqual([sent['sec-ch-ua'], sent['Sec-CH-UA-Platform'], sent.Accept], ['"Not:A-Brand";v="8", "Chromium";v="156", "Google Chrome";v="156"', '"Windows"', '*/*']);
  assert.deepEqual([...hints.values()].slice(3), ['"19.0.0"', '"156.0.8078.96"', '"Not:A-Brand";v="8.0.0.0", "Chromium";v="156.0.8078.96", "Google Chrome";v="156.0.8078.96"', '"x86"', '"64"', '""', '?0', '"Desktop"']);
});

test('a site gets the hints it asked for, for itself and from its own pages', () => {
  const asked = new AskedHints(), shop = 'https://shop.example/';
  asked.answered(shop, { 'Accept-CH': ['Sec-CH-UA-Arch, Sec-CH-UA-Model', 'sec-ch-ua-bitness'] });
  asked.answered('http://plain.example/', { 'accept-ch': ['Sec-CH-UA-Arch'] });
  assert.deepEqual([...asked.wantedBy(`${shop}page`)!], ['sec-ch-ua-arch', 'sec-ch-ua-model', 'sec-ch-ua-bitness']);
  assert.ok(asked.wantedBy(`${shop}a.png`, { top: 'https://shop.example', frame: 'https://shop.example' }));
  assert.ok(asked.wantedBy(`${shop}frame`, { top: 'https://shop.example' }));
  for (const from of [{ top: 'https://news.example' }, { top: 'https://shop.example', frame: 'https://ads.example' }, {}]) assert.equal(asked.wantedBy(`${shop}a.png`, from), undefined, JSON.stringify(from));
  assert.equal(asked.wantedBy('http://plain.example/'), undefined, 'not without HTTPS');
  asked.answered(shop, { 'content-type': ['text/html'] });
  assert.equal(asked.wantedBy(shop)?.size, 3, 'an answer that says nothing changes nothing');
  asked.answered(shop, { 'accept-ch': [''] });
  assert.equal(asked.wantedBy(shop)?.size, 0);
});

test('the icon of a tab is asked for as a picture of its page', () => {
  // As the engine gives a request of the program itself (siteIcons.ts).
  const given = { 'sec-fetch-dest': 'image', 'sec-fetch-mode': 'no-cors', 'Sec-Fetch-Site': 'none', accept: 'image/*', Referer: 'https://www.shop.test/', 'User-Agent': 'x', 'Accept-Encoding': 'gzip', 'Accept-Language': 'ja', Cookie: 'a=1' };
  const sent = (url: string, known = hints) => { const { 'Sec-Fetch-Site': site, ...rest } = asPicture(given, known, url, 'https://www.shop.test/cart'); return { site, order: Object.keys(rest).join(' ').replaceAll('sec-ch-ua', 'CH') }; };
  const order = 'CH-platform User-Agent CH CH-mobile Accept Sec-Fetch-Mode Sec-Fetch-Dest Referer Accept-Encoding Accept-Language Cookie';
  assert.deepEqual(sent('https://www.shop.test/icon.svg'), { site: 'same-origin', order });
  assert.deepEqual(sent('https://static.shop.test/icon.svg'), { site: 'same-site', order });
  assert.deepEqual(sent('https://pictures.test/icon.svg'), { site: 'cross-site', order });
  assert.equal(sent('http://www.shop.test/icon.svg', new Map()).order, order.replaceAll(/CH\S* /g, ''), 'none without encryption');
  assert.equal(asPicture(given, hints, 'https://www.shop.test/icon.svg', 'https://www.shop.test/')['sec-ch-ua-platform'], '"Windows"');
});
