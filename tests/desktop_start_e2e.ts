import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, cpSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { APP, askToClose, close, endAll, freePort, gone, newData, ready, root, start, type Data } from './fixtures/desktopStart.js';
import { servePages, sleep, until } from './fixtures/electronApp.js';

// #245: a start that fails says why and leaves no process, whatever it fails at. #246: one Waymark per data folder; a
// second start brings its window forward. #338: a start nobody made shows no window, and closing one ends only what a
// person started. Real Electron, own folders and ports.
after(endAll);

test('#517: a missing account holds only its own tabs until it returns', async t => {
  const data = await newData(), config = JSON.parse(readFileSync(data.config, 'utf8'));
  const file = join(config.browser.userDataDir, 'waymark-workspace.json');
  mkdirSync(config.browser.userDataDir);
  config.browser.restoreWorkspace = true;
  config.browser.openHomeOnStartup = false;
  config.uiLanguage = 'en';
  writeFileSync(config.settingsFile, JSON.stringify({ network: { checkEgress: false }, updates: { check: false } }));
  writeFileSync(data.config, JSON.stringify(config));
  const saved = { id: 17, profile: 'shop', url: 'http://shop.wm-restore.test/private?code=keep-local', title: 'private-title', openedBy: { agent: 'human' }, touched: true };
  const other = { id: 18, url: 'http://127.0.0.1:9/catalogue', title: 'Open' };
  writeFileSync(file, JSON.stringify({ savedAt: new Date(), nextPageId: 19, activePage: 17, tabs: [saved, other] }));
  const tabs = async () => (await (await fetch(`http://127.0.0.1:${data.port}/api/tabs`)).json()).tabs as { id: number; profile: string }[];
  const finish = async (run: ReturnType<typeof start>) => {
    const since = Date.now();
    try { await close(data, run.child); } finally {
      const events = readFileSync(join(config.audit.directory, 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
      const closed = events.filter(event => event.action === 'app.closed').at(-1);
      t.diagnostic(`exit ${Date.now() - since} ms; runtime close ${closed?.detail.durationMs ?? 'unfinished'} ms; last event ${events.at(-1)?.action}`);
    }
  };
  const first = start(data, { env: { WAYMARK_LANG: 'en', WAYMARK_HOME: data.directory } });
  await ready(data, first.child).catch(error => { throw new Error(first.box()?.text ?? String(error)); });
  assert.deepEqual((await tabs()).filter(tab => tab.id === 17 || tab.id === 18).map(tab => tab.id), [18]);
  const notice = first.entries().find(entry => entry.notice && entry.text?.includes('shop'));
  assert.match(notice?.text ?? '', /17.*waymark-workspace\.json/s);
  assert.doesNotMatch(JSON.stringify(notice), /private|keep-local/);
  await finish(first);
  const ledger = readFileSync(join(config.audit.directory, 'events.jsonl'), 'utf8').split('\n').find(line => line.includes('tabs.restore_deferred'));
  assert.equal(JSON.parse(ledger ?? '{}').detail?.reason, 'missing_profile');
  assert.doesNotMatch(ledger!, /private-title|keep-local/);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).tabs.filter((tab: { id: number }) => tab.id === 17), [saved]);
  // Only the restored account's proxy knows this site. Check the actual first load, not just the lazy tab label.
  const proxy = await servePages({ [saved.url.split('?')[0]]: '<title>Restored</title>' });
  t.after(() => { proxy.server.closeAllConnections(); proxy.server.close(); });
  const requests: string[] = [];
  proxy.server.on('request', request => { if (request.url === saved.url) requests.push(request.url); });
  config.profiles = { shop: { engine: 'electron', proxy: proxy.url } };
  writeFileSync(data.config, JSON.stringify(config));
  const second = start(data, { env: { WAYMARK_LANG: 'en', WAYMARK_HOME: data.directory } });
  await ready(data, second.child);
  assert.deepEqual((await tabs()).filter(tab => tab.id === 17).map(tab => tab.profile), ['shop']);
  assert.ok(!second.entries().some(entry => entry.notice && entry.text?.includes('shop')));
  const opened = await fetch(`http://127.0.0.1:${data.port}/api/tabs/activate`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-waymark-local-settings': '1' },
    body: JSON.stringify({ id: saved.id, show: false })
  });
  assert.equal(opened.status, 200);
  await until('the restored account to load its tab through its proxy', () => requests.length > 0);
  await finish(second);
  assert.deepEqual(requests, [saved.url]);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).tabs.find((tab: { id: number }) => tab.id === 17).url, saved.url);
});

/** A copy of the build whose packages are links, so that one of them can be missing. */
function copyOfApp(without: string): string {
  const app = join(root, `app-${without}`);
  for (const name of ['dist', 'config', 'python']) cpSync(join(APP, name), join(app, name), { recursive: true });
  cpSync(join(APP, 'package.json'), join(app, 'package.json'));
  mkdirSync(join(app, 'node_modules'));
  for (const name of readdirSync(join(APP, 'node_modules'))) if (name !== without && !name.startsWith('.')) symlinkSync(join(APP, 'node_modules', name), join(app, 'node_modules', name), 'junction');
  return app;
}

test('#245: a missing package is said in the language of the system, and no process keeps the folder', async () => {
  const data = await newData(), app = copyOfApp('yaml');
  for (const [language, title, sentence] of [['zh-CN', 'Waymark 没有启动成功', /文件缺失或损坏.*解压/], ['de', 'Waymark wurde nicht gestartet', /fehlen oder sind beschädigt/]] as const) {
    const { child, box, log } = start(data, { app, env: { WAYMARK_LANG: language } });
    assert.equal(await gone(child), 1, `it ends with 1${log()}`);
    assert.equal(box()?.box, title);
    assert.match(box()!.text!, sentence);
    assert.match(box()!.text!, /\n\n.*'yaml'/s, 'the technical line stands below');
  }
  renameSync(app, `${app}-moved`); // Windows refuses this while a process runs from it
});

test('#245: an unattended start shows no box: a line in its log and exit code 1', async () => {
  const data = await newData(), app = join(root, 'app-yaml-moved');
  // The last one: started without output in the session of Windows that has no screen.
  for (const options of [{ attended: false }, { env: { WAYMARK_ROLLOUT_BACKGROUND: '1' } }, ...(process.platform === 'win32' ? [{ env: { TEST_SESSION: '0' } }] : [])]) {
    const { child, box, log } = start(data, { app, ...options });
    assert.equal(await gone(child), 1);
    assert.equal(box(), undefined);
    if ('attended' in options) assert.match(log(), /Waymark cannot start: .*'yaml'/);
  }
});

test('#245 #246: a port that another program has is named, with the file that sets it', async () => {
  const other = await new Promise<Server>(done => { const server = createServer((_q, r) => r.end('hello')).listen(0, '127.0.0.1', () => done(server)); });
  try {
    const data = await newData((other.address() as { port: number }).port);
    const attended = start(data, { env: { WAYMARK_LANG: 'zh-CN' } });
    assert.equal(await gone(attended.child), 1);
    assert.match(attended.box()!.text!, new RegExp(`端口 ${data.port} .*config\\.json`, 's'));
    const quiet = start(data, { attended: false });
    assert.equal(await gone(quiet.child), 1);
    assert.equal(quiet.box(), undefined);
    assert.match(quiet.log(), /Waymark cannot start: .*EADDRINUSE/);
  } finally { other.close(); }
});

test('#245: a failure while the browser part starts goes the same way', async () => {
  const data = await newData();
  // The shell page is gone: found only when the window opens, long after the import.
  const app = join(root, 'app-yaml-moved'), page = join(app, 'dist', 'app', 'shell', 'index.html');
  symlinkSync(join(APP, 'node_modules', 'yaml'), join(app, 'node_modules', 'yaml'), 'junction');
  renameSync(page, `${page}.gone`);
  const { child, box } = start(data, { app });
  assert.equal(await gone(child, 30_000), 1);
  assert.ok(box()?.text);
  renameSync(`${page}.gone`, page);
});

test('#246: a second start brings the minimised window forward and ends with 0; another data folder is another Waymark', async () => {
  const data = await newData(), first = start(data);
  await ready(data, first.child);
  first.person('minimize');
  await until('the window to be minimised', () => first.entries().some(entry => entry.window === 'minimize'));
  const before = first.entries().length, second = start(data);
  assert.equal(await gone(second.child), 0);
  assert.equal(second.box(), undefined);
  const after = await until('the window to come back', () => { const news = first.entries().slice(before); return news.some(entry => entry.window === 'restore') && news; });
  assert.equal(after.at(-1)!.minimized, false);
  assert.equal(first.child.exitCode, null, 'the first one goes on');
  assert.equal((await (await fetch(`http://127.0.0.1:${data.port}/health`)).json() as { pid: number }).pid, first.child.pid);

  // Nobody looks at the window of an unattended start: it hears who is there, and the window stays as it is.
  const seen = first.entries().length, quiet = start(data, { attended: false });
  assert.equal(await gone(quiet.child), 1);
  assert.match(quiet.log(), new RegExp(`already in use by Waymark \\(PID ${first.child.pid}\\b`));
  await sleep(500);
  assert.equal(first.entries().slice(seen).some(entry => ['show', 'focus', 'restore'].includes(entry.window!)), false);

  const other = await newData(), beside = start(other);
  await ready(other, beside.child);
  assert.equal(first.child.exitCode, null);
  await close(other, beside.child);

  // Opened again while the first one is still closing: it waits for the data and starts, instead of ending unseen.
  assert.equal(await askToClose(data), 200);
  const next = start(data);
  assert.equal(await gone(first.child), 0);
  await ready(data, next.child);
  await close(data, next.child);
});

test('#246: a holder that lives and does not answer is waited for, then named; a holder without a window is named at once', async () => {
  const data = await newData(), lock = join(data.directory, 'profile', 'waymark-userdata.lock');
  mkdirSync(join(data.directory, 'profile'));
  const hold = (port?: number) => writeFileSync(lock, JSON.stringify({ token: 'test', pid: process.pid, processStartTime: '', startedAt: new Date().toISOString(), role: 'control', port }));
  hold(await freePort());
  const silent = start(data, { env: { WAYMARK_LANG: 'en', WAYMARK_START_WAIT_SECONDS: '2' } });
  assert.equal(await gone(silent.child), 1);
  assert.match(silent.box()!.text!, new RegExp(`process ${process.pid}\\).*does not answer`));
  const server = createServer((_q, r) => r.end('{"ok":true,"state":"running"}'));
  await new Promise<void>(done => server.listen(data.port, '127.0.0.1', done));
  try {
    hold(data.port);
    const named = start(data, { env: { WAYMARK_LANG: 'en' } });
    assert.equal(await gone(named.child), 1);
    assert.match(named.box()!.text!, new RegExp(`process ${process.pid}\\) is using the same data`));
  } finally { server.close(); }
});

test('#246: a start waits for the files of a process that was ended by force', { skip: process.platform !== 'win32' && 'only Windows keeps them' }, async () => {
  const data = await newData(), profile = join(data.directory, 'profile');
  mkdirSync(profile);
  // What is left of such a process: its lock file, and Chromium's still open.
  const held = openSync(join(profile, 'lockfile'), 'w');
  writeFileSync(join(profile, 'waymark-userdata.lock'), JSON.stringify({ token: 'test', pid: 999_999, processStartTime: '', startedAt: new Date().toISOString(), role: 'control', port: data.port }));
  const late = start(data, { env: { WAYMARK_LANG: 'en', WAYMARK_START_WAIT_SECONDS: '2' } });
  assert.equal(await gone(late.child), 1);
  assert.match(late.box()!.text!, /process 999999\).*does not answer/);
  const patient = start(data);
  await sleep(4000);
  assert.equal(patient.child.exitCode, null);
  closeSync(held);
  await ready(data, patient.child);
  await close(data, patient.child);
});

test('#363: closed at the moment it says that it is ready, it still closes everything in good order', async () => {
  const ways: Array<(data: Data, own: ReturnType<typeof start>) => unknown> = [data => askToClose(data), (_data, own) => own.person('close')];
  for (const ends of ways) {
    const data = await newData(), own = start(data);
    await ready(data, own.child);
    await ends(data, own);
    assert.equal(await gone(own.child), 0);
    assert.equal(own.box(), undefined, 'and says nothing of a failed start');
    assert.equal(JSON.parse(readFileSync(join(data.directory, 'profile', 'waymark-alive.json'), 'utf8')).closed, true);
  }
});

const BY_ITSELF = { WAYMARK_ROLLOUT_BACKGROUND: '1', WAYMARK_LANG: 'en' };
test('#338: a start nobody made works without a window; it comes when Waymark is started again, and closing it puts it away', { skip: process.platform !== 'win32' && 'elsewhere every start has its window' }, async () => {
  const data = await newData(), quiet = start(data, { env: BY_ITSELF });
  await ready(data, quiet.child);
  await sleep(1500);
  assert.equal(quiet.windows().includes('seen'), false, 'nothing came up');
  assert.equal(await gone(start(data).child), 0);
  await until('the window', () => quiet.sees());
  quiet.person('close');
  await until('the window to go', () => !quiet.sees());
  await ready(data, quiet.child);
  const told = () => quiet.entries().filter(entry => entry.notice);
  assert.match((await until('a word about it', () => told()[0])).text!, /Tasks and schedules go on/);
  assert.equal(await gone(start(data).child), 0);
  await until('the window again', () => quiet.sees());
  quiet.person('close');
  await until('it to go again', () => !quiet.sees());
  assert.equal(told().length, 1, 'said once');
  await close(data, quiet.child);
});

test('#338: a Waymark a person started ends with its window, and a restart leaves the window as it was', async () => {
  const data = await newData(), own = start(data);
  await ready(data, own.child);
  assert.equal(await askToClose(data, true), 200);
  assert.equal(await gone(own.child), 0);
  const updated = start(data, { env: BY_ITSELF });
  await ready(data, updated.child);
  await until('the window to be there again', () => updated.sees());
  await sleep(1000);
  assert.deepEqual(updated.entries().filter(entry => entry.notice), [], '#363: it was asked to close, which is no interruption');
  updated.person('close');
  assert.equal(await gone(updated.child), 0, 'closing it still ends it');
  if (process.platform !== 'win32') return;

  const quiet = start(data, { env: BY_ITSELF });
  await ready(data, quiet.child);
  assert.equal(await askToClose(data, true), 200);
  assert.equal(await gone(quiet.child), 0);
  const next = start(data, { env: BY_ITSELF });
  await ready(data, next.child);
  await sleep(1500);
  assert.equal(next.windows().includes('seen'), false, 'there was none, so none comes');
  await close(data, next.child);
});

test('#338: the Waymarks of a computer share one icon in the start menu, and it opens the one used last', { skip: process.platform !== 'win32' && 'the start menu of Windows' }, async () => {
  const home = join(root, 'home'), icons = join(root, 'icons'), menu = join(icons, 'Microsoft/Windows/Start Menu/Programs'), env = { WAYMARK_HOME: home, TEST_ICONS: icons, WAYMARK_LANG: 'en' };
  const known = async () => { const data = await newData(); mkdirSync(join(home, 'instances', String(data.port)), { recursive: true }); writeFileSync(join(home, 'instances', String(data.port), 'config.json'), '{}'); return data; };
  const opens = (name = 'Waymark Browser') => Number(/--waymark-port=(\d+)/.exec(JSON.parse(readFileSync(join(menu, `${name}.lnk`), 'utf8')).args)![1]);
  const one = await known(), two = await known(), trial = await newData();
  const run = (data: Data, more = {}) => start(data, { env: { ...env, WAYMARK_PORT: String(data.port), ...more } });
  const first = run(one, BY_ITSELF);
  await ready(one, first.child);
  assert.equal(opens(), one.port, 'without a window there is a place to find it');
  const second = run(two, BY_ITSELF);
  await ready(two, second.child);
  assert.equal(opens(), one.port, 'the next one leaves it alone');
  assert.equal(await gone(run(two).child), 0);
  await until('the window', () => second.sees());
  await until('the icon to follow', () => opens() === two.port);
  // Windows shows a notification only for what has an icon, so a trial needs one, too.
  const tried = run(trial, BY_ITSELF);
  await ready(trial, tried.child);
  assert.equal(await gone(run(trial).child), 0);
  await until('its window', () => tried.sees());
  tried.person('close');
  await until('a word about it', () => tried.entries().some(entry => entry.notice));
  assert.deepEqual([opens(), opens(`Waymark Browser ${trial.port}`)], [two.port, trial.port], 'it has one of its own');
  for (const [data, { child }] of [[one, first], [two, second]] as const) await close(data, child);

  // The trial is ended by force, and the Waymark of the icon is taken off the computer: the next start puts that right.
  await gone(tried.child, 0);
  for (const { config } of [trial, two]) rmSync(config);
  const again = run(one, BY_ITSELF);
  await ready(one, again.child);
  assert.deepEqual([opens(), readdirSync(menu)], [one.port, ['Waymark Browser.lnk']]);
  await close(one, again.child);
});

test('#247: on a computer without Node and Python it starts, and an agent opens a page and reads it', { skip: process.platform !== 'win32' }, async () => {
  // The programs of Windows and nothing that a developer has added.
  const PATH = ['System32', 'System32\\Wbem', 'System32\\WindowsPowerShell\\v1.0'].map(folder => join(process.env.SystemRoot!, folder)).join(';');
  for (const program of ['node', 'python', 'py']) assert.equal((spawnSync(program, ['--version'], { env: { SystemRoot: process.env.SystemRoot, PATH } }).error as NodeJS.ErrnoException | undefined)?.code, 'ENOENT', program);
  const site = await servePages({ '/': '<title>Orders</title><p>Three parcels today</p>' }), data = await newData(), { child, sees } = start(data, { env: { PATH } });
  try {
    await ready(data, child);
    await until('the window', () => sees());
    const call = async (name: string, args: object) => {
      const response = await fetch(`http://127.0.0.1:${data.port}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
      return JSON.stringify(await response.text());
    };
    const page = Number(/\\+"id\\+": ?(\d+)/.exec(await call('tabs', { action: 'new', url: `${site.url}/` }))![1]);
    assert.match(await call('read', { page }), /Three parcels today/);
    await close(data, child);
  } finally { site.server.close(); }
});
