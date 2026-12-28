import { copyFileSync, constants, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { atomicRenameSync } from '../core/atomicWrite.js';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { applyEdits, modify, parse as parseJsonc, type ParseError } from 'jsonc-parser';
import { activeTask, type TaskStore } from './TaskStore.js';
import { bridgeArguments, movedTo, sameWaymark, shellWord } from './clientAddress.js';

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

/** Where Waymark's entry in a file points: the address and where it stands in the entry; null for one that names none (it
 *  goes where the command line goes). Without an entry: undefined. `said` is the whole word it stands in. */
type Entry = { address: string; said: string; at: (string | number)[]; start?: number } | null | undefined;
interface Registration { entry?: Entry; issue?: 'invalid' | 'disabled'; needsBridge?: boolean }

// ~/.claude.json alone can be megabytes and /api/summary asks on every poll: re-parse only when the file changes (#21).
const entryCache = new Map<string, { stamp: string; registration: Registration }>();

function readEntry(path: string, field: string): Registration {
  let stamp: string;
  try { const info = statSync(path); stamp = `${info.ino}:${info.ctimeMs}:${info.mtimeMs}:${info.size}`; }
  catch (error) { entryCache.delete(path); return (error as NodeJS.ErrnoException).code === 'ENOENT' ? {} : { issue: 'invalid' }; }
  const cached = entryCache.get(path);
  if (cached?.stamp === stamp) return cached.registration;
  let registration: Registration;
  try { registration = parseEntry(readFileSync(path, 'utf8'), field); } catch { registration = { issue: 'invalid' }; }
  entryCache.set(path, { stamp, registration });
  return registration;
}

const TOML_ENTRY = /^\s*(?:\[+\s*)?mcp_servers\s*\.\s*["']?waymark(?:["']|[.\s\]=])/m;

/** Match the ordinary Codex table. Keep unknown forms intact and preserve offsets when ignoring comments. */
function codexEntry(text: string): Registration {
  if (!TOML_ENTRY.test(text)) return {};
  const header = /^[ \t]*\[\s*mcp_servers\s*\.\s*(?:waymark|"waymark"|'waymark')\s*\]/m.exec(text);
  if (!header) return { entry: null };
  const start = header.index + header[0].length, rest = text.slice(start), end = rest.search(/^[ \t]*\[+\s*[\w"']/m);
  const body = (end < 0 ? rest : rest.slice(0, end)).replace(/"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'|#[^\r\n]*/g, word => word.startsWith('#') ? ' '.repeat(word.length) : word);
  if (/^[ \t]*enabled\s*=\s*false\b/m.test(body)) return { issue: 'disabled' };
  const url = /^[ \t]*url\s*=\s*["']([^"'\n]+)["']/m.exec(body);
  if (url?.[1].trim()) {
    const address = url[1], hasHeaders = /http_headers|bearer_token/.test(text);
    return { entry: { address, said: address, at: ['url'], start: start + url.index + url[0].indexOf(address) }, needsBridge: !hasHeaders };
  }
  if (!/^[ \t]*command\s*=\s*["'][^"'\s]/m.test(body)) return { issue: 'invalid' };
  const arg = /["']--url(?:["']\s*,\s*["']|=)([^"'\n]+)["']/.exec(body);
  if (!arg) return { entry: null };
  const address = arg[1];
  return { entry: { address, said: address, at: ['args'], start: start + arg.index + arg[0].indexOf(address) } };
}

function parseEntry(text: string, field: string): Registration {
  if (field === 'toml') return codexEntry(text);
  const errors: ParseError[] = [];
  const parsed = parseJsonc(text.replace(/^\uFEFF/, '') || '{}', errors, { allowTrailingComma: true }) as Record<string, Record<string, unknown> | undefined> | undefined;
  if (errors.length || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { issue: 'invalid' };
  const servers = parsed[field];
  if (servers === undefined) return {};
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return { issue: 'invalid' };
  if (!Object.hasOwn(servers, 'waymark')) return {};
  const value = servers.waymark;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { issue: 'invalid' };
  const { url, args, command, enabled, disabled } = value as Record<string, unknown>;
  if (enabled === false || disabled === true) return { issue: 'disabled' };
  if (typeof url === 'string' && url.trim()) return { entry: { address: url, said: url, at: ['url'] }, needsBridge: lacksToken(value) };
  if (typeof command !== 'string' || !command.trim()) return { issue: 'invalid' };
  const words = Array.isArray(args) ? args.map(String) : [], next = words.indexOf('--url') + 1, joined = words.findIndex(word => word.startsWith('--url='));
  if (next && !words[next]?.trim() || joined >= 0 && !words[joined].slice('--url='.length).trim()) return { issue: 'invalid' };
  if (next) return { entry: { address: words[next], said: words[next], at: ['args', next] } };
  return { entry: joined < 0 ? null : { address: words[joined].slice('--url='.length), said: words[joined], at: ['args', joined] } };
}

/** Clients that only start programs; with tokens required, the others get the bridge too: it finds the token, and none is copied into their files (#112). */
const usesBridge = (kind: string, token: boolean) => token || kind === 'claude-desktop' || kind === 'workbuddy';

/** `mcp` is the address as a client should have it, its tool profile included (src/tasks/clientAddress.ts). */
export function clients(tasks: TaskStore, mcp: string, targets = clientTargets(), token = false) {
  const latest = tasks.ordered();
  return targets.map(({ kind, path, root, field }) => {
    const seen = latest.filter(task => task.client.kind === kind || kind === 'claude-desktop' && /^(claude[-_ ]desktop|claude-ai)$/i.test(task.client.label));
    const bridge = ['waymark', ...bridgeArguments(mcp)].map(shellWord).join(' '), address = shellWord(mcp);
    const command = kind === 'codex' ? `codex mcp add waymark ${token ? `-- ${bridge}` : `--url ${address}`}`
      : kind === 'claude-code' ? `claude mcp add ${token ? `--scope user waymark -- ${bridge}` : `--transport http --scope user waymark ${address}`}`
        : usesBridge(kind, token) ? bridge : path;
    const label = ({ 'claude-code': 'Claude Code', codex: 'Codex', cursor: 'Cursor', vscode: 'VS Code', workbuddy: 'WorkBuddy', 'claude-desktop': 'Claude Desktop' } as Record<string, string>)[kind];
    // An entry for another Waymark is no connection to this one: it may be gone, and then the client reaches nobody (#49).
    const { entry, issue, needsBridge } = readEntry(path, field), elsewhere = entry && !sameWaymark(entry.address, mcp) ? entry.address.replace(/[?#].*$/, '') : undefined;
    const setupIssue = issue ?? (token && needsBridge && !elsewhere ? 'update' : undefined);
    const configured = entry !== undefined && !elsewhere && !setupIssue;
    const active = seen.some(activeTask);
    return { kind, label, configPath: path, installed: seen.length > 0 || existsSync(path) || existsSync(root), configured, active, connected: configured || active,
      ...(elsewhere ? { elsewhere } : {}), ...(setupIssue ? { setupIssue } : {}), lastSeen: seen.map(task => task.lastActivityAt).sort().at(-1) ?? null, setupCommand: command };
  });
}

/** An entry made before tokens were required: an address and nothing that could carry a token. */
const lacksToken = (entry: unknown): boolean => {
  const { url, headers } = (entry ?? {}) as { url?: unknown; headers?: Record<string, unknown> };
  return typeof url === 'string' && !Object.keys(headers ?? {}).some(name => name.toLowerCase() === 'authorization');
};

/** The file with Waymark's entry at another address: its host and port change, every other character stays. */
function moveEntry(text: string, field: string, { said, at, address, start }: NonNullable<Entry>, mcp: string): string {
  const moved = movedTo(said, mcp);
  let content: string;
  if (field === 'toml') {
    content = text.slice(0, start!) + moved + text.slice(start! + said.length);
  } else {
    const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '', plain = text.slice(bom.length);
    content = bom + applyEdits(plain, modify(plain, [field, 'waymark', ...at], moved, {}));
  }
  if (parseEntry(content, field).entry?.address !== movedTo(address, mcp)) throw new Error('Could not preserve a valid configuration; no file changed.');
  return content;
}

/** `move`: whoever asks was shown that the client is registered with another Waymark and wants it at this one. */
export function connectClient(kind: string, mcp: string, targets = clientTargets(), token = false, move = false): { ok: true; changed: boolean; path: string; backup: string | null; elsewhere?: string } {
  const target = targets.find(item => item.kind === kind);
  if (!target) throw new Error('Unknown client');
  const { path, field } = target;
  const original = existsSync(path) ? readFileSync(path, 'utf8') : undefined;
  const { entry, issue, needsBridge } = original === undefined ? {} : parseEntry(original, field);
  if (issue === 'disabled') throw new Error('Waymark is disabled in this client. Enable it in the client settings; no file changed.');
  if (issue) throw new Error('Invalid client configuration or missing Waymark address or command; no file changed.');
  const away = entry && !sameWaymark(entry.address, mcp) ? entry : undefined;
  if (away && !move) return { ok: true, changed: false, path, backup: null, elsewhere: away.address.replace(/[?#].*$/, '') };
  let content: string;
  // An address with a token of the other Waymark is of no use at one that asks for its own: that entry is written anew below.
  if (away && !(token && away.at[0] === 'url')) content = moveEntry(original!, field, away, mcp);
  else if (field === 'toml') {
    const text = original ?? '';
    if (entry !== undefined) {
      if (away || token && needsBridge) throw new Error('This entry has no token of this Waymark, which asks for one. Run: codex mcp remove waymark, then connect again; no file changed.');
      return { ok: true, changed: false, path, backup: null };
    }
    if (/^\s*["']?mcp_servers["']?\s*=/m.test(text)) throw new Error('Cannot append to an inline mcp_servers table; no file changed.');
    content = text + (text && !text.endsWith('\n') ? '\n' : '') + `\n[mcp_servers.waymark]\n${token ? `command = "waymark"\nargs = ${JSON.stringify(bridgeArguments(mcp))}` : `url = ${JSON.stringify(mcp)}`}\n`;
  } else {
    const text = original?.replace(/^\uFEFF/, '') || '{}';
    const errors: ParseError[] = [];
    const options = { allowTrailingComma: true };
    const value = parseJsonc(text, errors, options) as Record<string, unknown>;
    if (errors.length || !value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object; no file changed.');
    const servers = (value[field] ?? {}) as Record<string, unknown>;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw new Error(`Expected ${field} to be an object; no file changed.`);
    if (entry !== undefined && !away && !(token && needsBridge)) return { ok: true, changed: false, path, backup: null };
    // An entry that is only brought up to date for tokens keeps the tools it had: no profile in its address is every tool.
    const before = (servers.waymark as { url?: string } | undefined)?.url;
    const waymark = usesBridge(kind, token) ? { command: 'waymark', args: bridgeArguments(mcp, before) }
      : { ...(kind === 'vscode' || kind === 'claude-code' ? { type: 'http' } : {}), url: mcp };
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    content = applyEdits(text, modify(text, [field, 'waymark'], waymark, { formattingOptions: { insertSpaces: true, tabSize: 2, eol } }));
    const verify: ParseError[] = [];
    parseJsonc(content, verify, options);
    if (verify.length) throw new Error('Could not preserve a valid configuration; no file changed.');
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
    entryCache.delete(path);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
  return { ok: true, changed: true, path, backup };
}
