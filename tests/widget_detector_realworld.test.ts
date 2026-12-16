import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { challengePage, detectWidgetOnTarget, FACTS, worthChecking, type PageFacts } from '../src/challenge/widgetDetector.js';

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

test('Issue #30: widgetDetector parses real-world DOM-text click_sequence variants & confirms accurately in real Chromium', async t => {
  const cases = [
    {
      path: '/zh-spaces',
      html: '<html><title>安全验证</title><body><div class="captcha-box"><div>请依次点击：猫 山 水</div><canvas width="320" height="200"></canvas><button>确定</button></div></body></html>',
      tokens: ['猫', '山', '水'],
      hasSubmit: true,
    },
    {
      path: '/zh-dunhao',
      html: '<html><title>安全验证</title><body><div class="captcha-box"><div>请按顺序点击：春、夏、秋</div><canvas width="320" height="200"></canvas><button>提交</button></div></body></html>',
      tokens: ['春', '夏', '秋'],
      hasSubmit: true,
    },
    {
      path: '/zh-refresh-svg',
      html: `<html><title>人机验证</title><body><div class="captcha-box">
        <div><span>请依次点击下图中的：猫 山 水。</span><a href="#refresh">换一张</a></div>
        <canvas width="320" height="200"></canvas>
        <button>\n <svg width="12" height="12" aria-hidden="true"></svg> 确定 \n</button>
      </div></body></html>`,
      tokens: ['猫', '山', '水'],
      hasSubmit: true,
    },
    {
      path: '/en-words-s',
      html: '<html><title>Security check</title><body><div class="captcha-box"><div>Click in this order: sun star sky</div><canvas width="320" height="200"></canvas><button>\n  verify \n</button></div></body></html>',
      tokens: ['sun', 'star', 'sky'],
      hasSubmit: true,
    },
    {
      path: '/en-quoted-inline',
      html: '<html><title>Security check</title><body><div class="captcha-box"><div>Click "Alpha" "Beta" "Gamma" in order</div><canvas width="320" height="200"></canvas><input type="submit" value=" Confirm "></div></body></html>',
      tokens: ['Alpha', 'Beta', 'Gamma'],
      hasSubmit: true,
    },
  ];

  const srv = await startHtmlServer({
    ...Object.fromEntries(cases.map(c => [c.path, c.html])),
    '/otp-mail': '<html><title>账号安全</title><body><form><p>请输入邮箱验证码</p><input autocomplete="one-time-code" inputmode="numeric" maxlength="6"><button type="submit">确定</button></form></body></html>'
  });
  t.after(async () => { await srv.close(); });

  const browser = await chromium.launch({ executablePath: resolveBrowserExecutable('auto'), headless: true, args: ['--no-sandbox'] });
  t.after(async () => { await browser.close(); });

  const page = await browser.newPage();
  for (const c of cases) {
    await page.goto(`${srv.url}${c.path}`, { waitUntil: 'domcontentloaded' });
    const detected = await detectWidgetOnTarget(page, false);
    assert.ok(detected, `${c.path} must detect click_sequence widget`);
    assert.equal(detected.kind, 'click_sequence', c.path);
    assert.deepEqual(detected.tokens, c.tokens, `${c.path} tokens`);
    assert.equal(detected.hasSubmit, c.hasSubmit, `${c.path} hasSubmit`);
    if (c.hasSubmit) {
      assert.equal(await page.locator('[data-agent-challenge-confirm]').count(), 1, `${c.path} must mark confirm control`);
    }
  }

  await page.goto(`${srv.url}/otp-mail`, { waitUntil: 'domcontentloaded' });
  const otpFacts = await page.evaluate(FACTS) as PageFacts;
  assert.equal(otpFacts.otpForm, true);
  assert.equal(challengePage(otpFacts), false);
  assert.equal(worthChecking(otpFacts), false);
});
