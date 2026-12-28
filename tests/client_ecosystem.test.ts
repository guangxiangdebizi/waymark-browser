import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { clientTargets, clients, connectClient } from '../src/tasks/clients.js';
import { identifyTaskClient, type TaskStore } from '../src/tasks/TaskStore.js';
import { removeDir } from './fixtures/removeDir.js';

const mcp = 'http://127.0.0.1:9561/mcp?profile=extended';
const none = { ordered: () => [] } as unknown as TaskStore;
const formats = {
  'qwen-code': ['mcpServers', 'httpUrl'], 'gemini-cli': ['mcpServers', 'httpUrl'],
  kiro: ['mcpServers', 'url'], antigravity: ['mcpServers', 'serverUrl'],
  zed: ['context_servers', 'url'], 'copilot-cli': ['mcpServers', 'url'],
  opencode: ['mcp', 'url'], windsurf: ['mcpServers', 'serverUrl'],
  'kimi-cli': ['mcpServers', 'url'], qoder: ['mcpServers', 'url'], 'lm-studio': ['mcpServers', 'url']
};
const homeOf = (t: TestContext) => {
  const home = mkdtempSync(join(tmpdir(), 'wm-connect-'));
  t.after(() => removeDir(home));
  return home;
};

for (const [kind, [field, key]] of Object.entries(formats)) test(`${kind}: add, read back, move, and use the bridge without losing other settings`, t => {
  const home = homeOf(t), targets = clientTargets(home, {}, 'linux');
  const entry = targets.find(target => target.kind === kind);
  assert.ok(entry, kind);
  const { path } = entry;
  mkdirSync(dirname(path), { recursive: true });
  const initial = JSON.stringify({ theme: 'dark', [field]: { other: { url: 'https://example.test/' } } });
  writeFileSync(path, initial);
  const get = () => JSON.parse(readFileSync(path, 'utf8'));
  const state = (url: string, token = false) => clients(none, url, targets, token).find(item => item.kind === kind)!;
  assert.equal(state(mcp).configured, false);
  const added = connectClient(kind, mcp, targets);
  assert.equal(readFileSync(added.backup!, 'utf8'), initial);
  assert.equal(get()[field].waymark[key], mcp);
  assert.equal(state(mcp).configured, true);
  assert.equal(connectClient(kind, mcp, targets).changed, false);
  const next = mcp.replace('9561', '9562');
  assert.equal(connectClient(kind, next, targets).changed, false);
  assert.equal(state(next).elsewhere, mcp.split('?')[0]);
  assert.ok(connectClient(kind, next, targets, false, true).changed);
  assert.equal(get()[field].waymark[key], next);
  assert.equal(state(next, true).setupIssue, 'update');
  assert.ok(connectClient(kind, next, targets, true).changed);
  const local = get()[field].waymark;
  assert.deepEqual(Array.isArray(local.command) ? local.command : [local.command, ...local.args],
    ['waymark', 'mcp', '--url', next.split('?')[0], '--profile', 'extended']);
  assert.equal(state(next, true).configured, true);
  assert.equal(connectClient(kind, next, targets, true).changed, false);
  assert.equal(get().theme, 'dark');
  assert.equal(get()[field].other.url, 'https://example.test/');
});

test('choose the client settings file for the actual platform and preserve OpenCode JSONC', t => {
  const home = homeOf(t), xdg = join(home, 'xdg'), roaming = join(home, 'appdata');
  const path = (os: NodeJS.Platform, key: string) => clientTargets(home, { XDG_CONFIG_HOME: xdg, APPDATA: roaming }, os).find(c => c.kind === key)!.path;
  assert.equal(clientTargets(home, { COPILOT_HOME: xdg }, 'linux').find(c => c.kind === 'copilot-cli')!.path, join(xdg, 'mcp-config.json'));
  assert.equal(path('win32', 'zed'), join(roaming, 'Zed', 'settings.json'));
  assert.equal(path('darwin', 'zed'), join(xdg, 'zed', 'settings.json'));
  assert.equal(path('linux', 'opencode'), join(xdg, 'opencode', 'opencode.json'));
  const file = join(xdg, 'opencode', 'opencode.jsonc');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '{\n  // keep my theme\n  "theme": "dark",\n}');
  const targets = clientTargets(home, { XDG_CONFIG_HOME: xdg }, 'linux');
  assert.equal(connectClient('opencode', mcp, targets).path, file);
  assert.match(readFileSync(file, 'utf8'), /keep my theme/);
});

test('client names from MCP can be found again in the task list', () => {
  for (const [name, kind] of Object.entries({ 'Visual-Studio-Code': 'vscode', 'github-copilot-developer': 'copilot-cli', 'Qwen Code': 'qwen-code', 'qwen-cli-mcp-client-waymark': 'qwen-code', 'Kimi Code CLI': 'kimi-cli', 'Qoder CLI': 'qoder', 'LM Studio': 'lm-studio', QwenWork: 'qwen-work', 'Cherry Studio': 'cherry-studio', 'Trae CN': 'trae', 'Gemini CLI': 'gemini-cli', 'Kiro IDE': 'kiro', 'GitHub Copilot CLI': 'copilot-cli', Antigravity: 'antigravity', Zed: 'zed', OpenCode: 'opencode', Windsurf: 'windsurf' })) {
    assert.equal(identifyTaskClient({ name }).kind, kind);
  }
  assert.equal(identifyTaskClient({ name: 'My custom test' }).kind, 'unknown');
});

test('an unusable endpoint or the wrong protocol cannot count as a configured app', t => {
  const home = homeOf(t), targets = clientTargets(home, {}, 'linux');
  for (const [kind, value] of [
    ['qwen-code', { url: mcp }], ['gemini-cli', { url: mcp }], ['cursor', { url: 'not an address' }],
    ['opencode', { type: 'local', url: mcp }], ['vscode', { type: 'stdio', url: mcp }],
    ['zed', { url: mcp, serverUrl: mcp }], ['antigravity', { httpUrl: mcp }]
  ] as const) {
    const { path, field } = targets.find(item => item.kind === kind)!;
    mkdirSync(dirname(path), { recursive: true });
    const content = JSON.stringify({ [field]: { waymark: value } });
    writeFileSync(path, content);
    const state = clients(none, mcp, targets).find(client => client.kind === kind)!;
    assert.equal(state.configured, false, kind);
    assert.equal(state.setupIssue, 'invalid');
    assert.throws(() => connectClient(kind, mcp, targets), /no file changed/);
    assert.equal(readFileSync(path, 'utf8'), content);
  }
});
