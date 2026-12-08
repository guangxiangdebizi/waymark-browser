import { copyFileSync, constants, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { activeTask, type TaskStore } from './TaskStore.js';

export function clientTargets(home = homedir(), env = process.env, platform = process.platform) {
  const appData = env.APPDATA ?? join(home, 'AppData', 'Roaming');
  const userConfig = platform === 'win32' ? appData : platform === 'darwin' ? join(home, 'Library', 'Application Support') : env.XDG_CONFIG_HOME ?? join(home, '.config');
  return [
    { kind: 'claude-code', path: join(home, '.claude.json'), root: join(home, '.claude'), field: 'mcpServers' },
    { kind: 'codex', path: join(env.CODEX_HOME ?? join(home, '.codex'), 'config.toml'), root: env.CODEX_HOME ?? join(home, '.codex'), field: 'toml' },
    { kind: 'cursor', path: join(home, '.cursor', 'mcp.json'), root: join(home, '.cursor'), field: 'mcpServers' },
    { kind: 'vscode', path: join(userConfig, 'Code', 'User', 'mcp.json'), root: join(userConfig, 'Code'), field: 'servers' },
    { kind: 'workbuddy', path: join(home, '.workbuddy', 'mcp.json'), root: join(home, '.workbuddy'), field: 'mcpServers' },
    { kind: 'claude-desktop', path: join(userConfig, 'Claude', 'claude_desktop_config.json'), root: join(userConfig, 'Claude'), field: 'mcpServers' }
  ];
}

export function clients(tasks: TaskStore, mcp: string) {
  const latest = tasks.ordered();
  return clientTargets().map(({ kind, path, root }) => {
    const seen = latest.filter(task => task.client.kind === kind || kind === 'claude-desktop' && /^(claude[-_ ]desktop|claude-ai)$/i.test(task.client.label));
    const command = kind === 'codex' ? `codex mcp add waymark --url ${mcp}`
      : kind === 'claude-code' ? `claude mcp add --transport http --scope user waymark ${mcp}`
        : kind === 'claude-desktop' ? `waymark mcp --url ${mcp}` : path;
    return { kind, installed: seen.length > 0 || existsSync(path) || existsSync(root), connected: seen.some(activeTask),
      lastSeen: seen.map(task => task.lastActivityAt).sort().at(-1) ?? null, setupCommand: command };
  });
}

export function connectClient(kind: string, mcp: string, targets = clientTargets()) {
  const target = targets.find(item => item.kind === kind);
  if (!target) throw new Error('Unknown client');
  const { path, field } = target;
  const original = existsSync(path) ? readFileSync(path, 'utf8') : undefined;
  let content: string;
  if (field === 'toml') {
    const text = original ?? '';
    if (/^\s*(?:\[+\s*)?mcp_servers\s*\.\s*["']?waymark(?:["']|[.\s\]=])/m.test(text)) return { ok: true, changed: false, path, backup: null };
    if (/^\s*["']?mcp_servers["']?\s*=/m.test(text)) throw new Error('Cannot append to an inline mcp_servers table; no file changed.');
    content = text + (text && !text.endsWith('\n') ? '\n' : '') + `\n[mcp_servers.waymark]\nurl = ${JSON.stringify(mcp)}\n`;
  } else {
    const value = JSON.parse(original?.replace(/^\uFEFF/, '') || '{}') as Record<string, unknown>;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object; no file changed.');
    const servers = (value[field] ?? {}) as Record<string, unknown>;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw new Error(`Expected ${field} to be an object; no file changed.`);
    if (Object.hasOwn(servers, 'waymark')) return { ok: true, changed: false, path, backup: null };
    value[field] = { ...servers, waymark: kind === 'claude-desktop' ? { command: 'waymark', args: ['mcp', '--url', mcp] }
      : { ...(kind === 'vscode' ? { type: 'http' } : {}), url: mcp } };
    content = JSON.stringify(value, null, 2) + '\n';
  }
  mkdirSync(dirname(path), { recursive: true });
  const suffix = randomUUID().slice(0, 8);
  const backup = original === undefined ? null : `${path}.waymark-${suffix}.bak`;
  if (backup) copyFileSync(path, backup, constants.COPYFILE_EXCL);
  const temporary = `${path}.waymark-${suffix}.tmp`;
  writeFileSync(temporary, content, { mode: 0o600, flag: 'wx' });
  if ((existsSync(path) ? readFileSync(path, 'utf8') : undefined) !== original) throw new Error('Client configuration changed during setup; no settings overwritten.');
  renameSync(temporary, path);
  return { ok: true, changed: true, path, backup };
}
