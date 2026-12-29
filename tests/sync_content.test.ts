import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { SyncStorage } from '../src/core/syncPorts.js';
import type { Space } from '../src/sync/claims.js';
import { ContentStore, PIECE_BYTES } from '../src/sync/content.js';
import { contentId } from '../src/sync/keys.js';
import { buildTree, fileOf } from '../src/sync/payload.js';
import { LocalFolderStorage } from '../src/sync/storage/folder.js';

const space: Space = { tag: 'test', keys: { id: 'fixture', protocol: 'claims', seal: Buffer.alloc(32, 1), sign: Buffer.alloc(32, 2) } };
const empty: SyncStorage = {
  where: 'fixture', list: async () => [], read: async () => undefined, create: async () => ({}), remove: async () => {}
};

test('a sync shares a single directory scan, including retries after an unavailable provider', async () => {
  const id = 'a'.repeat(40), copies = [id + '.wmk', id + ' (1).wmk'];
  let scans = 0;
  const store = new ContentStore(space, { ...empty, list: async () => {
    if (++scans === 1) throw new Error('offline');
    return [...copies, id + '.part'];
  } });
  const attempts = () => Promise.allSettled([store.missing([]), store.listing(), store.missing(['x'])]);
  assert.deepEqual((await attempts()).map(r => r.status), ['rejected', 'rejected', 'rejected']);
  assert.deepEqual(await Promise.all([store.missing([id, 'x']), store.missing(['x'])]), [['x'], ['x']]);
  assert.deepEqual((await store.listing()).get(id), copies);
  assert.equal(scans, 2);
});

test('parallel puts share the result of one write and a failed write remains missing', async () => {
  const bytes = Buffer.from('same piece'), id = contentId(space.keys, bytes);
  let writes = 0;
  const store = new ContentStore(space, { ...empty, create: async () => {
    if (++writes === 1) throw new Error('interrupted');
    return {};
  } });
  await store.listing();
  const batch = () => Array.from({ length: 6 }, () => store.put(bytes));
  const failed = await Promise.allSettled(batch());
  for (const result of failed) {
    assert.equal(result.status, 'rejected');
    assert.match(result.reason.message, /interrupted/);
  }
  assert.deepEqual(await store.missing([id]), [id]);
  assert.deepEqual(await Promise.all(batch()), Array(6).fill(id));
  assert.deepEqual(await store.missing([id]), []);
  assert.equal(writes, 2);
  assert.equal(store.sent.pieces, 1);
});

test('when another writer wins the create, the piece is present but not billed to this sync', async () => {
  let writes = 0;
  const store = new ContentStore(space, { ...empty, create: async () => { writes++; return false; } });
  const bytes = Buffer.from('arrived in the meantime');
  const ids = await Promise.all([store.put(bytes), store.put(bytes)]);
  assert.deepEqual(await store.missing(ids), []);
  assert.equal(await store.put(bytes), ids[0]);
  assert.equal(writes, 1);
  assert.deepEqual(store.sent, { pieces: 0, bytes: 0 });
});

test('the reader reuses one buffer per file and only sends the bytes read, including the final short piece', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'waymark-pieces-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const small = Buffer.alloc(4096, 1), chunks = [Buffer.alloc(PIECE_BYTES, 2), Buffer.alloc(PIECE_BYTES, 3), Buffer.alloc(31, 4)];
  const files = [small, Buffer.concat(chunks)];
  const sources = files.map((_, i) => ({ path: 'site/IndexedDB/' + i, file: join(dir, String(i)) }));
  await Promise.all(sources.map(({ file }, i) => writeFile(file, files[i])));
  const storage = new LocalFolderStorage(dir), buffers = new Set<ArrayBufferLike>();
  class Reader extends ContentStore {
    override put(bytes: Buffer) { buffers.add(bytes.buffer); return super.put(bytes); }
  }
  const tree = await buildTree(sources, new Reader(space, storage), space.keys.id, { files: {} });
  const id = (bytes: Buffer) => contentId(space.keys, bytes);
  assert.deepEqual(tree.files.map(file => file.pieces), [[id(small)], chunks.map(id)]);
  const reader = new ContentStore(space, storage);
  for (const [i, source] of sources.entries()) assert.deepEqual(await fileOf(tree, source.path, reader), files[i]);
  assert.deepEqual([...buffers].map(b => b.byteLength).sort((a, b) => a - b), [small.length, PIECE_BYTES]);
});
