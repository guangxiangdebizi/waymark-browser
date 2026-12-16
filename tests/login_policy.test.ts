import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Page } from 'playwright-core';
import { LoginPolicy } from '../src/core/login/Policy.js';
import { annotateLogin, protectedClick } from '../src/browser/login/ProtectedClick.js';
import { isAnonymousProfile } from '../src/profiles.js';

test('policy: local switches, abort on changes, fail closed after damaged or partial writes', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'wm-policy-')), 'settings.json');
  let notifications = 0;
  const policy = new LoginPolicy(file, () => { notifications++; });
  assert.deepEqual(policy.settings(), { enabled: true, autoSave: true });
  const old = policy.signal;
  for (const patch of [null, 'on', {}, [], { enabled: 'false' }, { enabled: true, account: 1 }]) {
    assert.throws(() => policy.settings(patch));
  }
  assert(!old.aborted);
  policy.settings({ enabled: false });
  assert(old.aborted);
  assert.equal(notifications, 1);
  assert.deepEqual(new LoginPolicy(file, () => {}).settings(), { enabled: false, autoSave: true });
  for (const invalid of ['{', '{"enabled":true}', 'null']) {
    writeFileSync(file, invalid);
    assert.deepEqual(new LoginPolicy(file, () => {}).settings(), { enabled: false, autoSave: false });
  }
});

test('policy: anonymous tasks and configured pools are not candidates', () => {
  const config = { profiles: { research: { cookies: { anonymous: true } } } };
  for (const profile of ['anon', 'anon_pool', 'anon-1', 'research']) assert(isAnonymousProfile(config, profile));
  assert(!isAnonymousProfile(config, 'default'));
});

test('protected click: only the offered submit ref for this actor, one use, never an unrelated click', async () => {
  let calls = 0;
  const page = { url: () => 'https://example.test/' } as Page;
  const runtime = {
    driver: { login: { hasAccounts: () => true, offer: async () => ({
      ref: 'e1', execute: async (guard: () => void) => { guard(); calls++; return true; }
    }) } },
    keyOf: () => 'owner', externalEngines: new WeakSet<Page>(), targetIdOf: async () => 'test',
    ids: new WeakMap<Page, number>(), shellIds: new Map<number, number>()
  };
  const button = () => ({ ref: 'e1', role: 'button', name: 'Go', state: '', stored: '' });
  const data = { document: 'fixture', headings: [], items: [button()], loginCandidate: true };
  await annotateLogin(runtime, page, data);
  assert.match(data.items[0].state, /protected login/);
  assert.equal(data.items[0].stored, '');
  const click = (ref: string, actor = 'owner') => protectedClick(page, ref, actor, () => {});
  assert(!await click('e2'));
  await assert.rejects(click('e1', 'different-task'));
  assert(await click('e1'));
  assert(!await click('e1'));
  assert.equal(calls, 1);
  for (const items of [[button(), button()], [{ ...button(), role: 'link' }], []]) {
    await annotateLogin(runtime, page, { ...data, items });
    assert(!await click('e1'));
  }
  runtime.externalEngines.add(page);
  await annotateLogin(runtime, page, data);
  assert(!await click('e1'));
  runtime.ids.set(page, 5);
  await annotateLogin(runtime, page, data);
  assert(!await click('e1'), 'an external tab with no assigned shell is not eligible');
  assert.equal(calls, 1);
});
