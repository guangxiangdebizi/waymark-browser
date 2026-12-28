import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { policyOf, decide, presets, ruleKey } from '../src/core/roadPolicy.js';
import { networkSettings } from '../src/core/networkSettings.js';
import { coreConfig } from '../src/browser/network/poolConfig.js';
import { ProbeGate } from '../src/browser/network/healthJobs.js';
import { RoadPlan } from '../src/browser/network/roads.js';
import { RoadUsage } from '../src/browser/network/roadUsage.js';
import { parseSubscription } from '../src/browser/network/subscriptions.js';
import { clash, poolLab } from './fixtures/poolLab.js';

const adapters = { interfaces: ['wifi', 'vpn'], physical: 'wifi', system: 'vpn', virtual: true };
const make = (data: unknown) => new RoadPlan(networkSettings(data), adapters, {}, new ProbeGate(), () => false);
const nodes = parseSubscription(clash('one|one.example'));
const listeners = [{ profile: 'p', port: 5001, selector: 'auto' }];
const frame = { control: 5000, secret: 'fixture', listeners, survey: [5002] };

test('a pinned node reachable only on a destination rule is admitted but the default waits (#388)', async t => {
  const lab = await poolLab({ underlay: 'direct', rules: [{ when: { domainSuffix: ['example.test'] }, underlay: 'system' }],
    nodes: [clash('one|one.example')], checkEgress: false }, [['p', 'one']], {
    web: {}, adapters: async () => adapters, delays: (_, variant) => variant?.['interface-name'] ? undefined : 20
  });
  t.after(() => lab.done());
  await lab.pool.endpoint('p');
  assert.equal(lab.at('p'), 'one');
  assert.deepEqual([lab.pool.path('p').waiting, lab.pool.path('p').held], [true, 'node']);
  await lab.pool.start();
  assert.equal(lab.at('p'), 'one');
});

test('without a pool node a named first hop is the outbound, not a dialer on DIRECT (#388)', async () => {
  const plan = make({ underlay: 'via:first', hops: { first: { type: 'http', port: 12345 } } });
  const own = [{ ...listeners[0], selector: 'none' }];
  await plan.allocate(own);
  const config = JSON.parse(coreConfig({ ...frame, listeners: own, plan }).full([]));
  assert.deepEqual(config.proxies.find((p: any) => p.name === 'own-line'), { name: 'own-line', type: 'http', server: '127.0.0.1', port: 12345 });
  plan.dispose();
});

test('empty rules restore the exact legacy bare, full and validation payloads (#388)', async () => {
  const plan = make({ rules: [], hops: {} });
  await plan.allocate(listeners);
  const config = coreConfig({ ...frame, plan });
  const header = { 'allow-lan': false, 'external-controller': '127.0.0.1:5000', secret: 'fixture', mode: 'rule', 'log-level': 'silent',
    'geo-auto-update': false, profile: { 'store-selected': false }, rules: ['MATCH,REJECT'] };
  const legacy = { ...header, listeners: ['wm-p', 'survey-0'].map((name, i) => ({ name, type: 'http', listen: '127.0.0.1', port: 5001 + i, proxy: name })) };
  const groups = (...ids: string[]) => legacy.listeners.map(({ name }) => ({ name, type: 'select', proxies: ['REJECT', ...ids] }));
  assert.equal(config.bare(), JSON.stringify({ ...legacy, 'proxy-groups': groups() }));
  assert.equal(config.full(nodes), JSON.stringify({ ...legacy, proxies: [nodes[0].proxy], 'proxy-groups': groups(nodes[0].id) }));
  assert.equal(config.question(nodes), JSON.stringify({ ...header, proxies: [nodes[0].proxy, { name: 'end' }] }));
  plan.dispose();
});

test('first enabled matching rule wins; no host substrings, secrets or unknown conditions (#388)', () => {
  const policy = policyOf({ rules: [
    { name: 'skip', enabled: false, underlay: 'block' },
    { name: 'media', when: { virtual: true, purpose: 'download', domainSuffix: ['files.test', 'cdn.test'] }, underlay: 'direct' },
    { name: 'account', when: { kind: 'account' }, underlay: 'block' }
  ] });
  const read = (host: string) => decide(policy, { host, virtual: true, purpose: 'download' });
  assert.equal(read('A.Files.Test.').rule, 2);
  assert.equal(read('notfiles.test').rule, 3);
  assert.equal(read('files.test.invalid').underlay, 'block');
  assert.throws(() => policyOf({ rules: [{ name: 'bad', underlay: 'via:missing' }] }), /rule-road/);
  assert.throws(() => networkSettings({ hops: { first: { type: 'http', port: 3128, password: 'never' } } }), /rule-hop/);
  assert.throws(() => networkSettings({ rules: [{ name: 'bad', underlay: 'system', limit: { bytesPerDay: -1 } }] }), /rule-limit/);
});

test('preset uses a checked fallback on the same pinned node, with separate selection groups (#388)', async t => {
  const lab = await poolLab({ ...presets[2], nodes: [clash('one|one.example')], checkEgress: false }, [['p', 'one']], {
    web: {}, adapters: async () => adapters, delays: (_, variant) => variant?.['interface-name'] ? undefined : 20
  });
  t.after(() => lab.done());
  await lab.pool.endpoint('p');
  assert.equal(lab.at('p'), 'one');
  assert.equal(lab.pool.nodes('p')[0].delay, null);
  assert.equal(lab.config().listeners?.filter(l => l.name.endsWith('-p')).length, 2);
  assert.equal(lab.pool.selected('p'), lab.pool.nodes()[0].id);
});

test('daily budgets follow rule semantics through renames, restarts and local midnight (#388)', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wm-usage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let day = '2026-12-27';
  const first = new RoadUsage(root, () => day);
  await first.ready;
  assert.ok(first.meter('direct', 'a')('download', 900));
  assert.ok(first.meter('direct', 'b', 1000)('upload', 100));
  assert.ok(!first.meter('direct', 'a', 900)('download', 1));
  assert.equal(first.spent('direct', 'b'), 100);
  assert.equal(ruleKey({ name: 'a', underlay: 'direct' }), ruleKey({ name: 'b', underlay: 'direct' }));
  await first.flush();
  const next = new RoadUsage(root, () => day);
  await next.ready;
  assert.equal(next.spent('direct'), 1000);
  day = '2026-12-28';
  assert.ok(next.meter('direct', 'b', 1000)('download', 5));
  assert.equal(next.spent('direct'), 5);
  assert.equal(next.history(2).length, 3);
  await next.flush();
});
