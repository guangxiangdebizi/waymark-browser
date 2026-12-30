import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { statSync } from 'node:fs';
import { request } from 'node:http';
import { connect } from 'node:net';
import test from 'node:test';
import { newRecord } from '../src/ecosystem/recipes/journal.js';
import { existingRecipes } from '../src/ecosystem/recipes/service.js';
import { accessServer, type Reply } from './fixtures/accessServer.js';

// #112: the local control plane told no caller from another. This file uses the server from outside only, so it also
// runs against a build without access control, where it fails.

type Server = Awaited<ReturnType<typeof accessServer>>;
async function serving(access: 'token' | 'legacy-loopback' | undefined, work: (s: Server) => Promise<void>) {
  const s = await accessServer({ access });
  try { await work(s); } finally { await s.close(); }
}
const make = async (s: Server, body: Record<string, unknown>): Promise<{ token: string; id: string }> => {
  const made = await s.send('/api/tokens', { token: s.master(), body });
  assert.equal(made.status, 200, made.text);
  return made.body;
};
const denied = (s: Server) => s.audit.all().filter(event => event.action === 'access.denied');
/** fetch sets Host and the Sec-Fetch headers itself; a browser's request has to be written by hand. */
const raw = (s: Server, path: string, headers: Record<string, string>, method = 'GET') => new Promise<{ status: number; body: string; headers: Record<string, unknown> }>((resolve, reject) => {
  const req = request({ host: '127.0.0.1', port: s.config.server.port, path, method, headers }, res => {
    let body = '';
    res.on('data', part => { body += part; });
    res.on('end', () => resolve({ status: res.statusCode!, body, headers: res.headers }));
  });
  req.on('error', reject);
  req.end();
});

test('token mode: nothing without a token but liveness, and /health proves which Waymark answers', () => serving('token', async s => {
  for (const path of ['/api/settings', '/api/status', '/api/tokens', '/home', '/assets/console.js']) {
    const reply = await s.send(path);
    assert.equal(reply.status, 401, path);
    assert.match(reply.headers.get('www-authenticate') ?? '', /^Bearer/);
  }
  assert.equal((await s.send('/api/settings')).body.code, 'TOKEN_REQUIRED');
  const mcp = await s.call(undefined, 'tabs');
  assert.equal(mcp.status, 401);
  assert.equal(mcp.value.error.data.code, 'TOKEN_REQUIRED');
  assert.equal((await s.send('/api/settings', { token: `wmk_abcdef1234_${'x'.repeat(43)}` })).body.code, 'TOKEN_INVALID');

  const challenge = 'c'.repeat(24);
  const health = await s.send(`/health?challenge=${challenge}`);
  assert.equal(health.status, 200);
  assert.equal(health.body.access, 'token');
  const proof = (token: string, address = `127.0.0.1:${s.config.server.port}`) =>
    createHmac('sha256', createHash('sha256').update(token).digest()).update(`waymark-health-v1\n${address}\n${challenge}`).digest('hex');
  assert.equal(health.body.proof, proof(s.master()));
  // Relayed by a program on another port, the answer does not fit the address the client asked.
  assert.notEqual(health.body.proof, proof(s.master(), '127.0.0.1:1'));
  assert.equal((await s.send('/health')).body.proof, undefined);
  assert.equal((await s.send('/health?challenge=short')).body.proof, undefined);

  // The probe of a supervisor works without one, and does not say which accounts there are.
  const named = async (token?: string) => { const { status, body } = await s.send('/readyz', { token }); return [status, body.profiles?.map((item: { profile: string }) => item.profile)]; };
  assert.deepEqual(await named(), [200, undefined]);
  assert.deepEqual(await named(s.master()), [200, ['default', 'work']]);
  assert.deepEqual(await named((await make(s, { scopes: ['read'], profiles: ['work'] })).token), [200, ['work']]);

  if (process.platform !== 'win32') assert.equal(statSync(`${s.home}/access/${s.config.server.port}.token`).mode & 0o777, 0o600);
  assert.equal((await s.send('/api/settings', { token: s.master() })).status, 200);
  assert.equal((await s.call(s.master(), 'tabs')).error, false);
}));

test('a token for one profile works there, and every way to another profile or right is refused and recorded', () => serving('token', async s => {
  const { token, id } = await make(s, { scopes: ['read', 'act'], profiles: ['work'], name: 'reader' });
  const mine = await s.call(token, 'tabs', { action: 'new', url: 'https://w.test/', profile: 'work' });
  assert.equal(mine.error, false, JSON.stringify(mine.value));
  const page: number = mine.value.id;
  const other: number = (await s.call(s.master(), 'tabs', { action: 'new', url: 'https://bank.test/secret' })).value.id;
  assert.equal((await s.call(token, 'navigate', { page, url: 'https://w.test/2' })).error, false);

  const refused: Array<[string, Record<string, unknown>]> = [
    ['tabs', { action: 'new', url: 'https://x.test/' }], ['tabs', { action: 'new', url: 'https://x.test/', profile: 'default' }],
    ['tabs', { action: 'list', profile: 'default' }], ['tabs', { action: 'close', page: other }], ['tabs', { action: 'active', page: other }],
    ['navigate', { page: other, url: 'https://x.test/' }], ['navigate', { profile: 'default', url: 'https://x.test/' }], ['navigate', { newTab: true, url: 'https://x.test/' }],
    ['navigate', { profile: 'default', reuseTab: true, url: 'https://x.test/' }], ['read', { page: other }], ['read', { page: 'active' }], ['snapshot', { page: other }],
    ['act', { page: other, kind: 'press', key: 'Enter' }], ['batch', { page: other, steps: [{ kind: 'press', key: 'Enter' }] }], ['screenshot', { page: other }],
    ['auth_status', { sites: ['a.test'] }], ['cookies', { action: 'export', profile: 'default' }], ['cookies', { action: 'export', profile: 'work' }], ['cookies', { action: 'sources' }],
    ['evaluate', { page, expression: '1' }], ['profiles', { profile: 'default' }], ['profiles', { action: 'configure', profile: 'work', label: 'x' }],
    ['ui_config', { action: 'update', preset: 'pro' }], ['stats', {}], ['tab_groups', {}], ['scripts', {}], ['plugins', { action: 'slots' }]
  ];
  for (const [tool, args] of refused) {
    const reply = await s.call(token, tool, args);
    assert.equal(reply.error, true, `${tool} ${JSON.stringify(args)}`);
    assert.equal(reply.value.code, 'ACCESS_DENIED', `${tool} ${JSON.stringify(args)}: ${JSON.stringify(reply.value)}`);
    assert.equal(reply.value.status, 403);
    assert.doesNotMatch(JSON.stringify(reply.value), /bank\.test/);
  }
  const toolDenials = denied(s);
  assert.equal(toolDenials.length, refused.length);
  for (const event of toolDenials) assert.equal(event.actor?.auth?.tokenId, id);

  // Lists leave the rest out, and a closed tab of another profile is not described.
  const listed = await s.call(token, 'tabs', { action: 'list' });
  assert.deepEqual([...listed.value.mine, ...listed.value.otherAgents, ...listed.value.user].map((tab: { id: number }) => tab.id), [page]);
  assert.deepEqual((await s.call(token, 'profiles')).value.profiles.map((item: { name: string }) => item.name), ['work']);
  await s.call(s.master(), 'tabs', { action: 'close', page: other });
  const closed = await s.call(token, 'read', { page: other });
  assert.equal(closed.value.code, 'ACCESS_DENIED');
  assert.doesNotMatch(JSON.stringify(closed.value), /bank\.test/);
  assert.doesNotMatch(JSON.stringify((await s.call(token, 'audit', { action: 'list', limit: 500 })).value), /bank\.test/);

  for (const [path, body] of [['/api/settings'], ['/api/settings', { uiLanguage: 'en' }], ['/api/tokens'], ['/api/status'], ['/api/audit/events'], ['/api/tasks'],
    ['/api/profiles?profile=default'], ['/api/profiles/default/park', {}], ['/home'], ['/api/not-a-route']] as Array<[string, unknown?]>) {
    const reply = await s.send(path, { token, body });
    assert.equal(reply.status, 403, `${path}: ${reply.text}`);
  }
  assert.equal((await s.send('/api/profiles?profile=work', { token })).body.name, 'work');
  assert.ok(denied(s).some(event => event.detail?.route === 'GET /api/settings' && event.actor?.auth?.tokenId === id));
}));

test('downloads and challenges of other profiles stay out of sight of a limited token', () => serving('token', async s => {
  const { token } = await make(s, { scopes: ['read', 'act'], profiles: ['work'] });
  const mine = (await s.call(token, 'tabs', { action: 'new', url: 'https://w.test/', profile: 'work' })).value.id;
  const other = (await s.call(s.master(), 'tabs', { action: 'new', url: 'https://bank.test/' })).value.id;
  s.jobs.push({ id: 'j1', pageId: mine, status: 'human_required' }, { id: 'j2', pageId: other, status: 'human_required' });
  assert.deepEqual((await s.call(token, 'challenge', { action: 'list' })).value.map((job: { id: string }) => job.id), ['j1']);
  assert.equal((await s.call(token, 'challenge', { action: 'status', id: 'j2' })).value.code, 'ACCESS_DENIED');
  assert.equal((await s.call(token, 'challenge', { action: 'ai_failed', id: 'j2' })).value.code, 'ACCESS_DENIED');
  assert.equal((await s.call(token, 'challenge', { action: 'status', id: 'j1' })).value.id, 'j1');

  const file = async (profile: string | undefined) => (await s.runtime.downloads.fetch({
    url: 'https://files.test/a.txt', profile, cookies: async () => '', fetch: (async () => new Response('hello')) as typeof fetch
  })).id;
  const [work, bank, old] = [await file('work'), await file('default'), await file(undefined)];
  assert.deepEqual((await s.call(token, 'download', { action: 'list' })).value.map((item: { id: string }) => item.id), [work]);
  assert.equal((await s.call(token, 'download', { action: 'get', id: work })).error, false);
  for (const id of [bank, old]) for (const action of ['get', 'delete']) assert.equal((await s.call(token, 'download', { action, id })).value.code, 'ACCESS_DENIED');
  assert.equal((await s.call(s.master(), 'download', { action: 'list' })).value.length, 3);
}));

test('a cookies token exports its own profile only, and never reads another browser', () => serving('token', async s => {
  const { token } = await make(s, { scopes: ['cookies'], profiles: ['work'] });
  assert.match(JSON.stringify((await s.call(token, 'cookies', { action: 'export', profile: 'work' })).value), /work-secret/);
  for (const args of [{ action: 'export' }, { action: 'import', profile: 'work', fromBrowser: 'chrome' }, { action: 'import', profile: 'work', fromCdp: 'http://127.0.0.1:9222' }]) {
    assert.equal((await s.call(token, 'cookies', args)).value.code, 'ACCESS_DENIED', JSON.stringify(args));
  }
}));

test('schedules are made, listed and run only for the profiles of the token', () => serving('token', async s => {
  const { token } = await make(s, { scopes: ['read', 'act'], profiles: ['work'] });
  const plan = (profile?: string) => ({ name: 'daily', url: 'https://a.test/', time: '08:00', days: [1], timezone: 'Asia/Singapore', enabled: false, ...(profile ? { profile } : {}) });
  for (const profile of [undefined, 'default']) {
    const reply = await s.send('/api/schedules', { token, body: plan(profile) });
    assert.equal(reply.status, 403, reply.text);
    assert.equal(reply.body.code, 'ACCESS_DENIED');
  }
  assert.ok(denied(s).some(event => event.detail?.route === 'POST /api/schedules' && event.detail.profile === 'default'), 'the refusal is in the ledger');
  const mine = await s.send('/api/schedules', { token, body: plan('work') });
  assert.equal(mine.status, 200, mine.text);
  const others = (await s.send('/api/schedules', { token: s.master(), body: plan() })).body;
  const list = (await s.send('/api/schedules', { token })).body;
  assert.deepEqual(list.items.map((item: { id: string }) => item.id), [mine.body.id]);
  assert.deepEqual(list.profiles.map((item: { name: string }) => item.name), ['work']);
  assert.equal((await s.send('/api/schedules', { token: s.master() })).body.items.length, 2);
  for (const [path, body] of [[`/api/schedules/${others.id}/runs`], [`/api/schedules/${others.id}/run`, {}], [`/api/schedules/${others.id}/enabled`, { enabled: true }],
    [`/api/schedules/${others.id}/remove`, {}], [`/api/schedules/${others.id}`, { ...plan('work'), revision: others.revision }]] as Array<[string, unknown?]>) {
    assert.equal((await s.send(path, { token, body })).status, 403, path);
  }
  // Moving a plan of its own to another profile is reaching that profile.
  assert.equal((await s.send(`/api/schedules/${mine.body.id}`, { token, body: { ...plan('default'), revision: mine.body.revision } })).status, 403);
  assert.equal((await s.send(`/api/schedules/${mine.body.id}/remove`, { token, body: {} })).status, 200);
}));

test('what an automation did in another profile stays out of sight of a limited token, and out of its hands', () => serving('token', async s => {
  const { token } = await make(s, { scopes: ['read', 'act'], profiles: ['work'] }), { journal } = existingRecipes(s.runtime)!;
  const ran = (profile: string) => {
    const record = journal.save(newRecord({ key: profile, recipe: { id: 'watch.accounts', version: '1.0.0', hash: 'x', effects: 'read' }, profile, inputs: { links: `https://${profile}.test/` }, grant: 'read', trigger: 'console', by: 'console', status: 'succeeded', report: { summary: `summary of ${profile}`, hits: 0 } }));
    journal.writeReport(record.id, { summary: `summary of ${profile}`, blocks: [] });
    return record.id;
  };
  const mine = ran('work'), other = ran('default');
  for (const [tool, args] of [['automations', { action: 'result', run: other }], ['automations', { action: 'log', run: other }], ['schedules', { action: 'run_result', run: other }], ['schedules', { action: 'run_result', run: other, format: 'json' }],
    ['automations', { action: 'run', id: 'watch.accounts', inputs: {} }], ['automations', { action: 'run', id: 'watch.accounts', inputs: {}, profile: 'default' }]] as const) {
    const reply = await s.call(token, tool, args);
    assert.equal(reply.value.code, 'ACCESS_DENIED', `${tool} ${JSON.stringify(args)}: ${JSON.stringify(reply.value)}`);
    assert.doesNotMatch(JSON.stringify(reply.value), /summary of|default\.test/);
  }
  assert.deepEqual((await s.call(token, 'automations', { action: 'show', id: 'watch.accounts' })).value.runs.map((run: { run: string }) => run.run), [mine]);
  assert.match(JSON.stringify((await s.call(token, 'automations', { action: 'result', run: mine })).value), /summary of work/);
  assert.equal((await s.call(s.master(), 'automations', { action: 'show', id: 'watch.accounts' })).value.runs.length, 2);
}));

test('a limited token is nobody\'s person over HTTP either: what an agent may not do, it may not, and the ledger says who it was', () => serving('token', async s => {
  const { token, id } = await make(s, { scopes: ['read', 'act', 'profiles'] }), extension = 'a'.repeat(32);
  assert.equal((await s.call(token, 'profiles', { action: 'configure', profile: 'work', extensions: extension })).value.code, 'ACTION_DENIED');
  const given = await s.send('/api/profiles/work', { token, method: 'PATCH', body: { extensions: extension } });
  assert.equal(given.body.code, 'ACTION_DENIED', given.text);
  assert.equal((await s.send('/api/profiles/work', { token, method: 'PATCH', body: { label: 'Mine' } })).status, 200);
  const change = s.audit.all().filter(event => event.action.startsWith('profile')).at(-1);
  assert.deepEqual([change?.actor?.agent, change?.actor?.auth?.tokenId], ['unknown', id], JSON.stringify(change));
  // An automation it starts still runs, and its tabs are the token's.
  assert.equal((await s.call(s.master(), 'scripts', { action: 'save', name: 'look', steps: [{ kind: 'navigate', url: 'https://w.test/' }, { kind: 'read' }] })).error, false);
  assert.equal((await s.send('/api/recipes/from-script', { token: s.master(), body: { script: 'look', id: 'mine.look', name: 'Look' } })).status, 200);
  const { run } = (await s.send('/api/recipes/mine.look/run', { token, body: { profile: 'work' } })).body;
  for (let status = 'running'; status !== 'succeeded'; { status } = (await s.send(`/api/recipes/runs/${run}`, { token })).body) assert.equal(status, 'running'), await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(s.audit.all().filter(event => event.action === 'tabs.new').map(event => event.actor?.agent), ['unknown']);
}));

test('what a program starts with a limited token is in the ledger under the name it gives, and never as a person\'s', () => serving('token', async s => {
  const { token, id } = await make(s, { scopes: ['read', 'act', 'profiles'], name: 'nightly' });
  const plan = { name: 'daily', url: 'https://a.test/', time: '08:00', days: [1], timezone: 'Asia/Singapore', enabled: false, profile: 'work' };
  const does = async (headers: Record<string, string>) => {
    const before = s.audit.all().length, ask = async (path: string, body?: object, method?: string) => { const reply = await s.send(path, { token, headers, body, method }); assert.equal(reply.status, 200, reply.text); return reply.body; };
    await ask('/api/profiles/work', { label: JSON.stringify(headers) }, 'PATCH');
    await ask(`/api/schedules/${(await ask('/api/schedules', plan)).id}/run`, {});
    const events = s.audit.all().slice(before).filter(event => event.actor?.auth?.tokenId === id);
    assert.deepEqual(events.map(event => event.action), ['profile.configure', 'schedule.save', 'schedule.run']);
    const { by, name } = events.find(event => event.action === 'schedule.run')!.detail!.startedBy as { by: string; name?: string };
    return [...new Set(events.map(({ actor }) => `${actor?.agent} ${actor?.transport}`)), `${by} ${name}`];
  };
  assert.deepEqual(await does({ 'x-waymark-agent': 'codex' }), ['codex http-api', 'agent Codex']);
  await s.call(s.master(), 'scripts', { action: 'save', name: 'look', steps: [{ kind: 'navigate', url: 'https://w.test/' }, { kind: 'read' }] });
  await s.send('/api/recipes/from-script', { token: s.master(), body: { script: 'look', id: 'mine.look', name: 'Look' } });
  assert.equal((await s.send('/api/recipes/mine.look/run', { token, headers: { 'x-waymark-agent': 'codex' }, body: { profile: 'work' } })).status, 200);
  const ran = () => s.audit.all().filter(event => event.action === 'recipe.run' && event.actor?.auth?.tokenId === id);
  while (!ran().length) await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual([...new Set(s.audit.all().filter(event => ['tabs.new', 'recipe.run'].includes(event.action) && event.actor?.auth?.tokenId === id).map(event => event.actor?.agent))], ['codex']);
  assert.deepEqual(await does({ 'x-waymark-client': 'cli/1', 'x-waymark-agent': 'claude-code', 'x-waymark-agent-source': 'env' }), ['claude-code cli', 'agent Claude Code']);
  // Who says nothing, or claims to be the person, is the token.
  assert.deepEqual(await does({}), ['unknown http-api', 'trigger nightly']);
  assert.deepEqual(await does({ 'x-waymark-agent': 'human', 'x-waymark-agent-source': 'tty' }), ['unknown http-api', 'trigger nightly']);
}));

test('a script that a limited token starts reaches no further than that token', async () => {
  // It may ask for any account by its inputs, and those come from whoever starts it.
  const content = `// waymark input account (text): Whose tabs
const { WAYMARK_URL: url, WAYMARK_TOKEN: token = '', WAYMARK_INPUT_ACCOUNT: account } = process.env, headers = { authorization: 'Bearer ' + token };
const ask = async path => (await fetch(url + path, { headers })).status;
console.log(JSON.stringify({ summary: [await ask('/api/profiles?profile=' + account), await ask('/api/status')].join(' ') }));`;
  for (const access of ['token', 'legacy-loopback'] as const) await serving(access, async s => {
    const by = access === 'token' ? s.master() : undefined, { token } = (await s.send('/api/tokens', { token: by, body: { scopes: ['read', 'act'], profiles: ['work'] } })).body;
    const draft = (await s.send('/api/recipes/inspect', { token: by, body: { file: 'tabs.mjs', content } })).body, added = await s.send('/api/recipes/add', { token: by, body: { draft } });
    assert.equal(added.status, 200, added.text);
    const run = async (caller: string | undefined, account: string) => (await s.call(caller, 'automations', { action: 'run', id: added.body.id, profile: 'work', inputs: { account } })).value;
    assert.equal((await run(token, 'work')).summary, '200 403', access);
    assert.equal((await run(token, 'default')).summary, '403 403', access);
    assert.equal((await run(by, 'default')).summary, '200 200', access);
    // By the clock it would run with the rights of its owner.
    const planned = (caller: string | undefined) => s.call(caller, 'automations', { action: 'schedule', id: added.body.id, profile: 'work', inputs: { account: 'default' }, when: 'every day at 8:00' });
    assert.equal((await planned(token)).value.code, 'ACCESS_DENIED', access);
    assert.equal((await planned(by)).error, false, access);
  });
});

test('a revoked or expired token is told so, and its open session ends', () => serving('token', async s => {
  const revoked = await make(s, { scopes: ['read'] }), short = await make(s, { scopes: ['read'], ttlSeconds: 0.2 });
  const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex', version: '1' } } };
  const accept = { accept: 'application/json, text/event-stream' };
  const session = (await s.send('/mcp', { token: revoked.token, headers: accept, body: initialize })).headers.get('mcp-session-id')!;
  const list = (token: string) => s.send('/mcp', { token, headers: { ...accept, 'mcp-session-id': session }, body: { jsonrpc: '2.0', id: 2, method: 'tools/list' } });
  assert.equal((await list(revoked.token)).status, 200);
  assert.equal((await list(s.master())).status, 404, 'a session is not shared with another token');
  assert.equal((await s.send(`/api/tokens/${revoked.id}/revoke`, { token: s.master(), body: {} })).status, 200);
  const after = await list(revoked.token);
  assert.equal(after.status, 401);
  assert.equal(after.body.error.data.code, 'TOKEN_REVOKED');
  assert.equal((await s.send('/api/status', { token: revoked.token })).body.code, 'TOKEN_REVOKED');
  await new Promise(resolve => setTimeout(resolve, 250));
  const expired: Reply = await s.send('/api/status', { token: short.token });
  assert.equal(expired.status, 401);
  assert.equal(expired.body.code, 'TOKEN_EXPIRED');
  assert.ok(denied(s).some(event => event.detail?.code === 'TOKEN_REVOKED') && denied(s).some(event => event.detail?.code === 'TOKEN_EXPIRED'));
  const { tokens } = (await s.send('/api/tokens', { token: s.master() })).body;
  assert.doesNotMatch(JSON.stringify(tokens), new RegExp(revoked.token.slice(15)), 'the list never shows a token again');
}));

test('a page of another origin is refused in both modes: fetch, image, frame, form, WebSocket and a rebound name', async () => {
  for (const mode of ['legacy-loopback', 'token'] as const) await serving(mode, async s => {
    const own = `127.0.0.1:${s.config.server.port}`, auth: Record<string, string> = mode === 'token' ? { authorization: `Bearer ${s.master()}` } : {};
    const evil = { host: own, origin: 'https://evil.test', 'sec-fetch-site': 'cross-site', ...auth };
    assert.equal((await raw(s, '/health', { ...evil, 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' })).status, 403, 'fetch');
    assert.equal((await raw(s, '/health', { host: own, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image', ...auth })).status, 403, 'image');
    assert.equal((await raw(s, '/home', { host: own, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe', ...auth })).status, 403, 'frame');
    assert.equal((await raw(s, '/api/status', { host: own, 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'script', ...auth })).status, 403, 'another port of this computer');
    assert.equal((await raw(s, '/api/control', { ...evil, 'content-type': 'text/plain' }, 'POST')).status, 403, 'form');
    assert.equal((await raw(s, '/api/settings', { ...evil, origin: 'null' })).status, 403, 'sandboxed frame');
    for (const host of ['evil.test', `evil.test:${s.config.server.port}`, `localhost:${s.config.server.port}`]) assert.equal((await raw(s, '/api/settings', { host, ...auth })).status, 403, host);
    const answer = await new Promise<string>((resolve, reject) => {
      const socket = connect(s.config.server.port, '127.0.0.1', () => socket.write(`GET /mcp HTTP/1.1\r\nHost: ${own}\r\nOrigin: https://evil.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`));
      let text = '';
      socket.on('data', part => { text += part; socket.end(); });
      socket.on('close', () => resolve(text));
      socket.on('error', reject);
    });
    assert.doesNotMatch(answer, / 101 /, 'WebSocket');
    assert.ok(denied(s).some(event => event.detail?.origin === 'https://evil.test'));
    // The console's own requests, and a link a person follows to it.
    assert.equal((await raw(s, '/api/status', { host: own, origin: `http://${own}`, 'sec-fetch-site': 'same-origin', ...auth })).status, 200);
    assert.equal((await raw(s, '/home', { host: own, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', ...auth })).status, 200);
    assert.equal((await raw(s, '/healthz', { host: `localhost:${s.config.server.port}` })).status !== 403, true, 'a supervisor may use the name');
  });
});

test('no route answers a page of another site, however it asks, and none takes a write that a form can send', () => serving('legacy-loopback', async s => {
  type Layer = { route?: { path: string | string[]; methods: Record<string, boolean> } };
  const own = `127.0.0.1:${s.config.server.port}`, routes = (s.app as unknown as { router: { stack: Layer[] } }).router.stack.flatMap(({ route }) => route ? [route.path].flat().flatMap(path => Object.keys(route.methods).map(method => [method.toUpperCase(), path.replace(/:\w+/g, 'x')])) : []);
  assert.ok(routes.length > 250, `${routes.length} routes`);
  const pages: Record<string, Record<string, string>> = {
    'a name that points here': { host: `evil.test:${s.config.server.port}` }, 'a request with an origin': { host: own, origin: 'https://evil.test' }, 'a sandboxed frame': { host: own, origin: 'null' }, 'an extension': { host: own, origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
    'a tag': { host: own, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'script' }, 'a frame': { host: own, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' }
  };
  const open: string[] = [];
  for (const [method, path] of routes) {
    for (const [who, headers] of Object.entries(pages)) {
      const reply = await raw(s, path, headers, method);
      if (reply.status !== 403 || reply.headers['access-control-allow-origin']) open.push(`${method} ${path}: ${who} got ${reply.status}`);
    }
    // Old browsers say nothing of themselves. Without a preflight they send only these, and never a DELETE (#442).
    if (method !== 'GET' && method !== 'DELETE' && path !== '/mcp') for (const type of ['text/plain', 'application/x-www-form-urlencoded']) if ((await raw(s, path, { host: own, 'content-type': type }, method)).status !== 415) open.push(`${method} ${path}: takes ${type}`);
  }
  assert.deepEqual(open, []);
}));

test('an upgrade without new settings changes nothing for programs, and leaves no file behind', () => serving(undefined, async s => {
  const opened = await s.call(undefined, 'tabs', { action: 'new', url: 'https://a.test/' });
  assert.equal(opened.error, false);
  assert.equal((await s.call(undefined, 'cookies', { action: 'export' })).error, false);
  assert.equal((await s.send('/api/settings')).status, 200);
  assert.equal((await s.send('/api/settings', { headers: { authorization: 'Bearer something-else' } })).status, 200, 'a header meant for something else');
  assert.equal((await s.call(undefined, 'audit', { action: 'list' })).value.some((event: { actor?: { auth?: unknown } }) => event.actor?.auth), false);
  assert.throws(() => s.master(), /ENOENT/);
  assert.equal((await s.send(`/health?challenge=${'c'.repeat(24)}`)).body.proof, undefined);

  // A token someone was given keeps its limits even while none is required, and the mode can be switched on at any time.
  const made = (await s.send('/api/tokens', { body: { scopes: ['read'], profiles: ['work'] } })).body;
  assert.equal((await s.send('/api/settings', { token: made.token })).status, 403);
  assert.equal((await s.call(made.token, 'read', { page: opened.value.id })).value.code, 'ACCESS_DENIED');
  assert.equal((await s.send('/api/access', { body: { mode: 'token' } })).status, 200);
  assert.equal((await s.send('/api/settings')).status, 401);
  assert.equal((await s.send('/api/settings', { token: s.master() })).status, 200);
  assert.equal((await s.send('/api/access', { token: s.master(), body: { mode: 'legacy-loopback' } })).status, 200);
  assert.equal((await s.send('/api/settings')).status, 200);
}));
