import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { accessServer } from './fixtures/accessServer.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../src/mcp/server.js';
import { RETIRED } from '../src/mcp/toolArguments.js';

async function connected(profile: 'full' | 'core') {
  const server = createMcpServer({ audit: { record() {} } } as never, {} as never, { toolProfile: { profile } });
  const client = new Client({ name: 'test', version: '1' });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args }) as { content: Array<{ text: string }> };
    return result.content[0].text;
  };
  return { client, call };
}

test('#368: no tool silently loses a key, even before a required field is supplied', async t => {
  for (const profile of ['full', 'core'] as const) {
    const { client, call } = await connected(profile);
    t.after(() => client.close());
    const tools = (await client.listTools()).tools;
    for (const tool of tools) {
      const text = await call(tool.name, { neverDeclared: 'must-not-echo', _meta: { probe: true } });
      assert.match(text, /USAGE/, tool.name + ': ' + text);
      assert.match(text, /neverDeclared/);
      assert.doesNotMatch(text, /_meta|must-not-echo/);
    }
    t.diagnostic(profile + ': ' + tools.length + ' tools');
    assert.match(await call('tabs', { acton: 'list' }), /action/);
    assert.match(await call('tabs', { idleMinutes: 3 }), /filter\.idleMinutes/);
    assert.doesNotMatch(await call('tabs', { banana: 1 }), /try /);
    assert.match(await call('act', { action: 'type' }), /try kind/);
    assert.doesNotMatch(await call('whoami', { _meta: { x: 1 } }), /USAGE|_meta/);
    if (profile === 'core') {
      const args = { action: 'collected', text: 'agent' };
      assert.match(await call('discover', { name: 'schedules', arguments: args }), /plan.text/);
      await call('discover', { name: 'schedules', load: true });
      assert.match(await call('schedules', args), /plan.text/);
    }
  }
});

test('#368: a program written for a former version goes on: what a tool no longer has is left out, and said after the answer', async t => {
  const { client, call } = await connected('full');
  t.after(() => client.close());
  const { tools } = await client.listTools(), has = new Map(tools.map(tool => [tool.name, Object.keys(tool.inputSchema.properties ?? {})]));
  // The names of the arguments as they were released. New ones are added; one that goes stays here and moves into RETIRED.
  const released = JSON.parse(readFileSync(resolve('tests/fixtures/toolNames.json'), 'utf8')) as Record<string, string[]>;
  for (const [tool, names] of Object.entries(released)) assert.deepEqual(names.filter(name => !has.get(tool)?.includes(name) && !RETIRED.get(tool)?.includes(name)), [], tool);
  for (const [tool, names] of has) assert.deepEqual(names.filter(name => !released[tool]?.includes(name)), [], `${tool}: add the new names to tests/fixtures/toolNames.json`);
  for (const [tool, names] of RETIRED) for (const name of names) assert.ok(!has.get(tool)?.includes(name), `${tool}.${name} is back`);

  const result = await client.callTool({ name: 'snapshot', arguments: { mode: 'interactive', depth: 2 } }) as { content: Array<{ text: string }> };
  assert.doesNotMatch(result.content[0].text, /USAGE/);
  assert.match(result.content.at(-1)!.text, /^Note: snapshot no longer has mode and depth/);
  assert.match(await call('snapshot', { mode: 'interactive', modes: 1 }), /modes[\s\S]*USAGE/, 'a name there never was is still refused');
});

test('#368: HTTP and waymark call deliver the actionable refusal', async t => {
  const s = await accessServer();
  t.after(() => s.close());
  const args = { action: 'collected', text: 'agent', limit: 3 };
  const result = await s.call(undefined, 'schedules', args);
  assert.equal(result.value.code, 'USAGE');
  assert.match(result.value.error, /plan.text.*plan.limit/);
  assert.equal((await s.call(undefined, 'tabs', { action: 'list', all: true })).error, false);
  assert.equal((await s.call(undefined, 'tabs', { action: 'list', all: true, mine: true })).value.code, 'USAGE');
  const python = process.env.WAYMARK_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  await assert.rejects(promisify(execFile)(python, ['-m', 'waymark_browser', '--url', s.base, 'call', 'schedules', JSON.stringify(args)],
    { env: { ...process.env, WAYMARK_HOME: s.home, PYTHONPATH: resolve('cli/src') }, windowsHide: true }), (err: any) => {
    assert.equal(err.code, 2, err.message);
    assert.match(err.stderr + err.stdout, /plan.text.*plan.limit/);
    return true;
  });
});

test('#368: field examples in tool descriptions use declared names', async t => {
  const { client } = await connected('full');
  t.after(() => client.close());
  const tools = (await client.listTools()).tools;
  let n = 0;
  for (const tool of tools) {
    const words = tool.description ?? '';
    for (const match of words.matchAll(/\{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\}/g)) {
      const prefix = words.slice(0, match.index).trimEnd().split(' ').slice(-2);
      const named = tools.find(other => prefix.includes(other.name));
      const target = named ?? tool;
      const schema = target.inputSchema.properties as Record<string, unknown>;
      const nested = prefix.at(-1) === 'or' && tool.name === 'navigate';
      const keys = match[0].slice(1, -1).replace(/\{.*\}/g, '').split(',').map(pair => pair.split(':')[0].trim());
      for (const key of keys) {
        assert.ok(nested ? JSON.stringify(schema.readyWhen).includes('"' + key + '"') : Object.hasOwn(schema, key), target.name + ': ' + match[0]);
      }
      n++;
    }
  }
  assert.ok(n > 0);
  t.diagnostic(n + ' examples');
});
