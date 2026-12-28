import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { importOptions, installLink } from '../src/tasks/clientSetup.js';
import { clientDirectory } from '../src/tasks/clients.js';
import { removeDir } from './fixtures/removeDir.js';

const mcp = 'http://127.0.0.1:9561/mcp?profile=extended';
const bridge = { command: 'waymark', args: ['mcp', '--url', 'http://127.0.0.1:9561/mcp', '--profile', 'extended'] };
const wrapped = (waymark: object) => ({ mcpServers: { waymark } });

test('the client directory offers five app-managed imports without creating client files', () => {
  const home = mkdtempSync(join(tmpdir(), 'wm-imports-'));
  const override = { HOME: home, USERPROFILE: home, APPDATA: home, XDG_CONFIG_HOME: home, CODEX_HOME: home, COPILOT_HOME: home };
  const previous = Object.keys(override).map(key => [key, process.env[key]] as const);
  try {
    Object.assign(process.env, override);
    assert.equal(homedir(), home);
    const tasks = { ordered: () => [] } as never;
    const { clients, imports, manual } = clientDirectory(tasks, mcp, false);
    assert.equal(new Set([...clients, ...imports].map(item => item.kind)).size, clients.length + imports.length);
    assert.ok(imports.every(item => !item.installed && !item.connected && !('configPath' in item)));
    assert.deepEqual(JSON.parse(manual), wrapped({ url: mcp }));
    assert.deepEqual(Object.fromEntries(imports.map(item => [item.kind, JSON.parse(item.setupConfig)])), {
      'qwen-work': wrapped({ type: 'streamable-http', url: mcp }),
      'cherry-studio': wrapped({ type: 'streamableHttp', url: mcp }),
      trae: wrapped({ url: mcp }),
      codebuddy: wrapped(bridge),
      cline: wrapped({ type: 'streamableHttp', url: mcp })
    });
    assert.deepEqual(clients.filter(item => item.installUrl).map(item => item.kind).sort(), ['lm-studio', 'vscode']);
    const secured = clientDirectory(tasks, mcp, true);
    assert.ok(secured.clients.every(item => !item.installUrl));
    assert.deepEqual(JSON.parse(secured.manual), wrapped(bridge));
    for (const [kind, field] of [['vscode', 'servers'], ['lm-studio', 'mcpServers']]) {
      const local = (rows: typeof clients) => JSON.parse(rows.find(row => row.kind === kind)!.setupConfig);
      assert.deepEqual(local(clients), { [field]: { waymark: kind === 'vscode' ? { type: 'http', url: mcp } : { url: mcp } } });
      assert.deepEqual(local(secured.clients), { [field]: { waymark: bridge } });
    }
    for (const option of secured.imports) {
      assert.equal(option.installUrl, undefined);
      const typed = ['qwen-work', 'cherry-studio'].includes(option.kind);
      assert.deepEqual(JSON.parse(option.setupConfig), wrapped(typed ? { type: 'stdio', ...bridge } : bridge));
    }
    assert.deepEqual(readdirSync(home), []);
  } finally {
    for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    removeDir(home);
  }
});

test('each supported application receives its own HTTP install link format', () => {
  const links = new Map(importOptions(mcp, false).filter(item => item.installUrl).map(item => [item.kind, item.installUrl!]));
  assert.deepEqual([...links.keys()].sort(), ['cherry-studio', 'trae']);
  const decode = (url: URL, key: string) => {
    const value = url.searchParams.get(key);
    assert.ok(value);
    const json = Buffer.from(value, 'base64').toString('utf8');
    assert.ok(url.search.includes(key + '=' + encodeURIComponent(Buffer.from(json, 'utf8').toString('base64'))));
    return JSON.parse(json);
  };
  // CherryHQ/cherry-studio, src/main/services/protocol/handlers/mcpInstall.ts
  const cherry = new URL(links.get('cherry-studio')!);
  assert.equal(cherry.href.split('?')[0], 'cherrystudio://mcp/install');
  assert.deepEqual([...cherry.searchParams.keys()], ['servers']);
  assert.deepEqual(decode(cherry, 'servers'), wrapped({ type: 'streamableHttp', url: mcp }));

  // https://docs.trae.cn/ide_mcp-server-install-links
  const trae = new URL(links.get('trae')!);
  assert.equal(trae.href.split('?')[0], 'trae-cn://trae.ai-ide/mcp-import');
  assert.deepEqual([...trae.searchParams.keys()].sort(), ['config', 'name', 'type']);
  assert.deepEqual([trae.searchParams.get('type'), trae.searchParams.get('name')], ['http', 'waymark']);
  assert.deepEqual(decode(trae, 'config'), { url: mcp });

  // https://lmstudio.ai/docs/app/mcp/deeplink
  const studio = new URL(installLink('lm-studio', mcp, false)!);
  assert.equal(studio.href.split('?')[0], 'lmstudio://add_mcp');
  assert.deepEqual([...studio.searchParams.keys()].sort(), ['config', 'name']);
  assert.equal(studio.searchParams.get('name'), 'waymark');
  assert.deepEqual(decode(studio, 'config'), { url: mcp });

  // https://code.visualstudio.com/api/extension-guides/ai/mcp
  const vscode = new URL(installLink('vscode', mcp, false)!);
  assert.equal(vscode.href.split('?')[0], 'vscode:mcp/install');
  assert.deepEqual(JSON.parse(decodeURIComponent(vscode.search.slice(1))), { name: 'waymark', type: 'http', url: mcp });
});

test('only an HTTP MCP endpoint with an optional tool profile gets an install link', () => {
  for (const kind of ['vscode', 'lm-studio', 'cherry-studio', 'trae']) {
    assert.equal(installLink(kind, mcp, true), undefined);
    assert.ok(installLink(kind, 'https://example.test/mcp', false));
    for (const address of ['not an address', 'file:///mcp', 'https://example.test/other', mcp + '#extra', mcp + '&job=preview']) {
      assert.equal(installLink(kind, address, false), undefined);
    }
  }
});
