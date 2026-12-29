import assert from 'node:assert/strict';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { useSecretStore } from '../src/core/secrets/instance.js';
import { fakeSecretStore } from './fixtures/secretStores.js';
import { ANNA, signInSite } from './fixtures/signInSite.js';
import { eventually, waymarkHarness } from './fixtures/waymarkServer.js';

const site = await signInSite();
after(() => site.close());
const MARKED = /\[ref=(e\d+)\][^[]*\[saved sign-in: click to sign in\]/;

// What an AI gets over MCP, and what a person gets in the console, of the same sign-in.
test('over MCP an AI signs in, sees no account and changes no setting', { timeout: 90_000 }, async t => {
  const w = await waymarkHarness({ '/': '<p>Here' }, config => {
    config.capabilities = { ...config.capabilities, keyboard: 'action.keyboard.fast', pacing: 'action.pacing.off' };
    const root = join(config.settingsFile, '..');
    useSecretStore(fakeSecretStore(root, join(root, 'keys')).store);
  });
  t.after(() => w.close());
  const ai = await w.agent('claude-code'), replies: string[] = [];
  const call = async (tool: string, args: Record<string, unknown>) => { const reply = await ai.call(tool, args); replies.push(reply.text); return reply; };
  const page = (await call('tabs', { action: 'new', url: site.url + '/two' })).data.id as number;
  await w.runtime.signIns.vault.save({ profile: 'default', origin: site.url }, ANNA);

  const ref = MARKED.exec((await call('snapshot', { page })).text)?.[1];
  assert.ok(ref, 'the button is marked');
  const done = await call('act', { page, kind: 'click', ref });
  assert.equal(done.data.signIn?.outcome, 'signed_in', done.text);
  assert.deepEqual(site.attempts, [{ email: ANNA.user, password: ANNA.secret }]);

  // The site's own page repeats the password: no reply passes it on, by whatever tool.
  const tab = await w.runtime.getPage(page);
  await tab.evaluate(secret => { document.body.insertAdjacentHTML('beforeend', `<p>Your password is ${secret}</p><button>${secret}</button><a href="/x?p=${secret}">more</a>`); }, ANNA.secret);
  for (const [tool, args] of [['read', { page }], ['read', { page, grep: 'password' }], ['read', { page, format: 'html' }], ['snapshot', { page }], ['find', { page, query: 'password' }], ['evaluate', { page, expression: 'document.body.innerText' }], ['tabs', { action: 'list' }], ['audit', {}]] as const) await call(tool, args);
  assert.ok(replies.some(text => text.includes('[password hidden]')));
  for (const text of replies) assert.equal(text.includes(ANNA.secret), false, text.slice(0, 300));

  const seen = await w.api('/api/sign-ins');
  assert.equal(seen.status, 200);
  assert.deepEqual([seen.body.enabled, seen.body.autoSave, seen.body.approval, seen.body.available], [true, true, 'auto', true]);
  const [account] = seen.body.accounts;
  assert.deepEqual([account.account, account.origin, account.profile], ['ann***@example.test', site.url, 'default']);
  assert.ok(account.usedAt);
  assert.equal([ANNA.user, ANNA.secret].some(value => JSON.stringify(seen.body).includes(value)), false);

  // An AI with a shell of its own is not the person.
  for (const headers of [{}, { 'x-waymark-local-settings': 'cli', 'x-waymark-agent': 'claude-code' }]) for (const [path, body] of [['/api/sign-ins', { approval: 'auto' }], ['/api/login-settings', { enabled: false }], [`/api/sign-ins/${account.id}/remove`, {}], [`/api/sign-ins/${account.id}/rename`, { account: 'x' }]] as const)
    assert.equal((await w.api(path, body, headers as Record<string, string>)).status, 403, path);
  for (const tool of await ai.tools()) assert.doesNotMatch(tool, /sign.?in|login|password/i);

  assert.equal((await w.api('/api/sign-ins', { approval: 'sometimes' })).status, 400);
  assert.equal((await w.api('/api/login-settings', { approval: 'ask' })).body.approval, 'ask');
  assert.equal((await w.api(`/api/sign-ins/${account.id}/pause`, {})).body.accounts[0].paused, true);
  assert.equal((await w.api(`/api/sign-ins/${account.id}/rename`, { account: 'cara.fixture@example.test' })).body.accounts[0].account, 'car***@example.test');
  const nameless = await w.api(`/api/sign-ins/${account.id}/rename`, {});
  assert.deepEqual([nameless.status, /whole name/.test(nameless.body.error)], [400, true]);
  assert.equal((await w.api('/api/sign-ins/nobody/remove', {})).status, 404);
  assert.equal((await w.api(`/api/sign-ins/${account.id}/show`, {})).status, 404);
  assert.deepEqual((await w.api(`/api/sign-ins/${account.id}/remove`, {})).body.accounts, []);
});

test('with "ask me first" the person in the console decides, and without an answer nothing is entered', { timeout: 90_000 }, async t => {
  const w = await waymarkHarness({ '/': '<p>Here' }, config => {
    config.capabilities = { ...config.capabilities, keyboard: 'action.keyboard.fast', pacing: 'action.pacing.off' };
    const root = join(config.settingsFile, '..');
    useSecretStore(fakeSecretStore(root, join(root, 'keys')).store);
  });
  t.after(() => w.close());
  await w.runtime.signIns.vault.save({ profile: 'default', origin: site.url }, ANNA);
  assert.equal((await w.api('/api/sign-ins', { approval: 'ask' })).body.approval, 'ask');
  const ai = await w.agent('claude-code'), page = (await ai.call('tabs', { action: 'new', url: site.url + '/spa' })).data.id as number, before = site.attempts.length;
  for (const allow of [false, true]) {
    const ref = MARKED.exec((await ai.call('snapshot', { page })).text)?.[1], work = ai.call('act', { page, kind: 'click', ref });
    const asked = await eventually(async () => { const { body } = await w.api('/api/safety/pending'); return body.pending[0]; }, 'the question', 15_000);
    assert.equal(JSON.stringify(asked).includes(ANNA.user), false);
    assert.equal(JSON.stringify(asked).includes('ann***@example.test'), true);
    assert.equal(site.attempts.length, before);
    await w.api(`/api/safety/pending/${asked.requestId}/decide`, { decision: allow ? 'allow' : 'deny' });
    const reply = await work;
    if (allow) assert.equal(reply.data.signIn?.outcome, 'signed_in', reply.text);
    else { assert.equal(reply.ok, false); assert.equal(site.attempts.length, before); assert.equal((await ai.call('read', { page })).ok, true, 'the rest goes on'); }
  }
});
