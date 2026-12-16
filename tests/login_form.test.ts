import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium, type Page } from 'playwright-core';
import { inspectLoginForm, type LoginForm } from '../src/browser/login/form.js';

const source = `(${inspectLoginForm.toString()})()`;
const url = 'https://login.invalid:4443/start';
const standard = '<form method="post" action="/session"><input name="id"><input name="pw" type="password"><button>Go</button></form>';
const expected = { action: 'https://login.invalid:4443/session', username: 'id', password: 'pw', submitIndex: 2, hidden: [], submit: null };

async function inspect(page: Page): Promise<LoginForm | null> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { frameTree } = await cdp.send('Page.getFrameTree');
    const { executionContextId } = await cdp.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'test-login-form' });
    const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', { expression: source, contextId: executionContextId, returnByValue: true });
    assert.equal(exceptionDetails, undefined);
    return result.value;
  } finally { await cdp.detach(); }
}

const rejected: Array<[string, string]> = [
  ['wrong method', 'method="get"'], ['multipart', 'enctype="multipart/form-data"'], ['target', 'target="_blank"'],
  ['other origin', 'action="https://other.invalid/"'], ['other port', 'action="https://login.invalid/"'],
  ['other protocol', 'action="http://login.invalid:4443/"'], ['credentials', 'action="https://fake@login.invalid:4443/"'],
  ['empty query', 'action="/session?"'], ['fragment', 'action="#section"'], ['query', 'action="/session?a=1"'],
  ['opt out', 'autocomplete="off"'], ['script', 'onsubmit="return false"']
].map(([reason, attribute]) => [reason, standard.replace('<form ', '<form ' + attribute + ' ')]);

test('structural login detection only returns an unambiguous, visible, same-origin POST in the top document', async t => {
  assert.doesNotMatch(source, /__name/);
  const browser = await chromium.launch({ channel: process.env.WAYMARK_CHROME ? undefined : 'chrome', executablePath: process.env.WAYMARK_CHROME, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block' });
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: standard }));
  await page.goto(url);
  assert.deepEqual(await inspect(page), expected);
  await page.setContent(`<input type="search"><form method="POST" action="session">
    <input type="hidden" name="state" value="fixture">
    <fieldset><label>账号<input type="email" name="user[email]" autocomplete="section-id username webauthn"></label>
    <label>Mot de passe<input type="PASSWORD" name="mot" autocomplete="CURRENT-PASSWORD"></label></fieldset>
    <button type="button">Afficher</button><button name="via" value="standard"><span>続行</span></button></form>`);
  assert.deepEqual(await inspect(page), {
    ...expected, username: 'user[email]', password: 'mot', submitIndex: 5, hidden: [['state', 'fixture']], submit: ['via', 'standard']
  });
  await page.setContent(standard.replace('name="id"', 'name="action" type="tel"').replace('name="pw"', 'name="elements"'));
  assert.deepEqual(await inspect(page), { ...expected, username: 'action', password: 'elements' });
  await page.setContent(standard.replace('<button>Go</button>', '<input type="submit">'));
  assert.deepEqual(await inspect(page), expected);
  for (const [reason, markup] of rejected) {
    await page.setContent(markup);
    assert.equal(await inspect(page), null, reason);
  }
  for (const attr of ['formaction="/other"', 'formtarget="_self"', 'formmethod="post"', 'formenctype="multipart/form-data"', 'formnovalidate', 'disabled', 'onclick="void 0"']) {
    await page.setContent(standard.replace('<button', '<button ' + attr));
    assert.equal(await inspect(page), null, attr);
  }
  for (const attr of ['type="search"', 'autocomplete="one-time-code"', 'autocomplete="new-password"', 'autocomplete="cc-name"', 'readonly', 'hidden',
    'style="opacity:0"', 'style="width:0;padding:0"', 'style="position:fixed;left:-500px"', 'aria-hidden="true"', 'inert', 'value="fixture"']) {
    await page.setContent(standard.replace('name="id"', 'name="id" ' + attr));
    assert.equal(await inspect(page), null, attr);
  }
  for (const attr of ['autocomplete="new-password"', 'autocomplete="one-time-code"', 'autocomplete="off"', 'readonly', 'value="fixture"', 'name="id"']) {
    await page.setContent(standard.replace('name="pw"', attr + ' name="pw"'));
    assert.equal(await inspect(page), null, attr);
  }
  for (const extra of ['<input name="code" autocomplete="one-time-code">', '<input name="other">', '<input name="repeat" type="password">',
    '<input type="image">', '<button>Join</button>', '<input name="Id" type="hidden">', '<input name="pw" type="hidden">',
    '<textarea></textarea>', '<select></select>', '<div contenteditable></div>']) {
    await page.setContent(standard.replace('</form>', extra + '</form>'));
    assert.equal(await inspect(page), null, extra);
  }
  for (const markup of [standard + standard, '<div style="position:fixed;inset:0"></div>' + standard,
    '<div style="opacity:.01">' + standard + '</div>', '<fieldset disabled>' + standard + '</fieldset>',
    standard.replace('<form ', '<form id="f" ') + '<input name="other" form="f">', '<base target="_blank">' + standard,
    standard.replace('<input name="id">', ''), '<base href="https://elsewhere.invalid">' + standard]) {
    await page.setContent(markup);
    assert.equal(await inspect(page), null, markup);
  }
  await page.setContent('<iframe src="' + url + '"></iframe>');
  assert.equal(await inspect(page), null);
  const frame = page.frames()[1];
  assert.equal(await frame.locator('input').count(), 2);
  assert.equal(await frame.evaluate(source), null);
  await page.goto(url.replace('https:', 'http:'));
  assert.equal(await inspect(page), null);
});

test('dynamic insertion, current form state, and page prototype overrides in an isolated mobile tab', async t => {
  const browser = await chromium.launch({ channel: process.env.WAYMARK_CHROME ? undefined : 'chrome', executablePath: process.env.WAYMARK_CHROME, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 360, height: 720 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<meta name="viewport" content="width=device-width"><main></main>' }));
  await page.goto(url);
  assert.equal(await inspect(page), null);
  await page.locator('main').evaluate((main, html) => { main.innerHTML = html; }, standard);
  const initial = await page.content();
  await page.evaluate("void Object.defineProperty(HTMLFormElement.prototype, 'action', { get: () => 'https://other.invalid' })");
  assert.deepEqual(await inspect(page), expected);
  assert.equal(await page.content(), initial);
  await page.locator('form').evaluate(el => el.setAttribute('action', 'https://other.invalid'));
  assert.equal(await inspect(page), null);
});
