import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { planSchema, type Plan } from '../src/schedules/plan.js';
import { ScheduleStore } from '../src/schedules/store.js';

// Every console asks for the schedules, and for their number that needs somebody, every few seconds. What that takes may
// not grow with the runs a schedule has had, nor with what they brought back.

const START = Date.parse('2026-06-01T00:00:00Z'), HOUR = 3_600_000;
const plan = (name: string, more: Partial<Plan> = {}) => planSchema.parse({ name, enabled: true, time: '07:00', timezone: 'Europe/Berlin', days: [1, 2, 3, 4, 5, 6, 7], ...(more.module ? {} : { url: `https://a.example/${encodeURIComponent(name)}` }), ...more });

/** Schedules in every state, each with the runs it is given, the oldest first; the clock goes on by an hour for each. */
function schedules(...given: Array<[name: string, runs: string, more?: Partial<Plan>]>) {
  const store = new ScheduleStore(':memory:'), db = (store as unknown as { db: DatabaseSync }).db;
  let now = START;
  const ids = given.map(([name, runs, more]) => {
    const id = store.save(plan(name, more), now);
    for (const run of runs) {
      now += HOUR;
      if (run === 'l') { store.see(id, now); continue; }
      const claim = store.claim(id, now, true, 60_000)!;
      if (run === 'r') continue;
      store.complete(id, claim.run, { status: run === 's' ? 'succeeded' : run === 'i' ? 'interrupted' : 'failed', message: 'über 汉字 "x"', ...(run === 'c' ? { code: 'STOPPED' } : {}), ...(run === 's' ? { module: 'm', result: { text: 'x'.repeat(2000) } } : {}) } as never, now + 1000);
    }
    return id;
  });
  return { store, db, ids, now: () => now };
}
const STATES: Parameters<typeof schedules> = [
  ['never', ''], ['never, looked at', 'l'], ['good', 'sss'], ['fails', 'sff'], ['looked at', 'sffl'], ['looked at, fails on', 'sflff'], ['looked at, good, fails', 'flsf'], ['looked at, good', 'fls'], ['stopped', 'sc'],
  ['cut off', 'si'], ['at work', 'sr'], ['off', 'f', { enabled: false }], ['a module', 'sf', { module: 'price-watch' }], ['thrown away', 'f']
];

test('the short answer about schedules says the same as the long one, and both know what was looked at', () => {
  const { store, db, ids, now } = schedules(...STATES);
  store.trash(ids.at(-1)!, now());
  const listed = store.list();
  assert.equal(listed.length, STATES.length - 1);
  // As it was asked before, through all the runs of a schedule.
  const before = db.prepare("SELECT 1 FROM seen WHERE plan=? AND at>=COALESCE((SELECT MAX(started) FROM runs WHERE plan=? AND json_extract(report,'$.status')='succeeded'),0)");
  assert.deepEqual(listed.map(({ name, seen }) => [name, seen === true]), listed.map(({ name, id }) => [name, before.get(id, id) !== undefined]));
  assert.deepEqual(listed.filter(({ seen }) => seen).map(({ name }) => name).sort(), ['looked at', 'looked at, fails on', 'never, looked at']);
  const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
  assert.deepEqual(plain(store.standing()), plain(listed.map(({ id, name, enabled, url, seen, last }) => ({ id, name, enabled, url, seen, last: last && { status: last.status, code: last.code } }))));
});

test('neither grows with the runs, and the short one leaves the results alone', t => {
  const { store, db, ids, now } = schedules(...STATES);
  // Two months of a schedule that runs every ten minutes, and that somebody has looked at since.
  db.exec('BEGIN');
  const insert = db.prepare('INSERT INTO runs VALUES(?,?,?,?,?)'), report = JSON.stringify({ status: 'succeeded', at: new Date(START).toISOString(), message: 'ok', result: { text: 'y'.repeat(20_000) } });
  for (let n = 0; n < 2000; n++) insert.run(`old-${n}`, ids[4], 'x', START - (n + 1) * HOUR / 6, report);
  db.exec('COMMIT');
  store.see(ids[4], now());
  store.list(); store.standing();
  const real = JSON.parse;
  let looked = 0, parsed = 0;
  db.function('json_extract', { varargs: true }, (text, ...paths) => { looked++; const value = (real(String(text)) as Record<string, unknown>)[String(paths[0]).slice(2)]; return typeof value === 'object' || value === undefined ? null : typeof value === 'boolean' ? Number(value) : value as string; });
  const prepared = t.mock.method(db, 'prepare');
  const parse = t.mock.method(JSON, 'parse', (...args: Parameters<typeof JSON.parse>) => { parsed += String(args[0]).length; return real(...args); });
  const take = (work: () => unknown) => { looked = parsed = 0; prepared.mock.resetCalls(); work(); return { looked, parsed, prepared: prepared.mock.callCount() }; };
  const long = take(() => store.list()), short = take(() => store.standing());
  parse.mock.restore();
  assert.ok(long.looked < 200 && short.looked < 200, `${long.looked} and ${short.looked} records were looked into`);
  assert.ok(long.prepared <= 3 && short.prepared <= 3, `${long.prepared} and ${short.prepared} statements for ${ids.length} schedules`);
  assert.ok(short.parsed < 20_000, `${short.parsed} characters taken apart`);
});
