import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium, type Browser } from 'playwright-core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import { startServer } from '../src/server.js';
import { TaskStore } from '../src/tasks/TaskStore.js';
import type { Storage } from '../src/web/consoleApi.js';
import { removeDir } from './fixtures/removeDir.js';

const root = mkdtempSync(join(tmpdir(), 'waymark-09-e2e-'));
const probe = createServer();
await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
const port = (probe.address() as { port: number }).port;
assert.notEqual(port, 9510);
await new Promise<void>(resolve => probe.close(() => resolve()));
const fixture = createServer((req, res) => {
  if (req.url === '/broken') { req.socket.destroy(); return; }
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(req.url === '/interstitial' ? readFileSync('tests/fixtures/interstitial.html') : '<title>Fixture</title><main>Application content</main>');
});
await new Promise<void>(resolve => fixture.listen(0, '127.0.0.1', resolve));
const site = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`;
const api = `http://127.0.0.1:${port}`;
const local = join(root, 'local.json');
writeFileSync(local, JSON.stringify({ profiles: { qa: { label: 'QA', proxy: 'http://fixture-user:fixture-pass@127.0.0.1:7890' } } }));
const config = loadConfig('server', { quiet: true, local });
config.server.port = port;
config.settingsFile = join(root, 'settings.json');
config.taskDirectory = join(root, 'tasks');
config.audit = { directory: join(root, 'audit'), captureScreenshots: false };
config.challenge.ocrPrewarm = 'off';
// The browser below stands for the desktop window's own context, so its tabs go there.
config.mode = 'desktop'; config.browser.engine = 'electron';
config.browser.allowPageScripts = false; // page scripts are on by default; this run checks the error when an owner turns them off
process.env.CODEX_HOME = join(root, 'codex');
const old = new TaskStore(config.taskDirectory, () => Date.now() - 3 * 86_400_000);
const oldTask = old.connect('old-session', { kind: 'cli', label: 'Waymark CLI' });
old.disconnect('old-session', 0);
let browser: Browser;
const openBrowser = async () => {
  browser = await chromium.launch({ channel: process.env.WAYMARK_CHROME ? undefined : 'chrome', executablePath: process.env.WAYMARK_CHROME, headless: true });
  return browser.newContext();
};
let available = true;
const context = await openBrowser();
const capabilities = createLocalCapabilities(config);
const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities, {
  context, close: async () => browser.close(),
  reconnect: async () => available ? openBrowser() : new Promise(() => {})
});
const challenges = new ChallengeBroker(runtime, config, capabilities);
const events: string[] = [];
const server = await startServer(config, runtime, challenges, {
  humanHelp: request => events.push(request.status), notification: () => { events.push('notification'); return true; }
});
const clients: Client[] = [];
const transports: StreamableHTTPClientTransport[] = [];
async function connect(name: string) {
  const transport = new StreamableHTTPClientTransport(new URL(api + '/mcp'));
  const client = new Client({ name, version: '9.9' });
  await client.connect(transport);
  assert.ok(transport.sessionId);
  clients.push(client);
  transports.push(transport);
  // The transport travels with the caller: sessions connected together finish connecting in any order.
  return Object.assign(async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { text: string }[])[0].text;
    return { isError: !!result.isError, ...JSON.parse(text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n[END_UNTRUSTED_PAGE_CONTENT'))) };
  }, { transport });
}
const post = async (path: string, body: unknown) => {
  const response = await fetch(api + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.ok(response.ok, `${path}: ${response.status} ${response.ok ? '' : await response.text()}`);
  return response.json();
};
const get = async (path: string) => {
  const response = await fetch(api + path, { redirect: 'manual' });
  assert.ok(response.ok, path + ': ' + response.status);
  return response.json();
};
/** The disk is counted beside the calls (#262): the first answers after a start have no numbers yet. */
async function storage(): Promise<Storage> {
  for (const until = Date.now() + 30_000; ;) {
    const answer: Storage = await get('/api/storage');
    if (!answer.counting) return answer;
    assert.ok(Date.now() < until, `the count did not end: ${JSON.stringify(answer)}`);
    await sleep(50);
  }
}
let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
let streamError: unknown;
try {
  const stream = await fetch(api + '/api/events');
  assert.match(stream.headers.get('content-type') ?? '', /text\/event-stream/);
  const streamReader = reader = stream.body!.getReader();
  const chunks: string[] = [];
  const streamed = (async () => {
    const decoder = new TextDecoder();
    while (true) {
      const chunk = await streamReader.read();
      if (chunk.done) return;
      chunks.push(decoder.decode(chunk.value, { stream: true }));
    }
  })().catch(error => { streamError = error; });
  const [a, b] = await Promise.all([connect('claude-code'), connect('codex-mcp-client')]);
  const [alice, bob] = await Promise.all([a('whoami'), b('whoami')]);
  assert.equal(alice.agent, 'claude-code');
  assert.equal(bob.agent, 'codex');
  assert.notEqual(alice.taskId, bob.taskId);
  assert.notEqual(alice.groupId, bob.groupId);
  assert.equal(alice.isolation, 'per-connection');
  const first = await get('/api/tasks?status=working,waiting_human&limit=1');
  assert.equal(first.tasks.length, 1);
  assert.ok(first.nextBefore);
  const second = await get('/api/tasks?status=working,waiting_human&limit=1&before=' + encodeURIComponent(first.nextBefore));
  assert.equal(second.tasks.length, 1);
  assert.notEqual(first.tasks[0].id, second.tasks[0].id);
  assert.equal(second.nextBefore, null);
  const connected = await get('/api/clients');
  assert.equal(connected.mcp, api + '/mcp?profile=extended');
  assert.ok(connected.clients.some((client: any) => client.label === 'Codex' && client.connected && client.configPath));
  assert.match((await post('/api/clients/codex/connect', {})).message, /Configured Waymark/);
  assert.match(readFileSync(join(process.env.CODEX_HOME, 'config.toml'), 'utf8'), /\[mcp_servers.waymark\]\nurl = "http[^"]+\/mcp\?profile=extended"/);
  assert.match((await post('/api/clients/codex/connect', {})).message, /already configured/);
  const settings = await post('/api/settings', { showWorking: false, profiles: [] });
  assert.equal(settings.showWorking, false);
  assert.ok(settings.profiles.some((profile: any) => profile.name === 'qa' && profile.proxy === 'http://fixture-user:***@127.0.0.1:7890'), JSON.stringify(settings.profiles));
  assert.doesNotMatch(JSON.stringify(settings), /fixture-pass/);
  assert.equal((await get('/api/status')).version, JSON.parse(readFileSync('package.json', 'utf8')).version);
  for (const [route, hash] of [['audit', '#/history'], ['agents', '#/history'], ['insights', '#/insights']]) {
    assert.equal((await fetch(api + '/' + route, { redirect: 'manual' })).headers.get('location'), '/home' + hash);
    assert.equal((await fetch(api + '/' + route + '?classic=1')).status, 200);
    assert.equal((await fetch(api + '/legacy/' + route)).status, 200);
  }
  assert.deepEqual(await get('/api/skills'), []);
  mkdirSync(join(root, 'skills', 'sample'), { recursive: true });
  writeFileSync(join(root, 'skills', 'sample', 'SKILL.md'), '---\nname: sample\ndescription: Local sample\n---\n# Sample\n');
  assert.equal((await get('/api/skills'))[0].description, 'Local sample');
  assert.match((await get('/api/skills/sample')).markdown, /# Sample/);
  assert.equal((await fetch(api + '/api/skills/missing')).status, 404);
  const savedSkill = await fetch(api + '/api/tasks/' + alice.taskId + '/skill', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ steps: ['Inspect the local fixture'] })
  });
  assert.equal(savedSkill.status, 201);
  assert.equal((await savedSkill.json()).fromTask, alice.taskId);
  assert.ok((await get('/api/skills')).some((skill: any) => skill.name === 'task-' + alice.taskId));
  const recording = join(config.audit.directory, 'recordings', 'expired.bin');
  mkdirSync(join(config.audit.directory, 'recordings'), { recursive: true });
  writeFileSync(recording, 'expired');
  const expired = new Date(Date.now() - 3 * 86_400_000);
  utimesSync(recording, expired, expired);
  assert.equal((await storage()).recordingsBytes, 7);
  const cleanup = await post('/api/storage/cleanup', { olderThanDays: 2 });
  assert.equal(cleanup.tasksRemoved, 1);
  assert.ok(cleanup.freedBytes > 7);
  assert.equal((await fetch(api + '/api/tasks/' + oldTask.id)).status, 404);
  assert.equal((await storage()).recordingsBytes, 0);
  console.log('PASS: pagination, client setup, console routes, settings, skills and storage');
  await a('name_session', { name: 'Alice inventory' });
  const [tabA, tabB] = await Promise.all([a('tabs', { action: 'open', url: site + '/a' }), b('tabs', { action: 'open', url: site + '/b' })]);
  assert.ok(!tabA.isError && !tabB.isError, JSON.stringify({ tabA, tabB }));
  const list = await a('tabs');
  assert.deepEqual(list.mine.map((tab: { id: number }) => tab.id), [tabA.id]);
  assert.deepEqual(list.otherAgents.map((tab: { id: number }) => tab.id), [tabB.id]);
  assert.ok(!list.user.some((tab: { id: number }) => tab.id === tabA.id || tab.id === tabB.id));
  assert.match((await b('navigate', { page: tabA.id, url: site + '/shared' })).warning, /Alice inventory/);
  // #25: two MCP sessions of the same client (same clientInfo, no account) are separate, separately named tasks.
  const [one, two] = await Promise.all([connect('claude-code'), connect('claude-code')]);
  await one('name_session', { name: 'Same client one' });
  await two('name_session', { name: 'Same client two' });
  const [whoOne, whoTwo] = await Promise.all([one('whoami'), two('whoami')]);
  assert.equal(whoOne.agent, whoTwo.agent);
  assert.notEqual(whoOne.session, whoTwo.session);
  assert.equal(whoOne.sessionLabel, 'Same client one');
  assert.equal(whoTwo.sessionLabel, 'Same client two');
  assert.notEqual(whoOne.taskId, whoTwo.taskId);
  assert.notEqual(whoOne.groupId, whoTwo.groupId);
  const [tabOne, tabTwo] = await Promise.all([one('tabs', { action: 'open', url: site + '/one' }), two('tabs', { action: 'open', url: site + '/two' })]);
  assert.ok(!tabOne.isError && !tabTwo.isError, JSON.stringify({ tabOne, tabTwo }));
  const [listOne, listTwo] = await Promise.all([one('tabs'), two('tabs')]);
  const ids = (tabs: { id: number }[]) => tabs.map(tab => tab.id);
  assert.deepEqual(ids(listOne.mine), [tabOne.id]);
  assert.deepEqual(ids(listTwo.mine), [tabTwo.id]);
  assert.ok(ids(listOne.otherAgents).includes(tabTwo.id) && ids(listTwo.otherAgents).includes(tabOne.id));
  const theirs = listOne.otherAgents.find((tab: any) => tab.id === tabTwo.id);
  assert.equal(theirs.taskName, 'Same client two');
  assert.equal(theirs.sessionLabel, 'Same client two');
  for (const [listed, who] of [[listOne, whoOne], [listTwo, whoTwo]]) {
    assert.equal(listed.isolation, 'per-connection');
    assert.equal(listed.isolation, who.isolation);
    assert.equal(listed.taskId, who.taskId);
    assert.equal(listed.groupId, who.groupId);
    assert.equal(listed.sessionLabel, who.sessionLabel);
    assert.equal(listed.sharedTask, undefined);
  }
  assert.equal(listOne.taskName, 'Same client one');
  const mineOnly = await one('tabs', { mine: true });
  assert.deepEqual(ids(mineOnly.mine), [tabOne.id]);
  assert.deepEqual(mineOnly.otherAgents, []);
  assert.deepEqual(mineOnly.user, []);
  assert.match((await two('navigate', { page: tabOne.id, url: site + '/one-shared' })).warning, /Same client one/);
  assert.match((await two('act', { page: tabOne.id, kind: 'scroll', direction: 'down' })).warning, /Same client one/);
  // Legacy stateless CLI calls with an explicit session identifier keep working and say that they share a task.
  const rawList = await fetch(api + '/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-waymark-client': 'cli/0.9.0', 'x-waymark-session': 'iss-legacy-test' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'tabs', arguments: { action: 'list' } } })
  });
  assert.ok(rawList.ok, String(rawList.status));
  const rawBody = await rawList.text();
  const rawMessage = JSON.parse(rawBody.split('\n').find(line => line.startsWith('data: '))?.slice(6) ?? rawBody);
  const legacyText: string = rawMessage.result.content[0].text;
  const legacy = JSON.parse(legacyText.slice(legacyText.indexOf('\n') + 1, legacyText.lastIndexOf('\n[END_UNTRUSTED_PAGE_CONTENT')));
  assert.ok(Array.isArray(legacy.mine) && Array.isArray(legacy.user), legacyText);
  assert.equal(legacy.isolation, 'shared-stateless');
  assert.equal(legacy.sharedTask, true);
  await post('/api/settings', { forbidCrossTask: true, tidyOnFinish: false });
  assert.equal((await b('navigate', { page: tabA.id, url: site + '/refused' })).code, 'TAB_OWNED_BY_OTHER_TASK');
  assert.equal((await two('navigate', { page: tabOne.id, url: site + '/refused' })).code, 'TAB_OWNED_BY_OTHER_TASK');
  assert.equal((await two('act', { page: tabOne.id, kind: 'scroll', direction: 'down' })).code, 'TAB_OWNED_BY_OTHER_TASK');
  assert.equal((await b('read')).page, tabB.id);
  const detail = await fetch(`${api}/api/tasks/${alice.taskId}`).then(res => res.json());
  assert.ok(detail.timeline.length > 0 && detail.timeline.every((step: any) => step.actor.taskId === alice.taskId));
  assert.deepEqual(detail.tabs.map((tab: any) => tab.id), [tabA.id]);
  assert.equal(detail.tabs[0].pageId, tabA.id);
  assert.equal(detail.tabs[0].open, true);
  assert.ok(detail.steps.length && detail.steps.every((step: any, i: number) => step.text && (!i || step.at <= detail.steps[i - 1].at)));
  console.log('PASS: independent MCP identities, three sections, cross-task policy and task audit');

  const scripts = await a('evaluate', { page: tabA.id, expression: 'document.title' });
  assert.equal(scripts.code, 'PAGE_SCRIPTS_OFF', JSON.stringify(scripts));
  assert.ok(scripts.error.includes(resolvePath(local)) && scripts.error.includes(resolvePath(config.settingsFile)), scripts.error);
  assert.equal(scripts.localFile, resolvePath(local));
  assert.equal(scripts.settingsFile, resolvePath(config.settingsFile));
  assert.deepEqual(scripts.howToEnable, { browser: { allowPageScripts: true } });
  console.log('PASS: PAGE_SCRIPTS_OFF names the shared override and runtime settings files in use');

  const count = runtime.pageCount();
  const failed = await a('tabs', { action: 'open', url: site + '/broken' });
  assert.equal(failed.closed, true, JSON.stringify(failed));
  assert.equal(runtime.pageCount(), count);
  const retained = await a('tabs', { action: 'open', url: site + '/broken', keepOnError: true });
  assert.equal((await a('tabs')).mine.find((tab: any) => tab.id === retained.page).error, 'NAVIGATION_FAILED');
  assert.deepEqual((await a('tabs', { action: 'close', filter: { task: 'mine', error: true }, exceptPage: tabA.id })).closed, [retained.page]);
  assert.equal(runtime.pageCount(), count);
  console.log('PASS: failed open cleanup, error annotation and filtered bulk close');

  const requested = await a('request_human_help', { kind: 'login', reason: 'Please review the local form', page: tabA.id });
  assert.equal(requested.status, 'pending');
  const w = a('await_human_help', { id: requested.id, timeoutMs: 5_000 });
  assert.equal((await a('navigate', { page: tabA.id, url: site })).code, 'HUMAN_TAKEOVER');
  assert.ok(!(await a('read', { page: tabA.id })).isError);
  const summary = await get('/api/summary');
  assert.equal(summary.needsLook[0].id, requested.id);
  assert.equal(summary.needsLook[0].taskId, alice.taskId);
  assert.equal(summary.needsLook[0].origin, site);
  assert.ok(summary.connected.some((client: any) => client.kind === 'codex'));
  assert.equal(typeof summary.savedSeconds, 'number');
  assert.equal((await post('/api/human-help/' + requested.id + '/claim', {})).status, 'claimed');
  assert.equal((await get('/api/human-help'))[0].status, 'claimed');
  assert.equal((await a('navigate', { page: tabA.id, url: site })).code, 'HUMAN_TAKEOVER');
  const resolvedAt = performance.now();
  await post(`/api/human-help/${requested.id}/resolve`, { note: 'Reviewed' });
  assert.equal((await w).status, 'resolved');
  assert.ok(performance.now() - resolvedAt < 1000);
  assert.deepEqual(events, ['pending', 'notification', 'claimed', 'resolved']);
  assert.equal((await post('/api/human-help', { kind: 'other', reason: 'Test notification', test: true })).status, 'resolved');
  assert.deepEqual(await get('/api/human-help'), []);
  assert.equal(events.at(-1), 'notification');
  await sleep(50);
  assert.match(chunks.join(''), /event: ready/);
  assert.match(chunks.join(''), /event: task/);
  assert.match(chunks.join(''), /event: tab/);
  assert.match(chunks.join(''), /event: help\n/);
  assert.match(chunks.join(''), /event: status\n/);
  assert.match(chunks.join(''), /event: summary\n/);
  assert.match(chunks.join(''), /event: task-removed\n/);
  await streamReader.cancel();
  await streamed;
  assert.equal(streamError, undefined);
  console.log('PASS: human request, write freeze, readable tab and immediate handback');

  const interstitial = await a('tabs', { action: 'open', url: site + '/interstitial' });
  assert.equal(interstitial.challenge.kind, 'interstitial');
  const blocked = await a('read', { page: interstitial.id });
  assert.ok(!blocked.isError, JSON.stringify(blocked));
  assert.equal(blocked.challenge?.kind, 'interstitial', JSON.stringify(blocked));
  assert.ok(blocked.challenge.id !== undefined, JSON.stringify(blocked.challenge));
  assert.equal(blocked.challenge.id, interstitial.challenge.id);
  assert.equal(typeof blocked.challenge.status, 'string');
  const timedOut = await a('wait', { page: interstitial.id, challenge: 'passed', timeout: 200 });
  assert.equal(timedOut.matched, false);
  assert.equal(timedOut.challenge.status, 'human_required');
  const waiting = a('wait', { page: interstitial.id, challenge: 'passed', timeout: 3000 });
  await (await runtime.getPage(interstitial.id)).getByRole('button', { name: 'Clear local fixture' }).click();
  assert.equal((await waiting).matched, true);
  const handedBack = await a('read', { page: interstitial.id });
  assert.ok(!handedBack.isError, JSON.stringify(handedBack));
  assert.ok(!handedBack.challenge || handedBack.challenge.status === 'resolved_unverified', JSON.stringify(handedBack.challenge));
  assert.equal((await a('challenge', { action: 'status', id: String(blocked.challenge.id) })).status, 'resolved_unverified');
  console.log('PASS: passive interstitial detection and wait for local human clearance');

  await a.transport.terminateSession();
  const reconnect = await connect('claude-code');
  const rejoined = await reconnect('tabs', { action: 'new', groupId: alice.groupId });
  assert.ok(!rejoined.isError, JSON.stringify(rejoined));
  assert.equal((await reconnect('whoami')).taskId, alice.taskId);
  await post(`/api/tasks/${alice.taskId}/stop`, { closeTabs: false });
  assert.equal((await reconnect('tabs', { action: 'new' })).code, 'TASK_STOPPED');
  assert.ok(!(await reconnect('read', { page: tabA.id })).isError);
  console.log('PASS: group reconnect restores task; Stop leaves reads available');

  available = false;
  const disconnected = await b('tabs', { action: 'new' });
  assert.ok(disconnected.id);
  await browser!.close();
  const start = performance.now();
  const lost = await b('tabs', { action: 'open', url: site + '/after-loss' });
  const ms = performance.now() - start;
  assert.equal(lost.code, 'BROWSER_DEGRADED', JSON.stringify(lost));
  assert.ok(ms < 25_000, `${ms} ms`); // a call waits 20 s for a reconnect
  assert.equal((await b('tabs')).degraded, true);
  assert.equal((await fetch(api + '/api/status').then(r => r.json())).degraded, true);
  console.log(`PASS: actual Chromium disconnect -> BROWSER_DEGRADED in ${Math.round(ms)} ms`);
  available = true;
  const deadline = Date.now() + 42_000;
  while (runtime.isDegraded() && Date.now() < deadline) await sleep(250);
  assert.equal(runtime.isDegraded(), false);
  assert.ok((await b('tabs', { action: 'open', url: site + '/healed' })).id);
  console.log('PASS: scheduled browser self-heal and next open');
} finally {
  await reader?.cancel().catch(() => undefined);
  await Promise.allSettled(clients.map(client => client.close()));
  await server.close();
  await runtime.close();
  fixture.closeAllConnections();
  await new Promise<void>(resolve => fixture.close(() => resolve()));
  removeDir(root);
}
