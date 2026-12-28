import assert from 'node:assert/strict';
import { chmod, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { accepted, bytes, connectTo, dial, headers, tunnel } from './fixtures/ingress.js';
import { localRoad, type LocalRoad } from './fixtures/ingressRoad.js';
import { RoadUsage } from '../src/browser/network/roadUsage.js';

const limited = { rules: [{ underlay: 'system', limit: { bytesPerDay: 8, then: 'stop' } }] };
const file = (root: string) => join(root, 'road-usage.json');
const echo = (rig: LocalRoad) => rig.core.server.on('connect', (_req, socket) => {
  socket.write(accepted);
  socket.pipe(socket);
});
async function blocked(rig: LocalRoad) {
  const client = dial(rig.ports[0], rig.clients);
  client.write(connectTo());
  assert.match(await headers(client), /^HTTP\/1.1 503 /);
  client.destroy();
}

test('#388: a single tunnel crosses midnight with a budget and never spends tomorrow in advance', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-27T15:59:59.999Z') });
  const rig = await localRoad(['one'], limited);
  t.after(() => rig.close());
  echo(rig);
  const socket = await tunnel(rig.ports[0], rig.clients);
  socket.write('four');
  assert.equal(String(await bytes(socket, 4)), 'four');
  await blocked(rig);
  t.mock.timers.tick(1);
  socket.write('one');
  assert.equal(String(await bytes(socket, 3)), 'one');
  assert.equal(rig.road.usage.spent('system'), 6);
  const other = await tunnel(rig.ports[0], rig.clients);
  other.write('a');
  assert.equal(String(await bytes(other, 1)), 'a');
  await blocked(rig);
  await rig.road.usage.flush();
  const saved = JSON.parse(await readFile(file(rig.root), 'utf8'));
  assert.deepEqual(saved.map(({ day, upload, download }: any) => [day, upload, download]), [
    ['2026-12-27', 4, 4], ['2026-12-28', 4, 4]
  ]);
});

for (const budget of [false, true]) test('#388: broken history cannot interrupt ' + (budget ? 'a budgeted' : 'an ordinary') + ' page', async t => {
  const rig = await localRoad(['one'], budget ? limited : {}, root => writeFile(file(root), '{unfinished'));
  t.after(() => rig.close());
  echo(rig);
  assert.equal(rig.road.usage.error, true);
  const socket = await tunnel(rig.ports[0], rig.clients);
  socket.write('next');
  assert.equal(String(await bytes(socket, 4)), 'next');
  if (budget) await blocked(rig);
  await rig.road.usage.flush();
  assert.equal(await readFile(file(rig.root), 'utf8'), '{unfinished', 'preserve unreadable history');
});

test('#388: an unwritable ledger must not end a running tunnel or forget the budget', async t => {
  const rig = await localRoad(['one'], limited);
  t.after(() => rig.close());
  echo(rig);
  const folder = join(rig.root, 'temporarily-unavailable');
  const usage = new RoadUsage(folder);
  await usage.ready;
  Object.assign(rig.road, { usage });
  const socket = await tunnel(rig.ports[0], rig.clients);
  socket.write('a');
  assert.equal(String(await bytes(socket, 1)), 'a');
  // A read-only file can still be replaced atomically. Block creation of its directory instead.
  await writeFile(folder, 'occupied');
  await rig.road.usage.flush();
  assert.equal(rig.road.usage.error, true);
  socket.write('two');
  assert.equal(String(await bytes(socket, 3)), 'two');
  assert.equal(rig.road.usage.spent('system'), 8);
  await blocked(rig);
  await rm(folder);
  await rig.road.usage.flush();
  assert.equal(rig.road.usage.error, false);
  const restored = new RoadUsage(folder);
  await restored.ready;
  assert.equal(restored.spent('system'), 8);
});

test('#388: a read-only ledger does not interrupt an unbudgeted page', async t => {
  const rig = await localRoad(['one'], {}, root => writeFile(file(root), '[]'));
  t.after(async () => { await chmod(file(rig.root), 0o600); await rig.close(); });
  echo(rig);
  await chmod(file(rig.root), 0o444);
  const socket = await tunnel(rig.ports[0], rig.clients);
  for (const part of ['one', 'two']) {
    socket.write(part);
    assert.equal(String(await bytes(socket, 3)), part);
    await rig.road.usage.flush();
  }
  t.diagnostic('atomic replacement failed: ' + rig.road.usage.error);
});

for (const code of ['ENOSPC', 'EROFS']) test('#388: ' + code + ' affects persistence, not page traffic', async t => {
  const rig = await localRoad(['one'], limited);
  t.after(() => rig.close());
  echo(rig);
  let failing = true;
  const usage = new RoadUsage(rig.root, undefined, async (path, data) => {
    if (failing) throw Object.assign(new Error(code), { code });
    await writeFile(path, data);
  });
  await usage.ready;
  Object.assign(rig.road, { usage });
  for (const chunk of ['a', 'two']) {
    const socket = await tunnel(rig.ports[0], rig.clients);
    socket.write(chunk);
    assert.equal(String(await bytes(socket, chunk.length)), chunk);
    socket.end();
    await usage.flush();
    assert.equal(usage.error, true);
  }
  await blocked(rig);
  failing = false;
  await usage.flush();
  assert.equal(usage.error, false);
  assert.equal(usage.spent('system'), 8);
  const saved = JSON.parse(await readFile(file(rig.root), 'utf8'));
  assert.deepEqual([saved[0].upload, saved[0].download], [4, 4]);
});

test('#388: the budget check and charge of one chunk use the same day', async t => {
  const rig = await localRoad();
  let calls = 0;
  const usage = new RoadUsage(rig.root, () => ++calls === 1 ? '2026-12-27' : '2026-12-28');
  t.after(async () => { await usage.flush(); await rig.close(); });
  await usage.ready;
  const bill = usage.meter('system', 'daily', 5);
  assert.equal(bill('download', 5), true);
  assert.equal(bill('download', 5), true);
  assert.deepEqual(usage.history(2).map(r => [r.day, r.download]), [['2026-12-27', 5], ['2026-12-28', 5]]);
});
