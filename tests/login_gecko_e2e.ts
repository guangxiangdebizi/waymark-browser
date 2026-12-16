import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { ExternalEnginePool, findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { inspectLoginForm } from '../src/browser/login/form.js';

const name = process.argv[2] || 'firefox';
if (name !== 'firefox') throw new Error('Expected firefox');
const executablePath = findEngineExecutable(name);
if (!executablePath) throw new Error(name + ' missing; cannot count a different program as ' + name);
const root = mkdtempSync(join(tmpdir(), 'wm-login-gecko-'));
const form = join(root, 'config.json');
writeFileSync(form, JSON.stringify({
  settingsFile: join(root, 'settings.json'), profiles: { test: { engine: name, proxy: 'direct' } },
  browser: { userDataDir: join(root, 'profile'), executablePath, headless: true },
  audit: { directory: join(root, 'audit') }
}));
const config = loadConfig('desktop', { form, local: join(root, 'none.json'), quiet: true });
const pool = new ExternalEnginePool(config);
try {
  const url = 'https://login.invalid/start';
  assert.equal(pool.chooseExternal('test', url, true), name);
  const page = await pool.openPage('test', name, () => {});
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body:
    '<form method="post" action="/session"><input name="account"><input type="password" name="pw">' +
    '<button>Sign in</button></form><button onclick="document.title=123">Guest</button>' }));
  await page.goto(url);
  assert.equal(pool.profileOfContext(page.context()), 'test');
  assert.equal(pool.engineOf(page), name);
  assert.equal((await page.evaluate(inspectLoginForm))?.action, 'https://login.invalid/session');
  assert.equal(pool.loginBinding(page), undefined, 'no isolated inspection port; no grant');
  await page.getByRole('button', { name: 'Guest' }).click();
  assert.equal(await page.title(), '123');
  console.log(name, page.context().browser()?.version(), 'PASS: external profile, form shape, guest click, no credential grant');
} finally { await pool.closeAll(); }
