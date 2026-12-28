/**
 * Builds static previews that need no backend and no Electron (for screenshots and design review):
 *   preview.html        the 0.9 console on src/web/mock/*.json (all routes: #/, #/history, #/history/<id>, #/skills, #/agents, #/settings)
 *   preview-shell.html  the browser shell (tab strip, toolbar, side panel, takeover bar) on a fake agentShell
 * Everything is inlined, so the files open from disk. Language: ?lang=en; shell tab count: ?tabs=40.
 * Usage: npx tsx scripts/build-preview.ts [outDir]
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { consoleHtml } from '../src/web/console.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = process.argv[2] ?? join(root, 'dist', 'preview');
const shellDir = join(root, 'src', 'app', 'shell');
const read = (path: string) => readFileSync(path, 'utf8');
const inlineScript = (source: string) => `<script>${source.replace(/<\/script/gi, '<\\/script')}</script>`;
const require = createRequire(import.meta.url);
const i18n = require('../src/app/shell/i18n.cjs') as { codes: string[]; pageCatalog: (locale: string) => unknown };
// A preview opens from disk and switches language with ?lang=, so every catalog is inlined (the app sends only one).
const catalogs = inlineScript(`globalThis.WaymarkCatalogs=${JSON.stringify(Object.fromEntries(i18n.codes.map(code => [code, i18n.pageCatalog(code)]))).replace(/</g, '\\u003c')};`);
const asset = (name: string) => name.startsWith('i18n/') ? catalogs : inlineScript(read(join(shellDir, name)));

const mockDir = join(root, 'src', 'web', 'mock');
const files: Record<string, string> = { summary: 'summary', tasks: 'tasks', details: 'task-details', help: 'human-help', clients: 'clients', skills: 'skills', storage: 'storage', settings: 'settings', status: 'status' };
const mock = Object.fromEntries(Object.entries(files).map(([key, file]) => [key, JSON.parse(read(join(mockDir, file + '.json')))]));
const mockScript = `<script>window.__WAYMARK_MOCK__=${JSON.stringify(mock).replace(/</g, '\\u003c')};</script>`;

mkdirSync(out, { recursive: true });

// Console: same page the server sends, with scripts inlined and the mock data in front of them.
let page = consoleHtml('zh-CN', { mcp: mock.clients.mcp, script: asset });
page = page.replace('<script>', mockScript + '<script>');
writeFileSync(join(out, 'preview.html'), page);

// Shell: index.html with its stylesheet and scripts inlined, the mock bridge first.
let shell = read(join(shellDir, 'index.html')).replace('<html lang="en">', '<html lang="zh-CN">');
shell = shell.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, '');
shell = shell.replace('<link rel="stylesheet" href="shell.css">', `<style>${read(join(shellDir, 'shell.css'))}</style>`);
shell = shell.replace(/<script src="([^"]+)"><\/script>/g, (_match, name: string) => asset(name));
shell = shell.replace('<head>', `<head>${mockScript}${catalogs}${asset('mock-bridge.js')}`);
writeFileSync(join(out, 'preview-shell.html'), shell);

console.log('wrote', readdirSync(out).map(name => join(out, name)).join(', '));
