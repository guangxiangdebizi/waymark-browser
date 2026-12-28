import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { ListedTool } from './toolListing.js';
import type { RequestExtra } from './tools/context.js';

/** A tool as it was registered: `handler` is what the pipeline made of it, so whoever calls it is audited and checked. */
export interface CatalogTool extends ListedTool { handler: (args: unknown, extra?: RequestExtra) => Promise<CallToolResult> }

/** Every tool there is for one connection, and which of them its list has (#184). */
export class ToolCatalog {
  private readonly tools = new Map<string, CatalogTool>();
  /** In the order of the list; what is added later goes to the end, so that the beginning a client has cached stays. */
  readonly listed: CatalogTool[] = [];

  /** `serve` makes the server answer calls of the tool under its own name. */
  constructor(private readonly serve: (tool: CatalogTool) => void) {}

  add(tool: CatalogTool, listed: boolean): void {
    this.tools.set(tool.name, tool);
    if (listed) this.listed.push(tool);
  }
  get(name: string): CatalogTool | undefined { return this.tools.get(name); }
  all(): CatalogTool[] { return [...this.tools.values()]; }
  isListed(name: string): boolean { return this.listed.some(tool => tool.name === name); }
  /** Add a tool to the list of this connection. The SDK tells the client that its list changed. */
  load(tool: CatalogTool): void {
    if (this.isListed(tool.name)) return;
    this.listed.push(tool);
    this.serve(tool);
  }
}
