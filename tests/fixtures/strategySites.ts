import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Made-up sites for the strategies (#330): "clips" has a pack of its own (tests install it from `folder`), "web" is any
 * other site. `later` is the second look: new works, another price, another rule.
 */
export interface StrategySites { clips: string; web: string; folder: string; state: { later: boolean; price: number; cookieQuestions: number }; close(): void }

export async function strategySites(): Promise<StrategySites> {
  const now = Date.now(), ago = (hours: number) => Math.floor((now - hours * 3_600_000) / 1000);
  const state = { later: false, price: 129, cookieQuestions: 0 };
  const html = (title: string, body: string, head = '') => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>${head}</head><body>${body}</body></html>`;
  const works = (user: string) => Array.from({ length: 6 }, (_, i) => ({ id: `${user}${i}`, title: `Clip ${i} of ${user}`, at: ago(30 + i * 24), views: 1000 + i * 10 }));
  const pages: Record<string, (request: IncomingMessage, answer: ServerResponse) => void> = {
    '/stories': (_, answer) => {
      const stories = works('story');
      if (state.later) stories.unshift({ id: 'new', title: 'Printer released', at: ago(1), views: 2500 });
      answer.end(html('Stories', '<main>Latest stories</main>', `<script type="application/json">${JSON.stringify(stories)}</script>`));
    },
    '/p/shirt': (_, answer) => {
      const offers = [{ url: '/p/shirt?color=red', priceCurrency: 'USD', availability: 'OutOfStock' },
        { url: '/p/shirt?color=blue', priceCurrency: 'EUR', price: state.later ? '19.19' : '20.20', availability: 'InStock' }];
      answer.end(html('Shirt', `<h1>Shirt</h1><p>${state.later ? '19,19' : '20,20'} €</p>`, `<script type="application/ld+json">${JSON.stringify({ name: 'Shirt', offers })}</script>`));
    },
    // A list that the page asks its own site for, and what it is of.
    '/u/ana': (_, answer) => answer.end(html('Ana', '<main id="m">Loading</main><script>setTimeout(async () => { const r = await (await fetch("/api/works?u=ana")).json(); m.textContent = r.list.length + " clips"; }, 300)</script>')),
    '/api/works': (_, answer) => { const list = works('ana'); if (state.later) list.unshift({ id: 'ana9', title: 'A new one', at: ago(1), views: 90_000 }); answer.setHeader('content-type', 'application/json'); answer.end(JSON.stringify({ code: 0, owner: { name: 'Ana', fans: '1.2万' }, list })); },
    // The same site refuses its data to this one: a page of words comes instead.
    '/u/ben': (_, answer) => answer.end(html('Ben', '<main>Ben</main><script>fetch("/api/works/ben")</script>')),
    '/api/works/ben': (_, answer) => answer.end(html('Check', 'Are you a person?')),
    // It asks about cookies before the first visit.
    '/state/cleo': (request, answer) => {
      if (!/choice=/.test(request.headers.cookie ?? '')) { state.cookieQuestions++; answer.writeHead(302, { location: '/consent?to=/state/cleo' }); answer.end(); return; }
      answer.end(html('Cleo', `<main>Cleo</main><script>window.__DATA__ = ${JSON.stringify({ user: { name: 'Cleo', number: 77 }, tabs: [{ clips: works('cleo') }] })}; window.__DATA__.self = window.__DATA__</script>`));
    },
    // Her newest things of every kind, with exact numbers in attributes, as media feeds have them.
    '/feed/77': (_, answer) => { answer.setHeader('content-type', 'application/atom+xml'); answer.end(`<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/" xmlns:v="http://v.example/">${([['short', 'shorts/short', 'A short one', 40, 28], ['cleo0', 'v/cleo0', 'Clip 0 of cleo', 1234, 30]] as const).map(([id, path, title, views, hours]) => `<entry><id>x:${id}</id><v:videoId>${id}</v:videoId><title>${title}</title><link rel="alternate" href="http://clips.localhost/${path}"/><author><name>Cleo</name></author><published>${new Date(ago(hours) * 1000).toISOString()}</published><media:group><media:title>${title}</media:title><media:description>Words about it.</media:description><media:community><media:statistics views="${views}"/></media:community></media:group></entry>`).join('')}</feed>`); },
    // Her old name: the page has nothing of its own, and its script leads on.
    '/state/kleo': (_, answer) => answer.end(html('Kleo', '<main>One moment</main><script>window.__DATA__ = { onward: true }; setTimeout(() => history.replaceState(null, "", "/state/cleo"), 200)</script>')),
    '/consent': (_, answer) => answer.end(html('Before you go on', '<p>We use cookies.</p><form action="/consent/save"><input type="hidden" name="all" value="yes"><button>Accept all</button></form><form action="/consent/save"><input type="hidden" name="all" value="no"><button>Reject all</button></form>')),
    '/consent/save': (request, answer) => { answer.writeHead(302, { location: '/state/cleo', 'set-cookie': `choice=${new URL(request.url!, 'http://x').searchParams.get('all')}; Path=/` }); answer.end(); },
    // Rows one can only see. A button stands before them the first time, at the same address, and leads to the front of the site.
    '/': (_, answer) => answer.end(html('Clips', '<h1>All clips</h1>')),
    '/go-on': (_, answer) => { answer.writeHead(302, { location: '/', 'set-cookie': 'on=1; Path=/' }); answer.end(); },
    '/seen/dora': (request, answer) => answer.end(!/on=1/.test(request.headers.cookie ?? '') ? html('Clips', '<p>Press the button to go on.</p><form action="/go-on"><button>Go on</button></form>') : html('Dora', `<h1>Dora</h1><p class="fans">3.4K followers</p>${works('dora').map(({ id, title, at, views }) => `<article class="clip" data-id="${id}"><a href="/v/${id}">${title}</a> <time datetime="${new Date(at * 1000).toISOString()}">x</time> <b>${views} views</b></article>`).join('')}`)),
    '/blog/': (_, answer) => answer.end(html('A blog', '<h1>A blog</h1><p>Words.</p>', '<link rel="alternate" type="application/rss+xml" href="/blog/posts.xml">')),
    '/blog/posts.xml': (_, answer) => { answer.setHeader('content-type', 'application/rss+xml'); answer.end(`<?xml version="1.0"?><rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/"><channel><title>A blog</title>${[1, 2, 3].map(i => `<item><title>Post ${i} &amp; more</title><link>http://blog.example/${i}</link><guid>${i}</guid><dc:creator>Eve</dc:creator><pubDate>${new Date(now - i * 86_400_000).toUTCString()}</pubDate></item>`).join('')}</channel></rss>`); },
    '/no-feed': (_, answer) => answer.end(html('Plain', 'Nothing to follow.')),
    '/p/printer': (_, answer) => answer.end(html('Printer', `<h1>Printer</h1><p>${state.price}.00 EUR</p>`, `<script type="application/ld+json">${JSON.stringify({ '@graph': [{ '@type': 'Product', name: 'Printer', sku: 'P1', offers: [{ '@type': 'Offer', price: state.price, priceCurrency: 'EUR', availability: 'https://schema.org/InStock' }] }, { '@type': 'Product', name: 'Paper', sku: 'P2', offers: { price: 9, priceCurrency: 'EUR' } }] })}</script>`)),
    '/p/paper': (_, answer) => answer.end(html('Paper', '<h1>Paper</h1>', '<script type="application/ld+json">{"@type":"Product","name":"Paper","sku":"P2","offers":{"price":9,"priceCurrency":"EUR"}}</script>')),
    '/p/camera-old': (_, answer) => { answer.writeHead(302, { location: '/c/cameras' }); answer.end(); },
    '/c/cameras': (_, answer) => answer.end(html('Cameras', '<h1>Cameras</h1>', '<script type="application/ld+json">{"@type":"Product","name":"Another camera","offers":{"price":500,"priceCurrency":"EUR"}}</script>')),
    // Texts that are not the page: a refusal in words, and half of a page that is still being filled.
    '/denied': (_, answer) => { answer.statusCode = 403; answer.end(html('Denied', '<main><h1>Access denied</h1><p>You do not have permission to view this page on this server.</p></main>')); },
    '/slowly': (_, answer) => answer.end(html('Slowly', '<main><h1>Slowly</h1><p>The first half of the rules is there at once, and long enough to be a text.</p></main><script>setTimeout(() => { const p = document.createElement("p"); p.textContent = "The second half of the rules comes a little later."; document.querySelector("main").append(p); }, 500)</script>')),
    '/terms': (_, answer) => answer.end(html('Terms', `<nav><a href="/a">Home</a><a href="/b">Shop</a><a href="/c">Help</a></nav><main><h1>Terms</h1><h2>Price</h2><p>A member pays ${state.later ? 25 : 20} euros a month for all of the services that are listed here.</p><h2>Return</h2><p>Within seven days, without a reason, by post or in the shop.</p><p>Seen by ${Math.round(Math.random() * 1e6)} people</p></main>`))
  };
  const site = createServer((request, answer) => { const page = pages[new URL(request.url!, 'http://x').pathname]; answer.setHeader('content-type', 'text/html; charset=utf-8'); if (page) page(request, answer); else { answer.statusCode = 404; answer.end(html('Not found', 'No such page.')); } });
  await new Promise<void>(done => { site.listen(0, done); });
  const { port } = site.address() as AddressInfo, clips = `http://clips.localhost:${port}`, web = `http://web.localhost:${port}`;

  const folder = mkdtempSync(join(tmpdir(), 'wm-collect-pkgs-'));
  mkdirSync(join(folder, 'clips'));
  const row = { id: 'id', title: 'title', url: { template: `${clips}/v/{id}` }, published: 'at (unix s)', views: 'views (count)' };
  writeFileSync(join(folder, 'clips', 'waymark-package.json'), JSON.stringify({ kind: 'site-pack', id: 'site.clips.localhost', version: '1.0.0', name: 'clips', description: 'Made up.', author: 'test', sitePack: {
    names: { en: 'Clips', 'zh-CN': '片段' }, origins: [clips], hosts: ['clips.localhost'], lastVerified: '2026-12-26', doors: [{ at: '^clips\\.localhost:\\d+/consent\\?', press: 'form:has(input[value="no"]) button' }, { at: '^clips\\.localhost:\\d+/', press: 'form[action="/go-on"] button' }],
    addresses: ['u', 'state', 'seen'].map(kind => ({ match: `^clips\\.localhost:\\d+/${kind}/(\\w+)`, purpose: `creator.works`, inputs: { [kind]: '$1' }, label: '$1' })),
    purposes: {
      'hot.list': { routes: [{ id: 'hot', surface: 'page', open: `${clips}/stories`, rows: { script: 'script[type="application/json"]' } }], fields: row },
      'search.works': { inputs: { word: 'string' }, routes: [{ id: 'find', surface: 'page', open: `${clips}/stories?q={word}`, rows: { script: 'script[type="application/json"]' } }], fields: row },
      'creator.works': { inputs: { u: 'string', state: 'string', seen: 'string' }, routes: [
      { id: 'asked', surface: 'space', open: `${clips}/u/{u}`, rows: { response: '/api/works', path: 'list' }, about: { rows: { response: '/api/works', path: 'owner' }, fields: { name: 'name', followers: 'fans (count)' } } },
      { id: 'state', surface: 'space', open: `${clips}/state/{state}`, also: ['feed'], rows: { state: '__DATA__', find: 'id,title,views' }, about: { rows: { state: '__DATA__', path: 'user' }, fields: { name: 'name', channel: 'number' } } },
      { id: 'feed', surface: 'feed', open: `${clips}/feed/{channel}`, rows: { feed: true, path: 'items' }, fields: { id: 'videoId', title: 'title', url: 'link', published: 'published (time)', views: 'statistics@views (count)', text: 'description', kind: { path: 'link', match: '/(shorts)/' } } },
      { id: 'seen', surface: 'space', open: `${clips}/seen/{seen}`, rows: { each: '.clip' }, fields: { id: '@data-id', title: 'a', url: 'a@href', published: 'time@datetime (time)', views: 'b (count)' }, about: { rows: { each: 'html' }, fields: { name: 'h1', followers: '.fans (count)' } } }
    ], fields: row, expect: { counters: ['views'] } } }
  } }));
  return { clips, web, folder, state, close: () => { site.closeAllConnections(); site.close(); } };
}
