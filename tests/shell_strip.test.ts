import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { extname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium, type Page } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';

const { pageCatalog } = createRequire(import.meta.url)('../src/app/shell/i18n.cjs') as { pageCatalog(locale: string): unknown };
const TYPES: Record<string, string> = { '.html': 'text/html', '.css': 'text/css' };

async function loadShell(page: Page, bridge = '{}') {
  // The window's own page, with pending replies unless the test supplies one.
  await page.route('http://shell.test/**', route => {
    const name = new URL(route.request().url()).pathname;
    return route.fulfill({ body: readFileSync(join('src/app/shell', name)), contentType: `${TYPES[extname(name)] ?? 'text/javascript'}; charset=utf-8` });
  });
  await page.addInitScript(`globalThis.WaymarkCatalog = ${JSON.stringify(pageCatalog('en'))};
    globalThis.heard = {};
    globalThis.agentShell = new Proxy(${bridge}, { get: (shell, name) => shell[name] ?? (name.startsWith('on') ? listener => { heard[name] = listener; } : () => new Promise(() => {})) });`);
  await page.goto('http://shell.test/index.html');
}
/** The window with its bridge: what it calls is kept in `calls`, `agentShell.<name>` can be given an answer. */
async function openShell(t: TestContext, viewport = { width: 1240, height: 760 }) {
  const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport });
  await loadShell(page);
  await page.evaluate(`globalThis.calls = []; agentShell.overlay = async () => null;
    for (const name of ['activate', 'newTab', 'close', 'openConsole', 'apiPost']) agentShell[name] = async (...args) => { calls.push([name, ...args]); };`);
  return { page, calls: () => page.evaluate('calls.splice(0)') as Promise<unknown[][]>, tabs: (list: object[]) => page.evaluate(`heard.onTabs(${JSON.stringify(list)})`) };
}

test('#362 the window changes its size and the pointer crosses the strip before the first tabs are there', async () => {
  const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') });
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 700 } }), errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await loadShell(page);
    const strip = (await page.locator('#strip').boundingBox())!;
    await page.setViewportSize({ width: 1000, height: 640 });
    await page.mouse.move(strip.x + 300, strip.y + strip.height / 2);
    await page.mouse.move(strip.x + 300, strip.y + strip.height + 200);
    await page.waitForTimeout(600); // the strip lets go a moment after the pointer has left
    assert.deepEqual(errors, []);

    const tab = (id: number, title: string, active = false) => ({ id, title, url: `https://${title}.test/`, active, owner: 'user' });
    await page.evaluate(`heard.onTabs(${JSON.stringify([tab(1, 'one'), tab(2, 'two', true)])})`);
    assert.deepEqual(await page.locator('#tabs .tab .title').allTextContents(), ['one', 'two']);
    assert.equal(await page.locator('#tabs .tab.active .title').textContent(), 'two');
    assert.equal((await page.locator('#all-tabs .n').textContent()), '2');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('the shell only reports a takeover or a handback that the runtime accepted', async t => {
  const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await loadShell(page);
  await page.evaluate(`heard.onTabs([{ id: 1, taskId: 'task', title: 'Review', url: 'https://example.test/', owner: 'agent', active: true }]);
    heard.onApiEvent({ type: 'task', data: { id: 'task', name: 'Review', status: 'working' } });
    heard.onWork([{ tabId: 1, acting: true, locked: true }]);
    agentShell.takeover = async () => false;`);
  const button = page.locator('#workbar [data-takeover]'), toast = page.locator('#toast');
  await button.click();
  assert.equal(await button.getAttribute('data-takeover'), 'on');
  assert.ok(await page.locator('#workbar .lock').isVisible());
  assert.match(await toast.innerText(), /failed/i);

  // An accepted reply can arrive before the list of active holds.
  await page.evaluate('agentShell.takeover = async () => true');
  await button.click();
  assert.match(await toast.innerText(), /taken over/i);
  await page.evaluate('heard.onWork([{ tabId: 1, takenOver: true }])');
  await page.locator('#workbar [data-takeover="off"]').waitFor();
  await page.evaluate('agentShell.takeover = async () => false');
  await button.click();
  assert.equal(await button.getAttribute('data-takeover'), 'off');
  assert.match(await toast.innerText(), /failed/i);

  // A task-wide hold can outlive a successful handback of this one tab.
  await page.evaluate('agentShell.takeover = async tabId => { heard.onWork([{ tabId, takenOver: true }]); return true; }');
  await button.click();
  assert.equal(await button.getAttribute('data-takeover'), 'off');
  assert.doesNotMatch(await toast.innerText(), /handed back/i);
  await page.evaluate('agentShell.takeover = async () => { heard.onWork([]); return true; }');
  await button.click();
  await page.locator('#workbar [data-takeover="on"]').waitFor();
  assert.match(await toast.innerText(), /handed back/i);

  await page.evaluate(`agentShell.takeover = async tabId => {
    heard.onTabs([{ id: 2, title: 'Another page', url: 'https://example.test/other', owner: 'user', active: true }]);
    heard.onWork([{ tabId, takenOver: true }]);
    return true;
  };`);
  await button.click();
  assert.doesNotMatch(await toast.innerText(), /taken over/i);
});

test('#415 the list of all tabs says in words whose a tab is, and finds it by that', async t => {
  const { page, calls, tabs } = await openShell(t);
  const video = { title: 'YouTube', url: 'https://youtube.test/', owner: 'user' }, rows = page.locator('#tab-pop .pi'), accounts = page.locator('#tab-pop .pi .pa'), field = page.locator('#tab-pop input');
  await tabs([{ ...video, id: 1 }, { ...video, id: 2, active: true, profile: 'shop-a', profileLabel: 'Corner shop', profileColor: '#2f9e44' }, { ...video, id: 3, profile: 'shop-b', profileLabel: 'Market stall' }, { id: 4, title: 'Orders', url: 'https://orders.test/', owner: 'agent', agent: 'Codex', groupId: 'g', groupName: 'Orders', profile: 'shop-b', profileLabel: 'Market stall' }]);
  await page.keyboard.press('Control+Shift+a');
  await field.waitFor();
  assert.deepEqual(await accounts.allInnerTexts(), ['Market stall', 'Default account', 'Corner shop', 'Market stall'], 'the group first, then the others');

  for (const [words, id] of [['corner', 2], ['shop-a', 2], ['youtube market stall', 3], ['default', 1]] as const) {
    await field.fill(words);
    assert.deepEqual(await rows.evaluateAll(found => found.map(row => Number((row as HTMLElement).dataset.popTab))), [id], words);
  }
  await field.fill('youtube shop-b');
  await page.keyboard.press('Enter');
  assert.deepEqual(await calls(), [['activate', 3]]);
  assert.ok(await page.locator('#tab-pop').isHidden());

  // By account, in a narrow window, with the keyboard; the groups of the tasks stay.
  await page.setViewportSize({ width: 480, height: 640 });
  await page.keyboard.press('Control+Shift+a');
  const choice = page.getByRole('combobox', { name: 'Account', exact: true });
  assert.deepEqual(await choice.locator('option').allTextContents(), ['All accounts', 'Default account', 'Corner shop', 'Market stall']);
  await choice.selectOption('shop-b');
  assert.deepEqual(await accounts.allInnerTexts(), ['Market stall', 'Market stall']);
  assert.equal(await page.locator('#tab-pop .ph b').first().innerText(), 'Codex/Orders');
  const box = (await page.locator('#tab-pop').boundingBox())!, name = (await accounts.last().boundingBox())!;
  assert.ok(name.width > 60 && name.x + name.width < box.x + box.width, 'the account is not cut off');
  await field.press('ArrowDown');
  assert.equal(await field.getAttribute('aria-activedescendant'), await rows.last().getAttribute('id'));
  await field.press('Escape');

  // "+" and Ctrl+T stay with the default account: they say so, and the account in front is one step away.
  await page.setViewportSize({ width: 1240, height: 760 });
  assert.match(await page.locator('#new-tab').getAttribute('title') ?? '', /default account/i);
  await page.evaluate(`heard.onProfiles([{ name: 'default', label: 'default' }, { name: 'shop-a', label: 'Corner shop' }, { name: 'shop-b', label: 'Market stall' }])`);
  await page.locator('#new-tab-profiles').click();
  await page.getByRole('menuitem', { name: 'New tab in “Corner shop”' }).click();
  assert.deepEqual((await calls()).map(([name, , account]) => [name, account]), [['newTab', 'shop-a']]);

  // One account: nothing to tell apart, so nothing is said and the words for it find nothing.
  await page.evaluate(`heard.onProfiles([{ name: 'default', label: 'default' }])`);
  await tabs([{ ...video, id: 1, active: true }]);
  assert.equal(await page.locator('#new-tab').getAttribute('title'), 'New tab (Ctrl+T)');
  await page.keyboard.press('Control+Shift+a');
  assert.equal(await accounts.count(), 0);
  assert.ok(await choice.isHidden());
  await field.fill('default');
  await rows.first().waitFor({ state: 'detached' });
  assert.equal(await rows.count(), 0, JSON.stringify([await field.inputValue(), await rows.allInnerTexts()]));
});

test('agents that open and close tabs leave the list of all tabs in the hands of who uses it', async t => {
  const { page, calls, tabs } = await openShell(t);
  const field = page.locator('#tab-pop input'), chosen = page.locator('#tab-pop .pi.sel');
  const many = (change: Record<number, object> = {}) => Array.from({ length: 60 }, (_, index) => ({ id: index + 1, title: `Page ${index + 1}`, url: `https://site${index}.test/`, owner: 'user', active: index === 0, ...change[index + 1] }));
  await tabs([{ id: 100, title: '你好', url: 'https://hello.test/', owner: 'user' }, ...many()]);
  await page.keyboard.press('Control+Shift+a');
  await field.waitFor();

  // An input method composes a word over several keys; Enter among them only takes the word.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.imeSetComposition', { text: 'n', selectionStart: 1, selectionEnd: 1 });
  await tabs([{ id: 100, title: '你好', url: 'https://hello.test/', owner: 'user' }, ...many({ 4: { title: 'Page 4 has loaded' } })]);
  await page.waitForTimeout(300);
  await cdp.send('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 });
  await field.evaluate(input => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true })));
  await cdp.send('Input.insertText', { text: '你' });
  assert.equal(await field.inputValue(), '你');
  assert.deepEqual(await page.locator('#tab-pop .pi b').allTextContents(), ['你好']);
  assert.deepEqual(await calls(), []);
  await field.fill('');

  // The place in the list, and the row the arrows chose, are still the same ones when a tab comes above them.
  for (let step = 0; step < 30; step++) await field.press('ArrowDown');
  const before = await chosen.locator('b').innerText(), place = async () => Math.round((await chosen.boundingBox())!.y), stood = await place();
  assert.ok(await page.locator('#pop-list').evaluate(list => list.scrollTop) > 400);
  await tabs([{ id: 101, title: 'Opened by an agent', url: 'https://new.test/', owner: 'agent', agent: 'Codex', groupId: 'g' }, ...many()]);
  await page.locator('#pop-tab-101').waitFor({ state: 'attached' });
  assert.equal(await chosen.locator('b').innerText(), before);
  assert.equal(await place(), stood);
  // A key on a button is for that button, and it keeps the focus while the list is drawn again.
  await page.locator('[data-pop-close="33"]').focus();
  await tabs(many({ 5: { title: 'Page 5 has loaded' } }));
  await page.waitForTimeout(300);
  await page.keyboard.press('Enter');
  assert.deepEqual(await calls(), [['close', 33]]);
  await page.keyboard.press('Escape');

  // Pressed twice while the picture of the page is still being taken: closed, not left standing with no way to end it.
  await page.evaluate('agentShell.overlay = open => new Promise(done => setTimeout(done, open ? 200 : 0, null))');
  await page.keyboard.press('Control+Shift+a');
  await page.keyboard.press('Control+Shift+a');
  await page.locator('#more').dblclick();
  await page.waitForTimeout(400);
  assert.deepEqual(await page.locator('#tab-pop, #menu-pop, #snapshot').evaluateAll(parts => parts.map(part => (part as HTMLElement).hidden)), [true, true, true]);
});

test('a long menu of the window is all in sight, and is used with the arrows', async t => {
  const { page, calls, tabs } = await openShell(t), items = page.getByRole('menuitem'), at = () => page.evaluate(`[...document.querySelectorAll('#menu-pop button')].indexOf(document.activeElement)`);
  await tabs([{ id: 1, title: 'one', url: 'https://one.test/', owner: 'user', active: true }]);
  await page.evaluate(`heard.onProfiles(${JSON.stringify(Array.from({ length: 30 }, (_, i) => ({ name: i ? `shop-${i}` : 'default', label: `Shop ${i}` })))})`);
  await page.locator('#new-tab-profiles').click();
  for (const item of [items.last(), items.first()]) {
    await item.scrollIntoViewIfNeeded();
    const box = (await item.boundingBox())!;
    assert.ok(box.y >= 0 && box.y + box.height <= 760, `at ${box.y}`);
  }
  await page.keyboard.press('ArrowUp');
  assert.equal(await at(), 30, 'from the first one up to the last');
  for (const key of ['Home', 'ArrowDown', 'Enter']) await page.keyboard.press(key);
  assert.deepEqual((await calls()).map(([name, , account]) => [name, account]), [['newTab', 'shop-1']]);
  await page.locator('#address:focus').waitFor(); // where one types in the new tab
  await page.locator('#new-tab-profiles').click();
  await items.first().waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate('document.activeElement.id'), 'new-tab-profiles');
});

test('the side panel stays in the hands of who uses it while the agent goes on', async t => {
  const { page, calls, tabs } = await openShell(t), day = 86_400_000, stop = page.locator('[data-stop-task]');
  const step = (text: string) => page.evaluate(`heard.onApiEvent({ type: 'task', data: ${JSON.stringify({ id: 'task', name: 'Review', status: 'working', currentStep: text, client: { kind: 'codex', label: 'Codex' }, startedAt: new Date().toISOString() })} })`).then(() => page.getByText(text).first().waitFor());
  await page.evaluate('heard.onPanel(true)');
  await tabs([{ id: 1, taskId: 'task', title: 'Review', url: 'https://example.test/', owner: 'agent', active: true }]);
  await step('Clicked: one');
  await stop.focus();
  await step('Clicked: two');
  await page.keyboard.press('Enter');
  await stop.getByText('Click again to stop').waitFor();
  await step('Clicked: three');
  assert.match(await stop.innerText(), /click again/i, 'the first press is not forgotten');
  await page.keyboard.press('Enter');
  assert.deepEqual((await calls()).filter(([name]) => name === 'apiPost').map(([, path]) => path), ['/api/tasks/task/stop']);
  // A request that waits since yesterday does not look like one of this morning.
  const asked = new Date(Date.now() - day);
  await page.evaluate(`heard.onHumanHelp([{ id: 'h', status: 'pending', kind: 'login', reason: 'Sign in', client: { kind: 'codex' }, createdAt: '${asked.toISOString()}' }])`);
  await page.locator('#p-needs').getByText(asked.toLocaleDateString('en', { month: 'short', day: 'numeric' })).waitFor();
});

test('the window writes its times in the zone that was chosen in the settings', async t => {
  const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') });
  t.after(() => browser.close());
  const page = await browser.newPage({ timezoneId: 'America/New_York' });
  const help = { id: 'help', status: 'pending', page: 1, kind: 'login', reason: 'The site wants a new sign-in', createdAt: '2026-01-05T16:30:00Z' };
  await loadShell(page, `{ info: async () => ({}), getPanel: async () => true, list: async () => [{ id: 1, title: 'Review', url: 'https://example.test/', owner: 'agent', active: true }],
    apiGet: async path => { const answer = { '/api/settings': { uiTimezone: 'Asia/Tokyo' }, '/api/human-help': [${JSON.stringify(help)}] }[path]; if (!answer) throw new Error('none'); return answer; } }`);
  assert.match(await page.locator('p', { hasText: help.reason }).innerText(), /01:30:00/);
});

test('a task that has ended is not brought back by an answer that was on its way', async t => {
  const { page } = await openShell(t);
  const task = { id: 'task', name: 'Review', status: 'working', client: { kind: 'codex', label: 'Codex' }, startedAt: new Date().toISOString() };
  await page.evaluate(`agentShell.apiGet = async path => { if (!path.startsWith('/api/tasks?')) throw new Error('none'); await new Promise(done => { globalThis.answer = done; }); return { tasks: [${JSON.stringify(task)}] }; };
    heard.onTabs([{ id: 1, taskId: 'task', title: 'Review', url: 'https://example.test/', owner: 'agent', active: true }]);
    heard.onApiEvent({ type: 'task', data: ${JSON.stringify({ ...task, status: 'done', endedAt: new Date().toISOString() })} });`);
  await page.locator('#ai-pill.idle').waitFor();
  // Finish the older query only after the event has rendered, then force a synchronous repaint.
  await page.evaluate('answer()');
  await page.evaluate(`heard.onTabs([]);
    heard.onTabs([{ id: 1, taskId: 'task', title: 'Review', url: 'https://example.test/', owner: 'agent', active: true }]);`);
  assert.match(await page.locator('#ai-pill').innerText(), /done/i);
  assert.ok(await page.locator('#ring').isHidden(), 'and no agent is said to be at work in it');
});

test('one press answers one question of the card', async t => {
  const { page } = await openShell(t);
  await page.addInitScript(`globalThis.decided = []; globalThis.waymarkConfirm = { onShow: show => { globalThis.show = show; }, reportSize() {}, decide: ({ requestId, decision }) => { decided.push([requestId, decision]); if (requestId === 'one') show(ask('two', 'Pay 480')); } };
    globalThis.ask = (requestId, summary) => ({ requestId, summary, reasons: [], url: 'https://shop.test/', timeoutMs: 30000, pendingCount: 1, text: { locale: 'en', dir: 'ltr', title: 'Confirm', allow: 'Allow once', deny: 'Deny', takeover: 'Deny and take over', secs: '{0} s', paused: 'paused' } });`);
  await page.goto('http://shell.test/confirm-pill.html');
  const allow = page.locator('#btn-allow'), decided = () => page.evaluate('decided');
  for (const press of [() => allow.dblclick({ delay: 60 }), async () => { await page.keyboard.down('Control'); for (let i = 0; i < 4; i++) await page.keyboard.down('Enter'); await page.keyboard.up('Enter'); await page.keyboard.up('Control'); }]) {
    await page.evaluate(`decided.length = 0; show(ask('one', 'Publish'))`);
    await allow.click({ trial: true });
    await press();
    await page.waitForTimeout(200);
    assert.deepEqual(await decided(), [['one', 'allow']], 'nobody has read the second one yet');
    await allow.click();
    assert.deepEqual(await decided(), [['one', 'allow'], ['two', 'allow']]);
  }
});

test('the tabs of many tasks that are over get their names from one answer, and nobody looks for the steps of any', async t => {
  const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await loadShell(page);
  await page.evaluate(`globalThis.asked = [];
    agentShell.apiGet = async path => {
      asked.push(path);
      const ids = new URL(path, 'http://shell.test').searchParams.get('ids')?.split(',') ?? [];
      return { tasks: ids.filter(id => id !== 'gone').map(id => ({ id, name: 'Work ' + id, status: 'done', client: { kind: 'codex', label: 'Codex' } })) };
    };
    globalThis.tabs = Array.from({ length: 41 }, (_, i) => ({ id: i + 1, title: 'Page ' + i, url: 'https://site-' + i + '.test/', owner: 'agent', client: { kind: 'codex', label: 'Codex' }, active: false, ...(i ? { taskId: i === 40 ? 'gone' : 'old' + i, groupId: 'g' + i } : { active: true, owner: 'user' }) }));
    heard.onTabs(tabs);`);
  const names = page.locator('#tabs .gchip.ended .gname');
  await names.nth(38).waitFor({ state: 'attached' });
  assert.equal(await names.count(), 39);
  assert.equal(await page.locator('#tabs .gchip[data-group=g7] .gname').textContent(), 'Work old7');
  // Nor is a task that nobody knows asked for with every change of a tab.
  await page.evaluate("heard.onTabs(tabs.map(tab => ({ ...tab, title: tab.title + '!' })))");
  await page.locator('#tabs .tab .title').getByText('Page 0!').waitFor();
  const asked = (await page.evaluate('asked') as string[]).filter(path => path.startsWith('/api/tasks'));
  assert.equal(asked.filter(path => path.includes('ids=')).length, 1, asked.join('\n'));
  assert.deepEqual(asked.filter(path => path.startsWith('/api/tasks/')), []);
});
