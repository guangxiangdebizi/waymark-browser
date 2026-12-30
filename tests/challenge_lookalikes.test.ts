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

const DOT = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const big = (src: string) => `<img src="${src}" alt="" style="display:block;width:320px;height:180px">`;
/** A grip at the start of its track. */
const pull = (width: number, more = '') => `<div style="position:relative;width:${width}px;height:40px;background:#e4e7ee"><div ${more} style="position:absolute;left:0;top:0;width:40px;height:40px;background:#48f;cursor:grab"></div></div>`;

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
  // What pages put beside each other for other reasons: a picture and something to pull, a picture and a field, words and boxes.
  'a gallery with its small pictures': `${big('/pic?cat')}<div style="display:flex;width:320px;height:60px">${'<div style="width:60px;height:60px;cursor:pointer;background:#ccd"></div>'.repeat(5)}</div>${text}`,
  'a photo with a badge on it, and a heart to press': `<div style="position:relative">${big('/pic')}<img src="/pic" style="position:absolute;left:4px;top:4px;width:60px;height:60px"></div><div style="width:320px;height:44px"><span role="button" style="display:block;width:40px;height:40px;cursor:pointer;background:#fcc"></span></div><p>A small boat, painted this spring.</p>`,
  'a player with its waveform': `<canvas width="320" height="60"></canvas><div style="position:relative;width:320px;height:18px;background:#eee"><div style="position:absolute;left:0;width:18px;height:18px;background:#333;cursor:grab"></div></div><button>Play</button>`,
  'a photo to cut, with a handle for its size': `<h1>Your picture</h1><div style="position:relative">${big('/pic')}<img src="/pic" style="position:absolute;left:10px;top:10px;width:90px;height:90px"></div><p>Drag the slider to zoom</p>${pull(320)}<button>Save</button>`,
  'how far away, under a map with the mark of its maker': `<h1>Shops near you</h1><div style="position:relative">${big('/pic?map')}<img src="/pic" style="position:absolute;left:5px;bottom:5px;width:66px;height:26px"></div><p>Drag to choose how far you want to travel</p>${pull(320, 'role="slider" aria-label="Distance"')}`,
  'before and after': `<div style="position:relative;width:320px;height:180px">${big('/pic?a')}<div style="position:absolute;left:0;top:70px;width:40px;height:40px;cursor:ew-resize;background:#fff"></div></div><p>Drag to compare</p>`,
  'slide to pay': `<h1>Your order</h1><p>12.40 for two coffees</p><div style="position:relative;width:320px;height:44px;background:#efe"><div style="position:absolute;left:0;width:44px;height:44px;background:#4b4;cursor:grab"></div><p style="margin:0;text-align:center">Slide to pay</p></div>`,
  'a room to turn round in': `<h1>The cabin</h1>${big('/pic?room')}<p>Drag to the right to look around</p>${pull(320)}`,
  'a logo over the boxes for a code': `<main style="width:320px"><img src="/pic" alt="" width="160" height="40"><h1>Enter your code</h1><p>We sent it to the number ending in 42.</p><div>${'<input maxlength="1" size="1">'.repeat(6)}</div></main>`,
  'a logo with its name close to the boxes': `<main style="width:320px"><img src="/pic" alt="Halden Ferries" width="200" height="44"><div>${'<input maxlength="1" size="1">'.repeat(6)}</div></main>`,
  'a banner and its alternative text': `<h1>Edit the banner</h1><form><img src="/pic" alt="" width="300" height="80"><p>Alternative text for this image</p><input name="alt"><button>Save</button></form>`,
  'a sign-in that says what protects it': `<h1>Sign in</h1><form><input name="user"><input type="password"><label><input type="checkbox"> Remember me</label><button>Sign in</button></form><p><small>This site is protected by reCAPTCHA and the Google Privacy Policy and Terms of Service apply.</small></p>`,
  'the same in German, over a code': `<h1>Sicherheitsprüfung</h1><p>Wir haben einen Code an deine E-Mail-Adresse geschickt. Dieses Formular ist durch ein CAPTCHA geschützt.</p><form><input name="f1" aria-label="Bestätigungscode"><button>Weiter</button></form>`,
  'a lesson with a picture': `<div><h1>第 4 课</h1><p>请按正确的顺序点击词语</p>${big('/pic')}<button>晚点</button><button>班船</button><button>检查</button></div>`,
  'a ticket that is being printed': '<h1>Einen Moment bitte...</h1><p>Ihre Fahrkarte wird gedruckt.</p>',
  'a comment box in a frame': `${text}<iframe src="/frame/comments" width="600" height="260"></iframe>`,
  'help in a frame': `${text}<iframe src="/frame/help" width="300" height="200"></iframe>`,
  'choices about cookies in a frame': `${text}<iframe src="/frame/cookies" width="600" height="200"></iframe>`,
  'words outside, the form for a code in a frame': '<h1>安全验证</h1><iframe src="/frame/code" width="600" height="260"></iframe>',
  'the security code of a card, with a picture of where it stands': '<h1>Payment</h1><form><p><label>Card number <input name="n" maxlength="19"></label></p><p><label>Security code <input name="cvc" maxlength="4"></label><img src="/pic" alt="" width="64" height="40"></p><button>Pay</button></form>',
  'a logo beside the search': `<div style="display:flex"><img src="/pic" alt="" width="140" height="40"><input name="term" placeholder="Search"></div>${text}`,
  'a word game under its logo': `<div style="width:300px"><img src="/pic" alt="" width="200" height="50">${`<div>${'<input maxlength="1" size="1">'.repeat(5)}</div>`.repeat(6)}</div>`,
  'a small chart in a filter': `<form><p>Last thirty days</p><canvas width="200" height="60"></canvas><input name="q2" placeholder="City"><button>Show</button></form>`,
  'terms in a frame, the button outside': `${text}<iframe src="/frame/terms" width="400" height="90"></iframe><button>Book</button>`,
  'favourite pictures': `<h1>Choose your three favourite boats</h1><div style="display:grid;grid-template-columns:repeat(3,100px)">${'<img src="/pic" alt="" width="100" height="100" style="cursor:pointer">'.repeat(9)}</div><button>Next</button>`,
  'an album': `<button>Select all photos</button><div style="display:grid;grid-template-columns:repeat(3,100px)">${'<img src="/pic" alt="" width="100" height="100" style="cursor:pointer">'.repeat(9)}</div>`,
  'a face to cut out of a photo': `<h1>Your photo</h1><div style="position:relative">${big('/pic')}<img src="/pic" style="position:absolute;left:0;top:0;width:80px;height:80px;border-radius:50%"></div><p>Zoom</p>${pull(320)}<button>Save</button>`,
  'the security page of an account': '<h1>Security</h1><p>Last security check: Monday</p><button>Change password</button><p><label><input type="checkbox" checked> Ask for a code</label></p>',
  'an order that is being placed': '<title>Just a moment...</title><h1>Just a moment...</h1><p>We are placing your order. Please keep this page open until you see your number.</p>',
  'interests to tick': `<h1>What may we write to you about?</h1><p><label><input type="checkbox"> Robots</label></p><p><label><input type="checkbox"> Boats</label></p><button>Save</button>`,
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
  // Nothing here is called what it is, and most of it speaks another language than the sets it was measured with (#437).
  'a puzzle in French, pressed by a button': [`<h1>Encore une étape</h1><div class="b1"><p>Faites glisser la pièce pour compléter l'image</p><div style="position:relative">${big('/pic?fr')}<img src="/pic" style="position:absolute;left:2px;top:50px;width:48px;height:48px"></div><div style="position:relative;width:320px;height:42px;margin-top:8px;background:#eee"><button type="button" style="position:absolute;left:0;top:0;width:46px;height:42px"></button></div></div>`, 'slider'],
  'a puzzle without a word': [`<div><div style="position:relative">${big('/pic?x')}<canvas width="46" height="46" style="position:absolute;left:0;top:60px"></canvas></div>${pull(320)}</div>${text}`, 'slider'],
  'a puzzle painted by the style sheet': [`<h1>Un paso más</h1><div><p>Desliza la pieza hasta su hueco</p><div style="width:300px;height:150px;background:url(/pic)"></div>${pull(300)}</div>`, 'slider'],
  'a puzzle in Dutch, over a long page': [`${text}<dialog open style="width:360px"><p>Versleep het stukje naar de juiste plek</p><div style="position:relative">${big('/pic?nl')}<img src="/pic" style="position:absolute;left:0;top:44px;width:48px;height:48px"></div><div style="position:relative;width:320px;height:36px;background:#ddd"><span style="position:absolute;left:0;width:50px;height:36px;background:#fa4;cursor:pointer">→</span></div></dialog>`, 'slider'],
  'a handle to pull to its end, in Korean': [`<h1>보안 확인</h1><div style="position:relative;width:300px;height:40px;background:#eee"><div style="position:absolute;left:0;width:40px;height:40px;cursor:pointer;background:#48f"></div><span>오른쪽으로 밀어 주세요</span></div>`, 'slider'],
  'a drawn box to tick, in German': [`${text}<div style="border:1px solid #999;padding:12px;width:260px"><div role="checkbox" aria-checked="false" aria-label="Ich bin kein Roboter" tabindex="0" style="width:26px;height:26px;border:2px solid #555"></div></div>`, 'interactive'],
  'a box that its label stands for, in Portuguese': [`<h1>Quase lá</h1><form><input name="email"><input type="checkbox" id="h" style="position:absolute;opacity:0"><label for="h" style="display:block;width:220px;height:30px">Não sou um robô</label><button>Enviar</button></form>${text}`, 'interactive'],
  'a frame with one box, in Thai': [`${text}<iframe src="/frame/thai" width="300" height="76"></iframe>`, 'interactive'],
  'a picture to read, in Russian': [`<h1>Обратная связь</h1><form><p>Введите символы с картинки</p><img src="/pic" alt="" width="150" height="50"><input name="f7"><button>Отправить</button></form>`, 'interactive'],
  'a picture with a name that did not arrive': [`<h1>安全验证</h1><form><p>请输入验证码</p><img alt="captcha" src="${DOT}"><input name="captcha"><button>提交验证</button></form>`, 'interactive'],
  'a code beside its picture, which nothing names': ['<form><p><input name="user" placeholder="用户名"></p><p><input type="password"></p><p><input name="yzm" placeholder="请输入验证码" style="vertical-align:middle"> <img src="/pic" alt="" width="100" height="38" style="vertical-align:middle"></p><button>登录</button></form>', 'interactive'],
  'five boxes under a picture, in a component': [`${text}<x-form></x-form><script>customElements.define('x-form', class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<img src="/pic" alt="" width="180" height="48"><div>' + '<input maxlength="1" size="1">'.repeat(5) + '</div>'; } });</script>`, 'interactive'],
  'a handle to pull to its end in a Chinese sign-in': [`<h1>登录</h1><form><input name="u"><input type="password"><div style="position:relative;width:300px;height:42px;background:#eee"><div style="position:absolute;left:0;width:42px;height:42px;background:#48f;cursor:move"></div>请按住滑块，拖动到最右边</div><button type="button">登录</button></form>`, 'slider'],
  'characters painted by the style sheet, in German': [`<form><p>Zeichen aus dem Bild:</p><span style="display:inline-block;width:120px;height:40px;background:url(/pic)"></span> <input name="q7"><button>Weiter</button></form>`, 'interactive'],
  'characters as drawn lines': [`<form><div><svg width="150" height="50"><path d="M10 40L30 10L50 40" stroke="#222" fill="none"/></svg></div><input name="c1" placeholder="Enter the text shown above"><button>Send</button></form>`, 'interactive'],
  'pictures to choose from': [`<h1>One more step</h1><p>Select all pictures with a boat</p><div style="display:grid;grid-template-columns:repeat(3,100px)">${'<img src="/pic" alt="" width="100" height="100" style="cursor:pointer">'.repeat(9)}</div><button>Verify</button>`, 'interactive'],
  'a button to hold': [`<h1>Before we continue</h1><p>Press and hold to confirm that you are a human and not a bot.</p><div style="width:250px;height:50px;cursor:pointer">Press and hold</div>`, 'interactive'],
  'a page that looks at the connection, in French': ['<title>Un instant…</title><h1>shop.example</h1><p>Vérification de la sécurité de votre connexion avant de continuer.</p>', 'interstitial'],
  'things to click in order, in Korean': [`<h1>한 단계 더</h1><div><p>다음을 순서대로 클릭하세요: 꽃 물 산</p>${big('/pic?k')}<button>확인</button></div>`, 'click_sequence'],
  'a page that looks at the browser, in Italian': ['<title>Un attimo...</title><h1>shop.example</h1><p>Stiamo verificando che sei umano. Potrebbero volerci alcuni secondi.</p>', 'interstitial'],
  'a page that looks at the browser, in Dutch, with nothing on it yet': ['<title>Een moment geduld...</title>', 'interstitial'],
  'a check in a frame beside a form for a code': [`<h1>Enter your code</h1><p>We sent a 6-digit code to the number ending in 42.</p><form><input autocomplete="one-time-code"><button>Continue</button></form><iframe src="/frame/slider" width="400" height="280"></iframe>`, 'slider'],
  'a check in the last of many frames': [`${text}${'<iframe src="/frame/empty" style="width:0;height:0;border:0"></iframe>'.repeat(16)}<iframe src="/frame/slider" width="400" height="280" style="position:absolute;left:0;top:0"></iframe>`, 'slider'],
  'a line of words on a short page': ['<h1>Example</h1><p>Please verify you are human to go on.</p>', 'interactive']
};
/** The picture goes away as soon as the detector has marked it. */
const LEAVES = `${form(field + picture())}<script>const i = document.querySelector('img');
  new MutationObserver(() => { i.style.display = 'none'; }).observe(i, { attributes: true, attributeFilter: ['data-agent-challenge-image'] });</script>`;
const FRAMES: Record<string, string> = {
  'recaptcha/badge': '<div>protected by <b>reCAPTCHA</b></div><a href="/privacy">Privacy</a>',
  'captcha/loading': '<p>Security check: slide to verify</p><div id="root"></div>',
  'recaptcha/box': '<div role="checkbox" style="width:28px;height:28px"></div>',
  'frame/comments': '<p>Protected by reCAPTCHA. Be kind.</p><textarea rows="4" cols="40"></textarea><button>Send</button>',
  'frame/help': '<p>Trouble with a captcha or a code?</p><button>Write to us</button>',
  'frame/cookies': '<p>We use cookies.</p><label><input type="checkbox" checked> Needed</label><label><input type="checkbox"> Statistics</label><button>Accept</button>',
  'frame/code': '<p>我们已向尾号 42 的手机发送 6 位短信验证码。</p><form><input name="f1" aria-label="验证码"><button>继续</button></form>',
  'frame/terms': '<label><input type="checkbox"> I have read the terms and accept them</label>',
  'frame/thai': '<label><input type="checkbox"> ฉันไม่ใช่โปรแกรมอัตโนมัติ</label>',
  'frame/slider': `<div><div style="position:relative"><canvas width="300" height="150"></canvas><canvas width="44" height="44" style="position:absolute;left:4px;top:50px"></canvas></div>${pull(300)}</div>`,
  'frame/empty': ''
};

async function open(t: TestContext, ocrAttempts: number) {
  const pages = [...Object.values(ORDINARY), ...Object.values(CHECKS).map(([html]) => html), LEAVES];
  const server = http.createServer((req, res) => {
    const path = (req.url ?? '/').slice(1);
    const html = FRAMES[path] ?? pages[/^\d+$/.test(path) ? Number(path) : -1];
    res.writeHead(200, { 'content-type': html === undefined ? 'image/svg+xml' : 'text/html; charset=utf-8', connection: 'close' });
    res.end(html === undefined ? svg : `<!doctype html><meta charset="utf-8">${html.startsWith('<title>') ? '' : '<title>Shop</title>'}${html}`);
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
