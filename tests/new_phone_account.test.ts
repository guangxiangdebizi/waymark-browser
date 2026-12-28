import assert from 'node:assert/strict';
import test from 'node:test';
import { waymarkHarness } from './fixtures/waymarkServer.js';

test('a phone account is made in one step, and an account that is there does not become a phone (#378)', async t => {
  const h = await waymarkHarness({ '/': 'home' });
  t.after(() => h.close());
  const set = async (name: string, changes: object) => {
    const answer = await fetch(`${h.waymark}/api/profiles/${name}`, { method: 'PATCH', headers: { 'content-type': 'application/json', origin: h.waymark, 'X-Waymark-Local-Settings': '1' }, body: JSON.stringify(changes) });
    return { status: answer.status, text: await answer.text() };
  };
  // What the console sends for a new phone: no profile is made before it.
  const phone = await set('pocket', { label: 'Pocket', device: { form: 'phone', model: 'Pixel 5' } });
  assert.equal(phone.status, 200, phone.text);
  assert.equal(h.config.profiles?.pocket.cookies?.anonymous, true, 'a phone keeps no sign-ins');
  assert.equal(h.config.profiles?.pocket.device?.form, 'phone');
  assert.equal((await h.api('/api/profiles', { name: 'office' })).status, 200);
  const refused = await set('office', { device: { form: 'phone', model: 'Pixel 5' } });
  assert.equal(refused.status, 400);
  assert.equal(h.config.profiles?.office.device, undefined);
});
