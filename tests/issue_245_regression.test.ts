import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { loadConfig } from '../src/config.js';
import { removeDir } from './fixtures/removeDir.js';

// #245. What a start that fails does is in tests/desktop_start_e2e.ts, with the real Electron.

test('#245: the entry of the desktop names no other file outside its try: a missing one would fail before it can say so', () => {
  const file = ts.createSourceFile('electron-main.ts', readFileSync('src/app/electron-main.ts', 'utf8'), ts.ScriptTarget.Latest, true);
  const outside = file.statements.filter(ts.isImportDeclaration).map(item => (item.moduleSpecifier as ts.StringLiteral).text).filter(name => name !== 'electron' && !name.startsWith('node:'));
  assert.deepEqual(outside, []);
});

test('#247: without a language in the settings the interface takes the one the system shows its own in', t => {
  const root = mkdtempSync(join(tmpdir(), 'wm-245-')), form = join(root, 'config.json'), names = ['WAYMARK_LANG', 'AGENT_BROWSER_LANG', 'LC_ALL', 'LC_MESSAGES', 'LANG'], before = names.map(name => process.env[name]);
  t.after(() => { names.forEach((name, i) => { if (before[i] === undefined) delete process.env[name]; else process.env[name] = before[i]; }); removeDir(root); });
  for (const name of names) delete process.env[name];
  const language = (systemLanguage: string, own = {}) => {
    writeFileSync(form, JSON.stringify({ settingsFile: join(root, 'settings.json'), ...own }));
    return loadConfig('desktop', { form, local: join(root, 'absent.json'), quiet: true, systemLanguage }).uiLanguage;
  };
  assert.deepEqual(['zh-Hans-CN', 'zh-Hant-HK', 'ja-JP', 'pt-BR', 'nl-NL'].map(system => language(system)), ['zh-CN', 'zh-TW', 'ja', 'pt', 'en']);
  assert.equal(language('zh-Hans-CN', { uiLanguage: 'de' }), 'de');
});
