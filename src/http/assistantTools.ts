import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Toolbox } from '../assistant/ports.js';
import type { ToolSpec } from '../assistant/types.js';
import { runtimeBuildInfo } from '../core/buildInfo.js';

/** How the assistant is called wherever Waymark says who did something. */
export const ASSISTANT_NAME = 'Waymark assistant';
/**
 * A call has its own limits inside Waymark, and one that waits for a person has none. The client of the protocol would
 * give up after a minute, so it is told to wait for a day.
 */
const PATIENT_MS = 86_400_000;

type Content = { type: string; text?: string; resource?: { text?: string } };
/** Pictures are shown to the person; most models cannot see one, and each would take the room of a long page. */
const textOf = (content: unknown): string => (Array.isArray(content) ? content as Content[] : []).map(({ type, text, resource }) => type === 'text' ? text ?? '' : type === 'image' ? '[A picture. The person sees it in this chat.]' : resource?.text ?? `[${type}]`).join('\n');

/**
 * The tools of Waymark over its own MCP server, joined in memory: the same rights, approvals, limits and entries in the
 * ledger as for every other AI. `loaded`: what the model loaded beyond its list, kept from one turn to the next.
 */
export async function assistantTools(server: McpServer, loaded: Set<string>): Promise<Toolbox> {
  const client = new Client({ name: ASSISTANT_NAME, version: runtimeBuildInfo().version });
  const [near, far] = InMemoryTransport.createLinkedPair();
  let listed: ToolSpec[] | undefined;
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => { listed = undefined; });
  const close = async () => { await client.close().catch(() => undefined); await server.close().catch(() => undefined); };
  try { await server.connect(far); await client.connect(near); }
  catch (error) { await close(); throw error; }
  const call: Toolbox['call'] = async (name, input, signal) => {
    const { content, isError } = await client.callTool({ name, arguments: input }, undefined, { signal, timeout: PATIENT_MS });
    if (name === 'discover' && input.load === true && typeof input.name === 'string' && !isError) loaded.add(input.name);
    return { text: textOf(content), ...isError ? { failed: true } : {} };
  };
  for (const name of loaded) await call('discover', { name, load: true }, new AbortController().signal).catch(() => loaded.delete(name));
  return {
    tools: async () => listed ??= (await client.listTools()).tools.map(({ name, description, inputSchema }) => ({ name, ...description ? { description } : {}, inputSchema: inputSchema as Record<string, unknown> })),
    call,
    close
  };
}
