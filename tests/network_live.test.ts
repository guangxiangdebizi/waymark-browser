import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { host } from '../src/platform.js';
import { connectionOptions } from '../src/audit/Actor.js';
import { networkSettings } from '../src/core/networkSettings.js';
import type { LaunchCore } from '../src/browser/network/mihomo.js';
import { NetworkPool } from '../src/browser/network/Pool.js';
import { distinctNodes, parseSubscription, regionOfSelector } from '../src/browser/network/subscriptions.js';
import { summarizeArgs } from '../src/mcp/server.js';

const feedOf = (...nodes: Array<[string, string, string]>) => `proxies:\n${nodes.map(([name, region, host]) => `  - { name: ${name}, region: ${region}, type: http, server: ${host}, port: 80 }`).join('\n')}\n`;
const FEEDS: Record<string, string> = {
  'https://one.example/sub?token=t1': feedOf(['US A', 'US', 'a.example'], ['US B', 'US', 'b.example'], ['JP A', 'JP', 'c.example']),
  'https://two.example/sub?token=t2': feedOf(['US A', 'US', 'other.example'], ['SG A', 'SG', 'd.example'])
};
const [ONE, TWO] = Object.keys(FEEDS);

/** A core that keeps what it is told, with delays by node name. */
async function lab(settings: Parameters<typeof networkSettings>[0], selectors: Array<[string, string]>, delays: Record<string, number | undefined>) {
  const dir = await mkdtemp(join(tmpdir(), 'wm-live-'));
  const picks = new Map<string, string>(), closed: string[] = [], checked: string[] = [], log: string[] = [];
  let configs = 0, stops = 0, pool: NetworkPool;
  const nameOf = (id: string) => pool.nodes().find(node => node.id === id)?.name ?? '';
  const launch: LaunchCore = async () => ({
    stop: async () => { stops++; },
    request: async (path, data, method) => {
      if (path.startsWith('/configs')) { configs++; picks.clear(); return new Response(null, { status: 204 }); }
      if (path.includes('/delay?')) { const name = nameOf(path.split('/')[2]), delay = delays[name]; checked.push(name); return delay === undefined ? new Response(null, { status: 504 }) : Response.json({ delay }); }
      if (path === '/connections') return Response.json({ connections: [{ id: 'c-p', metadata: { inboundName: 'wm-p' } }, { id: 'c-q', metadata: { inboundName: 'wm-q' } }] });
      if (method === 'DELETE') { closed.push(path); return new Response(null, { status: 204 }); }
      picks.set(path.slice('/proxies/wm-'.length), (data as { name: string }).name);
      return new Response(null, { status: 204 });
    }
  });
  pool = new NetworkPool(dir, networkSettings(settings), new Map(selectors), { launch, log: event => log.push(event.action), fetch: async url => { const text = FEEDS[String(url)]; if (!text) throw new Error('offline'); return new Response(text); } });
  const at = (profile: string) => nameOf(picks.get(profile) ?? '');
  return { dir, pool, closed, checked, log, at, count: () => ({ configs, stops }), done: async () => { await pool.close(); await rm(dir, { recursive: true, force: true }); } };
}

test('a profile joins, moves and leaves the running pool; another one keeps its port and node all the while', async () => {
  const delays: Record<string, number | undefined> = { 'US A': 300, 'US B': 100, 'JP A': 50 };
  const s = await lab({ subscriptions: [ONE] }, [['p', 'US A']], delays);
  try {
    const port = await s.pool.endpoint('p');
    assert.equal(s.at('p'), 'US A');
    s.pool.setRoute('q', 'region:us');
    assert.notEqual(await s.pool.endpoint('q'), port, 'its own port');
    assert.equal(s.at('q'), 'US B', 'the fastest of the region that is free');
    assert.equal(s.at('p'), 'US A', 'the reload put the other profile back');
    const { configs } = s.count();
    assert.deepEqual(await s.pool.reroute('p', 'JP A'), { node: 'JP A', region: 'JP', delay: 50 });
    assert.equal(s.at('p'), 'JP A');
    assert.equal(await s.pool.endpoint('p'), port, 'the browser keeps its address, and so its tabs');
    assert.equal(s.count().configs, configs, 'a move inside the pool reloads nothing');
    assert.deepEqual(s.closed, ['/connections/c-p'], 'only its own old connections are cut');
    delays['US B'] = undefined; delays['US A'] = undefined;
    assert.equal(await s.pool.reroute('p', 'region:US'), undefined, 'no node there answers');
    assert.equal(s.at('p'), 'JP A', 'so it stays');
    assert.equal(s.pool.routeOf('p'), 'JP A');
    s.pool.setRoute('q', undefined);
    await assert.rejects(s.pool.endpoint('q'), /no managed proxy/);
  } finally { await s.done(); }
});

test('rotation leaves the present node; auto takes the fastest', async () => {
  const s = await lab({ subscriptions: [ONE] }, [['p', 'auto']], { 'US A': 300, 'US B': 100, 'JP A': 50 });
  try {
    await s.pool.endpoint('p');
    assert.equal(s.at('p'), 'JP A');
    assert.equal((await s.pool.reroute('p', 'auto', true))?.node, 'US B');
    assert.equal(s.at('p'), 'US B');
  } finally { await s.done(); }
});

test('feeds and own nodes come and go without a restart; equal names from two providers stay apart', async () => {
  const s = await lab({ subscriptions: [ONE] }, [['p', 'US A']], { 'US A': 10, 'US B': 20, 'JP A': 30, 'US A (2)': 40, 'SG A': 50, Mine: 60 });
  try {
    await s.pool.endpoint('p');
    await s.pool.configure(networkSettings({ subscriptions: [ONE, TWO], nodes: ['http://user:pass@own.example:8080#Mine'] }));
    assert.deepEqual(s.pool.nodes().map(node => [node.name, node.subscription]), [['Mine', undefined], ['US A', 1], ['US B', 1], ['JP A', 1], ['US A (2)', 2], ['SG A', 2]]);
    assert.equal(s.at('p'), 'US A');
    assert.ok(!/example|pass/.test(JSON.stringify(s.pool.nodes())), 'lists name no host and no password');
    // The first feed goes; what is known of the second moves to its new position, although it cannot be read just now.
    const text = FEEDS[TWO]; delete FEEDS[TWO];
    try { await s.pool.configure(networkSettings({ subscriptions: [TWO] })); } finally { FEEDS[TWO] = text; }
    assert.deepEqual(s.pool.nodes().map(node => [node.name, node.subscription]), [['US A', 1], ['SG A', 1]]);
    await s.pool.configure(networkSettings({}));
    assert.equal(s.pool.status().state, 'idle');
    assert.equal(s.count().stops, 1, 'an empty pool runs no core');
  } finally { await s.done(); }
});

test('a port answers only once its profile is on a node of the present choice', async () => {
  const s = await lab({ subscriptions: [ONE], maxProfilesPerExit: 2, sharingPurpose: 'Test two ports' }, [['p', 'US A']], { 'US A': 10, 'US B': 20, 'JP A': 30 });
  try {
    await s.pool.endpoint('p');
    s.pool.setRoute('q', 'JP A');
    await s.pool.endpoint('q');
    assert.equal(s.at('q'), 'JP A', 'a new profile is never handed a port without a node');
    // As an edit of the settings file does it: no move was asked for, only the choice is another one.
    s.pool.setRoute('p', 'JP A');
    await s.pool.endpoint('p');
    assert.equal(s.at('p'), 'JP A');
    s.pool.setRoute('p', 'gone');
    await s.pool.endpoint('p');
    assert.equal(s.at('p'), '', 'a choice that cannot be met is closed, not left on the old node');
  } finally { await s.done(); }
});

test('a choice made while another is being checked wins', async () => {
  const s = await lab({ subscriptions: [ONE] }, [['p', 'auto']], { 'US A': 10, 'US B': 20, 'JP A': 30 });
  try {
    await s.pool.endpoint('p');
    const rotating = s.pool.reroute('p', 'auto', true);
    s.pool.setRoute('p', 'JP A');
    assert.equal(await rotating, undefined);
    await s.pool.endpoint('p');
    assert.deepEqual([s.pool.routeOf('p'), s.at('p')], ['JP A', 'JP A']);
  } finally { await s.done(); }
});

test('a change that could not be saved leaves the profile where it was', async () => {
  const s = await lab({ subscriptions: [ONE] }, [['p', 'auto']], { 'US A': 10, 'US B': 20, 'JP A': 30 });
  try {
    await s.pool.endpoint('p');
    const putBack = s.pool.capture('p');
    await s.pool.reroute('p', 'JP A');
    await putBack();
    assert.deepEqual([s.pool.routeOf('p'), s.at('p')], ['auto', 'US A']);
  } finally { await s.done(); }
});

test('a feed removed while feeds are read stays removed, and one added is read', async () => {
  const s = await lab({ subscriptions: [ONE] }, [['p', 'auto']], { 'US A': 10, 'SG A': 20 });
  try {
    const starting = s.pool.endpoint('p');
    await s.pool.configure(networkSettings({ subscriptions: [TWO] }));
    await starting;
    assert.deepEqual(s.pool.nodes().map(node => [node.name, node.subscription]), [['US A', 1], ['SG A', 1]]);
  } finally { await s.done(); }
});

test('an own node with the name of a feed\'s node does not take its place', async () => {
  const s = await lab({ subscriptions: [ONE] }, [['p', 'US A']], { 'US A': 10, 'US A (2)': 10, 'US B': 20, 'JP A': 30 });
  try {
    await s.pool.endpoint('p');
    const before = s.pool.nodes().find(node => node.usedBy.includes('p'))!.id;
    await s.pool.configure(networkSettings({ subscriptions: [ONE], nodes: ['http://mine.example:1#US%20A'] }));
    const now = s.pool.nodes().find(node => node.usedBy.includes('p'))!;
    assert.deepEqual([now.id, now.subscription], [before, 1], 'still the provider\'s server');
  } finally { await s.done(); }
});

test('between reads of the feeds only nodes in use are checked, and others when one of those fails', async t => {
  // Multiple checks may finish during the same tick of the host clock.
  t.mock.method(host, 'uptimeMs', () => 12_345);
  const delays: Record<string, number | undefined> = { 'US A': 10, 'US B': 20, 'JP A': 30 };
  const s = await lab({ subscriptions: [ONE] }, [['p', 'region:US']], delays);
  try {
    await s.pool.endpoint('p');
    s.checked.length = 0;
    await s.pool.start();
    assert.deepEqual(s.checked, ['US A']);
    delays['US A'] = undefined;
    await s.pool.start();
    assert.deepEqual(s.checked, ['US A', 'US A', 'US B', 'US A'], 'its region only, and its own once more before the account leaves it');
    assert.equal(s.at('p'), 'US B');
  } finally { await s.done(); }
});

test('selectors, names and pasted nodes', () => {
  const [unnamed] = parseSubscription('http://user:pw@203.0.113.9:8080');
  assert.ok(!/203|8080/.test(unnamed.name), 'a node without a name does not show its host');
  assert.deepEqual(parseSubscription('ss://YWVzLTI1Ni1nY206cHc=@h.example:1#direct').map(node => node.name), ['direct (node)'], 'no name means something else');
  assert.equal(regionOfSelector('region:jp'), 'JP');
  assert.equal(regionOfSelector('Region North'), undefined);
  const [first] = parseSubscription('ss://YWVzLTI1Ni1nY206cHc=@h.example:1#X');
  assert.equal(distinctNodes([first, first]).length, 1, 'the same server twice is one node');
  assert.throws(() => networkSettings({ nodes: [''] }), /network\.nodes/);
});

test('a subscription address never reaches the ledger', () => {
  const summary = JSON.stringify(summarizeArgs('network', { action: 'add', url: 'https://p.example/path-token/sub?token=x', nodes: 'ss://secret' }));
  assert.ok(!/path-token|p\.example|secret/.test(summary), summary);
});

test('a connection asks for its pace and its replies in the address or a header', () => {
  assert.deepEqual(connectionOptions({}, { pace: 'fast', changes: 'off' }), { replyChanges: false, pace: 'fast' });
  assert.deepEqual(connectionOptions({ 'x-waymark-pace': 'fast' }), { pace: 'fast' });
  assert.deepEqual(connectionOptions({}, { pace: 'warp', changes: 'on' }), {});
});

test('on Windows the core archive is opened by the system\'s own tar, whatever the PATH holds', async () => {
  assert.match(await readFile('src/browser/network/coreInstall.ts', 'utf8'), /SystemRoot.*'System32', 'tar\.exe'/);
});
