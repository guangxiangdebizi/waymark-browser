// Markup that looks like a check on pages that ask for none. A false check costs up to 30 s in every act (a picture is
// waited for that nobody can see) and leaves `ai_recovery_required` on the replies.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../src/config.js';
import { removeDir } from './fixtures/removeDir.js';

const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><rect width="100%" height="100%" fill="#8ac"/></svg>';
const text = `<p>${'An ordinary paragraph about shoes and the weather. '.repeat(30)}</p>`;
const field = '<input name="captcha">';
const picture = (style = '') => `<img src="/pic" alt="captcha" width="120" height="40" style="${style}">`;
const form = (inside: string, style = '') => `<form><input name="user"><input type="password"><div style="${style}">${inside}</div><button type="button">Sign in</button></form>`;

const ORDINARY: Record<string, string> = {
  'a picture without a box': form(field + picture('display:none')),
  'an invisible picture': form(field + picture('visibility:hidden')),
  'a picture without size': form(field + picture('width:0;height:0')),
  'a picture of one pixel': form(field + picture('width:1px;height:1px')),
  'a closed <details>': `<form><input name="user"><details><summary>More</summary>${field}${picture()}</details></form>`,
  'a form far left of the page': form(field + picture(), 'position:absolute;left:-9999px'),
  'a form far above the page': form(field + picture(), 'position:absolute;top:-9999px'),
  'a form cut away by clip': form(field + picture(), 'position:absolute;clip:rect(0,0,0,0)'),
  'a form cut away by clip-path': form(field + picture(), 'clip-path:inset(50%)'),
  'a chart in a form': `<form><input name="q"><canvas width="600" height="300"></canvas>${text}</form>`,
  'a signature pad in a form': `<form><input name="receiver"><canvas width="300" height="120"></canvas>${text}</form>`,
  'the badge of a check that runs unseen': `${text}<div class="grecaptcha-badge" style="width:256px;height:60px;position:fixed;bottom:14px;right:-186px"><iframe src="/recaptcha/badge" width="256" height="60"></iframe></div>`,
  'a notice': `${text}<p class="captcha-notice">This site is protected by reCAPTCHA. <a href="/privacy">Privacy</a></p>`,
  'an article with a picture about checks': `<article><img src="/img/captcha-history.png" width="600" height="300">${text}</article><input name="mail">`,
  'letters in the body of a data URL': `<img width="200" height="150" src="data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}#aVcOdE9k"><input name="mail">${text}`,
  'links to help about codes': '<h1>Help</h1><a href="/help/1">No captcha arrives?</a> <a href="/help/2">Change my address</a><button>Next</button>',
  'the same links in Chinese': '<h1>帮助中心</h1><a href="/help/1">收不到验证码怎么办</a> <a href="/help/2">修改收货地址</a><button>下一页</button>',
  'a code to scan, beside the other way to sign in': '<div style="cursor:pointer">验证码登录/注册</div><h2>APP扫码登录</h2><img src="/qr" width="180" height="180"><p>请重新刷新二维码</p><button>点击刷新</button><iframe name="aFrame" src="about:blank" style="width:0;height:0"></iframe>',
  'tabs with the ways to sign in': '<div role="tablist"><span role="tab">密码登录</span><span role="tab">验证码登录</span></div><img src="/qr" width="180" height="180"><button>Refresh</button>',
  'a box named captcha for the code of a text message': `<form><input name="mobile"><div class="login-captcha"><i style="display:inline-block;width:20px;height:20px;background:url(/i)"></i><input name="smsCode"><button type="button">Send</button></div></form>${text}`,
  'an icon beside the field for a text message': '<form><input name="mobile" placeholder="手机号"><div><img src="/icons/vcode.png" width="32" height="32"><input name="smsCode" placeholder="短信验证码"></div><button type="button">获取验证码</button></form>'
};
const CHECKS: Record<string, [html: string, kind: string]> = {
  'a picture in a form': [form(field + picture()), 'text_image'],
  'a picture without a form, in a cell of its own': [`<div><div>${field}</div><div>${picture()}</div></div>`, 'text_image'],
  'a canvas with characters': [form('<input name="code"><canvas width="110" height="36"></canvas>'), 'interactive'],
  'a widget made of boxes': ['<div class="geetest_panel" style="width:300px;height:200px"><div class="geetest_button" style="width:40px;height:40px;cursor:pointer"></div></div>', 'interactive'],
  'a box with a button to press': [`${text}<div id="captcha"><button>Click to verify</button></div>`, 'interactive'],
  'a component that shows nothing of itself': [`${text}<check-box class="captcha" style="display:block;width:300px;height:70px"></check-box>`, 'interactive'],
  'a checkbox in a known frame': [`${text}<div class="g-recaptcha"><iframe src="/recaptcha/box" width="304" height="78"></iframe></div>`, 'interactive'],
  'a frame that announces a check whose widget is still on its way': [`${text}<iframe src="/captcha/loading" style="position:fixed;left:200px;top:120px;width:420px;height:300px"></iframe>`, 'interactive'],
  'words that ask, beside a control of the same name': ['<h1>请输入验证码</h1><p>为了继续访问，请输入图中的验证码</p><div style="cursor:pointer">换一个验证码</div><button>确定</button>', 'interactive'],
  'a control that asks for the proof itself': ['<h1>Example</h1><div style="cursor:pointer;width:200px;height:40px">点击完成验证</div>', 'interactive'],
  'a line of words on a short page': ['<h1>Example</h1><p>Please verify you are human to go on.</p>', 'interactive']
};
/** The picture goes away as soon as the detector has marked it. */
const LEAVES = `${form(field + picture())}<script>const i = document.querySelector('img');
  new MutationObserver(() => { i.style.display = 'none'; }).observe(i, { attributes: true, attributeFilter: ['data-agent-challenge-image'] });</script>`;
const FRAMES: Record<string, string> = {
  'recaptcha/badge': '<div>protected by <b>reCAPTCHA</b></div><a href="/privacy">Privacy</a>',
  'captcha/loading': '<p>Security check: slide to verify</p><div id="root"></div>',
  'recaptcha/box': '<div role="checkbox" style="width:28px;height:28px"></div>'
};

async function open(t: TestContext, ocrAttempts: number) {
  const pages = [...Object.values(ORDINARY), ...Object.values(CHECKS).map(([html]) => html), LEAVES];
  const server = http.createServer((req, res) => {
    const path = (req.url ?? '/').slice(1);
    const html = FRAMES[path] ?? pages[Number(path || NaN)];
    res.writeHead(200, { 'content-type': html === undefined ? 'image/svg+xml' : 'text/html; charset=utf-8', connection: 'close' });
    res.end(html === undefined ? svg : `<!doctype html><title>Shop</title>${html}`);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const root = mkdtempSync(join(tmpdir(), 'wm-lookalikes-'));
  const config = loadConfig('server', { quiet: true });
  Object.assign(config.browser, { headless: true, userDataDir: join(root, 'profile'), settleMs: 60, restoreWorkspace: false });
  Object.assign(config.audit, { directory: join(root, 'audit'), captureScreenshots: false });
  Object.assign(config.challenge, { ocrPrewarm: 'off', maxOcrAttempts: ocrAttempts });
  const capabilities = await createCapabilities(config);
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities);
  t.after(async () => { await runtime.close(); await capabilities.close(); server.closeAllConnections(); server.close(); removeDir(root); });
  const broker = new ChallengeBroker(runtime, config, capabilities);
  let id: number | undefined;
  /** What the broker makes of a page. The job is closed again, so that the next page starts without one. */
  return async (html: string, again = false) => {
    id ??= ((await runtime.tabs('new')) as { id: number }).id;
    await (await runtime.getPage(id)).goto(`http://127.0.0.1:${(server.address() as { port: number }).port}/${pages.indexOf(html)}`);
    const started = Date.now();
    let job = await broker.onSettled(id);
    // On a busy computer a frame may not answer in time; it is asked again at the next look.
    for (let more = 0; !job && again && more < 5; more++) { await new Promise(resolve => setTimeout(resolve, 300)); job = await broker.onSettled(id); }
    const seen = job && { kind: job.kind, status: job.status, detail: job.detail, ms: Date.now() - started };
    if (job) await broker.command('cancel', job.id);
    return seen;
  };
}

test('markup that nobody can see or answer is no check, and a check is still one', async t => {
  const look = await open(t, 0);
  const wrong: string[] = [];
  for (const [name, html] of Object.entries(ORDINARY)) { const seen = await look(html); if (seen) wrong.push(`${name}: ${seen.kind}`); }
  for (const [name, [html, kind]] of Object.entries(CHECKS)) { const seen = await look(html, true); if (seen?.kind !== kind) wrong.push(`${name}: ${seen?.kind ?? 'nothing'}, not ${kind}`); }
  assert.deepEqual(wrong, []);
});

test('a picture that goes away while it is read does not hold up the act, and leaves no work for anybody', async t => {
  const look = await open(t, 1);
  const seen = await look(LEAVES);
  assert.equal(seen?.status, 'resolved_unverified', seen?.detail);
  assert.ok(seen!.ms < 5000, `it took ${seen!.ms} ms`);
});
