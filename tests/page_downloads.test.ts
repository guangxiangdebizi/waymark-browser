import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { runAs, type Actor } from '../src/audit/Actor.js';
import type { DownloadNotice } from '../src/browser/session/PageDownloads.js';
import { downloadSite, FILES, WAYS, type DownloadSite, type Way } from './fixtures/downloadSite.js';
import { perceptionHarness, type PerceptionHarness } from './fixtures/perception.js';

// Files a page saves by itself used to end under a number in a temporary folder that went away with the browser, and the
// click said "sent". Each has to be in Waymark's list, and the reply, or the next one on the tab, has to say so.
const agent = { agent: 'codex', source: 'declared', transport: 'mcp-http', session: 'files' } as Actor;
const SLOW_MS = 2600;
let h: PerceptionHarness, site: DownloadSite, limits: { maxBytes?: number; scanCommand?: string[] };
before(async () => {
  site = await downloadSite(SLOW_MS, {
    '/late': `<button id="go" onclick="setTimeout(() => { const a = document.createElement('a'); a.href = window.URL.createObjectURL(new Blob(['late.csv'])); a.download = 'late.csv'; a.click(); }, 700)">go</button>`,
    '/slow': '<a id="go" href="/file/slow.csv">go</a>', '/big': '<a id="go" href="/file/big.csv">go</a>',
    '/by-itself': `<title>Thanks</title><body>Your file is on its way.<script>const f = document.createElement('iframe'); f.src = '/file/itself.csv'; document.body.append(f);</script></body>`
  });
  h = await perceptionHarness({}, config => {
    config.capabilities.pacing = 'action.pacing.off';
    config.downloads = { directory: join(config.audit.directory, '..', 'downloads') };
    limits = config.downloads;
  });
});
after(async () => { await h.close(); site.close(); });

const open = async (url: string) => ({ id: (await h.runtime.tabs('new', undefined, url) as { id: number }).id });
type Reply = { ok?: boolean; outcome?: string; opened?: unknown; downloads?: DownloadNotice[] };
const click = (id: number) => runAs(agent, () => h.runtime.act({ page: id, kind: 'click', selector: '#go' })) as Promise<Reply>;
const until = async <T>(look: () => T | undefined | false | Promise<T | undefined | false>, ms = 8000): Promise<T> => {
  for (const end = Date.now() + ms; ; await new Promise(resolve => setTimeout(resolve, 50))) {
    const found = await look();
    if (found) return found;
    if (Date.now() > end) throw new Error('it never came');
  }
};
/** What the replies on a tab tell, from the click on until every file has its end. */
async function told(id: number, first: Reply, count: number): Promise<DownloadNotice[]> {
  const all = [...first.downloads ?? []];
  await until(async () => {
    if (all.filter(item => item.status !== 'running').length >= count) return true;
    all.push(...(await runAs(agent, () => h.runtime.snapshot(id)) as unknown as Reply).downloads ?? []);
    return false;
  });
  return all;
}

for (const way of Object.keys(WAYS) as Way[]) test(`a file saved by the page is kept: ${way}`, async () => {
  const { id } = await open(site.pageOf(way)), tabs = h.runtime.pageCount();
  const reply = await click(id), notices = await told(id, reply, FILES[way].length);
  assert.deepEqual(notices.filter(item => item.status === 'saved').map(item => item.name).sort(), [...FILES[way]].sort());
  for (const { id: file, path, name } of notices.filter(item => item.status === 'saved')) {
    assert.equal(readFileSync(path!, 'utf8'), name);
    const record = (await h.runtime.listDownloads()).find(item => item.id === file)!;
    assert.equal(record.pageId, id);
    assert.equal(Buffer.from((await h.runtime.readDownload(file)).base64, 'base64').toString(), name);
  }
  if (reply.downloads) assert.equal(reply.outcome, 'observed', 'the file is a sign that the click did something');
  assert.equal(h.runtime.pageCount(), tabs, 'no empty tab stays behind');
  if (way === 'form that posts') assert.deepEqual(site.served.filter(item => item.path === '/file/posted.csv').map(item => [item.method, item.body]), [['POST', 'month=2026+12']], 'the form was sent once, as it was filled in');
});

test('a file that comes after the reply is told of in the next one, once', async () => {
  const { id } = await open(`${site.url}/late`);
  assert.equal((await click(id)).downloads, undefined);
  const record = await until(async () => (await h.runtime.listDownloads()).find(item => item.name === 'late.csv' && item.status === 'saved'));
  const { downloads } = await runAs(agent, () => h.runtime.read(id)) as unknown as Reply;
  assert.deepEqual(downloads?.map(item => [item.id, item.status]), [[record.id, 'saved']]);
  assert.equal((await runAs(agent, () => h.runtime.read(id)) as unknown as Reply).downloads, undefined);
});

test('a file that takes longer is in the list while it arrives, also when its tab is closed', async () => {
  const { id } = await open(`${site.url}/slow`), begun = Date.now(), reply = await click(id);
  assert.ok(Date.now() - begun < SLOW_MS + 1500, 'the click does not wait for all of it');
  const [notice] = reply.downloads!;
  assert.equal(notice.status, 'running');
  assert.equal((await h.runtime.listDownloads())[0].status, 'running');
  await assert.rejects(h.runtime.readDownload(notice.id), /still arriving/);
  await h.runtime.tabs('close', id);
  await until(async () => (await h.runtime.listDownloads()).find(item => item.id === notice.id && item.status === 'saved'));
});

test('one that is still arriving can be stopped', async () => {
  const { id } = await open(`${site.url}/slow`), { downloads } = await click(id);
  assert.deepEqual(await h.runtime.deleteDownload(downloads![0].id), { deleted: downloads![0].id });
  assert.ok(!(await h.runtime.listDownloads()).some(item => item.id === downloads![0].id));
});

test('the limit the owner has set holds, and the reply names it; without one there is none', async () => {
  const { id } = await open(`${site.url}/big`);
  limits.maxBytes = 1000;
  try {
    const [notice] = (await click(id)).downloads!;
    assert.equal(notice.status, 'not_saved');
    assert.match(notice.note!, /300000 bytes, more than the 1000-byte limit \(downloads\.maxBytes in the settings\)/);
    assert.equal((await h.runtime.listDownloads()).find(item => item.id === notice.id)?.note, notice.note);
    await assert.rejects(h.runtime.readDownload(notice.id), /was not saved/);
  } finally { delete limits.maxBytes; }
  assert.equal((await click(id)).downloads![0].bytes, 300_000);
});

test('the owner\'s scanner looks at these files as well', async () => {
  const scanner = join(h.dir, 'scan.cjs');
  writeFileSync(scanner, 'process.exit(1)');
  limits.scanCommand = [process.execPath, scanner, '{file}'];
  try {
    const { id } = await open(site.pageOf('blob in a temporary link')), [notice] = (await click(id)).downloads!;
    assert.equal(notice.status, 'quarantined');
    assert.equal(notice.path, undefined);
  } finally { delete limits.scanCommand; }
});

test('a page that saves a file while Waymark opens it, and an address that is a file: one record each', async () => {
  const of = async (name: string) => (await h.runtime.listDownloads()).filter(item => item.name === name);
  const opened = await h.runtime.tabs('new', undefined, `${site.url}/by-itself`) as { id: number; outcome?: string };
  assert.notEqual(opened.outcome, 'download');
  await until(async () => (await of('itself.csv'))[0]?.status === 'saved');
  assert.equal((await of('itself.csv'))[0].pageId, opened.id);
  const file = await h.runtime.tabs('new', undefined, `${site.url}/file/address.csv`) as { outcome?: string };
  assert.equal(file.outcome, 'download');
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal((await of('address.csv')).length, 1);
});

test('a step of a batch passes on what it heard, for a notice is given once', async () => {
  const { id } = await open(site.pageOf('link to an attachment'));
  const steps = [{ kind: 'click', selector: '#go' }, { kind: 'wait', ms: 600 }, { kind: 'click', selector: 'body' }] as never;
  const reply = await runAs(agent, () => h.runtime.batch({ page: id, steps })) as { steps: Reply[] };
  const names = reply.steps.flatMap(step => step.downloads ?? []).filter(item => item.status === 'saved').map(item => item.name);
  assert.deepEqual(names, FILES['link to an attachment'], JSON.stringify(reply.steps));
});

test('the ledger says what was saved and by whom, and never what is in it', async () => {
  const { id } = await open(site.pageOf('data address'));
  await click(id);
  await h.runtime.audit.flush();
  const ledger = readFileSync(join(h.runtime.audit.root, 'events.jsonl'), 'utf8'), lines = ledger.split('\n').filter(line => line.includes('"startedBy":"page"')).map(line => JSON.parse(line));
  const own = lines.findLast(event => event.pageId === id);
  assert.equal(own.actor.agent, 'codex');
  assert.equal(own.target.url, 'data:text/csv');
  assert.ok(!ledger.includes('text/csv,data.csv'));
});

test('a browser that is closed meanwhile leaves a line that says so', async () => {
  const { id } = await open(`${site.url}/slow`), { downloads } = await click(id);
  assert.equal(downloads![0].status, 'running');
  const own = join(h.runtime.downloads.directory, downloads![0].id, 'download.json');
  await h.runtime.close();
  await until(() => existsSync(own));
  assert.match(JSON.parse(readFileSync(own, 'utf8')).note, /cancelled, or its browser was closed/);
});
