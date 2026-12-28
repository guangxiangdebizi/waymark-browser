// Explicit load runs, outside the parallel unit suite. node --expose-gc --import tsx tests/ingress_load.ts churn|idle
import assert from 'node:assert/strict';
import { createHook } from 'node:async_hooks';
import type { Socket } from 'node:net';
import { setImmediate as turn, setTimeout as sleep } from 'node:timers/promises';
import { accepted, bytes, tunnel, until } from './fixtures/ingress.js';
import { localRoad, type LocalRoad } from './fixtures/ingressRoad.js';

const profiles = ['a', 'b', 'c'];
const holders = new Map<number, string>();
const refs: WeakRef<Socket>[] = [];
const hook = createHook({
  init(id, kind) { if (['TCPWRAP', 'TCPSERVERWRAP', 'TCPCONNECTWRAP', 'Timeout'].includes(kind)) holders.set(id, kind); },
  destroy(id) { holders.delete(id); }
});
const warnings: string[] = [];
const warning = (item: Error) => { if (item.name === 'MaxListenersExceededWarning') warnings.push(item.name); };

function census(rig: LocalRoad) {
  const { active, entries } = rig.road.ingress as unknown as {
    active: number; entries: Map<string, { sockets: Set<Socket> }>
  };
  return { clients: rig.clients.size, ingress: active, core: rig.cores.reduce((n, item) => n + item.peers.size, 0),
    tracked: [...entries.values()].reduce((n, entry) => n + entry.sockets.size, 0) };
}

async function ping(socket: Socket, value: string) {
  socket.write(value);
  assert.equal(String(await bytes(socket, Buffer.byteLength(value))), value);
}

async function batch(rig: LocalRoad, count: number, idleMs: number) {
  const start = performance.now();
  const all = await Promise.all(rig.ports.flatMap((port, p) => Array.from({ length: count }, async (_, n) => {
    const socket = await tunnel(port, rig.clients);
    refs.push(new WeakRef(socket));
    await ping(socket, profiles[p] + n);
    return socket;
  })));
  const opened = census(rig);
  assert.ok(Object.values(opened).every(n => n === count * profiles.length));
  const at = performance.now();
  console.log(JSON.stringify({ opened, connectMs: Math.round(at - start) }));
  await sleep(idleMs);
  const idle = performance.now() - at;
  await Promise.all(all.map((socket, i) => ping(socket, 'awake-' + i)));
  console.log(JSON.stringify({ idleMs: Math.round(idle), replied: all.length }));
  for (const socket of all) socket.end();
}

async function work(mode: string, amount: number) {
  const rig = await localRoad(profiles);
  try {
    for (const { server } of rig.cores) {
      server.on('connect', (_req, socket) => { socket.write(accepted); socket.pipe(socket); });
      server.on('connection', socket => refs.push(new WeakRef(socket)));
    }
    const entries = (rig.road.ingress as any).entries;
    for (const { server } of entries.values()) server.on('connection', (socket: Socket) => refs.push(new WeakRef(socket)));
    if (mode === 'churn') {
      for (let i = 0; i < amount; i++) {
        const socket = await tunnel(rig.ports[i % profiles.length], rig.clients);
        refs.push(new WeakRef(socket));
        await ping(socket, 'ping');
        socket.end();
      }
      assert.equal(rig.road.usage.spent('system'), 8 * amount);
    } else await batch(rig, mode === 'idle' ? 1 : amount, mode === 'idle' ? amount : 0);
    await until('active connections drain', () => Object.values(census(rig)).every(n => !n), 15000);
    console.log(JSON.stringify({ mode, amount, drained: census(rig), payload: rig.road.usage.spent('system') }));
  } finally { await rig.close(); }
}

const mode = process.argv[2] ?? 'batch';
const amount = Number(process.argv[3] ?? ({ idle: 120000, churn: 1000, batch: 200 } as Record<string, number>)[mode]);
assert.ok(global.gc && Number.isSafeInteger(amount) && amount > 0);
process.on('warning', warning);
hook.enable();
try {
  await work(mode, amount);
  // A destroyed socket can outlive its last callback by one event-loop turn.
  for (let i = 0; i < 5; i++) { await turn(); global.gc!(); }
  await turn();
  const alive = refs.flatMap(ref => ref.deref() ?? []);
  const listeners = alive.reduce((n, socket) => n + socket.eventNames().reduce((m, name) => m + socket.listenerCount(name), 0), 0);
  const retained = { sockets: alive.length, listeners, activeResources: [...holders.values()], warnings };
  console.log(JSON.stringify({ sampledSockets: refs.length, retained }));
  assert.deepEqual(retained, { sockets: 0, listeners: 0, activeResources: [], warnings: [] });
} finally {
  hook.disable();
  process.off('warning', warning);
}
