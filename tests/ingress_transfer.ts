// node --expose-gc --import tsx tests/ingress_transfer.ts bulk | rate | latency
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { accepted, bytes, tunnel, until } from './fixtures/ingress.js';
import { localRoad, type LocalRoad } from './fixtures/ingressRoad.js';

const MiB = 1024 ** 2;
const round = (number: number) => Math.round(number * 1000) / 1000;
const quantile = (all: number[], q: number) => round([...all].sort((a, b) => a - b)[Math.ceil(q * all.length) - 1]);
const median = (all: number[]) => {
  const sorted = [...all].sort((a, b) => a - b);
  return round((sorted[Math.floor((all.length - 1) / 2)] + sorted[Math.floor(all.length / 2)]) / 2);
};
const chunk = 256 * 1024;

async function pair(rig: LocalRoad, via: boolean) {
  const connected = once(rig.core.server, 'connect');
  const client = tunnel(via ? rig.ports[0] : rig.core.port, rig.clients);
  const [, peer] = await connected as [unknown, Socket];
  peer.setNoDelay(true);
  peer.write(accepted);
  const local = await client;
  local.setNoDelay(true);
  return { client: local, peer, close: async () => {
    peer.end();
    local.end();
    local.resume();
    peer.resume();
    await until('both peers close', () => !rig.core.peers.size && !rig.clients.size);
  } };
}

function memory() {
  global.gc?.();
  const { rss, heapUsed, arrayBuffers } = process.memoryUsage();
  return [rss, heapUsed, arrayBuffers].map(n => round(n / MiB));
}

/** Generate a new block for every write. The reader never holds an entire transfer. */
async function slowRead(sender: Socket, receiver: Socket, total: number) {
  const sent = createHash('sha256'), got = createHash('sha256');
  let written = 0, read = 0, queued = 0, drains = 0, next = total / 8, pause = 0;
  const samples = [memory()];
  const send = async () => {
    while (written < total) {
      const block = randomBytes(Math.min(chunk, total - written));
      sent.update(block);
      written += block.length;
      queued = Math.max(queued, written - read);
      if (!sender.write(block)) { drains++; await once(sender, 'drain'); }
    }
  };
  const receive = async () => {
    await sleep(150);
    for await (const block of receiver.iterator({ destroyOnReturn: false })) {
      got.update(block);
      read += block.length;
      if (read >= next) { samples.push(memory()); next += total / 8; }
      if (read >= total) break;
      if (read >= pause) { await sleep(4); pause = read + MiB / 2; }
    }
  };
  await Promise.all([send(), receive()]);
  const digest = got.digest('hex');
  assert.equal(read, total);
  assert.equal(digest, sent.digest('hex'));
  assert.ok(drains > 0 && queued < total / 2, 'writer must stop well before the entire body is queued');
  return { written, read, digest, drains, queued, memoryMiB: samples };
}

async function bulk(rig: LocalRoad) {
  const p = await pair(rig, true);
  const total = 200 * MiB;
  const upload = await slowRead(p.client, p.peer, total);
  console.log(JSON.stringify({ upload }));
  const download = await slowRead(p.peer, p.client, total);
  console.log(JSON.stringify({ download }));
  await p.close();
  for (let turn = 0; turn < 3; turn++) { global.gc?.(); await sleep(50); }
  console.log(JSON.stringify({ settledMiB: memory() }));
  const [row] = rig.road.usage.today();
  console.log(JSON.stringify({ counted: row }));
  assert.deepEqual([row.upload, row.download], [total, total]);
}

/** Cumulative pacing avoids timer drift. The last block starts at its scheduled time. */
async function paced(sender: Socket, reader: Socket, total: number, mbps: number) {
  const block = randomBytes(chunk);
  let written = 0, read = 0;
  const start = performance.now();
  const receive = async () => {
    for await (const data of reader.iterator({ destroyOnReturn: false })) {
      read += data.length;
      if (read >= total) return performance.now() - start;
    }
    throw new Error('Short transfer');
  };
  const result = receive();
  while (written < total) {
    const n = Math.min(total - written, block.length);
    const before = start + (written + n) / (mbps * 125) - performance.now();
    if (before > 0) await sleep(before);
    if (!sender.write(block.subarray(0, n))) await once(sender, 'drain');
    written += n;
  }
  const elapsed = await result;
  assert.equal(read, written);
  return round(total / (125 * elapsed));
}

async function rate(rig: LocalRoad, target: number, rounds: number) {
  const total = target * 125 * 2000;
  const trials = { direct: { upload: [] as number[], download: [] as number[] }, via: { upload: [] as number[], download: [] as number[] } };
  for (let i = 0; i < rounds; i++) {
    for (const via of [Boolean(i % 2), !Boolean(i % 2)]) {
      const p = await pair(rig, via), record = via ? trials.via : trials.direct;
      record.upload.push(await paced(p.client, p.peer, total, target));
      record.download.push(await paced(p.peer, p.client, total, target));
      await p.close();
    }
  }
  for (const dir of ['upload', 'download'] as const) {
    const direct = median(trials.direct[dir]), via = median(trials.via[dir]);
    const losses = trials.via[dir].map((value, i) => round(100 * (1 - value / trials.direct[dir][i])));
    console.log(JSON.stringify({ target, dir, direct, via, lossPercent: round(100 * (1 - via / direct)), pairedLossPercent: losses,
      samples: [trials.direct[dir], trials.via[dir]] }));
    assert.ok(direct >= 0.95 * target, 'direct control did not sustain requested rate');
    assert.ok(via >= direct * 0.9, 'more than 10% slower at target rate');
  }
  const [row] = rig.road.usage.today();
  assert.deepEqual([row.upload, row.download], [total * rounds, total * rounds]);
}

async function latency(rig: LocalRoad, rounds: number) {
  const data = { direct: { open: [] as number[], rtt: [] as number[] }, via: { open: [] as number[], rtt: [] as number[] } };
  for (let i = -1; i < rounds; i++) {
    for (const via of [Boolean(i % 2), !Boolean(i % 2)]) {
      const record = via ? data.via : data.direct;
      const start = performance.now(), p = await pair(rig, via);
      if (i >= 0) record.open.push(performance.now() - start);
      p.peer.pipe(p.peer);
      for (let n = 0; n < 5; n++) {
        const at = performance.now();
        p.client.write('a');
        await bytes(p.client, 1);
        if (i >= 0) record.rtt.push(performance.now() - at);
      }
      p.peer.unpipe(p.peer);
      await p.close();
    }
  }
  for (const metric of ['open', 'rtt'] as const) {
    const direct = data.direct[metric], via = data.via[metric];
    console.log(JSON.stringify({ metric, n: direct.length, directMs: [median(direct), quantile(direct, 0.95)],
      viaMs: [median(via), quantile(via, 0.95)], addedMedianMs: round(median(via) - median(direct)) }));
  }
}

const rig = await localRoad();
try {
  switch (process.argv[2]) {
    case 'bulk': await bulk(rig); break;
    case 'rate': await rate(rig, Number(process.argv[3] ?? 500), Number(process.argv[4] ?? 4)); break;
    case 'latency': await latency(rig, Number(process.argv[3] ?? 60)); break;
    default: throw new Error('Choose bulk, rate or latency');
  }
} finally { await rig.close(); }
