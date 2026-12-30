import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { createTranslator } from '../src/i18n.js';

/** What a step of the assistant is called on its page, once it is done and while the person is asked for a yes. */

type Named = { title: string; why: string; rows: [string, string][] };
type Words = { STEPS: Record<string, string[]>; will(call: { tool: string; action?: string | null; about?: object; input?: object }): Named };
type Parts = { blocks(parts: object[], look: object): { html: string }[] };
function pageIn(language: string): { words: Words; parts: Parts } {
  const page: any = { WaymarkI18n: createTranslator(language), URL };
  page.window = page;
  page.WaymarkList = { clock: () => '', ago: () => '' };
  page.AgentLabels = { esc: (text: string) => String(text).replace(/[&<>"]/g, sign => `&#${sign.charCodeAt(0)};`), dayLabel: () => '' };
  for (const file of ['console-assistant-words.js', 'console-assistant-parts.js']) vm.runInNewContext(readFileSync(`src/app/shell/${file}`, 'utf8'), page);
  return { words: page.WaymarkAssistantWords, parts: page.WaymarkAssistantParts };
}
const { words, parts } = pageIn('zh-CN'), HAN = /\p{Script=Han}/u;
const tools = JSON.parse(readFileSync('tests/fixtures/toolNames.json', 'utf8')) as Record<string, string[]>;
const cardOf = (part: object, page = parts) => page.blocks([{ id: 'p1', seq: 1, turn: 1, at: '2026-12-30T08:00:00.000Z', kind: 'asks', what: 'confirm', state: 'open', for: null, says: '', request: null, until: null, always: false, ...part }],
  { ic: () => '', opened: new Set(), wholes: new Map(), pendings: new Map(), busy: new Set(), gone: new Set(), young: new Set(), made: new Map(), whoOf: () => '', working: false }).map(({ html }) => html).join('');
const textOf = (html: string) => html.replace(/<[^>]+>/g, '\n').replace(/\n\s*\n+/g, '\n').trim();

test('every tool has a line for what it did, and a sentence for what it is about to do', () => {
  assert.deepEqual(Object.keys(tools).filter(tool => !words.STEPS[tool]), [], 'add each to STEPS in console-assistant-words.js');
  const steps = Object.keys(words.STEPS).map(name => name.split('.') as [string, string?]);
  for (const [tool, action = null] of steps) {
    const { title } = words.will({ tool, action, input: action ? { action } : {} });
    assert.ok(HAN.test(title) && !title.includes(tool) && !/\{\d\}/.test(title), `${tool} ${action}: ${title}`);
  }
});

test('a question names what is done and where, in words and without the names of a tool', () => {
  const said = (call: Parameters<Words['will']>[0]) => { const { title, rows } = words.will(call); return [title, ...rows.map(row => row.join(' '))]; };
  assert.deepEqual(said({ tool: 'navigate', input: { url: 'https://www.shop.example/a?b=1', newTab: true, readinessMs: 500 } }), ['打开 shop.example', '网址 https://www.shop.example/a?b=1']);
  assert.deepEqual(said({ tool: 'act', about: { name: 'Delete account', site: 'shop.example' }, input: { kind: 'click', ref: 'e12', target: 'e12 = button "Delete account"', page: 'My shop https://shop.example (3)' } }), ['点“Delete account”', '页面 My shop https://shop.example (3)']);
  assert.deepEqual(said({ tool: 'act', input: { kind: 'fill', selector: '#note', text: 'Hello', onDialog: 'accept' } }), ['填写“#note”', '内容 Hello', '网页弹窗时 点确定'], 'a yes to a box of the page is told');
  assert.deepEqual(said({ tool: 'batch', about: { site: 'shop.example' }, input: { target: 'e1 = textbox "Name", e2 = button "Send, now"', steps: [{ kind: 'fill', ref: 'e1', value: 'Tom' }, { kind: 'click', ref: 'e2' }, { kind: 'navigate', url: 'https://bank.example/' }] } }),
    ['在 shop.example 上连着做几步', '步骤 1. 填写“Name” · Tom\n2. 点“Send, now”\n3. 打开 bank.example · https://bank.example/']);
  assert.deepEqual(said({ tool: 'schedules', action: 'remove', about: { name: 'Prices' }, input: { action: 'remove', id: 's_1' } }), ['把定时任务“Prices”移到回收站']);
  assert.deepEqual(said({ tool: 'schedules', action: 'create', about: { name: 'Prices' }, input: { action: 'create', plan: { name: 'Prices', url: 'https://shop.example/', when: '每天 08:00' } } }), ['新建定时任务“Prices”', 'plan 名称: Prices\n网址: https://shop.example/\n什么时候跑: 每天 08:00']);
  assert.deepEqual(said({ tool: 'request_human_help', input: { kind: 'login', reason: '请登录' } }), ['请你来帮忙', '原因 请登录']);
  assert.deepEqual(said({ tool: 'network', action: 'update', input: { action: 'update', insecure: true } }), ['改代理的设置', 'insecure true'], 'what nobody found a word for is not left out');
  assert.equal(words.will({ tool: 'of_a_plugin', input: {} }).title, '用 of_a_plugin');
});

test('the card has the whole call beside the sentence, and a question of 0.43.0 is read as well', () => {
  const input = { kind: 'click', ref: 'e12', deadlineMs: 900, page: 'My shop https://shop.example (3)', target: 'e12 = button "Delete account"' };
  const now = textOf(cardOf({ title: 'act', says: JSON.stringify(input), call: { tool: 'act', action: null, about: { name: 'Delete account', site: 'shop.example' } } }));
  assert.match(now, /^等你确认\n点“Delete account”\n页面\nMy shop https:\/\/shop\.example \(3\)\n它会用你在这个网站上的登录来做，做了不一定能撤回。\n这一步的全部参数\n/);
  for (const [name, value] of Object.entries(input)) assert.ok(now.includes(`${name}\n${String(value).replaceAll('"', '&#34;')}`), `${name} is not hidden`);
  const before = textOf(cardOf({ title: 'tabs new', says: JSON.stringify({ action: 'new', url: 'https://shop.example/' }) }));
  assert.match(before, /\n打开 shop\.example\n网址\nhttps:\/\/shop\.example\/\n/);
  assert.match(textOf(cardOf({ title: 'navigate', says: '{"url":"https://shop.example/"}', state: 'allowed' })), /^你允许了：打开 shop\.example$/);
  assert.match(textOf(cardOf({ title: 'A sentence of the safety gate', says: '', request: 'r_1' })), /\nA sentence of the safety gate\n/);
  const schedule = { title: 'automations schedule', says: JSON.stringify({ action: 'schedule', id: 'local.prices', when: '每天 08:00' }), call: { tool: 'automations', action: 'schedule', about: { name: 'Prices' } } };
  assert.match(textOf(cardOf(schedule)), /\n让“Prices”到点自己运行\n什么时候跑\n每天 08:00\n[\s\S]*\n新建定时任务$/);
  assert.equal(textOf(cardOf({ ...schedule, state: 'refused' })), '你没有同意：让“Prices”到点自己运行 · 每天 08:00');
  const english = pageIn('en');
  assert.match(textOf(cardOf({ title: 'navigate', says: '{"url":"https://shop.example/"}' }, english.parts)), /\nOpen shop\.example\n/);
});
