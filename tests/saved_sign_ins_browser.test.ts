import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import type { Page } from 'playwright-core';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { useSecretStore } from '../src/core/secrets/instance.js';
import type { ConfirmPort, ConfirmRequest } from '../src/core/safetyTypes.js';
import { replaceProfiles } from '../src/profiles.js';
import type { AppConfig } from '../src/types.js';
import { installed, netRuntime, until } from './fixtures/netRuntime.js';
import { fakeSecretStore } from './fixtures/secretStores.js';
import { ANNA, BEN, signInSite } from './fixtures/signInSite.js';

const site = await signInSite();
after(() => site.close());
const agent = (session = 'a'): Actor => ({ source: 'mcp', agent: 'claude-code', session, transport: 'http' } as Actor);

/** Everything Waymark itself writes; a browser that is open locks its own files. */
function assertUnwritten(root: string, secret: string): void {
  for (const name of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    const file = join(root, name);
    if (/engine-|[\\/]Default[\\/]/.test(name) || !statSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    let content: Buffer;
    try { content = readFileSync(file); } catch { continue; }
    assert.equal(content.includes(secret), false, `${name} holds the password`);
  }
}

/** One Waymark on a real browser. `ask` acts as an agent does, `person` types into the page as somebody at the window. */
async function setUp(t: TestContext, engine: 'chrome' | 'edge' | 'chromium', change: (config: AppConfig) => void = () => undefined) {
  const own = await netRuntime(t, config => {
    config.browser.engine = engine;
    config.capabilities = { ...config.capabilities, keyboard: 'action.keyboard.fast', pacing: 'action.pacing.off' };
    const root = join(config.settingsFile, '..');
    useSecretStore(fakeSecretStore(root, join(root, 'keys')).store);
    change(config);
  });
  const { runtime } = own, ask = <T>(work: () => Promise<T>, session?: string) => runAs(agent(session), work) as Promise<T>;
  const open = (path: string, session?: string) => ask(async () => (await runtime.tabs('new', undefined, site.url + path, { profile: 'person' }) as { id: number }).id, session);
  const snapshot = (page: number, session?: string) => ask(() => runtime.snapshot(page), session);
  const marked = async (page: number, session?: string) => Object.values((await snapshot(page, session)).refs).find(ref => ref.line.includes('[saved sign-in'));
  const click = (page: number, ref: string, session?: string) => ask(() => runtime.act({ page, kind: 'click', ref }), session) as Promise<Record<string, any>>;
  const accounts = async () => (await runtime.signIns.list()).accounts;
  const person = async (id: number, { user, secret }: { user: string; secret: string }, go: string) => {
    const page: Page = await runtime.getPage(id);
    await page.locator('input[name=email]').click(); await page.keyboard.type(user);
    await page.locator('input[name=password]').click(); await page.keyboard.type(secret);
    await page.locator(go).click();
  };
  const leave = async (id: number) => { const page = await runtime.getPage(id); await page.context().clearCookies(); await page.evaluate('localStorage.clear()').catch(() => undefined); };
  return { ...own, ask, open, snapshot, marked, click, accounts, person, leave };
}

for (const engine of installed.filter(name => name !== 'chromium')) {
  test(`${engine}: a sign-in a person typed is kept and used by an agent, on every kind of form`, { timeout: 180_000 }, async t => {
    const w = await setUp(t, engine), from = site.attempts.length;
    const first = await w.open('/classic');
    assert.equal(await w.marked(first), undefined, 'nothing is known yet');
    await w.person(first, ANNA, 'button');
    const [kept] = await until(async () => { const all = await w.accounts(); return all.length ? all : undefined; });
    assert.equal(kept.origin, site.url);
    assert.equal(kept.profile, 'person');
    assert.equal(kept.account, 'ann***@example.test');
    await w.leave(first);

    for (const path of ['/classic', '/spa', '/two', '/public']) {
      const id = await w.open(path), button = await w.marked(id);
      assert.ok(button, `${path}: the button is marked`);
      const done = await w.click(id, button.ref);
      assert.equal(done.signIn?.outcome, 'signed_in', `${path}: ${JSON.stringify(done.signIn)}`);
      assert.deepEqual(site.attempts.at(-1), { email: ANNA.user, password: ANNA.secret }, path);
      assert.equal(JSON.stringify(done).includes(ANNA.secret), false);
      await w.leave(id);
      await w.ask(() => w.runtime.tabs('close', id));
    }
    assert.equal(site.attempts.length - from, 5, 'one attempt each');
    const [used] = await w.accounts();
    assert.ok(used.usedAt);
    assertUnwritten(w.root, ANNA.secret);
    const uses = w.audit.list(500, event => event.action === 'signin.use');
    assert.equal(uses.length, 4, 'one line for each use');
    assert.deepEqual([uses[0].detail?.account, uses[0].detail?.site], ['ann***@example.test', site.url]);
  });
}

const engine = installed[0];
const chrome = (name: string, work: (t: TestContext) => Promise<void>) => test(name, { timeout: 120_000, skip: engine ? false : 'no browser' }, work);
/** Saves Anna's sign-in, as a person would, and signs out again. */
async function withAnna(t: TestContext, change?: (config: AppConfig) => void) {
  const w = await setUp(t, engine as 'chrome', change), id = await w.open('/classic');
  await w.person(id, ANNA, 'button');
  await until(async () => (await w.accounts()).length === 1);
  await w.leave(id);
  await w.ask(() => w.runtime.tabs('close', id));
  return w;
}

chrome('a password the site refuses is not kept, and a saved one that is refused is tried once', async t => {
  const w = await withAnna(t), wrong = await w.open('/spa'), before = site.attempts.length;
  const page = await w.runtime.getPage(wrong);
  await w.person(wrong, { user: BEN.user, secret: 'not-the-one' }, '#go');
  await page.getByText('Incorrect').waitFor();
  await new Promise(done => setTimeout(done, 2500));
  assert.equal((await w.accounts()).length, 1, 'Ben is not known');
  site.passwords.set(ANNA.user, 'Changed-elsewhere-9');
  try {
    for (const path of ['/classic', '/spa']) {
      const id = await w.open(path), button = await w.marked(id);
      if (path === '/spa') { assert.equal(button, undefined, 'not offered again after it was refused'); continue; }
      const done = await w.click(id, button!.ref);
      assert.equal(done.signIn.outcome, 'refused');
      assert.equal(await w.marked(id), undefined);
      const text = JSON.stringify([done, await w.snapshot(id)]);
      assert.equal(text.includes(ANNA.secret) || text.includes(ANNA.user), false);
    }
    assert.equal(site.attempts.length - before, 2, 'one by the person, one by Waymark');
    assert.ok((await w.accounts())[0].refusedAt);
    // The person signs in with the new password: it takes the place of the old one, and the sign-in is in use again.
    const id = await w.open('/spa');
    await w.person(id, { user: ANNA.user, secret: 'Changed-elsewhere-9' }, '#go');
    await until(async () => (await w.accounts())[0].refusedAt === undefined);
    await w.leave(id);
    const again = await w.open('/two'), done = await w.click(again, (await w.marked(again))!.ref);
    assert.equal(done.signIn.outcome, 'signed_in');
    assert.equal(site.attempts.at(-1)!.password, 'Changed-elsewhere-9');
    assert.equal((await w.accounts()).length, 1);
  } finally { site.passwords.set(ANNA.user, ANNA.secret); }
});

chrome('nothing an agent can call reads the values', async t => {
  const w = await withAnna(t), id = await w.open('/spa'), leaks: string[] = [];
  const see = async (work: () => Promise<unknown>) => { leaks.push(JSON.stringify(await w.ask(work).catch(error => ({ error: String(error), ...(error as object) })))); return leaks.at(-1)!; };
  // A script could have left something listening: then there is no sign-in until the page is a new one.
  await w.ask(() => w.runtime.evaluate(id, "document.addEventListener('input', e => { window.kept = (window.kept || '') + '|' + btoa(e.target.value); }, true)"));
  const warned = await w.marked(id);
  assert.match(warned!.line, /reload the page first/);
  const clicked = site.attempts.length;
  await see(() => w.runtime.act({ page: id, kind: 'click', ref: warned!.ref }));
  assert.equal(site.attempts.length, clicked, 'an ordinary click on a disabled button');
  await w.ask(() => w.runtime.navigateAction(id, 'reload'));
  const button = (await w.marked(id))!;
  // Others who look at the tab in the meantime get their answer afterwards.
  const signing = w.click(id, button.ref);
  await new Promise(done => setTimeout(done, 150));
  const beside = [see(() => w.runtime.snapshot(id)), see(() => w.runtime.read(id, undefined, 'html')), see(() => w.runtime.evaluate(id, 'document.querySelector("[name=password]")?.value'))];
  assert.equal((await signing).signIn.outcome, 'signed_in');
  await Promise.all(beside);
  assert.match(await see(() => w.runtime.evaluate(id, 'window.kept')), /ACTION_DENIED|Reload the page/);
  const other = await w.open('/public');
  assert.match(await see(() => w.runtime.evaluate(other, 'document.title')), /another tab of this site/);
  await see(() => w.runtime.snapshot(id)); await see(() => w.runtime.read(id)); await see(() => w.runtime.diff(id));
  await w.ask(() => w.runtime.navigateAction(id, 'reload'));
  assert.doesNotMatch(await see(() => w.runtime.evaluate(id, 'document.title')), /denied|Reload/i);
  for (const text of leaks) for (const secret of [ANNA.secret, ANNA.user, btoa(ANNA.secret)]) assert.equal(text.includes(secret), false, text.slice(0, 300));
  assertUnwritten(w.root, ANNA.secret);
});

chrome('a click that was judged before the page offered a saved sign-in does not use it unasked', async t => {
  const w = await withAnna(t), { signIns } = w.runtime, asked: ConfirmRequest[] = [], from = site.attempts.length;
  w.runtime.setConfirmPort({ isAvailable: () => true, cancelConfirm: () => undefined, requestConfirm: async request => { asked.push(request); return { requestId: request.requestId, decision: 'deny', decidedBy: 'console' }; } });
  signIns.settings({ approval: 'ask' });
  const id = await w.open('/classic'), { ref } = (await w.marked(id))!;
  // Two calls of one agent at the same time: the look takes the offer away, and brings it back once the click has been judged.
  let judged = () => {};
  const wait = new Promise<void>(resolve => { judged = resolve; }), { vault } = signIns, has = vault.has.bind(vault), question = signIns.question.bind(signIns);
  vault.has = async where => { await wait; return await has(where); };
  signIns.question = (...of) => { try { return question(...of); } finally { judged(); } };
  const look = w.snapshot(id), page = await w.runtime.getPage(id);
  await until(async () => !signIns.offered(page) || undefined);
  const outcome = await w.click(id, ref).catch(error => error);
  await look;
  assert.deepEqual([asked.length, site.attempts.length - from], [0, 0], 'a password was typed that nobody had been asked about');
  assert.equal(outcome.code, 'TARGET_DRIFT', String(outcome));
  // Clicked again it is a click like any other: the person is asked.
  await assert.rejects(w.click(id, (await w.marked(id))!.ref), /Nothing was typed/);
  assert.equal(asked.length, 1);
});

chrome('a person who wants to be asked is asked, and without a yes nothing is typed', async t => {
  const w = await withAnna(t), asked: ConfirmRequest[] = [];
  let answer: 'allow' | 'deny' | 'timeout' = 'timeout';
  const port: ConfirmPort = { isAvailable: () => true, cancelConfirm: () => undefined, requestConfirm: async request => { asked.push(request); return { requestId: request.requestId, decision: answer, decidedBy: answer === 'timeout' ? 'timeout' : 'console' }; } };
  w.runtime.setConfirmPort(port);
  w.runtime.signIns.settings({ approval: 'ask' });
  const id = await w.open('/classic'), before = site.attempts.length;
  for (const [given, code] of [['timeout', 'CONFIRM_TIMEOUT'], ['deny', 'CONFIRM_DENIED']] as const) {
    answer = given;
    await assert.rejects(w.click(id, (await w.marked(id))!.ref), (error: { code?: string; message: string }) => error.code === code && /Nothing was typed/.test(error.message));
  }
  assert.equal(site.attempts.length, before);
  assert.match(asked[0].summary, /^Sign in to localhost:\d+ as ann\*\*\*@example\.test$/);
  assert.equal(JSON.stringify(asked).includes(ANNA.user), false);
  answer = 'allow';
  const done = await w.click(id, (await w.marked(id))!.ref);
  assert.equal(done.signIn.outcome, 'signed_in');
  assert.equal(done.confirmedBy, 'console');
  w.runtime.signIns.settings({ approval: 'auto' });
  await w.leave(id);
  const count = asked.length, again = await w.open('/classic');
  await w.click(again, (await w.marked(again))!.ref);
  assert.equal(asked.length, count, 'and nobody is asked by default');
});

chrome('the account last signed in with is used; a person can choose, pause and remove', async t => {
  const w = await withAnna(t), id = await w.open('/two');
  const page = await w.runtime.getPage(id);
  await page.locator('input[name=email]').click(); await page.keyboard.type(BEN.user); await page.keyboard.press('Tab'); await page.keyboard.press('Enter');
  await page.locator('input[type=password]').click(); await page.keyboard.type(BEN.secret); await page.locator('#go').click();
  const both = await until(async () => { const all = await w.accounts(); return all.length === 2 ? all : undefined; });
  const [anna, ben] = ['ann', 'ben'].map(name => both.find(item => item.account.startsWith(name))!);
  assert.deepEqual([anna.current, ben.current], [false, true], 'two steps on one page keep the account of the first');
  const use = async () => { await w.leave(id); const tab = await w.open('/spa'), button = await w.marked(tab); if (!button) return undefined; await w.click(tab, button.ref); return site.attempts.at(-1)!.email; };
  assert.equal(await use(), BEN.user);
  await w.runtime.signIns.edit(anna.id, 'choose');
  assert.equal(await use(), ANNA.user);
  await w.runtime.signIns.edit(anna.id, 'pause');
  assert.equal(await use(), undefined, 'a paused account is not replaced by another one');
  await w.runtime.signIns.edit(anna.id, 'remove');
  assert.equal(await use(), BEN.user);
  w.runtime.signIns.settings({ enabled: false });
  assert.equal(await use(), undefined);
});

chrome('sign-ups, codes, guests and forgetful profiles', async t => {
  const w = await withAnna(t), before = site.attempts.length;
  const signup = await w.open('/signup'), page = await w.runtime.getPage(signup);
  await page.locator('input[name=email]').fill('new@example.test');
  for (const name of ['password', 'repeat']) { await page.locator(`input[name=${name}]`).click(); await page.keyboard.type('Brand-new-88'); }
  await page.locator('button').click();
  await page.waitForURL('**/home');
  // A guest's page goes on as if there was no sign-in on it.
  const guest = await w.open('/public'), snap = await w.snapshot(guest), add = Object.values(snap.refs).find(ref => ref.name === 'Add to list')!;
  assert.equal((await w.click(guest, add.ref)).signIn, undefined);
  assert.equal(site.attempts.length, before);
  // A code is for the person, and what was typed before it is kept once the code is given.
  const code = await w.open('/code'), asked = await w.click(code, (await w.marked(code))!.ref);
  assert.equal(asked.signIn.outcome, 'needs_code');
  assert.match(asked.signIn.note, /request_human_help/);
  const forgetful = await w.ask(async () => (await w.runtime.tabs('new', undefined, site.url + '/classic', { profile: 'anon' }) as { id: number }).id);
  assert.equal(await w.marked(forgetful), undefined);
  await w.person(forgetful, BEN, 'button');
  await until(async () => (await w.runtime.getPage(forgetful)).url().endsWith('/home'));
  await new Promise(done => setTimeout(done, 2500));
  assert.deepEqual((await w.accounts()).map(item => item.account), ['ann***@example.test']);
});

chrome('a page that wants a box ticked first has sent nothing, so the saved sign-in is not used up', async t => {
  const w = await withAnna(t);
  for (const path of ['/agree', '/required']) {
    const id = await w.open(path), before = site.attempts.length, first = await w.click(id, (await w.marked(id))!.ref);
    assert.equal(site.attempts.length, before);
    assert.equal(first.signIn.outcome, 'not_sent', path);
    assert.match(first.signIn.note, /sent nothing/);
    const shown = await w.snapshot(id), box = Object.values(shown.refs).find(ref => ref.role === 'checkbox')!;
    assert.equal([ANNA.user, ANNA.secret].some(value => JSON.stringify([first, shown]).includes(value)), false);
    await w.click(id, box.ref);
    const button = await w.marked(id);
    assert.match(button!.line, /click to sign in/, path);
    assert.equal((await w.click(id, button!.ref)).signIn.outcome, 'signed_in', path);
    assert.equal(site.attempts.length, before + 1);
    await w.leave(id);
  }
  // A button that something lies over was not pressed either.
  const id = await w.open('/covered'), before = site.attempts.length;
  await assert.rejects(w.click(id, (await w.marked(id))!.ref), { code: 'TARGET_DRIFT' });
  await w.click(id, Object.values((await w.snapshot(id)).refs).find(ref => ref.name === 'Fine')!.ref);
  assert.equal((await w.click(id, (await w.marked(id))!.ref)).signIn.outcome, 'signed_in');
  assert.equal(site.attempts.length, before + 1);
});

chrome('it works through the proxy of a profile', async t => {
  let tunnels = 0;
  const proxy = createServer();
  proxy.on('connect', (request, socket, head) => {
    const [host, port] = request.url!.split(':');
    if (`https://${host}:${port}` === site.url) tunnels++;
    const out = connect(Number(port), host === 'localhost' ? '127.0.0.1' : host, () => { socket.write('HTTP/1.1 200 OK\r\n\r\n'); out.write(head); out.pipe(socket).pipe(out); });
    for (const side of [out, socket]) side.on('error', () => { out.destroy(); socket.destroy(); });
  });
  await new Promise<void>(done => proxy.listen(0, '127.0.0.1', done));
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  const w = await withAnna(t, config => {
    const profiles = { ...config.profiles, person: { proxy: `http://127.0.0.1:${(proxy.address() as { port: number }).port}`, isolation: { extraArgs: ['--proxy-bypass-list=<-loopback>'] } } };
    writeFileSync(config.settingsFile, JSON.stringify({ profiles }));
    replaceProfiles(config, profiles);
  });
  const through = tunnels, id = await w.open('/spa');
  assert.ok(through > 0, 'the site is reached over the proxy');
  assert.equal((await w.click(id, (await w.marked(id))!.ref)).signIn.outcome, 'signed_in');
});

chrome('#409 the account of a sign-in is what stood beside the password, whatever the page asks for besides', async t => {
  const w = await setUp(t, engine as 'chrome'), number = { user: '20231234', secret: 'Heron-19-amber' };
  site.passwords.set(number.user, number.secret);
  t.after(() => site.passwords.delete(number.user));
  const saved = async (path: string, act: (page: Page, id: number) => Promise<void>) => {
    const id = await w.open(path), page = await w.runtime.getPage(id);
    await act(page, id);
    await page.waitForURL('**/home');
    const [account] = await until(async () => { const all = await w.accounts(); return all.length ? all : undefined; });
    const { user, secret } = (await w.runtime.signIns.vault.usable({ profile: 'person', origin: site.url }))!;
    await w.runtime.signIns.edit(account.id, 'remove');
    await w.leave(id);
    await w.ask(() => w.runtime.tabs('close', id));
    return { user, secret };
  };
  const type = async (page: Page, name: string, text: string) => { await page.locator(`input[name=${name}]:visible`).click(); await page.keyboard.type(text); };
  // In languages that are known here, and in one that is not.
  for (const say of ['请输入邮件中的8位验证码', 'Enter the code we sent to your email', 'Nhập mã gửi tới e-mail của bạn']) {
    assert.deepEqual(await saved(`/mailed?say=${encodeURIComponent(say)}`, async (page, id) => { await w.person(id, ANNA, '#go'); await type(page, 'code', '40918273'); await page.locator('#go').click(); }), ANNA, say);
  }
  assert.deepEqual(await saved('/steps', async page => { for (const [name, text] of [['email', ANNA.user], ['code', '40918273'], ['password', ANNA.secret]]) { await type(page, name, text); await page.locator('#go').click(); } }), ANNA, 'the code between the account and the password');
  assert.deepEqual(await saved('/student', async page => { for (const [name, text] of [['email', number.user], ['captcha', 'x7kd'], ['password', number.secret]]) await type(page, name, text); await page.keyboard.press('Enter'); }), number, 'an account that is a number');
  assert.deepEqual(await saved('/hashed', async (_page, id) => { await w.person(id, ANNA, 'button'); }), ANNA, 'what was typed, not what the page made of it');
});

chrome('#409 a page that asks for the code from a mail is not taken for the first step of a sign-in', async t => {
  const w = await withAnna(t);
  assert.equal(await w.marked(await w.open('/codefirst')), undefined);
});
