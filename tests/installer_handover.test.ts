import assert from 'node:assert/strict';
import test from 'node:test';
import { installerRestart } from '../src/app/installerRestart.js';
import { Instance, noChromium, site } from './fixtures/handover/rig.js';

test('#293: the installer hands a live draft, tab and MCP session to the next process', { skip: noChromium }, async t => {
  const { url, hits } = await site(t, () => '<title>Draft</title><textarea id="letter"></textarea>');
  const app = await Instance.create(t);
  const old = await app.start();
  await app.connect();
  const { pageId } = await app.json('navigate', { url });
  await app.evaluate('letter.value = "unfinished"; window.marker = 42; true', { page: pageId });
  const mine = async () => (await app.json('tabs', { action: 'list' })).mine.map(({ id, openedBy }: any) => ({ id, openedBy }));
  const before = await mine(), requests = hits.length;
  assert.deepEqual(await installerRestart(app.root, { returns: false }), { code: 11, count: 1 });
  assert.equal((await installerRestart(app.root)).code, 0);
  await old.exited;
  assert.ok(app.hasRecord());
  await app.start();
  assert.deepEqual(await mine(), before);
  assert.deepEqual(await app.evaluate('[letter.value, window.marker]', { page: pageId }), ['unfinished', 42]);
  assert.equal(hits.length, requests);
  await app.stop();
});
