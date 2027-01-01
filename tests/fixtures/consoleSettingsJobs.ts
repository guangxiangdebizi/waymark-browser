import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright-core';
import type { ConsoleLoad, Scale, Served } from './consoleLoad.js';

type Form = 'desktop' | 'middle' | 'phone';
export interface Stage {
  open(browser: Browser, form: Form, scale: Scale, hash: string, language?: string, change?: (load: ConsoleLoad) => void): Promise<{ page: Page; load: ConsoleLoad; served: Served; where: string; context: { close(): Promise<void> } }>;
  fits(it: { page: Page; where: string }, name: string, form: Form, scale: Scale): Promise<string>;
  say(where: string, ok: boolean, what: string): void;
  out: string;
}
interface Setting { id: string; group: string; was: string; name: string; text: string; href: string; slot?: string }

const registry = (page: Page) => page.evaluate(() => { const { GROUPS, SETTINGS } = (globalThis as any).WaymarkSettingsRegistry; return { groups: GROUPS.map(({ id }: any) => id) as string[], settings: SETTINGS.map(({ id, group, was, name, text, href, slot }: any) => ({ id, group, was, name, text, href, slot })) as Setting[] }; });
const go = async (page: Page, hash: string) => {
  await page.evaluate(to => { document.querySelector('.set-body')?.setAttribute('data-old', ''); location.hash = to; }, hash);
  await page.waitForFunction(() => document.querySelector('.set-body')?.childElementCount && !document.querySelector('.set-body .skeleton'));
  await page.waitForTimeout(120);
};
/** Every setting there is on the page, those behind a fold included, and those the page only leads to. */
const shown = (page: Page) => page.evaluate(() => ({ here: [...document.querySelectorAll<HTMLElement>('.set-body [data-setting]')].filter(el => el.childElementCount).map(el => el.dataset.setting!), linked: [...document.querySelectorAll<HTMLAnchorElement>('.set-gone a')].map(el => new URLSearchParams(el.hash.split('?')[1]).get('setting')!) }));

/** What the settings showed up to 0.36.0 (#239), by the section of its address: a list to check off, not read from the code. */
const BEFORE: Record<string, string[]> = {
  ai: ['notify-when-stuck', 'tidy-on-finish', 'tidy-on-idle', 'idle-end-minutes', 'suspend-idle', 'show-working', 'lock-input', 'safety-mode', 'own-tabs-only', 'modules-at-once', 'focus-policy', 'notify-channels', 'notify-events'],
  signins: ['signins-save', 'signins-use', 'signins-ask', 'signins-list'],
  appearance: ['theme', 'language', 'ui-preset', 'toolbar-actions', 'console-width', 'density', 'ui-modules', 'ui-behavior-enabled'],
  storage: ['history-days', 'space', 'thumbnail-policy', 'sync', 'stored'],
  plugins: ['ambient-mouse', 'agent-inactive-minutes', 'protected-sites', 'slot-pointer', 'slot-keyboard', 'slot-pacing', 'slot-idle', 'slot-ocr', 'slot-clipboard'],
  help: ['guide', 'diagnostics', 'settings-file', 'keys'],
  capabilities: ['slot-scroll', 'slot-discriminator-content', 'slot-discriminator-risk', 'slot-policy-browser', 'slot-policy-safety', 'slot-policy-input', 'slot-session-cadence', 'slot-notifier', 'slot-sync-storage', 'plaza-cards']
};

export function settingsJobs({ open, fits, say, out }: Stage): Record<string, (browser: Browser) => Promise<string | void>> {
  const jobs: Record<string, (browser: Browser) => Promise<string | void>> = {};
  for (const [form, language, theme, density] of [['desktop', 'zh-CN', 'light', 'comfortable'], ['desktop', 'de', 'dark', 'compact'], ['middle', 'de', 'light', 'comfortable'], ['phone', 'zh-CN', 'dark', 'compact'], ['phone', 'de', 'light', 'comfortable'], ['phone', 'en', 'light', 'compact']] as const) {
    jobs[`settings ${form} ${language} ${theme} ${density}: every group, every old section`] = async browser => {
      const { page, context, where } = await open(browser, form, 1, 'settings', language, load => { load.theme = theme; load.ui.density = density; });
      const { groups } = await registry(page);
      for (const at of ['settings', ...groups.map(id => `settings?section=${id}`), 'settings?section=ai', 'capabilities', 'settings?q=memory']) {
        await go(page, `#/${at}`);
        // The one that takes most room is looked at with everything open.
        if (at.endsWith('acting') || at === 'capabilities') await page.evaluate(() => document.querySelectorAll('.set-body details').forEach(el => { (el as HTMLDetailsElement).open = true; }));
        await fits({ page, where: where.replace(/^settings/, at) }, 'settings', form, 1);
      }
      await context.close();
    };
  }

  jobs['settings: every setting of before is there once, and its old address leads to it'] = async browser => {
    for (const form of ['desktop', 'phone'] as const) {
      const { page, context } = await open(browser, form, 1, 'settings');
      const { groups, settings } = await registry(page);
      assert.equal(new Set(settings.map(({ id }) => id)).size, settings.length, 'no id twice');
      const places = new Map<string, string[]>();
      for (const group of groups) { await go(page, `#/settings?section=${group}`); for (const id of (await shown(page)).here) places.set(id, [...places.get(id) ?? [], group]); }
      for (const [section, ids] of Object.entries(BEFORE)) {
        await go(page, section === 'capabilities' ? '#/capabilities' : `#/settings?section=${section}`);
        const { here, linked } = await shown(page);
        for (const id of ids) {
          assert.equal(places.get(id)?.length, 1, `${form}: ${id} is in ${places.get(id) ?? 'no group'}`);
          assert.ok(here.includes(id) || linked.includes(id), `${form}: ?section=${section} does not lead to ${id}, it has ${here}`);
        }
      }
      // What the registry says is what the page shows, and the other way round.
      assert.deepEqual([...places.keys()].sort(), settings.map(({ id }) => id).filter(id => id !== 'plaza-requests').sort());
      await context.close();
    }
  };

  jobs['settings: found by a word of any language, marked in the groups, and back'] = async browser => {
    const WORDS: [language: string, word: string, first: string[], never: string[]][] = [
      ['en', 'notification', ['notify-when-stuck', 'notify-channels', 'notify-events'], ['theme', 'history-days']], ['zh-CN', '通知', ['notify-when-stuck'], ['theme']], ['zh-CN', 'notification', ['notify-when-stuck', 'notify-channels'], ['theme']],
      ['en', 'memory', ['suspend-idle', 'modules-at-once', 'thumbnail-policy'], ['theme', 'language']], ['de', 'speicher', ['suspend-idle'], ['theme']], ['ja', 'メモリ', ['suspend-idle'], ['theme']], ['zh-CN', '内存', ['suspend-idle'], ['theme']], ['en', 'dark', ['theme'], ['suspend-idle']], ['en', 'webdav', ['slot-sync-storage', 'sync'], ['theme']]
    ];
    for (const [language, word, wanted, never] of WORDS) {
      const { page, context } = await open(browser, 'desktop', 1, 'settings', language);
      await page.locator('.set-search input').fill(word);
      // Search draws cached settings before other sources, such as notification channels, reply.
      await Promise.all(wanted.map(id => page.locator(`.set-body [data-setting="${id}"] > *`).first().waitFor({ state: 'attached' })));
      const { here } = await shown(page);
      for (const id of wanted) assert.ok(here.includes(id), `${language} "${word}" does not show ${id} but ${here}`);
      for (const id of never) assert.ok(!here.includes(id), `${language} "${word}" shows ${id}`);
      const marks = await page.locator('.set-nav small').allInnerTexts(), sum = marks.reduce((all, text) => all + Number(text), 0);
      assert.equal(sum, here.length, `${language} "${word}": the groups count ${marks}`);
      assert.match(page.url(), /\?q=/);
      if (language === 'en' && word === 'memory') {
        await page.screenshot({ path: join(out, 'settings-found.png') });
        await page.keyboard.press('Escape');
        assert.equal(await page.locator('.set-search input').inputValue(), '');
        await page.locator('.set-search input').fill('no such thing');
        await page.locator('.wl-none [data-clear]').click();
        await page.locator('.set-body [data-setting=language]').waitFor();
      }
      await context.close();
    }
  };

  for (const form of ['desktop', 'phone'] as const) {
    jobs[`settings ${form}: changed, marked, and back to the default`] = async browser => {
      const { page, served, context, load } = await open(browser, form, 1, 'settings?section=tabs');
      const row = (id: string) => page.locator(`[data-setting="${id}"]`), saved = () => served.sent.at(-1);
      assert.equal(await page.locator('.set-back:visible').count(), 0, 'nothing is marked while nothing is changed');
      await page.locator('#suspend-idle').selectOption('60');
      await row('suspend-idle').locator('.set-back').waitFor();
      assert.deepEqual(saved(), { method: 'POST', path: 'settings', body: { suspendIdleTabsMinutes: 60 } });
      assert.match(await row('suspend-idle').locator('.set-back').getAttribute('title') ?? '', /Never/);
      await page.screenshot({ path: join(out, `settings-changed-${form}.png`) });
      await row('suspend-idle').locator('.set-back').click();
      await row('suspend-idle').locator('.set-back').waitFor({ state: 'hidden' });
      assert.deepEqual([saved()?.body, await page.locator('#suspend-idle').inputValue()], [{ suspendIdleTabsMinutes: 0 }, '0']);
      // Only the row that was changed is written to: a word half typed elsewhere stays.
      await page.locator('#modules-at-once').fill('7');
      await page.locator('#modules-at-once').press('Tab');
      await row('modules-at-once').locator('.set-back').waitFor();
      assert.deepEqual(saved()?.body, { modulesAtOnce: 7 });
      await row('thumbnail-policy').locator('[data-value=always]').click();
      await row('thumbnail-policy').locator('.set-back').waitFor();
      assert.deepEqual(saved(), { method: 'POST', path: 'ui-config', body: { thumbnailPolicy: 'always' } });
      // One switch that rules another.
      await go(page, '#/settings?section=acting');
      await row('show-working').locator('.switch').click();
      await page.waitForFunction(() => (document.querySelector('#lock-input') as HTMLInputElement).disabled);
      assert.equal(await page.locator('#lock-input').isChecked(), false);
      // A refused list stays in the box.
      await page.route('**/api/settings', (route, request) => request.method() === 'POST' ? route.fulfill({ status: 400, json: { error: 'not a pattern' } }) : route.fallback());
      await page.locator('#protected-sites').fill('/[/');
      await page.locator('#protected-sites').blur();
      await page.locator('#toast', { hasText: 'not a pattern' }).waitFor();
      assert.equal(await page.locator('#protected-sites').inputValue(), '/[/');
      await page.unroute('**/api/settings');
      // Another way of doing a step: chosen in its fold, which stays open, marked, and back.
      const step = row('slot-pacing');
      await step.locator('summary').click();
      await step.locator('[data-provider="action.pacing.off"]').click();
      await step.locator('.pz-current', { hasText: 'Immediate' }).waitFor();
      assert.equal(await step.locator('details').getAttribute('open'), '');
      await step.locator('.set-back').waitFor();
      served.answers.set('POST plaza/slots/pacing/reset', () => ({ ok: true }));
      await step.locator('.set-back').click();
      await page.waitForTimeout(150);
      assert.equal(served.sent.at(-1)?.path, 'plaza/slots/pacing/reset');
      // Compact is there at once, and an agent that changes the look is heard.
      await go(page, '#/settings?section=general');
      await row('density').locator('[data-value=compact]').click();
      await page.waitForFunction(() => document.documentElement.dataset.density === 'compact');
      await row('theme').locator('[data-value=dark]').click();
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
      void load;
      await context.close();
    };
  }

  jobs['settings: a link to one of them opens its group, its fold, and marks it'] = async browser => {
    const { page, context } = await open(browser, 'phone', 1, 'settings');
    assert.equal(await page.locator('.set-nav a').count(), 7);
    assert.equal(await page.locator('.set-body').isVisible(), false, 'a phone shows the groups first');
    await page.locator('.set-nav a[data-group=tabs]').click();
    await page.locator('#suspend-idle').waitFor();
    assert.equal(await page.locator('h1.page').innerText(), 'Tabs and memory');
    await page.locator('#set-up').click();
    await page.locator('.set-nav').waitFor();
    await page.goBack();
    await page.locator('#suspend-idle').waitFor();
    await go(page, '#/settings?section=acting&setting=slot-scroll');
    await page.locator('.set-alone[open] [data-setting=slot-scroll].set-found').waitFor();
    const box = (await page.locator('[data-setting=slot-scroll]').boundingBox())!;
    assert.ok(box.y > 0 && box.y < 780, `in sight at ${box.y}`);
    await context.close();
  };

  jobs['settings: drawn before the disk is counted'] = async browser => {
    const { page, context, served } = await open(browser, 'desktop', 1, 'home');
    let let_go: () => void = () => undefined;
    const held = new Promise<void>(done => { let_go = done; }), asked: string[] = [];
    page.on('request', request => { const path = new URL(request.url()).pathname; if (path.startsWith('/api/')) asked.push(path.slice(5)); });
    for (const path of ['state', 'storage']) await page.route(`**/api/${path}`, async route => { await held; await route.fallback(); });
    await page.evaluate(() => { location.hash = '#/settings?section=storage'; });
    await page.locator('#history-days').waitFor({ timeout: 1500 });
    assert.equal(await page.locator('.set-wait').count(), 2, 'the two counts say that they are not done');
    assert.ok(asked.indexOf('state') > asked.indexOf('settings') && asked.indexOf('settings') >= 0, `asked last: ${asked}`);
    await page.screenshot({ path: join(out, 'settings-counting.png') });
    let_go();
    await page.locator('[data-setting=stored]', { hasText: '4210' }).waitFor();
    await page.locator('[data-setting=space]', { hasText: '4.94 GB' }).waitFor();
    // A group that shows no count does not ask for one.
    asked.length = 0;
    await page.reload();
    await page.evaluate(() => { location.hash = '#/settings?section=tabs'; });
    await page.locator('#suspend-idle').waitFor();
    await page.waitForTimeout(200);
    asked.length = 0;
    await page.evaluate(() => { location.hash = '#/settings?section=help'; });
    await page.locator('#keys').waitFor();
    assert.ok(!asked.includes('state'), `asked ${asked}`);
    void served; void say;
    await context.close();
  };

  // #482: what grows without end is seen, and before it goes a person reads what it is and how much it frees.
  for (const [form, language] of [['desktop', 'zh-CN'], ['phone', 'de'], ['phone', 'zh-CN']] as const) jobs[`settings ${form} ${language}: cleaning up says first what goes`] = async browser => {
    const { page, context, where } = await open(browser, form, 1, 'settings?section=storage', language), sent: Array<Record<string, unknown>> = [];
    page.on('request', request => { if (request.method() === 'POST' && request.url().includes('/api/storage/')) sent.push({ path: new URL(request.url()).pathname.slice(13), ...request.postDataJSON() as object }); });
    for (const [id, value] of [['step-days', '0'], ['screenshot-days', '14'], ['run-days', '0'], ['conversation-days', '0']]) assert.equal(await page.locator(`#${id}`).inputValue(), value, `${id} is as it always was`);
    await fits({ page, where }, `tidy-${form}-${language}`, form, 1);
    const picture = async (name: string) => { assert.ok(await page.evaluate(() => { const box = document.querySelector('.dialog')!; return box.scrollWidth <= box.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1; }), `${name} fits`); await page.screenshot({ path: join(out, `settings-${name}-${form}-${language}.png`) }); };

    await page.locator('[data-setting=space]').evaluate(node => { node.scrollIntoView({ block: 'start' }); });
    await page.screenshot({ path: join(out, `settings-space-${form}-${language}.png`) });
    await page.locator('[data-act=cleanup]').click();
    const sum = page.locator('.old-sum'), go = page.locator('.dialog .primary');
    await sum.filter({ hasText: /2[.,]6/ }).waitFor();
    assert.deepEqual(await page.locator('.old-parts input').evaluateAll(all => all.map(one => [(one as HTMLInputElement).checked, (one as HTMLInputElement).disabled])), [[true, false], [true, true], [true, false], [false, false], [false, false]], 'runs and conversations are left to the person');
    await picture('cleanup');
    await page.locator('[data-kind=runs]').check();
    await sum.filter({ hasText: /2[.,]68/ }).waitFor();
    await page.locator('#old-days').selectOption('90');
    await sum.filter({ hasText: /91[0-9]/ }).waitFor();
    assert.ok(sent.every(one => one.dryRun === true), 'nothing goes before the person says so');
    await go.click();
    await page.locator('#toast').waitFor();
    assert.deepEqual(sent.at(-1), { path: 'cleanup', olderThanDays: 90, kinds: ['steps', 'tasks', 'runs'] });

    sent.length = 0;
    await page.locator('[data-act=copies-tidy]').click();
    await page.locator('.old-list').waitFor();
    assert.equal(await page.locator('.old-list li').count(), 23);
    await picture('copies');
    await page.keyboard.press('Escape');
    assert.equal(sent.length, 0);
    await page.locator('[data-act=copies-tidy]').click();
    await go.click();
    await page.waitForFunction(() => !document.querySelector('[data-act=copies-tidy]'));
    assert.deepEqual([(sent[0].folders as string[]).length, (sent[0].folders as string[])[0]], [23, `releases/0.40.0-auto-${'c0ffee12'.repeat(2)}`], 'what was shown and nothing else');
    await page.locator('.switch:has([data-act=copies-always])').click();
    await page.waitForFunction(() => document.querySelector<HTMLInputElement>('[data-act=copies-always]')?.checked);
    await page.locator('#run-days').selectOption('90');
    await page.waitForFunction(() => !document.querySelector<HTMLElement>('[data-setting=run-days] [data-back]')!.hidden);
    assert.deepEqual(sent.at(-1), { path: 'copies', always: true });
    say(where, true, 'said first what goes');
    await context.close();
  };

  // #293: a newer version is said once on Home, and stands in the settings with how automatic updates are doing (#427).
  for (const [form, language] of [['desktop', 'zh-CN'], ['phone', 'de'], ['phone', 'zh-CN']] as const) jobs[`settings ${form} ${language}: a newer version is told, and the question can be turned off`] = async browser => {
    const { page, context, where, served } = await open(browser, form, 1, 'tasks', language), at = '2026-12-30T08:00:00Z';
    const found = { version: '0.43.0', check: true, newer: true, latest: '0.44.0', page: 'https://example.com/releases/v0.44.0', askedAt: at, automatic: { enabled: true, hours: 6, state: 'waiting', at, latest: '0.44.0', waiting: [{ port: 9563, since: at }] } };
    served.answers.set('GET updates', () => found);
    const home = async () => { await page.evaluate(() => { location.hash = '#/tasks'; }); await page.waitForFunction(() => !document.querySelector('.hm')); await page.evaluate(() => { location.hash = '#/'; }); await page.locator('.hm-row').first().waitFor(); };
    await home();
    const line = page.locator('.hm-top [data-key=newer]');
    await line.filter({ hasText: '0.44.0' }).waitFor();
    assert.deepEqual([await line.locator('a').getAttribute('href'), await line.locator('a').getAttribute('rel')], [found.page, 'noopener']);
    await fits({ page, where: `newer home ${form} ${language}` }, 'updates', form, 1);
    await line.locator('button').click();
    await line.waitFor({ state: 'detached' });
    await home();
    await page.waitForTimeout(300);
    assert.equal(await line.count(), 0, 'said once');
    await go(page, '#/settings?section=help');
    await page.locator('[data-setting=automatic-updates] .set-also').filter({ hasText: '9563' }).waitFor();
    assert.match((await page.locator('[data-setting=newest] .set-also').textContent())!, /0\.44\.0.*0\.43\.0/);
    await fits({ page, where: `newer settings ${form} ${language}` }, 'settings', form, 1);
    await page.locator('[data-act=updates-ask]').click();
    await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('[data-act=updates-ask]')?.disabled);
    await page.locator('.switch:has(#new-version)').click();
    await page.waitForFunction(() => document.querySelector('#toast')?.textContent);
    assert.deepEqual(served.sent.filter(({ path }) => /updates|^settings$/.test(path)).map(({ path, body }) => [path, body]), [['updates/ask', {}], ['settings', { updates: { check: false } }]]);
    say(where, await page.locator('#new-version').isChecked() === false, 'the switch stands as it was put');
    await context.close();
  };

  // #262: the server gives its last count at once and says that a newer one is on its way.
  for (const form of ['desktop', 'phone'] as const) for (const language of form === 'phone' ? ['zh-CN', 'de'] : ['en']) jobs[`settings ${form} ${language}: old numbers say from when they are, and the new ones come by themselves`] = async browser => {
    const { page, context, where } = await open(browser, form, 1, 'home', language);
    const early = new Date(Date.now() - 3 * 86_400_000), late = new Date();
    let asked = 0, ready = false;
    await page.route('**/api/storage', async route => {
      const bytes = ready ? 5_300_000_000 : 1_000_000_000;
      await route.fulfill({ json: ++asked === 1 ? { counting: true } : { totalBytes: bytes, screenshotsBytes: bytes, recordingsBytes: 0, auditBytes: 0, historyDays: 30, counting: !ready, countedAt: (ready ? late : early).toISOString() } });
    });
    await page.evaluate(() => { location.hash = '#/settings?section=storage'; });
    const space = page.locator('[data-setting=space]');
    await space.locator('.set-wait').waitFor();
    await space.filter({ hasText: /954|0[.,]93/ }).waitFor();
    const clock = (date: Date) => page.evaluate(iso => (window as unknown as { WaymarkList: { clock(iso: string): string } }).WaymarkList.clock(iso), date.toISOString());
    assert.ok((await space.locator('.set-when').innerText()).includes(await clock(early)), 'the day belongs to it when it was not today');
    await page.screenshot({ path: join(out, `settings-as-of-${form}-${language}.png`) });
    const at = (await space.boundingBox())!.height;
    ready = true;
    await space.filter({ hasText: /4[.,]94/ }).waitFor();
    assert.ok((await space.locator('.set-when').innerText()).includes(await clock(late)));
    assert.equal((await space.boundingBox())!.height, at, 'nothing jumps');
    const before = asked;
    await page.waitForTimeout(1800);
    assert.equal(asked, before, 'and then it is not asked again');
    say(where, await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'fits');
    await context.close();
  };
  return jobs;
}
