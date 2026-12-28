import { loadConfig } from '../src/config.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrowserContext, Page } from 'playwright-core';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { shellTabs } from '../src/app/shellTabs.js';
import { setShellTargetResolver } from '../src/browser/TabEvents.js';
import type { WaymarkError } from '../src/errors.js';
import type { AppConfig, PageSummary } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

// Issues #14 and #15: tabs the runtime factory did not make, closes that did not happen, new tabs that fail to load,
// and the Chrome the runtime launches.

class FakePage extends EventEmitter {
  closed = false;
  constructor(readonly target: string, private address = 'about:blank') { super(); }
  url() { return this.address; }
  async title() { return this.address; }
  isClosed() { return this.closed; }
  async bringToFront() {}
  async goto(url: string) {
    if (url.includes('bad-record-mac')) throw new Error(`page.goto: net::ERR_SSL_BAD_RECORD_MAC_ALERT at ${url}\nCall log:\n  - navigating to "${url}"`);
    if (url.includes('slow')) throw Object.assign(new Error(`page.goto: Timeout 30000ms exceeded.\nCall log:\n  - navigating to "${url}"`), { name: 'TimeoutError' });
    this.address = url;
  }
  async close() { if (this.closed) return; this.closed = true; this.emit('close'); }
}

const codex: Actor = { agent: 'codex', source: 'declared', session: 'c1', transport: 'mcp-http' };

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'waymark-tab-close-'));
  const config = loadConfig('desktop', { form: './config/electron.json', quiet: true });
  config.browser.engine = 'electron';
  config.browser.ambientMouse.enabled = false;
  config.audit.directory = directory;
  let targets = 0;
  const pages: FakePage[] = [new FakePage('T0', 'https://start.test/')];
  const context = new EventEmitter() as EventEmitter & { pages: () => Page[]; newPage: () => Promise<Page> };
  context.pages = () => pages as unknown as Page[];
  context.newPage = async () => { const page = new FakePage(`T${++targets}`); pages.push(page); context.emit('page', page); return page as unknown as Page; };
  /** A tab the page or the user opened (target=_blank, window.open, the new-tab button): it just appears. */
  const appear = (url: string) => { const page = new FakePage(`T${++targets}`, url); pages.push(page); context.emit('page', page); return page; };
  const runtime = new BrowserRuntime(config, new AuditLog(directory), createLocalCapabilities(config), { context: context as unknown as BrowserContext, close: async () => undefined });
  runtime.tabCloseWaitMs = 200;
  const listed = async () => (await runtime.tabs('list') as PageSummary[]).map(tab => tab.id);
  const done = async () => { await runtime.close(); removeDir(directory); };
  return { runtime, pages, context, appear, listed, done };
}

const rejection = async (work: () => Promise<unknown>) => await work().then(() => assert.fail('resolved'), (failure: unknown) => failure as WaymarkError);

/** The desktop shell: native tabs by webContents id, found by DevTools target id like webContents.fromDevToolsTargetId. */
function fakeShell(pages: FakePage[]) {
  const ids = new Map<string, number>();
  const calls: string[] = [];
  const idOf = (target: string) => { if (!ids.has(target)) ids.set(target, 100 + ids.size); return ids.get(target)!; };
  const byId = (id: number) => pages.find(page => ids.get(page.target) === id && !page.closed);
  const lookups: string[] = [];
  return {
    calls, lookups, idOf,
    bridge: {
      activate: async (id: number) => { calls.push(`activate ${id}`); },
      // Like desktopMain.ts close(): the tab goes a moment after the call returns.
      close: async (id: number) => { calls.push(`close ${id}`); const page = byId(id); if (page) setTimeout(() => void page.close(), 20); },
      tabOf: async (target: string) => { lookups.push(target); return pages.some(page => page.target === target && !page.closed) ? idOf(target) : undefined; }
    }
  };
}

test('tabs the factory did not make are closed and activated in the shell, found by DevTools target id (#14)', async () => {
  const { runtime, pages, appear, listed, done } = setup();
  const shell = fakeShell(pages);
  const native = shellTabs(async page => (page as unknown as FakePage).target, shell.bridge);
  runtime.setPageHooks({ activate: page => native.activate(page), close: page => native.close(page) });
  try {
    await runtime.launch();
    const popup = appear('https://x.test/target-blank');
    const userTab = appear('https://x.test/typed-in-the-address-bar');
    assert.deepEqual(await listed(), [1, 2, 3]);

    await runAs(codex, () => runtime.tabs('active', 3));
    assert.deepEqual(shell.calls, [`activate ${shell.idOf(userTab.target)}`]);

    assert.deepEqual(await runAs(codex, () => runtime.tabs('close', 2)), { closed: 2 });
    assert.deepEqual(shell.calls.at(-1), `close ${shell.idOf(popup.target)}`);
    assert.equal(popup.closed, true, 'the native tab is really closed');
    assert.deepEqual(await listed(), [1, 3]);

    // The lookup is made once per tab, then remembered.
    await runAs(codex, () => runtime.tabs('active', 3));
    assert.equal(shell.lookups.filter(target => target === userTab.target).length, 1);
  } finally { await done(); }
});

test('remembered factory tabs skip the lookup; without tabOf the in-process resolver (TabEvents) is asked', async () => {
  const pages = [new FakePage('A'), new FakePage('B')];
  const shell = fakeShell(pages);
  const native = shellTabs(async page => (page as unknown as FakePage).target, { activate: shell.bridge.activate, close: shell.bridge.close });
  native.remember('A', 7);
  setShellTargetResolver(target => target === 'B' ? 8 : undefined);
  try {
    assert.equal(await native.of(pages[0] as unknown as Page), 7);
    assert.equal(await native.of(pages[1] as unknown as Page), 8);
    await native.activate(pages[1] as unknown as Page);
    assert.deepEqual(shell.calls, ['activate 8']);
  } finally { setShellTargetResolver(undefined); }
});

test('a tab the shell cannot name is closed through its own target; activating it is an error, not a silent success', async () => {
  const page = new FakePage('gone');
  const calls: string[] = [];
  const native = shellTabs(async () => 'gone', { activate: async id => { calls.push(`activate ${id}`); }, close: async id => { calls.push(`close ${id}`); }, tabOf: async () => undefined });
  const failure = await rejection(() => native.activate(page as unknown as Page));
  assert.equal(failure.code, 'PAGE_CLOSED');
  await native.close(page as unknown as Page);
  assert.equal(page.closed, true);
  assert.deepEqual(calls, []);
});

test('tabs close that did not close the tab fails and keeps the tab listed and usable (#14)', async () => {
  const { runtime, appear, listed, done } = setup();
  // The old hook: no native id, so nothing happened and no error was raised.
  runtime.setPageHooks({ close: async () => undefined });
  try {
    await runtime.launch();
    appear('https://x.test/window-open');
    const failure = await rejection(() => runAs(codex, () => runtime.tabs('close', 2)));
    assert.equal(failure.code, 'TIMEOUT');
    assert.equal(failure.data.page, 2);
    assert.match(failure.message, /Tab 2 did not close/);
    assert.deepEqual(await listed(), [1, 2], 'the tab is still listed');
    await assert.doesNotReject(() => runAs(codex, () => runtime.resolvePage(2, 'write')));
  } finally { await done(); }
});

test('a new tab whose page fails to load stays open, belongs to its caller, and the error names it (#15)', async () => {
  const { runtime, pages, listed, done } = setup();
  try {
    await runtime.launch();
    const failure = await rejection(() => runAs(codex, () => runtime.tabs('new', undefined, 'https://bad-record-mac.test/')));
    assert.equal(failure.code, 'NAVIGATION_FAILED');
    assert.equal(failure.data.page, 2);
    assert.match(failure.message, /^New tab 2 could not load the address \(page\.goto: net::ERR_SSL_BAD_RECORD_MAC_ALERT at https:\/\/bad-record-mac\.test\/\)/);
    assert.doesNotMatch(failure.message, /Call log/);
    assert.match(String(failure.data.hint), /tabs \{"action": "close", "page": 2\}.*waymark close 2/);
    assert.deepEqual(await listed(), [1, 2], 'the tab with the error page is kept');
    assert.equal(pages[1].closed, false);
    const tabs = await runtime.tabs('list') as PageSummary[];
    assert.equal(tabs.find(tab => tab.id === 2)?.openedBy?.agent, 'codex');
    // It is the caller's current tab: a page-less step goes there, and it can be closed by its id.
    assert.deepEqual(await runAs(codex, () => runtime.resolvePage(undefined, 'write')), { id: 2, from: 'session' });
    await runAs(codex, () => runtime.tabs('close', 2));
    assert.deepEqual(await listed(), [1]);

    const slow = await rejection(() => runAs(codex, () => runtime.tabs('new', undefined, 'https://slow.test/')));
    assert.equal(slow.code, 'TIMEOUT');
    assert.equal(slow.data.page, 3);
  } finally { await done(); }
});

test('executablePath "auto" takes the Chrome named in WAYMARK_CHROME first (#15)', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'waymark-chrome-'));
  const config = loadConfig('desktop', { form: './config/electron.json', quiet: true });
  config.browser.engine = 'electron';
  config.browser.ambientMouse.enabled = false;
  config.browser.executablePath = 'auto';
  const runtime = new BrowserRuntime(config, new AuditLog(directory), createLocalCapabilities(config));
  const resolve = () => (runtime as unknown as { resolveExecutable(): string }).resolveExecutable();
  const before = process.env.WAYMARK_CHROME;
  const chrome = join(directory, 'my-chrome');
  writeFileSync(chrome, '');
  try {
    process.env.WAYMARK_CHROME = chrome;
    assert.equal(resolve(), chrome);
    process.env.WAYMARK_CHROME = join(directory, 'missing-chrome');
    assert.throws(resolve, /WAYMARK_CHROME names .*missing-chrome, which does not exist/);
    // A path in the config still wins over the variable.
    config.browser.executablePath = chrome;
    assert.equal(resolve(), chrome);
  } finally {
    if (before === undefined) delete process.env.WAYMARK_CHROME; else process.env.WAYMARK_CHROME = before;
    await runtime.close();
    removeDir(directory);
  }
});
