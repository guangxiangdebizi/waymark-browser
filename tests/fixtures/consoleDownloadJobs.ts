import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright-core';
import type { Stage } from './consoleSettingsJobs.js';

const rows = (page: Page) => page.locator('.wl-table [data-row]');
const acts = (page: Page) => page.locator('.wl-pane .wl-acts button').evaluateAll(all => all.map(node => (node as HTMLElement).dataset.do));

/** The list of downloads (#292): found by a word, handled at the computer and on a phone, several deleted, and what stays closed. */
export function downloadJobs({ open, fits, out }: Stage): Record<string, (browser: Browser) => Promise<string | void>> {
  const jobs: Record<string, (browser: Browser) => Promise<string | void>> = {};
  for (const form of ['desktop', 'phone'] as const) for (const language of ['en', 'zh-CN', 'de']) jobs[`downloads ${form} ${language}: found by a word, to its folder or to this device, and deleted after a question`] = async browser => {
    const { page, context, served, load, where } = await open(browser, form, 1, 'downloads', language), shot = (name: string) => page.screenshot({ path: join(out, `downloads-${name}-${form}-${language}.png`) });
    await page.route('**/api/downloads/*/file', route => route.fulfill({ headers: { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="invoice.pdf"' }, body: 'pdf' }));
    await page.locator('.wl-search input').fill('invoice 1042.pdf');
    assert.equal(await rows(page).count(), 1);
    // What a row offers by itself: at the computer its folder, on a phone the file.
    const save = async (press: () => Promise<void>) => { const coming = page.waitForEvent('download'); await press(); return new URL((await coming).url()).pathname; };
    const inRow = () => page.locator('.wl-table [data-act-of]').click();
    if (form === 'desktop') {
      await inRow();
      await page.waitForFunction(() => !(document.querySelector('#toast') as HTMLElement).hidden);
      assert.deepEqual(served.sent.at(-1)?.path, 'downloads/file1/folder');
    } else assert.equal(await save(inRow), '/api/downloads/file1/file');
    await page.locator('.wl-table [data-open]').click();
    await page.locator('.wl-pane h2', { hasText: 'invoice 1042.pdf' }).waitFor();
    assert.deepEqual(await acts(page), form === 'desktop' ? ['folder', 'save', 'remove'] : ['save', 'remove']);
    assert.equal(await save(() => page.locator('.wl-pane [data-do=save]').click()), '/api/downloads/file1/file');
    await page.waitForFunction(() => (document.querySelector('#toast') as HTMLElement).hidden);
    await shot('pane');
    await fits({ page, where: `${where} pane` }, 'pane', form, 1);
    await page.locator('.wl-pane [data-do=remove]').click();
    await page.locator('.dialog .danger').waitFor();
    assert.equal(served.sent.filter(({ path }) => path.endsWith('/remove')).length, 0, 'nothing goes before the answer');
    await shot('question');
    served.answers.set('POST downloads/file1/remove', () => { load.downloads.splice(load.downloads.findIndex(({ id }) => id === 'file1'), 1); return { deleted: 'file1' }; });
    await page.locator('.dialog .danger').click();
    await page.locator('.wl-pane').waitFor({ state: 'hidden' });
    assert.equal(await rows(page).count(), 0);

    // Closed, unfinished and still coming: none of them is handed out, and each says why.
    for (const [id, offered] of [['file5', ['remove']], ['file3', ['remove']], ['file0', ['stop']]] as const) {
      await page.goto(`http://waymark.test/home#/downloads?open=${id}`);
      await page.waitForFunction(of => (document.querySelector('.wl-pane') as HTMLElement).dataset.of === of, id);
      assert.deepEqual(await acts(page), offered, id);
      assert.equal(await page.locator(`.wl-table [data-act-of="${id}"]`).count(), 0, `${id} has nothing in its row`);
      await shot(id);
    }
    await context.close();
  };
  for (const form of ['desktop', 'phone'] as const) jobs[`downloads ${form}: several deleted with one question, and one that is still coming cannot be chosen`] = async browser => {
    const { page, context, served, load } = await open(browser, form, 4, 'downloads', form === 'phone' ? 'zh-CN' : 'en');
    if (form === 'phone') await page.locator('.wl-choose').tap();
    assert.equal(await page.locator('[data-pick=file0]').count(), 0);
    for (const id of ['file1', 'file2', 'file4']) await page.locator(form === 'phone' ? `[data-row=${id}]` : `[data-pick=${id}]`).click();
    served.bulk.keeps.set('file2', 'arriving');
    await page.locator('[data-bulk="act:remove"]').click();
    await page.locator('.dialog .danger').waitFor();
    assert.match(await page.locator('.dialog').innerText(), form === 'phone' ? /删除 3 个文件/ : /Delete 3 files/);
    await page.screenshot({ path: join(out, `downloads-several-${form}.png`) });
    await page.locator('.dialog .danger').click();
    await page.locator('.wl-result dl').waitFor();
    assert.match(await page.locator('.wl-result').innerText(), form === 'phone' ? /删除了 2 个 · 1 个没动[^]*还在接收/ : /Deleted: 2 · 1 left[^]*Still arriving/);
    assert.equal(await page.locator('.wl-result [data-bulk=undo]').count(), 0, 'gone is gone');
    assert.equal(load.downloads.some(({ id }) => id === 'file1' || id === 'file4'), false);
    await page.locator('.wl-table [data-row=file1]').waitFor({ state: 'detached' });
    await context.close();
  };
  jobs['downloads: a Waymark without a window, a file that was moved away, somebody with limited rights, and none at all'] = async browser => {
    const { page, context, served, load } = await open(browser, 'desktop', 1, 'downloads', 'en');
    await page.route('**/api/downloads/file1/folder', route => route.fulfill({ status: 404, json: { error: 'invoice 1042.pdf is not where Waymark put it.', reason: 'gone' } }));
    await page.locator('[data-act-of=file1]').click();
    await page.locator('#toast', { hasText: 'no longer where Waymark put it' }).waitFor();
    // What tasks are called is not for everybody: then the list goes without.
    served.answers.set('GET downloads', () => ({ folder: false, files: load.downloads.slice(0, 5), tasks: [] }));
    await page.reload();
    await page.locator('[data-open=file1]').click();
    assert.deepEqual(await acts(page), ['save', 'remove']);
    assert.doesNotMatch(await page.locator('.wl').innerText(), /Competitor prices/);
    served.answers.set('GET downloads', () => ({ folder: true, files: [], tasks: [] }));
    await page.goto('http://waymark.test/home#/tabs');
    await page.goto('http://waymark.test/home#/downloads');
    await page.locator('.dl .empty').waitFor();
    await page.screenshot({ path: join(out, 'downloads-empty.png') });
    await context.close();
  };
  jobs['downloads: the search over everything finds a file by its name'] = async browser => {
    const { page, context } = await open(browser, 'desktop', 4, 'home');
    await page.keyboard.press('Control+K');
    await page.locator('.fd-kind[data-kind=acts]').first().waitFor();
    await page.locator('.fd input').fill('invoice 1042.pdf');
    await page.locator('.fd-kind[data-kind=downloads] .fd-name').first().waitFor();
    await page.keyboard.press('Enter');
    await page.locator('.wl-pane h2', { hasText: 'invoice 1042.pdf' }).waitFor();
    assert.match(page.url(), /#\/downloads\?open=file1$/);
    await context.close();
  };
  return jobs;
}
