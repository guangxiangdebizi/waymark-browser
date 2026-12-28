import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { servePages, startElectronApp } from './fixtures/electronApp.js';

// #104 in the real app: page text says which site it came from, and a client that asks for `core` can work with it.
const site = await servePages({ '/a': '<title>A</title><h1>Hello from a page</h1><button>Go</button>' });
const app = await startElectronApp();
const client = new Client({ name: 'codex-mcp-client', version: '1' });
try {
  await client.connect(new StreamableHTTPClientTransport(new URL(`${app.base}/mcp?profile=core`)));
  assert.equal(client.getServerVersion()?.version, JSON.parse(readFileSync('package.json', 'utf8')).version);
  assert.equal((await client.listTools()).tools.length, 14);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const { content, isError } = await client.callTool({ name, arguments: args }) as { content: Array<{ text: string }>; isError?: boolean };
    const [, origin, body] = /^\[UNTRUSTED_PAGE_CONTENT nonce=\S+ origin=(\S+)\]\n([^]*)\n\[END_/.exec(content[0].text)!;
    assert.ok(!isError, body);
    return { origin, value: JSON.parse(body) };
  };
  const { value: tab } = await call('tabs', { action: 'new' });
  assert.equal((await call('navigate', { page: tab.id, url: `${site.url}/a` })).origin, site.url);
  for (const tool of ['read', 'snapshot', 'grep']) {
    const { origin, value } = await call(tool, { page: tab.id, ...(tool === 'grep' ? { pattern: 'Hello' } : {}) });
    assert.match(JSON.stringify(value), /Hello from a page/);
    assert.equal(origin, site.url, tool);
  }
  // Without a tab id the current tab is meant, and its origin is just as good.
  assert.equal((await call('read')).origin, site.url);
  assert.equal((await call('tabs')).origin, 'local-waymark');
  console.log(`page text is labelled origin=${site.url}`);
} finally {
  await client.close();
  await app.stop();
  site.server.closeAllConnections(); site.server.close();
}
console.log('CONTENT ORIGIN E2E PASS');
