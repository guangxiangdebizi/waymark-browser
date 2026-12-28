import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from 'playwright-core';
import { servePages, sleep, startElectronApp, until, type LedgerEvent } from './fixtures/electronApp.js';
import { removeDir } from './fixtures/removeDir.js';

// Issue #161 in the real app: no native box for any page dialog, agents hear of the dialogs on their tabs, and a person
// at their own tab still answers them. prompt() is not here: Electron's renderer throws before any dialog exists, with or
// without Waymark; tests/issue_161_regression.test.ts covers it for the other engines. LOOP_SECONDS=300 repeats the first part for as long as the issue asks.
const LOOP_SECONDS = Number(process.env.LOOP_SECONDS ?? 10);
const pages = {
  '/loop': `<title>Loop</title><script>window.seen = []; let n = 0;
    const ask = () => { window.seen.push([++n, confirm('Profile check failed ' + n)]); setTimeout(ask, 1000); }; setTimeout(ask, 300);</script>`,
  '/buttons': `<title>Buttons</title><button onclick="document.title = 'confirm ' + confirm('Delete the report?')">Delete</button>
    <button onclick="alert('Saved'); document.title = 'alerted'">Save</button>`,
  '/editor': `<title>Editor</title><textarea id="t"></textarea><button>Focus</button><a id="away" href="/next">Next</a>
    <script>addEventListener('beforeunload', event => { event.preventDefault(); event.returnValue = 'x'; });</script>`,
  '/next': '<title>Next</title><p>Next page</p>'
};
const directory = mkdtempSync(join(tmpdir(), 'waymark-boxes-'));
const boxes = () => JSON.parse(readFileSync(join(directory, 'boxes.json'), 'utf8')) as { opened: number; open: number };
const fixture = await servePages(pages);
const app = await startElectronApp({ main: 'tests/fixtures/native-boxes-main.mjs', env: { WAYMARK_TEST_BOXES: join(directory, 'boxes.json') } });
const dialogsOf = (pageId: number) => app.ledger((e: LedgerEvent) => e.action === 'page.dialog' && e.pageId === pageId);
const refOf = (snapshot: any, name: string) => (Object.values(snapshot.refs) as Array<{ ref: string; name: string }>).find(item => item.name === name)!.ref;

async function agentTabs() {
  const tabs: number[] = [];
  for (let i = 0; i < 3; i++) tabs.push((await app.call('tabs', { action: 'new', url: `${fixture.url}/loop` })).id);
  await sleep(LOOP_SECONDS * 1000);
  assert.deepEqual(boxes(), { opened: 0, open: 0 }, 'native message boxes');
  for (const id of tabs) {
    const reply = await Promise.race([app.call('evaluate', { page: id, expression: 'JSON.stringify(window.seen)' }), sleep(5000)]);
    assert.ok(reply, `tab ${id} no longer answers`);
    const seen = JSON.parse(reply.result) as Array<[number, boolean]>;
    assert.ok(seen.length >= LOOP_SECONDS * 0.5, `tab ${id} went on after its dialogs: ${seen.length}`);
    assert.ok(seen.every(([, answer]) => answer === false), 'a question nobody was asked is declined');
    await sleep(1000); // the ledger is written in batches
    const events = app.ledgerFile(e => e.action === 'page.dialog' && e.pageId === id).filter(e => seen.some(([n]) => e.detail!.message === `Profile check failed ${n}`));
    assert.deepEqual(events.map(e => e.detail!.message), seen.map(([n]) => `Profile check failed ${n}`), 'each dialog is in the ledger once');
    assert.deepEqual([events[0].detail!.type, events[0].detail!.answer, events[0].detail!.by], ['confirm', 'dismissed', 'policy']);
    await app.call('tabs', { action: 'close', page: id });
  }
  console.log(`3 tabs, ${LOOP_SECONDS} s of confirm(): no native box, every tab answers, each dialog in the ledger once`);
}

async function agentHears() {
  const tab = await app.call('tabs', { action: 'new', url: `${fixture.url}/buttons` });
  const snapshot = await app.call('snapshot', { page: tab.id });
  const { ok, value } = await app.tryCall('act', { page: tab.id, kind: 'click', ref: refOf(snapshot, 'Delete') });
  assert.deepEqual([ok, value.code, value.dialog], [false, 'UNEXPECTED_DIALOG', { type: 'confirm', message: 'Delete the report?', answer: 'dismissed' }]);
  assert.equal((await app.call('snapshot', { page: tab.id })).dialogs, undefined, 'told once');
  await app.call('evaluate', { page: tab.id, expression: `setTimeout(() => { alert('Session expires soon'); confirm('Stay signed in?'); }, 100)` });
  await until('both dialogs', async () => (await dialogsOf(tab.id)).length === 3);
  const later = await app.call('snapshot', { page: tab.id });
  assert.deepEqual(later.dialogs.map((d: any) => [d.type, d.message, d.answer]), [['alert', 'Session expires soon', 'accepted'], ['confirm', 'Stay signed in?', 'dismissed']]);

  const editor = await app.call('tabs', { action: 'new', url: `${fixture.url}/editor` });
  const field = await app.call('snapshot', { page: editor.id });
  await app.call('act', { page: editor.id, kind: 'click', ref: refOf(field, 'Focus') });
  const left = await app.call('navigate', { page: editor.id, action: 'url', url: `${fixture.url}/next` });
  assert.equal(left.title, 'Next', 'a page that asks before leaving does not stop the agent');
  assert.deepEqual((await dialogsOf(editor.id)).map(e => [e.detail!.type, e.detail!.answer]), [['beforeunload', 'accepted']]);
  assert.equal(boxes().opened, 0);
  console.log('the agent is told in act and snapshot results, and can leave a page that asks');
}

async function personAnswers() {
  const shell = await app.shell();
  const open = async (path: string): Promise<{ page: Page; shellId: number; pageId: number }> => {
    const shellId = await shell.evaluate((url: string) => (window as any).agentShell.newTab(url), `${fixture.url}${path}`);
    const page = await app.page(url => url === `${fixture.url}${path}`);
    const { id: pageId } = (await until('the tab', async () => (await app.call('tabs', { action: 'list' })).user.find((t: any) => t.url === `${fixture.url}${path}`)));
    return { page, shellId, pageId };
  };
  const prompt = () => app.page(url => url.includes('page-dialog.html'));
  const gone = () => until('the prompt to go', async () => !(await app.devtools()).contexts().flatMap(c => c.pages()).some(p => p.url().includes('page-dialog.html')));
  const title = (page: Page, wanted: string) => until(`title ${wanted}`, async () => await page.title().catch(() => '') === wanted);
  /** The click only returns once the dialog it opens is answered. */
  const press = (page: Page, name: string) => { void page.getByRole('button', { name }).click().catch(() => undefined); };

  const own = await open('/buttons?own');
  press(own.page, 'Delete');
  let ask = await prompt();
  await ask.getByText('Delete the report?').waitFor();
  const refused = await app.tryCall('snapshot', { page: own.pageId });
  assert.equal(refused.value.code, 'HUMAN_TAKEOVER', 'an agent does not answer for the person');
  await ask.getByRole('button', { name: 'OK' }).click();
  await title(own.page, 'confirm true');
  await gone();

  press(own.page, 'Delete');
  ask = await prompt();
  await ask.getByRole('button', { name: 'Cancel' }).click();
  await title(own.page, 'confirm false');
  await gone();
  const events = await dialogsOf(own.pageId);
  assert.deepEqual(events.map(e => [e.detail!.type, e.detail!.answer, e.detail!.by]), [['confirm', 'accepted', 'user'], ['confirm', 'dismissed', 'user']]);

  // Leaving the tab takes its prompt down and lets the page go on; the window stays usable meanwhile.
  press(own.page, 'Save');
  await prompt();
  const editor = await open('/editor?own');
  await title(own.page, 'alerted');
  await gone();

  await editor.page.locator('#t').click();
  await shell.evaluate(([id, url]: any) => (window as any).agentShell.navigate(id, url), [editor.shellId, `${fixture.url}/next`] as any);
  await (await prompt()).getByRole('button', { name: 'Stay' }).click();
  await gone();
  assert.equal(await editor.page.title(), 'Editor');
  await shell.evaluate(([id, url]: any) => (window as any).agentShell.navigate(id, url), [editor.shellId, `${fixture.url}/next`] as any);
  await (await prompt()).getByRole('button', { name: 'Leave' }).click();
  await title(editor.page, 'Next');

  // A link in the page: Electron does not say where it leads, so leaving is allowed once and the person clicks again.
  const linked = await open('/editor?link');
  const follow = () => { void linked.page.locator('#away').click({ noWaitAfter: true }).catch(() => undefined); };
  await linked.page.locator('#t').click();
  follow();
  await (await prompt()).getByRole('button', { name: 'Allow leaving' }).click();
  await gone();
  assert.equal((await app.call('snapshot', { page: linked.pageId })).title, 'Editor', 'the tab can still be read');
  follow();
  await title(linked.page, 'Next');
  assert.equal(boxes().opened, 0);
  console.log('a person answers confirm() and the question before leaving on their own tab');
}

try {
  await agentTabs();
  await agentHears();
  await personAnswers();
  console.log('PAGE DIALOGS E2E PASS');
} catch (error) { console.error(app.log().slice(-2000)); throw error; }
finally {
  await app.stop();
  fixture.server.closeAllConnections();
  fixture.server.close();
  removeDir(directory);
}
