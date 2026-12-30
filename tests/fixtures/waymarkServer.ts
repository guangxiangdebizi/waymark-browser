import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ChallengeBroker } from '../../src/challenge/ChallengeBroker.js';
import type { ServerHooks } from '../../src/server.js';
import { startServer } from '../../src/server.js';
import type { AppConfig } from '../../src/types.js';
import { freeLoopbackPort } from './freePort.js';
import { perceptionHarness, type PerceptionHarness, type Site } from './perception.js';

export interface Reply { ok: boolean; text: string; data: Record<string, any> }
export interface Agent { call(tool: string, args?: Record<string, unknown>, tries?: number): Promise<Reply>; tools(): Promise<string[]>; close(): Promise<void> }
export interface WaymarkHarness extends PerceptionHarness {
  config: AppConfig;
  /** Waymark's own address: MCP, API and console. */
  waymark: string;
  /** An AI connected over MCP, under its own name. */
  agent(name: string, headers?: Record<string, string>): Promise<Agent>;
  /** A request as the console sends it; pass other headers to be somebody else. */
  api(path: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; body: any }>;
}

/** The whole of Waymark without a desktop window: a headless browser, fixture pages, the server and real MCP clients. */
export async function waymarkHarness(pages: Record<string, string> | Site, adjust: (config: AppConfig) => void = () => undefined, hooks: ServerHooks = {}): Promise<WaymarkHarness> {
  const port = await freeLoopbackPort();
  let config!: AppConfig;
  const harness = await perceptionHarness(pages, own => { config = own; own.server = { ...own.server, port }; adjust(own); });
  const server = await startServer(config, harness.runtime, new ChallengeBroker(harness.runtime, config, harness.capabilities), hooks);
  const waymark = `http://127.0.0.1:${port}`, agents: Agent[] = [];
  return Object.assign(harness, {
    config, waymark,
    agent: async (name: string, headers: Record<string, string> = {}) => {
      const client = new Client({ name, version: '1.0.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${waymark}/mcp`), { requestInit: { headers: { 'x-waymark-pace': 'fast', ...headers } } }));
      const agent: Agent = {
        call: async (tool, args = {}, tries = 5) => {
          const result = await client.callTool({ name: tool, arguments: args }) as { isError?: boolean; content: { type: string; text?: string }[] };
          const text = result.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
          let data: Record<string, any> = {};
          // What comes from a page is JSON between two marks, for a small tool profile in one line.
          for (const part of [text, /^\{[^]*^\}$/m.exec(text)?.[0], /^\{.*\}$/m.exec(text)?.[0]]) try { if (part) { data = JSON.parse(part); break; } } catch { /* a page as text */ }
          // A computer that starts several browsers at once is told to come back, and so is an agent.
          if (data.code === 'ENGINE_BUSY' && data.reason === 'event_loop_lag' && tries) { await new Promise(resolve => setTimeout(resolve, data.retryAfter)); return await agent.call(tool, args, tries - 1); }
          return { ok: !result.isError, text, data };
        },
        tools: async () => (await client.listTools()).tools.map(tool => tool.name),
        close: () => client.close()
      };
      agents.push(agent);
      return agent;
    },
    api: async (path: string, body?: unknown, headers: Record<string, string> = { 'x-waymark-local-settings': 'console' }) => {
      const response = await fetch(waymark + path, body === undefined ? { headers } : { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json().catch(() => undefined) };
    },
    close: (close => async () => {
      for (const agent of agents) await agent.close().catch(() => undefined);
      await server.close();
      await close();
    })(harness.close)
  });
}

/** Until `look` answers something, for at most `ms`. */
export async function eventually<T>(look: () => T | undefined | false | Promise<T | undefined | false>, what: string, ms = 8000): Promise<T> {
  for (const end = Date.now() + ms; ;) {
    const found = await look();
    if (found) return found;
    if (Date.now() > end) throw new Error(`Never saw ${what} within ${ms} ms`);
    await new Promise(resolve => setTimeout(resolve, 40));
  }
}
