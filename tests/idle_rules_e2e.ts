import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { SAFE_POINT } from '../src/browser/IdleController.js';
import { removeDir } from './fixtures/removeDir.js';

// Issue #8, secondary: an idle "click on page background" opened an SPA search card. The safe-point rule must refuse
// every part of a card (padding, image, title), while plain background and plain text stay clickable.
const fixture = createServer((req, res) => {
  if (req.url === '/') { res.setHeader('content-type', 'text/html; charset=utf-8'); return res.end(readFileSync(resolve('tests/fixtures/idle-cards.html'))); }
  res.statusCode = 404; res.end();
});
await new Promise<void>(r => fixture.listen(0, '127.0.0.1', r));
const { port } = fixture.address() as { port: number };
const candidates = [process.env.WAYMARK_CHROME, '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter(Boolean) as string[];
const { existsSync } = await import('node:fs');
const executablePath = candidates.find(path => existsSync(path));
if (!executablePath) throw new Error('No Chrome found; set WAYMARK_CHROME');
const profile = mkdtempSync(join(tmpdir(), 'waymark-idle-rules-'));
const browser = await chromium.launchPersistentContext(profile, { executablePath, headless: true, viewport: { width: 1280, height: 900 } });
try {
  const page = browser.pages()[0] ?? await browser.newPage();
  await page.goto(`http://127.0.0.1:${port}/`);
  const safe = (x: number, y: number) => page.evaluate(`${SAFE_POINT}(${x}, ${y})`) as Promise<boolean>;
  const box = async (selector: string) => (await page.locator(selector).boundingBox())!;
  const at = async (selector: string, where: 'padding' | 'center' | 'text') => {
    const b = await box(selector);
    return where === 'padding' ? { x: b.x + 6, y: b.y + b.height - 6 } : where === 'center' ? { x: b.x + b.width / 2, y: b.y + b.height / 2 } : { x: b.x + 25, y: b.y + 30 };
  };
  const refused: Array<[string, string, 'padding' | 'center' | 'text']> = [
    ['card padding', '#card', 'padding'], ['card image', '#card img', 'center'], ['card title', '#card .title', 'center'],
    ['image-only card padding', '#bare', 'padding'], ['image-only card text', '#bare div', 'center'],
    ['pointer-cursor card', '#pointer', 'center'], ['data-href card', '#datahref', 'center'], ['feed item', '#feeditem', 'center']
  ];
  for (const [what, selector, where] of refused) {
    const point = await at(selector, where);
    assert.equal(await safe(point.x, point.y), false, `${what} at ${JSON.stringify(point)} counted as background`);
  }
  for (const [what, selector] of [['empty area', '#blank'], ['plain paragraph', '#para']] as const) {
    const point = await at(selector, 'center');
    assert.equal(await safe(point.x, point.y), true, `${what} refused`);
  }
  // Known limit: a text-only box whose only sign of being clickable is a JS listener cannot be told from text.
  const limit = await at('#textonly', 'center');
  const textOnly = await safe(limit.x, limit.y);
  // Clicking every refused point through the real mouse would open a card; the rule keeps idle clicks off them.
  for (const [, selector, where] of refused) { const point = await at(selector, where); if (await safe(point.x, point.y)) await page.mouse.click(point.x, point.y); }
  assert.equal(new URL(page.url()).pathname, '/');
  console.log(`IDLE RULES E2E PASS: ${refused.length} card points refused, background and plain text allowed (text-only listener card: ${textOnly ? 'not detectable, documented limit' : 'refused'})`);
} finally {
  await browser.close();
  fixture.close();
  removeDir(profile);
}
