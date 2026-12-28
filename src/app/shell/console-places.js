// Where things are in the console (#237): four places for every day, four for now and then, and the views inside them.
// The two tables are all there is to it. The side bar, the bar of a phone, the views beside a title, the title of the
// window and the router read them; an address never changes, whatever place its view moves to.
(function () {
  'use strict';

  const { t, th } = window.WaymarkI18n;
  const { esc } = window.AgentLabels;

  /** name of a view = its address (#/name). `module` can be switched off in the settings. */
  const VIEWS = {
    home: { label: () => t('主页') },
    history: { label: () => t('AI 任务') }, tabs: { label: () => t('标签') }, downloads: { label: () => t('下载') },
    schedules: { label: () => t('定时任务') },
    network: { label: () => t('账号') }, proxies: { label: () => t('代理') }, rules: { label: () => t('网络规则') }, 'sign-ins': { label: () => t('已存登录') },
    automations: { label: () => t('自动化') }, skills: { label: () => t('技能'), module: 'skills' },
    insights: { label: () => t('数据面板'), module: 'insights' },
    agents: { label: () => t('已连接的 AI'), module: 'agents' },
    settings: { label: () => t('设置') }
  };
  const PLACES = [
    { id: 'home', icon: 'home', daily: true, views: ['home'] },
    { id: 'tasks', icon: 'steps', daily: true, views: ['history', 'tabs', 'downloads'] },
    { id: 'schedules', icon: 'calendar', daily: true, views: ['schedules'] },
    { id: 'accounts', icon: 'globe', daily: true, views: ['network', 'proxies', 'rules', 'sign-ins'] },
    { id: 'automation', icon: 'play', views: ['automations', 'skills'] },
    { id: 'insights', icon: 'gauge', views: ['insights'] },
    { id: 'agents', icon: 'plug', views: ['agents'] },
    { id: 'settings', icon: 'gear', views: ['settings'] }
  ];
  /** Words somebody may type or a page may use for a view of another name. */
  const ALSO = { tasks: 'history', files: 'downloads', accounts: 'network', recipes: 'automations', automation: 'automations', signins: 'sign-ins' };
  /** Pages that have become a part of the settings (#239). */
  const WITHIN = { capabilities: 'capabilities' };
  /** So many visits show what a page is for. After that the line is in the way, and a button away. */
  const TOLD = 5;

  const kept = {
    get: name => { try { return localStorage.getItem('waymark.' + name) || ''; } catch { return ''; } },
    set: (name, value) => { try { localStorage.setItem('waymark.' + name, value); } catch { /* a private window */ } }
  };
  const placeOf = view => PLACES.find(({ views }) => views.includes(view));

  window.WaymarkPlaces = ({ S, ic, openMenu, count, find, more = () => [], elsewhere = () => 0 }) => {
    let told = {};
    const at = () => S.route.name === 'task' ? 'history' : S.route.name;
    const shown = view => { const { module } = VIEWS[view]; return !module || S.uiConfig?.modules?.[module] !== false || at() === view; };
    const viewsOf = place => place.views.filter(shown);
    /** The view that was looked at last, for the places of every day. Settings always open as the settings. */
    const href = place => { const views = viewsOf(place), last = place.daily && kept.get('place.' + place.id); return '#/' + (place.id === 'home' ? '' : views.includes(last) ? last : views[0]); };

    function connected() {
      const all = new Map();
      for (const client of [...S.summary?.connected || [], ...(S.clients?.clients || []).filter(client => client.connected), ...(S.clients?.imports || []).filter(client => client.active)]) {
        const key = /^(claude[-_ ]desktop|claude-ai)$/i.test(client.label) ? 'claude-desktop' : client.kind === 'unknown' ? client.kind + ':' + client.label : client.kind;
        all.set(key, client);
      }
      return [...all.values()];
    }
    /** Nobody is connected yet: that is the first thing to do, so it stands second and says so. */
    const fresh = () => Boolean(S.clients) && !connected().length;

    function listed() {
      const places = PLACES.filter(place => viewsOf(place).length), agents = places.find(({ id }) => id === 'agents');
      return fresh() && agents ? [places[0], { ...agents, daily: true }, ...places.slice(1).filter(place => place !== agents)] : places;
    }
    const nameOf = place => place.id === 'agents' && fresh() ? t('连接 AI') : place.id === 'accounts' ? VIEWS.network.label() : VIEWS[place.views[0]].label();

    function draw() {
      const own = placeOf(at()), waits = count(), places = listed(), agents = connected();
      const extra = place => place.id === 'home' && waits ? `<span class="badge" title="${th('需要你处理')}">${waits}</span>`
        : place.id === 'agents' && agents.length ? `<small>${agents.length}</small>` : '';
      const link = place => `<a href="${href(place)}" class="${place === own || place.id === own?.id ? 'on' : ''}${place.daily ? '' : ' late'}"${place.id === own?.id ? ' aria-current="page"' : ''}>${ic(place.icon)}<span>${esc(nameOf(place))}</span>${extra(place)}</a>`;
      const late = places.filter(place => !place.daily);
      document.querySelector('#nav-links').innerHTML = places.filter(place => place.daily).map(link).join('') + (late.length ? '<hr>' : '') + late.map(link).join('')
        + `<button type="button" class="more${late.some(({ id }) => id === own?.id) ? ' on' : ''}" id="nav-more" aria-haspopup="menu">${ic('more')}<span>${th('更多')}</span>${elsewhere() ? `<span class="badge">${elsewhere()}</span>` : ''}</button>`;
      document.querySelector('#nav-more').onclick = event => openMenu(event.currentTarget, [{ label: t('搜索一切'), icon: 'search', run: find }, ...late.map(place => ({ label: nameOf(place), icon: place.icon, run: () => { location.hash = href(place); } })), ...more()]);
    }

    /**
     * What every page gets above its own content: the views of its place in the row of the title, and the line that says
     * what the page is for, as long as it is news. Called after each drawing; a page only writes <h1 class="page"> and
     * <p class="lede">.
     */
    function dress(view, visit) {
      const title = view.querySelector('h1.page'), lede = view.querySelector('.lede'), name = at(), place = placeOf(name);
      if (!title) return;
      const views = S.route.name === 'task' ? [] : viewsOf(place), top = document.createElement('div');
      top.className = 'pg-top';
      title.replaceWith(top);
      top.append(title);
      if (views.length > 1) {
        kept.set('place.' + place.id, name);
        title.classList.add('sr');
        top.insertAdjacentHTML('beforeend', `<nav class="pg-views" aria-label="${esc(nameOf(place))}">${views.map(one => `<a href="#/${one}"${one === name ? ' aria-current="page"' : ''}>${esc(VIEWS[one].label())}</a>`).join('')}</nav>`);
        // On a phone they may be wider than the row: the one that is open is in sight, with a bit of the next.
        const row = top.lastElementChild, over = row.querySelector('[aria-current]').getBoundingClientRect().right - row.getBoundingClientRect().right;
        if (over > -24) row.scrollLeft = over + 24;
      }
      if (!lede) return;
      if (told.visit !== visit) {
        const times = Number(kept.get('told.' + name)) || 0;
        told = { visit, short: times >= TOLD, open: false };
        if (!told.short) kept.set('told.' + name, String(times + 1));
      }
      if (!told.short) return;
      lede.hidden = !told.open;
      top.insertAdjacentHTML('beforeend', `<button type="button" class="icon-btn" aria-expanded="${told.open}" title="${th('这一页是做什么的')}" aria-label="${th('这一页是做什么的')}">${ic('info')}</button>`);
      top.lastElementChild.onclick = event => { told.open = !told.open; lede.hidden = !told.open; event.currentTarget.setAttribute('aria-expanded', String(told.open)); };
    }

    return {
      draw, dress,
      /** What an address shows. One of a page that is gone, or was never there, shows Home. */
      read(hash) {
        const [path, search = ''] = hash.replace(/^#\/?/, '').split('?'), q = new URLSearchParams(search);
        let [name = '', id] = path.split('/').filter(Boolean).map(part => { try { return decodeURIComponent(part); } catch { return part; } });
        name = Object.hasOwn(ALSO, name) ? ALSO[name] : name;
        if (name === 'settings' && q.get('section') === 'profiles') return { name: 'network', q };
        if (Object.hasOwn(WITHIN, name)) { q.set('section', WITHIN[name]); name = 'settings'; }
        if (name === 'history' && id) return { name: 'task', id, q };
        return { name: Object.hasOwn(VIEWS, name) ? name : 'home', q };
      },
      title: name => name === 'task' ? t('任务') : VIEWS[name].label(),
      /** The pages there are, for the search over everything. */
      pages: () => PLACES.flatMap(place => viewsOf(place).map(view => ({ id: view, label: VIEWS[view].label(), icon: place.icon, href: '#/' + (view === 'home' ? '' : view) })))
    };
  };
  window.WaymarkPlaces.VIEWS = Object.keys(VIEWS);
})();
