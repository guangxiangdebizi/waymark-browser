import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hostname, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import express from 'express';
import { runtimeBuildInfo } from '../src/core/buildInfo.js';
import { NewestVersion } from '../src/core/updates.js';
import type { UpdateOptions } from '../src/core/updateOptions.js';
import { attachUpdatesApi } from '../src/http/updatesApi.js';
import { accessServer } from './fixtures/accessServer.js';

const RELEASE = { tag_name: 'v99.1.0', html_url: 'https://example.com/releases/v99.1.0', draft: false, prerelease: false };

/** A place that publishes, and what it was asked. */
async function feed(t: TestContext) {
  const asked: Array<{ url: string; headers: IncomingHttpHeaders }> = [], state = { status: 200, body: RELEASE as unknown };
  const server = createServer((req, res) => { asked.push({ url: req.url!, headers: req.headers }); res.writeHead(state.status, { 'content-type': 'application/json' }).end(JSON.stringify(state.body)); });
  await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready));
  t.after(() => new Promise(done => server.close(done)));
  return { asked, state, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/latest` };
}

async function console_(t: TestContext, updates: UpdateOptions, policy?: object, status?: object) {
  const home = mkdtempSync(join(tmpdir(), 'waymark-updates-')), app = express(), config = { updates };
  if (policy || status) mkdirSync(join(home, 'updates'));
  if (policy) writeFileSync(join(home, 'updates/policy.json'), JSON.stringify({ schema: 1, ...policy }));
  if (status) writeFileSync(join(home, 'updates/status.json'), JSON.stringify({ schema: 1, ...status }));
  attachUpdatesApi(app, config, { home, version: '0.43.0' });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(ready => server.once('listening', ready));
  t.after(async () => { await new Promise(done => server.close(done)); rmSync(home, { recursive: true, force: true }); });
  const send = async (path: string, method = 'GET') => await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { method })).json() as Record<string, any>;
  return { config, look: () => send('/api/updates'), press: () => send('/api/updates/ask', 'POST') };
}

test('#293: a newer version is found by looking, asked for once a day, and the question says nothing about this computer', async t => {
  const place = await feed(t), here = await console_(t, { check: true, feed: place.url });
  const found = await here.look();
  assert.deepEqual([found.version, found.latest, found.newer, found.page], ['0.43.0', '99.1.0', true, RELEASE.html_url]);
  await here.look();
  assert.equal(place.asked.length, 1, 'a second look asks nobody');
  const { url, headers } = place.asked[0];
  assert.deepEqual([url, headers['user-agent'], headers.cookie, headers.authorization], ['/latest', 'Waymark', undefined, undefined]);
  const sent = JSON.stringify(headers).toLowerCase();
  for (const own of [hostname(), userInfo().username, '0.43.0', process.platform, process.version]) assert.ok(!sent.includes(own.toLowerCase()), `the question does not hold ${own}`);
});

test('#293: turned off in the settings, or with `waymark update disable`, nothing is asked; a press asks once', async t => {
  const place = await feed(t);
  for (const [updates, policy] of [[{ check: false }, undefined], [{}, { enabled: false }]] as const) {
    const here = await console_(t, { ...updates, feed: place.url }, policy), before = place.asked.length;
    const found = await here.look();
    assert.deepEqual([found.check, found.newer, found.latest], [false, false, undefined]);
    assert.equal(place.asked.length, before);
    assert.equal((await here.press()).newer, true);
    await here.look();
    assert.equal(place.asked.length, before + 1);
  }
  const chosen = await console_(t, { check: true, feed: place.url }, { enabled: false });
  assert.equal((await chosen.look()).check, true, 'what a person chose here counts more');
});

test('#293: no answer is said and tried again after an hour, an answer after a day; what was known stays', async t => {
  const place = await feed(t), HOUR = 3_600_000, newest = new NewestVersion(() => place.url, fetch);
  const at = async (hours: number) => ({ ...await newest.look(true, hours * HOUR), asked: place.asked.length });
  assert.equal((await at(0)).latest, '99.1.0');
  assert.equal((await at(23)).asked, 1);
  place.state.status = 403;
  const refused = await at(24);
  assert.deepEqual([refused.asked, refused.problem, refused.latest], [2, 'HTTP 403', '99.1.0']);
  assert.equal((await at(24.5)).asked, 2);
  Object.assign(place.state, { status: 200, body: { ...RELEASE, tag_name: 'v99.2.0', html_url: 'javascript:alert(1)' } });
  const next = await at(25);
  assert.deepEqual([next.asked, next.latest, next.page, next.problem], [3, '99.2.0', undefined, undefined], 'and only a web address becomes a link');
  for (const body of [{ ...RELEASE, prerelease: true }, { tag_name: 'nightly' }, null]) {
    place.state.body = body;
    assert.match((await newest.ask()).problem!, /names no published version/);
  }
});

test('#427: the console and an AI see how automatic updates stand', { skip: process.platform !== 'win32' && 'managed updates are for Windows' }, async t => {
  const none = await console_(t, { check: false });
  assert.deepEqual((await none.look()).automatic, { enabled: false, waiting: [] });
  const since = '2026-12-29T08:00:00+00:00', here = await console_(t, { check: false }, { enabled: true, hours: 6, external: {} }, { state: 'waiting', at: since, latest: '0.44.0', waiting: { 9563: since }, rows: [{ port: 9563, state: 'waiting' }], reason: 'x' });
  assert.deepEqual((await here.look()).automatic, { enabled: true, hours: 6, state: 'waiting', at: since, latest: '0.44.0', waiting: [{ port: 9563, since }] });
});

test('#293: the settings keep the choice, refuse what is no address, and an AI can look but not change it', async t => {
  const place = await feed(t), s = await accessServer({ access: 'legacy-loopback' });
  t.after(() => s.close());
  s.config.updates = { check: true, feed: place.url };
  const looked = await s.call(undefined, 'instance', { action: 'updates' });
  assert.deepEqual([looked.error, looked.value.version, looked.value.newer], [false, runtimeBuildInfo().version, true]);
  const changed = await s.call(undefined, 'instance', { action: 'change', settings: { 'updates.feed': 'https://example.com/other' } });
  assert.equal(changed.error, true);
  assert.equal(s.config.updates.feed, place.url);
  assert.equal((await s.send('/api/settings', { body: { updates: { feed: 'file:///c:/x' } } })).status, 400);
  const saved = await s.send('/api/settings', { body: { updates: { check: false } } });
  assert.deepEqual([saved.status, (await s.send('/api/settings')).body.updates.check], [200, false]);
  assert.deepEqual(JSON.parse(readFileSync(s.config.settingsFile, 'utf8')).updates, { check: false });
  assert.equal((await s.send('/api/updates')).body.check, false);
  assert.equal(place.asked.length, 1);
});
