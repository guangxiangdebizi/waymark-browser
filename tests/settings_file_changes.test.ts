import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { accessServer } from './fixtures/accessServer.js';

/** A Waymark with these settings on disk, as they are after its start. `write`: what somebody does to the file meanwhile. */
async function running(t: TestContext) {
  const s = await accessServer();
  t.after(() => s.close());
  const file = s.config.settingsFile;
  return {
    s, write: (text: string) => writeFileSync(file, text), text: () => readFileSync(file, 'utf8'),
    saved: () => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as Record<string, any>,
    post: async (path: string, body: unknown) => { const answer = await s.send(path, { body, headers: { 'x-waymark-local-settings': 'console' } }); return { status: answer.status, body: answer.body }; }
  };
}
const OWN = { profiles: { shop: { label: 'Shop', geo: 'JP' } }, home: { quickLinks: [{ name: 'Docs', url: 'https://example.com' }] } };

test('a settings file saved with a byte order mark keeps everything when safety or another setting is changed', async t => {
  const w = await running(t);
  // Windows PowerShell 5.1 and older editors write UTF-8 this way, and every start reads it.
  w.write('\uFEFF' + JSON.stringify(OWN, null, 2));
  assert.equal((await w.post('/api/safety', { mode: 'review' })).status, 200);
  assert.deepEqual([w.saved().profiles, w.saved().home, w.saved().safety.mode], [OWN.profiles, OWN.home, 'review']);

  w.write('\uFEFF' + JSON.stringify(OWN, null, 2));
  assert.equal((await w.post('/api/settings', { theme: 'dark' })).status, 200);
  assert.deepEqual([w.saved().profiles, w.saved().theme], [OWN.profiles, 'dark']);
});

test('a settings file that does not read is left as it is, whichever setting is changed, and nothing of the change holds', async t => {
  const w = await running(t), half = JSON.stringify(OWN, null, 2).slice(0, -20);
  w.write(half);
  for (const [path, body] of [['/api/safety', { mode: 'review' }], ['/api/settings', { theme: 'dark', ambientMouseEnabled: true }], ['/api/access', { mode: 'token' }],
    ['/api/notifications', { action: 'events', events: [] }]] as const) {
    const { status, body: answer } = await w.post(path, body);
    assert.ok(status >= 400, `${path}: ${status}`);
    assert.match(String(answer.error), /settings/i, path);
    assert.equal(w.text(), half, path);
  }
  assert.notEqual(w.s.config.safety?.mode, 'review');
  assert.notEqual(w.s.config.taskSettings.theme, 'dark');
  assert.equal(w.s.config.browser.ambientMouse.enabled, false);
});

test('a saved setting changes what it names and nothing else: what somebody wrote into the file since the start stays', async t => {
  const w = await running(t);
  // By hand, while Waymark runs. None of it holds before the next start, and none of it may be lost before then.
  const byHand = { ...OWN, uiLanguage: 'ja', historyDays: 3, tasks: { idleEndMinutes: 45, showWorking: false }, capabilities: { keyboard: 'action.keyboard.mine', plugins: [{ module: './mine.mjs' }] },
    browser: { typing: { tier: 'fast', siteRules: [{ site: 'a.test', speed: 'slow' }] }, ambientMouse: { protectedSites: ['ops.example.com'] } }, safety: { allowlistOrigins: ['https://a.test'], loopWarnAt: 9 } };
  w.write(JSON.stringify(byHand));
  assert.equal((await w.post('/api/settings', { theme: 'dark' })).status, 200);
  assert.deepEqual(w.saved(), { ...byHand, theme: 'dark' });
  assert.equal((await w.post('/api/safety', { mode: 'review' })).status, 200);
  assert.deepEqual(w.saved(), { ...byHand, theme: 'dark', safety: { ...byHand.safety, mode: 'review' } });
  assert.equal((await w.post('/api/settings', { typingTier: 'slow', ambientMouseEnabled: false, agentInactiveMinutes: 7 })).status, 200);
  assert.deepEqual(w.saved().browser, { typing: { ...byHand.browser.typing, tier: 'slow' }, ambientMouse: { protectedSites: ['ops.example.com'], enabled: false, agentInactiveMinutes: 7 } });
  // `tasks` is read after the top level: a setting it names changes there as well, or the old value would be back at the next start.
  assert.equal((await w.post('/api/settings', { showWorking: true, tidyOnFinish: false })).status, 200);
  assert.deepEqual([w.saved().showWorking, w.saved().tidyOnFinish, w.saved().tasks], [true, false, { idleEndMinutes: 45, showWorking: true }]);
});

test('what only holds for now does not become a setting with the next one that is saved', async t => {
  const w = await running(t);
  // An agent switches a slot over MCP: until the next start, and not for good because a person picks a theme later.
  w.s.runtime.setSlot('pacing', 'action.pacing.off');
  assert.equal((await w.post('/api/settings', { theme: 'light' })).status, 200);
  assert.deepEqual(w.saved(), { theme: 'light' });
  assert.equal((await w.post('/api/settings', { slots: { pacing: 'action.pacing.off' } })).status, 200);
  assert.deepEqual(w.saved(), { theme: 'light', capabilities: { pacing: 'action.pacing.off' } });
});

test('a request that is refused changes nothing: not in the file, and not until the next start either', async t => {
  const w = await running(t), before = w.s.runtime.slots();
  for (const wrong of [{ slots: { pacing: 'action.pacing.off', pointer: 'none.such' } }, { slots: { pacing: 'action.pacing.off' }, typingTier: 'hasty' }, { clipboardProvider: 'action.clipboard.system', slots: { nowhere: 'x' } },
    { ambientMouseEnabled: true, typing: 'fast' }]) {
    const { status } = await w.post('/api/settings', wrong);
    assert.equal(status, 400, JSON.stringify(wrong));
    assert.deepEqual(w.s.runtime.slots(), before, JSON.stringify(wrong));
    assert.equal(w.s.config.browser.ambientMouse.enabled, false);
  }
  assert.throws(() => w.text(), /ENOENT/);
});
