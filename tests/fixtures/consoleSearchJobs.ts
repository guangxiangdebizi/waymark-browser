import assert from 'node:assert/strict';
import type { Browser, Page } from 'playwright-core';
import type { Stage } from './consoleSettingsJobs.js';

const rows = (page: Page) => page.locator('.fd-row');
const names = (page: Page, kind: string) => page.locator(`.fd-kind[data-kind="${kind}"] .fd-name`).allInnerTexts();
const chosen = (page: Page) => page.locator('.fd-row[aria-selected=true] .fd-name').innerText();
const settled = async (page: Page) => { await page.locator('.fd-kind[data-kind=acts]').first().waitFor(); await page.waitForTimeout(250); };

export function searchJobs({ open, fits, say, out }: Stage): Record<string, (browser: Browser) => Promise<string | void>> {
  const jobs: Record<string, (browser: Browser) => Promise<string | void>> = {};
  jobs['search: the keyboard alone, from a word to the thing, within 100 ms of a key'] = async browser => {
    const { page, context, where } = await open(browser, 'desktop', 4, 'schedules');
    await page.locator('.wl-search input').focus();
    await page.keyboard.press('Control+K');
    await settled(page);
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('role')), 'combobox');
    // Each letter is timed from the event to the frame that shows its results, with the server's answers included.
    const slow = await page.evaluate(async () => {
      const box = document.querySelector<HTMLInputElement>('.fd input')!, took: [string, number][] = [];
      for (const word of ['order export from the shop 10', 'service 13', 'idle movement', 'e', 'competitor prices 3', 'xiaohongshu', '每日视频']) for (let end = 1; end <= word.length; end++) {
        const from = performance.now();
        box.value = word.slice(0, end);
        box.dispatchEvent(new InputEvent('input', { bubbles: true }));
        await new Promise(done => requestAnimationFrame(() => setTimeout(done)));
        took.push([box.value, performance.now() - from]);
      }
      return took.sort((a, b) => b[1] - a[1])[0];
    });
    say(where, slow[1] < 100, `"${slow[0]}" took ${slow[1].toFixed(0)} ms`);
    await page.locator('.fd input').fill('service 13');
    assert.equal(await chosen(page), 'Service 13', 'the exact name comes first');
    const box = page.locator('.fd input');
    assert.equal(await box.getAttribute('aria-activedescendant'), await page.locator('.fd-row[aria-selected=true]').getAttribute('id'));
    await page.keyboard.press('Enter');
    await page.locator('.wl-pane h2', { hasText: 'Service 13' }).waitFor();
    assert.match(page.url(), /#\/network\?open=acct-13$/);
    assert.equal(await page.locator('.fd').isVisible(), false);
    // Up and down go round, and Escape gives the focus back without closing what is below.
    await page.locator('.wl-pane [data-do=open]').focus();
    await page.keyboard.press('Control+K');
    await page.keyboard.type('order export');
    // What the server finds is added below; the last row is the last one only when all of it is there.
    for (let had = -1, now = await rows(page).count(); now !== had; now = await rows(page).count()) { had = now; await page.waitForTimeout(300); }
    const first = await chosen(page);
    await page.keyboard.press('ArrowDown');
    assert.notEqual(await page.locator('.fd-row[aria-selected=true]').getAttribute('data-key'), await rows(page).first().getAttribute('data-key'));
    await page.keyboard.press('ArrowUp');
    assert.equal(await chosen(page), first);
    await page.keyboard.press('ArrowUp');
    assert.equal(await page.locator('.fd-row[aria-selected=true]').getAttribute('data-key'), await rows(page).last().getAttribute('data-key'));
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement).dataset.do), 'open');
    assert.equal(await page.locator('.wl-pane').isVisible(), true);
    await context.close();
    return `search: the slowest key took ${slow[1].toFixed(0)} ms ("${slow[0]}")`;
  };

  jobs['search: every kind, five of each, the best first'] = async browser => {
    const { page, context } = await open(browser, 'desktop', 4, 'home');
    await page.locator('#nav .find').click();
    await settled(page);
    await page.locator('.fd input').fill('shop');
    await page.waitForTimeout(100);
    assert.deepEqual(await names(page, 'network'), ['Shop 5', 'Shop 10', 'Shop 15', 'Shop 20', 'Shop 25']);
    for (const kind of ['schedules', 'tabs', 'history', 'sign-ins']) { const found = await names(page, kind); assert.ok(found.length > 0 && found.length <= 5, `${kind}: ${found}`); }
    const about = async (word: string) => { await page.locator('.fd input').fill(word); await page.waitForTimeout(80); };
    await about('jp node 34');
    assert.equal(await chosen(page), 'JP node 34');
    await about('insights');
    assert.equal(await chosen(page), 'Insights');
    // A setting is found by what it does, and opened at its place.
    await about('idle movement');
    assert.ok((await names(page, 'settings')).includes('Ambient pointer'), String(await names(page, 'settings')));
    await page.locator('.fd-row', { hasText: 'Ambient pointer' }).click();
    await page.locator('[data-setting=ambient-mouse].set-found').waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'ambient-mouse');
    await page.keyboard.press('Control+K');
    await about('zzz');
    assert.match(await page.locator('.fd-none').innerText(), /Nothing/);
    await context.close();
  };

  jobs['search: acts without a page of their own'] = async browser => {
    const { page, context, served } = await open(browser, 'desktop', 1, 'home');
    const act = async (word: string) => { await page.keyboard.press('Control+K'); await page.keyboard.type(word); await page.waitForTimeout(80); await page.keyboard.press('Enter'); };
    await act('new account');
    await page.locator('#profile-create-form').waitFor();
    // With a question open the search stays away.
    await page.keyboard.press('Control+K');
    assert.equal(await page.locator('.fd:visible').count(), 0);
    await page.keyboard.press('Escape');
    await act('new schedule');
    await page.locator('.sc-form [name=name]').waitFor();
    // Asked for again where the page is there already.
    await page.locator('[data-sc=cancel]').click();
    await act('new schedule');
    await page.locator('.sc-form [name=name]').waitFor();
    await page.locator('[data-sc=cancel]').click();
    served.answers.set('POST control', body => ({ ok: true, ...(body as object) }));
    await act('pause all');
    await page.locator('#toast', { hasText: 'blocked' }).waitFor();
    assert.deepEqual(served.sent.at(-1), { method: 'POST', path: 'control', body: { paused: true } });
    await act('resume');
    await page.locator('#toast', { hasText: 'resumed' }).waitFor();
    served.answers.set('POST windows', () => ({ complete: true, arranged: 3 }));
    await act('arrange windows cascade');
    await page.waitForTimeout(150);
    assert.deepEqual(served.sent.at(-1)?.body, { action: 'arrange', layout: 'cascade' });
    await context.close();
  };

  jobs['search: with nothing typed, the last five things, on this computer'] = async browser => {
    const { page, context } = await open(browser, 'desktop', 4, 'schedules');
    for (const id of ['plan0', 'plan1', 'plan2']) { await page.locator(`.wl-table [data-open="${id}"]`).click(); await page.locator('.wl-pane h2').waitFor(); }
    await page.goto('http://waymark.test/home#/tabs?open=3');
    await page.locator('.wl-pane h2').waitFor();
    await page.goto('http://waymark.test/home#/history/done6');
    await page.locator('.detail-head').waitFor();
    await page.keyboard.press('Control+K');
    await settled(page);
    const last = await names(page, 'last');
    assert.deepEqual([last.length, last[4], last[3], last[2]], [5, 'Creator metrics, every channel on the list 1', 'Order export from the shop 2', 'Competitor prices 3'], String(last));
    assert.equal(last[0], 'Sign-in check of all accounts 7');
    await page.keyboard.type('service 13');
    await page.keyboard.press('Enter');
    await page.locator('.wl-pane h2', { hasText: 'Service 13' }).waitFor();
    await page.reload();
    await page.locator('.wl-pane h2').waitFor();
    await page.keyboard.press('Control+K');
    await settled(page);
    const now = await names(page, 'last');
    assert.deepEqual([now.length, now[0], now.includes('Creator metrics, every channel on the list 1')], [5, 'Service 13', false]);
    await rows(page).nth(1).click();
    await page.locator('.wl-pane h2', { hasText: 'Sign-in check of all accounts 7' }).waitFor();
    await context.close();
  };

  for (const form of ['desktop', 'phone'] as const) jobs[`search: reopening ignores stale lists on ${form}`] = async browser => {
    const { page, context } = await open(browser, form, 1, 'home');
    // Complete the first list load after the next opening has already shown newer rows.
    await page.evaluate(`window.pending = [];
      const kind = { route: 'tabs', title: 'Tabs', columns: [], name: row => row.label, text: () => '' };
      WaymarkList.findable.splice(0, WaymarkList.findable.length, {
        route: 'tabs', icon: 'tabs', daily: true,
        load: () => new Promise(done => pending.push(label => done({ kind, rows: [{ id: label, label }] })))
      });`);
    const openSearch = () => form === 'desktop' ? page.keyboard.press('Control+K') : page.locator('.hm-find').click();
    await openSearch();
    await page.locator('.fd [data-shut]').click();
    await openSearch();
    await page.locator('.fd input').fill('Fixture');
    await page.evaluate("pending[1]('Fixture new')");
    assert.equal(await chosen(page), 'Fixture new');
    await page.evaluate("pending[0]('Fixture old')");
    assert.equal(await chosen(page), 'Fixture new');
    await context.close();
  };

  jobs['search: older tasks come from the server, below, without moving anything'] = async browser => {
    const { page, context, served } = await open(browser, 'desktop', 4, 'home');
    void served;
    await page.keyboard.press('Control+K');
    await settled(page);
    let let_go: () => void = () => undefined;
    const held = new Promise<void>(done => { let_go = done; });
    await page.route('**/api/tasks?*q=*', async route => { await held; await route.fallback(); });
    await page.locator('.fd input').fill('19');
    await page.waitForTimeout(400);
    await page.keyboard.press('ArrowDown');
    const before = await rows(page).evaluateAll(all => all.map(el => [(el as HTMLElement).dataset.key, Math.round(el.getBoundingClientRect().top)])), marked = await chosen(page);
    let_go();
    await page.locator('.fd-kind[data-kind=history-more]').waitFor();
    const after = await rows(page).evaluateAll(all => all.map(el => [(el as HTMLElement).dataset.key, Math.round(el.getBoundingClientRect().top)]));
    assert.deepEqual(after.slice(0, before.length), before);
    assert.equal(await chosen(page), marked);
    await page.locator('.fd-kind[data-kind=history-more] .fd-row').first().click();
    await page.waitForURL(/#\/history\/\w+$/);
    await page.locator('.detail-head').waitFor();
    await context.close();
  };

  jobs['search: Ctrl+K in a web page is that page\'s'] = async browser => {
    const { page, context } = await open(browser, 'desktop', 1, 'home');
    const site = await page.context().newPage();
    await site.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<input><p id="heard"></p><script>addEventListener("keydown",e=>{if(e.key.toLowerCase()==="k")heard.textContent+=`${e.ctrlKey} ${e.defaultPrevented};`})</script>' }));
    await site.goto('http://a-site.test/');
    await site.locator('input').focus();
    await site.keyboard.press('Control+K');
    assert.equal(await site.locator('#heard').innerText(), 'true false;');
    assert.equal(await page.locator('.fd:visible').count(), 0, 'and the console did not hear of it');
    await context.close();
  };

  for (const [form, language, theme] of [['desktop', 'zh-CN', 'dark'], ['desktop', 'de', 'light'], ['phone', 'zh-CN', 'light'], ['phone', 'de', 'dark']] as const) {
    jobs[`search ${form} ${language} ${theme}: opened, read, fits`] = async browser => {
      const { page, context, where } = await open(browser, form, 4, 'home', language, load => { load.theme = theme; });
      if (form === 'phone') {
        await page.locator('.hm-find').click();
        await page.locator('.fd [data-shut]').click();
        await page.locator('#nav-more').click();
        await page.locator('.menu button').first().click();
      } else await page.locator('.find').click();
      await settled(page);
      await fits({ page, where: where.replace('home', 'search nothing') }, 'search', form, 4);
      await page.locator('.fd input').fill(language === 'de' ? 'shop' : 'order');
      await page.waitForTimeout(500);
      await fits({ page, where: where.replace('home', 'search') }, 'search', form, 4);
      await context.close();
    };
  }
  void out;
  return jobs;
}
