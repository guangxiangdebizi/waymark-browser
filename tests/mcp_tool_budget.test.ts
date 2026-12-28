import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { CONCISE } from '../src/mcp/conciseWording.js';
import { createMcpServer } from '../src/mcp/server.js';
import { TOOL_NOTES } from '../src/mcp/toolNotes.js';
import { PROFILE_BUDGETS, TOOL_PROFILES, TOOL_TIERS, type ToolProfile } from '../src/mcp/toolProfiles.js';

// #184: every client pays for its tool list on every turn. A new tool, field or sentence has to fit, or be found on demand.

async function listed(profile: ToolProfile): Promise<Tool[]> {
  const server = createMcpServer({ audit: {} } as never, {} as never, { toolProfile: { profile } });
  const client = new Client({ name: 'test', version: '1' });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  try { return (await client.listTools()).tools; } finally { await client.close(); }
}
/** Measured with the profiles of 0.31.0, before this gate. */
const BEFORE: Record<ToolProfile, [tools: number, chars: number]> = { core: [13, 20_942], extended: [25, 30_595], full: [39, 52_551] };

test('the tool list of each profile fits its budget', async t => {
  for (const profile of TOOL_PROFILES) {
    const tools = await listed(profile), chars = JSON.stringify(tools).length, [count, size] = BEFORE[profile];
    t.diagnostic(`${profile}: ${count} tools, ${size} characters before; ${tools.length} tools, ${chars} characters now (${(100 * (chars / size - 1)).toFixed(1)}%), budget ${PROFILE_BUDGETS[profile]}`);
    const largest = tools.map(tool => `${tool.name} ${JSON.stringify(tool).length}`).sort((a, b) => Number(b.split(' ')[1]) - Number(a.split(' ')[1])).slice(0, 5);
    assert.ok(chars <= PROFILE_BUDGETS[profile], `${profile} has ${chars} characters and may have ${PROFILE_BUDGETS[profile]}. Largest: ${largest.join(', ')}. See PROFILE_BUDGETS (src/mcp/toolProfiles.ts).`);
  }
});

test('the full list is word for word what clients have had', async () => {
  const known = JSON.parse(readFileSync(new URL('fixtures/fullToolList.json', import.meta.url), 'utf8')) as Record<string, string>;
  const now = (await listed('full')).map(tool => [tool.name, createHash('sha256').update(JSON.stringify(tool)).digest('hex').slice(0, 12)]);
  // Objects compare without order, and the order of the list is part of it.
  assert.deepEqual(now, Object.entries(known), 'a tool that changed on purpose gets its new hash in tests/fixtures/fullToolList.json');
});

test('every tool says what it is for and what it returns, and can be searched in English and Chinese', async () => {
  const all = new Set((await Promise.all(TOOL_PROFILES.map(listed))).flat().map(tool => tool.name));
  assert.deepEqual([...all].filter(name => !Object.hasOwn(TOOL_TIERS, name)), [], 'give each a tier in TOOL_TIERS (src/mcp/toolProfiles.ts)');
  assert.deepEqual([...all].filter(name => !Object.hasOwn(TOOL_NOTES, name)), [], 'describe each in TOOL_NOTES (src/mcp/toolNotes.ts)');
  assert.deepEqual(Object.keys(TOOL_NOTES).filter(name => !all.has(name)), [], 'these tools do not exist');
  for (const [name, { purpose, returns, words }] of Object.entries(TOOL_NOTES)) {
    assert.ok(purpose.length >= 10 && purpose.length <= 120, `${name}: the purpose is one line`);
    assert.ok(returns.length >= 3 && returns.length <= 120, `${name}: what it returns is one line`);
    if (TOOL_TIERS[name] !== 'legacy') assert.match(words, /[a-z]{3}.*\p{Script=Han}/u, `${name}: words in both languages`);
  }
});

test('the short wording belongs to words that are still in the full list, and is shorter', async () => {
  const full = JSON.stringify(await listed('full'));
  for (const [before, short] of Object.entries(CONCISE)) {
    assert.ok(full.includes(JSON.stringify(before)), `no longer in the full list: ${before.slice(0, 80)}`);
    assert.ok(short.length < before.length || /challenge|pauses/.test(short), `not shorter: ${short}`);
  }
});

test('what tools share is explained once, by act, and a step of batch names its fields', async () => {
  const core = await listed('core'), field = (tool: string, name: string) => core.find(item => item.name === tool)!.inputSchema.properties![name] as Record<string, any>;
  assert.equal(core[0].name, 'act', 'who reads the list meets the shared fields first');
  assert.match(field('act', 'page').description, /"opened"/);
  for (const tool of ['read', 'batch', 'grep']) assert.deepEqual(field(tool, 'page'), { description: 'As for act.', type: ['integer', 'string'] });
  assert.equal(JSON.stringify(core).split('X-Waymark-Changes').length, 2);
  const step = field('batch', 'steps').items;
  assert.deepEqual(Object.keys(step.properties), ['kind', 'files', 'ms', 'url'], 'the fields that act does not have');
  assert.match(step.description, /act tool's fields except page, kind, ifSnapshot/);
  assert.ok(step.properties.kind.enum.includes('upload'));
  // Every field that act has in the full list is in the short one, each with the values it takes.
  const full = (await listed('full')).find(tool => tool.name === 'act')!.inputSchema.properties as Record<string, any>;
  for (const [name, { enum: values }] of Object.entries(full)) if (!['target', 'position'].includes(name)) assert.deepEqual(field('act', name).enum, values, name);
});
