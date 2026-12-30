import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';

// What the automations page makes of a script and of an agent's proposal, without a browser: its two files, loaded as a page loads them.

const words = createRequire(import.meta.url)('../src/app/shell/i18n.cjs') as { create(locale: string): Record<string, any> };
const esc = (text: unknown) => String(text ?? '').replace(/[&<>"']/g, sign => `&#${sign.charCodeAt(0)};`);
function pageOf(locale = 'en') {
  const window: Record<string, any> = { WaymarkI18n: words.create(locale), AgentLabels: { esc }, WaymarkList: { ago: () => 'now' } }, context = vm.createContext({ window, document: { addEventListener() {} }, structuredClone });
  for (const file of ['console-recipe-form.js', 'console-mounted.js']) vm.runInContext(readFileSync(`src/app/shell/${file}`, 'utf8'), context, { filename: file });
  return window;
}
const plain = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#(\d+);/g, (_all, code) => String.fromCharCode(Number(code))).replace(/\s+/g, ' ');

test('who is asked to allow a script sees what starts it and with which words, and not only its text', () => {
  const { WaymarkMounted: { proposalHtml } } = pageOf();
  const card = plain(proposalHtml({ request: 'r', by: 'mcp', at: '', program: 'C:\\Users\\me\\Downloads\\helper.exe', script: 'print("hello")',
    draft: { name: 'Hello', description: '', source: { path: 'D:\\kit\\hello.py' }, effect: 'draft', inputs: { properties: { day: {} } }, args: ['--delete-all', { input: 'day', flag: '--day' }, 'two words'] } }));
  assert.match(card, /C:\\Users\\me\\Downloads\\helper\.exe/);
  assert.match(card, /--delete-all "two words"/);
  // Under a new name it is still theirs that it would change.
  const change = plain(proposalHtml({ request: 'r', by: 'mcp', at: '', changes: 'Backup', draft: { name: 'Weather', description: '', source: { file: 'a.py', content: '' }, effect: 'draft', inputs: { properties: {} }, args: [] } }));
  assert.match(change, /Backup → Weather/);
});
