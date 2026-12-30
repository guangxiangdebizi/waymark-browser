import { copyFileSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { atomicRenameSync } from '../core/atomicWrite.js';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { applyEdits, modify, parse as parseJsonc, type ParseError } from 'jsonc-parser';
import { taskClientName, type TaskClientKind } from '../core/taskPorts.js';
import { installLink, importOptions, serverEntry, setupConfig, waymarkCommand } from './clientSetup.js';
import { activeTask, type Task, type TaskStore } from './TaskStore.js';
import { bridgeArguments, movedTo, sameWaymark, shellWord } from './clientAddress.js';

export function clientTargets(home = homedir(), env = process.env, platform = process.platform) {
  const appData = env.APPDATA || join(home, 'AppData', 'Roaming');
  const userConfig = platform === 'win32' ? appData : platform === 'darwin' ? join(home, 'Library', 'Application Support') : env.XDG_CONFIG_HOME || join(home, '.config');
  const xdg = env.XDG_CONFIG_HOME || join(home, '.config');
  const zed = platform === 'win32' ? join(appData, 'Zed') : join(xdg, 'zed');
  const copilot = env.COPILOT_HOME || join(home, '.copilot');
  const openCode = join(xdg, 'opencode');
  const openCodeFile = existsSync(join(openCode, 'opencode.jsonc')) ? 'opencode.jsonc' : 'opencode.json';
  return [
    { kind: 'claude-code', path: join(home, '.claude.json'), root: join(home, '.claude'), field: 'mcpServers' },
    { kind: 'codex', path: join(env.CODEX_HOME || join(home, '.codex'), 'config.toml'), root: env.CODEX_HOME || join(home, '.codex'), field: 'toml' },
    { kind: 'cursor', path: join(home, '.cursor', 'mcp.json'), root: join(home, '.cursor'), field: 'mcpServers' },
    { kind: 'vscode', path: join(userConfig, 'Code', 'User', 'mcp.json'), root: join(userConfig, 'Code'), field: 'servers' },
    { kind: 'workbuddy', path: join(home, '.workbuddy', 'mcp.json'), root: join(home, '.workbuddy'), field: 'mcpServers' },
    { kind: 'claude-desktop', path: join(userConfig, 'Claude', 'claude_desktop_config.json'), root: join(userConfig, 'Claude'), field: 'mcpServers' },
    { kind: 'qwen-code', path: join(home, '.qwen', 'settings.json'), root: join(home, '.qwen'), field: 'mcpServers' },
    { kind: 'gemini-cli', path: join(home, '.gemini', 'settings.json'), root: join(home, '.gemini'), field: 'mcpServers' },
    { kind: 'kiro', path: join(home, '.kiro', 'settings', 'mcp.json'), root: join(home, '.kiro'), field: 'mcpServers' },
    { kind: 'antigravity', path: join(home, '.gemini', 'config', 'mcp_config.json'), root: join(home, '.gemini', 'config'), field: 'mcpServers' },
    { kind: 'zed', path: join(zed, 'settings.json'), root: zed, field: 'context_servers' },
    { kind: 'copilot-cli', path: join(copilot, 'mcp-config.json'), root: copilot, field: 'mcpServers' },
    { kind: 'opencode', path: join(openCode, openCodeFile), root: openCode, field: 'mcp' },
    { kind: 'windsurf', path: join(home, '.codeium', 'windsurf', 'mcp_config.json'), root: join(home, '.codeium', 'windsurf'), field: 'mcpServers' },
    { kind: 'kimi-cli', path: join(home, '.kimi', 'mcp.json'), root: join(home, '.kimi'), field: 'mcpServers' },
    { kind: 'qoder', path: join(home, '.qoder', 'settings.json'), root: join(home, '.qoder'), field: 'mcpServers' },
    { kind: 'lm-studio', path: join(home, '.lmstudio', 'mcp.json'), root: join(home, '.lmstudio'), field: 'mcpServers' }
  ];
}

/** Where Waymark's entry in a file points: the address and where it stands in the entry; null for one that names none (it
 *  goes where the command line goes). Without an entry: undefined. `said` is the whole word it stands in. */
type Entry = { address: string; said: string; at: (string | number)[]; start?: number } | null | undefined;
interface Registration { entry?: Entry; issue?: 'invalid' | 'disabled'; needsBridge?: boolean; /** The program it starts is not there any more. */ gone?: boolean }

// ~/.claude.json alone can be megabytes and /api/summary asks on every poll: re-parse only when the file changes (#21).
const entryCache = new Map<string, { stamp: string; registration: Registration }>();

function readEntry(path: string, field: string, kind: string): Registration {
  let stamp: string;
  try { const info = statSync(path); stamp = `${info.ino}:${info.ctimeMs}:${info.mtimeMs}:${info.size}`; }
  catch (error) { entryCache.delete(path); return (error as NodeJS.ErrnoException).code === 'ENOENT' ? {} : { issue: 'invalid' }; }
  const cached = entryCache.get(path);
  if (cached?.stamp === stamp) return cached.registration;
  let registration: Registration;
  try { registration = parseEntry(readFileSync(path, 'utf8'), field, kind); } catch { registration = { issue: 'invalid' }; }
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
    const address = url[1], hasHeaders = /^[ \t]*(?:(?:env_)?http_headers|bearer_token(?:_env_var)?)\s*=/m.test(body)
      || /^[ \t]*\[\s*mcp_servers\s*\.\s*(?:waymark|"waymark"|'waymark')\s*\.\s*(?:env_)?http_headers\s*\]/m.test(text);
    return { entry: { address, said: address, at: ['url'], start: start + url.index + url[0].indexOf(address) }, needsBridge: !hasHeaders };
  }
  if (!/^[ \t]*command\s*=\s*["'][^"'\s]/m.test(body)) return { issue: 'invalid' };
  const arg = /["']--url(?:["']\s*,\s*["']|=)([^"'\n]+)["']/.exec(body);
  if (!arg) return { entry: null };
  const address = arg[1];
  return { entry: { address, said: address, at: ['args'], start: start + arg.index + arg[0].indexOf(address) } };
}

/**
 * An installation that was removed or moved took its command with it: nothing would start. Only where Waymark writes a path
 * (waymarkCommand): Windows also starts a program that is named without its ending, and that is not for us to look up.
 */
function isGone(command: string): boolean {
  if (process.platform === 'win32' || !isAbsolute(command)) return false;
  try { statSync(command); return false; } catch (error) { return ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''); }
}

function parseEntry(text: string, field: string, kind: string): Registration {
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
  const settings = value as Record<string, unknown>;
  const { args, command, enabled, disabled } = settings;
  if (enabled === false || disabled === true) return { issue: 'disabled' };
  const urls = ['url', 'httpUrl', 'serverUrl'].filter(key => Object.hasOwn(settings, key));
  if (urls.length) {
    const [key] = urls, address = settings[key];
    if (urls.length !== 1 || typeof address !== 'string' || !address.trim() || command !== undefined) return { issue: 'invalid' };
    // Qwen Code and Gemini CLI use url for legacy SSE. Waymark serves Streamable HTTP.
    const keys = kind === 'qwen-code' || kind === 'gemini-cli' ? ['httpUrl']
      : kind === 'antigravity' || kind === 'windsurf' ? ['serverUrl', 'url'] : ['url'];
    if (!keys.includes(key) || ['stdio', 'local', 'sse'].includes(String(settings.type))) return { issue: 'invalid' };
    if (kind === 'opencode' && settings.type !== 'remote') return { issue: 'invalid' };
    if (!address.includes('${') && (!URL.canParse(address) || !/^https?:\/\//i.test(address))) return { issue: 'invalid' };
    return { entry: { address, said: address, at: [key] }, needsBridge: lacksToken(settings) };
  }
  const list = field === 'mcp' && Array.isArray(command);
  if (field === 'mcp' && (!list || settings.type !== 'local')) return { issue: 'invalid' };
  const executable = list ? command[0] : command;
  if (typeof executable !== 'string' || !executable.trim()) return { issue: 'invalid' };
  const argKey = list ? 'command' : 'args', parameters = list ? command : args;
  const words = Array.isArray(parameters) ? parameters.map(String) : [], next = words.indexOf('--url') + 1, joined = words.findIndex(word => word.startsWith('--url='));
  if (next && !words[next]?.trim() || joined >= 0 && !words[joined].slice('--url='.length).trim()) return { issue: 'invalid' };
  const gone = isGone(executable);
  if (next) return { entry: { address: words[next], said: words[next], at: [argKey, next] }, gone };
  return { entry: joined < 0 ? null : { address: words[joined].slice('--url='.length), said: words[joined], at: [argKey, joined] }, gone };
}

/** Clients that only start programs; with tokens required, the others get the bridge too: it finds the token, and none is copied into their files (#112). */
const usesBridge = (kind: string, token: boolean) => token || kind === 'claude-desktop' || kind === 'workbuddy';

// Older desktop tasks predate their own kind. Keep the directory and the history link in agreement.
export const clientMatches = (client: Task['client'], kind: string) => client.kind === kind ||
  kind === 'claude-desktop' && /^(claude[-_ ]desktop|claude-ai)$/i.test(client.label);

type Target = ReturnType<typeof clientTargets>[number];
const labelOf = (kind: string) => kind === 'claude-desktop' ? 'Claude Desktop' : taskClientName(kind as TaskClientKind);

function registration({ path, field, kind }: Target, mcp: string, token: boolean) {
  const { entry, issue, needsBridge, gone } = readEntry(path, field, kind);
  const elsewhere = entry && !sameWaymark(entry.address, mcp) ? entry.address.replace(/[?#].*$/, '') : undefined;
  const setupIssue = issue ?? ((gone || token && needsBridge) && !elsewhere ? 'update' : undefined);
  return { configured: entry !== undefined && !elsewhere && !setupIssue,
    ...(elsewhere ? { elsewhere } : {}), ...(setupIssue ? { setupIssue } : {}) };
}

/** Summary polls need no install payloads and no extra pass over task history. */
export function configuredClients(mcp: string, token: boolean) {
  return clientTargets().filter(target => registration(target, mcp, token).configured).map(({ kind }) => ({ kind, label: labelOf(kind) }));
}

function activityOf(tasks: TaskStore) {
  const seen = new Map<string, { active: boolean; lastSeen: string | null }>();
  for (const task of tasks.ordered()) {
    const kind = clientMatches(task.client, 'claude-desktop') ? 'claude-desktop' : task.client.kind;
    const item = seen.get(kind) ?? { active: false, lastSeen: null };
    if (activeTask(task)) item.active = true;
    if (!item.lastSeen || task.lastActivityAt > item.lastSeen) item.lastSeen = task.lastActivityAt;
    seen.set(kind, item);
  }
  return (kind: string) => seen.get(kind) ?? { active: false, lastSeen: null };
}

/** `mcp` is the address as a client should have it, its tool profile included (src/tasks/clientAddress.ts). */
export function clients(tasks: TaskStore, mcp: string, targets = clientTargets(), token = false, activity = activityOf(tasks)) {
  const bridge = [waymarkCommand(), ...bridgeArguments(mcp)].map(shellWord).join(' '), address = shellWord(mcp);
  return targets.map(target => {
    const { kind, path, root, field } = target, state = registration(target, mcp, token), { active, lastSeen } = activity(kind);
    const snippet = setupConfig(kind, field, mcp, token);
    const command = kind === 'codex' ? `codex mcp add waymark ${token ? `-- ${bridge}` : `--url ${address}`}`
      : kind === 'claude-code' ? `claude mcp add ${token ? `--scope user waymark -- ${bridge}` : `--transport http --scope user waymark ${address}`}`
        : usesBridge(kind, token) ? bridge : snippet;
    return { kind, label: labelOf(kind), configPath: path, installed: Boolean(lastSeen) || existsSync(path) || existsSync(root),
      ...state, active, connected: state.configured || active, lastSeen, setupCommand: command, setupConfig: snippet };
  });
}

export function clientDirectory(tasks: TaskStore, mcp: string, token: boolean) {
  const activity = activityOf(tasks);
  const imports = importOptions(mcp, token).map(option => {
    const { active, lastSeen } = activity(option.kind);
    return { ...option, installed: false, active, connected: active, lastSeen };
  });
  const local = clients(tasks, mcp, undefined, token, activity).map(client => ({
    ...client, installUrl: installLink(client.kind, mcp, token)
  }));
  return { mcp, clients: local, imports, manual: setupConfig('other', 'mcpServers', mcp, token) };
}

/** An entry made before tokens were required: an address and nothing that could carry a token. */
const lacksToken = (entry: unknown): boolean => {
  const { headers } = entry as { headers?: Record<string, unknown> };
  return !Object.keys(headers ?? {}).some(name => name.toLowerCase() === 'authorization');
};

/** The file with Waymark's entry at another address: its host and port change, every other character stays. */
function moveEntry(text: string, field: string, kind: string, { said, at, address, start }: NonNullable<Entry>, mcp: string): string {
  const moved = movedTo(said, mcp);
  let content: string;
  if (field === 'toml') {
    content = text.slice(0, start!) + moved + text.slice(start! + said.length);
  } else {
    const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '', plain = text.slice(bom.length);
    content = bom + applyEdits(plain, modify(plain, [field, 'waymark', ...at], moved, {}));
  }
  if (parseEntry(content, field, kind).entry?.address !== movedTo(address, mcp)) throw new Error('Could not preserve a valid configuration; no file changed.');
  return content;
}

/** `move`: whoever asks was shown that the client is registered with another Waymark and wants it at this one. */
export function connectClient(kind: string, mcp: string, targets = clientTargets(), token = false, move = false): { ok: true; changed: boolean; path: string; backup: string | null; elsewhere?: string } {
  const target = targets.find(item => item.kind === kind);
  if (!target) throw new Error('Unknown client');
  const { path, field } = target;
  // Behind a link stands the file itself, so that the link stays: many people keep these files in one folder of their own.
  const file = existsSync(path) ? realpathSync(path) : path;
  const original = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
  const { entry, issue, needsBridge, gone } = original === undefined ? {} : parseEntry(original, field, kind);
  if (issue === 'disabled') throw new Error('Waymark is disabled in this client. Enable it in the client settings; no file changed.');
  if (issue) throw new Error('Invalid client configuration or missing Waymark address or command; no file changed.');
  const away = entry && !sameWaymark(entry.address, mcp) ? entry : undefined;
  if (away && !move) return { ok: true, changed: false, path, backup: null, elsewhere: away.address.replace(/[?#].*$/, '') };
  let content: string;
  // An address with a token of the other Waymark is of no use at one that asks for its own: that entry is written anew below.
  if (away && !(token && ['url', 'httpUrl', 'serverUrl'].includes(String(away.at[0])))) content = moveEntry(original!, field, kind, away, mcp);
  else if (field === 'toml') {
    const text = original ?? '';
    if (entry !== undefined) {
      if (away || token && needsBridge) throw new Error('This entry has no token of this Waymark, which asks for one. Run: codex mcp remove waymark, then connect again; no file changed.');
      return { ok: true, changed: false, path, backup: null };
    }
    if (/^\s*["']?mcp_servers["']?\s*=/m.test(text)) throw new Error('Cannot append to an inline mcp_servers table; no file changed.');
    content = text + (text && !text.endsWith('\n') ? '\n' : '') + `\n[mcp_servers.waymark]\n${token ? `command = ${JSON.stringify(waymarkCommand())}\nargs = ${JSON.stringify(bridgeArguments(mcp))}` : `url = ${JSON.stringify(mcp)}`}\n`;
  } else {
    const text = original?.replace(/^\uFEFF/, '') || '{}';
    const errors: ParseError[] = [];
    const options = { allowTrailingComma: true };
    const value = parseJsonc(text, errors, options) as Record<string, unknown>;
    if (errors.length || !value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object; no file changed.');
    const servers = (value[field] ?? {}) as Record<string, unknown>;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw new Error(`Expected ${field} to be an object; no file changed.`);
    if (entry !== undefined && !away && !gone && !(token && needsBridge)) return { ok: true, changed: false, path, backup: null };
    // An entry that is only brought up to date for tokens keeps the tools it had: no profile in its address is every tool.
    const waymark = serverEntry(kind, mcp, token, entry?.address);
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    // An entry whose command is gone keeps what it asks of it.
    const [at, now] = gone && !(token && needsBridge) ? [field === 'mcp' ? ['command', 0] : ['command'], waymarkCommand()] : [[], waymark];
    content = applyEdits(text, modify(text, [field, 'waymark', ...at], now, { formattingOptions: { insertSpaces: true, tabSize: 2, eol } }));
    const verify: ParseError[] = [];
    parseJsonc(content, verify, options);
    if (verify.length) throw new Error('Could not preserve a valid configuration; no file changed.');
    if (!content.endsWith('\n')) content += eol;
    if (original?.startsWith('\uFEFF')) content = '\uFEFF' + content;
  }
  mkdirSync(dirname(file), { recursive: true });
  const suffix = randomUUID().slice(0, 8);
  const backup = original === undefined ? null : `${file}.waymark-${suffix}.bak`;
  if (backup) copyFileSync(file, backup, constants.COPYFILE_EXCL);
  const temporary = `${file}.waymark-${suffix}.tmp`;
  try {
    writeFileSync(temporary, content, { mode: 0o600, flag: 'wx' });
    if ((existsSync(file) ? readFileSync(file, 'utf8') : undefined) !== original) throw new Error('Client configuration changed during setup; no settings overwritten.');
    atomicRenameSync(temporary, file);
    entryCache.delete(path);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
  return { ok: true, changed: true, path, backup };
}
