/**
 * node --import tsx scripts/bench-sync-upload.ts
 * Local profile with 512 small LevelDB files, pieces already in storage, no local timestamp cache.
 * Counts distinct backing bytes seen at put (cumulative, excluding EOF reads), not process memory.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Space } from '../src/sync/claims.js';
import { ContentStore, eachOf } from '../src/sync/content.js';
import { buildTree, treeContent } from '../src/sync/payload.js';
import { LocalFolderStorage } from '../src/sync/storage/folder.js';

const space: Space = { tag: 'test', keys: { id: 'fixture', protocol: 'claims', seal: Buffer.alloc(32, 1), sign: Buffer.alloc(32, 2) } };
class MeasuredFolder extends LocalFolderStorage {
  scans = 0;
  writes = 0;
  override list(folder: string) { this.scans++; return super.list(folder); }
  override create(key: string, data: Buffer) { this.writes++; return super.create(key, data); }
}

class MeasuredContent extends ContentStore {
  bytes = 0;
  seen = new WeakSet<ArrayBufferLike>();
  override put(data: Buffer) {
    if (!this.seen.has(data.buffer)) {
      this.seen.add(data.buffer);
      this.bytes += data.buffer.byteLength;
    }
    return super.put(data);
  }
}

const folder = await mkdtemp(join(tmpdir(), 'waymark-sync-bench-'));
try {
  const sources = Array.from({ length: 512 }, (_, n) => ({ path: 'site/IndexedDB/' + n + '.ldb', file: join(folder, String(n)) }));
  const seed = new ContentStore(space, new LocalFolderStorage(folder));
  await eachOf(sources, async ({ file }, n) => {
    const bytes = Buffer.alloc(4096, n % 251);
    bytes.writeUInt32LE(n);
    await writeFile(file, bytes);
    await seed.put(bytes);
  });
  const times: number[] = [], cpuTimes: number[] = [];
  for (let round = 0; round <= 7; round++) {
    const storage = new MeasuredFolder(folder), content = new MeasuredContent(space, storage);
    const cpu = process.cpuUsage(), start = performance.now();
    const tree = await buildTree(sources, content, space.keys.id, { files: {} });
    const ms = performance.now() - start, { user, system } = process.cpuUsage(cpu);
    assert.equal(storage.writes, 0);
    if (round) {
      times.push(ms);
      cpuTimes.push((user + system) / 1000);
      console.log(JSON.stringify({ round, ms, cpuMs: cpuTimes.at(-1), bufferBytes: content.bytes, scans: storage.scans, tree: treeContent(space.keys, tree) }));
    }
  }
  const cold = new MeasuredFolder(folder), concurrent = new ContentStore(space, cold);
  const ids = await Promise.all(Array.from({ length: 6 }, () => concurrent.put(Buffer.from('same new piece'))));
  assert.equal(new Set(ids).size, 1);
  const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
  console.log(JSON.stringify({ medianMs: median(times), medianCpuMs: median(cpuTimes), peakKiB: process.resourceUsage().maxRSS, parallelScans: cold.scans, parallelCreates: cold.writes }));
} finally { await rm(folder, { recursive: true, force: true }); }
