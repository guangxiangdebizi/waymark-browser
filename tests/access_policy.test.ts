import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runAs, SYSTEM_ACTOR, withAuth, type Actor } from '../src/audit/Actor.js';
import { assertAccess, currentPrincipal, profileVisible, withAccess, withoutAccess } from '../src/core/auth/access.js';
import { ensureMasterToken, masterTokenPath, ownAuthorization } from '../src/core/auth/masterToken.js';
import { actorAuth, authorize, LOCAL_PRINCIPAL, MASTER_PRINCIPAL, SCOPES, type Principal } from '../src/core/auth/policy.js';
import { ROUTE_POLICY_TABLE, routeRule } from '../src/core/auth/routePolicy.js';
import { TOOL_POLICY_TABLE, toolNeed } from '../src/core/auth/toolPolicy.js';
import { hashToken, healthProof, TokenStore } from '../src/core/auth/tokenStore.js';
import { refuseWebRequest } from '../src/core/auth/webOrigin.js';
import { loadConfig } from '../src/config.js';
import { isWriteCall } from '../src/mcp/pipeline.js';
import { createMcpServer } from '../src/mcp/server.js';
import { connectClient, clients } from '../src/tasks/clients.js';
import { accessServer } from './fixtures/accessServer.js';
import { removeDir } from './fixtures/removeDir.js';

const token = (scopes: Principal['scopes'], profiles: Principal['profiles'] = '*'): Principal => ({ kind: 'token', tokenId: 'abc', scopes, profiles });

test('authorize: a scope, a profile, and what covers every profile', () => {
  const reader = token(['read'], ['work']);
  assert.equal(authorize(reader, { scope: 'read', profile: 'work' }).ok, true);
  assert.equal(authorize(reader, { scope: 'act', profile: 'work' }).ok, false);
  assert.equal(authorize(reader, { scope: 'read', profile: 'default' }).ok, false);
  assert.equal(authorize(reader, { scope: 'read', global: true }).ok, false);
  assert.equal(authorize(token(['read']), { scope: 'read', global: true }).ok, true);
  assert.equal(authorize(token(['admin']), { scope: 'evaluate' }).ok, true, 'admin includes the rest');
  for (const everything of [LOCAL_PRINCIPAL, MASTER_PRINCIPAL]) for (const scope of SCOPES) assert.equal(authorize(everything, { scope, profile: 'any', global: true }).ok, true);
});

test('every route of the server and every MCP tool has an entry in its table', async () => {
  const s = await accessServer();
  try {
    type Layer = { route?: { path: string | string[]; methods: Record<string, boolean> } };
    const layers = (s.app as unknown as { router: { stack: Layer[] } }).router.stack.flatMap(layer => layer.route ? [layer.route] : []);
    assert.ok(layers.length > 80, `found ${layers.length} routes`);
    const missing: string[] = [];
    for (const { path, methods } of layers) for (const item of [path].flat()) for (const method of Object.keys(methods)) {
      const key = `${method.toUpperCase()} ${item}`, listed = Object.hasOwn(ROUTE_POLICY_TABLE, key) || item.startsWith('/assets/');
      if (!listed) missing.push(key);
    }
    assert.deepEqual(missing, [], 'add each to ROUTE_POLICY_TABLE (src/core/auth/routePolicy.ts)');
    const registered = new Set(layers.flatMap(({ path, methods }) => [path].flat().flatMap(item => Object.keys(methods).map(method => `${method.toUpperCase()} ${item}`))));
    // Routes that only the desktop app or an optional part mounts.
    const optional = /^(GET|POST) \/api\/(host-login|login-settings|restart|memory\/benchmark)|^GET \/assets\/\*/;
    assert.deepEqual(Object.keys(ROUTE_POLICY_TABLE).filter(key => !registered.has(key) && !optional.test(key)), [], 'the table names routes that do not exist');
  } finally { await s.close(); }
  const tools = Object.keys((createMcpServer({ audit: {} } as any, {} as any) as any)._registeredTools);
  assert.deepEqual(tools.filter(name => !Object.hasOwn(TOOL_POLICY_TABLE, name)), [], 'add each to TOOL_POLICY_TABLE (src/core/auth/toolPolicy.ts)');
});

test('what the tables do not name is closed to limited tokens', () => {
  assert.deepEqual(routeRule('GET', '/api/new-thing'), { scope: 'admin' });
  assert.deepEqual(routeRule('DELETE', '/api/schedules/x'), { scope: 'admin' });
  assert.deepEqual(routeRule('HEAD', '/api/status'), { scope: 'read' });
  assert.deepEqual(routeRule('GET', '/api/profiles/health'), { scope: 'read', profiles: 'checked' });
  assert.deepEqual(toolNeed('new_tool', undefined), { scope: 'admin', global: true });
  assert.deepEqual(toolNeed('profiles', 'new_action'), { scope: 'admin', global: true });
  assert.deepEqual(toolNeed('constructor', undefined), { scope: 'admin', global: true });
  assert.deepEqual(toolNeed('read', undefined, { url: 'https://a.test/' }), { scope: 'act' }, 'read with an address opens it');
  assert.deepEqual(toolNeed('ui_config', undefined, { preset: 'pro' }), { scope: 'admin', global: true });
  assert.deepEqual(toolNeed('ui_config', undefined, {}), { scope: 'read' });
});

test('#330 an action that a reading token may call writes nothing, so a task that was stopped may call it too', () => {
  const reads = Object.entries(TOOL_POLICY_TABLE).flatMap(([tool, rule]) => typeof rule === 'object' && 'actions' in rule ? Object.keys(rule.actions).filter(action => toolNeed(tool, action).scope === 'read').map(action => [tool, action] as const) : []);
  assert.ok(reads.length > 20 && reads.some(([tool, action]) => tool === 'schedules' && action === 'collected'), 'what the strategies have read is for looking at');
  assert.deepEqual(reads.filter(([tool, action]) => isWriteCall(tool, action)), []);
  assert.deepEqual(toolNeed('schedules', 'collected'), { scope: 'read', global: true }, 'like GET /api/recipes/collected');
});

test('rights follow the request, not the actor its work is recorded as, and Waymark\'s own work has none to lack', () => {
  const reader = token(['read'], ['work']);
  const person: Actor = { agent: 'human', source: 'local-ui', transport: 'cockpit' };
  withAccess({ principal: reader }, () => {
    runAs(person, () => assert.throws(() => assertAccess({ scope: 'act' }), { code: 'ACCESS_DENIED' }));
    runAs(SYSTEM_ACTOR, () => assert.throws(() => assertAccess({ profile: 'default' }), { code: 'ACCESS_DENIED' }));
    assert.equal(profileVisible('default'), false);
    assert.equal(profileVisible(undefined), false);
    assert.equal(withoutAccess(() => currentPrincipal()), undefined);
  });
  assert.doesNotThrow(() => assertAccess({ scope: 'admin' }));
  // An engine shard gets the rights with the actor.
  const sent = withAccess({ principal: reader }, () => withAuth(person));
  runAs(JSON.parse(JSON.stringify(sent)), () => assert.throws(() => assertAccess({ profile: 'default' }), { code: 'ACCESS_DENIED' }));
  assert.equal(actorAuth(LOCAL_PRINCIPAL), undefined);
});

test('the token store keeps hashes, says revoked and expired only to the holder, and refuses senseless tokens', t => {
  const directory = mkdtempSync(join(tmpdir(), 'waymark-tokens-'));
  let now = Date.parse('2026-12-01T00:00:00Z');
  const file = join(directory, 'deep', 'access.sqlite'), store = new TokenStore(file, () => now);
  // Hooks run in order, and Windows does not delete an open database.
  t.after(() => { store.close(); removeDir(directory); });
  assert.deepEqual(store.list(), []);
  assert.equal(existsSync(file), false, 'reading makes no file');
  const made = store.create({ scopes: ['read'], profiles: ['work', 'work'], ttlMs: 1000 });
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(made.record.profiles, ['work']);
  assert.equal(readdirSync(join(directory, 'deep')).some(name => readFileSync(join(directory, 'deep', name)).includes(made.token.slice(-20))), false);
  assert.equal(store.verify(made.token).ok, true);
  assert.deepEqual(store.verify(made.token.slice(0, -1) + (made.token.endsWith('A') ? 'B' : 'A')), { ok: false, code: 'TOKEN_INVALID' });
  now += 1000;
  assert.equal((store.verify(made.token) as { code: string }).code, 'TOKEN_EXPIRED');
  const second = store.create({ scopes: ['admin'] });
  store.revoke(second.record.id);
  assert.equal((store.verify(second.token) as { code: string }).code, 'TOKEN_REVOKED');
  assert.equal(store.revoke('nothing'), undefined);
  for (const bad of [{ scopes: [] }, { scopes: ['root'] }, { scopes: ['read'], profiles: [] }, { scopes: ['admin'], profiles: ['work'] }, { scopes: ['read'], ttlMs: 0 }]) assert.throws(() => store.create(bad), { code: 'USAGE' });
  // cli/tests/test_access.py has the same line.
  assert.equal(healthProof(hashToken(`wmk_abcdef1234_${'x'.repeat(43)}`), '127.0.0.1:9510', 'c'.repeat(24)), '6c3d43d8d3c4ddcb25c77f841cccadc533377b33042144187bcc34e06c889d9e');
  assert.notEqual(healthProof(hashToken(made.token), '127.0.0.1:1', 'x'), healthProof(hashToken(made.token), '127.0.0.1:2', 'x'));
});

test('the master token stays across starts and is replaced when others could read it', { skip: process.platform === 'win32' }, t => {
  const home = mkdtempSync(join(tmpdir(), 'waymark-master-'));
  t.after(() => removeDir(home));
  const env = { WAYMARK_HOME: home };
  assert.equal(ownAuthorization(9510, false, env), undefined);
  const token = ensureMasterToken(9510, env);
  assert.equal(ensureMasterToken(9510, env), token);
  assert.equal(ownAuthorization(9510, false, env), `Bearer ${token}`);
  assert.notEqual(ensureMasterToken(9511, env), token);
  chmodSync(masterTokenPath(9510, env), 0o644);
  assert.notEqual(ensureMasterToken(9510, env), token);
  assert.equal(statSync(masterTokenPath(9510, env)).mode & 0o777, 0o600);
});

test('web requests: a program passes, and an IPv6 or numeric listener is no gap', () => {
  const own = { method: 'GET', path: '/api/status', host: '127.0.0.1:9510', ownHost: '127.0.0.1:9510' };
  assert.equal(refuseWebRequest(own), undefined);
  assert.equal(refuseWebRequest({ ...own, fetchSite: 'none' }), undefined, 'typed into the address bar');
  assert.equal(refuseWebRequest({ ...own, fetchSite: 'same-site' })?.kind, 'origin');
  assert.equal(refuseWebRequest({ ...own, origin: 'http://127.0.0.1:3000' })?.kind, 'origin');
  assert.equal(refuseWebRequest({ ...own, origin: '' })?.kind, 'origin');
  assert.equal(refuseWebRequest({ ...own, host: undefined })?.kind, 'host');
  assert.equal(refuseWebRequest({ ...own, host: '[::1]:9510', ownHost: '[::1]:9510' }), undefined);
  assert.equal(refuseWebRequest({ ...own, path: '/health', host: 'localhost:9511' })?.kind, 'host');
  assert.match(refuseWebRequest({ ...own, path: '/mcp', host: 'localhost:9510' })!.error, /Use http:\/\/127\.0\.0\.1:9510$/, 'a client set up with localhost hears what to write');
});

test('a misspelt access mode stops the start instead of leaving the door open', t => {
  const directory = mkdtempSync(join(tmpdir(), 'waymark-access-config-'));
  t.after(() => removeDir(directory));
  const form = join(directory, 'config.json');
  writeFileSync(form, JSON.stringify({ access: { mode: 'tokens' }, settingsFile: join(directory, 'settings.json') }));
  assert.throws(() => loadConfig('server', { form, quiet: true }), /access\.mode/);
  writeFileSync(form, JSON.stringify({ settingsFile: join(directory, 'settings.json') }));
  assert.notEqual(loadConfig('server', { form, quiet: true }).access?.mode, 'token', 'an upgrade does not switch it on');
  writeFileSync(join(directory, 'settings.json'), JSON.stringify({ access: { mode: 'legacy-loopback' } }));
  process.env.WAYMARK_ACCESS_MODE = 'token';
  try { assert.equal(loadConfig('server', { form, quiet: true }).access?.mode, 'token', 'what the operator starts it with wins over the file'); }
  finally { delete process.env.WAYMARK_ACCESS_MODE; }
});

test('client setup in token mode writes the bridge, which finds the token, and no token itself', t => {
  const root = mkdtempSync(join(tmpdir(), 'waymark-clients-'));
  t.after(() => removeDir(root));
  const mcp = 'http://127.0.0.1:19418/mcp', cursor = join(root, 'cursor.json'), codex = join(root, 'config.toml');
  const targets = [{ kind: 'cursor', field: 'mcpServers', root, path: cursor }, { kind: 'codex', field: 'toml', root, path: codex }];
  const entry = () => JSON.parse(readFileSync(cursor, 'utf8')).mcpServers.waymark;
  connectClient('cursor', mcp, targets);
  assert.deepEqual(entry(), { url: mcp });
  assert.equal(connectClient('cursor', mcp, targets, true).changed, true, 'an entry without a token is brought up to date');
  assert.deepEqual(entry(), { command: 'waymark', args: ['mcp', '--url', mcp] });
  assert.equal(connectClient('cursor', mcp, targets, true).changed, false);
  writeFileSync(cursor, JSON.stringify({ mcpServers: { waymark: { url: mcp, headers: { Authorization: 'Bearer mine' } } } }));
  assert.equal(connectClient('cursor', mcp, targets, true).changed, false, 'the owner\'s own token stays');
  connectClient('codex', mcp, targets, true);
  assert.match(readFileSync(codex, 'utf8'), /\[mcp_servers\.waymark\]\ncommand = "waymark"\nargs = \["mcp","--url","http:\/\/127\.0\.0\.1:19418\/mcp"\]/);
  writeFileSync(codex, `[mcp_servers.waymark]\nurl = "${mcp}"\n`);
  assert.throws(() => connectClient('codex', mcp, targets, true), /codex mcp remove waymark/);
  const store = { ordered: () => [] } as any;
  assert.match(clients(store, mcp, targets, true)[1].setupCommand, /-- waymark mcp --url/);
  assert.match(clients(store, mcp, targets)[1].setupCommand, /--url http/);
});
