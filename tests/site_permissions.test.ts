import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { guardPermissions, type PermissionGuardDeps, type Question } from '../src/app/sitePermissions.js';
import { SITE_PERMISSIONS_FILE, SitePermissions } from '../src/core/sitePermissions.js';
import { removeDir } from './fixtures/removeDir.js';

const SITE = 'https://meet.example';
type Said = boolean | undefined;

function session(t: TestContext, ask: (question: Question) => Said | Promise<Said>) {
  const folder = mkdtempSync(join(tmpdir(), 'waymark-permissions-'));
  t.after(() => removeDir(folder));
  let request!: (contents: unknown, permission: string, callback: (given: boolean) => void, details: object) => void, check!: (contents: unknown, permission: string, origin: string, details: object) => boolean;
  const asked: Question[] = [], decided: Parameters<PermissionGuardDeps['decided']>[0][] = [], answers = new SitePermissions(folder);
  guardPermissions({ setPermissionRequestHandler: (handler: typeof request) => { request = handler; }, setPermissionCheckHandler: (handler: typeof check) => { check = handler; } } as never, {
    answers, ask: async (_tab, question) => { asked.push(question); return ask(question); }, external: () => true, decided: item => { decided.push(item); }
  });
  const tab = (url = `${SITE}/room`) => Object.assign(new EventEmitter(), { id: 7, getURL: () => url, isDestroyed: () => false });
  return {
    folder, answers, asked, decided, tab,
    wants: (permission: string, details: object = {}, contents: object = tab()) => new Promise<boolean>(resolve => request(contents, permission, resolve, details)),
    may: (permission: string, details: object = {}) => check(tab(), permission, SITE, details)
  };
}

test('a person is asked once for each site and thing, and the answer stays in the profile', async t => {
  const s = session(t, ({ permissions }) => !permissions.includes('location'));
  assert.equal(await s.wants('media', { mediaTypes: ['video'] }), true);
  assert.equal(await s.wants('media', { mediaTypes: ['video'] }), true);
  assert.deepEqual(s.asked, [{ site: SITE, permissions: ['camera'] }], 'one question');
  assert.equal(await s.wants('media', { mediaTypes: ['audio', 'video'] }), true);
  assert.deepEqual(s.asked[1], { site: SITE, permissions: ['microphone'] }, 'only what was not answered');
  assert.equal(await s.wants('geolocation'), false);
  assert.equal(await s.wants('geolocation'), false);
  assert.equal(s.asked.length, 3, 'a no is kept as well');
  assert.equal(await s.wants('media', { mediaTypes: ['video'] }, s.tab('https://other.example/')), true);
  assert.equal(s.asked.length, 4, 'another site is asked about by itself');
  assert.deepEqual(new SitePermissions(s.folder).list().map(({ site, permission, allowed }) => [site, permission, allowed]), [[SITE, 'camera', true], [SITE, 'microphone', true], [SITE, 'location', false], ['https://other.example', 'camera', true]]);
  assert.equal(s.answers.forget(SITE, 'location'), 1);
  assert.equal(s.answers.forget(SITE, 'location'), 0);
  await s.wants('geolocation');
  assert.equal(s.asked.length, 5, 'taken back, it is asked again');
});

test('where nobody can be asked the answer is no, and it is not kept', async t => {
  const s = session(t, () => undefined);
  assert.equal(await s.wants('geolocation'), false);
  assert.equal(await s.wants('geolocation'), false);
  assert.equal(s.asked.length, 2);
  assert.deepEqual(s.answers.list(), []);
  assert.deepEqual(s.decided[0], { site: SITE, permissions: ['location'], allowed: false, by: 'nobody' });
});

test('what Chrome gives without a question needs none, and what it has no name for is refused', async t => {
  const s = session(t, () => true);
  for (const permission of ['clipboard-sanitized-write', 'fullscreen', 'pointerLock', 'mediaKeySystem', 'screen-wake-lock', 'persistent-storage']) assert.equal(await s.wants(permission), true, permission);
  assert.equal(await s.wants('unknown'), false);
  assert.equal(await s.wants('smart-card'), false);
  assert.equal(await s.wants('geolocation', {}, s.tab('about:blank')), false, 'a page of no site');
  assert.deepEqual(s.asked, []);
});

test('two wishes at once are one question, and leaving the page takes it away', async t => {
  let answer!: (said: Said) => void;
  const s = session(t, () => new Promise<Said>(resolve => { answer = resolve; })), tab = s.tab();
  const both = [s.wants('notifications', {}, tab), s.wants('notifications', {}, tab)];
  assert.equal(s.asked.length, 1);
  tab.emit('did-navigate');
  answer(true);
  assert.deepEqual(await Promise.all(both), [false, false], 'a yes after the page went is not for the next one');
  assert.deepEqual(s.answers.list(), []);
  assert.equal(tab.listenerCount('did-navigate'), 0);
});

test('a site can go on to the question, but nothing is handed out on the check alone', async t => {
  const s = session(t, ({ permissions }) => permissions[0] === 'camera');
  assert.equal(s.may('geolocation'), true, 'a no here would keep the site from asking');
  assert.equal(s.may('media', { mediaType: 'video', securityOrigin: `${SITE}/` }), false, 'the names of the cameras');
  assert.equal(s.may('speaker-selection'), false);
  assert.equal(s.may('local-fonts'), false);
  assert.equal(s.may('automatic-fullscreen'), false);
  assert.equal(s.may('background-sync'), true);
  await s.wants('media', { mediaTypes: ['video'] });
  await s.wants('geolocation');
  assert.equal(s.may('media', { mediaType: 'video', securityOrigin: `${SITE}/` }), true);
  assert.equal(s.may('media', { mediaType: 'audio', securityOrigin: `${SITE}/` }), false);
  assert.equal(s.may('geolocation'), false, 'refused');
});

test('a file that came from elsewhere counts at once, and a broken one means that the sites ask', t => {
  const s = session(t, () => true), file = join(s.folder, SITE_PERMISSIONS_FILE);
  writeFileSync(file, JSON.stringify({ version: 1, answers: [{ site: SITE, permission: 'camera', allowed: true, at: '2026-12-30T00:00:00Z' }, { site: SITE, permission: 'mind-reading', allowed: true }] }));
  assert.equal(s.answers.answer(SITE, 'camera'), true);
  assert.equal(s.answers.list().length, 1);
  writeFileSync(file, '{');
  assert.equal(s.answers.answer(SITE, 'camera'), undefined);
  s.answers.keep(SITE, ['location'], true);
  assert.equal((JSON.parse(readFileSync(file, 'utf8')) as { answers: unknown[] }).answers.length, 1);
});
