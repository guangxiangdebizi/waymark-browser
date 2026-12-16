import { copyFileSync, constants, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { atomicRenameSync } from '../core/atomicWrite.js';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { applyEdits, modify, parse as parseJsonc, type ParseError } from 'jsonc-parser';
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

// ~/.claude.json alone can be megabytes and /api/summary asks on every poll: re-parse only when the file changes (#21).
const configuredCache = new Map<string, { stamp: string; configured: boolean }>();

function isClientConfigured(path: string, field: string): boolean {
  let stamp: string;
  try { const info = statSync(path); stamp = `${info.mtimeMs}:${info.size}`; } catch { configuredCache.delete(path); return false; }
  const cached = configuredCache.get(path);
  if (cached?.stamp === stamp) return cached.configured;
  const configured = parseClientConfigured(path, field);
  configuredCache.set(path, { stamp, configured });
  return configured;
}

function parseClientConfigured(path: string, field: string): boolean {
  try {
    const text = readFileSync(path, 'utf8');
    if (field === 'toml') return /^\s*(?:\[+\s*)?mcp_servers\s*\.\s*["']?waymark(?:["']|[.\s\]=])/m.test(text);
    const errors: ParseError[] = [];
    const parsed = parseJsonc(text.replace(/^\uFEFF/, '') || '{}', errors, { allowTrailingComma: true }) as Record<string, unknown>;
    if (errors.length || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const servers = parsed[field];
    return Boolean(servers && typeof servers === 'object' && !Array.isArray(servers) && Object.hasOwn(servers, 'waymark'));
  } catch { return false; }
}

export function clients(tasks: TaskStore, mcp: string, targets = clientTargets()) {
  const latest = tasks.ordered();
  return targets.map(({ kind, path, root, field }) => {
    const seen = latest.filter(task => task.client.kind === kind || kind === 'claude-desktop' && /^(claude[-_ ]desktop|claude-ai)$/i.test(task.client.label));
    const command = kind === 'codex' ? `codex mcp add waymark --url ${mcp}`
      : kind === 'claude-code' ? `claude mcp add --transport http --scope user waymark ${mcp}`
        : kind === 'claude-desktop' || kind === 'workbuddy' ? `waymark mcp --url ${mcp}` : path;
    const label = ({ 'claude-code': 'Claude Code', codex: 'Codex', cursor: 'Cursor', vscode: 'VS Code', workbuddy: 'WorkBuddy', 'claude-desktop': 'Claude Desktop' } as Record<string, string>)[kind];
    const configured = isClientConfigured(path, field);
    const active = seen.some(activeTask);
    return { kind, label, configPath: path, installed: seen.length > 0 || existsSync(path) || existsSync(root), configured, active, connected: configured || active,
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
    const text = original?.replace(/^\uFEFF/, '') || '{}';
    const errors: ParseError[] = [];
    const options = { allowTrailingComma: true };
    const supportsJsonc = kind === 'vscode' || kind === 'workbuddy';
    const value = (supportsJsonc ? parseJsonc(text, errors, options) : JSON.parse(text)) as Record<string, unknown>;
    if (errors.length || !value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object; no file changed.');
    const servers = (value[field] ?? {}) as Record<string, unknown>;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw new Error(`Expected ${field} to be an object; no file changed.`);
    if (Object.hasOwn(servers, 'waymark')) return { ok: true, changed: false, path, backup: null };
    const waymark = kind === 'claude-desktop' || kind === 'workbuddy' ? { command: 'waymark', args: ['mcp', '--url', mcp] }
      : { ...(kind === 'vscode' || kind === 'claude-code' ? { type: 'http' } : {}), url: mcp };
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    content = applyEdits(text, modify(text, [field, 'waymark'], waymark, { formattingOptions: { insertSpaces: true, tabSize: 2, eol } }));
    if (supportsJsonc) {
      const verify: ParseError[] = [];
      parseJsonc(content, verify, options);
      if (verify.length) throw new Error('Could not preserve a valid configuration; no file changed.');
    } else JSON.parse(content);
    if (!content.endsWith('\n')) content += eol;
    if (original?.startsWith('\uFEFF')) content = '\uFEFF' + content;
  }
  mkdirSync(dirname(path), { recursive: true });
  const suffix = randomUUID().slice(0, 8);
  const backup = original === undefined ? null : `${path}.waymark-${suffix}.bak`;
  if (backup) copyFileSync(path, backup, constants.COPYFILE_EXCL);
  const temporary = `${path}.waymark-${suffix}.tmp`;
  try {
    writeFileSync(temporary, content, { mode: 0o600, flag: 'wx' });
    if ((existsSync(path) ? readFileSync(path, 'utf8') : undefined) !== original) throw new Error('Client configuration changed during setup; no settings overwritten.');
    atomicRenameSync(temporary, path);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
  return { ok: true, changed: true, path, backup };
}
