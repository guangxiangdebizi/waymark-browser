import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, type TestContext } from 'node:test';
import type { SyncStorage } from '../../src/core/syncPorts.js';
import type { View } from '../../src/sync/profile.js';
import { LocalFolderStorage } from '../../src/sync/storage/folder.js';
import { swapsVersions } from '../../src/sync/storage/probe.js';
import { s3Provider } from '../../src/sync/storage/s3.js';
import { webDavProvider } from '../../src/sync/storage/webdav.js';
import { removeDir } from './removeDir.js';
import { FakeComputer, vaultOf } from './syncComputer.js';
import { S3_LOGIN, s3Server, webDavServer, type HttpStore } from './syncStores.js';

const root = mkdtempSync(join(tmpdir(), 'waymark-sync-'));
after(() => removeDir(root));
let count = 0;
export const place = () => { const path = join(root, `t${++count}`); mkdirSync(path, { recursive: true }); return path; };
export const code = (wanted: string, reason?: string) => (error: Error & { code?: string; data?: { reason?: string } }) => { assert.equal(error.code, wanted, error.message); if (reason) assert.equal(error.data?.reason, reason, error.message); return true; };

/** One folder that both computers see at once: a network share, or two profiles folders on one disk. */
async function shared(kind: 'folder' | 'webdav' | 's3', t: TestContext): Promise<{ at: string; storage(): SyncStorage; store?: HttpStore }> {
  const at = place(), folder = join(at, 'cloud');
  mkdirSync(folder);
  const store = kind === 'folder' ? undefined : kind === 'webdav' ? await webDavServer() : await s3Server();
  if (store) t.after(() => store.close());
  const storage = () => kind === 'folder' ? new LocalFolderStorage(folder)
    : kind === 'webdav' ? webDavProvider.open({ url: `${store!.url}/dav`, user: 'me' }, { password: 'secret' }) : s3Provider.open({ url: store!.url, bucket: 'mine', accessKeyId: S3_LOGIN.accessKeyId }, { secretAccessKey: S3_LOGIN.secretAccessKey });
  const first = storage();
  await vaultOf(first).setUp(await swapsVersions(first) ? 'swap' : 'claims');
  return { at, storage, store };
}

export async function pair(t: TestContext, kind: 'folder' | 'webdav' | 's3' = 'folder', more: { os?: string } = {}) {
  const { at, storage, store } = await shared(kind, t);
  const a = new FakeComputer('DESK', at, storage()), b = new FakeComputer('LAPTOP', at, storage(), more);
  return { a, b, at, store, cloud: join(at, 'cloud') };
}
export const newest = async (computer: FakeComputer): Promise<View> => (await computer.profile.glance())!;

