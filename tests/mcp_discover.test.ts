import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { createMcpServer, type McpOptions } from '../src/mcp/server.js';
import { accessServer } from './fixtures/accessServer.js';

// #184: a small profile leaves tools out, and discover finds them and calls them as if they were listed.

type Server = Awaited<ReturnType<typeof accessServer>>;
type Result = { content: Array<{ text: string }>; isError?: boolean };
/** The value in a result, with or without the envelope around page content. */
const valueOf = ({ content: [{ text }] }: Result) => JSON.parse(text.startsWith('[UNTRUSTED') ? text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n[END_')) : text);

async function using(client: Client, s: Server, path: string, token?: string) {
  await client.connect(new StreamableHTTPClientTransport(new URL(s.base + path), token ? { requestInit: { headers: { authorization: `Bearer ${token}` } } } : {}));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args }) as Result;
    return { error: Boolean(result.isError), value: valueOf(result) };
  };
  return { call, discover: (args: Record<string, unknown>) => call('discover', args), names: async () => (await client.listTools()).tools.map(tool => tool.name) };
}
async function session(path: string, work: (use: Awaited<ReturnType<typeof using>>, s: Server, client: Client) => Promise<void>) {
  const s = await accessServer(), client = new Client({ name: 'codex', version: '1' });
  try { await work(await using(client, s, path), s, client); } finally { await client.close(); await s.close(); }
}
const calls = (s: Server) => s.audit.all().filter(event => event.action === 'mcp.call').map(event => event.detail as { tool: string; ok: boolean; args: Record<string, unknown> });

test('discover finds tools in English and Chinese, and says which are listed already', () => session('/mcp?profile=core', async ({ discover }) => {
  const first = async (query: string) => (await discover({ query })).value.tools[0]?.name;
  for (const [query, name] of [['captcha', 'challenge'], ['export login cookies', 'cookies'], ['am I logged in to github', 'auth_status'], ['proxy node', 'network'], ['recurring schedule', 'schedules'],
    ['run JavaScript', 'evaluate'], ['print to PDF', 'pdf'], ['验证码', 'challenge'], ['导出登录 cookie', 'cookies'], ['是否已登录', 'auth_status'], ['怎么换一个代理节点', 'network'], ['每天定时运行', 'schedules'],
    ['执行一段脚本代码', 'evaluate'], ['打印成 PDF', 'pdf'], ['浏览记录', 'history'], ['ui_config', 'ui_config']]) assert.equal(await first(query), name, query);
  const { value } = await discover({ query: '点击按钮' });
  assert.deepEqual(Object.keys(value.tools[0]), ['name', 'purpose', 'listed']);
  assert.equal(value.tools.find((tool: { name: string }) => tool.name === 'act').listed, true);
  const nothing = (await discover({ query: 'xyzzy' })).value;
  assert.deepEqual(nothing.tools, []);
  assert.match(nothing.note, /cookies.*schedules/, 'so that the next try is not a guess');
  const everything = (await discover({})).value.tools.map((tool: { name: string }) => tool.name);
  assert.ok(everything.includes('profiles') && !everything.includes('act') && !everything.includes('save_skill') && !everything.includes('discover'));
}));

test('the list names what it leaves out, so an agent knows what it is missing', () => session('/mcp?profile=core', async (_use, _s, client) => {
  const { tools } = await client.listTools(), { description } = tools.find(tool => tool.name === 'discover')!;
  for (const name of ['cookies', 'evaluate', 'network', 'schedules', 'skills', 'instance']) assert.match(description!, new RegExp(`\\b${name}\\b`));
  assert.doesNotMatch(description!, /\b(act|snapshot|save_skill)\b/);
}));

test('a name gives the fields of that tool in full, without pointing to another', () => session('/mcp?profile=core', async ({ discover }) => {
  const { value } = await discover({ name: 'cookies' });
  assert.deepEqual(value.inputSchema.properties.action.enum, ['export', 'import', 'sources']);
  assert.deepEqual(value.inputSchema.required, ['action']);
  assert.match(value.description, /never enter the audit ledger/);
  assert.ok(value.returns.length > 10);
  const batch = (await discover({ name: 'mcp__waymark__batch' })).value;
  assert.equal(batch.listed, true);
  assert.doesNotMatch(JSON.stringify(batch.inputSchema), /As for|act tool/);
  assert.ok(batch.inputSchema.properties.steps.items.properties.selector);
  assert.match(batch.inputSchema.properties.page.description, /"opened"/);
  // The old names stay usable for who knows them.
  assert.equal((await discover({ name: 'list_skills', arguments: {} })).error, false);
}));

test('a call through discover is a call of that tool: same answer, same ledger entry, no entry of discover', () => session('/mcp?profile=core', async ({ call, discover }, s) => {
  await call('tabs', { action: 'new', url: 'https://a.test/' });
  const through = await discover({ name: 'tabs', arguments: { action: 'list' } }), direct = await call('tabs', { action: 'list' });
  assert.deepEqual(through, direct);
  const { value, error } = await discover({ name: 'profiles', arguments: { action: 'list' } });
  assert.equal(error, false);
  assert.ok(value.profiles.some((profile: { name: string }) => profile.name === 'work'));
  // A default that the schema fills in arrives too.
  assert.ok((await discover({ name: 'instance', arguments: { action: 'health' } })).value);
  assert.deepEqual(calls(s).map(({ tool, ok }) => [tool, ok]), [['tabs', true], ['tabs', true], ['tabs', true], ['profiles', true], ['instance', true]]);
  assert.deepEqual(calls(s)[3].args, { action: 'list' });
  assert.equal(s.audit.all().filter(event => event.action === 'mcp.call')[3].actor?.tool, 'profiles');
  await discover({ query: 'my secret search' });
  assert.deepEqual(calls(s).at(-1)!.tool, 'discover');
  assert.doesNotMatch(JSON.stringify(calls(s).at(-1)), /secret/, 'what was looked for is not kept');
}));

test('wrong arguments, unknown tools and discover itself are refused with what to do instead', () => session('/mcp?profile=core', async ({ discover }, s) => {
  const wrong = await discover({ name: 'cookies', arguments: { action: 'steal', domains: 'a.test' } });
  assert.equal(wrong.error, true);
  assert.equal(wrong.value.code, 'USAGE');
  assert.match(wrong.value.error, /cookies; nothing was done.*action: .*"export".*domains: /);
  assert.deepEqual(wrong.value.fields, { name: 'cookies' });
  const unknown = await discover({ name: 'cookie_export' });
  assert.equal(unknown.value.code, 'USAGE');
  assert.equal(unknown.value.similar[0], 'cookies');
  assert.equal((await discover({ name: 'constructor', arguments: {} })).value.code, 'USAGE');
  const itself = await discover({ name: 'discover', arguments: { name: 'discover', arguments: { name: 'discover', arguments: {} } } });
  assert.match(itself.value.error, /does not call itself/);
  assert.equal((await discover({ arguments: { action: 'list' } })).value.code, 'USAGE');
  assert.deepEqual([...new Set(calls(s).map(({ tool, ok }) => `${tool} ${ok}`))], ['discover false'], 'no tool ran');
}));

test('a token keeps its limits: discover says what it may not use, and the call is refused like a direct one', async () => {
  const s = await accessServer({ access: 'token' });
  const make = async (body: object) => (await s.send('/api/tokens', { token: s.master(), body })).body.token as string;
  const reader = new Client({ name: 'codex', version: '1' }), full = new Client({ name: 'codex', version: '1' });
  try {
    const token = await make({ scopes: ['read'], profiles: ['work'] });
    const { discover } = await using(reader, s, '/mcp?profile=core', token), direct = await using(full, s, '/mcp', token);
    const found = (await discover({ query: 'cookies' })).value.tools[0];
    assert.equal(found.name, 'cookies', 'it is not hidden');
    assert.match(found.noPermission, /"cookies" scope/);
    const about = (await discover({ name: 'cookies' })).value;
    assert.match(about.noPermission, /"cookies" scope/);
    assert.match(about.hint, /waymark tokens create/);
    assert.equal(about.inputSchema, undefined, 'fields nobody here can use');
    assert.deepEqual((await discover({ name: 'profiles' })).value.allowedActions, ['list', 'health', 'pool', 'memory']);

    const args = { action: 'export' }, refused = await discover({ name: 'cookies', arguments: args });
    assert.equal(refused.error, true);
    assert.equal(refused.value.code, 'ACCESS_DENIED');
    assert.deepEqual(refused, await direct.call('cookies', args));
    // Part of a tool is refused the same way, and not with the advice to load it first.
    const retire = { action: 'retire', profile: 'work' };
    assert.deepEqual(await discover({ name: 'profiles', arguments: retire }), await direct.call('profiles', retire));
    assert.equal((await discover({ name: 'profiles' })).value.loadFirst, undefined);
    const denied = s.audit.all().filter(event => event.action === 'access.denied').map(event => (event.detail as { tool: string }).tool);
    assert.deepEqual(denied, ['cookies', 'cookies', 'profiles', 'profiles']);
    assert.equal((await discover({ name: 'cookies', load: true })).value.loaded, undefined, 'and it is not added to the list');
    // The profile is checked where the call meets it, as always.
    assert.deepEqual((await discover({ name: 'profiles', arguments: { action: 'list' } })).value.profiles.map((profile: { name: string }) => profile.name), ['work']);
  } finally { await reader.close(); await full.close(); await s.close(); }
});

test('what goes beyond pages is called under its own name, so whoever approved discover did not approve that', () => session('/mcp?profile=core', async ({ call, discover, names }, s) => {
  for (const [name, args] of [['evaluate', { expression: '1' }], ['cookies', { action: 'export' }], ['cookies', { action: 'sources' }], ['profiles', { action: 'retire', profile: 'work' }], ['instance', {}]] as const) {
    const { error, value } = await discover({ name, arguments: args });
    assert.deepEqual([error, value.code, value.example], [true, 'USAGE', { name, load: true }], name);
    assert.match(value.error, /under its own name.*Nothing was done/);
  }
  assert.ok(calls(s).every(({ tool }) => tool === 'discover'), 'no tool ran');
  assert.equal((await discover({ name: 'evaluate' })).value.loadFirst, true);
  assert.equal((await discover({ name: 'evaluate' })).value.call, undefined);
  const { value } = await discover({ name: 'profiles' });
  assert.ok(value.loadFirst.includes('retire') && !value.loadFirst.includes('list') && value.call);
  assert.equal((await discover({ name: 'pdf' })).value.loadFirst, undefined);
  // Loading and calling at once loads only: the client has not asked its person yet.
  const both = await discover({ name: 'cookies', arguments: { action: 'export' }, load: true });
  assert.match(both.value.error, /It is in your list: call it directly/);
  assert.ok((await names()).includes('cookies'));
  assert.equal((await discover({ name: 'cookies', arguments: { action: 'export' } })).error, true, 'not through discover either way');
  assert.equal((await call('cookies', { action: 'export' })).error, false);
}));

test('pause, a stopped task and the refusal to confirm oneself hold through discover as well', () => session('/mcp?profile=core', async ({ call, discover }, s) => {
  await call('tabs', { action: 'new', url: 'https://a.test/' });
  const confirmed = { kind: 'click', selector: 'button', confirmed: true };
  const self = await discover({ name: 'act', arguments: confirmed });
  assert.equal(self.value.code, 'ACTION_DENIED');
  assert.deepEqual(self, await call('act', confirmed));

  assert.equal((await s.send('/api/control', { body: { paused: true } })).status, 200);
  const opening = { action: 'new', url: 'https://b.test/' };
  const paused = await discover({ name: 'tabs', arguments: opening });
  assert.equal(paused.value.code, 'PAUSED');
  assert.deepEqual(paused, await call('tabs', opening));
  await s.send('/api/control', { body: { paused: false } });

  const { taskId } = (await discover({ name: 'whoami', arguments: {} })).value;
  assert.equal((await s.send(`/api/tasks/${taskId}/stop`, { body: {} })).status, 200);
  const writing = await discover({ name: 'tabs', arguments: opening });
  assert.equal(writing.value.code, 'TASK_STOPPED');
  assert.equal((await discover({ query: 'cookies' })).error, false, 'looking something up writes nothing');
}));

test('a call through discover ends at the time limit of its tool, like a direct one', async t => {
  const recorded: Array<{ action: string; detail: { tool: string; code?: string } }> = [];
  const never = () => new Promise(() => undefined);
  const runtime = { audit: { record: (event: never) => { recorded.push(event); } }, pdf: never, manageScripts: never } as never;
  const connect = async (options: McpOptions) => {
    const server = createMcpServer(runtime, {} as never, { ...options, actor: () => ({ agent: 'codex', source: 'declared', transport: 'mcp-session' }) });
    const client = new Client({ name: 'test', version: '1' });
    const [near, far] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(far), client.connect(near)]);
    return client;
  };
  const core = await connect({ toolProfile: { profile: 'core' } }), full = await connect({});
  t.after(async () => { await core.close(); await full.close(); });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  // scripts takes a budget of its own, which moves its limit; pdf has the usual one.
  for (const [name, args, limit] of [['pdf', {}, 120_000], ['scripts', { action: 'run', name: 'x', budgetMs: 119_000 }, 134_000]] as const) {
    const both = [core.callTool({ name: 'discover', arguments: { name, arguments: args } }, undefined, { timeout: 1e8 }), full.callTool({ name, arguments: args }, undefined, { timeout: 1e8 })];
    let done = 0;
    for (const call of both) void call.then(() => { done++; });
    for (let i = 0; i < 20; i++) await settle();
    t.mock.timers.tick(limit - 1);
    for (let i = 0; i < 20; i++) await settle();
    assert.equal(done, 0, `${name} waits for its limit`);
    t.mock.timers.tick(1);
    // A tool that is told to stop may say within this time what it had sent (#284).
    for (let i = 0; i < 20; i++) await settle();
    t.mock.timers.tick(300);
    const [through, direct] = (await Promise.all(both) as Result[]).map(valueOf);
    assert.equal(through.code, 'TIMEOUT');
    assert.equal(through.deadlineMs, limit);
    assert.deepEqual(through, direct);
  }
  assert.deepEqual(recorded.filter(event => event.action === 'mcp.call').map(event => [event.detail.tool, event.detail.code]).sort(),
    [['pdf', 'TIMEOUT'], ['pdf', 'TIMEOUT'], ['scripts', 'TIMEOUT'], ['scripts', 'TIMEOUT']]);
});

test('load adds a tool to the end of this connection\'s list and tells the client; nothing else changes a list', () => session('/mcp?profile=core', async ({ call, discover, names }, s, client) => {
  let changes = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => { changes++; });
  const before = await names();
  await discover({ query: 'cookies' });
  await discover({ name: 'cookies' });
  await discover({ name: 'profiles', arguments: { action: 'list' } });
  assert.deepEqual(await names(), before);
  assert.equal(changes, 0, 'using a tool leaves the list, and with it the prompt cache, alone');
  assert.equal((await discover({ name: 'cookies', load: true })).value.loaded, true);
  assert.deepEqual(await names(), [...before, 'cookies']);
  assert.ok(changes >= 1);
  assert.equal((await call('cookies', { action: 'export' })).error, false, 'and now it has a name of its own');
  assert.equal((await discover({ name: 'cookies', load: true })).value.loaded, true);
  assert.deepEqual(await names(), [...before, 'cookies'], 'once');
  const other = new Client({ name: 'codex', version: '1' });
  try { assert.deepEqual(await (await using(other, s, '/mcp?profile=core')).names(), before, 'another connection keeps its list'); } finally { await other.close(); }
  // Without a session each request has a list of its own.
  const { body } = await s.send('/mcp', { headers: { accept: 'application/json, text/event-stream', 'x-waymark-stateless': '1', 'x-waymark-tool-profile': 'core' },
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'discover', arguments: { name: 'cookies', load: true } } } });
  assert.equal(valueOf(body.result).loaded, false);
  assert.match(valueOf(body.result).note, /no session/);
}));

test('discover is in the small profiles only: whoever has every tool has nothing to discover', () => session('/mcp', async ({ names }) => {
  assert.equal((await names()).includes('discover'), false);
}));

test('extended leaves out less, and finds the rest the same way', () => session('/mcp?profile=extended', async ({ discover, names }, s) => {
  assert.ok((await names()).includes('discover'));
  assert.equal((await discover({ query: '代理' })).value.tools[0].name, 'network');
  const args = { action: 'status' }, { error, value } = await discover({ name: 'network', arguments: args }), direct = await s.call(undefined, 'network', args);
  assert.deepEqual({ error, value }, { error: direct.error, value: direct.value }, 'also when the tool itself has something to refuse');
  assert.equal((await discover({ query: 'cookies' })).value.tools[0].listed, true);
}));
