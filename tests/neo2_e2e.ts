import { desktopEnv } from '../src/app/desktopEnv.js';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { loadConfig } from '../src/config.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { startServer } from '../src/server.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';

const desktop = process.argv.includes('--desktop');
const host = '127.0.0.1';
const root = await mkdtemp(join(tmpdir(), 'neo2-e2e-'));
const html = await readFile('tests/fixtures/neo2.html');
const fixture = createServer((_req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(html); });
const probe = createServer();
async function listen(server: typeof fixture) {
  await new Promise<void>(done => server.listen(0, host, done));
  return (server.address() as { port: number }).port;
}
const site = `http://${host}:${await listen(fixture)}/fixture`;
const port = await listen(probe);
await new Promise<void>(done => probe.close(() => done()));
assert.notEqual(port, 9510);
const base = `http://${host}:${port}`;
const config = loadConfig(desktop ? 'desktop' : 'server', { local: join(root, 'absent.json'), quiet: true });
config.server = { host, port };
config.settingsFile = join(root, 'settings.json');
config.browser.userDataDir = join(root, 'profile');
config.browser.headless = !desktop;
config.browser.settleMs = 40;
config.browser.readLimit = 200;
config.audit.directory = join(root, 'audit');
config.downloads = { directory: join(root, 'downloads') };
const allowed = join(root, 'shared');
config.uploads = { maxBytes: 12, allowedRoots: [allowed] };
config.challenge.ocrPrewarm = 'off';
const attachment = join(allowed, 'evidence.txt');
await mkdir(allowed);
await writeFile(attachment, 'file bytes');

let callId = 0;
async function request(method: string, params: object, session = 'neo2') {
  const response = await fetch(base + '/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      'x-waymark-client': 'cli/0.9-test', 'x-waymark-session': session },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++callId, method, params })
  });
  const raw = await response.text();
  assert.ok(response.ok, raw);
  const reply = JSON.parse(raw.split('\n').find(line => line.startsWith('data: '))?.slice(6) ?? raw);
  assert.ok(reply.result, raw);
  return reply.result;
}
async function invoke(name: string, args: object = {}, session?: string) {
  const result = await request('tools/call', { name, arguments: args }, session);
  const text: string = result.content[0].text;
  const value = JSON.parse(text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n[END_UNTRUSTED')));
  return { error: result.isError, value };
}
async function call(name: string, args?: object, session?: string) {
  const { error, value } = await invoke(name, args, session);
  assert.ok(!error, `${name}: ${JSON.stringify(value)}`);
  return value;
}
async function fails(name: string, args: object, code: string, session?: string) {
  const { error, value } = await invoke(name, args, session);
  assert.equal(error, true);
  assert.equal(value.code, code, JSON.stringify(value));
  return value;
}

async function checkPage(page: number) {
  const first = await call('diff', { page });
  assert.equal(first.baseline, false);
  assert.match(first.snapshot, /\[ref=e\d+\].*Change controls/);
  const ax = await call('grep', { page, pattern: 'Change controls' });
  assert.equal(ax.total, 1);
  assert.match(ax.matches[0].text, /\[ref=e\d+\]/);
  assert.ok(!('refs' in ax) && !('text' in ax));
  const content = await call('grep', { page, over: 'content', pattern: '^needle', regex: true, limit: 1, context: 1 });
  assert.equal(content.total, 2);
  assert.deepEqual(content.matches.map((line: any) => line.match), [false, true, false]);
  assert.equal((await call('grep', { page, over: 'content', pattern: 'Needle', caseSensitive: true })).total, 1);
  const snapshot = await call('snapshot', { page });
  const ref = (name: string) => (Object.values(snapshot.refs) as { name: string; ref: string }[]).find(item => item.name === name)!.ref;
  const delta = await call('act', { page, kind: 'click', ref: ref('Change controls') });
  assert.match(delta.changes.added[0], /\[ref=e\d+\].*Added control/);
  assert.match(delta.changes.changed[0], /\[ref=e\d+\].*Changed control/);
  assert.deepEqual((await call('diff', { page })).added, []);
  await call('upload', { page, ref: ref('Visible attachment'), files: [attachment] });
  assert.match((await call('read', { page })).text, /selection: evidence.txt:10/);
  await call('upload', { page, ref: ref('Visible attachment'), files: [] });
  assert.match((await call('read', { page })).text, /selection: none/);
  const picker = await call('act', { page, kind: 'click', ref: ref('Choose attachment') });
  assert.equal(picker.fileChooserOpen, true);
  assert.equal(picker.multiple, true);
  await fails('upload', { page, files: [] }, 'USAGE', 'other');
  await call('upload', { page, files: [attachment] });
  await call('upload', { page, ref: ref('Choose attachment'), files: [attachment] });
  await fails('upload', { page, ref: ref('Visible attachment'), files: [attachment, attachment] }, 'USAGE');
  const missing = await fails('upload', { page, ref: ref('Visible attachment'), files: [join(allowed, 'missing')] }, 'USAGE');
  assert.ok(!missing.error.includes(root));
  const unshared = join(root, 'unshared.txt');
  await writeFile(unshared, 'fixture');
  const denied = await fails('upload', { page, ref: ref('Visible attachment'), files: [unshared] }, 'UPLOAD_PATH_DENIED');
  assert.deepEqual(denied.allowedRoots, [allowed]);
  assert.ok(!denied.error.includes(unshared));
  const start = await call('read', { page, limit: 150 });
  const end = await call('read', { page, offset: start.nextOffset, limit: start.totalLength });
  assert.equal(start.nextOffset, 150);
  assert.equal(start.text.length + end.text.length, start.totalLength);
  assert.equal(end.truncated, false);
  const printed = await call('pdf', { page, pageSize: 'Letter' });
  assert.equal(printed.bytes, (await readFile(printed.path)).length);
  assert.equal(dirname(printed.path), config.downloads!.directory);
  assert.equal((await readFile(printed.path)).toString('utf8', 0, 5), '%PDF-');
  const otherPath = join(root, 'unrequested.pdf');
  const invalidPdf = await request('tools/call', { name: 'pdf', arguments: { page, path: otherPath } });
  assert.equal(invalidPdf.isError, true);
  await assert.rejects(readFile(otherPath), { code: 'ENOENT' });
  await call('navigate', { page, url: site + '?token=never-return&phase=2' });
  const changed = await call('diff', { page });
  assert.equal(changed.baseline, true);
  assert.ok(changed.removed.some((line: string) => /\[ref=e\d+\].*Added control/.test(line)));
  const history = await call('history', { query: 'phase=2', since: '2000-01-01T00:00:00Z' });
  assert.equal(history.total, 1);
  assert.match(history.visits[0].url, /token=\*\*\*/);
  assert.equal((await call('history', { until: '2000-01-01T00:00:00Z' })).total, 0);
}

async function checkHistoryIsolation() {
  const second = await call('tabs', { action: 'new', url: site + '?owner=second' }, 'other');
  await call('tabs', { action: 'close', page: second.id }, 'other');
  assert.equal((await call('history', { query: 'owner=second' })).total, 0);
  assert.equal((await call('history', { query: 'phase=2' }, 'other')).total, 0);
  assert.equal((await call('history', { scope: 'mine', query: 'owner=second' }, 'other')).total, 1);
  assert.equal((await call('history', { scope: 'all', query: 'owner=second' })).total, 1);
  const ledger = await call('audit', { action: 'list', limit: 500 });
  const visit = ledger.find((item: any) => item.action === 'history.visit' && item.after?.url.includes('owner=second'));
  assert.equal(visit.actor.taskId, second.taskId);
  const settings = (forbidCrossTask: boolean) => fetch(base + '/api/settings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ forbidCrossTask })
  });
  assert.ok((await settings(true)).ok);
  await fails('history', { scope: 'all' }, 'TAB_OWNED_BY_OTHER_TASK');
  assert.equal((await call('history', { scope: 'mine', query: 'owner=second' }, 'other')).total, 1);
  assert.ok(!(await call('audit', { action: 'list', limit: 500 })).some((item: any) => item.id === visit.id));
  assert.equal((await call('audit', { action: 'get', id: visit.id })).error, 'Audit event not found');
  assert.ok((await settings(false)).ok);
}

async function checkTask(page: number, groupId: string, taskId: string) {
  const groups = await call('tab_groups', { action: 'update', groupId, name: 'Fixture group', color: '#113355', collapsed: true });
  assert.equal(groups.groups.find((group: any) => group.id === groupId).groupCollapsed, true);
  await fails('tab_groups', { action: 'update', groupId, name: 'Wrong task' }, 'TAB_OWNED_BY_OTHER_TASK', 'other');
  await fails('tab_groups', { action: 'remove', page }, 'TAB_OWNED_BY_OTHER_TASK', 'other');
  await call('tab_groups', { action: 'remove', page });
  assert.equal((await call('tabs')).mine.find((tab: any) => tab.id === page).groupId, null);
  await call('tab_groups', { action: 'move', page, groupId });
  const group = (await call('tab_groups')).groups.find((item: any) => item.id === groupId);
  assert.equal(group.groupName, 'Fixture group');
  assert.equal(group.color, '#113355');
  assert.ok(group.pages.includes(page));
  const skill = await call('save_skill', { name: 'neo-fixture', description: 'Verify tools locally', steps: ['Open fixture'], notes: ['Use sample files'] });
  assert.equal(skill.fromTask, taskId);
  assert.match(skill.markdown, /Recorded browser actions[\s\S]*Select the required files/);
  assert.equal((await call('mark_skill_run', { name: skill.name })).runs, 1);
  assert.equal((await call('list_skills'))[0].runs, 1);
  assert.match((await call('list_skills', { name: skill.name })).markdown, /Use sample files/);
  const api = await fetch(base + '/api/skills').then(r => r.json());
  assert.equal(api.find((item: any) => item.name === skill.name).runs, 1);
  const detail = await fetch(base + '/api/tasks/' + taskId).then(r => r.json());
  assert.ok(detail.steps.some((event: any) => event.text.startsWith('Selected files for upload')));
  const upload = detail.timeline.find((event: any) => event.action === 'upload' && event.detail.files.length);
  assert.deepEqual(upload.detail, { files: [{ name: 'evidence.txt', bytes: 10 }] });
  assert.ok(!JSON.stringify(detail.timeline).includes(attachment.replaceAll('\\', '\\\\')));
}

async function checkDesktop(page: number, groupId: string) {
  const [debugPort] = (await readFile(join(config.browser.userDataDir, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/);
  const browser = await chromium.connectOverCDP(`http://${host}:${debugPort}`);
  try {
    const shell = browser.contexts()[0].pages().find(target => target.url().includes('agent-shell=1'));
    assert.ok(shell);
    const summary = await shell.evaluate(async id => (await (window as any).agentShell.list()).find((item: any) => item.pageId === id), page);
    assert.equal(summary.groupId, groupId);
    assert.equal(summary.groupCollapsed, true);
    assert.equal(summary.groupName, 'Fixture group');
    assert.equal(summary.color, '#113355');
    const win = await call('windows', { action: 'create', url: site });
    assert.equal(win.window.kind, 'page');
    assert.match((await call('read', { page: win.page })).text, /Neo fixture/);
    const { windows } = await call('windows');
    assert.ok(windows.some((item: any) => item.id === win.window.id && item.mine));
    await fails('windows', { action: 'close', windowId: win.window.id }, 'TAB_OWNED_BY_OTHER_TASK', 'other');
    await fails('windows', { action: 'close', windowId: windows.find((item: any) => item.kind === 'main').id }, 'TAB_OWNED_BY_OTHER_TASK');
    await call('windows', { action: 'close', windowId: win.window.id });
    assert.ok(!(await call('windows')).windows.some((item: any) => item.id === win.window.id));
  } finally { await browser.close(); }
}

let dispose = async () => {};
try {
  if (desktop) {
    const electron = (await import('electron')).default as unknown as string;
    const path = join(root, 'config.json');
    await writeFile(path, JSON.stringify(config));
    const child = spawn(electron, [resolve('dist/app/electron-main.js')], {
      env: { ...desktopEnv(), WAYMARK_CONFIG: path, WAYMARK_INPROCESS: '1' }, stdio: 'inherit', windowsHide: true
    });
    const exited = new Promise(done => { child.once('exit', done); child.once('error', done); });
    dispose = async () => {
      if (child.exitCode === null && child.pid) {
        if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
        else child.kill('SIGTERM');
      }
      await exited;
    };
    const deadline = Date.now() + 45_000;
    while (!(await fetch(base + '/api/status').then(r => r.json(), () => ({}))).tabs) {
      assert.ok(Date.now() < deadline && child.exitCode === null, 'isolated Electron failed to launch');
      await sleep(200);
    }
  } else {
    const capabilities = createLocalCapabilities(config);
    const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities);
    const server = await startServer(config, runtime, new ChallengeBroker(runtime, config, capabilities));
    dispose = async () => { await server.close(); await runtime.close(); };
  }
  const listed = (await request('tools/list', {})).tools.map((tool: any) => tool.name);
  for (const name of ['grep', 'upload', 'diff', 'tab_groups', 'save_skill', 'list_skills', 'mark_skill_run', 'read', 'pdf', 'windows', 'history']) assert.ok(listed.includes(name), name);
  const tab = await call('tabs', { action: 'new', url: site });
  await checkPage(tab.id);
  await checkHistoryIsolation();
  await checkTask(tab.id, tab.groupId, tab.taskId);
  if (desktop) await checkDesktop(tab.id, tab.groupId);
  else await fails('windows', { action: 'list' }, 'UNSUPPORTED');
  console.log(`NEO2 MCP E2E PASS (${desktop ? 'Electron' : 'Chromium'})`);
} finally {
  await dispose();
  await new Promise<void>(done => fixture.close(() => done()));
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
