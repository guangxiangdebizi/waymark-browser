/**
 * What a second version of a synced profile costs (#123), with a real Chrome:
 *   WAYMARK_CHROME=... npx tsx tests/sync_second_push.ts [sites]
 * The profile is signed in to `sites` sites (40 without a number), each with cookies, Local Storage and, for one in
 * four, a database. Then five of them are used again, and last none. The sizes are those of the files in the folder.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_UI_ACTOR, runAs } from '../src/audit/Actor.js';
import { liveBrowsers } from '../src/browser/engine/attachedBrowser.js';
import { chromeServer } from './fixtures/chromeServer.js';

process.env.WAYMARK_KEY_BACKEND = 'file';
const SITES = Number(process.argv[2] ?? 40), root = mkdtempSync(join(tmpdir(), 'waymark-second-push-')), cloud = join(root, 'cloud');
mkdirSync(cloud);
const PAGE = `<!doctype html><script>
  const text = size => { let out = ''; while (out.length < size) out += Math.random().toString(36).slice(2); return out.slice(0, size); };
  window.fill = async (local, records) => {
    for (let i = 0; i < 10; i++) localStorage.setItem('k' + i, text(local / 10));
    if (!records) return;
    const db = await new Promise(yes => { const open = indexedDB.open('app', 1); open.onupgradeneeded = () => open.result.createObjectStore('items'); open.onsuccess = () => yes(open.result); });
    const at = db.transaction('items', 'readwrite'); for (let i = 0; i < records; i++) at.objectStore('items').put(text(2048), i);
    await new Promise(done => { at.oncomplete = done; }); db.close();
  };
  window.use = async () => { localStorage.setItem('last', text(200)); };
</script>`;
const site = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': ['sid', 'pref', 'seen'].map(name => `${name}=${Math.random().toString(36).repeat(3)}; Path=/; Max-Age=8640000`) }).end(PAGE); });
await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
const { port } = site.address() as AddressInfo, lab = await chromeServer({});
const files = () => { const found = new Map<string, number>(); for (const entry of readdirSync(cloud, { recursive: true, withFileTypes: true })) if (entry.isFile()) { const path = join(entry.parentPath, entry.name); found.set(path, statSync(path).size); } return found; };
const post = async (path: string, body: unknown) => { const response = await fetch(`${lab.base}/api/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-waymark-local-settings': 'cli' }, body: JSON.stringify(body) }); if (!response.ok) throw new Error(await response.text()); return await response.json() as any; };

/** Uses the sites, closes the browser, and says what is new in the folder. Leases are left out: they are a few hundred bytes. */
async function session(what: string, sites: number[], run: (n: number) => string) {
  const before = files();
  const { id } = await runAs(LOCAL_UI_ACTOR, () => lab.runtime.tabs('new', undefined, 'about:blank', { profile: 'shop' })) as { id: number };
  for (const n of sites) { const page = lab.runtime.livePage(id); await page.goto(`http://s${n}.localhost:${port}/`); await page.evaluate(run(n)); }
  const began = Date.now();
  await liveBrowsers().find(live => live.config === lab.config && live.profile === 'shop')!.context.close();
  const took = Date.now() - began, { profiles } = await (await fetch(`${lab.base}/api/sync?refresh=1`)).json() as any;
  const fresh = [...files()].filter(([path]) => !before.has(path) && !path.includes('/lease/')), { bytes, files: count } = profiles[0].versions[0];
  console.log(JSON.stringify({ what, state: profiles[0].state, profileFiles: count, profileBytes: bytes, newFiles: fresh.length, uploadedBytes: fresh.reduce((sum, [, size]) => sum + size, 0), closeMs: took }));
}
try {
  await post('profiles', { name: 'shop' });
  await post('sync/shop/enable', { settings: { folder: cloud }, passphrase: 'correct horse battery' });
  const all = Array.from({ length: SITES }, (_, n) => n);
  await session('first: signed in everywhere', all, n => `fill(${n % 5 ? 20_000 : 100_000}, ${n % 4 ? 0 : 200})`);
  await session('second: five sites used again', [0, 1, 2, 3, 4], () => 'use()');
  await session('third: five others', [8, 9, 10, 11, 12], () => 'use()');
  await session('fourth: opened and closed', [], () => '');
} finally {
  await lab.close(); site.closeAllConnections(); site.close(); rmSync(root, { recursive: true, force: true });
}
