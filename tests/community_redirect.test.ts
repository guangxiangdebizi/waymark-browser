import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../src/config.js';
import type { AppConfig } from '../src/types.js';

// Use real browser navigation and the site's route shape without contacting the site.
test('typed read follows canonical community casing without accepting other community identities', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-community-'));
  const loaded = loadConfig('server', { quiet: true });
  const config = { ...loaded, browser: { ...loaded.browser, ambientMouse: { ...loaded.browser.ambientMouse, enabled: false } }, audit: { ...loaded.audit }, challenge: { ...loaded.challenge, ocrPrewarm: 'off', maxOcrAttempts: 0 } } as AppConfig;
  Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), settleMs: 60, restoreWorkspace: false, showAgentPointer: false });
  Object.assign(config.audit, { directory: join(dir, 'audit'), captureScreenshots: false });
  const capabilities = await createCapabilities(config);
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities);
  new ChallengeBroker(runtime, config, capabilities);
  const agent: Actor = { agent: 'reader', session: 'read-1', source: 'declared', transport: 'mcp-http', isolation: 'shared-stateless' };
  try {
    await runAs(agent, async () => {
      const { id } = await runtime.tabs('new', undefined, 'about:blank') as { id: number };
      const page = await runtime.getPage(id);
      const base = 'https://www.reddit.com/r/';
      const requestedUrl = base + 'indiegaming/';
      const canonical = base + 'IndieGaming/';
      await page.route('**/*', route => {
        return route.fulfill({ contentType: 'text/html', body: `<!doctype html><title>Community discussion</title>
          <link rel="canonical" href="${canonical}"><main><h1>IndieGaming</h1>
          <p>${'Discussion of tools, techniques and upcoming releases. '.repeat(24)}</p></main>` });
      });
      await page.context().setOffline(true);
      await page.goto(requestedUrl);
      await page.evaluate(url => history.replaceState(null, "", url), canonical + "?js_challenge=1");
      assert.equal(page.url(), canonical + '?js_challenge=1');
      const read = await runtime.read(id, undefined, 'text', { requestedUrl });
      assert.equal(read.outcome, 'content');
      assert.match(read.text, /IndieGaming/);
      const different = await runtime.read(id, undefined, 'text', { requestedUrl: base + 'anothercommunity/' });
      assert.equal(different.outcome, 'identity_mismatch');
    });
  } finally {
    await runtime.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  }
});
