// Files that pages save in the desktop window's own tabs, in the default profile and in another one, where Electron
// would open its "Save as" box and wait for somebody. The same ways and the same outcome as in tests/page_downloads.test.ts.
// The other way round as well: a file window that a click opens late is completed by `upload`, and no box is left standing.
// Run: npm run build && npx tsx tests/page_downloads_electron_e2e.ts
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { downloadSite, FILES, WAYS, type Way } from './fixtures/downloadSite.js';
import { startElectronApp, until } from './fixtures/electronApp.js';
import { removeDir } from './fixtures/removeDir.js';

const site = await downloadSite(3000, {
  '/slow-popup': `<button id="go" onclick="window.open('/file/slow-popup.csv')">go</button>`,
  '/form': '<form method="post" action="/shown" enctype="multipart/form-data" target="_blank"><input type="hidden" name="month" value="December"><input type="file" name="sheet"><button id="go">go</button></form>',
  '/shown': '<title>Shown</title><body>The form has arrived.</body>',
  '/cover': `<button id="go" onclick="setTimeout(() => { const input = document.createElement('input'); input.type = 'file'; input.onchange = () => { document.title = 'got ' + input.files[0].name; }; input.click(); }, 1500)">go</button>`
});
const directory = mkdtempSync(join(tmpdir(), 'waymark-page-files-'));
const app = await startElectronApp({ config: { profiles: { second: {} }, downloads: { directory }, uploads: { allowedRoots: [directory] } } });
const list = async (): Promise<Array<Record<string, any>>> => await app.call('download', { action: 'list' });
const tabs = async () => { const { mine, otherAgents, user } = await app.call('tabs', { action: 'list' }); return [...mine, ...otherAgents, ...user] as Array<{ id: number; url: string }>; };
try {
  for (const profile of ['default', 'second']) {
    for (const way of Object.keys(WAYS) as Way[]) {
      const { id } = await app.call('tabs', { action: 'new', url: site.pageOf(way), profile }), before = (await tabs()).length;
      const reply = await app.call('act', { page: id, kind: 'click', selector: '#go' });
      for (const name of FILES[way]) {
        const record = await until(`${name} (${way}, ${profile})`, async () => (await list()).find(item => item.name === name && item.profile === profile && item.status === 'saved'));
        assert.equal(record.pageId, id, `${way}: the file belongs to the tab that was clicked`);
        assert.equal(readFileSync(record.path, 'utf8'), name);
      }
      if (reply.downloads) assert.equal(reply.outcome, 'observed');
      assert.equal(reply.opened, undefined, `${way}: no tab to go on in`);
      assert.equal((await tabs()).length, before, `${way}: no empty tab stays`);
      await app.call('tabs', { action: 'close', page: id });
    }
    assert.deepEqual(site.served.splice(0).filter(item => item.path === '/file/posted.csv').map(item => [item.method, item.type, item.body]), [['POST', 'application/x-www-form-urlencoded', 'month=2026+12']], 'the form was sent once, as it was filled in');
    console.log(`${profile}: every way ends in the list, on the tab that was clicked`);
  }
  const { id } = await app.call('tabs', { action: 'new', url: `${site.url}/slow-popup`, profile: 'second' });
  const { downloads: [running] } = await app.call('act', { page: id, kind: 'click', selector: '#go' });
  assert.equal(running.status, 'running');
  const saved = await until('the slow file', async () => (await list()).find(item => item.id === running.id && item.status === 'saved'));
  assert.equal((await app.call('snapshot', { page: id })).downloads[0].id, saved.id, 'the next reply tells of its end');
  console.log('a slow file outlives the tab that was opened for it');
  const { id: form } = await app.call('tabs', { action: 'new', url: `${site.url}/form` });
  const { opened: [shown] } = await app.call('act', { page: form, kind: 'click', selector: '#go' });
  assert.equal(shown.title, 'Shown');
  const sent = site.served.findLast(item => item.path === '/shown')!;
  assert.equal(sent.method, 'POST');
  assert.match(sent.type!, /^multipart\/form-data; boundary=/);
  assert.match(sent.body, /name="month"\r\n\r\nDecember/);
  assert.equal(sent.referer, `${site.url}/form`);
  console.log('a form that posts into a new tab arrives whole, and says where it comes from');
  for (const profile of ['default', 'second']) {
    const reply = await app.call('tabs', { action: 'new', url: `${site.url}/file/address-${profile}.csv`, profile });
    assert.equal(reply.outcome, 'download');
    assert.equal(reply.filename, `address-${profile}.csv`);
    assert.equal((await list()).filter(item => item.name === reply.filename).length, 1, 'one record for an address that is a file');
  }
  const { id: cover } = await app.call('tabs', { action: 'new', url: `${site.url}/cover` }), picture = join(directory, 'cover.png');
  writeFileSync(picture, 'png');
  assert.equal((await app.call('act', { page: cover, kind: 'click', selector: '#go' })).fileChooserOpen, undefined, 'it is not there yet');
  await app.call('upload', { page: cover, files: [picture] });
  await until('the page has its picture', async () => (await tabs()).some(tab => tab.id === cover && (tab as { title?: string }).title === 'got cover.png'));
  console.log('a file window that opens 1.5 s after the click takes the file of an upload');
  assert.deepEqual(app.ledgerFile(event => event.action === 'persona.apply_failed'), [], 'a tab that was opened for a file is no fault');
  console.log('PAGE DOWNLOADS ELECTRON E2E PASS');
} catch (error) { console.error(error); process.exitCode = 1; }
finally { site.close(); await app.stop(); removeDir(directory); }
