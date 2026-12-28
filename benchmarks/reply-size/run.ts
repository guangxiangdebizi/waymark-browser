/**
 * What a reply costs a model (#185): the text a client gets for snapshot and read, per tool profile, in tokens.
 *
 *   npx tsx benchmarks/reply-size/run.ts --pages DIR [--tokenizer MODULE_DIR] [--json FILE]
 *
 * DIR holds .html files (the six fixture pages of #156 were used). MODULE_DIR is a node_modules with js-tiktoken; without
 * it only characters are counted. Works on any commit since 0.32, so a run before a change and one after compare.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Actor } from '../../src/audit/Actor.js';
import { createMcpServer } from '../../src/mcp/server.js';
import { perceptionHarness } from '../../tests/fixtures/perception.js';

const option = (name: string) => { const at = process.argv.indexOf(`--${name}`); return at < 0 ? undefined : process.argv[at + 1]; };
const pages = resolve(option('pages') ?? '.'), files = readdirSync(pages).filter(name => name.endsWith('.html')).sort(), modules = option('tokenizer');

function tokenizer(): (text: string) => number | null {
  if (!modules) return () => null;
  const load = createRequire(join(resolve(modules), 'x.js')), { Tiktoken } = load('js-tiktoken/lite'), ranks = load('js-tiktoken/ranks/cl100k_base');
  const coder = new Tiktoken(ranks.default ?? ranks);
  return text => coder.encode(text, [], []).length;
}
const tokens = tokenizer(), h = await perceptionHarness(Object.fromEntries(files.map((name, at) => [`/${at}`, readFileSync(join(pages, name), 'utf8')])));
const rows: Array<Record<string, unknown>> = [];
try {
  for (const profile of ['full', 'core'] as const) {
    const server = createMcpServer(h.runtime, {} as never, { toolProfile: { profile }, actor: () => ({ agent: 'size', source: 'declared', transport: 'mcp-http', session: profile }) as Actor }), client = new Client({ name: 'size', version: '1' });
    const [near, far] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(far), client.connect(near)]);
    const ask = async (name: string, args: Record<string, unknown>) => ((await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }> }).content[0].text;
    for (const [at, file] of files.entries()) {
      const { id: page } = await h.open(`/${at}`);
      for (const tool of ['snapshot', 'read']) {
        const text = await ask(tool, { page });
        rows.push({ profile, file, tool, chars: text.length, tokens: tokens(text), refs: new Set(text.match(/\[ref=e\d+/g)).size, cut: /"leftOut"/.test(text) || /"truncated": ?true/.test(text) });
      }
    }
    await client.close();
  }
} finally {
  await h.close();
}
console.table(rows);
for (const profile of ['full', 'core']) for (const tool of ['snapshot', 'read']) {
  const own = rows.filter(row => row.profile === profile && row.tool === tool), sum = (key: string) => own.reduce((total, row) => total + Number(row[key]), 0);
  console.log(`${profile} ${tool}: ${sum('chars')} characters, ${sum('tokens')} tokens on ${own.length} pages`);
}
if (option('json')) writeFileSync(option('json')!, JSON.stringify(rows, null, 2));
