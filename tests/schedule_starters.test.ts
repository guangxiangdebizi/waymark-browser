import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import type { AuditEvent } from '../src/audit/AuditEvent.js';
import { planSchema } from '../src/schedules/plan.js';
import { Scheduler } from '../src/schedules/scheduler.js';
import { ScheduleStore } from '../src/schedules/store.js';
import { pluginsOf } from '../src/ecosystem/PluginRuntime.js';
import type { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { accessServer } from './fixtures/accessServer.js';
import { removeDir } from './fixtures/removeDir.js';

// Z6: a schedule that was switched off ran, and nobody could say who had started it.
const DAILY = { time: '09:00', timezone: 'UTC', days: [1, 2, 3, 4, 5, 6, 7] };
const CONSOLE = { 'x-waymark-local-settings': 'console' };

test('every run says who started it and who stopped it, in its record and in the ledger, also when the schedule is paused', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-starter-')), s = await accessServer();
  t.after(async () => { await s.close(); removeDir(dir); });
  writeFileSync(join(dir, 'slow.mjs'), 'export async function run({ signal }) { if (!signal.aborted) await new Promise(done => { signal.addEventListener("abort", done); setTimeout(done, 40); }); return []; }');
  writeFileSync(join(dir, 'slow.json'), JSON.stringify({ id: 'slow', version: '1.0.0', module: './slow.mjs' }));
  s.config.ecosystem = { ...s.config.ecosystem, pluginsDir: dir };
  s.config.ecosystem.trustedModules = [(await pluginsOf(s.runtime, undefined as unknown as ChallengeBroker).runtime.load('slow')).module!.sha256];
  const { id } = (await s.send('/api/schedules', { headers: CONSOLE, body: { ...DAILY, name: 'Nightly', module: 'slow', enabled: false } })).body;
  const last = async () => (await s.send(`/api/schedules/${id}/runs`)).body.runs[0];
  const idle = async () => { while ((await last())?.status === 'running') await wait(5); };
  const start = async (headers: Record<string, string>, body: object = {}, token?: string) => { await idle(); const { body: { run }, status, text } = await s.send(`/api/schedules/${id}/run`, { headers, body, token }); assert.equal(status, 200, text); assert.equal((await last()).run, run); return (await last()).startedBy; };

  assert.deepEqual(await start(CONSOLE), { by: 'person', via: 'console' });
  assert.deepEqual(await start({ 'x-waymark-client': 'cli/1', 'x-waymark-agent': 'claude-code', 'x-waymark-agent-source': 'env' }), { by: 'agent', name: 'Claude Code', via: 'cli' });
  assert.deepEqual(await start({ 'x-waymark-client': 'cli/1', 'x-waymark-agent': 'human', 'x-waymark-agent-source': 'tty' }), { by: 'person', via: 'cli' });
  // What the timer of the computer starts, `waymark run`, has nobody at it.
  assert.deepEqual(await start({ 'x-waymark-client': 'cli/1' }), { by: 'trigger', via: 'cli' });
  assert.deepEqual(await start({}), { by: 'trigger', via: 'api' });
  const { token } = (await s.send('/api/tokens', { body: { name: 'reports', scopes: ['read', 'act', 'admin'] } })).body;
  assert.deepEqual(await start({}, {}, token), { by: 'trigger', name: 'reports', via: 'api' });
  await idle();
  const { value } = await s.call(undefined, 'schedules', { action: 'run', id }), { startedBy } = await last();
  assert.equal(value.run, (await last()).run);
  assert.deepEqual([startedBy.by, startedBy.via], ['trigger', 'cli'], 'the command line without a name');

  // Who ended it is known as well.
  await start(CONSOLE);
  await s.send(`/api/schedules/${id}/stop`, { headers: { 'x-waymark-client': 'cli/1', 'x-waymark-agent': 'codex', 'x-waymark-agent-source': 'env' }, body: {} });
  await idle();
  const stopped = await last();
  assert.deepEqual([stopped.code, stopped.startedBy, stopped.stoppedBy], ['STOPPED', { by: 'person', via: 'console' }, { by: 'agent', name: 'Codex', via: 'cli' }]);

  const told = await s.audit.read('', event => /^schedule\.(?:run|stop|save)$/.test(event.action)), of = (event: AuditEvent) => event.detail as Record<string, any>;
  assert.deepEqual(told.filter(({ action }) => action === 'schedule.run').map(event => [event.actor?.agent, of(event).startedBy.by, of(event).paused, of(event).name]), [
    ['human', 'person', true, 'Nightly'], ['claude-code', 'agent', true, 'Nightly'], ['human', 'person', true, 'Nightly'], ['unknown', 'trigger', true, 'Nightly'], ['unknown', 'trigger', true, 'Nightly'], ['unknown', 'trigger', true, 'Nightly'],
    ['waymark-cli', 'trigger', true, 'Nightly'], ['human', 'person', true, 'Nightly']
  ]);
  assert.deepEqual(told.filter(({ action }) => action === 'schedule.stop').map(event => [event.actor?.agent, of(event).run]), [['codex', stopped.run]]);
  assert.deepEqual(told.filter(({ action }) => action === 'schedule.save').map(event => event.actor?.source), ['local-ui']);
});

test('a run by the clock says so, and one whose time passed while nobody looked says that it was caught up with', async () => {
  const store = new ScheduleStore(':memory:'), at = Date.parse('2026-12-25T09:00Z');
  let now = at - 3600_000, ready = true;
  const scheduler = new Scheduler(store, async () => ({ text: 'x', title: 'x', url: 'https://a.example/' }), undefined, () => ready, () => now);
  const seen: Array<[string, string | undefined]> = [];
  scheduler.note = (action, _job, detail, actor) => { seen.push([action, `${(detail?.startedBy as { by: string }).by} ${actor?.agent}`]); };
  const id = store.save(planSchema.parse({ ...DAILY, name: 'Prices', url: 'https://a.example/', enabled: true }), now);
  const look = async () => { scheduler.tick(); await wait(5); return store.history(id)[0]; };
  await look();
  // A look every 15 seconds: the clock was watched when its time came.
  for (; now < at; now += 15_000) await Promise.resolve(scheduler.tick());
  const first = await look();
  assert.deepEqual([first.trigger, first.startedBy], ['scheduled', { by: 'clock' }]);
  // Paused for two hours over its time.
  now = at + 86_400_000 - 3600_000;
  scheduler.tick();
  ready = false;
  for (; now < at + 86_400_000 + 3600_000; now += 60_000) scheduler.tick();
  ready = true;
  assert.deepEqual((await look()).startedBy, { by: 'catch-up' });
  // Asleep: nothing looked at all.
  now += 86_400_000;
  const late = await look();
  assert.deepEqual([late.startedBy, late.status], [{ by: 'catch-up' }, 'succeeded']);
  assert.deepEqual(seen, [['schedule.run', 'clock waymark'], ['schedule.run', 'catch-up waymark'], ['schedule.run', 'catch-up waymark']]);
  await scheduler.stop();
});
