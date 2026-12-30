// The Waymark instances of this computer (#242): the name at the top of the side bar says which one this is and opens the
// list of all. The server asks the others (core/instances.ts); of them only a state, a release and two numbers arrive.
// In the window of this computer choosing one shows its window here (#338), elsewhere it opens its console. With one
// instance there is nothing to see of any of this.
(function () {
  'use strict';

  const { t, th } = window.WaymarkI18n;
  const { esc } = window.AgentLabels;
  const { nameOf, rowHtml, show, waitsIn } = window.WaymarkInstanceRows;
  /** While others are there and somebody looks: what changes on one of them is here within 5 seconds. */
  const POLL_MS = 3000;
  /** One alone is asked now and then, since a second one may be set up while the console stays open. */
  const ALONE_MS = 60_000;
  /** In a window that is away: it asks its own Waymark only, whether that is still so. */
  const AWAY_MS = 10_000;
  const LOCAL = /^(127\.0\.0\.1|localhost|\[::1\])$/;

  window.WaymarkInstances = ({ api, ic, openMenu, dialog, toast, changed, release }) => {
    let items = [], inWindow = false, timer, menu;
    const several = () => items.length > 1;
    const others = () => items.filter(item => !item.self && item.waiting > 0), waits = () => waitsIn(items);
    const row = item => rowHtml(item, { check: ic('check'), starts: inWindow });
    function open(anchor) {
      menu = openMenu(anchor, [
        ...items.map(item => ({ html: row(item), cls: 'in-row' + (item.state === 'stopped' ? ' off' : ''), current: item.self, run: () => go(item.port) })),
        { label: t('起名字…'), icon: 'gear', run: rename }
      ], '', { left: true, cls: 'in-menu' });
    }
    /** The list may stand open while one of them stops. A new one waits for the next time it is opened. */
    function follow() {
      const rows = menu?.isConnected ? [...menu.querySelectorAll('.in-row')] : [];
      if (rows.length === items.length) items.forEach((item, index) => { rows[index].innerHTML = row(item); rows[index].classList.toggle('off', item.state === 'stopped'); });
    }

    /** To the same place there. What is open here, an account or a task, the other one does not have. */
    function go(port) {
      const item = items.find(one => one.port === port), address = `http://127.0.0.1:${port}/home`, section = location.hash.replace(/^#\/?/, '').split(/[/?]/)[0];
      const visit = () => { location.href = `${address}#/${section}`; };
      if (!item || item.self) return;
      if (inWindow) { void show(item, { open: async at => (await api.post(`/api/instances/${at}/open`, { section })).opened, list: async () => (await api.get('/api/instances')).items, say: text => { if (text) toast(text); }, visit }); return; }
      if (item.state === 'updating') { toast(t('“{0}”正在更新，等更新完再打开它。', [nameOf(item)])); return; }
      if (item.state === 'stopped') { toast(t('“{0}”没在运行。在这里看不会启动它。', [nameOf(item)])); return; }
      if (!LOCAL.test(location.hostname)) { toast(t('它只在那台电脑上打得开：{0}', [address])); return; }
      visit();
    }

    async function rename() {
      const { value, box } = await dialog({
        title: t('给这台电脑上的 Waymark 起名字'),
        body: `<p>${th('名字只在这台电脑上用，每个控制台都看得到。')}</p><div class="in-names">${items.map(item => `<label><span>${esc(':' + item.port)}${item.self ? ` <small>${th('这一个')}</small>` : ''}</span><input class="input" maxlength="40" autocomplete="off" data-port="${item.port}" value="${esc(item.name || '')}" placeholder="${esc(t('端口 {0}', [item.port]))}"></label>`).join('')}</div>`,
        actions: [{ label: t('取消'), value: undefined }, { label: t('保存'), value: 'save', primary: true }]
      });
      if (value !== 'save') return;
      try {
        for (const input of box.querySelectorAll('[data-port]')) if (input.value.trim() !== (items.find(({ port }) => port === Number(input.dataset.port))?.name || '')) await api.post(`/api/instances/${input.dataset.port}`, { name: input.value });
      } catch (error) { toast(error.message); }
      await look();
    }

    function brand() {
      const place = document.querySelector('.brand'), own = items.find(item => item.self);
      if (!several() || !own) { if (place.localName === 'button') place.outerHTML = `<a class="brand" href="#/" title="${esc(release)}"><span class="logo">W</span><span>Waymark</span></a>`; return; }
      const count = waits(), said = t('这台电脑上的 Waymark：现在是 {0}', [nameOf(own)]) + (count ? ' · ' + t('别的那里有 {0} 件事等你', [count]) : '') + ` · ${release}`;
      const html = `<span class="logo">W</span><span class="in-t"><b translate="no">${esc(nameOf(own))}</b><small translate="no">Waymark${own.name ? ' :' + own.port : ''}</small></span>${count ? `<span class="badge">${count}</span>` : ''}${ic('fold')}`;
      if (place.localName !== 'button') place.outerHTML = '<button type="button" class="brand" aria-haspopup="menu" data-instances></button>';
      const button = document.querySelector('.brand');
      if (button.innerHTML !== html) button.innerHTML = html;
      button.title = said; button.setAttribute('aria-label', said);
    }

    async function look() {
      clearTimeout(timer);
      let away = false;
      if (document.visibilityState === 'visible') {
        const before = JSON.stringify(items);
        try {
          const answer = await api.get('/api/instances');
          ({ away = false } = answer);
          if (!away) ({ items = [], window: inWindow = false } = answer);
        } catch { /* not for this token, or Waymark is starting anew: asked again */ }
        if (JSON.stringify(items) !== before) { brand(); follow(); changed(); }
        if (several() && location.hash === '#/names') { history.replaceState(null, '', '#/'); void rename(); }
      }
      clearTimeout(timer);
      timer = setTimeout(look, away ? AWAY_MS : several() ? POLL_MS : ALONE_MS);
    }
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void look(); });
    window.addEventListener('focus', () => void look());
    window.addEventListener('hashchange', () => { if (location.hash === '#/names') void look(); });
    document.addEventListener('click', event => { const at = event.target.closest?.('[data-instances]'); if (at) { if (at.dataset.instances) go(Number(at.dataset.instances)); else open(at); } });

    return {
      look,
      /** For the menu of a phone, where the side bar is not. */
      more: () => several() ? [{ label: t('这台电脑上的 Waymark') + (waits() ? ` · ${t('{0} 件等你', [waits()])}` : ''), icon: 'grid', run: () => open(document.querySelector('#nav-more')) }] : [],
      waits,
      /** One line on Home when another one waits for the person. */
      line() {
        const all = others();
        if (!all.length) return undefined;
        const said = all.length === 1 ? t('“{0}”里有 {1} 件事等你。', [nameOf(all[0]), all[0].waiting]) : t('另外 {0} 个 Waymark 里有 {1} 件事等你。', [all.length, waits()]);
        return { key: 'instances', html: `<div class="in-line">${ic('hand')}<span>${esc(said)}</span><button type="button" class="btn sm soft" data-instances="${all.length === 1 ? all[0].port : ''}">${th('去看看')}</button></div>` };
      }
    };
  };
})();
