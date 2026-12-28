import { loadConfig } from '../src/config.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrowserContext, Page } from 'playwright-core';
import { ERROR_CODES, EXIT_CODES, WaymarkError, errorPayload, usage } from '../src/errors.js';
import { ago, closedMessage, parsePageRef, publicReason } from '../src/browser/PageRef.js';
import { normalizeFields, normalizeFill, normalizeNavigate, normalizeTabsAction, normalizeWait, scalarText } from '../src/mcp/normalize.js';
import { summarizeArgs } from '../src/mcp/server.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { runAs, type Actor } from '../src/audit/Actor.js';
import type { AppConfig } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

const codeOf = (work: () => unknown): string | undefined => { try { work(); } catch (error) { return (error as WaymarkError).code; } return undefined; };

test('wait: one of ms/text/noText/selector/url; the {for, value} form still works; anything else is USAGE with an example', () => {
  assert.deepEqual(normalizeWait({ ms: 6000 }), { kind: 'time', value: 6000 });
  assert.deepEqual(normalizeWait({ ms: 90000 }), { kind: 'time', value: 90000 }, 'a duration is what was asked for (#220)');
  assert.deepEqual(normalizeWait({ text: 'Results', timeout: 5000 }), { kind: 'text', value: 'Results', timeout: 5000 });
  assert.deepEqual(normalizeWait({ noText: 'Loading' }), { kind: 'noText', value: 'Loading' });
  assert.deepEqual(normalizeWait({ selector: '#list li' }), { kind: 'selector', value: '#list li' });
  assert.deepEqual(normalizeWait({ url: '/done' }), { kind: 'url', value: '/done' });
  assert.deepEqual(normalizeWait({ for: 'time', value: 6000 }), { kind: 'time', value: 6000 });
  assert.deepEqual(normalizeWait({ for: 'time', value: '250' }), { kind: 'time', value: 250 });
  assert.deepEqual(normalizeWait({ for: 'text', value: 2026, timeout: 3000 }), { kind: 'text', value: '2026', timeout: 3000 });
  assert.deepEqual(normalizeWait({ for: 'selector', value: 'main' }), { kind: 'selector', value: 'main' });
  // Both forms at once, as DeepSeek V4.1 Flash sent them: one condition.
  assert.deepEqual(normalizeWait({ for: 'selector', selector: '#content_left', timeout: 15000 }), { kind: 'selector', value: '#content_left', timeout: 15000 });
  assert.deepEqual(normalizeWait({ for: 'selector', selector: '#content_left', value: '#content_left' }), { kind: 'selector', value: '#content_left' });
  assert.deepEqual(normalizeWait({ for: 'time', ms: 500 }), { kind: 'time', value: 500 });
  for (const args of [{}, { ms: 1, text: 'x' }, { for: 'time' }, { value: 3 }, { ms: -1 }, { ms: 'soon' }, { text: '  ' }, { for: 'pixels', value: 1 }, { for: 'selector', selector: '#a', value: '#b' }]) {
    try { normalizeWait(args); assert.fail(`accepted ${JSON.stringify(args)}`); }
    catch (error) {
      assert.ok(error instanceof WaymarkError, JSON.stringify(args));
      assert.equal(error.code, 'USAGE');
      assert.ok(error.data.example, `example for ${JSON.stringify(args)}`);
    }
  }
  assert.throws(() => normalizeWait({}), /wait needs one of ms, text, noText, selector or url/);
});

test('navigate: url alone means action url; goto is url; back/forward/reload; url is required for url', () => {
  assert.deepEqual(normalizeNavigate({ url: 'https://example.com' }), { action: 'url', url: 'https://example.com', newTab: false });
  assert.deepEqual(normalizeNavigate({ action: 'url', url: 'https://example.com' }), { action: 'url', url: 'https://example.com', newTab: false });
  assert.deepEqual(normalizeNavigate({ action: 'goto', url: 'https://x.test', newTab: true }), { action: 'url', url: 'https://x.test', newTab: true });
  assert.deepEqual(normalizeNavigate({ action: 'back' }), { action: 'back', newTab: false });
  assert.deepEqual(normalizeNavigate({ action: 'reload', url: 'https://ignored.test' }), { action: 'reload', newTab: false });
  assert.equal(codeOf(() => normalizeNavigate({})), 'USAGE');
  assert.throws(() => normalizeNavigate({ action: 'url' }), /^WaymarkError: url is required/);
  assert.equal(codeOf(() => normalizeNavigate({ action: 'sideways' })), 'USAGE');
  assert.equal(codeOf(() => normalizeNavigate({ action: 'back', newTab: true })), 'USAGE');
});

test('tabs actions with aliases; fill fields as a list or an object; scalar values as text', () => {
  assert.equal(normalizeTabsAction(undefined), 'list');
  assert.equal(normalizeTabsAction(undefined, 'https://x.test'), 'new');
  assert.equal(normalizeTabsAction('open'), 'new');
  assert.equal(normalizeTabsAction('activate'), 'active');
  assert.equal(normalizeTabsAction('close'), 'close');
  assert.equal(codeOf(() => normalizeTabsAction('shuffle')), 'USAGE');
  assert.deepEqual(normalizeFields([{ ref: 'e1', value: 'Tom' }]), [{ ref: 'e1', value: 'Tom' }]);
  assert.deepEqual(normalizeFields({ e4: 'Tom', e5: 42, e6: true, e7: null }), [{ ref: 'e4', value: 'Tom' }, { ref: 'e5', value: '42' }, { ref: 'e6', value: 'true' }, { ref: 'e7', value: '' }]);
  assert.equal(normalizeFields(undefined), undefined);
  assert.equal(codeOf(() => normalizeFields('e4=Tom')), 'USAGE');
  assert.deepEqual(normalizeFill({ kind: 'fill', ref: 'e1', value: '张三' }), { ref: undefined, fields: [{ ref: 'e1', value: '张三' }] });
  assert.deepEqual(normalizeFill({ kind: 'fill', ref: 'e1', value: 12025550100 }), { ref: undefined, fields: [{ ref: 'e1', value: '12025550100' }] });
  assert.deepEqual(normalizeFill({ kind: 'fill', fields: { e2: 'x' }, ref: 'e1', value: 'y' }), { ref: 'e1', fields: [{ ref: 'e2', value: 'x' }] });
  assert.deepEqual(normalizeFill({ kind: 'type', ref: 'e1', value: 'x' }), { ref: 'e1', fields: undefined });
  assert.equal(scalarText(7), '7');
  assert.equal(scalarText(undefined), undefined);
});

test('page refs: ids, the words, url:...; anything else is USAGE', () => {
  assert.deepEqual(parsePageRef(3), { kind: 'id', id: 3 });
  assert.deepEqual(parsePageRef('12'), { kind: 'id', id: 12 });
  assert.deepEqual(parsePageRef(undefined), { kind: 'current' });
  assert.deepEqual(parsePageRef('current'), { kind: 'current' });
  assert.deepEqual(parsePageRef('OPENED'), { kind: 'opened' });
  assert.deepEqual(parsePageRef('active'), { kind: 'active' });
  assert.deepEqual(parsePageRef('url:github.com/pulls'), { kind: 'url', fragment: 'github.com/pulls' });
  for (const bad of ['sideways', 'url:', 2.5, {}, true]) assert.equal(codeOf(() => parsePageRef(bad)), 'USAGE', String(bad));
});

test('error payloads keep the error string, add the code and its data; Playwright timeouts are TIMEOUT', () => {
  const payload = errorPayload(new WaymarkError('PAGE_CLOSED', 'Unknown or closed page: 2. Tab 2 was closed by the user 3 min ago.', { page: 2, error: 'must not replace', code: 'NOPE', skipped: undefined }));
  assert.deepEqual(payload, { error: 'Unknown or closed page: 2. Tab 2 was closed by the user 3 min ago.', code: 'PAGE_CLOSED', page: 2 });
  assert.deepEqual(errorPayload(usage('bad', { ms: 1 })), { error: 'bad', code: 'USAGE', example: { ms: 1 } });
  const timeout = new Error('locator.click: Timeout 5000ms exceeded.');
  timeout.name = 'TimeoutError';
  assert.deepEqual(errorPayload(timeout), { error: 'locator.click: Timeout 5000ms exceeded.', code: 'TIMEOUT' });
  assert.deepEqual(errorPayload(new Error('plain')), { error: 'plain' });
  assert.deepEqual(errorPayload('text'), { error: 'text' });
});

test('every error code has a CLI exit code, and the Python CLI uses the same table', () => {
  for (const code of ERROR_CODES) assert.ok(Number.isInteger(EXIT_CODES[code]), code);
  const python = readFileSync('cli/src/waymark_browser/client.py', 'utf8');
  const block = /EXIT_CODES = \{([\s\S]*?)\}/.exec(python)?.[1] ?? '';
  const table = Object.fromEntries([...block.matchAll(/"([A-Z_]+)":\s*(\d+)/g)].map(([, code, exit]) => [code, Number(exit)]));
  assert.deepEqual(table, EXIT_CODES);
});

test('closed-tab messages keep the old prefix and say who, when and what', () => {
  const now = Date.parse('2026-11-30T09:00:00Z');
  const tomb = { page: 2, closedAt: '2026-11-30T08:57:00Z', closedBy: { kind: 'user' as const }, lastUrl: 'https://github.com/x/pulls', lastTitle: 'Pull requests' };
  assert.equal(closedMessage(tomb, now), 'Unknown or closed page: 2. Tab 2 was closed by the user 3 min ago; it showed "Pull requests" (https://github.com/x/pulls).');
  assert.match(closedMessage({ ...tomb, closedBy: { kind: 'agent', agent: 'codex', key: 's:x' } }, now), /closed by agent codex 3 min ago/);
  assert.match(closedMessage({ ...tomb, closedBy: { kind: 'crash' }, lastTitle: undefined }, now), /closed after its page crashed 3 min ago; it showed https:/);
  assert.deepEqual(publicReason({ kind: 'agent', agent: 'codex', key: 's:x' }), { kind: 'agent', agent: 'codex' });
  assert.equal(ago('2026-11-30T08:59:30Z', now), '30 s');
  assert.equal(ago('2026-11-30T05:00:00Z', now), '4 h');
});

test('the mcp.call ledger summary covers the new wait forms without full values', () => {
  assert.deepEqual(summarizeArgs('wait', { ms: 6000 }), { ms: 6000 });
  assert.deepEqual(summarizeArgs('wait', { text: 'Results', timeout: 5000 }), { timeout: 5000, for: 'text', value: 'Results' });
  assert.deepEqual(summarizeArgs('act', { kind: 'fill', fields: { e1: 'secret-value' } }), { kind: 'fill', fields: 1 });
  assert.deepEqual(summarizeArgs('navigate', { url: 'https://x.test/a?token=1', newTab: true }), { newTab: true, url: 'https://x.test/a' });
});

// The runtime's tab rules, without a browser (pages as in tabs.test.ts).
class FakePage extends EventEmitter {
  closed = false;
  constructor(private address = 'about:blank', private name = 'blank') { super(); }
  url() { return this.address; }
  async title() { return this.name; }
  isClosed() { return this.closed; }
  async bringToFront() {}
  async goto(url: string) { this.address = url; this.name = `Title of ${url}`; }
  async close() { this.closed = true; this.emit('close'); }
}

test('tabs a call is about: the session\'s own, never a person\'s for an act; closes are explained and told once', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'waymark-target-'));
  const config = loadConfig('desktop', { form: './config/electron.json', quiet: true });
  config.browser.engine = 'electron';
  config.browser.ambientMouse.enabled = false;
  config.audit.directory = directory;
  const pages: FakePage[] = [new FakePage('https://person.test/inbox', 'Inbox')];
  const context = new EventEmitter() as EventEmitter & { pages: () => Page[]; newPage: () => Promise<Page> };
  context.pages = () => pages as unknown as Page[];
  context.newPage = async () => { const page = new FakePage(); pages.push(page); context.emit('page', page); return page as unknown as Page; };
  const runtime = new BrowserRuntime(config, new AuditLog(directory), createLocalCapabilities(config), { context: context as unknown as BrowserContext, close: async () => undefined });
  const codex: Actor = { agent: 'codex', source: 'declared', session: 'c1', transport: 'mcp-http' };
  const claude: Actor = { agent: 'claude-code', source: 'declared', session: 'k1', transport: 'mcp-http' };
  const anonymous: Actor = { agent: 'unknown', source: 'unknown', transport: 'mcp-http' };
  const as = <T>(actor: Actor, work: () => Promise<T>) => runAs(actor, work);
  const rejectsWith = async (work: () => Promise<unknown>, code: string) => {
    const error = await work().then(() => undefined, (failure: unknown) => failure as WaymarkError);
    assert.equal(error?.code, code, error?.message ?? 'resolved');
    return error!;
  };
  try {
    await runtime.launch();
    // A person's tab (1) is shown. Codex has no tab yet: reads fall back to the shown tab, acts are refused.
    assert.deepEqual(await as(codex, () => runtime.resolvePage(undefined, 'read')), { id: 1, from: 'active' });
    const refused = await rejectsWith(() => as(codex, () => runtime.resolvePage(undefined, 'write')), 'PAGE_REQUIRED');
    assert.deepEqual((refused.data.tabs as Array<{ id: number }>).map(tab => tab.id), [1]);
    // Reading the shown tab did not make it codex's: a write is still refused.
    await rejectsWith(() => as(codex, () => runtime.resolvePage(undefined, 'write')), 'PAGE_REQUIRED');
    // navigate with a url and no tab of its own: a new tab, codex's, and from then on its current tab.
    const opened = await as(codex, () => runtime.resolvePage(undefined, 'navigate', { url: 'https://a.test/' }));
    assert.deepEqual(opened, { id: 2, from: 'new-tab' });
    await pages[1].goto('https://a.test/');  // what navigateAction then does in the new tab
    await runtime.tabs('list');
    assert.deepEqual(await as(codex, () => runtime.resolvePage(undefined, 'write')), { id: 2, from: 'session' });
    assert.deepEqual(await as(codex, () => runtime.resolvePage('2', 'write')), { id: 2, from: 'explicit' });
    // Another session has no current tab of its own: it reads the shown tab (the newest, codex's), and may not act there.
    assert.deepEqual(await as(claude, () => runtime.resolvePage(undefined, 'read')), { id: 2, from: 'active' });
    await rejectsWith(() => as(claude, () => runtime.resolvePage(undefined, 'write')), 'PAGE_REQUIRED');
    // An unidentified caller has no current tab either (it keeps the old behaviour: pass page).
    await rejectsWith(() => as(anonymous, () => runtime.resolvePage(undefined, 'write')), 'PAGE_REQUIRED');
    await rejectsWith(() => as(codex, () => runtime.resolvePage(9, 'read')), 'PAGE_UNKNOWN');
    // "opened": the tab this session's last step opened (navigate's new tab counts); a session that opened none is told so.
    assert.deepEqual(await as(codex, () => runtime.resolvePage('opened', 'read')), { id: 2, from: 'opened' });
    await rejectsWith(() => as(claude, () => runtime.resolvePage('opened', 'read')), 'PAGE_REQUIRED');

    // The user closes codex's current tab: codex is told once, and a page-less call names it instead of moving on.
    runtime.noteClosing(2, { kind: 'user' });
    await pages[1].close();
    const notices = runtime.takeNotices(codex);
    assert.deepEqual(notices.map(notice => [notice.type, notice.page, notice.by]), [['tab_closed', 2, 'user']]);
    assert.deepEqual(runtime.takeNotices(codex), []);
    assert.deepEqual(runtime.takeNotices(claude), [], 'other sessions are not told about tabs they never used');
    const closed = await rejectsWith(() => as(codex, () => runtime.resolvePage(undefined, 'write')), 'PAGE_CLOSED');
    assert.match(closed.message, /^Unknown or closed page: 2\. Tab 2 was closed by the user \d+ s ago; it showed "Title of https:\/\/a\.test\/"/);
    assert.deepEqual(closed.data.closedBy, { kind: 'user' });
    assert.equal(closed.data.lastUrl, 'https://a.test/');
    // Told once: the next page-less read is not refused again.
    assert.deepEqual(await as(codex, () => runtime.resolvePage(undefined, 'read')), { id: 1, from: 'active' });
    await rejectsWith(() => as(codex, () => runtime.resolvePage(2, 'read')), 'PAGE_CLOSED');

    // A tab codex closes itself is not reported back to it.
    const own = await as(codex, () => runtime.tabs('new', undefined, 'https://b.test/')) as { id: number };
    await as(codex, () => runtime.tabs('close', own.id));
    assert.deepEqual(runtime.takeNotices(codex), []);
    assert.equal((await as(codex, () => runtime.resolvePage(undefined, 'read'))).from, 'active');
    await runtime.audit.flush();
    const ledger = readFileSync(join(directory, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
    assert.ok(ledger.some(event => event.action === 'tabs.closed' && event.pageId === 2 && event.detail.by === 'user' && event.actor.source === 'local-ui'));
    assert.equal(ledger.some(event => event.action === 'tabs.closed' && event.pageId === own.id), false, 'a close through tabs close is already tabs.close');
  } finally {
    await runtime.close();
    removeDir(directory);
  }
});
