// The window says that a file came, where a person looks at the tab, and says nothing of what an agent fetches elsewhere
// (#292). In the real app; the folder window and the "Save as" box are stood in for (fixtures/file-windows-main.mjs).
// Run: npm run build && npx tsx tests/saved_files_electron_e2e.ts
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { devtoolsPages, type DevtoolsPage } from './fixtures/devtoolsPages.js';
import { downloadSite } from './fixtures/downloadSite.js';
import { sleep, startElectronApp, until } from './fixtures/electronApp.js';
import { removeDir } from './fixtures/removeDir.js';

const LONG = 'Lieferschein und Rechnung für die Bestellung vom 24. Dezember 2026 (endgültige Fassung).pdf.exe';
const site = await downloadSite(4000, {
  '/export': `<title>Export</title><style>body{font:16px sans-serif;margin:40px;color:#223}button{font:inherit;padding:8px 16px;margin:0 8px 12px 0}td{padding:6px 24px 6px 0;border-bottom:1px solid #ccd}</style>
    <h1>Orders</h1><button id="look">Refresh</button>${['report.xlsx', 'bad.csv', LONG].map((name, i) => `<button id="go${i}" onclick="save(new Blob(['${name}']), '${name}')">Export ${i + 1}</button>`).join('')}
    <a id="slow" href="/file/slow-export.csv">Slow</a> <button id="three" onclick="for (const n of [1, 2, 3, 4]) setTimeout(() => save(new Blob(['x']), 'part ' + n + '.csv'), n * 150)">In parts</button>
    <p><input id="note" placeholder="Note"></p><table>${Array.from({ length: 14 }, (_, i) => `<tr><td>${1000 + i}</td><td>Tea, 250 g</td><td>${3 + i}.20</td></tr>`).join('')}</table>
    <script>function save(blob, name) { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.append(a); a.click(); a.remove(); }</script>`
});
const directory = mkdtempSync(join(tmpdir(), 'waymark-saved-files-')), shots = process.env.WAYMARK_E2E_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
writeFileSync(join(directory, 'scan.cjs'), `process.exit(require('node:path').basename(process.argv[2]).startsWith('bad') ? 1 : 0);`);
const app = await startElectronApp({ main: 'tests/fixtures/file-windows-main.mjs', env: { WAYMARK_TEST_FILES: directory },
  config: { downloads: { directory: join(directory, 'downloads'), scanCommand: [process.execPath, join(directory, 'scan.cjs'), '{file}'] }, uiLanguage: 'en' } });
const list = async (): Promise<Array<Record<string, any>>> => await app.call('download', { action: 'list' });
const named = (name: string) => until(`${name} in the list`, async () => (await list()).find(item => item.name === name && item.status !== 'running'));
const log = () => existsSync(join(directory, 'log.jsonl')) ? readFileSync(join(directory, 'log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, string>) : [];
const pages = devtoolsPages(join(app.directory, 'profile'));
const cards = () => pages.find('saved-files.html');
const said = (card: DevtoolsPage) => card.run<string>('document.getElementById("rows").innerText');
const buttons = (card: DevtoolsPage) => card.run<string[]>('[...document.querySelectorAll(".acts button")].map(button => button.textContent)');
/** The card may be gone before it could answer; what came of the press is looked at after it. */
const press = (card: DevtoolsPage, act: string) => card.run(`setTimeout(() => document.querySelector('[data-act=${act}]').click())`);
const card = async (words: RegExp) => await until(`a card with ${words}`, async () => { for (const page of await cards()) if (words.test(await said(page).catch(() => ''))) return page; return undefined; });
const gone = (what: string, ms = 15_000) => until(`the card to go: ${what}`, async () => !(await cards()).length, ms);
/** The card lies on top, in the corner of the page, and is as large as what it says. With WAYMARK_E2E_SHOTS the pages are pictured, and where they stand is written beside them. */
async function placed(name: string): Promise<void> {
  rmSync(join(directory, 'where.json'), { force: true });
  writeFileSync(join(directory, 'where'), '');
  await until('the places of the views', () => !existsSync(join(directory, 'where')));
  const { size: [width, height], views } = JSON.parse(readFileSync(join(directory, 'where.json'), 'utf8')) as { size: number[]; views: Array<{ url: string; x: number; y: number; width: number; height: number }> };
  const top = views.at(-1)!, under = views.find(({ url }) => url.endsWith('/export'))!;
  assert.match(top.url, /saved-files\.html/, `${name}: on top is ${top.url}`);
  assert.ok(top.x >= under.x && top.y > under.y + under.height / 2 && top.x + top.width <= width && top.y + top.height <= height, `${name}: ${JSON.stringify([top, under])}`);
  const [own] = await cards();
  assert.equal(await own.run('document.documentElement.scrollHeight <= innerHeight + 1 && document.documentElement.scrollWidth <= innerWidth'), true, `${name}: nothing of it is cut off`);
  if (!shots) return;
  writeFileSync(join(shots, `${name}-page.png`), await (await pages.page('/export')).picture());
  writeFileSync(join(shots, `${name}-card.png`), await own.picture());
  writeFileSync(join(shots, `${name}.json`), readFileSync(join(directory, 'where.json')));
}
try {
  const { id } = await app.call('tabs', { action: 'new', url: `${site.url}/export` });
  await app.call('act', { page: id, kind: 'click', selector: '#look' });
  await app.call('tabs', { action: 'active', page: id });
  const page = await pages.page('/export'), click = (selector: string) => page.run(`document.querySelector('${selector}').click()`);
  await page.run('document.getElementById("note").focus()');
  // A person presses the button; no agent does anything.
  await click('#go0');
  const report = await named('report.xlsx');
  const first = await card(/report\.xlsx saved/);
  assert.deepEqual(await buttons(first), ['Show in folder', 'Save as…']);
  assert.doesNotMatch(await first.run<string>('document.documentElement.outerHTML'), /downloads[\\/]/, 'the card knows no path');
  assert.equal(await page.run('document.activeElement.id'), 'note', 'whoever types goes on typing');
  await placed('en');
  await press(first, 'folder');
  await gone('its folder was opened');
  assert.deepEqual(log(), [{ folder: report.path }]);
  console.log('a file a person exports in a tab an agent has used is named, one press from its folder');

  await click('#go0');
  writeFileSync(join(directory, 'cancel'), '');
  const second = await card(/report\.xlsx saved/);
  await press(second, 'save');
  await until('the box', () => log().length === 2);
  assert.equal(basename(log()[1].box), 'report.xlsx');
  await sleep(300);
  assert.equal((await cards()).length, 1, 'cancelled: the card is still there');
  rmSync(join(directory, 'cancel'));
  await press(second, 'save');
  await gone('a copy was saved');
  const copy = join(directory, 'copy of report.xlsx');
  assert.equal(readFileSync(copy, 'utf8'), 'report.xlsx');
  if (process.platform === 'win32') assert.match(readFileSync(`${copy}:Zone.Identifier`, 'utf8'), /ZoneId=3/, 'the copy keeps the mark of the web');
  assert.equal((await list()).filter(item => item.name === 'report.xlsx' && existsSync(item.path)).length, 2, 'the ones in the list stay');

  // It goes by itself, but not from under the pointer.
  await click('#go0');
  const third = await card(/report\.xlsx saved/), from = Date.now();
  await third.move(60, 30);
  await sleep(9500);
  assert.equal((await cards()).length, 1, 'the pointer holds it');
  await third.run('document.getElementById("card").dispatchEvent(new PointerEvent("pointerleave"))');
  await gone('its time is over');
  assert.ok(Date.now() - from < 22_000);
  console.log('"Save as" makes a copy, and the card goes after some seconds unless the pointer is on it');

  // What did not pass the scan stays closed; the list says why.
  await click('#go1');
  const bad = await named('bad.csv'), closed = await card(/bad\.csv did not pass the security scan/);
  assert.deepEqual(await buttons(closed), ['Downloads']);
  await press(closed, 'list');
  const list_ = await pages.page(`/home#/downloads?open=${bad.id}`), rowIds = () => list_.run<string[]>('[...document.querySelectorAll(".wl-table [data-row]")].map(row => row.dataset.row).sort()');
  await until('the file in the list', () => list_.run('document.querySelector(".wl-pane h2")?.textContent === "bad.csv"'));
  assert.deepEqual(await list_.run('[...document.querySelectorAll(".wl-pane .wl-acts button")].map(button => button.textContent)'), ['Delete']);
  assert.deepEqual(await rowIds(), (await list()).map(item => item.id).sort(), 'the same files as the tool and the command line list');
  await list_.run(`document.querySelector('[data-act-of="${report.id}"]').click()`);
  await until('the folder, from the console', () => log().at(-1)?.folder === report.path);
  console.log('a quarantined file is named and stays closed; the console has the same list and opens the folder');

  // Now the console is in front: what an agent fetches in the other tab is not announced, and is in the list at once.
  await gone('before the agent works');
  await app.call('act', { page: id, kind: 'click', selector: '#go2' });
  const quiet = await named(LONG);
  await sleep(2500);
  assert.deepEqual([quiet.status, (await cards()).length], ['saved', 0], 'nothing is said of it');
  await until('it in the open list', async () => (await rowIds()).includes(quiet.id));
  console.log('a file an agent fetches in a tab nobody looks at says nothing');

  // A slow one is said to be on its way; several come together; in every language of the window.
  await app.call('tabs', { action: 'active', page: id });
  await click('#slow');
  await card(/slow-export\.csv is arriving/);
  await placed('arriving');
  await card(/slow-export\.csv saved/);
  for (const [language, words] of [['zh-CN', /part 4\.csv 已保存/], ['de', /part 4\.csv gespeichert/]] as const) {
    assert.equal((await fetch(`${app.base}/api/settings`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-waymark-local-settings': 'console' }, body: JSON.stringify({ uiLanguage: language }) })).status, 200);
    await gone(language, 20_000);
    await click('#go2');
    const alone = await card(/pdf\.exe/);
    assert.match(await said(alone), /….*\.pdf\.exe/, 'a long name keeps its end');
    await placed(`long-${language}`);
    await alone.run('setTimeout(() => document.getElementById("shut").click())');
    await gone('shut');
    await click('#three');
    const several = await card(words);
    assert.deepEqual(await several.run('[document.querySelectorAll(".row").length, !document.getElementById("more").hidden]'), [3, true]);
    await placed(`several-${language}`);
  }
  console.log('SAVED FILES ELECTRON E2E PASS');
} catch (error) { console.error(error); console.error(log().slice(-5), app.log().slice(-3000)); process.exitCode = 1; }
finally { site.close(); await app.stop(); removeDir(directory); }
