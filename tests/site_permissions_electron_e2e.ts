// What a site in a tab of the desktop window may use of this computer (#477): a person is asked on the tab, once for each
// site and thing, the answer stays in the profile and can be taken back in the console, a tab nobody looks at gets a no,
// and nothing an agent or a program can call gives the answer. No box of the system, no real camera.
// Run: npm run build && npx tsx tests/site_permissions_electron_e2e.ts
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { servePages, sleep, startElectronApp, until } from './fixtures/electronApp.js';
import { devtoolsPages } from './fixtures/devtoolsPages.js';

process.env.WAYMARK_ELECTRON_ARGS = `${process.env.WAYMARK_ELECTRON_ARGS ?? ''} --use-fake-device-for-media-stream`;
const shots = process.env.WAYMARK_E2E_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const site = await servePages({ '/': '<title>Meeting</title><h1>Meeting</h1><button id="copy" onclick="navigator.clipboard.writeText(\'copied\').then(() => { document.title = \'copied\'; }, error => { document.title = error.name; })">Copy</button>' });
const app = await startElectronApp({ config: { profiles: { second: {} } } });
const kept = (profile: string) => { const file = join(app.directory, 'profile', ...(profile === 'default' ? [] : ['profiles', profile]), 'waymark-site-permissions.json'); return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as { answers: Array<{ site: string; permission: string; allowed: boolean }> }).answers.map(item => [item.site, item.permission, item.allowed]) : []; };
try {
  const pages = devtoolsPages(join(app.directory, 'profile')), shell = await pages.page('agent-shell=1');
  const question = () => pages.find('page-dialog.html').then(([found]) => found);
  const asks = () => until('the question', async () => { const view = await question(); return view && await view.run<boolean>('Boolean(document.getElementById("title")?.textContent) && !document.getElementById("accept").disabled').catch(() => false) ? view : undefined; });
  const gone = () => until('the question to go', async () => !await question());
  const press = async (id: 'accept' | 'cancel') => { const view = await asks(); await view.run(`setTimeout(() => document.getElementById('${id}').click())`); await gone(); };
  /** A tab the person opened, and what its page gets. */
  const camera = `navigator.mediaDevices.getUserMedia({ video: true }).then(s => { s.getTracks().forEach(t => t.stop()); return 'given'; }, e => e.name)`;
  const names = `navigator.mediaDevices.enumerateDevices().then(all => all.some(device => device.label) ? 'names' : 'no names')`;
  const ask = (code: string) => `window.said = 'waits'; ${code}.then(v => { window.said = v; }); 1`;
  const user = async (path: string) => { await shell.run(`void agentShell.newTab(${JSON.stringify(site.url + path)}); 1`); return await pages.page(site.url + path); };
  const said = (page: Awaited<ReturnType<typeof user>>) => until('the page to hear', async () => { const heard = await page.run<string>('window.said'); return heard !== 'waits' && heard; });

  const mine = await user('/?mine');
  assert.equal(await mine.run(names), 'no names', 'the cameras of this computer have no names for a site that was not let in');
  await mine.run(ask(camera));
  const first = await asks();
  assert.equal(await first.run('document.getElementById("title").textContent'), `${new URL(site.url).host} wants to use`);
  assert.match(await first.run('document.getElementById("message").textContent'), /camera/i);
  assert.equal(await first.run('document.activeElement === document.body'), true, 'no key that was meant for the page presses an answer');
  if (shots) writeFileSync(join(shots, 'question.png'), await first.picture());
  if (shots) writeFileSync(join(shots, 'window.png'), await shell.picture());
  await press('accept');
  assert.equal(await said(mine), 'given');
  assert.equal(await mine.run(names), 'names');
  await mine.run(ask(camera));
  assert.equal(await said(mine), 'given', 'the second time without a question');
  assert.equal(await question(), undefined);
  assert.deepEqual(kept('default'), [[site.url, 'camera', true]]);
  console.log('a person is asked once, on the tab, and the answer is kept in the profile');

  await mine.run(ask(`new Promise(done => navigator.geolocation.getCurrentPosition(() => done('given'), error => done('refused ' + error.code)))`));
  await press('cancel');
  assert.equal(await said(mine), 'refused 1');
  assert.deepEqual(kept('default').at(-1), [site.url, 'location', false]);
  // What needs no question in Chrome.
  const { id } = await app.call('tabs', { action: 'new', url: `${site.url}/?copy`, profile: 'second' });
  await app.call('act', { page: id, kind: 'click', selector: '#copy' });
  await until('the page to have copied', async () => ((await app.call('tabs', { action: 'list' })).mine as Array<{ id: number; title: string }>).find(tab => tab.id === id)?.title === 'copied');
  console.log('a no is kept too; copying after a press needs no question');

  // The tab of an agent, behind the one the person looks at.
  const reply = await app.call('evaluate', { page: id, expression: camera });
  assert.equal(reply.result, 'NotAllowedError');
  assert.equal(await question(), undefined);
  assert.deepEqual(kept('second'), [], 'the no of a tab nobody saw is not the person\'s');
  const noted = await until('the ledger', () => app.ledgerFile(event => event.action === 'site.permission' && event.detail?.by === 'nobody').at(-1));
  assert.deepEqual([noted.detail!.profile, noted.detail!.site, noted.detail!.permissions, noted.detail!.allowed], ['second', site.url, ['camera'], false]);
  // The same tab once it is looked at: the agent waits as for any yes, and the person answers.
  await app.call('tabs', { action: 'active', page: id });
  const seen = await pages.page(`${site.url}/?copy`);
  await seen.run(ask(camera));
  await press('accept');
  assert.equal(await said(seen), 'given');
  assert.deepEqual(kept('second'), [[site.url, 'camera', true]], 'each profile has its own answers');
  console.log('a tab nobody looks at gets a no; one that is looked at gets the question');

  // The person turns to another tab, and the question is there when they come back.
  const later = await user('/?later');
  await later.run(ask(`Notification.requestPermission()`));
  await asks();
  await shell.run(`void agentShell.newTab('about:blank'); 1`);
  await gone();
  await sleep(300);
  assert.equal(await later.run('window.said'), 'waits');
  await shell.run(`agentShell.list().then(tabs => agentShell.activate(tabs.find(tab => tab.url.endsWith('/?later')).id)); 1`);
  await press('accept');
  assert.equal(await said(later), 'granted');

  // Taken back in the console, and only by a person.
  const takeBack = (headers: Record<string, string>) => fetch(`${app.base}/api/profiles/default/site-permissions`, { method: 'DELETE', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ site: site.url, permission: 'camera' }) });
  assert.equal((await takeBack({})).status, 403);
  assert.equal((await takeBack({ 'x-waymark-local-settings': 'cli', 'x-waymark-agent': 'an agent' })).status, 403);
  assert.deepEqual(kept('default').map(([, permission]) => permission), ['camera', 'location', 'notifications']);
  assert.deepEqual(await (await takeBack({ 'x-waymark-local-settings': 'console' })).json(), { ok: true, forgotten: 1 });
  await mine.run(ask(camera));
  await shell.run(`agentShell.list().then(tabs => agentShell.activate(tabs.find(tab => tab.url.endsWith('/?mine')).id)); 1`);
  await press('cancel');
  assert.equal(await said(mine), 'NotAllowedError');
  assert.deepEqual(kept('default').at(-1), [site.url, 'camera', false]);
  console.log('an answer is taken back by a person, and then the site asks again');
  // The card of a call for help shows words of an agent and of pages. None of them runs there, and its buttons work.
  const { id: help } = await app.call('request_human_help', { kind: 'approval', page: id, reason: 'Look <img src=x onerror="document.title=1"> here' });
  const card = await until('the card', async () => (await pages.find('waymark-window=1')).length ? (await Promise.all((await pages.find('data:text/html')).map(async page => await page.run<boolean>('Boolean(document.querySelector("[data-act=resolve]"))').catch(() => false) ? page : undefined))).find(Boolean) : undefined);
  assert.deepEqual(await card.run('[typeof require, typeof process, document.scripts.length, document.title]'), ['undefined', 'undefined', 0, '']);
  if (shots) writeFileSync(join(shots, 'card.png'), await card.picture());
  await card.run('setTimeout(() => document.querySelector("[data-act=resolve]").click())');
  assert.equal((await until('the help to be settled', async () => { const now = await app.call('await_human_help', { id: help, timeoutMs: 500 }); return now.status === 'resolved' && now; })).status, 'resolved');
  console.log('the card of a call for help runs nothing of what it shows');
  console.log('SITE PERMISSIONS ELECTRON E2E PASS');
} catch (error) { console.error(error); console.error(app.log().slice(-2500)); process.exitCode = 1; }
finally { site.server.closeAllConnections(); site.server.close(); await app.stop(); }
