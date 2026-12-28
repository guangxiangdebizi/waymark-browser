import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { ToolProfile } from './toolProfiles.js';

/** A client's MCP session as it can be told to another process: its id, whose it is, and how the client introduced itself. */
export interface SavedSession {
  id: string;
  /** The session's name in tasks and in the ledger. */
  key: string;
  owner: string;
  initialize: unknown;
  cli?: string;
  toolProfile: { profile: ToolProfile; unknown?: string };
  /** It named itself instead of keeping a session of its own (#111): several calls share the key. */
  stateless?: true;
}
export interface McpSession extends SavedSession { transport: StreamableHTTPServerTransport; server: McpServer }

interface WebTransport { handleRequest(request: Request, options?: { parsedBody?: unknown }): Promise<Response> }

/**
 * Opens a session again in a new process, under its old id (#142): the server hears the client's own introduction once
 * more, and the client, which waits for nothing, just sends its next call. False: this SDK offers no way in, and the
 * client initializes again as after any restart.
 */
export async function introduceAgain(transport: StreamableHTTPServerTransport, initialize: unknown): Promise<boolean> {
  const web = (transport as unknown as { _webStandardTransport?: WebTransport })._webStandardTransport;
  if (typeof web?.handleRequest !== 'function') return false;
  const say = async (body: unknown, session?: string) => {
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(session ? { 'mcp-session-id': session } : {}) };
    const response = await web.handleRequest(new Request('http://127.0.0.1/mcp', { method: 'POST', headers, body: JSON.stringify(body) }), { parsedBody: body });
    await response.text();
    return response.ok;
  };
  return await say(initialize) && await say({ jsonrpc: '2.0', method: 'notifications/initialized' }, transport.sessionId);
}
