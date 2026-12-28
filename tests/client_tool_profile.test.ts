import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { accessServer } from './fixtures/accessServer.js';
import { removeDir } from './fixtures/removeDir.js';

// #184: a client that Waymark sets up loads the extended tools; one that is registered already keeps what it has. This
// goes through the console's own routes, so it also runs against a build without the change, where it fails.

type Server = Awaited<ReturnType<typeof accessServer>>;
const KINDS = ['claude-code', 'codex', 'cursor', 'vscode', 'workbuddy', 'claude-desktop'];

/** The real server, with a home directory in which none of the clients is set up yet. */
async function atHome(access: 'token' | undefined, work: (s: Server, paths: Record<string, string>, connect: (kind: string) => Promise<any>) => Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), 'waymark-home-'));
  const before = Object.fromEntries(['HOME', 'USERPROFILE', 'APPDATA', 'XDG_CONFIG_HOME', 'CODEX_HOME', 'COPILOT_HOME'].map(name => [name, process.env[name]]));
  Object.assign(process.env, { HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData'), XDG_CONFIG_HOME: join(home, '.config'), CODEX_HOME: join(home, '.codex'), COPILOT_HOME: join(home, '.copilot') });
  const s = await accessServer({ access }), token = access ? s.master() : undefined;
  try {
    const { clients } = (await s.send('/api/clients', { token })).body;
    await work(s, Object.fromEntries(clients.map((client: { kind: string; configPath: string }) => [client.kind, client.configPath])), async kind => (await s.send(`/api/clients/${kind}/connect`, { token, body: {} })).body);
  } finally {
    await s.close();
    for (const [name, value] of Object.entries(before)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    // Windows may still hold a file for a moment.
    removeDir(home);
  }
}
const entry = (path: string) => { const { mcpServers, servers } = JSON.parse(readFileSync(path, 'utf8')); return (mcpServers ?? servers).waymark; };

test('each client that Waymark sets up gets the extended profile, by address or through the bridge', () => atHome(undefined, async (s, paths, connect) => {
  for (const kind of KINDS) assert.equal((await connect(kind)).changed, true, kind);
  const bare = `${s.base}/mcp`, url = `${bare}?profile=extended`, bridge = { command: 'waymark', args: ['mcp', '--url', bare, '--profile', 'extended'] };
  assert.deepEqual(entry(paths['claude-code']), { type: 'http', url });
  assert.deepEqual(entry(paths.cursor), { url });
  assert.deepEqual(entry(paths.vscode), { type: 'http', url });
  assert.deepEqual(entry(paths.workbuddy), bridge);
  assert.deepEqual(entry(paths['claude-desktop']), bridge);
  assert.equal(readFileSync(paths.codex, 'utf8'), `\n[mcp_servers.waymark]\nurl = "${url}"\n`);
}));

test('with tokens required every client gets the bridge, with the same profile', () => atHome('token', async (s, paths, connect) => {
  for (const kind of KINDS) assert.equal((await connect(kind)).changed, true, kind);
  const args = ['mcp', '--url', `${s.base}/mcp`, '--profile', 'extended'];
  for (const kind of KINDS.filter(kind => kind !== 'codex')) assert.deepEqual(entry(paths[kind]), { command: 'waymark', args }, kind);
  assert.equal(readFileSync(paths.codex, 'utf8'), `\n[mcp_servers.waymark]\ncommand = "waymark"\nargs = ${JSON.stringify(args)}\n`);
}));

test('an address that is registered already is not touched, whatever it asks for', () => atHome(undefined, async (s, paths, connect) => {
  const old = (value: object) => JSON.stringify({ mcpServers: { waymark: value }, servers: { waymark: value } });
  const files: Record<string, string> = {
    'claude-code': old({ type: 'http', url: `${s.base}/mcp` }), cursor: old({ url: `${s.base}/mcp?profile=core` }), vscode: old({ url: `${s.base}/mcp?agent=me` }),
    workbuddy: old({ command: 'waymark', args: ['mcp'] }), 'claude-desktop': old({ command: 'waymark', args: ['mcp', '--url', `${s.base}/mcp`] }), codex: `[mcp_servers.waymark]\nurl = "${s.base}/mcp"\n`
  };
  for (const kind of KINDS) { mkdirSync(dirname(paths[kind]), { recursive: true }); writeFileSync(paths[kind], files[kind]); }
  for (const kind of KINDS) {
    const { changed, backup } = await connect(kind);
    assert.deepEqual([changed, backup, readFileSync(paths[kind], 'utf8')], [false, null, files[kind]], kind);
  }
}));

test('an old address that gets the bridge because tokens are required now keeps the tools it had', () => atHome('token', async (s, paths, connect) => {
  mkdirSync(dirname(paths.cursor), { recursive: true });
  const bridged = async (url: string) => {
    writeFileSync(paths.cursor, JSON.stringify({ mcpServers: { waymark: { url } } }));
    assert.equal((await connect('cursor')).changed, true);
    const { command, args } = entry(paths.cursor);
    assert.deepEqual([command, ...args.slice(0, 3)], ['waymark', 'mcp', '--url', `${s.base}/mcp`], 'the bridge takes the address without a query');
    return args.slice(3);
  };
  assert.deepEqual(await bridged(`${s.base}/mcp`), [], 'no profile was every tool, and still is');
  assert.deepEqual(await bridged(`${s.base}/mcp?profile=core`), ['--profile', 'core']);
  assert.deepEqual(await bridged(`${s.base}/mcp?profile=mine`), [], 'the app lists everything for a name it does not know; the bridge would refuse it');
  assert.deepEqual(await bridged(`${s.base}/mcp?agent=codex&window=two%20b&profile=Extended`), ['--profile', 'extended', '--agent', 'codex', '--window', 'two b']);
  assert.deepEqual(await bridged('${env:WAYMARK}/mcp'), []);
}));

test('the console shows and copies the same address, quoted where a shell would read it differently', async () => {
  await atHome(undefined, async s => {
    const { mcp, clients } = (await s.send('/api/clients')).body, command = (kind: string) => clients.find((client: { kind: string }) => client.kind === kind).setupCommand;
    assert.equal(mcp, `${s.base}/mcp?profile=extended`);
    assert.equal(command('claude-code'), `claude mcp add --transport http --scope user waymark "${s.base}/mcp?profile=extended"`);
    assert.equal(command('codex'), `codex mcp add waymark --url "${s.base}/mcp?profile=extended"`);
    assert.equal(command('claude-desktop'), `waymark mcp --url ${s.base}/mcp --profile extended`);
  });
  await atHome('token', async s => {
    const { clients } = (await s.send('/api/clients', { token: s.master() })).body, command = (kind: string) => clients.find((client: { kind: string }) => client.kind === kind).setupCommand;
    assert.equal(command('claude-code'), `claude mcp add --scope user waymark -- waymark mcp --url ${s.base}/mcp --profile extended`);
    assert.equal(command('codex'), `codex mcp add waymark -- waymark mcp --url ${s.base}/mcp --profile extended`);
  });
});

test('a profile is added to an address beside what it says already, and only once', async () => {
  const { CLIENT_TOOL_PROFILE, withToolProfile } = await import('../src/tasks/clientAddress.js');
  const { TOOL_PROFILES } = await import('../src/mcp/toolProfiles.js');
  assert.ok((TOOL_PROFILES as readonly string[]).includes(CLIENT_TOOL_PROFILE));
  const at = 'http://127.0.0.1:9510/mcp';
  for (const [address, expected] of [
    [at, `${at}?profile=extended`], [`${at}?`, `${at}?profile=extended`], [`${at}?agent=a%20b`, `${at}?agent=a%20b&profile=extended`], [`${at}?agent=a&`, `${at}?agent=a&profile=extended`],
    [`${at}?token=wmk_a.b%2Bc`, `${at}?token=wmk_a.b%2Bc&profile=extended`], [`${at}?pace=fast#x`, `${at}?pace=fast&profile=extended#x`], [`${at}?profile=core`, `${at}?profile=core`], [`${at}?agent=a&profile=full`, `${at}?agent=a&profile=full`],
    ['http://[::1]:9510/mcp', 'http://[::1]:9510/mcp?profile=extended']
  ]) assert.equal(withToolProfile(address), expected);
});

test('a direct registration that needs updating is reported consistently by the console and the summary', () => atHome('token', async (s, paths, connect) => {
  const token = s.master();
  const client = async () => (await s.send('/api/clients', { token })).body.clients.find((item: { kind: string }) => item.kind === 'cursor');
  const connected = async () => (await s.send('/api/summary', { token })).body.connected.some((item: { kind: string }) => item.kind === 'cursor');
  mkdirSync(dirname(paths.cursor), { recursive: true });
  writeFileSync(paths.cursor, JSON.stringify({ mcpServers: { waymark: { url: `${s.base}/mcp` } } }));
  const stale = await client();
  assert.deepEqual([stale.setupIssue, stale.configured, stale.connected, await connected()], ['update', false, false, false]);
  assert.equal((await connect('cursor')).changed, true);
  const updated = await client();
  assert.deepEqual([updated.setupIssue, updated.configured, updated.connected, await connected()], [undefined, true, true, true]);
  assert.equal((await connect('cursor')).changed, false);
}));

test('a file registration and an observed task are different stages of getting connected', () => atHome(undefined, async (s, paths, connect) => {
  const get = async (kind: string) => {
    const { clients, imports } = (await s.send('/api/clients')).body;
    return [...clients, ...imports].find(item => item.kind === kind);
  };
  assert.equal((await connect('qwen-code')).changed, true);
  const written = await get('qwen-code');
  assert.deepEqual([written.configured, written.active, written.lastSeen], [true, false, null]);
  for (const [kind, client] of [['qwen-code', 'qwen-cli-mcp-client-waymark'], ['qwen-work', 'QwenWork'], ['cherry-studio', 'Cherry Studio']]) {
    const json = kind === 'qwen-code' ? readFileSync(paths[kind], 'utf8') : (await get(kind)).setupConfig;
    const entry = JSON.parse(json).mcpServers.waymark, endpoint = new URL(entry.httpUrl ?? entry.url);
    assert.equal(endpoint.origin, s.base);
    assert.equal(endpoint.searchParams.get('profile'), 'extended');
    const path = endpoint.pathname + endpoint.search;
    const init = await s.send(path, { headers: { accept: 'application/json, text/event-stream' },
      body: { jsonrpc: '2.0', method: 'initialize', id: 1, params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: client, version: '1' } } } });
    const session = init.headers.get('mcp-session-id');
    assert.ok(session);
    const headers = { accept: 'application/json, text/event-stream', 'mcp-session-id': session, 'mcp-protocol-version': '2025-03-26' };
    await s.send(path, { headers, body: { jsonrpc: '2.0', method: 'notifications/initialized' } });
    const reply = await s.send(path, { headers, body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'tabs', arguments: { action: 'list' } } } });
    assert.ok(reply.body.result && !reply.body.result.isError);
    const after = await get(kind);
    assert.equal(after.active, true, kind);
    assert.ok(after.lastSeen);
    const list = (await s.send('/api/tasks?client=' + kind)).body.tasks;
    assert.deepEqual(list.map((task: { client: { kind: string } }) => task.client.kind), [kind]);
    await s.send(path, { method: 'DELETE', headers });
  }
}));
