import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const base = process.env.WAYMARK_URL;
const profile = process.env.WAYMARK_TEST_PROFILE;
assert(base && profile && new URL(base).port !== '9510');
const hints = 'Sec-CH-UA-Full-Version-List, Sec-CH-UA-Platform-Version';
const http = createServer((req, res) => {
  res.setHeader('Accept-CH', hints);
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(req.headers));
});
await new Promise<void>(done => http.listen(0, '127.0.0.1', done));
const url = `http://127.0.0.1:${(http.address() as { port: number }).port}/`;
const [port] = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split(/\r?\n/);
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
try {
  const context = browser.contexts()[0];
  const shell = context.pages().find(page => page.url().includes('agent-shell=1'));
  assert(shell);
  const tab = context.waitForEvent('page');
  await shell.evaluate(url => (window as any).agentShell.newTab(url), url);
  const page = await tab;
  await page.waitForURL(url);
  const navigationHeaders = JSON.parse(await page.locator('body').innerText());
  const values = await page.evaluate(async () => {
    const uaData = (navigator as any).userAgentData;
    return { ua: navigator.userAgent, hints: uaData?.toJSON(), high: await uaData?.getHighEntropyValues(['fullVersionList', 'platformVersion']), headers: await fetch('/again').then(r => r.json()) };
  });
  const cdp = await browser.newBrowserCDPSession();
  const version = await cdp.send('Browser.getVersion');
  assert.match(values.ua, /^Mozilla\/5\.0 .+ Chrome\/\d+(?:\.\d+){3} Safari\/\d+\.\d+$/);
  assert.equal(navigationHeaders['user-agent'], values.ua);
  assert.equal(values.headers['user-agent'], values.ua);
  const major = values.ua.match(/\bChrome\/(\d+)/)![1];
  assert.equal(version.product.split('/')[1].split('.')[0], major, version.product);
  // As in Chrome itself, the string names the major version only; the full one is in the client hints (#144).
  assert(values.ua.includes(`Chrome/${major}.0.0.0 `), values.ua);
  const brand = values.hints.brands.find((entry: { brand: string }) => entry.brand === 'Chromium');
  assert.equal(brand?.version, major, JSON.stringify(values));
  assert(values.headers['sec-ch-ua'].includes(`"Chromium";v="${major}"`));
  const full = values.high.fullVersionList.find((entry: { brand: string }) => entry.brand === 'Chromium');
  assert.equal(full?.version, version.product.split('/')[1]);
  const versionHeader = values.headers['sec-ch-ua-full-version-list'];
  if (versionHeader !== undefined) assert(versionHeader.includes(`"Chromium";v="${full.version}"`));
  assert.equal(values.headers['sec-ch-ua-platform'], JSON.stringify(values.hints.platform));
  assert(!/Electron|Waymark/i.test(JSON.stringify(values.hints)));
  console.log('USER AGENT E2E PASS: navigator, request UA, and native Chromium client hints agree');
} finally {
  await browser.close();
  http.closeAllConnections();
  await new Promise<void>(done => http.close(() => done()));
}
