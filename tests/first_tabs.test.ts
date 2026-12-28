import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import { ExternalEnginePool, type ActiveInstance } from '../src/browser/engine/ExternalEngines.js';
import { openHome } from '../src/app/boot.js';
import { loadConfig } from '../src/config.js';

const pageAt = (url: string) => Object.assign(new EventEmitter(), { isClosed: () => false, url: () => url, evaluate: async () => { await new Promise(resolve => setTimeout(resolve, 5)); return 1; } }) as unknown as Page;

test('tabs opened at the same moment in a browser that starts for them are different pages', async () => {
  const config = { ...loadConfig('server', { quiet: true }), profiles: { shop: { engine: 'chrome' as const } } };
  const pages = [pageAt('about:blank')], browser = Object.assign(new EventEmitter(), { isConnected: () => true }) as unknown as Browser;
  const context = Object.assign(new EventEmitter(), { pages: () => pages, browser: () => browser, newPage: async () => { const page = pageAt('about:blank'); pages.push(page); return page; } }) as unknown as BrowserContext;
  const pool = new ExternalEnginePool(config, async () => 0, undefined, {}, {
    launchInstance: async (profile, engine) => ({ engine, profile, browser, context, usedInitialBlank: false, close: async () => undefined }) satisfies ActiveInstance
  });
  const opened = await Promise.all([1, 2, 3].map(() => pool.openPage('shop', 'chrome', () => undefined)));
  assert.equal(new Set(opened).size, 3);
  assert.ok(opened.includes(pages[0]), 'the blank start page is used once, not left over');
});

test('the window starts with the start page, also when tabs of the last run wait for their next use', async () => {
  const home = 'http://127.0.0.1:9599/home', server = { host: '127.0.0.1', port: 9599 };
  const start = async (listed: Array<{ id: number; url: string; openedBy?: object }>, live: number) => {
    const did: string[] = [];
    await openHome({
      tabs: async (action: string, _page?: number, url?: string) => { if (action === 'list') return listed; did.push(`${action} ${url}`); return { id: 9 }; },
      navigateAction: async (id: number, _action: string, url?: string) => { did.push(`navigate ${id} ${url}`); },
      getPage: async () => pageAt(home), pageCount: () => live
    } as never, { server }, async () => 5, { setOwner: async (id, owner) => { did.push(`${id} is the ${owner}'s`); } });
    return did;
  };
  const kept = { id: 2, url: 'https://shop.test/', openedBy: { agent: 'codex' } };
  assert.deepEqual(await start([{ id: 1, url: 'about:blank#waymark-ui-1' }, kept], 1), [`navigate 1 ${home}`, "5 is the user's"]);
  assert.deepEqual(await start([kept], 0), [`new ${home}`, "5 is the user's"], 'nothing of the last run is loaded, so the window would be empty');
  assert.deepEqual(await start([kept], 1), [], 'an agent was faster and its tab is there');
  assert.deepEqual(await start([{ id: 3, url: home }], 1), []);
});
