import assert from 'node:assert/strict';
import { statSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { host } from '../src/platform.js';
import { browsersOf, Instance, keepersOf, noChromium, site, until } from './fixtures/handover/rig.js';

const DRAFT = '<title>Draft</title><textarea id="draft"></textarea><script>window.count = 0; setInterval(() => { window.count += 1; }, 20)</script>';
const live = { skip: noChromium, timeout: process.platform === 'win32' ? 300_000 : 120_000 };

test('#142 (a): an update keeps the typed text, the running script, the page ids and the client session', live, async t => {
  const { url, hits } = await site(t, () => DRAFT), waymark = await Instance.create(t);
  await waymark.start();
  await waymark.connect();
  const first = await waymark.json('navigate', { url });
  await waymark.json('tabs', { action: 'new', url: `${url}second` });
  await waymark.evaluate('draft.value = "half a letter"; window.mark = "same document"; 1', { page: first.pageId });
  const tabs = async () => (await waymark.json('tabs', { action: 'list' })).mine.map(({ id, url, openedBy }: any) => ({ id, url, agent: openedBy.agent, session: openedBy.session }));
  const before = await tabs(), [browser] = browsersOf(waymark.root);

  // Unsaved text stops an ordinary restart. A handover keeps it, so there is nothing to wait for.
  const plan = await waymark.api('GET', '/api/restart');
  assert.deepEqual(plan.blockers.map(({ kind, urls }: any) => [kind, urls]), [['unsaved_input', [before[0].url]]], 'the page is named (#395)');
  assert.deepEqual(plan.handover.blockers, []);
  assert.deepEqual(plan.handover.profiles, [{ profile: 'default', engine: 'chromium', pages: before.map(({ id }: any) => id) }]);

  const left = await waymark.leave();
  assert.deepEqual(left.handover, [{ profile: 'default', engine: 'chromium', result: 'handed_over', tabs: 2 }]);
  // Windows keeps no such mode: there the folder of the user is closed to others.
  if (process.platform !== 'win32') assert.equal(statSync(waymark.recordFile()).mode & 0o777, 0o600);
  const count = hits.length;

  await waymark.start();
  assert.equal(waymark.hasRecord(), false, 'the record is used once');
  assert.deepEqual(browsersOf(waymark.root), [browser], 'the same browser process');
  assert.deepEqual((await waymark.api('GET', '/api/restart')).handover.last.browsers, left.handover);
  // A client may send its first calls side by side.
  assert.deepEqual(await Promise.all([tabs(), tabs()]), [before, before], 'answered in the session that was opened before the update');
  const [text, mark, counted] = await waymark.evaluate('[draft.value, window.mark, window.count]', { page: first.pageId });
  assert.equal(text, 'half a letter');
  assert.equal(mark, 'same document');
  await until('the script of the page goes on', async () => await waymark.evaluate('window.count', { page: first.pageId }) > counted);
  assert.equal(await waymark.evaluate('location.pathname', { page: before[1].id }), '/second');
  assert.equal(hits.length, count, 'no page was loaded again');
  assert.deepEqual(waymark.events('browser.handover').map(({ detail }) => detail.side), ['leaving', 'starting']);

  // From here it is an ordinary browser: it ends with its Waymark, and the one who kept it is gone.
  await until('the keeper has ended', () => !keepersOf(waymark.root).length);
  await waymark.stop();
  await until('the browser has ended', () => !browsersOf(waymark.root).length);
});

test('a named job keeps its task and tabs across an update without an open MCP session', live, async t => {
  const { url } = await site(t, () => DRAFT), waymark = await Instance.create(t);
  const call = async (job: string, name: string, args: Record<string, unknown> = {}) => {
    const response = await fetch(`http://127.0.0.1:${waymark.port}/mcp`, {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-waymark-job': job, connection: 'close' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
    });
    const raw = await response.text(), reply = JSON.parse(/^data: (.*)$/m.exec(raw)?.[1] ?? raw);
    const text = reply.result.content[0].text;
    assert.ok(!reply.result.isError, text);
    return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
  };
  await waymark.start();
  const { id } = await call('Nightly', 'tabs', { action: 'new', url });
  const { taskId } = await call('Nightly', 'whoami');
  assert.ok(taskId && id);
  assert.ok((await waymark.leave()).ok);
  await waymark.start();
  assert.equal((await call('Nightly', 'whoami')).taskId, taskId);
  assert.deepEqual((await call('Nightly', 'tabs', { action: 'list' })).mine.map((tab: { id: number }) => tab.id), [id]);
  assert.notEqual((await call('Other', 'whoami')).taskId, taskId);
  await waymark.stop();
});

/** Two tabs, left for the next Waymark. */
async function twoTabsLeft(t: test.TestContext, options: Record<string, unknown> = {}, settings: Record<string, any> = {}) {
  const { url } = await site(t, () => DRAFT), waymark = await Instance.create(t, settings);
  await waymark.start();
  await waymark.connect();
  await waymark.json('navigate', { url });
  await waymark.json('tabs', { action: 'new', url: `${url}second` });
  const { mine } = await waymark.json('tabs', { action: 'list' }), [browser] = browsersOf(waymark.root);
  const ids = [url, `${url}second`].map(address => mine.find((tab: any) => tab.url === address)?.id as number);
  assert.ok(ids[0] && ids[1], JSON.stringify(mine));
  const { handover } = await waymark.leave(options);
  assert.deepEqual(handover.map(({ result }: any) => result), ['handed_over'], JSON.stringify(handover));
  return { waymark, url, ids, browser };
}
/** The old browser is gone, the reason is given, and the tabs come back under their ids. */
async function cameBack({ waymark, url, ids, browser }: Awaited<ReturnType<typeof twoTabsLeft>>, reason: RegExp) {
  const { browsers } = (await waymark.api('GET', '/api/restart')).handover.last;
  assert.equal(browsers[0].result, 'restarted');
  assert.match(browsers[0].reason, reason);
  assert.equal(waymark.hasRecord(), false);
  assert.ok(!browsersOf(waymark.root).includes(browser), 'the browser that was left open is closed');
  assert.doesNotMatch(await waymark.call('evaluate', { expression: '1', page: ids[1] }), /This is a user tab/, 'and stay the agent\'s own');
  assert.equal(await waymark.evaluate('location.href', { page: ids[1] }), `${url}second`);
  assert.equal(await waymark.evaluate('location.href', { page: ids[0] }), url);
  await waymark.stop();
  await until('the browser has ended', () => !browsersOf(waymark.root).length);
}

for (const [name, change, reason] of [
  ['another engine version', { engineVersion: '99.0.0.1' }, /another version/],
  ['a process number given out again', { started: '1' }, /no longer running/],
  ['a wrong token', { token: 'x'.repeat(43) }, /wrong token/],
  ['a DevTools port that is not the browser\'s', { port: 9 }, /does not answer/],
  ['a record of a later release', { version: 99 }, /a later Waymark left it/]
] as const) test(`#142: ${name} closes the browser cleanly and brings the tabs back`, live, async t => {
  const left = await twoTabsLeft(t);
  writeFileSync(left.waymark.recordFile(), JSON.stringify({ ...left.waymark.record(), ...change }));
  await left.waymark.start();
  await cameBack(left, reason);
});

test('#142: nobody comes before the deadline: the browser closes by itself and the tabs come back later', live, async t => {
  const left = await twoTabsLeft(t, { seconds: 2 });
  await until('the browser is closed', () => !browsersOf(left.waymark.root).length, 12_000);
  await until('its keeper is gone', () => !keepersOf(left.waymark.root).length);
  assert.equal(left.waymark.hasRecord(), false);
  await left.waymark.start();
  await cameBack(left, /closed before this Waymark was ready/);
});

// `waymark stop`, the way back of an update and the task manager end a program that hangs with every process below it. A browser that
// was taken over is not below it, but whoever watches over it was. Elsewhere a watcher has a group of its own.
test('#496: a Waymark that is ended with everything below it takes the browser along that it had taken over', { ...live, skip: live.skip || process.platform !== 'win32' && 'only Windows ends a process with those below it' }, async t => {
  const { waymark, browser } = await twoTabsLeft(t);
  await waymark.start();
  assert.deepEqual(browsersOf(waymark.root), [browser]);
  await until('the keeper has ended', () => !keepersOf(waymark.root).length);
  await host.killProcessTree(waymark.running!.proc.pid!);
  await until('the browser has ended', () => !browsersOf(waymark.root).length);
});

test('#142: settings that a running browser cannot take on mean a restart, and the reason names them', live, async t => {
  const left = await twoTabsLeft(t);
  await left.waymark.start({ persona: 'on', geo: 'JP' });
  await cameBack(left, /the (proxy or identity settings|identity of the profile) changed/);
});

test('#142: a DevTools port that another browser answers on is not touched', live, async t => {
  const left = await twoTabsLeft(t), other = await twoTabsLeft(t);
  writeFileSync(left.waymark.recordFile(), JSON.stringify({ ...left.waymark.record(), port: other.waymark.record().port }));
  await left.waymark.start();
  await cameBack(left, /port belongs to another process/);
  assert.deepEqual(browsersOf(other.waymark.root), [other.browser], 'the other one runs on');
  await other.waymark.start();
  assert.equal((await other.waymark.api('GET', '/api/restart')).handover.last.browsers[0].result, 'handed_over');
  await other.waymark.stop();
});

// The default profile's browser lies in the folder itself, one in Chrome in a folder of its engine.
for (const engine of ['chromium', 'chrome'] as const) test(`#142: two profiles at once, the second in ${engine}, and the way back to the release before`, { ...live, skip: live.skip || (engine === 'chrome' && !findEngineExecutable('chrome') ? 'No Google Chrome on this host' : false) }, async t => {
  const { url } = await site(t, () => DRAFT);
  const waymark = await Instance.create(t, { browser: { persona: 'on', geo: 'JP' }, profiles: { shop: { engine, proxy: 'direct' }, far: { engine: 'chromium', proxy: 'http://user:secret@127.0.0.1:9' } } });
  await waymark.start();
  await waymark.connect();
  await waymark.json('navigate', { url });
  await waymark.json('tabs', { action: 'new', url: `${url}shop`, profile: 'shop' });
  const tabs = async () => (await waymark.json('tabs', { action: 'list' })).mine.map(({ id, url, profile, openedBy }: any) => ({ id, url, profile, session: openedBy.session }));
  const before = await tabs(), browsers = browsersOf(waymark.root).sort();
  assert.equal(browsers.length, 2);
  await waymark.evaluate('draft.value = "typed by a person"; 1', { page: before[1].id });

  // Three starts: the new release, and then the old one again.
  for (const round of ['update', 'back']) {
    const { handover } = await waymark.leave();
    assert.deepEqual(handover.map(({ profile, result }: any) => [profile, result]).sort(), [['default', 'handed_over'], ['shop', 'handed_over']], `${round}: ${JSON.stringify(handover)}`);
    await waymark.start();
    assert.deepEqual(browsersOf(waymark.root).sort(), browsers, round);
    assert.deepEqual(await tabs(), before, round);
    assert.equal(await waymark.evaluate('draft.value', { page: before[1].id }), 'typed by a person');
    assert.equal(await waymark.evaluate('Intl.DateTimeFormat().resolvedOptions().timeZone', { page: before[0].id }), 'Asia/Tokyo');
  }

  // The replacement bridge can bind the same browser-facing port.
  await waymark.json('tabs', { action: 'new', url: 'about:blank', profile: 'far' });
  const { profiles } = (await waymark.api('GET', '/api/restart')).handover;
  assert.deepEqual(profiles.map(({ profile, reason }: any) => [profile, Boolean(reason)]).sort(), [['default', false], ['far', false], ['shop', false]]);
  await waymark.stop();
});

test('#142 (d): the password bridge keeps its port, browser and document', live, async t => {
  const { url } = await site(t, () => DRAFT);
  const app = await Instance.create(t, { profiles: { far: { engine: 'chromium', proxy: 'http://user:fixture@127.0.0.1:9' } } });
  await app.start();
  await app.connect();
  await app.json('tabs', { action: 'new', url, profile: 'far' });
  const page = (await app.json('tabs', { action: 'list' })).mine.find((row: any) => row.profile === 'far').id;
  await app.evaluate('draft.value = "not saved"; 1', { page });
  const before = browsersOf(app.root);
  const { handover } = await app.leave();
  assert.equal(handover.find((item: any) => item.profile === 'far')?.result, 'handed_over');
  await app.start();
  assert.deepEqual(browsersOf(app.root), before);
  assert.equal(await app.evaluate('draft.value', { page }), 'not saved');
  await app.stop();
});

test('#142: a call that the restart cuts off says that it may have taken effect, and is not repeated', live, async t => {
  const { url, hits } = await site(t, () => DRAFT), waymark = await Instance.create(t);
  await waymark.start();
  await waymark.connect();
  await waymark.json('navigate', { url });
  const pending = waymark.call('evaluate', { expression: 'fetch("/ordered", { method: "POST" }).then(() => new Promise(() => {}))' });
  await until('the call is under way', () => hits.includes('/ordered'));
  assert.deepEqual((await waymark.api('GET', '/api/restart')).handover.blockers.map(({ kind }: any) => kind), ['busy_tabs']);
  assert.equal((await waymark.leave()).ok, false, 'without force it waits');
  await waymark.leave({ force: true });
  assert.match(await pending, /CONNECTION_LOST(.|\n)*mayHaveTakenEffect/);
  await waymark.start();
  assert.equal(await waymark.evaluate('location.href'), url);
  assert.equal(hits.filter(path => path === '/ordered').length, 1);
  await waymark.stop();
});
