import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../src/mcp/server.js';

// Issue #27: in server mode (no desktop window) challenge human_start is refused before the job is looked up or changed.
// A desktop-capable server, and a direct createMcpServer caller that does not set desktop, keep the old behaviour.
// The runtime only needs a ledger that ignores entries; the broker records every lookup and command.
const runtime = { audit: { record: () => undefined } } as never;

async function humanStart(desktop: boolean | undefined) {
  const calls: string[] = [];
  const challenges = {
    get: (id: string) => { calls.push(`get ${id}`); return { id, pageId: 1, status: 'human_required' }; },
    command: async (action: string, id?: string) => { calls.push(`${action} ${id}`); return { id, status: action === 'human_start' ? 'human_takeover' : 'human_required' }; }
  } as never;
  const server = createMcpServer(runtime, challenges, (desktop === undefined ? {} : { desktop }) as never);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'claude-code', version: '1.0' });
  await server.connect(serverSide);
  await client.connect(clientSide);
  const call = async (args: Record<string, unknown>) => {
    const result = await client.callTool({ name: 'challenge', arguments: args });
    return { isError: !!result.isError, text: (result.content as { text: string }[])[0].text };
  };
  try {
    return { start: await call({ action: 'human_start', id: 'job-1' }), status: await call({ action: 'status', id: 'job-1' }), calls };
  } finally {
    await client.close();
    await server.close();
  }
}

test('server mode refuses challenge human_start with HUMAN_TAKEOVER and npm run app, before touching the job', async () => {
  const { start, status, calls } = await humanStart(false);
  assert.equal(start.isError, true);
  assert.match(start.text, /HUMAN_TAKEOVER/);
  assert.match(start.text, /npm run app/);
  assert.equal(status.isError, false, status.text);
  assert.deepEqual(calls, ['status job-1'], 'human_start never looked up or changed the job');
});

test('a desktop-capable server, and a caller that does not set desktop, still start human takeover', async () => {
  for (const desktop of [true, undefined]) {
    const { start, calls } = await humanStart(desktop);
    assert.equal(start.isError, false, start.text);
    assert.match(start.text, /human_takeover/);
    assert.deepEqual(calls, ['human_start job-1', 'status job-1']);
  }
});
