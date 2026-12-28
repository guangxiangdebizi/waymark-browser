import { additionalClients } from '../core/clientKinds.js';
import { bridgeArguments } from './clientAddress.js';

/** Same payload for the manual preview and the file writer. No credentials are serialized. */
export function serverEntry(kind: string, mcp: string, token: boolean, before?: string) {
  if (token || ['claude-desktop', 'workbuddy', 'codebuddy'].includes(kind)) {
    const args = bridgeArguments(mcp, before);
    if (kind === 'opencode') return { type: 'local', command: ['waymark', ...args] };
    const typed = ['copilot-cli', 'cherry-studio', 'qwen-work'].includes(kind);
    return { ...(typed ? { type: 'stdio' } : {}), command: 'waymark', args };
  }
  switch (kind) {
    case 'qwen-code': case 'gemini-cli': return { httpUrl: mcp };
    case 'antigravity': case 'windsurf': return { serverUrl: mcp };
    case 'opencode': return { type: 'remote', url: mcp };
    case 'claude-code': case 'vscode': case 'copilot-cli': case 'qoder': return { type: 'http', url: mcp };
    case 'qwen-work': return { type: 'streamable-http', url: mcp };
    case 'cherry-studio': case 'cline': return { type: 'streamableHttp', url: mcp };
    default: return { url: mcp };
  }
}

export function setupConfig(kind: string, field: string, mcp: string, token: boolean) {
  const value = serverEntry(kind, mcp, token);
  if (field === 'toml') return '[mcp_servers.waymark]\n' + Object.entries(value).map(([key, val]) => `${key} = ${JSON.stringify(val)}`).join('\n');
  return JSON.stringify({ [field]: { waymark: value } }, null, 2);
}

// Only fixed, HTTP-only templates for user-initiated installation. A stdio command is always reviewed as text.
export function installLink(kind: string, mcp: string, token: boolean): string | undefined {
  if (token || !['cherry-studio', 'trae', 'vscode', 'lm-studio'].includes(kind)) return;
  let url: URL;
  try { url = new URL(mcp); } catch { return; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash ||
    url.pathname !== '/mcp' || [...url.searchParams.keys()].some(key => key !== 'profile')) return;
  const encoded = (json: string) => encodeURIComponent(Buffer.from(json, 'utf8').toString('base64'));
  if (kind === 'vscode') return 'vscode:mcp/install?' + encodeURIComponent(JSON.stringify({ name: 'waymark', type: 'http', url: mcp }));
  if (kind === 'lm-studio') return 'lmstudio://add_mcp?name=waymark&config=' + encoded(JSON.stringify({ url: mcp }));
  if (kind === 'cherry-studio') return 'cherrystudio://mcp/install?servers=' + encoded(setupConfig(kind, 'mcpServers', mcp, false));
  return 'trae-cn://trae.ai-ide/mcp-import?type=http&name=waymark&config=' + encoded(JSON.stringify({ url: mcp }));
}

/** These apps own their settings. Hand the user an import, never write an internal database. */
export function importOptions(mcp: string, token: boolean) {
  return (['qwen-work', 'cherry-studio', 'trae', 'codebuddy', 'cline'] as const).map(kind => ({
    kind, label: additionalClients[kind].label, setupConfig: setupConfig(kind, 'mcpServers', mcp, token),
    installUrl: installLink(kind, mcp, token)
  }));
}
