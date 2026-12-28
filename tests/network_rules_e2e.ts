// The page of the network rules (#388) and the progress of a test (#390) in the real console, on a touch phone and a wide
// desktop, against a small server that keeps rules as /api/network does.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { reading } from './fixtures/consoleChecks.js';
import { consoleLoad, serveConsole } from './fixtures/consoleLoad.js';

const output = process.env.WAYMARK_E2E_SHOTS || resolve('.wm-e2e-shots');
mkdirSync(output, { recursive: true });
const GB = 1024 ** 3;
const PRESETS = [
  { id: 'system', underlay: 'system', rules: [] },
  { id: 'no-vpn', underlay: 'direct', rules: [{ underlay: 'direct' }] },
  { id: 'save-vpn', underlay: 'direct', rules: [{ when: { purpose: 'download' }, underlay: 'direct' }, { when: { purpose: 'browser' }, underlay: 'direct', fallback: ['system'] }] },
  { id: 'through', underlay: 'via:first', rules: [{ underlay: 'via:first' }], needs: 'hop' }
];

/** Rules as the server keeps them; `refuse` is the reason the next change is turned down for. */
function rulesServer(load: ReturnType<typeof consoleLoad>) {
  const network = load.network as Record<string, any>;
  Object.assign(network, {
    adapters: { system: 'Meta', physical: 'WLAN', virtual: true, interfaces: ['Meta', 'WLAN', 'Ethernet'], choices: [{ name: 'WLAN', virtual: false }, { name: 'Ethernet', virtual: false }, { name: 'Meta', virtual: true }] },
    warning: 'System exits are carried by a VPN adapter.', profileUnderlays: { 'acct-02': 'interface:Ethernet' },
    traffic: { day: '2026-12-27', roads: [{ road: 'system', adapter: 'Meta', virtual: true, up: 80_000_000, down: 1.9 * GB }, { road: 'direct', adapter: 'WLAN', virtual: false, up: 9_000_000, down: 400_000_000, rule: 1 }, { road: 'direct', adapter: 'WLAN', virtual: false, up: 0, down: 20_000_000, rule: 2, limit: { used: 20_000_000 } }] }
  });
  for (const profile of network.profiles) if (profile.route.startsWith('pool:')) profile.path = { underlay: 'system', adapter: 'Meta' };
  const kept = { rules: [] as any[], hops: {} as Record<string, any>, underlay: 'system' }, server = { kept, refuse: undefined as undefined | Record<string, unknown>, sent: [] as any[] };
  return Object.assign(server, {
    answer(body: any): { status?: number; json: unknown } | undefined {
      if (body?.action === 'rules') {
        if (body.op !== 'get') server.sent.push(body);
        if (body.op === 'get') return { json: { ...kept, presets: PRESETS } };
        if (body.op === 'test') return { json: { roads: [{ road: 'direct', adapter: 'WLAN', ok: true, ms: 38 }, { road: 'via:http-7890', ok: false, why: 'rule-hop' }, { road: 'block', ok: true }] } };
        if (body.op === 'explain') return { json: body.profile === 'default' ? { outside: 'no-pool' } : { rule: 1, path: { underlay: 'direct', adapter: 'WLAN', virtual: false, node: 'HK node 2', region: 'HK' }, next: ['system'], limited: { bytesPerDay: 2 * GB, used: 0.4 * GB, then: 'next' } } };
        if (server.refuse) { const refused = server.refuse; server.refuse = undefined; return { status: 409, json: { error: 'refused', ...refused } }; }
        Object.assign(kept, { rules: body.rules, hops: body.hops, underlay: body.underlay });
        network.warning = kept.rules.length || kept.underlay !== 'system' ? undefined : 'x';
        return { json: { ...kept } };
      }
      if (body?.action === 'settings' && 'underlay' in body) { server.sent.push(body); delete network.profileUnderlays[body.profile]; return { json: {} }; }
      if (body?.action === 'test') { network.job = { id: 'j', state: 'running', done: 40, total: 184, startedAt: new Date().toISOString() }; return { json: { job: network.job } }; }
      return undefined;
    }
  });
}

const browser = await chromium.launch({ executablePath: resolveBrowserExecutable('auto'), headless: true, args: ['--disable-gpu'] });
const only = process.argv.slice(2);
try {
  for (const [form, language, theme] of [['phone', 'zh-CN', 'light'], ['desktop', 'zh-CN', 'light'], ['phone', 'de', 'dark'], ['desktop', 'en', 'dark']] as const) {
    const name = `${form}-${language}`;
    if (only.length && !only.includes(name)) continue;
    const touch = form === 'phone', load = consoleLoad(1), server = rulesServer(load), errors: string[] = [];
    load.theme = theme;
    const context = await browser.newContext({ viewport: touch ? { width: 375, height: 812 } : { width: 1366, height: 850 }, isMobile: touch, hasTouch: touch, colorScheme: theme, locale: language });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript('globalThis.__name = value => value');
    await serveConsole(page, load, language);
    await page.route('**/api/network**', async route => {
      const request = route.request(), answer = request.method() === 'POST' ? server.answer(request.postDataJSON()) : undefined;
      return answer ? await route.fulfill(answer) : await route.fallback();
    });
    const shot = (what: string, fullPage = false) => page.screenshot({ path: join(output, `rules-${what}-${name}.png`), fullPage });
    await page.goto('http://waymark.test/home#/rules');
    await page.locator('.nr-presets').waitFor();
    const rows = page.locator('.nr-rules>li:not(.rest)'), last = () => server.sent.at(-1), sent = () => server.sent.length;
    const until = async (count: number) => { for (let i = 0; server.sent.length < count && i < 80; i++) await page.waitForTimeout(50); assert.ok(server.sent.length >= count, `${name}: nothing was sent`); };
    /** What was saved can be taken back for some seconds, at the foot of the page; whoever goes on waits for it or not. */
    const quiet = () => page.locator('#toast').evaluate(toast => { (toast as HTMLElement).hidden = true; });
    const tap = async (selector: string) => { const at = page.locator(selector).first(); if (touch) await at.tap(); else await at.click(); };
    await fits(page, name, touch);
    assert.match(await page.locator('.nr-now').innerText(), /Meta/);
    assert.equal(await page.locator('.nr-now p.warn').count(), 1, 'it is said that the VPN pays for the pool');
    assert.equal(await page.locator('.nr-used li').count(), 2, 'one line for a road, however many rules use it');
    assert.equal(await page.locator('[role=radio][aria-checked=true]').getAttribute('data-id'), 'system');
    await shot('start', true);

    // One press on a way, and it can be taken back.
    let before = sent();
    await tap('[data-id="save-vpn"]');
    await until(before + 1);
    assert.deepEqual([last().op, last().underlay, last().rules.length], ['set', 'direct', 2]);
    await page.locator('[role=radio][data-id="save-vpn"][aria-checked=true]').waitFor();
    assert.equal(await rows.count(), 2);
    await page.locator('#toast button').waitFor();
    await tap('#toast button');
    await until(before + 2);
    assert.deepEqual([last().underlay, last().rules], ['system', []]);
    await page.locator('[role=radio][data-id="system"][aria-checked=true]').waitFor();
    await tap('[data-id="save-vpn"]');
    await until(before + 3);
    await page.locator('[role=radio][data-id="save-vpn"][aria-checked=true]').waitFor();

    // A rule of one's own: sites, a road, a proxy typed in as the second one, and a limit.
    await tap('[data-do=add]');
    const box = page.locator('#nr-form');
    await box.waitFor();
    assert.equal(await box.locator('[data-road]').count(), 2, 'a road, and an empty place for the next');
    await box.locator('[name=sites]').fill('https://douyin.com/user/1\n*.douyinpic.com');
    await box.locator('[data-road]').nth(1).selectOption('new-port');
    await box.locator('[data-port]').fill('7890');
    assert.equal(await box.locator('[data-road]').count(), 3);
    await box.locator('[name=most]').fill('2');
    await box.locator('[name=then]').selectOption('next');
    // A name is no duty: without one the rule says what it is about.
    const called = language === 'zh-CN' ? '抖音' : language === 'de' ? 'Videos' : '';
    if (called) await box.locator('[name=name]').fill(called);
    await dialogFits(page, name, touch);
    await shot('form');
    server.refuse = { reason: 'rule-hop', hop: 'http-7890', port: 7890 };
    before = sent();
    await box.locator('.btn.primary').click();
    await box.locator('#nw-err:not([hidden])').waitFor();
    assert.match(await box.locator('#nw-err').innerText(), /127\.0\.0\.1:7890/, 'why, in words');
    assert.equal(await box.locator('[name=most]').inputValue(), '2', 'nothing has to be typed twice');
    await shot('refused');
    await box.locator('.btn.primary').click();
    await box.waitFor({ state: 'hidden' });
    assert.deepEqual(last().rules[2], { ...(called ? { name: called } : {}), when: { domainSuffix: ['douyin.com', 'douyinpic.com'] }, underlay: 'direct', fallback: ['via:http-7890'], limit: { bytesPerDay: 2 * GB, then: 'next' } });
    assert.deepEqual(last().hops, { 'http-7890': { type: 'http', port: 7890 } });
    assert.equal(await page.locator('[role=radio][aria-checked=true]').count(), 0, 'no preset any more');

    // Its place, off and on, and away again with the proxy that only it had named.
    await quiet();
    await page.locator('.nr-rules [data-do=more]').nth(2).click();
    await page.locator('.menu button').nth(1).click();
    await until(before + 3);
    assert.equal(last().rules[1].limit.then, 'next', 'one place up');
    // What the rule has used is its own, not what went the same way without a rule.
    await rows.nth(1).getByText('19.07 MB').waitFor();
    await rows.nth(1).getByText('7890').waitFor();
    await rows.nth(0).locator('input[type=checkbox]').evaluate((input: HTMLInputElement) => input.click());
    await until(before + 4);
    assert.equal(last().rules[0].enabled, false);
    await page.locator('.nr-rules li.off').waitFor();
    await quiet();
    assert.equal(await page.evaluate(() => document.querySelectorAll('.nr-rules .rest').length), 2, 'the account with a road of its own, and the rest');
    await fits(page, name, touch);
    await page.locator('.nr-rules').scrollIntoViewIfNeeded();
    await page.waitForTimeout(200);
    await shot('own', true);
    // Editing keeps what the form has no field for changed: the rule stays off.
    await page.locator('.nr-rules [data-do=edit]').first().click();
    await box.locator('.btn.primary').click();
    await until(before + 5);
    assert.deepEqual(last().rules[0], { enabled: false, when: { purpose: 'download' }, underlay: 'direct' });

    // What an address would do, and which roads answer.
    await box.waitFor({ state: 'hidden' });
    await quiet();
    await page.locator('#nr-try [name=url]').fill('www.douyin.com/video/1');
    await page.locator('#nr-try .btn.primary').click();
    await page.locator('#nr-said .nr-flow').waitFor();
    assert.equal(last().url, 'https://www.douyin.com/video/1');
    assert.match(await page.locator('#nr-said').innerText(), /WLAN[\s\S]*HK node 2[\s\S]*www\.douyin\.com/);
    await page.locator('#nr-said').scrollIntoViewIfNeeded();
    await fits(page, name, touch);
    await shot('explain');
    await page.locator('#nr-try [name=profile]').selectOption('default');
    await page.locator('#nr-try .btn.primary').click();
    await page.locator('#nr-said a').waitFor();
    await page.locator('[data-do=check]').click();
    await page.locator('.nr-roads .bad').waitFor();
    await shot('roads');

    // The rest, the account of its own, a preset over rules of one's own asks first, and the last rule goes.
    before = sent();
    await page.locator('#nr-rest').selectOption('interface:Ethernet');
    await until(before + 1);
    assert.equal(last().underlay, 'interface:Ethernet');
    await quiet();
    await page.locator('[data-do=apart]').click();
    await until(before + 2);
    assert.deepEqual(last(), { action: 'settings', profile: 'acct-02', underlay: null });
    await page.locator('[data-do=apart]').waitFor({ state: 'detached' });
    await tap('[data-id="through"]');
    await page.locator('.dialog [data-dlg="1"]').click();
    await page.locator('#nr-hop [data-port]').fill('7891');
    await dialogFits(page, name, touch);
    await shot('hop');
    await page.locator('#nr-hop .btn.primary').click();
    await until(before + 3);
    assert.deepEqual([last().rules, last().hops, last().underlay], [[{ underlay: 'via:first' }], { first: { type: 'http', port: 7891 } }, 'via:first']);
    await page.locator('[role=radio][data-id="through"][aria-checked=true]').waitFor();

    // Each wait is said as what it is, a limit counts the road it is for, and an account with a proxy of its own keeps that one.
    const net = load.network as any, pooled = net.profiles.filter((one: any) => one.route.startsWith('pool:')), usual = { traffic: net.traffic, paths: pooled.map((one: any) => one.path) };
    Object.assign(server.kept, { rules: [{ underlay: 'direct', fallback: ['system'], limit: { bytesPerDay: 2 * GB, then: 'next' } }], hops: { first: { type: 'socks5', port: 1080 } }, underlay: 'system' });
    net.profileUnderlays = { 'acct-02': 'via:first' };
    pooled.forEach((one: any, i: number) => { one.path = [{ underlay: 'block', waiting: true, held: 'rule' }, { underlay: 'direct', adapter: 'WLAN', waiting: true, held: 'node' }, { underlay: 'interface:Meta', adapter: 'Meta', virtual: true }][i] ?? { underlay: 'via:first', firstHop: 'first' }; });
    net.traffic = { day: '2026-12-27', roads: [{ road: 'direct', adapter: 'WLAN', virtual: false, up: 0, down: 100 * 1024 ** 2, rule: 1, limit: { bytesPerDay: 2 * GB, then: 'next', used: 100 * 1024 ** 2 } }, { road: 'system', adapter: 'Meta', virtual: true, up: 0, down: 80 * 1024 ** 2, rule: 1 }] };
    await page.goto('http://waymark.test/home#/proxies');
    await page.goto('http://waymark.test/home#/rules');
    await page.locator('.nr-rules .sub', { hasText: '100 MB' }).first().waitFor();
    assert.equal(await page.locator('.nr-now p.warn').count(), 3, 'one account over the VPN, one that a rule keeps in, one whose node does not answer');
    assert.match(await page.locator('.nr-now').innerText(), language === 'zh-CN' ? /1 个账号从 VPN 走[\s\S]*连不上节点[\s\S]*规则不让/ : /VPN/);
    await fits(page, name, touch);
    await shot('waits');
    before = sent();
    await tap('[data-id="through"]');
    await page.locator('.dialog [data-dlg="1"]').click();
    await page.locator('#nr-hop [data-port]').fill('7891');
    await page.locator('#nr-hop .btn.primary').click();
    await until(before + 1);
    assert.deepEqual([last().rules, last().hops, last().underlay], [[{ underlay: 'via:first-2' }], { first: { type: 'socks5', port: 1080 }, 'first-2': { type: 'http', port: 7891 } }, 'via:first-2']);
    await page.locator('[role=radio][data-id="through"][aria-checked=true]').waitFor();
    await quiet();
    pooled.forEach((one: any, i: number) => { one.path = usual.paths[i]; });
    Object.assign(net, { traffic: usual.traffic, profileUnderlays: {} });

    // The proxies: that the VPN pays, with a way there, and how far a test is until it is done.
    server.kept.underlay = 'system';
    // Counts that could not be saved are said to be uncertain.
    (load.network as any).meterError = true;
    await page.goto('http://waymark.test/home#/proxies');
    await page.goto('http://waymark.test/home#/rules');
    await page.locator('.nr-now .warn', { hasText: /traffic record|流量记录|Aufzeichnung des Verkehrs/ }).waitFor();
    await fits(page, name, touch);
    await shot('uncertain');
    (load.network as any).meterError = false;
    (load.network as any).warning = 'x';
    await page.goto('http://waymark.test/home#/proxies');
    await page.locator('.wl-notes a[href="#/rules"]').waitFor();
    await page.locator('.wl-top [data-do=test]').click();
    await page.locator('.px-run').waitFor();
    assert.match(await page.locator('.px-run').innerText(), /40.*184/);
    await fits(page, name, touch);
    await shot('testing');
    (load.network as any).job.done = 150;
    await page.waitForFunction(() => /150/.test(document.querySelector('.px-run')?.textContent ?? ''), undefined, { timeout: 6000 });
    Object.assign((load.network as any).job, { state: 'complete', done: 184, finishedAt: new Date().toISOString() });
    await page.locator('.px-run').waitFor({ state: 'detached' });

    // An account that keeps no sign-ins may leave through a node of a public list (#378), and its pane says which way.
    Object.assign(load.nodes[3], { publicList: 1 });
    (load.network as any).publicLists = [{ publicList: 1, provider: 'lists.example', nodes: 1 }];
    const made: any[] = [];
    await page.route('**/api/profiles**', async route => { const request = route.request(); if (request.method() !== 'GET') made.push([request.method(), new URL(request.url()).pathname, request.postDataJSON()]); await route.fulfill({ json: request.method() === 'GET' ? { trash: [] } : {} }); });
    await page.goto('http://waymark.test/home#/network');
    await page.locator('.wl-top [data-do=new]').click();
    const fresh = page.locator('#profile-create-form');
    await fresh.locator('summary').click();
    assert.equal(await fresh.locator('#prof-new-exit [value=public]').count(), 0, 'an account with sign-ins is not offered it');
    await fresh.locator('#prof-new-label').fill('Visitor');
    await fresh.locator('#prof-new-anon').check();
    await fresh.locator('#prof-new-exit').selectOption('public');
    await fresh.locator('#prof-new-anon').scrollIntoViewIfNeeded();
    await dialogFits(page, name, false);
    await shot('visitor');
    await fresh.locator('#prof-new-submit').click();
    await fresh.waitFor({ state: 'hidden' });
    assert.deepEqual(made[0], ['POST', '/api/profiles', { name: 'visitor', anonymous: true }]);
    assert.equal(made[1][2].proxy, 'pool:public');
    await page.goto('http://waymark.test/home#/network?open=acct-03');
    assert.match(await page.locator('.wl-pane .wl-dl').innerText(), /VPN.*Meta/);
    await shot('account');
    // An account that wants no node can still keep to the rules, and so go around the VPN.
    if (!touch) {
      await page.locator('.wl-pane [data-do=exit]').first().click();
      await page.locator('.nw-opt[data-node=none]').scrollIntoViewIfNeeded();
      await shot('exit');
      await page.locator('.nw-opt[data-node=none]').click();
      await page.locator('.nw-pick').waitFor({ state: 'detached' });
    }
    assert.deepEqual(errors, []);
    await context.close();
    console.log(`${name}: ok`);
  }
  console.log('Network rules: PASS');
} finally { await browser.close(); }

/** Nothing runs out of the window, a finger finds everything, and every word can be read. */
async function fits(page: Page, name: string, touch: boolean) {
  await page.locator('#toast').evaluate(toast => { (toast as HTMLElement).hidden = true; });
  const seen = await page.evaluate(touch => {
    const shown = (el: Element) => (el as HTMLElement).checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }), inside = [...document.querySelectorAll('#view *')].filter(shown);
    const outside = inside.filter(el => { const box = el.getBoundingClientRect(); return box.width > 1 && box.right > innerWidth + 1 && !el.closest('.pg-views,.wl-chips'); }).map(el => `${el.localName}.${el.getAttribute('class')}`);
    const small = !touch ? [] : inside.filter(el => el.matches('button,select,input:not([type=checkbox]),label.switch')).filter(el => { const { width, height } = el.getBoundingClientRect(); return height < (el.matches('.switch') ? 26 : 43.5) || width < 31.5; }).map(el => el.getAttribute('aria-label') || el.textContent!.trim().slice(0, 20));
    const cut = inside.filter(el => el.matches('.nr button,.nr h2,.nr span,.nr small') && !el.matches('.sr') && el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).display !== 'inline').map(el => `${el.className}: ${el.textContent!.trim().slice(0, 30)}`);
    return { over: document.documentElement.scrollWidth > innerWidth + 1, outside, small, cut };
  }, touch);
  assert.deepEqual(seen, { over: false, outside: [], small: [], cut: [] }, name);
  const { faint } = await reading(page);
  assert.deepEqual(faint, [], name);
}
async function dialogFits(page: Page, name: string, touch: boolean) {
  assert.deepEqual(await page.evaluate(touch => {
    const box = document.querySelector('#layer .dialog')!, { left, right } = box.getBoundingClientRect(), parts = [...box.querySelectorAll('*')].filter(el => (el as HTMLElement).checkVisibility());
    return { over: left < -1 || right > innerWidth + 1 || box.scrollWidth > box.clientWidth + 1, small: !touch ? [] : parts.filter(el => el.matches('button,select,input,textarea') && el.getBoundingClientRect().height < 43.5).map(el => el.outerHTML.slice(0, 80)) };
  }, touch), { over: false, small: [] }, name);
}
