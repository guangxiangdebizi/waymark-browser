import { loadConfig } from '../src/config.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrowserContext, Page } from 'playwright-core';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { runAs, type Actor } from '../src/audit/Actor.js';
import type { WaymarkError } from '../src/errors.js';
import type { AppConfig, PageSummary } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

// Issues #23 and #24 in the runtime: tabs bound to profiles, the profile asked of the shell for tabs it did not make,
// cookies per profile, and proxy failures that name the proxy.

class FakePage extends EventEmitter {
  closed = false;
  constructor(readonly target: string, private address = 'about:blank') { super(); }
  url() { return this.address; }
  async title() { return this.address; }
  isClosed() { return this.closed; }
  mainFrame() { return this; }
  isDetached() { return this.closed; }
  async bringToFront() {}
  async waitForTimeout() {}
  async evaluate() { return undefined; }
  context() { return { newCDPSession: async () => ({ send: async () => ({ targetInfo: { targetId: this.target } }), detach: async () => undefined }) }; }
  async goto(url: string) {
    if (url.includes('proxy-down')) throw new Error(`page.goto: net::ERR_PROXY_CONNECTION_FAILED at ${url}`);
    this.address = url;
  }
  async close() { if (this.closed) return; this.closed = true; this.emit('close'); }
}

const codex: Actor = { agent: 'codex', source: 'declared', session: 'c1', transport: 'mcp-http' };
const rejection = async (work: () => Promise<unknown>) => await work().then(() => assert.fail('resolved'), (failure: unknown) => failure as WaymarkError);

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'waymark-profile-tabs-'));
  const config = { ...loadConfig('desktop', { form: './config/electron.json', quiet: true }) };
  config.browser.engine = 'electron';
  config.browser.ambientMouse.enabled = false;
  config.audit.directory = directory;
  config.audit.captureScreenshots = false; // the fake pages here cannot take screenshots
  config.browser.settleMs = 0;
  config.profiles = { 'xhs-a': { label: 'XHS A' }, 'xhs-b': { proxy: 'http://127.0.0.1:7890' } };
  config.proxy = { default: 'direct', rules: [{ match: '*.t.me', server: 'http://127.0.0.1:7890' }] };
  let targets = 0;
  const pages: FakePage[] = [new FakePage('T0', 'https://start.test/')];
  // The shell's side: which profile each tab (DevTools target) is in, and each profile's cookies.
  const profileOfTarget = new Map<string, string>();
  const cookieCalls: Array<[string, string, unknown]> = [];
  const context = new EventEmitter() as EventEmitter & { pages: () => Page[]; newPage: () => Promise<Page>; cookies: () => Promise<unknown[]> };
  context.pages = () => pages as unknown as Page[];
  context.cookies = async () => [{ name: 'd', value: '1', domain: 'default.test', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }];
  const runtime = new BrowserRuntime(config, new AuditLog(directory), createLocalCapabilities(config), {
    context: context as unknown as BrowserContext, close: async () => undefined,
    profiles: {
      profileOf: async target => profileOfTarget.get(target),
      cookies: async (profile, op, arg) => { cookieCalls.push([profile, op, arg]); return op === 'get' ? [{ name: 'p', value: '2', domain: `${profile}.test`, path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }] : null; }
    }
  });
  runtime.setPageHooks({
    factory: async (_url, profile) => {
      const page = new FakePage(`T${++targets}`);
      profileOfTarget.set(page.target, profile ?? 'default');
      pages.push(page);
      context.emit('page', page);
      return page as unknown as Page;
    }
  });
  /** A tab opened by a page of a profile (window.open): the shell put it in the opener's profile. */
  const appear = (url: string, profile: string) => { const page = new FakePage(`T${++targets}`, url); profileOfTarget.set(page.target, profile); pages.push(page); context.emit('page', page); return page; };
  const done = async () => { await runtime.close(); removeDir(directory); };
  return { runtime, appear, cookieCalls, directory, done };
}

test('navigate with a profile opens its tab there, reuses it, and never moves a tab to another profile', async () => {
  const { runtime, appear, directory, done } = setup();
  try {
    await runtime.launch();
    const first = await runAs(codex, () => runtime.navigateAction(undefined, 'url', 'https://xhs.test/a', { profile: 'xhs-a' })) as { page: number; pageFrom?: string };
    assert.equal(first.page, 2);
    assert.equal(first.pageFrom, 'new-tab');
    const again = await runAs(codex, () => runtime.navigateAction(undefined, 'url', 'https://xhs.test/a2', { profile: 'xhs-a' })) as { page: number; pageFrom?: string };
    assert.equal(again.page, 2, 'the session\'s tab in that profile is used');
    const other = await runAs(codex, () => runtime.navigateAction(undefined, 'url', 'https://xhs.test/b', { profile: 'xhs-b' })) as { page: number; note?: string };
    assert.equal(other.page, 3);
    assert.match(String(other.note), /Tab 2 is in profile xhs-a; opened a tab in profile xhs-b instead/);
    const moved = await rejection(() => runAs(codex, () => runtime.navigateAction(2, 'url', 'https://xhs.test/b', { profile: 'xhs-b' })));
    assert.equal(moved.code, 'USAGE');
    assert.match(moved.message, /Tab 2 is in profile xhs-a, not xhs-b; a tab keeps its profile/);
    const unknown = await rejection(() => runAs(codex, () => runtime.tabs('new', undefined, 'https://x.test/', { profile: 'nope' })));
    assert.equal(unknown.code, 'USAGE');
    assert.deepEqual(unknown.data.profiles, ['default', 'xhs-a', 'xhs-b']);

    // A window.open of the xhs-a tab: the shell knows its profile, and the list says so.
    appear('https://xhs.test/popup', 'xhs-a');
    const listed = await runtime.tabs('list') as PageSummary[];
    assert.deepEqual(listed.map(tab => [tab.id, tab.profile]), [[1, undefined], [2, 'xhs-a'], [3, 'xhs-b'], [4, 'xhs-a']]);
    assert.deepEqual((await runtime.tabs('list', undefined, undefined, { profile: 'xhs-a' }) as PageSummary[]).map(tab => tab.id), [2, 4]);
    assert.deepEqual((await runtime.tabs('list', undefined, undefined, { profile: 'default' }) as PageSummary[]).map(tab => tab.id), [1]);

    const profiles = await runtime.profiles() as Array<{ name: string; tabs: number; proxy: string }>;
    assert.deepEqual(profiles.map(item => [item.name, item.tabs]), [['default', 1], ['xhs-a', 2], ['xhs-b', 1]]);
    assert.equal(profiles[2].proxy, 'http://127.0.0.1:7890');

    // The ledger says which profile a tab's steps ran in; default steps carry nothing new.
    await runtime.audit.flush();
    const ledger = readFileSync(join(directory, 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { pageId?: number; action: string; profile?: string });
    assert.ok(ledger.filter(event => event.pageId === 2 && event.action === 'navigate').every(event => event.profile === 'xhs-a'));
    assert.ok(ledger.filter(event => event.pageId === 1).every(event => event.profile === undefined));
  } finally { await done(); }
});

test('cookies of a named profile come from the shell; default stays on the DevTools context', async () => {
  const { runtime, cookieCalls, done } = setup();
  try {
    await runtime.launch();
    const fromDefault = await runtime.cookies('export') as { cookies: Array<{ domain: string }>; profile?: string };
    assert.deepEqual(fromDefault.cookies.map(cookie => cookie.domain), ['default.test']);
    assert.equal(fromDefault.profile, undefined);
    const fromA = await runtime.cookies('export', { profile: 'xhs-a' }) as { cookies: Array<{ domain: string }>; profile?: string };
    assert.deepEqual(fromA.cookies.map(cookie => cookie.domain), ['xhs-a.test']);
    assert.equal(fromA.profile, 'xhs-a');
    await runtime.cookies('import', { profile: 'xhs-b', cookies: [{ name: 'sid', value: 'v', domain: '.xhs.test' }] });
    // The import reads the jar back to check what the browser kept (#87).
    assert.deepEqual(cookieCalls.map(([profile, op]) => `${profile} ${op}`), ['xhs-a get', 'xhs-b set', 'xhs-b get']);
  } finally { await done(); }
});

test('a load the proxy refused names the proxy, the setting that chose it and the profile (#23)', async () => {
  const { runtime, done } = setup();
  try {
    await runtime.launch();
    const failure = await rejection(() => runAs(codex, () => runtime.tabs('new', undefined, 'https://proxy-down.t.me/', { profile: 'xhs-a' })));
    assert.equal(failure.code, 'NAVIGATION_FAILED');
    assert.equal(failure.data.page, 2);
    assert.equal(failure.data.profile, 'xhs-a');
    assert.equal(failure.data.proxy, 'http://127.0.0.1:7890');
    assert.equal(failure.data.via, 'proxy.rules[0]');
    assert.match(String(failure.data.hint), /The proxy failed, not necessarily the site/);
    const viaProfile = await rejection(() => runAs(codex, () => runtime.navigateAction(undefined, 'url', 'https://proxy-down.example/', { profile: 'xhs-b' })));
    assert.equal(viaProfile.data.via, 'profile proxy');
  } finally { await done(); }
});
