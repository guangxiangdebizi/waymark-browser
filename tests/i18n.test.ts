import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import express from 'express';
import { createTranslator, normalizeLanguage } from '../src/i18n.js';
import { homeHtml } from '../src/web/home.js';
import { dashboardHtml } from '../src/web/dashboard.js';
import { copilotHtml } from '../src/web/copilot.js';
import { mountConsole } from '../src/web/consoleRoutes.js';
import { dialogText, pillText } from '../src/app/windowText.js';
import { loadConfig } from '../src/config.js';
import { plazaAnswer } from './fixtures/consoleSettings.js';

// #122: every language is a file (src/app/shell/i18n/<locale>.json) and every UI file is found by itself. A string a
// person can see that has no message key, or a language that lacks a key, fails here: nothing falls back to English
// unnoticed.
const I = createRequire(import.meta.url)('../src/app/shell/i18n.cjs');
const keys = new Set<string>(I.keys());
/** t() finds a key used with spaces around it (' · 元素 {0}') too. */
const known = (text: string) => keys.has(text) || keys.has(text.trim());
const TRANSLATE = /^(?:(?:I|i18n|translator|this\.d)\.)?(?:t|th)$/;
const isKeyArgument = (node: ts.Node, file: ts.SourceFile) => ts.isCallExpression(node.parent) && node.parent.arguments[0] === node && TRANSLATE.test(node.parent.expression.getText(file));
const placeholders = (text: string) => [...text.matchAll(/\{\d+\}/g)].map(match => match[0]).sort();
const HAN = /\p{Script=Han}/u;

/** Not shown to anyone as Waymark's own words: a stand-in bridge with sample pages, and translations themselves. */
const NOT_UI = [/^src\/app\/shell\/mock-bridge\.js$/, /^src\/app\/shell\/i18n\//, /^src\/web\/mock\//];
function uiFiles(): string[] {
  const list = (dir: string, pattern: RegExp) => readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .map(name => join(dir, name).replaceAll('\\', '/')).filter(path => pattern.test(path) && !NOT_UI.some(skip => skip.test(path)));
  return [...list('src/app/shell', /\.(?:js|cjs|html)$/), ...list('src/web', /\.ts$/), ...list('src/app', /^src\/app\/[^/]+(?:\/[^/]+)?\.c?ts$/)];
}

/** Han text in an HTML piece: text between tags and the attributes people see. */
function htmlTexts(html: string): string[] {
  const found: string[] = [];
  for (const match of html.matchAll(/(?:title|placeholder|aria-label|alt)="([^"<>]*)"|>([^<>]+)</g)) {
    for (const part of (match[1] ?? match[2]).split(/\$\{[^}]*\}/)) if (HAN.test(part)) found.push(part.trim());
  }
  return found;
}

/** Each string in a script that a person may see. A line that says i18n-ignore holds data, not Waymark's words. */
function scriptTexts(path: string, source: string): Array<{ text: string; line: number }> {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const lines = source.split('\n'), found: Array<{ text: string; line: number }> = [];
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      const line = file.getLineAndCharacterOfPosition(node.getStart()).line;
      const ignored = /i18n-ignore/.test(lines[line] ?? '') || /i18n-ignore/.test(lines[line - 1] ?? '');
      // A key handed to t() is checked as written by the next test.
      if (HAN.test(node.text) && !ignored && !isKeyArgument(node, file)) {
        const parts = /[<>]/.test(node.text) ? htmlTexts('>' + node.text + '<') : [node.text.trim()];
        for (const text of parts) found.push({ text, line: line + 1 });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

test('every string a person sees in a shell or web file has a message key', () => {
  const files = uiFiles();
  assert.ok(files.includes('src/app/shell/console-insights.js') && files.includes('src/web/copilot.ts') && files.includes('src/app/shell/console-schedules.js'));
  const missing: string[] = [];
  for (const path of files) {
    const source = readFileSync(path, 'utf8');
    const texts = path.endsWith('.html') ? htmlTexts(source).map(text => ({ text, line: 0 })) : scriptTexts(path, source);
    for (const { text, line } of texts) if (!keys.has(text)) missing.push(`${path}:${line} ${text}`);
  }
  assert.deepEqual(missing, [], 'add each to src/app/shell/i18n/en.json and every other language, or call t() on a key that exists');
});

test('every literal translation call names a key', () => {
  const missing: string[] = [];
  for (const path of uiFiles().filter(path => !path.endsWith('.html'))) {
    const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && TRANSLATE.test(node.expression.getText(source))) {
        const key = node.arguments[0];
        if (key && ts.isStringLiteral(key) && !known(key.text)) missing.push(`${path}: ${key.text}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  assert.deepEqual(missing, []);
});

test('what does a step of the browser is told in the language of the page, not in the words of its manifest', () => {
  // The providers and the example packages describe themselves in English; a page shows those words only for a package
  // that somebody added (console-plaza.js, #239).
  const { slots, packages } = plazaAnswer(), page: any = { WaymarkI18n: createTranslator('zh-CN') };
  page.window = page;
  for (const file of ['labels.js', 'console-plaza.js']) vm.runInNewContext(readFileSync(`src/app/shell/${file}`, 'utf8'), page);
  const { SLOTS, PROVIDERS, slotCard, aloneLine, alone } = page.WaymarkPlaza;
  const ids = [...slots.flatMap(slot => slot.providers.map(({ id }) => id)), ...packages.map(({ manifest }) => manifest.capability.provider)];
  assert.ok(ids.length >= 25, String(ids));
  assert.deepEqual([...new Set(ids)].filter(id => !HAN.test(PROVIDERS[id]?.[1] ?? '')), [], 'add each to PROVIDERS in console-plaza.js');
  assert.deepEqual(slots.map(({ slot }) => slot).filter(slot => !HAN.test(SLOTS[slot]?.[0] ?? '')), []);
  const english: string[] = [];
  for (const slot of slots) {
    const html: string = alone(slot) ? aloneLine(slot) : slotCard(slot);
    for (const text of html.replace(/<[^>]+>/g, '\n').split('\n').map(line => line.trim())) if (/[a-z]+ [a-z]+ [a-z]+/.test(text)) english.push(`${slot.slot}: ${text}`);
  }
  assert.deepEqual(english, [], 'no English sentence in the Chinese page');
});

test('#341 the word for a switch that is off names no button', () => {
  // In Chinese "off" and "close" are one word, and the catalogs have the first. "关闭标签" and "关闭窗口" close something.
  assert.deepEqual(uiFiles().filter(path => /\bth?\('关闭'\)/.test(readFileSync(path, 'utf8'))), []);
});

test('every language has every key, with the same placeholders, and nothing else', () => {
  const english = I.catalog('en');
  assert.ok(Object.keys(english).length > 1000);
  const report: string[] = [];
  for (const locale of I.codes.filter((code: string) => code !== I.source)) {
    const file = readFileSync(`src/app/shell/i18n/${locale}.json`, 'utf8');
    const messages = JSON.parse(file) as Record<string, string>;
    const lines = [...file.matchAll(/^\s*"((?:[^"\\]|\\.)*)":/gm)].length;
    if (lines !== Object.keys(messages).length) report.push(`${locale}: a key is written twice`);
    const lacking = [...keys].filter(key => !Object.hasOwn(messages, key));
    const extra = Object.keys(messages).filter(key => !keys.has(key));
    if (lacking.length) report.push(`${locale}: ${lacking.length} missing, e.g. ${lacking.slice(0, 5).join(' | ')}`);
    if (extra.length) report.push(`${locale}: ${extra.length} not keys, e.g. ${extra.slice(0, 5).join(' | ')}`);
    for (const [key, text] of Object.entries(messages)) {
      if (!String(text).trim()) report.push(`${locale}: empty ${key}`);
      else if (placeholders(text).join() !== placeholders(key).join()) report.push(`${locale}: placeholders of ${key}`);
    }
  }
  assert.deepEqual(report, []);
});

test('traditional Chinese is a language of its own, and an RTL catalog turns the page around', () => {
  assert.ok(I.codes.includes('zh-TW'));
  for (const [tag, locale] of [['zh-TW', 'zh-TW'], ['zh-HK', 'zh-TW'], ['zh-Hant', 'zh-TW'], ['zh_Hans', 'zh-CN'], ['zh', 'zh-CN'], ['fr-CA', 'fr'], ['ar', 'en']]) assert.equal(normalizeLanguage(tag), locale, tag);
  assert.equal(createTranslator('zh-TW').t('设置'), '設定');
  assert.equal(createTranslator('zh-TW').dir, 'ltr');
  const arabic = I.create('ar', undefined, { catalog: { '语言': 'اللغة' } });
  assert.equal(arabic.dir, 'rtl');
  assert.equal(arabic.t('语言'), 'اللغة');
  const root = { lang: '', dir: '' };
  const document = { documentElement: root, createTreeWalker: () => ({ nextNode: () => null }), querySelectorAll: () => [] };
  I.applyStatic(document, arabic);
  assert.deepEqual(root, { lang: 'ar', dir: 'rtl' });
  I.applyStatic(document, I.create('fr'));
  assert.deepEqual(root, { lang: 'fr', dir: 'ltr' });
});

test('a word goes with its number, by the rules of the language', () => {
  for (const [locale, one, some, none] of [['en', '1 hour', '3 hours', '0 hours'], ['de', '1 Stunde', '3 Stunden', '0 Stunden'], ['es', '1 hora', '3 horas', '0 horas'], ['fr', '1 heure', '3 heures', '0 heure'], ['zh-CN', '1 小时', '3 小时', '0 小时'], ['ja', '1 時間', '3 時間', '0 時間']]) {
    assert.deepEqual([1, 3, 0].map(count => createTranslator(locale).t('{0} 小时', [count])), [one, some, none], locale);
  }
  const en = createTranslator('en');
  assert.deepEqual([en.t('导出这次的 {0} 行', [1]), en.t('导出这次的 {0} 行', [5])], ['Export this row', 'Export these 5 rows']);
  assert.equal(en.t('{0} 字符 · {1} 行 · {2} 个数字', ['1,204', 1, 2]), '1,204 characters · 1 line · 2 numbers', 'each word by its own number');
  // A text that is filled in elsewhere keeps its place for the number, and its plural.
  assert.equal(en.t('{0} 字'), '{0} characters');
  for (const locale of I.codes) for (const key of keys) assert.doesNotMatch(createTranslator(locale).t(key, [1, 1, 1, 1, 1, 1]), /\{\d/, `${locale}: ${key}`);
});

test('language fallback and escaped interpolation keep page data inert', () => {
  const en = createTranslator('invalid');
  assert.equal(en.t('暂停 AI'), 'Pause AI');
  assert.equal(en.t('plugin.custom'), 'plugin.custom');
  assert.equal(en.th(' · 元素 {0}', ['<script>&']), ' · Element &lt;script&gt;&amp;');
  assert.equal(en.t('会话 {0} · {1} 个标签页 · 今日 {2} 次动作', ['测试', 2, 5]), 'Session 测试 · Tabs: 2 · Actions today: 5');
});

test('activity labels, dates and challenge statuses localize in every language', () => {
  for (const locale of I.codes) {
    const T = createTranslator(locale);
    const context: any = { WaymarkI18n: T, URL, Date, Intl };
    vm.runInNewContext(readFileSync('src/app/shell/labels.js', 'utf8'), context);
    const L = context.AgentLabels;
    assert.equal(L.describe({ action: 'click', target: { ref: 'e3' } }).what, T.t('点击') + T.t(' · 元素 {0}', ['e3']));
    assert.equal(L.CHALLENGE_LABEL.failed, T.t('失败'));
    assert.equal(L.dayLabel(new Date().toISOString()), T.t('今天'));
    assert.equal(L.place({ after: { title: '用户原文', url: 'https://example.test/' } }), '用户原文 · example.test');
  }
});

test('local pages load only their own language, as a script the page CSP allows', async () => {
  const config = loadConfig();
  for (const locale of I.codes) {
    config.uiLanguage = locale;
    const live = copilotHtml(1,locale);
    assert.ok(live.includes(`lang="${locale}"`));
    assert.ok(live.includes('/assets/i18n.cjs'));
    assert.doesNotMatch(live, /<script(?![^>]*\bsrc=)/);
    for (const html of [homeHtml(config), dashboardHtml(locale)]) {
      assert.ok(html.includes(`lang="${locale}"`));
      assert.ok(html.includes(`/assets/i18n/${locale}.js`));
      assert.ok(html.includes('/assets/i18n.cjs'));
      assert.ok(html.includes('data-language-select'));
      assert.equal(html.includes('<script>'), false);
    }
  }
  config.home = { quickLinks: [{ name: '溯源记录', url: 'https://example.test/' }] };
  assert.match(homeHtml(config), /translate="no"[^>]*href="https:\/\/example.test\/"/);
  assert.ok(homeHtml(config).includes('<span>溯源记录</span>'));

  const app = express();
  mountConsole(app, { ...config, server: { ...config.server, port: 1 } });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const read = async (name: string) => {
      const res = await fetch(`${base}/assets/i18n/${name}`);
      const context: any = {};
      vm.runInNewContext(await res.text(), { globalThis: context });
      return { type: res.headers.get('content-type'), catalog: context.WaymarkCatalog };
    };
    const french = await read('fr.js');
    assert.match(String(french.type), /javascript/);
    assert.equal(french.catalog.locale, 'fr');
    assert.equal(french.catalog.messages['设置'], 'Paramètres');
    assert.equal(Object.keys(french.catalog.fallback).length, 0, 'French lacks nothing');
    assert.equal(Object.keys((await read('zh-CN.js')).catalog.messages).length, 0, 'the source language needs no catalog');
    assert.equal((await read('xx.js')).catalog.locale, 'en');
    assert.equal((await fetch(`${base}/assets/i18n/..%2Fen.json`)).status, 404);
  } finally { server.close(); }
});

test('the co-pilot view, the confirmation pill and page dialogs speak the console language', () => {
  const html = copilotHtml(7, 'de');
  assert.match(html, /<html lang="de" dir="ltr">/);
  assert.equal(HAN.test(html), false, 'no Chinese left in the German page');
  assert.equal(pillText('ja').allow, createTranslator('ja').t('允许一次'));
  assert.equal(dialogText('ko').says.replace('{0}', 'example.test'), createTranslator('ko').t('{0} 显示', ['example.test']));
  assert.equal(dialogText('zh-TW').locale, 'zh-TW');
});
