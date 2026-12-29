import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { measureToolSchemas } from '../benchmarks/tokens/schemas.js';
import { otherWays } from '../src/mcp/toolListing.js';
import { CONCISE } from '../src/mcp/conciseWording.js';
import { createMcpServer, type McpOptions } from '../src/mcp/server.js';
import { inToolProfile, requestedToolProfile, TOOL_TIERS } from '../src/mcp/toolProfiles.js';
import { accessServer } from './fixtures/accessServer.js';

const CORE = ['act', 'await_human_help', 'batch', 'discover', 'download', 'grep', 'navigate', 'read', 'request_human_help', 'screenshot', 'snapshot', 'tabs', 'upload', 'wait'];
const EXTENDED = [...CORE, 'auth_status', 'challenge', 'cookies', 'diff', 'evaluate', 'name_session', 'pdf', 'scripts', 'skills', 'tab_groups', 'whoami', 'windows'].sort();
// tools/list of every version so far, in its order.
const BEFORE = ['grep', 'upload', 'diff', 'tab_groups', 'save_skill', 'list_skills', 'mark_skill_run', 'pdf', 'windows', 'history', 'batch', 'profiles', 'scripts', 'tabs', 'audit', 'ui_config',
  'name_session', 'whoami', 'report_usage', 'stats', 'screenshot', 'navigate', 'snapshot', 'read', 'download', 'evaluate', 'act', 'wait', 'cookies', 'auth_status', 'request_human_help',
  'await_human_help', 'challenge', 'capabilities', 'plugins', 'traces'];
/** Tools made since: at the end, so that what clients had keeps its place. */
const FULL = [...BEFORE, 'network', 'schedules', 'automations', 'instance'];
const version = JSON.parse(readFileSync('package.json', 'utf8')).version;

async function connected(options: McpOptions, work: (client: Client) => Promise<void>) {
  const server = createMcpServer({ audit: {} } as never, {} as never, options);
  const client = new Client({ name: 'test', version: '1' });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  try { await work(client); } finally { await client.close(); }
}
const names = async (client: Client) => (await client.listTools()).tools.map(tool => tool.name);

test('each tool profile lists its tools, and a client that asks for none has what it had', async () => {
  await connected({}, async client => {
    assert.deepEqual(await names(client), FULL);
    assert.equal(client.getServerVersion()?.version, version);
    assert.equal(client.getInstructions(), undefined);
  });
  await connected({ toolProfile: { profile: 'full' } }, async client => assert.deepEqual(await names(client), FULL));
  await connected({ toolProfile: { profile: 'extended' } }, async client => assert.deepEqual((await names(client)).sort(), EXTENDED));
  await connected({ toolProfile: { profile: 'core' } }, async client => {
    assert.deepEqual((await names(client)).sort(), CORE);
    const refused = await client.callTool({ name: 'cookies', arguments: { action: 'export' } });
    assert.match(JSON.stringify(refused), /cookies not found/, 'what is not listed is not there');
  });
});

test('every tool has a tier, and the tiers name no tool that does not exist', async () => {
  const registered = new Set(FULL.concat('skills', 'discover'));
  assert.deepEqual(Object.keys(TOOL_TIERS).filter(name => !registered.has(name)), []);
  assert.deepEqual([...registered].filter(name => !Object.hasOwn(TOOL_TIERS, name)), [], 'add it to TOOL_TIERS (src/mcp/toolProfiles.ts)');
  assert.equal(inToolProfile('full', 'brand_new'), true);
  assert.equal(inToolProfile('extended', 'brand_new'), false);
  assert.equal(inToolProfile('core', 'constructor'), false);
});

test('core is at least 70% smaller than full, and says as much about its fields', async () => {
  const sizes = Object.fromEntries((await measureToolSchemas(4)).map(size => [size.profile, size]));
  assert.ok(sizes.core.reductionVsFullPct >= 70, `core is ${sizes.core.reductionVsFullPct}% smaller`);
  assert.ok(sizes.extended.chars < sizes.full.chars);
  let full: Record<string, any> = {};
  await connected({}, async client => { full = Object.fromEntries((await client.listTools()).tools.map(tool => [tool.name, tool])); });
  await connected({ toolProfile: { profile: 'extended' } }, async client => {
    for (const tool of (await client.listTools()).tools) {
      if (tool.name === 'skills' || tool.name === 'discover') continue;
      const before = full[tool.name];
      assert.equal(tool.description, CONCISE[before.description] ?? before.description, tool.name);
      const names = Object.keys(before.inputSchema.properties);
      // A field that has another way to say it: position is offset, target is find, the others are in toolListing.ts.
      const second = names.filter(name => name === 'target' || name === 'position' || otherWays(tool.name).includes(name));
      assert.deepEqual(Object.keys(tool.inputSchema.properties!), Object.keys(before.inputSchema.properties).filter(name => !second.includes(name)), tool.name);
      assert.deepEqual(tool.inputSchema.required, before.inputSchema.required, tool.name);
    }
    const [first, ...rest] = (await client.listTools()).tools.filter(tool => tool.inputSchema.properties!.page);
    assert.match((first.inputSchema.properties!.page as { description: string }).description, /"opened"/);
    assert.match((rest[0].inputSchema.properties!.page as { description: string }).description, new RegExp(first.name));
  });
});

test('the profile is chosen for each connection, by address or header; an unknown name keeps every tool and says so', async () => {
  assert.deepEqual(requestedToolProfile(undefined, undefined), { profile: 'full' });
  assert.deepEqual(requestedToolProfile('Core', 'extended'), { profile: 'core' });
  assert.deepEqual(requestedToolProfile(undefined, ['core']), { profile: 'full' });
  assert.deepEqual(requestedToolProfile(undefined, 'work'), { profile: 'full', unknown: 'work' });
  const s = await accessServer();
  const listed = async (path: string, headers: Record<string, string> = {}) => {
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(s.base + path), { requestInit: { headers } }));
    try { return { count: (await names(client)).length, instructions: client.getInstructions(), version: client.getServerVersion()?.version }; } finally { await client.close(); }
  };
  try {
    const [plain, core, extended, header, unknown] = await Promise.all([listed('/mcp'), listed('/mcp?profile=core'), listed('/mcp?profile=extended'), listed('/mcp', { 'x-waymark-tool-profile': 'core' }), listed('/mcp?profile=work')]);
    assert.deepEqual([plain, core, extended, header, unknown].map(answer => answer.count), [FULL.length, CORE.length, EXTENDED.length, CORE.length, FULL.length]);
    assert.equal(plain.version, version);
    assert.match(unknown.instructions ?? '', /no tool profile "work".*core, extended, full/);
    // The command line asks without a session, and each request says for itself.
    const stateless = await s.send('/mcp?profile=core', { headers: { accept: 'application/json, text/event-stream', 'x-waymark-stateless': '1' }, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
    assert.equal(stateless.body.result.tools.length, CORE.length);
  } finally { await s.close(); }
});

test('skills does with an action what its three old names do', async () => {
  const s = await accessServer();
  const client = new Client({ name: 'codex', version: '1' });
  const call = async (name: string, args: Record<string, unknown> = {}, on = client) => {
    const { content, isError } = await on.callTool({ name, arguments: args }) as { content: Array<{ text: string }>; isError?: boolean };
    const text = content[0].text;
    return { isError: Boolean(isError), value: JSON.parse(text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n[END_'))) };
  };
  const old = new Client({ name: 'codex', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${s.base}/mcp?profile=extended`)));
  await old.connect(new StreamableHTTPClientTransport(new URL(`${s.base}/mcp`)));
  try {
    const saved = await call('skills', { action: 'save', name: 'weekly-report', description: 'Make the report', steps: ['Open it'] });
    assert.equal(saved.isError, false, JSON.stringify(saved.value));
    // Without a name it is a line for each (#110); the old name keeps its answer.
    assert.deepEqual((await call('skills')).value, { count: 1, index: 'weekly-report: Make the report' });
    assert.equal((await call('list_skills', {}, old)).value[0].name, 'weekly-report');
    assert.equal((await call('skills', { action: 'mark_run', name: 'weekly-report' })).value.runs, 1);
    assert.deepEqual((await call('skills', { action: 'get', name: 'weekly-report' })).value, (await call('list_skills', { name: 'weekly-report' }, old)).value);
    assert.equal((await call('mark_skill_run', { name: 'weekly-report' }, old)).value.runs, 2);
    for (const args of [{ action: 'get' }, { action: 'save', name: 'x' }, { action: 'mark_run' }]) assert.equal((await call('skills', args)).value.code, 'USAGE', JSON.stringify(args));
  } finally { await client.close(); await old.close(); await s.close(); }
});

test('what a page said is labelled with the origin of that page, and nothing else is', async () => {
  const s = await accessServer();
  const origin = async (name: string, args: Record<string, unknown> = {}) => {
    const { body } = await s.send('/mcp', { headers: { accept: 'application/json, text/event-stream', 'x-waymark-stateless': '1', 'x-waymark-client': 'cli/1', 'x-waymark-session': 's' }, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
    return /^\[UNTRUSTED_PAGE_CONTENT nonce=\S+ origin=(\S+)\]\n/.exec(body.result.content[0].text)?.[1];
  };
  try {
    assert.equal(await origin('tabs', { action: 'new', url: 'http://127.0.0.1:3000/a?token=x' }), 'http://127.0.0.1:3000');
    assert.equal(await origin('navigate', { page: 1, url: 'https://user.test:8443/b' }), 'https://user.test:8443');
    // Read before the tab went on: the address that came with the text counts.
    s.runtime.read = (async () => ({ page: 1, url: 'https://first.test/', text: 'hello' })) as never;
    s.runtime.snapshot = (async () => { throw Object.assign(new Error('gone'), { code: 'X' }); }) as never;
    assert.equal(await origin('read', { page: 1 }), 'https://first.test');
    assert.equal(await origin('navigate', { page: 1, url: 'about:blank' }), 'null');
    for (const tool of ['whoami', 'profiles', 'tabs', 'snapshot']) assert.equal(await origin(tool), 'local-waymark', tool);
  } finally { await s.close(); }
});
