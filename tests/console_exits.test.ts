import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import vm from 'node:vm';
import { nodeExits, openExits } from '../src/browser/network/exits.js';
import { networkAction } from '../src/browser/network/poolActions.js';
import type { RuntimeState } from '../src/browser/session/RuntimeState.js';
import { networkSettings } from '../src/core/networkSettings.js';
import { useSecretStore } from '../src/core/secrets/instance.js';
import { STATE_REGISTRY } from '../src/core/state/registry.js';
import { publicProfileSettings } from '../src/http/profileApi.js';
import { createTranslator } from '../src/i18n.js';
import { createNetworkPool } from '../src/browser/network/runtime.js';
import { closeProfileStores, createProfile, restoreProfile, trashProfile } from '../src/browser/session/ProfileLifecycle.js';
import { importProfiles } from '../src/browser/session/ProfileTransfer.js';
import { updateProfile } from '../src/browser/session/ProfileUpdate.js';
import { keepsNoSignIns, profileDataDir, replaceProfiles } from '../src/profiles.js';
import type { AppConfig } from '../src/types.js';
import { clash, poolLab, waitFor, type PoolLab } from './fixtures/poolLab.js';
import { removeDir } from './fixtures/removeDir.js';
import { fakeSecretStore } from './fixtures/secretStores.js';

// What the console makes of the pool's real answers (#321): nodes of lists that anybody can read are for profiles without
// sign-ins, so an account is not offered them, is told why it is refused one, and why it has none.

const OWN = 'https://provider.example/sub?token=t1', LIST = 'https://nodes.example/list.yaml';
const HAN = /\p{Script=Han}/u;

test('#388 the console can identify a refused first hop or condition without showing unrelated settings', async t => {
  const { ask, saved, lab } = await rig(t);
  const before = JSON.stringify(saved());
  const request = (hop: object) => ask({ action: 'rules', op: 'set', hops: { first: hop }, rules: [{ underlay: 'via:first' }] });
  await assert.rejects(request({ node: 'no such node' }), (e: any) => e.data.reason === 'rule-hop' && e.data.hop === 'first');
  const port = lab.config().listeners![0].port;
  await assert.rejects(request({ type: 'http', port }), (e: any) => e.data.reason === 'rule-hop' && e.data.port === port);
  await assert.rejects(request({ type: 'http', port: 0 }), (e: any) => e.data.reason === 'rule-hop' && e.data.hop === 'first');
  await assert.rejects(ask({ action: 'rules', op: 'set', rules: [{ when: { domainSuffix: ['ok.test', 'bad site'] }, underlay: 'direct' }] }),
    (e: any) => e.data.reason === 'rule-condition' && e.data.key === 'domainSuffix');
  assert.equal(JSON.stringify(saved()), before);
});

test('#391 add says what did not go in, what is of no use, and takes an unchecked certificate only when it is told to', async t => {
  const { ask, saved, lab } = await rig(t), before = JSON.stringify(saved());
  const loose = 'anytls://pw@loose.example:443?sni=s&insecure=1#Loose', good = 'trojan://pw@good.example:443?sni=s&ech=x#Good', odd = 'vless://9f3b1c62-7c1d-4a7e-9a51-0d1e2f3a4b5c@odd.example:443?encryption=other768.native.0rtt.abc#Odd';
  const servers = () => (lab.config().proxies ?? []).map(proxy => proxy.server), kept = () => JSON.stringify(saved().network.nodes ?? []);
  await assert.rejects(ask({ action: 'add', nodes: loose }), (e: any) => e.data.reason === 'node-certificate' && e.data.nodes[0] === 'Loose' && e.data.example.insecure === true && /Nothing was saved/.test(e.message));
  await assert.rejects(ask({ action: 'add', nodes: odd, insecure: true }), (e: any) => e.data.reason === 'node-encryption' && !e.data.example);
  await assert.rejects(ask({ action: 'add', url: 'https://other.example/sub', insecure: true }), /always checked/);
  assert.equal(JSON.stringify(saved()), before);
  const some = await ask({ action: 'add', nodes: [loose, good, odd].join('\n') });
  assert.deepEqual([some.added, some.leftOut.map((item: any) => [item.node, item.reason]), some.ignored, some.next.insecure], [1, [['Loose', 'certificate'], ['Odd', 'encryption']], [{ node: 'Good', options: ['ech'] }], true]);
  assert.ok(servers().includes('good.example') && !servers().includes('loose.example'));
  const all = await ask({ action: 'add', nodes: loose, insecure: true });
  assert.deepEqual([all.added, all.leftOut, all.ownNodes], [1, undefined, 2]);
  assert.equal((lab.config().proxies ?? []).find(proxy => proxy.server === 'loose.example')?.['skip-cert-verify'], true, 'and it stays so when the settings are read again');
  const { nodes } = await ask({ action: 'nodes' });
  assert.deepEqual(nodes.map((node: any) => [node.name, node.certificate]).filter(([name]: string[]) => ['Loose', 'Good'].includes(name)).sort(), [['Good', undefined], ['Loose', 'unchecked']]);
  assert.ok(kept().length > 10);
  await ask({ action: 'remove', node: 'Loose' });
  assert.ok(!servers().includes('loose.example'));
});

test('#388 pool:none has an entry but never appears in the candidate list or caps a second account', async t => {
  const { lab, ask } = await rig(t);
  for (const profile of ['shop', 'blog', 'collect-1']) await ask({ action: 'assign', profile, node: 'none' });
  await ask({ action: 'remove', subscription: 1 });
  await ask({ action: 'remove', publicList: 1 });
  await lab.pool.endpoint('shop');
  assert.equal(lab.pool.status().state, 'running');
  const status = await ask({ action: 'status' });
  assert.equal(status.nodes, 0);
  assert.equal(status.profiles.find((p: any) => p.profile === 'shop').route, 'pool:none');
  assert.equal(status.profiles.find((p: any) => p.profile === 'shop').path.node, undefined);
  assert.ok(lab.config().proxies?.some(p => p.type === 'direct'));
  await assert.rejects(ask({ action: 'assign', profile: 'other', node: 'auto' }), /empty/);
  await ask({ action: 'assign', profile: 'other', node: 'none' });
  await lab.pool.endpoint('other');
  assert.deepEqual(lab.pool.nodesOf('auto'), []);
});

test('#388 console contract: set rules atomically; explain without probing; test without saving', async t => {
  const { ask, saved, lab } = await rig(t);
  const { presets } = await ask({ action: 'rules', op: 'get' });
  assert.deepEqual(presets.map((p: any) => p.id), ['system', 'no-vpn', 'save-vpn', 'through']);
  const rules = [
    { name: 'deny', when: { domainSuffix: ['static.example', 'bulk.example'] }, underlay: 'block' },
    { name: 'small', when: { profile: 'shop' }, underlay: 'system', limit: { bytesPerDay: 5000, then: 'stop' } }
  ];
  const before = JSON.stringify(saved());
  await assert.rejects(ask({ action: 'rules', op: 'set', rules: [{ name: 'bad', when: { guessed: true }, underlay: 'direct' }] }),
    (e: any) => e.data.reason === 'rule-condition' && e.data.rule === 1);
  assert.equal(JSON.stringify(saved()), before);
  const test = await ask({ action: 'rules', op: 'test', rules });
  assert.equal(test.roads.length, 2);
  assert.equal(JSON.stringify(saved()), before);
  await assert.rejects(ask({ action: 'rules', op: 'set' }), /Pass rules/, 'to replace them with nothing has to be said');
  await ask({ action: 'rules', op: 'set', rules, underlay: 'system', hops: {} });
  assert.deepEqual(await ask({ action: 'rules', op: 'test' }).then(({ roads }) => roads.map(({ road }: { road: string }) => road)), test.roads.map(({ road }: { road: string }) => road), 'the rules in use');
  const explain = (url: string, profile = 'shop') => ask({ action: 'rules', op: 'explain', url, profile });
  const count = lab.asked.length;
  assert.equal((await explain('https://x.static.example/path')).path.underlay, 'block');
  assert.equal((await explain('https://notstatic.example/path')).rule, 2);
  assert.equal((await explain('https://notstatic.example/path')).limited.used, 0);
  assert.equal((await explain('https://x.example/', 'default')).outside, 'no-pool');
  assert.equal((await explain('http://127.0.0.1/')).outside, 'direct-host');
  assert.equal(lab.asked.length, count);
  const status = await ask({ action: 'status', days: 3 });
  assert.ok(Array.isArray(status.traffic.days));
  assert.equal(status.rules.length, 2);
  await ask({ action: 'rules', op: 'set', rules: [] });
  assert.deepEqual((await ask({ action: 'rules', op: 'get' })).rules, []);
});

test('#137 delayed pool admission refuses a second profile if only one node answers', async t => {
  const { s, lab, ask, dead } = await rig(t);
  await ask({ action: 'assign', profile: 'blog', node: 'direct' });
  const current = lab.at('shop');
  for (const node of lab.pool.nodes()) if (node.name !== current) dead.add(node.name);
  await ask({ action: 'assign', profile: 'delayed', node: 'auto' });
  await assert.rejects(lab.pool.endpoint('delayed'), { code: 'EXIT_IN_USE' });
  assert.equal(lab.at('shop'), current);
  await assert.rejects(ask({ action: 'settings', maxProfilesPerExit: 2 }), /purpose/i);
  await ask({ action: 'settings', maxProfilesPerExit: 2, sharingPurpose: 'Separate test storage' });
  await lab.pool.endpoint('delayed');
  assert.equal(lab.at('delayed'), current);
  assert.equal(s.config.network?.maxProfilesPerExit, 2);
});

test('#137 an account that has its place is not cut off when it changes to the only other node', async t => {
  const { lab, ask } = await rig(t);
  await ask({ action: 'assign', profile: 'blog', node: 'direct' });
  await ask({ action: 'assign', profile: 'late', node: 'auto' });
  await lab.pool.endpoint('late');
  assert.deepEqual([lab.at('shop'), lab.at('late')], ['US own', 'JP own']);
  assert.equal(await lab.pool.rotate('late'), true);
  assert.equal(lab.at('late'), 'US own');
  await lab.pool.start();
  await lab.pool.endpoint('late');
  assert.deepEqual([lab.at('shop'), lab.at('late')], ['US own', 'US own']);
});

test('#378 visitors can be created explicitly or with a new public assignment, never over an account', async t => {
  const { s, config, ask, lab, saved } = await rig(t);
  config.network!.maxProfilesPerExit = 4;
  await createProfile(s, 'reader', { anonymous: true });
  assert.ok(keepsNoSignIns(config, 'reader'));
  await ask({ action: 'assign', profile: 'reader', node: 'public' });
  await ask({ action: 'assign', profile: 'one-step', node: 'public' });
  await lab.pool.endpoint('one-step');
  assert.ok(keepsNoSignIns(config, 'one-step'));
  assert.equal((saved() as any).profiles['one-step'].cookies.anonymous, true);
  await assert.rejects(ask({ action: 'assign', profile: 'shop', node: 'public' }), /no sign-ins/);
  await assert.rejects(createProfile(s, 'shop', { anonymous: true }), /already/);
  assert.ok(!keepsNoSignIns(config, 'shop'));
  mkdirSync(profileDataDir({ ...config, profiles: { orphan: {} } }, 'orphan'), { recursive: true });
  await assert.rejects(createProfile(s, 'orphan', { anonymous: true }), /stored data/);
  await assert.rejects(ask({ action: 'assign', profile: 'orphan', node: 'public' }), /stored data/);
});

/** The console's files in the language they are written in, without a page around them. */
function consoleOf(...files: string[]): any {
  const page: any = { WaymarkI18n: createTranslator('zh-CN'), document: { addEventListener: () => undefined }, addEventListener: () => undefined };
  page.window = page;
  for (const file of ['labels.js', ...files]) vm.runInNewContext(readFileSync(`src/app/shell/${file}`, 'utf8'), page);
  return page;
}

/** Two accounts and a profile that collects, on a pool with two nodes of the person's own and three of a public list. `more` is served besides. */
async function rig(t: TestContext, more: PoolLab['web'] = {}) {
  const root = mkdtempSync(join(tmpdir(), 'wm-exits-')), settingsFile = join(root, 'settings.json');
  const profiles = { shop: { proxy: 'pool:region:US' }, blog: { proxy: 'pool:auto' }, 'collect-1': { proxy: 'pool:public', cookies: { anonymous: true } } }, network = { subscriptions: [OWN], publicLists: [{ url: LIST }] };
  writeFileSync(settingsFile, JSON.stringify({ profiles, network }));
  const config = { profiles: structuredClone(profiles), settingsFile, network: networkSettings(network), browser: { userDataDir: root, engine: 'chrome' }, storage: { dataDir: root }, capabilities: {} } as unknown as AppConfig;
  const dead = new Set<string>();
  const lab = await poolLab(network, [['shop', 'region:US'], ['blog', 'auto'], ['collect-1', 'public']], {
    web: Object.assign(more, { [OWN]: clash('US own|us.own', 'JP own|jp.own'), [LIST]: clash('US 1|us1.free', 'US 2|us2.free', 'DE 3|de3.free') }), delays: name => dead.has(name) ? undefined : 20
  });
  Object.assign((lab.pool as unknown as { deps: object }).deps, { exits: nodeExits(config), anonymous: (profile: string) => keepsNoSignIns(config, profile) });
  openExits(config, profile => lab.pool.selected(profile));
  useSecretStore(fakeSecretStore(root, join(root, 'os-keys')).store);
  t.after(async () => { await lab.done(); closeProfileStores(); removeDir(root); });
  await lab.pool.start();
  await lab.settled();
  const s = { config, pool: lab.pool, assertNotPaused() {}, updatingProfiles: new Set(), openingProfiles: new Map(), profileContexts: new Map(), pages: new Map(), externalEngines: { closeProfile: async () => undefined } } as unknown as RuntimeState;
  const ask = (body: object) => networkAction(s, body) as Promise<any>;
  /** What the pages hold (read() of console-network.js), and the route of one profile in it. */
  const read = async () => { const [status, { nodes }] = await Promise.all([ask({ action: 'status' }), ask({ action: 'nodes', limit: 1000 })]); return { status, nodes, route: (name: string) => status.profiles.find((item: { profile: string }) => item.profile === name) }; };
  return { config, s, lab, dead, ask, read, saved: () => JSON.parse(readFileSync(settingsFile, 'utf8')) as { network: { subscriptions?: string[]; publicLists?: Array<{ url: string }> } } };
}

test('#321 an account is offered no public node, and a profile without sign-ins all of them', async t => {
  const { config, read } = await rig(t), X = consoleOf('console-network.js').WaymarkExits, state = await read();
  const listed = new Map(publicProfileSettings(config).map(item => [item.name, item as { anonymous?: boolean }]));
  assert.deepEqual(['default', 'shop', 'blog', 'collect-1'].map(name => listed.get(name)!.anonymous), [undefined, undefined, undefined, true], 'the pages learn from the settings which profile keeps no sign-ins');
  const account = X.poolFor(state, listed.get('shop')!.anonymous), collector = X.poolFor(state, listed.get('collect-1')!.anonymous);
  assert.deepEqual([...account.nodes].map(node => node.name).sort(), ['JP own', 'US own']);
  assert.deepEqual([account.any, account.shared, Object.fromEntries(account.regions)], [true, 0, { US: 1, JP: 1 }], 'the counts of the regions are of what it may have');
  assert.deepEqual([collector.nodes.length, collector.shared, Object.fromEntries(collector.regions)], [5, 3, { US: 3, JP: 1, DE: 1 }]);

  const only = { status: { ...state.status, subscriptions: [] }, nodes: state.nodes.filter((node: { publicList?: number }) => node.publicList) };
  assert.deepEqual([X.poolFor(only).any, X.poolFor(only, true).any], [false, true], 'a pool of public lists has nothing for an account');
  assert.equal(X.poolFor({ status: { ...only.status, publicLists: undefined, subscriptions: [{}] }, nodes: [] }).any, true, 'its nodes are not known before it runs, and it is offered all the same');
});

test('#321 a public node is refused to an account in words, by its name and as a kind', async t => {
  const { ask, read, config } = await rig(t), X = consoleOf('console-network.js').WaymarkExits;
  const free = (await read()).nodes.find((node: { publicList?: number }) => node.publicList).name;
  for (const node of [free, 'public', 'region:DE']) {
    const error = await ask({ action: 'assign', profile: 'shop', node }).then(() => undefined, (problem: { data?: { reason?: string }; message: string }) => ({ reason: problem.data?.reason, message: problem.message }));
    assert.equal(error?.reason, 'node-anonymous-only', node);
    for (const words of [X.reasonOf(error), X.refused(error)]) assert.ok(HAN.test(words) && !/[a-z]/i.test(words), words);
  }
  assert.equal(config.profiles!.shop.proxy, 'pool:region:US', 'nothing was changed');
  assert.match(X.exitText({ route: 'pool:public' }, {}, true), />代理池 · 公开节点</);
});

test('#321 an account with nothing but public nodes left says so; it does not connect for ever, and shares no exit with another like it', async t => {
  const { ask, read, lab, dead } = await rig(t), X = consoleOf('console-network.js').WaymarkExits;
  const before = await read();
  for (const name of ['shop', 'blog', 'collect-1']) assert.ok(before.route(name).node, `${name} has a node`);
  assert.equal(X.lacks(before, {}, before.route('shop')), '');
  await ask({ action: 'remove', subscription: 1 });
  const after = await read(), shop = after.route('shop'), blog = after.route('blog');
  assert.deepEqual([shop.node, blog.node], [undefined, undefined]);
  assert.deepEqual([X.lacks(after, {}, shop), X.lacks(after, {}, blog)], ['public', 'public']);
  assert.deepEqual([shop.sharedExit, blog.sharedExit], [undefined, undefined], 'two that have none do not leave through the same one');
  assert.match(X.exitText(shop, {}, true, 'public'), /没有可用的节点/);
  assert.doesNotMatch(X.exitText(shop, {}, true, 'public'), /连接中/);
  assert.equal(X.lacks(after, { anonymous: true }, { route: 'pool:region:US' }), '', 'one without sign-ins may still get one');
  assert.equal(X.lacks(after, { anonymous: true }, { route: 'pool:region:SG' }), 'none');
  assert.equal(X.lacks({ ...after, status: { ...after.status, pool: { state: 'idle' } } }, {}, shop), '', 'of a pool that sleeps nothing is known');
  assert.equal(X.lacks(after, {}, { route: 'system' }), '');
  for (const { name } of after.nodes) dead.add(name);
  await ask({ action: 'test' });
  await waitFor(() => lab.pool.jobs.status()?.state === 'complete', 'the health job');
  assert.equal(X.lacks(await read(), { anonymous: true }, { route: 'pool:public' }), 'none', 'nodes that do not answer are none');
});

test('#321 the only public list can be removed although the profiles that collect leave through it; accounts on the pool keep it', async t => {
  const { ask, read, config } = await rig(t), X = consoleOf('console-network.js').WaymarkExits;
  await ask({ action: 'remove', subscription: 1 });
  const error = await ask({ action: 'remove', publicList: 1 }).then(() => undefined, (problem: { data?: { reason?: string }; message: string }) => ({ reason: problem.data?.reason, message: problem.message }));
  assert.equal(error?.reason, 'pool-in-use');
  assert.match(error!.message, /Profiles shop, blog still leave/, 'it names the accounts, and none that nobody made');
  assert.ok(HAN.test(X.reasonOf(error)));
  for (const profile of ['shop', 'blog']) await ask({ action: 'assign', profile, node: 'system' });
  await ask({ action: 'remove', publicList: 1 });
  const { status, route } = await read();
  assert.deepEqual([status.configured, status.publicLists, route('collect-1').route], [false, undefined, 'pool:public']);
  assert.equal(config.profiles!['collect-1'].proxy, 'pool:public', 'src/ecosystem/collect/visitors.ts gives it another way when it is used');
});

test('what the settings hold of the pool has a line among what an upgrade keeps, and so has what was collected', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-kept-')), file = join(dir, 'settings.json');
  writeFileSync(file, JSON.stringify({ profiles: { a: {} }, network: { subscriptions: [OWN], publicLists: [{ url: LIST }], nodes: ['x'] } }));
  const { proxyRules: _rules, ...counted } = STATE_REGISTRY.find(({ id }) => id === 'settings')!.count!([file]);
  removeDir(dir);
  const { WaymarkStored } = consoleOf('patch.js', 'console-list.js', 'console-state.js');
  const kept = (id: string, counts: object) => WaymarkStored.kept({ now: { items: [{ id, counts, place: '' }] }, upgrades: [] }) as string, none = kept('settings', {});
  assert.deepEqual(Object.keys(counted).filter(name => kept('settings', { [name]: 41 }) === none), [], 'add each to ROWS in console-state.js');
  assert.match(kept('collected', { collectedItems: 12519 }), /采集到的内容<\/dt><dd>12519 条/);
});

test('#321 the server keeps public nodes from accounts by itself, also while the pool sleeps, and for whoever asks', async t => {
  const { ask, lab } = await rig(t), refused = (body: object) => ask(body).then(() => undefined, (error: { data?: { reason?: string }; message: string }) => error.data?.reason ?? error.message);
  assert.match((await refused({ action: 'add', public: true, nodes: 'trojan://secret@free.example:443#X' }))!, /A public list is an address/);
  const { node } = (await ask({ action: 'status' })).profiles.find((item: { profile: string }) => item.profile === 'collect-1');
  const { exit } = await ask({ action: 'rotate', profile: 'collect-1' });
  assert.notEqual(exit.node, node, 'a profile on public nodes can have another one');
  await lab.pool.close();
  assert.equal(await refused({ action: 'assign', profile: 'shop', node: 'public' }), 'node-anonymous-only', 'said before the pool runs');
});

test('#330 the visitors of the collector hold no subscription back: a person made none of them', async t => {
  const { ask, config } = await rig(t);
  Object.assign(config.profiles!['collect-1'], { proxy: 'pool:auto' });
  for (const name of ['shop', 'blog']) delete config.profiles![name].proxy;
  await ask({ action: 'remove', publicList: 1 });
  assert.equal((await ask({ action: 'remove', subscription: 1 })).nodes, 0);
});

test('#321 an address is kept as a public list only where somebody says so, or where it names lists', async t => {
  const HICCUP = 'https://secret-provider.example/sub?token=t2', MOVED = 'https://secret-provider.example/old?token=t3', SITE = 'https://free.example/feed';
  const nodes = clash('Paid|paid.example'), served: PoolLab['web'] = { [MOVED]: { moved: 'https://new.example/sub?token=t3' }, 'https://new.example/sub?token=t3': nodes, [SITE]: '<rss><item><link>https://free.example/a.yaml</link></item></rss>', 'https://free.example/a.yaml': clash('F|f.example') };
  const { ask, saved, lab } = await rig(t, served), X = consoleOf('console-network.js').WaymarkExits, before = JSON.stringify(saved());
  // The provider answers with an error first, and a second later as ever.
  const { fetch: usual } = (lab.pool as unknown as { deps: { fetch: typeof fetch } }).deps;
  let asked = 0;
  Object.assign((lab.pool as unknown as { deps: object }).deps, { fetch: async (url: string, init?: RequestInit) => url === HICCUP ? new Response(asked++ ? nodes : 'busy', { status: asked === 1 ? 503 : 200 }) : await usual(url, init) });
  for (const url of [HICCUP, MOVED]) {
    const error = await ask({ action: 'add', url }).then(() => undefined, (problem: { data?: { reason?: string }; message: string }) => ({ reason: problem.data?.reason, message: problem.message, text: JSON.stringify(problem) }));
    assert.equal(error?.reason, 'feed-not-public');
    assert.doesNotMatch(`${error!.message}${error!.text}`, /secret-provider|new\.example|token/, 'the address is a key');
    assert.ok(HAN.test(X.reasonOf(error)));
    assert.equal(JSON.stringify(saved()), before, 'nothing is saved');
  }
  assert.equal((await ask({ action: 'add', url: HICCUP })).added, 1);
  assert.deepEqual(saved().network.subscriptions?.length, 2, 'and the next try makes it the subscription it is');
  assert.deepEqual((await ask({ action: 'add', url: SITE })).publicList, 2, 'a page that names lists says by itself what it is');
});

test('#321 only the setting says who keeps no sign-ins, whatever a profile is called', async t => {
  const { config, s, lab, ask } = await rig(t);
  await networkAction(s, { action: 'settings', maxProfilesPerExit: 9, sharingPurpose: 'Test profile isolation' });
  await updateProfile(s, 'anon-shop', { proxy: 'pool:auto' });
  await lab.pool.endpoint('anon-shop');
  assert.ok(!lab.told.some(({ profile, node }) => profile === 'anon-shop' && / #/.test(node)), 'somebody may well sign in there');
  assert.equal(await ask({ action: 'assign', profile: 'anon-shop', node: 'public' }).then(() => undefined, (error: { data?: { reason?: string } }) => error.data?.reason), 'node-anonymous-only');
  assert.equal(publicProfileSettings(config).find(({ name }) => name === 'anon-shop')!.anonymous, undefined);

  // Its settings are replaced: what kept no sign-ins is an account from now on, before any page asks for its port.
  await lab.pool.endpoint('collect-1');
  assert.match(lab.at('collect-1'), / #/);
  lab.told.length = 0;
  assert.deepEqual((await importProfiles(s, [{ name: 'collect-1', options: { proxy: 'pool:auto', cookies: { anonymous: false } } }])).updated, ['collect-1']);
  await waitFor(() => lab.at('collect-1').endsWith(' own'), 'a node of the person\'s own');
  assert.equal(lab.told[0].node, 'REJECT', 'and closed until then');

  const pool = createNetworkPool(config, () => undefined), { anonymous } = (pool as unknown as { deps: { anonymous(profile: string): boolean } }).deps;
  config.profiles!['collect-2'] = { cookies: { anonymous: true } };
  assert.deepEqual(['anon-shop', 'shop', 'collect-1', 'collect-2'].map(anonymous), [false, false, false, true], 'so it is wired');
  await pool.close();
  // The visitors begin at rest, also after a run that was cut off; nobody else does.
  replaceProfiles(config, { ...config.profiles, 'collect-2': { proxy: 'pool:auto', cookies: { anonymous: true } }, guest: { proxy: 'pool:auto', cookies: { anonymous: true } } });
  const next = createNetworkPool(config, () => undefined);
  assert.deepEqual(['collect-1', 'collect-2', 'guest'].map(name => [next.rests(name), next.selected(name)]), [[false, undefined], [true, 'REJECT'], [false, undefined]]);
  await next.close();
});

test('#321 a profile that is made, imported or taken back with a route into the pool has it at once', async t => {
  const { s, lab } = await rig(t), { pool } = lab;
  await networkAction(s, { action: 'settings', maxProfilesPerExit: 4, sharingPurpose: 'Test profile import' });
  await createProfile(s, 'made', { options: { proxy: 'pool:auto' } });
  assert.equal(pool.routeOf('made'), 'auto');
  await pool.endpoint('made');
  await trashProfile(s, 'made');
  assert.equal(pool.routeOf('made'), undefined);
  await restoreProfile(s, 'made');
  assert.equal(pool.routeOf('made'), 'auto');
  const { failed } = await importProfiles(s, [{ name: 'taken', options: { proxy: 'pool:region:US' } }]);
  assert.deepEqual([failed, pool.routeOf('taken')], [[], 'region:US']);
});

test('#330 a visitor at rest leaves through nothing: an account may have its node, and the console does not say that it connects', async t => {
  const { ask, lab, read, dead } = await rig(t), X = consoleOf('console-network.js').WaymarkExits;
  await ask({ action: 'remove', publicList: 1 });
  await ask({ action: 'assign', profile: 'blog', node: 'system' });
  await ask({ action: 'assign', profile: 'collect-1', node: 'JP own' });
  assert.equal(await ask({ action: 'assign', profile: 'blog', node: 'JP own' }).then(() => undefined, (error: { code?: string }) => error.code), 'EXIT_IN_USE');
  await lab.pool.rest('collect-1');
  await ask({ action: 'assign', profile: 'blog', node: 'JP own' });
  await lab.pool.endpoint('blog');
  const { route } = await read();
  assert.deepEqual([route('blog').node, route('collect-1').node, route('collect-1').resting, route('collect-1').sharedExit], ['JP own', undefined, true, undefined]);
  assert.match(X.exitText(route('collect-1'), {}, true, ''), /用时启动/);
  assert.equal(dead.size, 0);
});
