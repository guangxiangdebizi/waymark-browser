import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../../src/mcp/server.js';
import { TOOL_PROFILES } from '../../src/mcp/toolProfiles.js';

export interface SchemaResult { profile: string; tools: number; chars: number; estTokens: number; reductionVsFullPct: number }

/** What a client has to load before its first call: the answer to tools/list, per tool profile. Needs no browser. */
export async function measureToolSchemas(charsPerToken: number): Promise<SchemaResult[]> {
  const sizes = await Promise.all(TOOL_PROFILES.map(async profile => {
    const server = createMcpServer({ audit: {} } as never, {} as never, { toolProfile: { profile } });
    const client = new Client({ name: 'bench', version: '1' });
    const [near, far] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(far), client.connect(near)]);
    const { tools } = await client.listTools();
    await client.close();
    return { profile, tools: tools.length, chars: JSON.stringify(tools).length };
  }));
  const full = sizes.find(size => size.profile === 'full')!.chars;
  return sizes.map(size => ({ ...size, estTokens: Math.ceil(size.chars / charsPerToken), reductionVsFullPct: Number((100 * (1 - size.chars / full)).toFixed(1)) }));
}
