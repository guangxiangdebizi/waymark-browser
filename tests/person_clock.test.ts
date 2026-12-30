import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { test } from 'node:test';
import { onClockOf, onSameClock, PersonClock, personClock, readerZone, systemTimezone } from '../src/core/readerClock.js';
import { accessServer } from './fixtures/accessServer.js';
import { startModelServer } from './fixtures/modelServer.js';

const CONSOLE = { 'x-waymark-local-settings': 'console' };
/** A browser: what it was told to keep comes with each request. */
function browserOf(s: Awaited<ReturnType<typeof accessServer>>, here: string) {
  const kept = new Map([['waymark-here', here]]);
  return async (path: string, body?: unknown) => {
    const reply = await s.send(path, { body, headers: { ...CONSOLE, cookie: [...kept].map(([name, value]) => `${name}=${value}`).join('; ') } });
    for (const line of reply.headers.getSetCookie()) { const [, name, value] = /^([^=]+)=([^;]*)/.exec(line)!; if (/Max-Age=0/.test(line)) kept.delete(name); else kept.set(name, value); }
    return reply;
  };
}
const pageZoneOf = (html: string) => /<html[^>]* data-timezone="([^"]*)"/.exec(html)?.[1];

test('each person has a clock of their own: what one chooses changes nothing for the others (#481)', async t => {
  const s = await accessServer();
  t.after(() => s.close());
  const anna = browserOf(s, 'Asia/Shanghai'), ben = browserOf(s, 'America/New_York'), zoneOf = async (who: ReturnType<typeof browserOf>) => (await who('/api/recipes/runs')).body.timezone;

  // Nobody has chosen: each page writes times by its browser, and what the server says to it is on the same clock.
  assert.deepEqual([await zoneOf(anna), await zoneOf(ben)], ['Asia/Shanghai', 'America/New_York']);
  assert.equal((await s.send('/api/recipes/runs')).body.timezone, systemTimezone(), 'a program says nothing of a person');
  assert.equal(pageZoneOf((await anna('/home')).text), undefined);

  const chose = await anna('/api/settings', { readerTimezone: 'Europe/Berlin' });
  assert.deepEqual([chose.status, chose.body.readerTimezone, chose.body.uiTimezone], [200, 'Europe/Berlin', '']);
  assert.match(chose.headers.getSetCookie()[0], /^waymark-zone=Europe\/Berlin; Path=\/; Max-Age=34560000; HttpOnly; SameSite=Lax$/);
  assert.ok(!existsSync(s.config.settingsFile!) || !/Berlin/.test(readFileSync(s.config.settingsFile!, 'utf8')), 'a choice for one browser is in no file of Waymark');
  assert.deepEqual([await zoneOf(anna), await zoneOf(ben)], ['Europe/Berlin', 'America/New_York']);
  assert.deepEqual([pageZoneOf((await anna('/home')).text), pageZoneOf((await ben('/home')).text)], ['Europe/Berlin', undefined]);

  // The clock of Waymark itself is for whoever has not chosen, as it was up to 0.43.0, and for what it writes unasked.
  assert.equal((await ben('/api/settings', { uiTimezone: 'Asia/Tokyo' })).body.uiTimezone, 'Asia/Tokyo');
  assert.deepEqual([await zoneOf(anna), await zoneOf(ben), (await s.send('/api/recipes/runs')).body.timezone], ['Europe/Berlin', 'Asia/Tokyo', 'Asia/Tokyo']);
  assert.equal(pageZoneOf((await ben('/home')).text), 'Asia/Tokyo');

  // Where a schedule is made without a zone, "nine" is nine on the clock of whoever makes it.
  const when = async (who: ReturnType<typeof browserOf>) => (await who('/api/schedules/when', { text: 'every day at 9:00' })).body.when.timezone;
  assert.deepEqual([await when(anna), await when(ben)], ['Europe/Berlin', 'Asia/Tokyo']);

  const wrong = await anna('/api/settings', { readerTimezone: 'Mars/Base', uiTimezone: 'UTC' });
  assert.deepEqual([wrong.status, wrong.headers.getSetCookie()], [400, []]);
  assert.match(wrong.body.error, /readerTimezone must be an IANA time zone/);
  assert.equal(await zoneOf(ben), 'Asia/Tokyo', 'nothing of a request with a mistake is done');
  const odd = await s.send('/home', { headers: { cookie: 'waymark-zone="><script>; waymark-here=nowhere' } });
  assert.equal(pageZoneOf(odd.text), 'Asia/Tokyo');

  assert.equal((await anna('/api/settings', { readerTimezone: '' })).body.readerTimezone, '');
  assert.equal(await zoneOf(anna), 'Asia/Tokyo', 'the choice is taken back');
});

test('what a request leaves running goes by the clock of Waymark, and a later step of an answer by that of the person (#481)', async () => {
  const clock = new PersonClock('other=1; waymark-zone=Europe/Berlin;waymark-here=UTC'), config = { uiTimezone: 'Asia/Tokyo' };
  let go!: () => void;
  const answered = new Promise<void>(resolve => { go = resolve; });
  const work = onClockOf(clock, async () => {
    const during = readerZone(config);
    await answered;
    return [during, readerZone(config), await onSameClock(personClock(), async () => readerZone(config)), readerZone(config)];
  });
  clock.over = true;
  go();
  assert.deepEqual(await work, ['Europe/Berlin', 'Asia/Tokyo', 'Europe/Berlin', 'Asia/Tokyo']);
});

test('the assistant knows the time of whoever writes to it, and makes schedules by it (#481)', { timeout: 120_000 }, async t => {
  const previous = process.env.WAYMARK_KEY_BACKEND;
  process.env.WAYMARK_KEY_BACKEND = 'file';
  const s = await accessServer(), provider = await startModelServer();
  t.after(async () => { if (previous === undefined) delete process.env.WAYMARK_KEY_BACKEND; else process.env.WAYMARK_KEY_BACKEND = previous; await s.close(); await provider.close(); });
  const anna = browserOf(s, 'Asia/Shanghai');
  await anna('/api/settings', { readerTimezone: 'Europe/Berlin' });
  const { ticket } = (await anna('/api/assistant/connections/recognise', { text: JSON.stringify({ baseUrl: provider.url + '/v1', apiKey: 'sk-local', model: 'stand-in' }) })).body;
  provider.next({ calls: [{ name: 'waymark_ping', input: { word: 'ping' } }] });
  assert.equal((await anna('/api/assistant/connections', { ticket, pick: 0 })).status, 200);
  provider.next({ calls: [{ name: 'schedules', input: { action: 'create', plan: { name: 'Prices', url: 'https://shop.example/', when: 'every day at 9:00' } } }] }, { text: 'Done.' });
  const { conversation } = (await anna('/api/assistant/conversations', { text: 'Read the prices every day at nine' })).body;
  let parts: any[] = [];
  const until = Date.now() + 30_000;
  while (Date.now() < until) {
    const now = (await anna(`/api/assistant/conversations/${conversation.id}`)).body;
    parts = now.parts;
    const asks = parts.find(part => part.kind === 'asks' && part.state === 'open');
    if (asks) await anna(`/api/assistant/conversations/${conversation.id}/answer`, { part: asks.id, decision: 'allow' });
    else if (now.conversation.state !== 'working') break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.match(provider.asked[1].said, /^\[Waymark: it is .* in Europe\/Berlin\./);
  assert.deepEqual((await anna('/api/schedules')).body.items.map((plan: any) => [plan.name, plan.time, plan.timezone]), [['Prices', '09:00', 'Europe/Berlin']], JSON.stringify(parts).slice(-1500));
});
