import type { TestContext } from 'node:test';
import type { Browser, BrowserContextOptions, Page } from 'playwright-core';
import { consoleHtml } from '../../src/web/console.js';
import { consoleLoad, serveConsole, type ConsoleLoad } from './consoleLoad.js';

/** The stream of events, played by the test: `tell(type, data)` in the page. */
const STREAM = `globalThis.streams = [];
  globalThis.EventSource = class {
    constructor() { this.on = {}; streams.push(this); setTimeout(() => this.onopen?.(), 5); }
    addEventListener(type, heard) { (this.on[type] ??= []).push(heard); }
    close() { this.closed = true; }
  };
  globalThis.tell = (type, data) => { for (const stream of streams) if (!stream.closed) for (const heard of stream.on[type] ?? []) heard({ data: JSON.stringify(data) }); };`;
export const PHONE: BrowserContextOptions = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };

/** The real console on made-up answers (consoleLoad.ts), with its stream in the hands of the test. */
export async function liveConsole(t: TestContext, browser: Browser, hash: string, { form = { viewport: { width: 1440, height: 900 } }, change, timezone, language = 'en' }: { form?: BrowserContextOptions; change?: (load: ConsoleLoad, page: Page, served: Awaited<ReturnType<typeof serveConsole>>) => unknown; timezone?: () => string | undefined; language?: string } = {}) {
  const load = consoleLoad(1), context = await browser.newContext({ locale: language, ...form }), page = await context.newPage(), errors: string[] = [];
  t.after(() => context.close());
  page.setDefaultTimeout(10_000);
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(STREAM);
  await page.addInitScript('globalThis.__name = value => value');
  const served = await serveConsole(page, load, language);
  if (timezone) await page.route('**/home', route => route.fulfill({ contentType: 'text/html', body: consoleHtml(language, { timezone: timezone() }) }));
  await change?.(load, page, served);
  await page.goto(`http://waymark.test/home#/${hash}`);
  await page.waitForFunction(`document.querySelector('#view')?.children.length && !document.querySelector('#view .skeleton')`);
  const tell = (type: string, data: unknown = {}) => page.evaluate(`tell(${JSON.stringify(type)}, ${JSON.stringify(data)})`);
  return { page, load, served, tell, errors, go: (to: string) => page.evaluate(`location.hash = '#/${to}'`) };
}
