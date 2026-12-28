import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createSessionState, finishRuntimeEnable, synthesizeFrameWorlds, type SessionState } from '../src/browser/engine/stealthWorlds.js';

// Ten tabs loading at once kept Chrome from answering for longer than all tries together took. The proxy then gave the
// document up, Playwright never heard of its contexts, and every read of a page that was long ready waited for ever.
function lab(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const created: Array<{ frameId: string; isDefault: boolean }> = [], sess: SessionState = createSessionState(), chrome = { slow: true, refuses: false, asked: 0 };
  sess.runtimeEnabled = true;
  sess.rootFrameId = 'F';
  const upCall = async (method: string) => {
    chrome.asked++;
    if (chrome.slow) throw new Error(`CDP timeout: ${method}`);
    if (chrome.refuses) throw new Error('No frame for given id found');
    return ({ 'Page.getFrameTree': { frameTree: { frame: { id: 'F' } } }, 'DOM.getDocument': { root: { backendNodeId: 1 } }, 'DOM.resolveNode': { object: { objectId: '1.7.1' } }, 'Page.createIsolatedWorld': { executionContextId: 8 } } as Record<string, unknown>)[method];
  };
  const deps = { upCall, isSessionAlive: () => true, sendClient: (message: any) => { if (message.method === 'Runtime.executionContextCreated') created.push(message.params.context.auxData); } };
  const pass = async (ms: number) => { for (let at = 0; at < ms; at += 40) { t.mock.timers.tick(40); for (let i = 0; i < 30; i++) await Promise.resolve(); } };
  return { created, sess, chrome, deps, pass };
}

test('a document Chrome was slow to answer for gets its contexts once it answers', async t => {
  const { created, sess, chrome, deps, pass } = lab(t);
  await synthesizeFrameWorlds(deps, 's', sess, 'F', '', true);
  await pass(20_000);
  assert.ok(chrome.asked < 60, `asked ${chrome.asked} times in 20 s`);
  chrome.slow = false;
  await pass(5_000);
  assert.deepEqual(created.map(item => item.isDefault).sort(), [false, true]);
  assert.equal(sess.missingWorlds?.size ?? 0, 0);
});

test('so does one whose frames could not even be listed', async t => {
  const { created, sess, chrome, deps, pass } = lab(t);
  await finishRuntimeEnable(deps, 's', sess, 1);
  chrome.slow = false;
  await pass(5_000);
  assert.equal(created.length, 2);
});

test('a frame Chrome refuses is given up after a few tries', async t => {
  const { sess, chrome, deps, pass } = lab(t);
  Object.assign(chrome, { slow: false, refuses: true });
  void synthesizeFrameWorlds(deps, 's', sess, 'F', '', true);
  await pass(5_000);
  const asked = chrome.asked;
  await pass(20_000);
  assert.equal(chrome.asked, asked);
  assert.equal(sess.missingWorlds?.size ?? 0, 0);
});
