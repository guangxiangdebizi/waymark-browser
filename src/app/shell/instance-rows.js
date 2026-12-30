// The Waymarks of this computer as a list, and the way from one to another (#242, #338): for the console
// (console-instances.js) and for the window around it (renderer.js).
(function () {
  'use strict';

  const { t, th } = window.WaymarkI18n;
  const { esc } = window.AgentLabels;
  /** One that has to be started: a computer that is short of time takes a minute for it. */
  const STARTS_WITHIN_MS = 90_000;
  const LOOK_MS = 1500;
  const sleep = ms => new Promise(done => setTimeout(done, ms));

  const nameOf = item => item.name || t('端口 {0}', [item.port]);
  const waitsIn = items => items.reduce((sum, item) => sum + (item.self ? 0 : item.waiting || 0), 0);
  /** As HTML. `starts`: choosing one that does not run starts it. */
  const STATE = {
    starting: () => th('正在启动'), updating: () => th('正在更新'), locked: () => th('要在它那里登录'), silent: () => th('没有回应'), stopped: (_item, starts) => starts ? th('没在运行 · 点一下启动') : th('没在运行'),
    running: item => [item.waiting ? `<b>${esc(t('{0} 件等你', [item.waiting]))}</b>` : '', item.running ? esc(t('{0} 个在做', [item.running])) : ''].filter(Boolean).join(' · ') || esc(item.waiting === undefined ? t('在运行') : t('没有事'))
  };
  const rowHtml = (item, { check, starts = false }) => `<i class="in-dot ${item.state}" aria-hidden="true"></i><span class="in-t"><b translate="no">${esc(nameOf(item))}</b><small translate="no">${esc([item.name ? ':' + item.port : '', item.version].filter(Boolean).join(' · '))}</small></span><span class="in-n">${STATE[item.state](item, starts)}</span>${item.self ? check : ''}`;

  /**
   * The window of this computer shows `item`, and what it shows now goes on out of sight. `open` asks for that, `list`
   * looks at all of them, `say` tells the person something (`stays`: until the next word), and `visit` goes to the
   * console of one that has no window.
   */
  async function show(item, { open, list, say, visit }) {
    const name = nameOf(item);
    try {
      const coming = { starting: () => t('正在启动“{0}”…', [name]), updating: () => t('“{0}”正在更新，更新完就打开…', [name]) };
      let opened = await open(item.port), said;
      for (let until = Date.now() + STARTS_WITHIN_MS; coming[opened] && Date.now() < until;) {
        if (opened !== said) say(coming[said = opened](), true);
        await sleep(LOOK_MS);
        const state = (await list()).find(({ port }) => port === item.port)?.state;
        // Its updater starts it again, however long the copy of its data takes. Only what comes after that has a limit.
        if (state === 'updating') until = Date.now() + STARTS_WITHIN_MS;
        if (state === 'running' || opened === 'updating' && state === 'stopped') opened = await open(item.port);
      }
      if (coming[opened]) opened = 'starting';
      if (opened === 'console') visit(item);
      say({ shown: '', console: '', starting: t('“{0}”没有启动成功。', [name]), silent: t('“{0}”没有回应。', [name]), missing: t('“{0}”没在运行，从这里启动不了它。', [name]) }[opened] ?? '');
    } catch (error) { say(error?.message || String(error)); }
  }

  window.WaymarkInstanceRows = { nameOf, waitsIn, rowHtml, show };
})();
