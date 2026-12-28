import { networkShape } from '../../browser/network/poolActions.js';
import type { ToolContext } from './context.js';

export function registerNetwork({ server, runtime, wrap }: ToolContext) {
  server.registerTool('network', {
    description: 'The managed proxy pool. status: feeds, roads and profile exits. nodes: list fastest first. add: subscription url or nodes. remove, refresh, test (returns job; poll status until complete, check nodes.freshness). assign {profile, node}: auto, public (new visitor), region:US, a node name, direct or system. rotate: another node. proxy {profile} or {anonymous:true}: leased local proxy URL for a download client; revoke {lease} closes it.',
    inputSchema: networkShape
  }, wrap('network', args => runtime.network(args)));
}
