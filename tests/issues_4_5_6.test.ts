import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { InputMutex } from '../src/browser/InputMutex.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { settleAfterAct } from '../src/browser/actions/settle.js';
import { findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { evalInRefWorld, refLocator } from '../src/browser/perception/refWorld.js';
import { captureScript } from '../src/browser/perception/captureScript.js';
import { comboboxSelect } from '../src/browser/actions/comboboxSelect.js';
import { ChallengeBroker, FACTS, challengePage, worthChecking, type PageFacts } from '../src/challenge/ChallengeBroker.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { loadConfig } from '../src/config.js';
import { removeDir } from './fixtures/removeDir.js';

function startHtmlServer(routes: Record<string, string>) {
  const server = http.createServer((req, res) => {
    const html = routes[req.url || '/'] ?? '<html><body>Not found</body></html>';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'connection': 'close' });
    res.end(html);
  });
  return new Promise<{ url: string; close: () => Promise<void> }>(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({ url: `http://127.0.0.1:${addr.port}`, close: () => new Promise(r => { server.closeAllConnections(); server.close(() => r()); }) });
    });
  });
}

const chromeExe = () => resolveBrowserExecutable('auto');

test('Issue #4: language-agnostic structural OTP forms never trigger CAPTCHA / HUMAN_TAKEOVER across 8 languages', async () => {
  const otpCases = [
    { lang: 'zh-x', html: '<html><title>登录 X</title><body><p>我们向你发送了验证码，请在下方输入。</p><input name="text" placeholder="验证码"></body></html>' },
    { lang: 'zh-fb', html: '<html><title>Facebook</title><body><p>输入验证码</p><input id="approvals_code" inputmode="numeric" maxlength="6"></body></html>' },
    { lang: 'en', html: '<html><title>Sign in</title><body><p>We sent a 6-digit code to your email.</p><input autocomplete="one-time-code"></body></html>' },
    { lang: 'ja', html: '<html><title>本人確認</title><body><p>認証コードをお送りしました。</p><input inputmode="numeric" maxlength="6" placeholder="確認コード"></body></html>' },
    { lang: 'ko', html: '<html><title>인증</title><body><p>인증번호를 입력하세요.</p><input type="tel" maxlength="6" placeholder="인증번호"></body></html>' },
    { lang: 'es', html: '<html><title>Verificación</title><body><p>Te enviamos un código de verificación.</p><input name="otp_code" maxlength="6"></body></html>' },
    { lang: 'fr', html: '<html><title>Vérification</title><body><p>Entrez le code reçu par SMS.</p><input maxlength="1"><input maxlength="1"><input maxlength="1"><input maxlength="1"></body></html>' },
    { lang: 'ru', html: '<html><title>Подтверждение</title><body><p>Мы отправили вам код подтверждения.</p><input name="code" inputmode="numeric"></body></html>' },
    { lang: 'ar', html: '<html><title>تحقق</title><body><p>أدخل رمز التحقق المرسل إليك</p><input type="number" maxlength="6"></body></html>' },
    { lang: 'captcha-graphic', isChallenge: true, html: '<html><title>注册</title><body><form><p>请输入图形验证码</p><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width="120" height="40" alt="captcha" id="captchaImg"><input name="captcha" placeholder="验证码"></form></body></html>' },
    { lang: 'turnstile', isChallenge: true, html: '<html><title>Security check</title><body><div class="cf-turnstile"></div></body></html>' },
  ];
  const srv = await startHtmlServer(Object.fromEntries(otpCases.map(c => ['/' + c.lang, c.html])));
  const browser = await chromium.launch({ executablePath: chromeExe(), headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    for (const c of otpCases) {
      await page.goto(`${srv.url}/${c.lang}`, { waitUntil: 'domcontentloaded' });
      const facts = await page.evaluate(FACTS) as PageFacts;
      if (c.isChallenge) {
        assert.equal(challengePage(facts), true, `${c.lang} should be detected as challenge`);
        assert.equal(worthChecking(facts), true, `${c.lang} should trigger detection`);
      } else {
        assert.equal(facts.otpForm, true, `${c.lang} should be structurally classified as otpForm`);
        assert.equal(challengePage(facts), false, `${c.lang} OTP form must NOT be misclassified as challenge`);
        assert.equal(worthChecking(facts), false, `${c.lang} OTP form must bypass ChallengeBroker`);
      }
    }
  } finally {
    await browser.close();
    await srv.close();
  }
});

test('Issue #5: InputMutex & concurrent two-tab BrowserRuntime fill never interleave keystrokes or set USER_TAB', { skip: findEngineExecutable('chromium') ? false : 'No Chromium on this machine' }, async t => {
  const mutex = new InputMutex();
  const order: string[] = [];
  const typeSim = (tab: string, text: string) => mutex.runExclusive(async () => {
    for (const ch of text) { order.push(`${tab}:${ch}`); await new Promise(r => setTimeout(r, 5)); }
  });
  await Promise.all([typeSim('A', 'hello'), typeSim('B', 'world')]);
  assert.deepEqual(order, ['A:h', 'A:e', 'A:l', 'A:l', 'A:o', 'B:w', 'B:o', 'B:r', 'B:l', 'B:d']);

  const root = mkdtempSync(join(tmpdir(), 'wm-mutex-live-'));
  t.after(() => { try { removeDir(root); } catch {} });
  const srv = await startHtmlServer({
    '/a': '<html><body><input id="box" type="text"></body></html>',
    '/b': '<html><body><input id="box" type="text"></body></html>'
  });
  t.after(async () => { await srv.close(); });
  const ctx = await chromium.launchPersistentContext(join(root, 'prof'), { executablePath: chromeExe(), headless: true, args: ['--no-sandbox'] });
  const base = loadConfig('server', { quiet: true });
  const config = {
    ...base,
    audit: { ...base.audit, directory: join(root, 'audit'), captureScreenshots: false },
    browser: { ...base.browser, userDataDir: join(root, 'prof'), headless: true, settleMs: 30, ambientMouse: { ...base.browser.ambientMouse, enabled: false }, typing: { ...base.browser.typing, dwellMedianMs: 2, gapMedianMs: 2, typoChance: 0, thinkPauseChance: 0 }, pacing: { ...base.browser.pacing, reactionMs: { fill: 0, click: 0, press: 0, type: 0, select: 0 }, reactionSpread: 0, readPerLineMs: 0, readCapMs: 0 } }
  };
  const audit = new AuditLog(config.audit.directory);
  const caps = createLocalCapabilities(config);
  const rt = new BrowserRuntime(config, audit, caps, { context: ctx, async close() { await ctx.close(); } });
  new ChallengeBroker(rt, config, caps);
  try {
    const p1 = (await rt.tabs('new', undefined, `${srv.url}/a`) as { id: number }).id;
    const p2 = (await rt.tabs('new', undefined, `${srv.url}/b`) as { id: number }).id;
    await rt.snapshot(p1);
    await rt.snapshot(p2);
    await Promise.all([
      rt.act({ page: p1, kind: 'fill', fields: [{ ref: 'e1', value: 'dahhooberries01' }] }),
      rt.act({ page: p2, kind: 'fill', fields: [{ ref: 'e1', value: 'secondtabvalue99' }] })
    ]);
    assert.equal(await (await rt.getPage(p1)).inputValue('#box'), 'dahhooberries01');
    assert.equal(await (await rt.getPage(p2)).inputValue('#box'), 'secondtabvalue99');
    assert.equal(rt.tabOwnership.get(p1)?.touched ?? false, false, 'must not mark USER_TAB');
    assert.equal(rt.tabOwnership.get(p2)?.touched ?? false, false, 'must not mark USER_TAB');
  } finally {
    await rt.close();
    await srv.close();
  }
});

test('Issue #6: captures and selects 151-year ARIA combobox/listbox and settles fast on heartbeat SPAs', async () => {
  const optionsHtml = Array.from({ length: 151 }, (_, i) => {
    const year = 1900 + i;
    return `<div role="option" data-value="${year}" aria-selected="${year === 2000 ? 'true' : 'false'}">${year}</div>`;
  }).join('');
  const srv = await startHtmlServer({
    '/combo': `<html><body>
      <label id="yrLbl">Birth Year</label>
      <button id="yrBtn" role="combobox" aria-labelledby="yrLbl" aria-haspopup="listbox" aria-expanded="false" aria-controls="yrList" data-value="2000">2000</button>
      <div id="yrWrap" style="border-radius:12px;overflow:hidden;height:180px;">
        <div id="yrList" role="listbox" style="display:none;max-height:180px;overflow-y:auto;">${optionsHtml}</div>
      </div>
      <div id="picked">2000</div>
      <input id="fastInput" type="text">
      <div id="pulse" style="opacity:0.5"></div>
      <script>
        const btn = document.getElementById('yrBtn');
        const list = document.getElementById('yrList');
        btn.addEventListener('click', () => {
          const open = btn.getAttribute('aria-expanded') === 'true';
          btn.setAttribute('aria-expanded', String(!open));
          list.style.display = open ? 'none' : 'block';
        });
        list.addEventListener('click', e => {
          const opt = e.target.closest('[role="option"]');
          if (!opt) return;
          btn.textContent = opt.textContent;
          btn.setAttribute('data-value', opt.getAttribute('data-value'));
          btn.setAttribute('aria-expanded', 'false');
          list.style.display = 'none';
          document.getElementById('picked').textContent = opt.textContent;
        });
        setInterval(() => {
          const p = document.getElementById('pulse');
          p.setAttribute('data-tick', String(Date.now()));
          p.style.opacity = p.style.opacity === '0.5' ? '0.6' : '0.5';
        }, 45);
      </script>
    </body></html>`
  });
  const browser = await chromium.launch({ executablePath: chromeExe(), headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    await page.goto(`${srv.url}/combo`, { waitUntil: 'domcontentloaded' });
    const snap = await evalInRefWorld(page, captureScript(0)) as { items: Array<{ ref: string; role: string; state: string }> };
    const combo = snap.items.find(i => i.role === 'combobox');
    assert.ok(combo, 'combobox captured');
    assert.match(combo.state, /selected="2000"/);
    assert.match(combo.state, /options=\[.*1900/);
    assert.match(combo.state, /\+136 more/);
    await comboboxSelect(page, refLocator(page, combo.ref), '1998', {
      timeoutMs: 5000,
      pointerInvoke: async ({ page: p, x, y }) => { await p.mouse.click(x, y); },
      typeText: async (p, t) => { await p.keyboard.type(t); }
    });
    assert.equal(await page.textContent('#picked'), '1998');
    const t0 = Date.now();
    await page.fill('#fastInput', 'ok');
    await settleAfterAct(page, 'fill', `${srv.url}/combo`, { settleMs: 150 });
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1200, `heartbeat SPA settle took ${elapsed}ms (expected < 1200ms)`);
  } finally {
    await browser.close();
    await srv.close();
  }
});
