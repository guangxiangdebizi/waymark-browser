import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

// Issue #14: tabs the runtime factory did not make, and closes that did not happen.

class FakePage extends EventEmitter {
  closed = false;
  constructor(readonly target: string, private address = 'about:blank') { super(); }
  url() { return this.address; }
  async title() { return this.address; }
  isClosed() { return this.closed; }
  async bringToFront() {}
  async goto(url: string) { this.address = url; }
  async close() { if (this.closed) return; this.closed = true; this.emit('close'); }
}

const codex: Actor = { agent: 'codex', source: 'declared', session: 'c1', transport: 'mcp-http' };

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'waymark-tab-close-'));
  const config = JSON.parse(readFileSync('config/electron.json', 'utf8')) as AppConfig;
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
  const done = async () => { await runtime.close(); rmSync(directory, { recursive: true, force: true }); };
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
      // Like electron-main.ts close(): the tab goes a moment after the call returns.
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
