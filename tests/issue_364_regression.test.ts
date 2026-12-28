import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../src/config.js';

// Reddit's page of 2026-12-26 for a visitor it wants to look at: status 200, a sentence, and a reCAPTCHA whose frame is
// there long before the script inside it has drawn the box to tick.
const asks = `<!doctype html><title>Reddit - Prove your humanity</title><h1>Prove your humanity</h1>
  <p>We’re committed to safety and security. But not for bots. Complete the challenge below and let us know you’re a real person.</p>
  <form method="POST" action="/r/popular/?captcha=1"><div class="g-recaptcha" data-sitekey="k"><div style="width:304px;height:78px"><div>
  <iframe title="reCAPTCHA" width="304" height="78" src="/recaptcha/api2/anchor"></iframe></div>
  <textarea name="g-recaptcha-response" style="display:none"></textarea></div></div></form>`;
const drawnLate = (what: string) => `<!doctype html><title>reCAPTCHA</title><script>setTimeout(() => { document.body.innerHTML = ${JSON.stringify(what)}; }, 1500);</script><body></body>`;
const box = '<span role="checkbox" aria-checked="false" tabindex="0" style="display:inline-block;width:28px;height:28px"></span> <label>I\'m not a robot</label>';
const badge = 'protected by <b>reCAPTCHA</b> <a href="https://www.google.com/policies/privacy/">Privacy</a>';

test('#364 a captcha whose frame draws itself late is seen, and the badge of an unseen one is none', { timeout: 90_000 }, async t => {
  const pages: Record<string, string> = { '/r/popular/': asks, '/recaptcha/api2/anchor': drawnLate(box), '/form': asks.replace('api2/anchor', 'api2/badge'), '/recaptcha/api2/badge': drawnLate(badge) };
  const site = createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', connection: 'close' }).end(pages[req.url!] ?? ''); });
  await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
  t.after(() => { site.closeAllConnections(); site.close(); });
  const root = mkdtempSync(join(tmpdir(), 'wm-364-')), config = loadConfig('server', { quiet: true });
  Object.assign(config.browser, { headless: true, userDataDir: join(root, 'profile'), settleMs: 60, restoreWorkspace: false });
  Object.assign(config.audit, { directory: join(root, 'audit'), captureScreenshots: false });
  Object.assign(config.challenge, { ocrPrewarm: 'off', maxOcrAttempts: 0, maxAiAttempts: 0 });
  const caps = await createCapabilities(config), runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), caps);
  t.after(async () => { await runtime.close(); await caps.close(); });
  const broker = new ChallengeBroker(runtime, config, caps), base = `http://127.0.0.1:${(site.address() as { port: number }).port}`;
  const { id } = await runtime.tabs('new', undefined, `${base}/r/popular/`) as { id: number };
  const looks = async (times: number) => { const seen: Array<string | undefined> = []; for (let i = 0; i < times; i++) { seen.push((await broker.recheck(id))?.kind); await new Promise(done => setTimeout(done, 400)); } return seen; };
  const seen = await looks(8);
  assert.equal(seen[0], undefined, 'nothing is there to work yet');
  assert.equal(seen.at(-1), 'interactive');
  assert.equal((await runtime.read(id)).outcome, 'challenge');

  await broker.command('cancel', broker.list()[0].id);
  await runtime.navigateAction(id, 'url', `${base}/form`);
  assert.deepEqual([...new Set(await looks(8))], [undefined]);
  assert.equal(broker.list().length, 1);
});
