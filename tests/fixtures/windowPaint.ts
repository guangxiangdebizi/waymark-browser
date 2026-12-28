import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';
import { sleep, type startElectronApp } from './electronApp.js';

type App = Awaited<ReturnType<typeof startElectronApp>>;
let tabs = 0;
/** A tab of the person, where no agent works and nothing moves: is it painted, and can it be photographed? */
export async function paintAtRest(app: App, site: { url: string }): Promise<Record<string, boolean>> {
  const url = `${site.url}/next?${++tabs}`, within = (work: Promise<unknown>) => Promise.race([work.then(() => true, () => false), sleep(8000).then(() => false)]);
  await (await app.shell()).evaluate(address => (window as any).agentShell.newTab(address), url);
  const page: Page = await app.page(address => address === url), devtools = await page.context().newCDPSession(page);
  await page.locator('p').waitFor();
  await sleep(700);
  const { id } = (Object.values(await app.call('tabs', { action: 'list' })).flat() as Array<{ id: number; url: string }>).find(tab => tab?.url === url)!;
  return {
    painted: await page.evaluate(() => performance.getEntriesByType('paint').length > 0), picture: await within(devtools.send('Page.captureScreenshot', { format: 'jpeg', quality: 80 })),
    element: await within(page.locator('p').screenshot()), live: await within(fetch(`${app.base}/api/copilot/${id}/frame`).then(answer => { assert.equal(answer.status, 200); }))
  };
}
export const FINE = { painted: true, picture: true, element: true, live: true };
