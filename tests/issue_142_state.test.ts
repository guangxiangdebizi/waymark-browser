import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { IdentityRegistry } from '../src/audit/Actor.js';
import { handoverSettings } from '../src/browser/engine/handover/adopt.js';
import { processMark, sameProcess } from '../src/browser/engine/handover/processMark.js';
import { BROWSER_RECORD, FIRST_VERSION, HANDOVER_VERSION, INSTANCE_RECORD, INSTANCE_RECORD_TTL_MS, takeRecord, WINDOW_VERSION, writeRecord } from '../src/core/state/handoverRecord.js';
import { statePlaces, takeInventory } from '../src/core/state/inventory.js';
import { prepareState } from '../src/core/state/upgrade.js';
import { takeInstanceRecord } from '../src/http/handover.js';
import { HumanHelp } from '../src/tasks/HumanHelp.js';
import { TaskStore } from '../src/tasks/TaskStore.js';
import type { AppConfig } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
function folder(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'wm-142-'));
  t.after(() => removeDir(root));
  return root;
}
const cookies = (file: string, count: number) => {
  mkdirSync(join(file, '..'), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE cookies(name); ${'INSERT INTO cookies VALUES(1);'.repeat(count)}`);
  db.close();
};

test('#142: a record is readable by its user only, good for one use, and never read when it is from a later release or damaged', t => {
  const root = folder(t);
  const file = writeRecord(root, BROWSER_RECORD, { version: HANDOVER_VERSION });
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(takeRecord(root, BROWSER_RECORD), { version: HANDOVER_VERSION });
  // A server writes what 0.33 to 0.43 take over; what a window leaves (#496) is of a later form to them, which they close cleanly.
  assert.deepEqual([FIRST_VERSION, WINDOW_VERSION, HANDOVER_VERSION], [1, 2, 2]);
  writeRecord(root, BROWSER_RECORD, { version: FIRST_VERSION });
  assert.deepEqual(takeRecord(root, BROWSER_RECORD), { version: FIRST_VERSION });
  assert.equal(takeRecord(root, BROWSER_RECORD), undefined, 'gone after the first look');
  writeRecord(root, BROWSER_RECORD, { version: HANDOVER_VERSION + 1 });
  assert.equal(takeRecord(root, BROWSER_RECORD), undefined);
  writeFileSync(join(root, BROWSER_RECORD), '{"version":');
  assert.equal(takeRecord(root, BROWSER_RECORD), undefined);
  assert.equal(takeRecord(root, BROWSER_RECORD, true), undefined, 'and every one of them is deleted');
  // What belongs to the instance is of no use to one that starts much later.
  const config = { browser: { userDataDir: root } } as AppConfig, left = { version: 1, createdAt: new Date().toISOString() };
  writeRecord(root, INSTANCE_RECORD, left);
  assert.equal(takeInstanceRecord(config, Date.now() + INSTANCE_RECORD_TTL_MS), undefined);
  writeRecord(root, INSTANCE_RECORD, left);
  assert.ok(takeInstanceRecord(config));
});

test('#142: a process is recognised by its number and its start', () => {
  const mark = processMark(process.pid);
  assert.ok(mark);
  assert.equal(sameProcess(process.pid, mark), true);
  assert.equal(sameProcess(process.ppid, mark), false);
  // Where the system tells the start in seconds it may round. A number given out again is further away than that.
  const host = (startedAt?: number) => ({ startSpreadMs: 2000, processStartToken: () => undefined, describeProcess: () => startedAt === undefined ? 'unknown' : { startedAt } }) as never;
  assert.equal(processMark(1, host(5000)), 'm5000');
  assert.equal(sameProcess(1, 'm5000', host(6000)), true);
  assert.equal(sameProcess(1, 'm5000', host(8000)), false);
  assert.equal(sameProcess(1, 'm5000', host()), false, 'unknown is no');
});

test('#142: an upgrade neither counts nor copies the cookies of a browser that stays open, and says so', t => {
  const data = join(folder(t), 'data'), profile = join(data, 'profile');
  cookies(join(profile, 'Default/Network/Cookies'), 2);
  cookies(join(profile, 'profiles/shop/engine-chrome/Default/Network/Cookies'), 3);
  writeFileSync(join(data, 'settings.json'), JSON.stringify({ profiles: { shop: {} } }));
  const config = { settingsFile: join(data, 'settings.json'), audit: { directory: join(data, 'audit') }, browser: { userDataDir: profile } };
  const counts = () => takeInventory(statePlaces(config)).items.find(({ id }) => id === 'cookies')!.profiles;
  assert.deepEqual(counts(), { default: { cookies: 2 }, shop: { cookies: 3 } });
  writeRecord(join(profile, 'profiles/shop/engine-chrome'), BROWSER_RECORD, { version: 1 });
  assert.deepEqual(counts(), { default: { cookies: 2 }, shop: { unreadable: null } });
  const start = prepareState(config, { version: '9.0.0' })!;
  assert.equal(start.problem, undefined);
  const { files } = JSON.parse(readFileSync(join(data, 'state-backups', start.upgraded!.copy!, 'index.json'), 'utf8')) as { files: Array<{ profile?: string; path: string }> };
  assert.deepEqual(files.filter(({ path }) => path.endsWith('Cookies')).map(({ profile }) => profile), ['default']);
});

test('#142: tasks, help requests and what callers said go on in the next process; a session that cannot come back leaves its task', async t => {
  const root = folder(t), before = new TaskStore(root), help = new HumanHelp(before);
  const mine = before.connect('mcp-1', { name: 'claude-code' }, true), theirs = before.connect('gone', { name: 'codex' }, true);
  const asked = help.request(mine.id, { kind: 'approval', reason: 'Confirm the order', page: 4 });
  const memory = JSON.parse(JSON.stringify({ tasks: before.remember(session => session !== 'gone'), help: help.remember() }));
  await before.flush();

  const after = new TaskStore(root, undefined, undefined, memory.tasks), again = new HumanHelp(after);
  again.recall(memory.help);
  assert.equal(after.forSession('mcp-1')?.id, mine.id, 'the same task, not a new one');
  assert.equal(after.get(theirs.id)?.status, before.get(theirs.id)?.status, 'not ended yet: it runs out as after any disconnect');
  assert.equal(after.forSession('gone'), undefined);
  assert.deepEqual(again.list().map(({ id, page, status, reason }) => ({ id, page, status, reason })), [{ id: asked.id, page: 4, status: 'pending', reason: 'Confirm the order' }]);
  // Without the memory it is as before: a start ends what was open.
  await after.flush();
  const last = new TaskStore(root);
  assert.equal(last.get(mine.id)?.status, 'done');
  await last.flush();

  const callers = new IdentityRegistry(), next = new IdentityRegistry();
  callers.recall([['mcp-1', { agent: 'buyer', window: 'left' }]]);
  next.recall(JSON.parse(JSON.stringify(callers.remember())));
  assert.deepEqual(next.remember(), [['mcp-1', { agent: 'buyer', window: 'left' }]]);
});

test('#142: which profiles can stay open: the ones whose route does not run through Waymark, and no phone (#496)', () => {
  const config = { browser: { userDataDir: '/data/profile', headless: true }, network: {}, profiles: {
    plain: { proxy: 'direct' }, open: { proxy: 'http://127.0.0.1:9' }, signed: { proxy: 'http://user:secret@127.0.0.1:9' }, pool: { proxy: 'pool:region:US' },
    'anon-phone': { proxy: 'direct', cookies: { anonymous: true }, device: { form: 'phone', model: 'Pixel 7' } }
  } } as unknown as AppConfig;
  const reason = (profile: string) => handoverSettings(config, profile).reason;
  assert.deepEqual([reason('plain'), reason('open')], [undefined, undefined]);
  assert.match(reason('anon-phone')!, /the screen of this computer/);
  for (const profile of ['signed', 'pool']) assert.match(reason(profile)!, /its proxy runs inside Waymark/);
  // The record holds a fingerprint of the route, so neither an address nor a password can be read from it.
  assert.match(handoverSettings(config, 'signed').route, /^[0-9a-f]{64}$/);
  assert.notEqual(handoverSettings(config, 'plain').route, handoverSettings(config, 'open').route);
});
