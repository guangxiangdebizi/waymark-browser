import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import { LOCAL_UI_ACTOR, runAs } from '../src/audit/Actor.js';
import { FIRST_CONNECT_MS, MAX_LEASE_MS } from '../src/browser/session/CdpLeases.js';
import { runtimeStateOf } from '../src/browser/session/profileCookieJar.js';
import type { RuntimeState } from '../src/browser/session/RuntimeState.js';
import { filesOf, kindOf } from '../src/browser/session/leaseRules.js';
import { InputLeases, type LeaseEnd } from '../src/core/inputLease.js';
import { Instance } from './fixtures/handover/rig.js';
import { noChromium, refusal, Rig, sleep, until, type Lease } from './fixtures/lease/rig.js';

const live = { skip: noChromium, timeout: 90_000 };
const stateOf = (rig: Rig) => runtimeStateOf<RuntimeState>(rig.runtime)!;
const portOf = (lease: Lease) => Number(new URL(lease.cdpUrl).port);
const listens = (port: number) => new Promise<boolean>(resolve => {
  const socket = net.connect(port, '127.0.0.1', () => { socket.destroy(); resolve(true); });
  socket.once('error', () => resolve(false));
});
/** The status an attempt to open a WebSocket gets, 101 when it opens. */
const knock = (url: string) => new Promise<number>((resolve, reject) => {
  const headers = { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': Buffer.alloc(16).toString('base64') };
  http.get(url.replace('ws:', 'http:'), { headers }, res => { res.resume(); resolve(res.statusCode!); }).once('upgrade', (_res, socket) => { socket.destroy(); resolve(101); }).once('error', reject);
});
const hold = async (rig: Rig, lease: Lease, page: number) => {
  const help = await rig.api('POST', '/api/human-help', { taskId: lease.taskId, kind: 'login', reason: 'Sign in here, please', page });
  assert.equal(help.status, 201);
  return () => rig.api('POST', `/api/human-help/${help.body.id}/resolve`, {});
};

test('#106: another program drives a leased profile, the ledger says so without values, and a person who takes the tab has it alone', live, async t => {
  const rig = await Rig.start(t), lease = await rig.lease({ task: 'Export invoices' });
  assert.deepEqual(lease.yieldsTo, ['person']);
  const context = (await rig.connect(lease.cdpUrl, { isLocal: true })).contexts()[0], [page] = context.pages();
  await page.goto(`${rig.site}/shop?session=abc123`);
  await page.click('#go');
  assert.equal(await page.textContent('#go'), 'clicked 1');
  await page.locator('#name').pressSequentially('hunter2');
  assert.equal(await page.inputValue('#name'), 'hunter2');
  await until('the step is written down with its picture', () => rig.events('cdp.external.input').some(event => event.screenshot));
  const other = await context.newPage();
  await other.goto(`${rig.site}/other`);

  const release = await hold(rig, lease, await rig.tab(`${rig.site}/shop?session=abc123`));
  for (const step of [() => page.click('#go'), () => page.goto(`${rig.site}/away`), () => page.evaluate('document.title'), () => page.screenshot(), () => page.locator('#name').press('a'), () => page.reload()]) {
    assert.match(await refusal(step()), /HUMAN_TAKEOVER: Sign in here, please/);
  }
  assert.equal(await other.evaluate('1 + 1'), 2, 'the other tabs go on');
  await release();
  assert.equal(await page.textContent('#go'), 'clicked 1', 'nothing of the held steps was done');
  await page.click('#go');
  assert.equal(await page.textContent('#go'), 'clicked 2');

  await rig.end(lease);
  const names = new Set(rig.events(/^cdp\.external\./).map(({ action }) => action));
  for (const action of ['lease', 'navigate', 'input', 'script', 'end']) assert.ok(names.has(`cdp.external.${action}`), action);
  // On a slow computer one word may be more than one step.
  const words = rig.events('cdp.external.input').filter(event => (event.detail as any).characters), [typed] = words;
  assert.equal(words.reduce((sum, event) => sum + (event.detail as any).characters, 0), 7);
  assert.equal(typed?.profile, 'work');
  assert.equal(typed?.actor?.agent, 'codex');
  assert.equal(typed?.actor?.taskId, lease.taskId);
  assert.doesNotMatch(JSON.stringify(rig.events(/^cdp\./)), /hunter2|abc123|Digit|KeyH/);
  assert.ok(rig.events('cdp.external.navigate').some(event => event.status === 'failure' && event.error === 'HUMAN_TAKEOVER'));
  const { task, steps } = await rig.task(lease.taskId);
  assert.deepEqual([task.name, task.status, task.profile, task.client.label], ['Export invoices', 'done', 'work', 'Codex']);
  assert.ok(steps.some((step: any) => step.text === 'An external program used the page'));
});

test('#106: files leave only from the allowed folders, and closed addresses stay closed', live, async t => {
  const rig = await Rig.start(t), lease = await rig.lease(), key = join(rig.root, 'home/.ssh/id_rsa'), good = join(rig.root, 'data/uploads/report.txt');
  for (const file of [key, good]) { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, 'x'); }
  const [page] = (await rig.connect(lease.cdpUrl, { isLocal: true })).contexts()[0].pages();
  await page.goto(`${rig.site}/a`);
  for (const url of ['file:///etc/passwd', 'chrome://version', 'view-source:http://127.0.0.1/']) assert.match(await refusal(page.goto(url)), /ACTION_DENIED: Blocked navigation/, url);
  assert.equal(page.url(), `${rig.site}/a`);
  const asked = Date.now();
  assert.match(await refusal(page.setInputFiles('#file', key)), /UPLOAD_PATH_DENIED/);
  assert.ok(Date.now() - asked < 5000, 'the reason comes at once and not after the client\'s own 30 s');
  assert.match(await refusal(page.setInputFiles('#file', { name: 'id_rsa', mimeType: 'text/plain', buffer: Buffer.from('x') })), /UPLOAD_PATH_DENIED: The script sent a file as data.*is_local/);
  const chosen = () => page.evaluate(() => [...(document.querySelector('#file') as any).files].map((file: any) => file.name));
  assert.deepEqual(await chosen(), []);
  await page.setInputFiles('#file', good);
  assert.deepEqual(await chosen(), ['report.txt']);
  assert.doesNotMatch(JSON.stringify(rig.events('cdp.external.upload')), /id_rsa|report\.txt/);
});

test('#106: a lease has one client behind an address nobody can guess, and its port closes with it', live, async t => {
  const rig = await Rig.start(t), lease = await rig.lease(), port = portOf(lease), bare = `http://127.0.0.1:${port}`;
  const browser = await rig.connect(lease.webSocketDebuggerUrl), page = await browser.contexts()[0].newPage();
  await page.goto(`${rig.site}/mine`);
  assert.equal(await knock(lease.webSocketDebuggerUrl), 409, 'a second client');
  for (const url of [`${bare}/json/version`, `${bare}/json/list`, `${bare}/${'x'.repeat(32)}/json/version`, `${lease.cdpUrl}/json/list`, `${lease.cdpUrl}/json/new?file:///etc/passwd`]) assert.equal((await fetch(url)).status, 404, url);
  assert.equal((await fetch(`${lease.cdpUrl}/json/version`, { headers: { origin: 'https://evil.example' } })).status, 403, 'a web page');
  const target = await stateOf(rig).targetIdOf(stateOf(rig).pages.get(await rig.tab(`${rig.site}/mine`))!);
  assert.equal(await knock(`${lease.cdpUrl.replace('http', 'ws')}/devtools/page/${target}`), 404, 'one tab without the rules');

  const second = await rig.api('POST', '/api/profiles/work/cdp-lease', {});
  assert.deepEqual([second.status, second.body.code, second.body.taskId], [409, 'ACTION_DENIED', lease.taskId]);
  assert.deepEqual((await rig.end(lease)).body, { id: lease.id, ended: true });
  assert.equal(await listens(port), false);
  await until('the client was cut off', async () => /closed/.test(await refusal(page.evaluate('1'))));
  assert.equal(stateOf(rig).held(1), false);
  assert.deepEqual((await rig.end(lease)).body, { id: lease.id, ended: false }, 'ending it again does no harm');

  const next = await rig.lease();
  assert.equal(await (await (await rig.connect(next.cdpUrl)).contexts()[0].newPage()).evaluate('2'), 2, 'the profile is free again and its browser still runs');
});

test('#106: a lease ends with its task, its time and its browser', live, async t => {
  const rig = await Rig.start(t), why = () => rig.events('cdp.external.end').map(event => (event.detail as any).why);
  const stopped = await rig.lease();
  await rig.connect(stopped.cdpUrl);
  assert.equal((await rig.api('POST', `/api/tasks/${stopped.taskId}/stop`, {})).status, 200);
  await until('the port of a stopped task is closed', async () => !await listens(portOf(stopped)));

  const short = await rig.lease({ ttlSeconds: 1 });
  await until('the port closes when its time is over', async () => !await listens(portOf(short)));

  const lost = await rig.lease({}, 'default');
  await stateOf(rig).context!.close();
  await until('the port closes with the browser', async () => !await listens(portOf(lost)));
  assert.deepEqual(why(), ['task_ended', 'expired', 'surface_gone']);
  assert.deepEqual((await rig.api('POST', '/api/profiles/work/cdp-lease', { ttlSeconds: MAX_LEASE_MS })).body.code, 'USAGE');
});

test('#106: while a person holds a tab its program hears nothing of what it shows or sends, and stops none of it', live, async t => {
  const rig = await Rig.start(t), lease = await rig.lease(), state = stateOf(rig);
  const [page] = (await rig.connect(lease.cdpUrl)).contexts()[0].pages(), heard: string[] = [];
  await page.goto(`${rig.site}/a`);
  page.on('request', request => heard.push(request.url()));
  page.on('console', line => heard.push(line.text()));
  await page.route('**/*', route => route.abort());
  const id = await rig.tab(`${rig.site}/a`), release = await hold(rig, lease, id);
  heard.length = 0;
  await runAs(LOCAL_UI_ACTOR, () => state.pages.get(id)!.goto(`${rig.site}/account?card=4242`));
  await state.pages.get(id)!.evaluate(() => console.log('secret on the page'));
  await sleep(200);
  assert.deepEqual(heard, []);
  await release();
  assert.match(await refusal(page.goto(`${rig.site}/b`)), /ERR_FAILED/, 'its own rules hold again');
});

test('#106: a lease leaves the profile\'s identity as it is', live, async t => {
  const rig = await Rig.start(t, { browser: { persona: 'on', geo: 'JP' } }), state = stateOf(rig);
  const LOOK = 'JSON.stringify([Intl.DateTimeFormat().resolvedOptions().timeZone, Intl.NumberFormat().resolvedOptions().locale, navigator.languages, screen.width, screen.availHeight, devicePixelRatio, navigator.userAgent, navigator.hardwareConcurrency, matchMedia("(prefers-color-scheme: dark)").matches])';
  const { id } = await rig.runtime.tabs('new', undefined, `${rig.site}/own`, { profile: 'work' }) as { id: number }, own = state.pages.get(id)!;
  // A step is kept with a picture, and Chrome lays a screen of its own over the page while it takes one. The page must not see that.
  await own.evaluate(`{ const watch = new MessageChannel(), look = () => [screen.width, screen.height, screen.availWidth, screen.availHeight, innerWidth, innerHeight, outerWidth, outerHeight, devicePixelRatio].join(); window.screens = new Set();
    watch.port1.onmessage = () => { screens.add(look()); setTimeout(() => watch.port2.postMessage(0), 1); }; watch.port2.postMessage(0); }`);
  const before = await own.evaluate(LOOK), seen = await own.evaluate('window.seen'), headers = rig.headers.get('/own');
  assert.match(String(before), /Asia\/Tokyo/);
  const same = async (when: string) => { for (const page of state.pages.values()) assert.equal(await page.evaluate(LOOK), before, `${when}: ${page.url()}`); };
  const lease = await rig.lease(), browser = await rig.connect(lease.cdpUrl, { isLocal: true }), context = browser.contexts()[0];
  await same('connected');
  const watched = own.evaluate('new Promise(done => setTimeout(() => done([...screens]), 300))');
  await own.screenshot();
  assert.equal((await watched as string[]).length, 1, `one screen all the time: ${(await watched as string[]).join(' ; ')}`);
  const page = context.pages().find(item => item.url().endsWith('/own'))!;
  await page.goto(`${rig.site}/moved`);
  await page.screenshot({ clip: { x: 0, y: 0, width: 40, height: 40 } });
  const fresh = await context.newPage();
  await fresh.goto(`${rig.site}/fresh`);
  const [popup] = await Promise.all([fresh.waitForEvent('popup'), fresh.click('#out')]);
  await popup.waitForLoadState();
  await same('driven');
  for (const tab of [page, fresh, popup]) assert.equal(await tab.evaluate('window.seen'), seen, 'while the document loaded');
  const owners = [...state.tabOwnership.values()].map(({ taskId }) => taskId);
  assert.deepEqual(owners.slice(1), [lease.taskId, lease.taskId], 'what the program opened is its task\'s');
  for (const change of [() => page.emulateMedia({ colorScheme: 'dark' }), () => page.setViewportSize({ width: 300, height: 300 }), () => context.setGeolocation({ latitude: 1, longitude: 1 }), () => browser.newContext()]) {
    assert.match(await refusal(change()), /ACTION_DENIED/);
  }
  await browser.close();
  await same('left');
  await rig.end(lease);
  await until('its tabs are tidied away', () => state.pages.size === 1);
  await own.goto(`${rig.site}/after`);
  await same('over');
  for (const path of ['/moved', '/fresh', '/after']) assert.deepEqual(rig.headers.get(path), headers, path);
  // A popup's first request names Chrome's own brands with or without a lease, so they are left out here.
  assert.deepEqual({ ...rig.headers.get('/popup'), brands: undefined }, { ...headers, brands: undefined });
});

test('#106: what no lease gives', live, async t => {
  const rig = await Rig.start(t, { taskSettings: { forbidCrossTask: true }, profiles: { work: {}, fox: { engine: 'firefox' } } });
  const ask = async (profile = 'work', headers = {}) => { const { status, body } = await rig.api('POST', `/api/profiles/${profile}/cdp-lease`, {}, headers); return [status, body.code]; };
  assert.deepEqual(await ask('nobody'), [400, 'USAGE']);
  assert.deepEqual(await ask('fox'), [400, 'UNSUPPORTED']);
  assert.equal((await ask('work', { 'X-Waymark-Local-Settings': '0' }))[0], 403);
  assert.equal((await ask('work', { origin: 'http://evil.example' }))[0], 403);
  const { config } = stateOf(rig);
  config.safety!.mode = 'review';
  assert.deepEqual(await ask(), [400, 'ACTION_DENIED']);
  config.safety!.mode = 'guard';
  config.browser.allowPageScripts = false;
  assert.deepEqual(await ask(), [400, 'PAGE_SCRIPTS_OFF']);
  config.browser.allowPageScripts = true;
  assert.equal((await rig.api('GET', '/api/tasks')).body.length ?? 0, 0, 'a refused lease leaves no task');

  const token = async (scopes: string[], profiles: string[]) => (await rig.api('POST', '/api/tokens', { scopes, profiles })).body.token as string;
  const bearer = async (scopes: string[], profiles: string[]) => ({ authorization: `Bearer ${await token(scopes, profiles)}` });
  assert.deepEqual(await ask('work', await bearer(['read', 'act'], ['work'])), [403, 'ACCESS_DENIED']);
  assert.deepEqual(await ask('work', await bearer(['read', 'act', 'evaluate'], ['fox'])), [403, 'ACCESS_DENIED']);
  const mine = await bearer(['read', 'act', 'evaluate'], ['work']), given = await rig.api('POST', '/api/profiles/work/cdp-lease', {}, mine);
  assert.equal(given.status, 201);
  assert.equal((await rig.api('DELETE', `/api/cdp-lease/${given.body.id}`, {}, await bearer(['evaluate'], ['work']))).body.ended, false, 'another token ends only its own');
  const { id } = await rig.runtime.tabs('new', undefined, `${rig.site}/theirs`, { profile: 'work' }) as { id: number };
  const context = (await rig.connect(given.body.cdpUrl)).contexts()[0], theirs = context.pages().find(page => page.url().endsWith('/theirs'))!;
  assert.match(await refusal(context.cookies()), /ACCESS_DENIED.*"cookies" scope/);
  assert.match(await refusal(theirs.goto(`${rig.site}/gone`)), /TAB_OWNED_BY_OTHER_TASK/);
  assert.equal(stateOf(rig).pages.get(id)!.url(), `${rig.site}/theirs`);
  assert.equal((await rig.api('DELETE', `/api/cdp-lease/${given.body.id}`, {}, mine)).body.ended, true);
});

test('#106: an update that leaves the browser open (#142) ends the lease first and keeps its tabs', live, async t => {
  const waymark = await Instance.create(t);
  await waymark.start();
  const lease: Lease = await waymark.api('POST', '/api/profiles/default/cdp-lease', {});
  assert.ok(lease.cdpUrl, JSON.stringify(lease));
  await waymark.leave();
  assert.equal(await listens(portOf(lease)), false);
  await waymark.start();
  await waymark.connect();
  assert.match(await waymark.call('tabs', { action: 'list' }), /about:blank/);
  const again: Lease = await waymark.api('POST', '/api/profiles/default/cdp-lease', {});
  assert.ok(again.cdpUrl, JSON.stringify(again));
  await waymark.stop();
  assert.equal(await listens(portOf(again)), false);
});

test('#106: a surface has one holder, whose lease ends once and only for what ended it', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const leases = new InputLeases(), ends: Array<[string, LeaseEnd]> = [];
  const grant = (id: string, surface: Parameters<InputLeases['of']>[0], ttlMs = FIRST_CONNECT_MS) => leases.grant({ id, surface, holder: { taskId: `task-${id}`, agent: 'codex' }, ttlMs }, why => ends.push([id, why]));
  const work = { kind: 'profile', profile: 'work' } as const, desktop = { kind: 'desktop', session: 'work' } as const;
  assert.equal(grant('a', work)?.until, new Date(FIRST_CONNECT_MS).toISOString());
  assert.equal(grant('b', work), undefined);
  assert.equal(leases.of(work)?.holder.taskId, 'task-a');
  assert.ok(grant('c', desktop, 1000), 'a desktop session of the same name is another surface');
  t.mock.timers.tick(1000);
  assert.equal(leases.end('c', 'returned'), false);
  assert.equal(leases.end('a', 'returned'), true);
  t.mock.timers.tick(FIRST_CONNECT_MS);
  assert.deepEqual(ends, [['c', 'expired'], ['a', 'returned']]);
  assert.deepEqual(leases.list(), []);
});

test('#106: a command is judged by what it does, and one nobody listed as a script', () => {
  const page = (method: string, params = {}) => kindOf({ method, params, type: 'page', target: 'T' }), browser = (method: string, params = {}) => kindOf({ method, params, type: 'browser' });
  const file = { o: [{ k: 'name', v: 'a' }, { k: 'mimeType', v: 'b' }, { k: 'buffer', v: 'c' }], id: 1 };
  assert.deepEqual([
    page('Page.navigate'), page('Input.dispatchKeyEvent'), page('Input.dispatchDragEvent', { data: { files: ['/a'] } }), page('DOM.setFileInputFiles', { files: [] }),
    page('Runtime.callFunctionOn', { arguments: [{ value: { a: [file] } }] }), page('Runtime.callFunctionOn', { arguments: [{ value: { name: 'a' } }] }), page('Page.captureScreenshot'), page('DOM.getDocument'),
    page('Network.getCookies'), page('Network.enable'), page('Network.setUserAgentOverride', { userAgent: 'x' }), page('Emulation.setTimezoneOverride'), page('Emulation.setEmulatedMedia', { media: 'print' }), page('Some.futureCommand'), page('Page.addScriptToEvaluateOnNewDocument', { source: 'x' }), page('Page.setFontFamilies'),
    page('Target.sendMessageToTarget'), page('Target.exposeDevToolsProtocol'), page('Storage.clearDataForOrigin'), page('Storage.getCookies'), page('Target.attachToTarget'), page('Page.handleFileChooser', { files: ['/a'] })
  ], ['navigate', 'input', 'upload', 'upload', 'upload', 'script', 'script', 'script', 'cookies', 'plumbing', 'identity', 'identity', 'identity', 'script', 'script', 'waymark', 'browser', 'browser', 'browser', 'cookies', 'plumbing', 'upload']);
  assert.deepEqual([
    browser('Target.createTarget', { url: 'file:///x' }), browser('Target.closeTarget', { targetId: 'T' }), browser('Storage.getCookies'), browser('Browser.close'), browser('Browser.setDownloadBehavior'), browser('Browser.grantPermissions'),
    browser('Target.disposeBrowserContext'), browser('Target.exposeDevToolsProtocol'), browser('SystemInfo.getInfo'), browser('Browser.setPermission'), browser('Tracing.start'), browser('Target.setAutoAttach')
  ], ['navigate', 'script', 'cookies', 'leave', 'waymark', 'browser', 'browser', 'browser', 'browser', 'browser', 'browser', 'plumbing']);
  assert.deepEqual(filesOf({ data: { files: ['/a', '/b'] } }), ['/a', '/b']);
});

test('#107: the Node.js SDK leases a signed-in profile to Playwright and gives it back', live, async t => {
  const rig = await Rig.start(t), { WaymarkClient } = createRequire(import.meta.url)('../npm/sdk/index.cjs');
  const client = new WaymarkClient({ url: rig.base, agent: 'codex' });
  t.after(() => client.close());
  const lease = await client.cdpLease('work', { task: 'Export invoices', ttlSeconds: 600 });
  const context = (await rig.connect(lease.cdpUrl, { isLocal: true })).contexts()[0], page = await context.newPage();
  await page.goto(`${rig.site}/other`);
  assert.equal(await page.evaluate('1 + 1'), 2);
  await assert.rejects(client.cdpLease('work'), (error: any) => error.code === 'ACTION_DENIED', 'one program at a time');
  await lease.end();
  await lease.end();
  await until('its port is closed', async () => !await listens(portOf(lease)));
  await assert.rejects(client.cdpLease('nobody'), (error: any) => error.code === 'USAGE');
});
