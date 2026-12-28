import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Actor } from '../src/audit/Actor.js';
import type { ExtractItem } from '../src/browser/perception/extractSpec.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { toolNeed } from '../src/core/auth/toolPolicy.js';
import { parseManifest } from '../src/core/plaza/manifest.js';
import { STATE_REGISTRY } from '../src/core/state/registry.js';
import { pluginsOf } from '../src/ecosystem/PluginRuntime.js';
import { plazaOf, type Plaza } from '../src/ecosystem/plaza/service.js';
import { createMcpServer } from '../src/mcp/server.js';
import { perceptionHarness, type PerceptionHarness } from './fixtures/perception.js';

// #186: what `read` took from a page is kept under a name in a site pack, and asked for by that name.

const list = (tag: string, entries: Array<[string, string]>) => `<title>Shop</title><body><ul id="rows">${entries.map(([title, price]) => `<li><${tag}>${title}</${tag}><span class="price">${price}</span></li>`).join('')}</ul></body>`;
const GOODS: Array<[string, string]> = [['Kettle', '€19.90'], ['Lamp', '€7.50'], ['Ladder', '€40.00']];
const SHOP = { each: '#rows > li', fields: { title: 'h3', price: '.price' } };

let h: PerceptionHarness, plaza: Plaza, client: Client, challenges: ChallengeBroker, changed = false;
before(async () => {
  h = await perceptionHarness(({ url }) => ({ html: url.startsWith('/search') ? list(changed ? 'h4' : 'h3', GOODS) : '<title>Else</title><body><p>Nothing to list</p></body>' }));
  challenges = new ChallengeBroker(h.runtime, h.runtime.getConfig(), h.capabilities);
  plaza = plazaOf(h.runtime, challenges);
  const server = createMcpServer(h.runtime, challenges, { toolProfile: { profile: 'core' }, actor: () => ({ agent: 'a186', source: 'declared', transport: 'mcp-http', session: 'a186' }) as Actor });
  client = new Client({ name: 'test', version: '1' });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
});
after(async () => { await client.close(); await h.close(); });

type Reply = Record<string, any> & { items: ExtractItem[] };
async function read(args: Record<string, unknown>): Promise<Reply> {
  const { content: [{ text }], isError } = await client.callTool({ name: 'read', arguments: args }) as { content: Array<{ text: string }>; isError?: boolean };
  return { isError: Boolean(isError), ...JSON.parse(text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n[END_'))) };
}
const titles = (reply: Reply) => reply.items.map(item => item.values.title);
const packFile = () => join(plaza.extractions.root, readdirSync(plaza.extractions.root)[0], 'waymark-package.json');

test('#186: values are saved by name for the site and read by that name, on every page of it', async () => {
  const { id } = await h.open('/search?q=a');
  const unknown = await read({ page: id, as: 'products' });
  assert.deepEqual([unknown.isError, unknown.code, unknown.reason, unknown.names], [true, 'USAGE', 'EXTRACTION_UNKNOWN', []]);

  const saved = await read({ page: id, ...SHOP, as: 'products' });
  assert.deepEqual([saved.isError, titles(saved), saved.saved], [false, GOODS.map(([title]) => title), { name: 'products', pack: saved.saved.pack, version: 1 }]);
  const again = await read({ url: `${h.base}/search?q=b`, newTab: true, as: 'products' });
  assert.deepEqual([titles(again), again.items[1].values.price, again.extraction.name, again.extraction.version], [GOODS.map(([title]) => title), '€7.50', 'products', 1]);
  assert.equal(titles(await read({ page: id, as: 'products', maxItems: 2 })).length, 2, 'a call can ask for less');

  // Whoever reads the site learns the name; another site has nothing of it.
  assert.deepEqual((await read({ page: id })).extractions, ['products']);
  assert.equal((await read({ url: `${h.otherSite}/search`, newTab: true })).extractions, undefined);
  assert.equal((await read({ url: `${h.otherSite}/search`, newTab: true, as: 'products' })).reason, 'EXTRACTION_UNKNOWN');
});

test('#186: a page that is made differently says so, and what is saved anew is the next version', async () => {
  const { id } = await h.open('/search'), first = JSON.parse(readFileSync(packFile(), 'utf8'));
  await read({ page: id, ...SHOP, as: 'products' });
  assert.equal(JSON.parse(readFileSync(packFile(), 'utf8')).version, first.version, 'the same again is no new version');
  changed = true;
  try {
    const { id: now } = await h.open('/search'), wrong = await read({ page: now, as: 'products' });
    assert.deepEqual([wrong.isError, wrong.code, wrong.reason, wrong.extraction.version], [true, 'LAYOUT_CHANGED', 'no_field', 1]);
    assert.match(wrong.error, /saved as "products" \(version 1\).*saves the next version/s);
    const next = await read({ page: now, each: '#rows > li', fields: { title: 'h4', price: '.price' }, as: 'products' });
    assert.deepEqual([next.saved.version, next.saved.replaced], [2, 1]);
    assert.deepEqual(titles(await read({ page: now, as: 'products' })), GOODS.map(([title]) => title));
  } finally { changed = false; }
  const pack = parseManifest(JSON.parse(readFileSync(packFile(), 'utf8')), 'saved'), { products } = pack.sitePack!.extractions!;
  assert.deepEqual([pack.version, products.version, products.path, typeof products.layout], ['1.0.1', 2, '/search', 'string']);
  assert.ok(readdirSync(join(packFile(), '..')).includes('1.0.0.json'), 'the version before is kept beside it');
  assert.doesNotMatch(JSON.stringify(pack), /Kettle|19\.90/, 'selectors, no values');
});

test('#186: the pack is one of the plaza, where a person sees it; an installed pack brings names too, and the own ones go first', async () => {
  const [own] = plaza.registry.search('saved while working');
  assert.deepEqual([own.manifest.kind, own.source.kind, own.permissions], ['site-pack', 'folder', [`origin:${h.base}`]]);
  assert.throws(() => plaza.registry.install(own.manifest.id, { grant: own.permissions }, { person: false, label: 'agent' }), { code: 'ACTION_DENIED' });

  const folder = join(h.dir, 'packs');
  mkdirSync(folder);
  writeFileSync(join(folder, 'shop.waymark.json'), JSON.stringify({ kind: 'site-pack', id: 'site.shop.example', version: '1.0.0', description: 'A shop.', sitePack: { origins: [h.base], lastVerified: '2026-12-25', extractions: { products: { fields: { a: 'b' } }, prices: { each: '#rows > li', fields: { price: '.price' } } } } }));
  const config = h.runtime.getConfig();
  config.ecosystem = { ...config.ecosystem, plazaFolders: [folder] };
  const { id } = await h.open('/search');
  assert.deepEqual((await read({ page: id })).extractions, ['products'], 'a pack that is only offered counts for nothing');
  plaza.registry.install('site.shop.example', { grant: [`origin:${h.base}`] }, { person: true, label: 'console' });
  assert.deepEqual((await read({ page: id })).extractions, ['products', 'prices']);
  assert.deepEqual([(await read({ page: id, as: 'prices' })).extraction.pack, plaza.extractions.find(h.base, 'products').pack], ['site.shop.example', own.manifest.id]);
});

test('#186: a workflow reads by name in place of the text of a page', async () => {
  const { runner } = pluginsOf(h.runtime, challenges).runtime;
  await read({ url: `${h.base}/search`, newTab: true, ...SHOP, as: 'goods' });
  const run = await runner.runWorkflow({ id: 'shop', version: '1.0.0', description: 'x', tracks: { readProfile: 'default', writeProfile: 'default', anonPool: ['default'] }, guardrails: { dwellMsRange: [1, 2] }, steps: [{ kind: 'navigate', url: `${h.base}/search` }, { kind: 'read', extraction: 'goods' }] }, {});
  assert.equal(run.ok, true, JSON.stringify(run));
  const missing = await runner.runWorkflow({ id: 'shop', version: '1.0.0', description: 'x', tracks: { readProfile: 'default', writeProfile: 'default', anonPool: ['default'] }, guardrails: { dwellMsRange: [1, 2] }, steps: [{ kind: 'navigate', url: `${h.base}/search` }, { kind: 'read', extraction: 'nothing' }] }, {}).then(result => result.haltedReason ?? 'ran', error => error.data?.reason ?? String(error));
  assert.match(String(missing), /EXTRACTION_UNKNOWN|Nothing is saved/);
});

test('#186: names and requests are checked before the page is read, and saving needs the right to act', async () => {
  const { id } = await h.open('/search');
  for (const wrong of [{ ...SHOP, as: '../x' }, { ...SHOP, as: '' }, { ...SHOP, as: 'x', whole: 'e12' }, { as: 'products', save: true }]) assert.equal((await read({ page: id, ...wrong })).code, 'USAGE', JSON.stringify(wrong));
  assert.equal((await read({ page: id, each: '.none', fields: { a: 'b' }, as: 'empty' })).code, 'LAYOUT_CHANGED');
  assert.ok(!plaza.extractions.of(h.base).some(item => item.name === 'empty'), 'what finds nothing is not saved');
  assert.deepEqual([toolNeed('read', undefined, { as: 'x' }), toolNeed('read', undefined, { as: 'x', fields: {} })], [{ scope: 'read' }, { scope: 'act' }]);
  const entry = STATE_REGISTRY.find(item => item.id === 'own-site-packs')!;
  assert.deepEqual([entry.keep, entry.count!([packFile()])], ['must', { savedExtractions: 2 }]);
});
