// Waymark 0.9 console (/home): Home, History, Task detail, Skills, Connected AI and Settings as hash routes.
// Data: DESIGN_0.9 section 2 (shapes in src/web/consoleApi.ts) and /api/events for live changes. ?mock=1 (or an
// inlined window.__WAYMARK_MOCK__, used by preview.html) runs it on src/web/mock/*.json without a backend.
(function () {
  'use strict';
  const I = window.WaymarkI18n;
  const { t, th } = I;
  const L = window.AgentLabels;
  const C = window.WaymarkClients;
  const esc = L.esc;
  const $ = selector => document.querySelector(selector);
  const boot = (() => { try { return JSON.parse($('#boot').textContent || '{}'); } catch { return {}; } })();
  const query = new URLSearchParams(location.search);
  const MOCK = query.get('mock') === '1' || Boolean(window.__WAYMARK_MOCK__);
  const store = {
    get: (key, fallback) => { try { const value = localStorage.getItem('wm.' + key); return value === null ? fallback : JSON.parse(value); } catch { return fallback; } },
    set: (key, value) => { try { localStorage.setItem('wm.' + key, JSON.stringify(value)); } catch { /* storage unavailable */ } }
  };

  /* ---------------- icons ---------------- */
  const ICONS = {
    home: '<path d="M2.5 7.2 8 2.8l5.5 4.4V13a.5.5 0 0 1-.5.5H10V10H6v3.5H3a.5.5 0 0 1-.5-.5z"/>',
    history: '<path d="M2.7 8a5.3 5.3 0 1 0 1.6-3.8M2.5 2.5v2.4h2.4M8 5v3.2l2 1.3"/>',
    skills: '<path d="M4 2.5h8a.5.5 0 0 1 .5.5v10.5L8 11l-4.5 2.5V3a.5.5 0 0 1 .5-.5z"/>',
    plug: '<path d="M6 2.5v3M10 2.5v3M4 5.5h8v2a4 4 0 0 1-8 0zM8 11.5v2"/>',
    gear: '<circle cx="8" cy="8" r="2"/><path d="M8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M3.6 12.4l1.1-1.1M11.3 4.7l1.1-1.1"/>',
    search: '<circle cx="7" cy="7" r="4.2"/><path d="m10.2 10.2 3.3 3.3"/>',
    eye: '<path d="M1.8 8S4 3.8 8 3.8 14.2 8 14.2 8 12 12.2 8 12.2 1.8 8 1.8 8z"/><circle cx="8" cy="8" r="1.8"/>',
    stop: '<rect x="3.5" y="3.5" width="9" height="9" rx="1.5"/>',
    check: '<path d="m3.5 8.5 3 3 6-7"/>',
    x: '<path d="m4 4 8 8M12 4l-8 8"/>',
    spin: '<path d="M8 2.5A5.5 5.5 0 1 1 2.5 8"/>',
    hand: '<path d="M5.5 8V3.8a1 1 0 0 1 2 0V7.5M7.5 7V3a1 1 0 0 1 2 0v4M9.5 7.2V4a1 1 0 0 1 2 0v5.5c0 2.3-1.6 4-3.8 4-1.6 0-2.5-.7-3.4-2L2.7 8.9a1 1 0 0 1 1.5-1.3l1.3 1.2"/>',
    arrow: '<path d="M3 8h10M9 4l4 4-4 4"/>',
    back: '<path d="M13 8H3M7 4 3 8l4 4"/>',
    copy: '<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V3.5a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2"/>',
    more: '<circle cx="3.5" cy="8" r=".6"/><circle cx="8" cy="8" r=".6"/><circle cx="12.5" cy="8" r=".6"/>',
    bookmark: '<path d="M4 2.5h8v11L8 11l-4 2.5z"/><path d="M8 5v3.5M6.3 6.8h3.4"/>',
    link: '<path d="M7 9a2.5 2.5 0 0 0 3.5 0l2-2A2.5 2.5 0 0 0 9 3.5l-.6.6M9 7a2.5 2.5 0 0 0-3.5 0l-2 2A2.5 2.5 0 0 0 7 12.5l.6-.6"/>',
    grid: '<rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1"/><rect x="9" y="2.5" width="4.5" height="4.5" rx="1"/><rect x="2.5" y="9" width="4.5" height="4.5" rx="1"/><path d="M11.2 9v4.5M9 11.2h4.5"/>',
    bell: '<path d="M4 11.5V7a4 4 0 0 1 8 0v4.5l1 1H3zM6.5 13.5a1.5 1.5 0 0 0 3 0"/>',
    key: '<circle cx="5.5" cy="10.5" r="3"/><path d="m7.7 8.3 5.3-5.3M11 5l1.5 1.5"/>',
    shield: '<path d="M8 2.5 3.5 4v4c0 2.8 2 4.6 4.5 5.5 2.5-.9 4.5-2.7 4.5-5.5V4z"/><path d="m6 8 1.5 1.5L10.5 6.5"/>',
    alert: '<path d="M8 2.5 14 13H2z"/><path d="M8 6.5v3M8 11.3v.1"/>',
    plus: '<path d="M8 3v10M3 8h10"/>',
    sparkle: '<path d="M8 2.5 9.3 6.7 13.5 8 9.3 9.3 8 13.5 6.7 9.3 2.5 8 6.7 6.7z"/>',
    tabs: '<rect x="2.5" y="4" width="11" height="9" rx="1.5"/><path d="M2.5 7h11M6 4v3"/>',
    steps: '<path d="M3 4h10M3 8h6M3 12h8"/>',
    external: '<path d="M9 3h4v4M13 3 7.5 8.5M11 9.5V13H3V5h3.5"/>',
    trash: '<path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5"/>',
    sun: '<circle cx="8" cy="8" r="2.8"/><path d="M8 1.8v1.4M8 12.8v1.4M1.8 8h1.4M12.8 8h1.4M3.6 3.6l1 1M11.4 11.4l1 1M3.6 12.4l1-1M11.4 4.6l1-1"/>',
    moon: '<path d="M13 9.5A5.5 5.5 0 1 1 6.5 3 4.5 4.5 0 0 0 13 9.5z"/>',
    monitor: '<rect x="2" y="3" width="12" height="8" rx="1.5"/><path d="M6 13.5h4M8 11v2.5"/>',
    globe: '<circle cx="8" cy="8" r="5.5"/><path d="M2.5 8h11M8 2.5c1.6 1.6 2.3 3.4 2.3 5.5S9.6 11.9 8 13.5C6.4 11.9 5.7 10.1 5.7 8S6.4 4.1 8 2.5"/>',
    bulb: '<path d="M6 12h4M6.5 14h3M8 2.5a4 4 0 0 0-2.4 7.2c.5.4.9 1 .9 1.8h3c0-.8.4-1.4.9-1.8A4 4 0 0 0 8 2.5z"/>',
    gauge: '<path d="M2.8 11a5.5 5.5 0 1 1 10.4 0"/><path d="m8 9 2.5-3"/>'
  };
  const ic = name => `<svg viewBox="0 0 16 16" aria-hidden="true">${ICONS[name] || L.icon(name).replace(/^<svg[^>]*>|<\/svg>$/g, '')}</svg>`;
  const STEP_ICON = { 'tabs.new': 'tab', 'tabs.close': 'tab', 'tabs.active': 'tab', click: 'click', hover: 'hover', fill: 'fill', select: 'fill', type: 'key', paste: 'clip', copy: 'clip', press: 'key', read: 'read', snapshot: 'snapshot', scroll: 'scroll', wait: 'wait', navigate: 'nav', 'session.named': 'tag', 'agent.connected': 'power' };
  const stepIcon = action => action?.startsWith('challenge') || action?.startsWith('human') ? ic('shield') : L.icon(STEP_ICON[action] || 'globe');

  /* ---------------- formatting ---------------- */
  const STATUS = {
    working: { label: () => t("进行中"), icon: 'spin' }, waiting_human: { label: () => t("等你处理"), icon: 'hand' },
    done: { label: () => t("完成"), icon: 'check' }, idle: { label: () => t("闲置结束"), icon: 'check' }, stopped: { label: () => t("已停止"), icon: 'stop' }, failed: { label: () => t("失败"), icon: 'x' }
  };
  const statusPill = status => `<span class="pill ${esc(status)}">${ic(STATUS[status]?.icon || 'check')}${esc(STATUS[status]?.label() || status)}</span>`;
  const isLive = task => task && (task.status === 'working' || task.status === 'waiting_human');
  // A task that ran its course: done, or ended after going quiet (idle). Either can be saved as a skill.
  const finished = task => task.status === 'done' || task.status === 'idle';
  function duration(seconds) {
    seconds = Math.max(0, Math.round(seconds));
    if (seconds < 60) return t("不到 1 分钟");
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return t("{0} 分钟", [minutes]);
    const hours = Math.floor(minutes / 60);
    return minutes % 60 ? t("{0} 小时 {1} 分钟", [hours, minutes % 60]) : t("{0} 小时", [hours]);
  }
  function elapsed(fromIso) {
    const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(fromIso)) / 1000));
    const h = Math.floor(seconds / 3600), m = Math.floor(seconds % 3600 / 60), s = seconds % 60;
    return h ? t("{0} 时 {1} 分", [h, m]) : m ? t("{0} 分 {1} 秒", [m, String(s).padStart(2, '0')]) : t("{0} 秒", [s]);
  }
  const took = task => task.endedAt ? duration((Date.parse(task.endedAt) - Date.parse(task.startedAt)) / 1000) : '';
  const clock = iso => new Date(iso).toLocaleTimeString(I.locale, { hour: '2-digit', minute: '2-digit', hour12: false });
  const dateTime = iso => new Date(iso).toLocaleString(I.locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
  function savedText(seconds) {
    const hours = seconds / 3600;
    return hours >= 1 ? t("{0} 小时", [hours >= 10 ? Math.round(hours) : Math.round(hours * 10) / 10]) : t("{0} 分钟", [Math.max(0, Math.round(seconds / 60))]);
  }
  function bytes(value) {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let n = Number(value) || 0, i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
    return (n >= 100 || i === 0 ? Math.round(n) : Math.round(n * 100) / 100) + ' ' + units[i];
  }
  const hosts = sites => (sites || []).map(C.host).filter(Boolean);
  const shotUrl = name => !name ? '' : name.startsWith('mock:') ? mockShot(name) : name.startsWith('data:') ? name : '/api/audit/screens/' + encodeURIComponent(name);
  const latestShot = task => (task.thumbnails || [])[task.thumbnails.length - 1];
  function greeting() {
    const hour = new Date().getHours();
    if (hour >= 5 && hour < 11) return t("早上好");
    if (hour >= 11 && hour < 13) return t("中午好");
    if (hour >= 13 && hour < 18) return t("下午好");
    if (hour >= 18 && hour < 23) return t("晚上好");
    return t("夜深了");
  }

  /* ---------------- data ---------------- */
  class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
  const realApi = {
    async get(path) {
      const response = await fetch(path, { headers: { accept: 'application/json' } });
      if (!response.ok) throw new HttpError(response.status, (await response.json().catch(() => ({}))).error || 'HTTP ' + response.status);
      return response.json();
    },
    async post(path, body) {
      const response = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new HttpError(response.status, data.error || 'HTTP ' + response.status);
      return data;
    },
    events(handler) {
      let source, retry = 1000, poll;
      const open = () => {
        if (typeof EventSource === 'undefined') { startPolling(); return; }
        source = new EventSource('/api/events');
        source.onopen = () => { retry = 1000; clearInterval(poll); poll = undefined; handler({ type: 'connected', data: {} }); };
        source.onerror = () => {
          source.close();
          handler({ type: 'disconnected', data: {} });
          startPolling();
          setTimeout(open, retry);
          retry = Math.min(retry * 2, 30000);
        };
        const forward = type => event => { try { handler({ type, data: JSON.parse(event.data || '{}') }); } catch { /* not JSON */ } };
        for (const type of ['task', 'task-removed', 'help', 'status', 'summary', 'ui-config']) source.addEventListener(type, forward(type));
        source.onmessage = event => { try { const message = JSON.parse(event.data); if (message && message.type) handler(message); } catch { /* keep-alive */ } };
      };
      // Without /api/events (an older backend, or the stream dropped) the current page is re-read every 5 s instead.
      const startPolling = () => { if (!poll) poll = setInterval(() => handler({ type: 'summary', data: {} }), 5000); };
      open();
    }
  };
  const api = MOCK ? mockApi() : realApi;

  const DEFAULT_UI_CONFIG = {
    preset: 'standard', toolbarActions: 'collapsed', density: 'comfortable', consoleWidth: 'normal',
    focusPolicy: 'preserve-user', thumbnailPolicy: 'auto', autoOpenPanel: true, autoCollapseThreshold: 0,
    modules: { insights: true, skills: true, agents: true, ambientToggle: true, fleetHud: false, behaviorAdvisor: true },
    behavior: { enabled: true, cooldownHours: 72 }
  };
  const S = {
    route: { name: 'home' }, summary: null, clients: null, settings: null, helps: [], hist: null, detail: null, live: true,
    uiConfig: { ...DEFAULT_UI_CONFIG, modules: { ...DEFAULT_UI_CONFIG.modules }, behavior: { ...DEFAULT_UI_CONFIG.behavior } },
    behaviorInsights: null, fleetHealth: null,
    insights: { days: 7, agent: '', agentsSeen: [] },
    renderToken: 0
  };
  function applyUiConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return;
    S.uiConfig = {
      ...S.uiConfig, ...cfg,
      modules: { ...S.uiConfig.modules, ...(cfg.modules || {}) },
      behavior: { ...S.uiConfig.behavior, ...(cfg.behavior || {}) }
    };
    document.documentElement.dataset.preset = S.uiConfig.preset || 'standard';
    document.documentElement.dataset.density = S.uiConfig.density || 'comfortable';
    document.documentElement.dataset.width = S.uiConfig.consoleWidth || 'normal';
    renderNav();
  }

  /* ---------------- shell helpers ---------------- */
  function toast(text) {
    const box = $('#toast');
    box.textContent = text;
    box.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { box.hidden = true; }, 2600);
  }
  async function copy(text, message) {
    try { await navigator.clipboard.writeText(text); }
    catch {
      const area = Object.assign(document.createElement('textarea'), { value: text });
      area.style.position = 'fixed'; area.style.opacity = '0';
      document.body.append(area); area.select();
      try { document.execCommand('copy'); } catch { /* nothing else to try */ }
      area.remove();
    }
    toast(message || t("已复制"));
  }
  const failed = error => toast(t("操作失败：") + (error?.message || error));

  let layerResolve;
  function closeLayer(value) {
    const layer = $('#layer');
    if (layer.hidden) return;
    layer.hidden = true;
    layer.innerHTML = '';
    const resolve = layerResolve; layerResolve = undefined;
    resolve?.(value);
    closeLayer.focus?.focus?.();
  }
  /** A modal; resolves with the value of the button pressed (undefined when dismissed) and the dialog element. */
  function dialog({ title, body = '', actions = [{ label: t("知道了"), value: true, primary: true }], wide }) {
    closeMenu();
    closeLayer();
    closeLayer.focus = document.activeElement;
    const layer = $('#layer');
    layer.innerHTML = `<div class="dialog" role="dialog" aria-modal="true" aria-labelledby="dlg-title"${wide ? ' style="width:min(760px,100%)"' : ''}>
      <h3 id="dlg-title">${esc(title)}</h3>${body}
      <div class="acts">${actions.map((action, index) => `<button class="btn${action.primary ? ' primary' : ''}${action.danger ? ' danger' : ''}" data-dlg="${index}">${esc(action.label)}</button>`).join('')}</div></div>`;
    layer.hidden = false;
    const box = layer.querySelector('.dialog');
    (box.querySelector('.btn.primary') || box.querySelector('.btn'))?.focus();
    return new Promise(resolve => {
      layerResolve = value => resolve({ value, box });
      layer.onclick = event => {
        const button = event.target.closest('[data-dlg]');
        if (button) closeLayer(actions[Number(button.dataset.dlg)].value);
        else if (event.target === layer) closeLayer(undefined);
      };
    });
  }
  function lightbox(src) {
    closeLayer.focus = document.activeElement;
    const layer = $('#layer');
    layer.innerHTML = `<img class="lightbox" src="${esc(src)}" alt="">`;
    layer.hidden = false;
    layer.onclick = () => closeLayer();
  }
  let menuBox;
  function closeMenu() { menuBox?.remove(); menuBox = undefined; }
  function openMenu(anchor, items) {
    closeMenu();
    menuBox = document.createElement('div');
    menuBox.className = 'menu';
    menuBox.setAttribute('role', 'menu');
    menuBox.innerHTML = items.map((item, index) => `<button role="menuitem" class="${item.danger ? 'danger' : ''}" data-menu="${index}">${item.icon ? ic(item.icon) : ''}${esc(item.label)}</button>`).join('');
    document.body.append(menuBox);
    const rect = anchor.getBoundingClientRect();
    const width = menuBox.offsetWidth;
    menuBox.style.left = Math.max(8, Math.min(innerWidth - width - 8, rect.right - width)) + 'px';
    const below = rect.bottom + 6;
    menuBox.style.top = (below + menuBox.offsetHeight > innerHeight - 8 ? rect.top - menuBox.offsetHeight - 6 : below) + 'px';
    menuBox.querySelector('button')?.focus();
    menuBox.addEventListener('click', event => {
      const button = event.target.closest('[data-menu]');
      if (!button) return;
      const item = items[Number(button.dataset.menu)];
      closeMenu();
      item.run();
    });
  }
  document.addEventListener('mousedown', event => { if (menuBox && !menuBox.contains(event.target)) closeMenu(); });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if (menuBox) closeMenu(); else closeLayer();
  });

  function applyTheme(theme) {
    if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
    else delete document.documentElement.dataset.theme;
    store.set('theme', theme || 'system');
  }

  /* ---------------- shared pieces ---------------- */
  function thumb(task, { pill = false, cls = 'thumb' } = {}) {
    const shot = latestShot(task);
    const inner = shot ? `<img src="${esc(shotUrl(shot))}" alt="" loading="lazy">` : `<span class="ph">${C.siteAvatar(task.sites?.[0] || task.name, 28)}</span>`;
    return `<a class="${cls}" href="#/history/${esc(task.id)}" tabindex="-1" aria-hidden="true">${inner}${pill ? statusPill(task.status) : ''}</a>`;
  }
  function nowCard(task) {
    const waiting = task.status === 'waiting_human';
    const step = waiting && task.needsLook ? task.needsLook.reason : L.stepText(task.currentStep) || t("正在准备…");
    const sites = hosts(task.sites);
    return `<article class="now${waiting ? ' wait' : ''}" data-task="${esc(task.id)}">
      ${thumb(task, { pill: true })}
      <div class="body">
        <a class="name ellipsis" href="#/history/${esc(task.id)}">${esc(L.taskName(task.name))}</a>
        <div class="cur">${ic(waiting ? 'hand' : 'steps')}<span class="ellipsis" title="${esc(step)}">${esc(step)}</span><span class="t" data-elapsed="${esc(task.startedAt)}">${esc(elapsed(task.startedAt))}</span></div>
        <div class="meta"><span class="who">${C.avatar(task.client, 18)}${esc(C.label(task.client))}</span>${task.tabs != null ? `<span class="sep"></span><span>${esc((Number(task.tabs) === 1 ? t("1 个标签") : t("{0} 个标签", [task.tabs])))}</span>` : ''}${sites.length ? `<span class="sep"></span><span class="ellipsis">${esc(sites.slice(0, 2).join(', '))}</span>` : ''}</div>
        <div class="acts">
          ${waiting && task.needsLook?.helpId ? `<button class="btn primary" data-act="help-go" data-help="${esc(task.needsLook.helpId)}" data-task="${esc(task.id)}">${ic('hand')}${th("去处理")}</button>` : `<button class="btn" data-act="watch" data-task="${esc(task.id)}">${ic('eye')}${th("查看")}</button>`}
          <button class="btn ghost" data-act="stop" data-task="${esc(task.id)}">${ic('stop')}${th("停止")}</button>
        </div>
      </div></article>`;
  }
  function taskRow(task, { showDate = false } = {}) {
    const sites = hosts(task.sites);
    const reason = task.needsLook && !isLive(task) ? `<div class="meta" style="color:var(--bad);margin-top:3px">${ic('alert')}<span class="ellipsis">${esc(task.needsLook.reason)}</span></div>` : '';
    return `<div class="row" data-href="#/history/${esc(task.id)}" data-task="${esc(task.id)}" role="link" tabindex="0">
      <div class="mini">${latestShot(task) ? `<img src="${esc(shotUrl(latestShot(task)))}" alt="" loading="lazy">` : `<span class="ph">${C.siteAvatar(task.sites?.[0] || task.name, 22)}</span>`}${C.avatar(task.client, 20)}</div>
      <div class="txt"><b class="ellipsis">${esc(L.taskName(task.name))}</b>
        <div class="meta"><span class="who">${esc(C.label(task.client))}</span><span class="sep"></span><span>${esc(showDate ? dateTime(task.startedAt) : clock(task.startedAt))}</span>
        ${isLive(task) ? `<span class="sep"></span><span data-elapsed="${esc(task.startedAt)}">${esc(elapsed(task.startedAt))}</span>` : task.endedAt ? `<span class="sep"></span><span>${esc(t("用时 {0}", [took(task)]))}</span>` : ''}
        ${sites.length ? `<span class="sep"></span><span class="ellipsis">${esc(sites.slice(0, 2).join(', '))}</span>` : ''}</div>${reason}</div>
      <div class="side">${finished(task) ? `<button class="btn soft sm" data-act="make-skill" data-task="${esc(task.id)}">${ic('bookmark')}${th("存成技能")}</button>` : ''}${statusPill(task.status)}</div></div>`;
  }
  const HELP_ICON = { login: 'key', captcha: 'shield', approval: 'check', other: 'hand' };
  const HELP_KIND = { login: () => t("需要登录"), captcha: () => t("人机验证"), approval: () => t("需要你确认"), other: () => t("需要你帮忙") };
  function needCard(help) {
    return `<div class="need" data-help="${esc(help.id)}">
      <span class="ico">${ic(HELP_ICON[help.kind] || 'hand')}</span>
      <div class="txt"><b class="ellipsis">${esc(t("{0} 需要你：{1}", [L.taskName(help.taskName), help.reason]))}</b>
        <div class="meta"><span class="who">${C.avatar(help.client, 16)}${esc(C.label(help.client))}</span><span class="sep"></span><span>${esc(HELP_KIND[help.kind]?.() || help.kind)}</span>${help.origin ? `<span class="sep"></span><span>${esc(C.host(help.origin))}</span>` : ''}<span class="sep"></span><span>${esc(L.when(help.createdAt))}</span></div></div>
      <div class="acts">
        <button class="btn primary sm" data-act="help-go" data-help="${esc(help.id)}" data-task="${esc(help.taskId)}">${th("我来处理")}</button>
        <button class="btn sm" data-act="help-done" data-help="${esc(help.id)}">${th("完成")}</button>
        <button class="btn ghost sm" data-act="help-cancel" data-help="${esc(help.id)}" title="${th("取消这次求助，AI 会收到“已取消”")}">${th("取消")}</button>
      </div></div>`;
  }
  const empty = (icon, title, text, action = '') => `<div class="empty"><div class="ill">${ic(icon)}</div><b>${esc(title)}</b><p>${esc(text)}</p>${action}</div>`;
  const errorBox = error => `<div class="card">${empty('alert', t("读取失败"), t("Waymark 内核没有回应（{0}）。确认 App 仍在运行后刷新这个页面。", [error?.message || error]), `<button class="btn" data-act="reload">${th("重新读取")}</button>`)}</div>`;

  /* ---------------- nav ---------------- */
  const NAV = [['home', '#/', 'home', () => t("主页")], ['insights', '#/insights', 'gauge', () => t("数据面板")], ['history', '#/history', 'history', () => t("历史")], ['skills', '#/skills', 'skills', () => t("技能")], ['agents', '#/agents', 'plug', () => t("已连接的 AI")], ['settings', '#/settings', 'gear', () => t("设置")]];
  function renderNav() {
    const mods = S.uiConfig?.modules || {};
    const visibleNav = NAV.filter(([name]) => !['insights', 'skills', 'agents'].includes(name) || mods[name] !== false || S.route.name === name);
    const pending = S.helps.filter(help => help.status === 'pending' || help.status === 'claimed').length;
    $('#nav-links').innerHTML = visibleNav.map(([name, href, icon, label]) => `<a href="${href}" class="${S.route.name === name || (name === 'history' && S.route.name === 'task') ? 'on' : ''}"${S.route.name === name ? ' aria-current="page"' : ''}>${ic(icon)}<span>${esc(label())}</span>${name === 'home' && pending ? `<span class="badge" title="${th("需要你处理")}">${pending}</span>` : ''}</a>`).join('');
    $('#nav-connected').parentElement.hidden = mods.agents === false;
    const merged = new Map();
    for (const client of S.summary?.connected || []) merged.set(`${client.kind}:${client.label}`, client);
    for (const client of (S.clients?.clients || []).filter(client => client.connected)) merged.set(`${client.kind}:${client.label}`, client);
    const list = [...merged.values()];
    $('#nav-connected').innerHTML = list.length
      ? `<span class="stack">${list.slice(0, 4).map(client => C.avatar(client, 22)).join('')}</span><span class="label">${esc((Number(list.length) === 1 ? t("1 个 AI 已连接") : t("{0} 个 AI 已连接", [list.length])))}</span>`
      : `<span class="dot"></span><span class="label">${th("还没有 AI 连接")}</span>`;
  }

  /* ---------------- router ---------------- */
  function parseHash() {
    const raw = location.hash.replace(/^#\/?/, '');
    const [path, search = ''] = raw.split('?');
    const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
    const q = new URLSearchParams(search);
    if (parts[0] === 'history' && parts[1]) return { name: 'task', id: parts[1], q };
    if (['insights', 'history', 'skills', 'agents', 'settings'].includes(parts[0])) return { name: parts[0], q };
    return { name: 'home', q };
  }
  let quietHash = '';
  function setHashQuietly(hash) { quietHash = hash; history.replaceState(null, '', hash); }
  window.addEventListener('hashchange', () => {
    if (location.hash === quietHash) return;
    route();
  });
  function route() {
    closeMenu();
    closeLayer();
    S.route = parseHash();
    if (S.uiConfig?.behavior?.enabled !== false) {
      api.post('/api/ui-behavior/events', { type: 'console_route', target: S.route.name }).catch(() => undefined);
    }
    renderNav();
    const token = ++S.renderToken;
    const view = { home: viewHome, insights: viewInsights, history: viewHistory, task: viewTask, skills: viewSkills, agents: viewAgents, settings: viewSettings }[S.route.name];
    document.title = (S.route.name === 'home' ? t("主页") : NAV.find(item => item[0] === S.route.name)?.[3]() || t("任务")) + ' · Waymark';
    window.scrollTo(0, 0);
    view(token).catch(error => { if (token === S.renderToken) $('#view').innerHTML = errorBox(error); });
  }
  const current = token => token === S.renderToken;
  const paint = (token, html) => { if (current(token)) $('#view').innerHTML = html; return current(token); };

  /* ---------------- home ---------------- */
  async function loadHomeExtras() {
    const mods = S.uiConfig?.modules || {};
    const tasks = [
      mods.fleetHud ? api.get('/api/health').then(h => { S.fleetHealth = h; }).catch(() => { S.fleetHealth = null; }) : Promise.resolve(),
      (mods.behaviorAdvisor !== false && S.uiConfig?.behavior?.enabled !== false)
        ? api.get('/api/ui-behavior/insights').then(b => { S.behaviorInsights = b; }).catch(() => { S.behaviorInsights = null; })
        : Promise.resolve(),
    ];
    await Promise.all(tasks);
  }
  async function viewHome(token) {
    if (!S.summary) paint(token, `<h1 class="page">${esc(greeting())}</h1><div class="skeleton" style="height:120px;margin-top:30px"></div><div class="skeleton"></div>`);
    const [summary] = await Promise.all([api.get('/api/summary'), loadHomeExtras()]);
    S.summary = summary;
    S.helps = summary.needsLook || S.helps;
    renderNav();
    if (!current(token)) return;
    paint(token, homeHtml(summary));
  }
  function fleetHudHtml() {
    if (!S.uiConfig?.modules?.fleetHud || !S.fleetHealth) return '';
    const h = S.fleetHealth;
    const tone = h.status === 'healthy' ? 'ok' : h.status === 'degraded' ? 'warn' : 'bad';
    return `<div class="fleet-hud" id="fleet-hud">
      <span class="fh-item"><span class="dot ${tone}"></span><b>${th("高并发舰队态势")}</b></span>
      <span class="fh-item">${th("实时标签")} <b>${esc(String(h.livePages ?? 0))}</b></span>
      <span class="fh-item">${th("并发导航")} <b>${esc(String(h.inFlightNavigations ?? 0))}</b> / ${th("排队")} <b>${esc(String(h.queuedNavigations ?? 0))}</b></span>
      <span class="fh-item">${th("事件循环 P90")} <b>${esc(String(Math.round(h.eventLoopLagMs?.p90 ?? 0)))} ms</b></span>
      <span class="fh-item">${th("CDP P90")} <b>${esc(String(Math.round(h.cdpRttP90Ms ?? 0)))} ms</b></span>
    </div>`;
  }
  const SUGGESTION_TEXT = {
    'high-concurrency-fleet': () => [t("检测到高并发多标签场景，建议开启并发焦点与缩略图节流保护"), t("自动折叠后台任务标签组并按需捕获缩略图，避免点击窗口时产生主线程卡顿。")],
    'disable-auto-open-panel': () => [t("建议关闭自动展开 AI 侧边栏"), t("检测到你多次在侧边栏自动弹出后立即手动关闭，改为按需点开更清爽。")],
    'expand-toolbar-icons': () => [t("建议将工作台常用按钮固定到右上角工具栏"), t("检测到你频繁点开折叠工作台菜单，固定为单图标可减少一步点击。")],
    'switch-to-simple-preset': () => [t("建议切换至极简托管模式"), t("你近期未使用高级数据或技能页，极简模式可隐藏技术入口、专注网页浏览。")],
  };
  function behaviorAdvisorHtml() {
    if (S.uiConfig?.modules?.behaviorAdvisor === false || S.uiConfig?.behavior?.enabled === false) return '';
    const first = S.behaviorInsights?.suggestions?.[0];
    if (!first) return '';
    const [title, reason] = SUGGESTION_TEXT[first.id]?.() || [first.title, first.reason];
    return `<div class="advisor-card" id="behavior-advisor">
      <div class="adv-txt">
        <span class="adv-tag">${ic('bulb')}${th("本机零隐私习惯建议")}</span>
        <b>${esc(title)}</b>
        <p>${esc(reason)}</p>
      </div>
      <div class="acts">
        <button class="btn primary sm" data-act="adv-accept" data-id="${esc(first.id)}">${ic('check')}${th("一键采纳")}</button>
        <button class="btn ghost sm" data-act="adv-dismiss" data-id="${esc(first.id)}">${th("暂不调整")}</button>
      </div>
    </div>`;
  }
  function homeHtml(summary) {
    const live = summary.happeningNow || [];
    const needs = (summary.needsLook || []).filter(help => help.status === 'pending' || help.status === 'claimed');
    const recent = summary.recent || [];
    const nothingYet = !live.length && !recent.length;
    const lede = live.length ? (Number(live.length) === 1 ? t("你的 AI 正在做 1 件事。") : t("你的 AI 正在做 {0} 件事。", [live.length])) : t("现在没有 AI 在工作。");
    const quick = (boot.quickLinks || []).map(link => `<a href="${esc(link.url)}" translate="no">${C.siteAvatar(link.url, 20)}${esc(link.name)}</a>`).join('');
    return `<div class="home-head">
        <div class="hello"><h1 class="page">${esc(greeting())}</h1><p class="lede" style="margin-bottom:0">${esc(lede)}${(S.clients?.mcp || boot.mcp) && !nothingYet ? ` <code class="mono" style="font-size:12px;opacity:.65;margin-left:6px">${esc(S.clients?.mcp || boot.mcp)}</code>` : ''}</p></div>
        <form class="search" id="go" role="search">${ic('search')}<input class="input" id="go-q" placeholder="${th("搜索或输入网址")}" autocomplete="off" spellcheck="false" aria-label="${th("搜索或输入网址")}"></form>
      </div>
      ${quick ? `<div class="quick" style="margin-top:16px">${quick}</div>` : ''}
      ${fleetHudHtml()}
      ${behaviorAdvisorHtml()}
      ${(summary.savedSeconds > 0 || summary.savedTokens > 0) ? `<div class="saved"><b>${esc(savedText(summary.savedSeconds || 0))}</b><span>${th("帮你省下的时间")}</span>${summary.savedTokens > 0 ? `<span class="tok-pill">${esc(t("约省 {0} Token", [new Intl.NumberFormat(I.locale).format(summary.savedTokens)]))}</span>` : ''}${S.uiConfig?.modules?.insights !== false ? `<a class="more" href="#/insights">${th("打开数据面板")} ${ic('arrow')}</a>` : ''}</div>` : ''}
      ${summary.degraded ? `<div class="degraded">${ic('alert')}<span>${th("浏览器内核暂时不可用，AI 的操作会直接返回 BROWSER_DEGRADED；Waymark 每 30 秒尝试自动恢复一次。")}</span></div>` : ''}
      ${needs.length ? `<h2 class="sec"><span class="sec-dot"></span>${th("需要你处理")}</h2><div class="needs">${needs.map(needCard).join('')}</div>` : ''}
      <h2 class="sec">${th("正在进行")}</h2>
      ${live.length ? `<div class="now-grid${live.length === 1 ? ' single' : ''}">${live.map(nowCard).join('')}</div>`
        : nothingYet ? `<div class="card">${onboarding()}</div>`
        : `<div class="card">${empty('sparkle', t("现在很安静"), t("AI 通过 Waymark 打开网页时，任务会出现在这里，你可以随时查看或停止。"))}</div>`}
      ${recent.length ? `<h2 class="sec">${th("最近任务")}<a class="more" href="#/history">${th("在历史中查看全部")} ${ic('arrow')}</a></h2><div class="card list">${recent.map(task => taskRow(task, { showDate: new Date(task.startedAt).toDateString() !== new Date().toDateString() })).join('')}</div>` : ''}`;
  }
  function onboarding() {
    const mcp = S.clients?.mcp || boot.mcp || '';
    return `<div class="empty" style="padding:28px"><div class="ill">${ic('plug')}</div><b>${th("连接你的第一个 AI")}</b><p>${th("Waymark 是给 AI 用的浏览器。把 MCP 地址交给 Claude Code、Codex 或 Cursor，它做的每件事都会作为一个任务出现在这里。")}</p>
      <div class="onboard"><div><i>1</i><br>${th("复制 MCP 地址")}<br><code>${esc(mcp)}</code></div><div><i>2</i><br>${th("在“已连接的 AI”里一键连接，或手动添加到你的 AI")}</div><div><i>3</i><br>${th("跟 AI 说：用 Waymark 打开一个网页")}</div></div>
      <div style="margin-top:18px;display:flex;gap:8px;justify-content:center"><button class="btn" data-act="copy" data-text="${esc(mcp)}">${ic('copy')}${th("复制地址")}</button><a class="btn primary" href="#/agents">${th("连接一个 AI")}</a></div></div>`;
  }

  /* ---------------- insights ---------------- */
  async function viewInsights(token) {
    paint(token, `<h1 class="page">${th("数据面板")}</h1><div class="skeleton" style="height:120px;margin-top:20px"></div><div class="skeleton"></div>`);
    const q = new URLSearchParams({ days: String(S.insights.days) });
    if (S.insights.agent) q.set('agent', S.insights.agent);
    const report = await api.get('/api/insights?' + q);
    if (!current(token)) return;
    if (!S.insights.agent) S.insights.agentsSeen = (report.agents || []).map(a => ({ agent: a.agent, label: a.label }));
    window.WaymarkConsoleInsights?.render($('#view'), report, S.insights, patch => {
      Object.assign(S.insights, patch);
      viewInsights(S.renderToken).catch(failed);
    });
  }

  /* ---------------- history ---------------- */
  async function viewHistory(token) {
    const q = S.route.q;
    S.hist = { q: q.get('q') || '', filter: q.get('filter') === 'needs' ? 'needs' : 'all', client: q.get('client') || '', tasks: [], nextBefore: null, loading: true, needsCount: S.hist?.needsCount };
    paint(token, `<h1 class="page">${th("历史")}</h1><p class="lede">${th("AI 用 Waymark 做过的每件事，最新的在最上面。点开一个任务可以看到每一步。")}</p>
      <div class="toolbar">
        <form class="search" id="hist-search" role="search">${ic('search')}<input class="input" id="hist-q" placeholder="${th("搜索任务名或网站")}" value="${esc(S.hist.q)}" autocomplete="off" aria-label="${th("搜索任务")}"></form>
        <div class="seg" id="hist-filter" role="tablist"><button data-filter="all" role="tab">${th("全部")}</button><button data-filter="needs" role="tab">${th("需要看一下")}<span id="needs-count"></span></button></div>
        <select class="select" id="hist-client" aria-label="${th("按 AI 筛选")}"><option value="">${th("全部 AI")}</option>${C.ORDER.filter(kind => kind !== 'unknown').map(kind => `<option value="${kind}">${esc(C.meta(kind).label)}</option>`).join('')}</select>
      </div><div id="hist-list"></div>`);
    $('#hist-client').value = S.hist.client;
    syncHistControls();
    await loadHistory(token, true);
    if (S.hist.needsCount === undefined) api.get('/api/tasks?needsLook=true&limit=100').then(data => { S.hist.needsCount = data.tasks.length; syncHistControls(); }).catch(() => undefined);
  }
  function syncHistControls() {
    document.querySelectorAll('#hist-filter button').forEach(button => button.classList.toggle('on', button.dataset.filter === S.hist.filter));
    document.querySelectorAll('#hist-filter button').forEach(button => button.setAttribute('aria-selected', String(button.dataset.filter === S.hist.filter)));
    const count = $('#needs-count');
    if (count) count.textContent = S.hist.needsCount ? ` ${S.hist.needsCount}` : '';
  }
  function histQuery(before) {
    const p = new URLSearchParams({ limit: '30' });
    if (S.hist.q) p.set('q', S.hist.q);
    if (S.hist.client) p.set('client', S.hist.client);
    if (S.hist.filter === 'needs') p.set('needsLook', 'true');
    if (before) p.set('before', before);
    return '/api/tasks?' + p;
  }
  async function loadHistory(token, reset) {
    const box = $('#hist-list');
    if (reset) { S.hist.tasks = []; S.hist.nextBefore = null; if (box) box.innerHTML = '<div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div>'; }
    const p = new URLSearchParams();
    if (S.hist.q) p.set('q', S.hist.q);
    if (S.hist.filter === 'needs') p.set('filter', 'needs');
    if (S.hist.client) p.set('client', S.hist.client);
    setHashQuietly('#/history' + (p.toString() ? '?' + p : ''));
    const data = await api.get(histQuery(reset ? null : S.hist.nextBefore));
    if (!current(token)) return;
    S.hist.tasks = reset ? data.tasks : S.hist.tasks.concat(data.tasks);
    S.hist.nextBefore = data.nextBefore || null;
    renderHistoryList();
  }
  function renderHistoryList() {
    const box = $('#hist-list');
    if (!box) return;
    const tasks = S.hist.tasks;
    if (!tasks.length) {
      box.innerHTML = `<div class="card" style="margin-top:20px">${S.hist.q || S.hist.client || S.hist.filter === 'needs'
        ? empty('search', S.hist.filter === 'needs' && !S.hist.q && !S.hist.client ? t("没有需要你看的任务") : t("没有找到匹配的任务"), S.hist.filter === 'needs' ? t("失败、卡住或等你处理的任务会出现在这里。") : t("换个关键词，或清除筛选条件。"))
        : empty('history', t("还没有任务"), t("AI 通过 Waymark 完成的任务会按天列在这里，保留天数可以在设置里改。"), `<a class="btn" href="#/agents">${th("连接一个 AI")}</a>`)}</div>`;
      return;
    }
    const groups = [];
    for (const task of tasks) {
      const label = L.dayLabel(task.startedAt);
      if (!groups.length || groups[groups.length - 1].label !== label) groups.push({ label, tasks: [] });
      groups[groups.length - 1].tasks.push(task);
    }
    box.innerHTML = groups.map(group => `<div class="day">${esc(group.label)}</div><div class="card list">${group.tasks.map(task => taskRow(task)).join('')}</div>`).join('')
      + (S.hist.nextBefore ? `<div class="loadmore"><button class="btn" data-act="more-history">${th("显示更早的任务")}</button></div>` : '');
  }
  let searchTimer;
  document.addEventListener('input', event => {
    if (event.target.id !== 'hist-q') return;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { S.hist.q = event.target.value.trim(); loadHistory(S.renderToken, true).catch(failed); }, 250);
  });
  document.addEventListener('change', event => {
    if (event.target.id === 'hist-client') { S.hist.client = event.target.value; loadHistory(S.renderToken, true).catch(failed); }
  });

  /* ---------------- task detail ---------------- */
  async function viewTask(token) {
    paint(token, `<a class="back" href="#/history">${ic('back')}${th("历史")}</a><div class="skeleton" style="height:180px"></div><div class="skeleton"></div>`);
    let detail;
    try { detail = await api.get('/api/tasks/' + encodeURIComponent(S.route.id)); }
    catch (error) {
      if (error.status === 404) { paint(token, `<a class="back" href="#/history">${ic('back')}${th("历史")}</a><div class="card">${empty('history', t("找不到这个任务"), t("它可能已经按保留天数被清理了。"))}</div>`); return; }
      throw error;
    }
    S.detail = detail;
    S.detailShowAll = false;
    paint(token, taskHtml(detail));
  }
  function taskHtml({ task, steps, tabs }) {
    const sites = hosts(task.sites);
    const end = task.endedAt || (isLive(task) ? null : task.lastActivityAt);
    const ordered = steps.slice().reverse();
    const limit = 150;
    const hidden = S.detailShowAll ? 0 : Math.max(0, ordered.length - limit);
    const shown = ordered.slice(hidden);
    const needs = task.needsLook;
    const heroShot = latestShot(task) || steps.find(step => step.screenshot)?.screenshot || '';
    const heroVisual = heroShot
      ? `<button type="button" class="thumb thumb-btn" data-act="shot" data-shot="${esc(heroShot)}"><img src="${esc(shotUrl(heroShot))}" alt=""><span class="zoom-tag">${ic('eye')}${th("点击查看画面")}</span></button>`
      : `<div class="thumb thumb-badge" aria-hidden="true">${C.siteAvatar(sites[0] || task.name, 40)}</div>`;
    return `<a class="back" href="#/history">${ic('back')}${th("历史")}</a>
      <div class="detail-head">
        ${heroVisual}
        <div class="info">
          ${statusPill(task.status)}
          <h1>${esc(L.taskName(task.name))}</h1>
          <div class="meta"><span class="who">${C.avatar(task.client, 18)}${esc(C.label(task.client))}${task.client?.version ? ' ' + esc(task.client.version) : ''}</span><span class="sep"></span><span>${esc(dateTime(task.startedAt))}</span><span class="sep"></span>
            ${isLive(task) ? `<span>${th("已进行")} <span data-elapsed="${esc(task.startedAt)}">${esc(elapsed(task.startedAt))}</span></span>` : `<span>${esc(t("用时 {0}", [duration((Date.parse(end) - Date.parse(task.startedAt)) / 1000)]))}</span>`}
            ${task.profile && task.profile !== 'default' ? `<span class="sep"></span><span>${esc(t("配置 {0}", [task.profile]))}</span>` : ''}</div>
          ${sites.length ? `<div class="chips">${sites.map(site => `<span class="chip">${C.siteAvatar(site, 18)}${esc(site)}</span>`).join('')}</div>` : ''}
          <div class="detail-acts">
            ${isLive(task) ? `<button class="btn" data-act="watch" data-task="${esc(task.id)}">${ic('eye')}${th("查看")}</button><button class="btn ghost danger" data-act="stop" data-task="${esc(task.id)}">${ic('stop')}${th("停止任务")}</button>`
              : finished(task) ? `<button class="btn soft" data-act="make-skill" data-task="${esc(task.id)}">${ic('bookmark')}${th("存成技能")}</button>` : ''}
            <button class="btn ghost" data-act="copy" data-text="${esc(task.id)}" data-msg="${th("已复制任务 ID")}">${ic('copy')}${th("复制任务 ID")}</button>
          </div>
        </div>
      </div>
      <div class="stats">
        <div class="stat"><span>${th("动作")}</span><b>${task.stats?.actions ?? 0}</b></div>
        <div class="stat${task.stats?.failed ? ' bad' : ''}"><span>${th("失败")}</span><b>${task.stats?.failed ?? 0}</b></div>
        <div class="stat"><span>${th("帮你省下")}</span><b>${esc(savedText(task.stats?.secondsSaved || 0))}</b></div>
        <div class="stat"><span>${th("标签")}</span><b>${tabs.length}</b></div>
      </div>
      ${needs ? `<div class="banner ${needs.kind === 'error' ? 'bad' : 'warn'}">${ic(needs.kind === 'error' ? 'alert' : HELP_ICON[needs.kind] || 'hand')}<span class="txt">${esc(needs.reason)}</span>${needs.helpId && isLive(task) ? `<button class="btn primary sm" data-act="help-go" data-help="${esc(needs.helpId)}" data-task="${esc(task.id)}">${th("去处理")}</button>` : ''}</div>` : ''}
      ${tabs.length ? `<h2 class="sec">${th("当时的标签")}<span class="muted" style="font-size:13px;font-weight:500">${tabs.length}</span></h2>
      <div class="tabs-grid">${tabs.map(tab => `<div class="tabcard${tab.error ? ' err' : ''}${tab.open ? '' : ' closed'}">${C.siteAvatar(tab.url, 22)}<div class="txt"><b class="ellipsis" title="${esc(tab.title || C.host(tab.url))}">${esc(tab.title || C.host(tab.url))}</b><small class="ellipsis">${esc(tab.error ? t("打开失败") + ' · ' : '')}${esc(C.host(tab.url))} · ${esc(tab.open ? t("仍打开") : t("已关闭"))}</small></div></div>`).join('')}</div>` : ''}
      <h2 class="sec">${th("每一步")}<span class="muted" style="font-size:13px;font-weight:500">${esc((Number(steps.length) === 1 ? t("共 1 步") : t("共 {0} 步", [steps.length])))}</span></h2>
      <div class="card tl">
        ${hidden ? `<div style="padding:8px 16px 12px 68px"><button class="btn sm" data-act="all-steps">${esc(t("显示更早的 {0} 步", [hidden]))}</button></div>` : ''}
        ${shown.length ? shown.map(stepHtml).join('') : `<div class="empty">${th("这个任务还没有记录到步骤。")}</div>`}
      </div>`;
  }
  function stepHtml(step) {
    const dur = step.durationMs >= 200 ? (step.durationMs >= 1000 ? (step.durationMs / 1000).toFixed(1) + 's' : Math.round(step.durationMs) + 'ms') : '';
    return `<div class="step ${esc(step.status)}">
      <span class="ico">${stepIcon(step.action)}</span>
      <div class="step-body"><div class="what">${esc(L.stepText(step.text))}${step.status === 'started' ? ' …' : ''}</div>
        ${step.url ? `<div class="url" title="${esc(step.url)}">${esc(step.url)}</div>` : ''}
        ${step.error ? `<div class="err">${esc(String(step.error).split('\n')[0].slice(0, 300))}</div>` : ''}</div>
      <div class="step-aside">
        ${step.screenshot ? `<button class="shot" data-act="shot" data-shot="${esc(step.screenshot)}" aria-label="${th("放大截图")}"><img src="${esc(shotUrl(step.screenshot))}" alt="" loading="lazy"></button>` : ''}
        <div class="when-col"><span class="when" title="${esc(new Date(step.at).toLocaleString(I.locale, { hour12: false }))}">${esc(new Date(step.at).toLocaleTimeString(I.locale, { hour12: false }))}</span>${dur ? `<span class="dur">${esc(dur)}</span>` : ''}</div>
      </div></div>`;
  }

  /* ---------------- skills ---------------- */
  async function viewSkills(token) {
    paint(token, `<h1 class="page">${th("技能")}</h1><p class="lede">${th("点一下复制，粘贴给你的 AI，它就会按这个技能去做。")}</p><div class="skeleton"></div>`);
    let skills = [], unavailable = false;
    try { skills = await api.get('/api/skills'); }
    catch (error) { if (error.status === 404) unavailable = true; else throw error; }
    if (!current(token)) return;
    const tip = `<div class="tip">${ic('bulb')}<span>${th("想要新技能？做完一个任务后，跟你的 AI 说")}</span><code>${th("把这个存成 Waymark 技能")}</code><button class="btn ghost sm" data-act="copy" data-text="${th("把这个存成 Waymark 技能")}">${ic('copy')}${th("复制")}</button></div>`;
    paint(token, `<h1 class="page">${th("技能")}</h1><p class="lede">${th("点一下复制，粘贴给你的 AI，它就会按这个技能去做。")}</p>
      <div style="margin:-8px 0 22px"><button class="btn ghost" data-act="manual-skill">${ic('plus')}${th("手动写一个")}</button></div>
      ${skills.length ? `<div class="skills">${skills.map(skillCard).join('')}</div>${tip}`
        : `<div class="card">${empty('skills', t("还没有技能"), unavailable ? t("技能会在 0.9.x 开放。到时候，做完一个任务后可以在历史里点“存成技能”，下次一句话就能让 AI 照做。") : t("做完一个任务后，在历史里点“存成技能”，或者跟 AI 说“把这个存成 Waymark 技能”。下次一句话就能让 AI 照做。"), `<a class="btn" href="#/history">${th("去历史里挑一个任务")}</a>`)}</div>${tip}`}`);
    S.skills = skills;
  }
  function skillCard(skill) {
    const sites = hosts(skill.sites);
    return `<article class="card skill">
      <div class="top">${sites.length ? C.siteAvatar(skill.sites[0], 26) : `<span class="site-av" style="--c:var(--text-3);width:26px;height:26px">${ic('globe')}</span>`}<span class="ellipsis">${esc(sites.join(', ') || t("任意网站"))}</span>
        <button class="icon-btn" data-act="skill-menu" data-skill="${esc(skill.name)}" aria-label="${th("更多操作")}">${ic('more')}</button></div>
      <h3>${esc(skill.description || skill.name)}</h3>
      <div class="use"><code>use the <b>${esc(skill.name)}</b> skill</code><button class="btn" data-act="copy" data-text="use the ${esc(skill.name)} skill" data-msg="${th("已复制，粘贴给你的 AI 即可")}">${ic('copy')}${th("复制")}</button></div>
      <div class="foot"><span>${skill.runs ? esc((Number(skill.runs) === 1 ? t("用过 1 次") : t("用过 {0} 次", [skill.runs]))) + (skill.lastRunAt ? ' · ' + esc(t("上次 {0}", [L.dayLabel(skill.lastRunAt)])) : '') : th("还没用过")}</span><button class="btn ghost sm" data-act="skill-detail" data-skill="${esc(skill.name)}">${th("详情")} ${ic('arrow')}</button></div></article>`;
  }

  /* ---------------- connected AI ---------------- */
  async function viewAgents(token) {
    paint(token, `<h1 class="page">${th("已连接的 AI")}</h1><p class="lede">${th("这些 AI 可以用 Waymark 替你浏览网页。连接之后重启一次那个 AI，它就能看到 Waymark。")}</p><div class="skeleton"></div>`);
    const data = S.clients = await api.get('/api/clients');
    renderNav();
    if (!current(token)) return;
    paint(token, agentsHtml(data));
  }
  function agentsHtml(data) {
    const clients = data.clients || [];
    const connected = clients.filter(client => client.connected);
    const others = clients.filter(client => !client.connected);
    const row = client => {
      const status = client.connected ? t("已连接 · 最近活动 {0}", [client.lastSeen ? L.when(client.lastSeen) : '—'])
        : client.installed ? t("已安装，还没连接 Waymark") : t("这台电脑上没有找到");
      const action = client.connected ? `<span class="state">${ic('check')}${th("已连接")}</span>`
        : client.installed ? `<button class="btn primary sm" data-act="connect" data-kind="${esc(client.kind)}">${th("一键连接")}</button>`
        : `<span class="state off">${th("未安装")}</span>`;
      return `<div class="client"><span class="logo-box">${C.avatar(client, 30)}</span><div class="txt"><b>${esc(client.label || C.meta(client.kind).label)}</b><span>${esc(status)}</span></div>${action}
        <button class="icon-btn" data-act="client-menu" data-kind="${esc(client.kind)}" aria-label="${th("更多操作")}">${ic('more')}</button></div>`;
    };
    return `<h1 class="page">${th("已连接的 AI")}</h1><p class="lede">${th("这些 AI 可以用 Waymark 替你浏览网页。连接之后重启一次那个 AI，它就能看到 Waymark。")}</p>
      <div class="card mcp-card"><div class="t"><span class="ico">${ic('link')}</span>${th("Waymark 的 MCP 地址")}</div>
        <div class="copyline"><code translate="no">${esc(data.mcp)}</code><button class="btn" data-act="copy" data-text="${esc(data.mcp)}">${ic('copy')}${th("复制")}</button></div></div>
      ${connected.length ? `<h2 class="sec count-head">${th("已连接")}<span>${esc(t("{0} 个", [connected.length]))}</span></h2><div class="card list">${connected.map(row).join('')}</div>` : ''}
      ${others.length ? `<h2 class="sec">${th("可以连接")}</h2><div class="card list">${others.map(row).join('')}</div>` : ''}
      <div class="card manual"><span class="ico">${ic('grid')}</span><div class="txt"><b>${th("用的是别的 AI？")}</b><div class="sub" style="font-size:13.5px">${th("只要它支持 MCP（HTTP 传输），手动连接只需要两步。")}</div>
        <ol><li>${th("复制上面的 MCP 地址。")}</li><li>${th("在那个 AI 的 MCP 配置里加一项，名字写 waymark，类型选 HTTP：")}<pre translate="no">{ "mcpServers": { "waymark": { "url": "${esc(data.mcp)}" } } }</pre></li></ol></div>
        <button class="btn" data-act="copy" data-text='${esc(`{ "mcpServers": { "waymark": { "url": "${data.mcp}" } } }`)}'>${ic('copy')}${th("复制配置")}</button></div>`;
  }

  /* ---------------- settings ---------------- */
  const SLOT_ORDER = [['pointer', () => t("鼠标轨迹"), () => t("点击 / 悬停 / 游走")], ['keyboard', () => t("键盘输入"), () => t("打字节奏与纠错")], ['pacing', () => t("操作节奏"), () => t("AI 回得太快时补上人的反应时间")], ['idle', () => t("空闲行为"), () => t("AI 思考时指针做什么")], ['ocr', () => t("验证码识别"), () => t("本地优先，失败才交给 AI")], ['clipboard', () => t("剪贴板"), () => t("AI 复制粘贴走哪里")]];
  const BUILTIN_NAMES = {
    'action.pointer.bezier': () => t("内置贝塞尔轨迹"), 'action.keyboard.human': () => t("拟人打字（默认）"), 'action.keyboard.burst': () => t("混合快打"), 'action.keyboard.fast': () => t("快速输入"),
    'action.pacing.human': () => t("拟人节奏（默认）"), 'action.pacing.off': () => t("立即执行"), 'idle.adaptive': () => t("自适应（默认）"), 'idle.drift': () => t("只悬停不点击"), 'challenge.ocr.ddddocr': () => t("本地 ddddocr"),
    'action.clipboard.virtual': () => t("隔离（默认）"), 'action.clipboard.system': () => t("系统全局")
  };
  const DAYS = [1, 3, 7, 14, 30, 90];
  async function viewSettings(token) {
    paint(token, `<h1 class="page">${th("设置")}</h1><div class="skeleton" style="height:240px;margin-top:24px"></div>`);
    const [settings, storage, uiCfg, behavior] = await Promise.all([
      api.get('/api/settings'),
      api.get('/api/storage').catch(() => null),
      api.get('/api/ui-config').catch(() => S.uiConfig),
      api.get('/api/ui-behavior/insights').catch(() => null),
    ]);
    S.settings = settings;
    S.storage = storage;
    if (uiCfg) applyUiConfig(uiCfg);
    if (behavior) S.behaviorInsights = behavior;
    applyTheme(settings.theme);
    if (!current(token)) return;
    paint(token, settingsHtml(settings, storage));
    const section = S.route.q.get('section');
    if (section) document.getElementById('set-' + section)?.scrollIntoView({ block: 'start' });
  }
  const UI_PRESET_META = [
    ['simple', () => t("极简托管"), () => t("折叠右上角单图标，收起技术指标与侧栏，专注浏览与人工接管。")],
    ['standard', () => t("标准工作台"), () => t("默认平衡体验：保护当前焦点不被后台 AI 抢占，完整开放任务与技能。")],
    ['pro', () => t("高并发舰队"), () => t("宽屏紧凑布局、自动折叠后台标签组、按需截图节流并常驻并发态势条。")],
  ];
  const UI_MODULE_META = [
    ['insights', () => t("数据面板入口")],
    ['skills', () => t("技能库入口")],
    ['agents', () => t("已连接 AI 管理")],
    ['ambientToggle', () => t("侧栏游走与筛选栏")],
    ['fleetHud', () => t("主页高并发舰队态势条")],
    ['behaviorAdvisor', () => t("本机零隐私优化建议")],
  ];
  function adaptiveUiSettingsHtml() {
    const u = S.uiConfig || DEFAULT_UI_CONFIG;
    const mods = u.modules || {};
    const seg = (field, options) => `<div class="seg" role="radiogroup">${options.map(([val, label]) => `<button class="${u[field] === val ? 'on accent' : ''}" data-act="ui-patch" data-field="${field}" data-val="${val}" role="radio" aria-checked="${u[field] === val}">${esc(label())}</button>`).join('')}</div>`;
    return `<h2 class="set" id="set-ui">${th("界面模式与多端适配")}</h2>
      <div class="card group">
        <div class="setting col"><div class="txt"><b>${th("工作台预设")}</b><p>${th("一套软件适配不同使用强度；你也可以直接通过 MCP 工具 ui_config 让 AI 对话式定制界面，实时免刷新生效。")}</p></div>
          <div class="preset-grid">${UI_PRESET_META.map(([id, title, desc]) => `<button class="preset-card${u.preset === id ? ' on' : ''}" data-act="ui-preset" data-preset="${id}"><b>${esc(title())}</b><span>${esc(desc())}</span></button>`).join('')}</div></div>
        <div class="setting col"><div class="txt"><b>${th("右上角工具栏形态")}</b><p>${th("折叠模式下合并为单个工作台图标并聚合待处理提醒；桌面端纯图标支持悬停提示。")}</p></div>
          ${seg('toolbarActions', [['collapsed', () => t("折叠单图标")], ['icons', () => t("纯图标")], ['labeled', () => t("图标带文字")]])}</div>
        <div class="setting col"><div class="txt"><b>${th("多窗口并发焦点与性能保护")}</b><p>${th("高并发运行数十个标签时，保护当前浏览焦点并对后台截图按需节流，消除切回窗口时的主线程卡顿。")}</p></div>
          <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center">
            ${seg('focusPolicy', [['preserve-user', () => t("保护我的焦点")], ['follow-agent', () => t("跟随 AI 新标签")]])}
            ${seg('thumbnailPolicy', [['auto', () => t("自动节流截图")], ['on-demand', () => t("按需省资源截图")], ['always', () => t("每步都截图")]])}
            ${seg('consoleWidth', [['normal', () => t("标准阅读宽度")], ['wide', () => t("宽屏舰队视图")]])}
            ${seg('density', [['comfortable', () => t("舒适间距")], ['compact', () => t("紧凑高密度")]])}
          </div></div>
        <div class="setting col"><div class="txt"><b>${th("按需开关功能模块")}</b></div>
          <div class="mod-grid">${UI_MODULE_META.map(([key, label]) => `<div class="mod-item"><span>${esc(label())}</span><label class="switch"><input type="checkbox" data-ui-mod="${key}"${mods[key] !== false ? ' checked' : ''} role="switch" aria-checked="${mods[key] !== false}"><span></span></label></div>`).join('')}</div></div>
        <div class="setting"><div class="txt"><b>${th("本机零隐私习惯自迭代")}</b><p>${th("仅在本机统计按钮点击频次与并发窗口延迟（绝不记录任何网址、标题或搜索词），主动给出防卡顿与精简建议。")}</p>
          <div class="after" style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn sm" data-act="ui-clear-behavior">${ic('trash')}${th("清空习惯统计")}</button><button class="btn sm" data-act="ui-reset">${th("恢复默认界面")}</button></div></div>
          <label class="switch"><input type="checkbox" id="ui-behavior-enabled"${u.behavior?.enabled !== false ? ' checked' : ''} role="switch" aria-checked="${u.behavior?.enabled !== false}"><span></span></label></div>
      </div>`;
  }
  const toggle = (key, value, disabled) => `<label class="switch"><input type="checkbox" data-set="${key}"${value ? ' checked' : ''}${disabled ? ' disabled' : ''} role="switch" aria-checked="${Boolean(value)}"><span></span></label>`;
  function settingsHtml(s, storage) {
    const showWorking = s.showWorking !== false;
    const theme = s.theme || 'system';
    const total = storage ? storage.totalBytes || (storage.screenshotsBytes + storage.recordingsBytes + storage.auditBytes) : 0;
    const part = (value, color) => total ? `<i style="width:${Math.max(0.5, value / total * 100)}%;background:${color}"></i>` : '';
    const slots = s.slots ? SLOT_ORDER.map(([slot, title, hint]) => {
      const data = s.slots[slot];
      if (!data) return '';
      return `<div><div class="slot-title">${esc(title())}<small>${esc(hint())}</small></div><div class="models">${data.providers.map(provider => {
        const friendly = BUILTIN_NAMES[provider.id]?.();
        return `<button class="model${provider.id === data.active ? ' on' : ''}" data-act="slot" data-slot="${slot}" data-provider="${esc(provider.id)}" aria-pressed="${provider.id === data.active}"><span class="radio"></span><div><b>${esc(friendly || provider.id)} <small class="muted">v${esc(provider.version)}</small></b><span>${esc(friendly ? provider.id : provider.description)}${provider.runtime === 'external-process' ? esc(t(" · 外部进程")) : ''}</span></div></button>`;
      }).join('')}</div></div>`;
    }).join('') : '';
    return `<h1 class="page">${th("设置")}</h1>
      ${adaptiveUiSettingsHtml()}
      <h2 class="set" id="set-ai">${th("AI 工作时")}</h2>
      <div class="card group">
        <div class="setting"><div class="txt"><b>${th("卡住时叫我")}</b><p>${th("AI 需要你登录、输入验证码或确认时，它会停下来等你，并发一条系统通知。关掉后，只在 AI 自己的界面里提示。")}</p>
          <div class="after"><button class="btn sm" data-act="test-notify">${ic('bell')}${th("发一条测试通知")}</button></div></div>${toggle('notifyWhenStuck', s.notifyWhenStuck)}</div>
        <div class="setting"><div class="txt"><b>${th("任务结束时自动收拾")}</b><p>${th("任务结束后，关掉它打开且还留在组里的标签。你拖出组的、自己点开过的标签不会关。")}</p></div>${toggle('tidyOnFinish', s.tidyOnFinish)}</div>
        <div class="setting"><div class="txt"><b>${th("显示 AI 正在操作的页面")}</b><p>${th("AI 正在用的页面四周会亮起任务颜色，右下角有“接管”按钮，随时可以自己来。")}</p></div>${toggle('showWorking', showWorking)}</div>
        <div class="setting child"><div class="txt"><b>${th("AI 操作时锁住我的点击和输入")}</b><p>${th("每个动作进行的一两秒内，挡住你对这个页面的点击和键盘，免得你们互相抢。")}</p></div>${toggle('lockInputWhileWorking', s.lockInputWhileWorking && showWorking, !showWorking)}</div>
        <div class="setting"><div class="txt"><b>${th("禁止跨任务操作")}</b><p>${th("打开后，一个 AI 不能操作另一个任务或你自己的标签，会直接报错。关闭时只给它一个提醒，并记入溯源。")}</p></div>${toggle('forbidCrossTask', s.forbidCrossTask)}</div>
      </div>
      <h2 class="set" id="set-appearance">${th("外观")}</h2>
      <div class="card group">
        <div class="setting col"><div class="txt"><b>${th("主题")}</b><p>${th("跟随系统时，会随操作系统的深浅色切换。")}</p></div>
          <div class="seg" id="theme-seg" role="radiogroup" aria-label="${th("主题")}">${[['light', 'sun', t("浅色")], ['dark', 'moon', t("深色")], ['system', 'monitor', t("跟随系统")]].map(([value, icon, label]) => `<button class="${theme === value ? 'on accent' : ''}" data-act="theme" data-theme="${value}" role="radio" aria-checked="${theme === value}">${ic(icon)}${esc(label)}</button>`).join('')}</div></div>
        <div class="setting"><div class="txt"><b>${th("语言")}</b><p>${th("界面语言，浏览器外壳和这个控制台一起切换。")}</p></div><select class="select" id="language" aria-label="${th("语言")}">${I.codes.map(code => `<option value="${code}" lang="${code}"${code === I.locale ? ' selected' : ''}>${esc(I.languages[code])}</option>`).join('')}</select></div>
      </div>
      <h2 class="set" id="set-storage">${th("历史与存储")}</h2>
      <div class="card group">
        <div class="setting"><div class="txt"><b>${th("任务历史保留")}</b><p>${th("更早的任务、截图和录像会被自动删除。")}</p></div>
          <select class="select" id="history-days" aria-label="${th("任务历史保留")}">${DAYS.map(day => `<option value="${day}"${Number(s.historyDays) === day ? ' selected' : ''}>${esc((Number(day) === 1 ? t("1 天") : t("{0} 天", [day])))}</option>`).join('')}</select></div>
        <div class="setting"><div class="txt"><b>${th("已用空间")}</b>${storage ? `<p>${esc(t("这台电脑上共 {0}：截图 {1}，录像 {2}，溯源记录 {3}。", [bytes(total), bytes(storage.screenshotsBytes), bytes(storage.recordingsBytes), bytes(storage.auditBytes)]))}</p>
          <div class="bar">${part(storage.screenshotsBytes, 'var(--accent)')}${part(storage.recordingsBytes, '#d9822b')}${part(storage.auditBytes, 'var(--ok)')}</div>
          <div class="legend"><span><i style="background:var(--accent)"></i>${th("截图")}</span><span><i style="background:#d9822b"></i>${th("录像")}</span><span><i style="background:var(--ok)"></i>${th("溯源记录")}</span></div>` : `<p>${th("暂时读不到占用情况。")}</p>`}</div>
          <button class="btn" data-act="cleanup">${ic('trash')}${th("立即清理")}</button></div>
      </div>
      <h2 class="set" id="set-profiles">${th("配置与代理")}</h2>
      <div class="card group"><div class="setting col"><div class="txt"><p>${th("每个配置有独立的 Cookie、存储和代理，AI 用 profile 参数选择。在 config/local.json 的 profiles 里增删。")}</p></div>
        <div>${(s.profiles || []).length ? s.profiles.map(profile => `<div class="profile"><span class="sw" style="--c:${esc(/^#[0-9a-f]{3,8}$/i.test(profile.color || '') ? profile.color : '#868e96')}"></span><b>${esc(profile.label || profile.name)}</b><span class="muted" translate="no">${esc(profile.name)}</span><code translate="no">${esc(profile.proxy || t("直连"))}</code></div>`).join('') : `<span class="muted">${th("只有默认配置。")}</span>`}</div></div></div>
      <h2 class="set" id="set-plugins">${th("自动化插件")}</h2>
      <div class="card group">
        <div class="setting"><div class="txt"><b>${th("自主鼠标游走")}</b><p>${th("AI 思考时指针自己活动，做什么由下面的“空闲行为”决定。")}</p></div>${toggle('ambientMouseEnabled', s.ambientMouse?.enabled)}</div>
        ${slots ? `<div class="setting col"><div class="txt"><p>${th("自动化层的每个环节都可以换成你自己的 JS 或 Python 实现（见 docs/plugins.md），在这里切换，溯源记录会写明用的是哪个。")}</p></div><div class="slots">${slots}</div></div>` : ''}
      </div>
      <h2 class="set" id="set-help">${th("帮助")}</h2>
      <div class="card group">
        <div class="setting"><div class="txt"><b>${th("使用指南")}</b><p>${th("一步步教你连接 AI、处理验证、用好任务和技能。")}</p></div><a class="btn" href="https://github.com/guangxiangdebizi/waymark-browser#readme" target="_blank" rel="noopener">${th("打开指南")} ${ic('external')}</a></div>
        <div class="setting"><div class="txt"><b>${th("诊断信息")}</b><p>${th("版本、系统和运行状态，出问题时附在 issue 里。")}</p></div><button class="btn" data-act="diagnostics">${ic('copy')}${th("复制诊断信息")}</button></div>
        <div class="setting col"><div class="txt"><b>${th("快捷键")}</b></div><dl class="keys">
          ${[['Ctrl+T / Ctrl+W', t("新建 / 关闭标签页")], ['Ctrl+L', t("定位地址栏")], ['Ctrl+Tab', t("切换标签页")], ['Ctrl+Shift+A', t("搜索所有标签")], ['Ctrl+Shift+H', t("打开控制台")], ['Ctrl+Shift+B', t("显示 / 隐藏 AI 面板")], ['F12', t("开发者工具")]].map(([key, label]) => `<dt translate="no">${esc(I.shortcutText ? I.shortcutText(key, I.platform) : key)}</dt><dd>${esc(label)}</dd>`).join('')}</dl></div>
      </div>`;
  }
  async function saveSetting(patch, message) {
    try {
      const result = await api.post('/api/settings', patch);
      S.settings = { ...S.settings, ...patch, ...(result && typeof result === 'object' ? result : {}) };
      if (S.settings.ambientMouse && 'ambientMouseEnabled' in patch) S.settings.ambientMouse = { ...S.settings.ambientMouse, enabled: patch.ambientMouseEnabled };
      toast(message || t("已保存"));
      return true;
    } catch (error) { failed(error); return false; }
  }
  document.addEventListener('change', async event => {
    const input = event.target;
    if (input.matches('[data-set]')) {
      const key = input.dataset.set;
      input.setAttribute('aria-checked', String(input.checked));
      const ok = await saveSetting({ [key]: input.checked });
      if (!ok) { input.checked = !input.checked; return; }
      if (key === 'showWorking') { const child = document.querySelector('[data-set="lockInputWhileWorking"]'); if (child) { child.disabled = !input.checked; if (!input.checked) child.checked = false; else child.checked = Boolean(S.settings.lockInputWhileWorking); } }
    } else if (input.matches('[data-ui-mod]')) {
      const mod = input.dataset.uiMod;
      try {
        const res = await api.post('/api/ui-config', { modules: { [mod]: input.checked } });
        if (res?.config) applyUiConfig(res.config);
        toast(t("已保存"));
      } catch (error) { input.checked = !input.checked; failed(error); }
    } else if (input.id === 'ui-behavior-enabled') {
      try {
        const res = await api.post('/api/ui-config', { behavior: { enabled: input.checked } });
        if (res?.config) applyUiConfig(res.config);
        toast(t("已保存"));
      } catch (error) { input.checked = !input.checked; failed(error); }
    } else if (input.id === 'history-days') {
      await saveSetting({ historyDays: Number(input.value) }, t("已保存：保留 {0} 天", [input.value]));
    } else if (input.id === 'language') {
      input.disabled = true;
      if (await saveSetting({ uiLanguage: input.value })) {
        if (MOCK) { const url = new URL(location.href); url.searchParams.set('lang', input.value); location.replace(url.href); }
        else location.reload();
      } else { input.value = I.locale; input.disabled = false; }
    }
  });

  /* ---------------- actions ---------------- */
  const ACTIONS = {
    reload: () => route(),
    'saved-info': (el, event) => {
      event.preventDefault();
      dialog({ title: t("“省下的时间”怎么算"), body: `<p>${th("Waymark 按人自己做每类动作的平均耗时估算（打开一个页面、读一屏内容、填一个表单……），再减去 AI 实际花的时间。这是估计值，不是计时。")}</p><p>${th("估算用的参数在 config 的 insights.assumptions 里，可以按你的习惯调整。")}</p>`,
        actions: [{ label: t("看历史"), value: 'history' }, { label: t("知道了"), value: true, primary: true }] })
        .then(({ value }) => { if (value === 'history') location.hash = '#/history'; });
    },
    async watch(el) {
      try { await api.post(`/api/tasks/${encodeURIComponent(el.dataset.task)}/watch`); toast(t("已切到这个任务的标签")); }
      catch (error) { failed(error); }
    },
    async stop(el) {
      const id = el.dataset.task;
      const task = findTask(id);
      const { value, box } = await dialog({
        title: t("停止“{0}”？", [task?.name || id]),
        body: `<p>${th("停止后，这个 AI 不能再在页面上点击或输入（还能读取）。它会收到 TASK_STOPPED。")}</p><label class="check"><input type="checkbox" id="stop-close" checked>${th("同时关闭这个任务打开的标签")}</label>`,
        actions: [{ label: t("取消"), value: false }, { label: t("停止任务"), value: true, primary: true }]
      });
      if (!value) return;
      const closeTabs = box.querySelector('#stop-close')?.checked ?? false;
      try { await api.post(`/api/tasks/${encodeURIComponent(id)}/stop`, { closeTabs }); toast(t("已停止")); refresh(); }
      catch (error) { failed(error); }
    },
    async 'help-go'(el) {
      // "claim" is optional on the backend; the tab is what matters.
      api.post(`/api/human-help/${encodeURIComponent(el.dataset.help)}/claim`).catch(() => undefined);
      try { await api.post(`/api/tasks/${encodeURIComponent(el.dataset.task)}/watch`); toast(t("已切到需要你处理的页面，处理完点“完成”")); }
      catch (error) { failed(error); }
    },
    async 'help-done'(el) {
      try { await api.post(`/api/human-help/${encodeURIComponent(el.dataset.help)}/resolve`, {}); toast(t("已告诉 AI：你处理好了")); refresh(); }
      catch (error) { failed(error); }
    },
    async 'help-cancel'(el) {
      try { await api.post(`/api/human-help/${encodeURIComponent(el.dataset.help)}/cancel`, {}); toast(t("已取消这次求助")); refresh(); }
      catch (error) { failed(error); }
    },
    async 'make-skill'(el, event) {
      event.stopPropagation();
      const task = findTask(el.dataset.task);
      try {
        const skill = await api.post(`/api/tasks/${encodeURIComponent(el.dataset.task)}/skill`, {});
        toast(t("已存成技能 {0}", [skill?.name || '']));
        location.hash = '#/skills';
      } catch (error) {
        // A task saves under one name (task-<id>): a second click finds it already there.
        if (error.status === 409) { toast(t("这个任务已经存成技能了")); location.hash = '#/skills'; return; }
        if (error.status !== 404) { failed(error); return; }
        const prompt = t("把刚才的任务“{0}”存成 Waymark 技能", [task?.name || el.dataset.task]);
        const { value } = await dialog({ title: t("存成技能"), body: `<p>${th("这个版本还不能直接在这里生成技能。把下面这句话发给做这个任务的 AI，它会帮你存好：")}</p><pre>${esc(prompt)}</pre>`, actions: [{ label: t("关闭"), value: false }, { label: t("复制这句话"), value: true, primary: true }] });
        if (value) copy(prompt);
      }
    },
    copy: el => copy(el.dataset.text || '', el.dataset.msg),
    shot: (el, event) => { event.preventDefault(); if (el.dataset.shot) lightbox(shotUrl(el.dataset.shot)); },
    'more-history': async el => { el.disabled = true; try { await loadHistory(S.renderToken, false); } catch (error) { failed(error); el.disabled = false; } },
    'all-steps': () => { S.detailShowAll = true; $('#view').innerHTML = taskHtml(S.detail); },
    async connect(el) {
      el.disabled = true;
      try {
        const result = await api.post(`/api/clients/${encodeURIComponent(el.dataset.kind)}/connect`, {});
        await dialog({ title: t("已连接 {0}", [C.meta(el.dataset.kind).label]), body: `<p>${esc(result?.message || t("已把 Waymark 写进它的 MCP 配置（原文件已备份）。"))}</p><p>${th("重启一次这个 AI，它就能看到 Waymark。")}</p>` });
        route();
      } catch (error) { failed(error); el.disabled = false; }
    },
    'client-menu': el => {
      const client = S.clients?.clients.find(item => item.kind === el.dataset.kind);
      if (!client) return;
      openMenu(el, [
        client.setupCommand ? { label: t("复制配置"), icon: 'copy', run: () => copy(client.setupCommand) } : null,
        { label: t("手动设置步骤"), icon: 'steps', run: () => dialog({ title: t("手动连接 {0}", [client.label]), body: `<p>${esc(client.configPath ? t("把下面的内容加到 {0}：", [client.configPath]) : t("把下面的内容加到它的 MCP 配置里："))}</p><pre translate="no">${esc(client.setupCommand || `{ "mcpServers": { "waymark": { "url": "${S.clients.mcp}" } } }`)}</pre><p style="margin-top:12px">${th("保存后重启这个 AI。")}</p>` }) },
        client.connected ? { label: t("查看它做过的任务"), icon: 'history', run: () => { location.hash = '#/history?client=' + encodeURIComponent(client.kind); } } : null
      ].filter(Boolean));
    },
    'skill-menu': el => {
      const skill = S.skills?.find(item => item.name === el.dataset.skill);
      if (!skill) return;
      openMenu(el, [
        { label: t("复制使用语句"), icon: 'copy', run: () => copy(`use the ${skill.name} skill`) },
        { label: t("查看 SKILL.md"), icon: 'steps', run: () => ACTIONS['skill-detail'](el) },
        skill.fromTask ? { label: t("查看来源任务"), icon: 'history', run: () => { location.hash = '#/history/' + encodeURIComponent(skill.fromTask); } } : null
      ].filter(Boolean));
    },
    async 'skill-detail'(el) {
      const skill = S.skills?.find(item => item.name === el.dataset.skill);
      if (!skill) return;
      let markdown = skill.markdown;
      if (!markdown) { try { markdown = (await api.get('/api/skills/' + encodeURIComponent(skill.name))).markdown; } catch { /* show what we have */ } }
      dialog({ wide: true, title: skill.name, body: `<p>${esc(skill.description)}</p><p class="muted" style="font-size:13px">${esc(t("位置：skills/{0}/SKILL.md", [skill.name]))}${skill.fromTask ? ' · ' + esc(t("来自任务 {0}", [skill.fromTask])) : ''}</p>${markdown ? `<pre translate="no">${esc(markdown)}</pre>` : ''}`,
        actions: [{ label: t("关闭"), value: false }, { label: t("复制使用语句"), value: true, primary: true }] })
        .then(({ value }) => { if (value) copy(`use the ${skill.name} skill`); });
    },
    'manual-skill': () => {
      const template = `---\nname: my-skill\ndescription: ${t("一句话说明这个技能做什么")}\n---\n\n# ${t("站点")}\n- example.com\n\n# ${t("步骤")}\n1. ...\n\n# ${t("注意")}\n- ...\n`;
      dialog({ wide: true, title: t("手动写一个技能"), body: `<p>${th("在 Waymark 数据目录的 skills/<名字>/SKILL.md 新建文件，按下面的格式写，保存后会出现在这里。")}</p><pre translate="no">${esc(template)}</pre>`,
        actions: [{ label: t("关闭"), value: false }, { label: t("复制模板"), value: true, primary: true }] })
        .then(({ value }) => { if (value) copy(template); });
    },
    async theme(el) {
      const theme = el.dataset.theme;
      applyTheme(theme);
      document.querySelectorAll('#theme-seg button').forEach(button => { const on = button.dataset.theme === theme; button.classList.toggle('on', on); button.classList.toggle('accent', on); button.setAttribute('aria-checked', String(on)); });
      await saveSetting({ theme });
    },
    async slot(el) {
      if (el.classList.contains('on')) return;
      if (await saveSetting({ slots: { [el.dataset.slot]: el.dataset.provider } }, t("已切换：") + (BUILTIN_NAMES[el.dataset.provider]?.() || el.dataset.provider))) {
        el.parentElement.querySelectorAll('.model').forEach(button => { button.classList.toggle('on', button === el); button.setAttribute('aria-pressed', String(button === el)); });
      }
    },
    async 'test-notify'(el) {
      el.disabled = true;
      try { await api.post('/api/human-help', { kind: 'other', reason: t("这是一条测试通知"), test: true }); toast(t("已发送测试通知，看看屏幕角落")); }
      catch (error) { failed(error); }
      setTimeout(() => { el.disabled = false; }, 1500);
    },
    async cleanup(el) {
      const days = S.settings?.historyDays || 7;
      const { value } = await dialog({ title: t("立即清理？"), body: `<p>${esc(t("会删除 {0} 天前的任务、截图和录像。这一步不能撤销。", [days]))}</p>`, actions: [{ label: t("取消"), value: false }, { label: t("清理"), value: true, primary: true }] });
      if (!value) return;
      el.disabled = true;
      try {
        const result = await api.post('/api/storage/cleanup', { olderThanDays: days });
        toast(result?.freedBytes ? t("已清理，释放 {0}", [bytes(result.freedBytes)]) : t("已清理"));
        route();
      } catch (error) { failed(error); el.disabled = false; }
    },
    async diagnostics() {
      let status = null;
      try { status = await api.get('/api/status'); } catch (error) { status = { error: String(error?.message || error) }; }
      const info = { waymark: status?.version, locale: I.locale, userAgent: navigator.userAgent, page: location.origin + location.pathname, theme: store.get('theme', 'system'),
        status: status && { paused: status.paused, degraded: status.degraded, busy: status.busy, tabs: status.tabs, todayActions: status.todayActions, mcp: status.mcp, slots: status.slots && Object.fromEntries(Object.entries(status.slots).map(([key, value]) => [key, value.active])), error: status.error } };
      copy(JSON.stringify(info, null, 2), t("已复制诊断信息"));
    },
    async 'ui-preset'(el) {
      try {
        const res = await api.post('/api/ui-config', { preset: el.dataset.preset });
        if (res?.config) applyUiConfig(res.config);
        if (S.route.name === 'settings') paint(S.renderToken, settingsHtml(S.settings, S.storage));
        toast(t("已切换界面模式"));
      } catch (error) { failed(error); }
    },
    async 'ui-patch'(el) {
      const val = el.dataset.val === 'true' ? true : el.dataset.val === 'false' ? false : el.dataset.val;
      try {
        const res = await api.post('/api/ui-config', { [el.dataset.field]: val });
        if (res?.config) applyUiConfig(res.config);
        if (S.route.name === 'settings') paint(S.renderToken, settingsHtml(S.settings, S.storage));
        toast(t("已保存"));
      } catch (error) { failed(error); }
    },
    async 'ui-reset'() {
      try {
        const res = await api.post('/api/ui-config/reset', { preset: 'standard' });
        if (res?.config) applyUiConfig(res.config);
        if (S.route.name === 'settings') paint(S.renderToken, settingsHtml(S.settings, S.storage));
        toast(t("已恢复默认界面"));
      } catch (error) { failed(error); }
    },
    async 'ui-clear-behavior'() {
      try {
        await api.post('/api/ui-behavior/clear', {});
        S.behaviorInsights = { suggestions: [], totalEvents: 0 };
        toast(t("已清空本机习惯统计"));
      } catch (error) { failed(error); }
    },
    async 'adv-accept'(el) {
      try {
        const res = await api.post('/api/ui-behavior/acknowledge', { id: el.dataset.id, action: 'accepted', apply: true });
        if (res?.config) applyUiConfig(res.config);
        S.behaviorInsights = res?.insights || { suggestions: [] };
        refresh();
        toast(t("已采纳优化建议"));
      } catch (error) { failed(error); }
    },
    async 'adv-dismiss'(el) {
      try {
        const res = await api.post('/api/ui-behavior/acknowledge', { id: el.dataset.id, action: 'dismissed' });
        S.behaviorInsights = res?.insights || { suggestions: [] };
        refresh();
      } catch (error) { failed(error); }
    }
  };
  function findTask(id) {
    return [S.summary?.happeningNow, S.summary?.recent, S.hist?.tasks, S.detail ? [S.detail.task] : null].flat().filter(Boolean).find(task => task.id === id);
  }
  document.addEventListener('click', event => {
    const target = event.target.closest('[data-act]');
    if (target && ACTIONS[target.dataset.act]) { ACTIONS[target.dataset.act](target, event); return; }
    const filter = event.target.closest('#hist-filter [data-filter]');
    if (filter) { S.hist.filter = filter.dataset.filter; syncHistControls(); loadHistory(S.renderToken, true).catch(failed); return; }
    const row = event.target.closest('[data-href]');
    if (row && !event.target.closest('a,button')) location.hash = row.dataset.href;
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Enter' && event.target.matches('.row[data-href]')) location.hash = event.target.dataset.href;
  });
  document.addEventListener('submit', event => {
    if (event.target.id === 'hist-search') { event.preventDefault(); return; }
    if (event.target.id !== 'go') return;
    event.preventDefault();
    const value = $('#go-q').value.trim();
    if (!value) return;
    let url;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) url = value;
    else if (/^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?(\/|$)/.test(value)) url = 'http://' + value;
    else if (!/\s/.test(value) && /^[^\s/]+\.[a-z]{2,}(:\d+)?(\/.*)?$/i.test(value)) url = 'https://' + value;
    else url = 'https://www.bing.com/search?q=' + encodeURIComponent(value);
    location.href = url;
  });

  /* ---------------- live updates ---------------- */
  let refreshTimer;
  /** Re-read what the current page shows, at most every 400 ms. */
  function refresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(async () => {
      const token = S.renderToken;
      try {
        if (S.route.name === 'home') {
          const [summary] = await Promise.all([api.get('/api/summary'), loadHomeExtras()]);
          S.summary = summary;
          S.helps = S.summary.needsLook || [];
          renderNav();
          if (current(token) && !$('#go-q')?.value && document.activeElement?.id !== 'go-q' && $('#layer').hidden) paint(token, homeHtml(S.summary));
        } else if (S.route.name === 'task' && S.detail && $('#layer').hidden) {
          const [detail, summary] = await Promise.all([api.get('/api/tasks/' + encodeURIComponent(S.route.id)), api.get('/api/summary').catch(() => null)]);
          if (summary) { S.summary = summary; renderNav(); }
          S.detail = detail;
          if (current(token)) { const y = scrollY; paint(token, taskHtml(S.detail)); scrollTo(0, y); }
        } else {
          const [helps, summary] = await Promise.all([
            api.get('/api/human-help').catch(() => null),
            api.get('/api/summary').catch(() => null)
          ]);
          if (helps) S.helps = helps.filter(help => help.status === 'pending' || help.status === 'claimed');
          if (summary) S.summary = summary;
          if (helps || summary) renderNav();
        }
      } catch { /* keep what is shown; the next event or poll tries again */ }
    }, 400);
  }
  function onEvent(event) {
    if (event.type === 'connected') { S.live = true; return; }
    if (event.type === 'disconnected') { S.live = false; return; }
    if (event.type === 'ui-config' && event.data) {
      applyUiConfig(event.data);
      if (S.route.name === 'settings' && S.settings) paint(S.renderToken, settingsHtml(S.settings, S.storage));
      else if (S.route.name === 'home') refresh();
      return;
    }
    if (event.type === 'task' && event.data?.id) {
      const task = event.data;
      if (S.route.name === 'history' && S.hist) {
        const index = S.hist.tasks.findIndex(item => item.id === task.id);
        if (index >= 0) { S.hist.tasks[index] = task; const row = document.querySelector(`.row[data-task="${CSS.escape(task.id)}"]`); if (row) row.outerHTML = taskRow(task); }
        else if (!S.hist.q && !S.hist.client && S.hist.filter === 'all') { S.hist.tasks.unshift(task); renderHistoryList(); }
        return;
      }
      if (S.route.name === 'task' && S.route.id !== task.id) return;
      if (S.route.name === 'home') {
        // A step change on a running card is patched in place; anything else re-reads the summary.
        const card = document.querySelector(`.now[data-task="${CSS.escape(task.id)}"]`);
        const known = S.summary?.happeningNow?.find(item => item.id === task.id);
        if (card && known && known.status === task.status && Boolean(known.needsLook) === Boolean(task.needsLook)) {
          Object.assign(known, task);
          const step = card.querySelector('.cur .ellipsis');
          const text = task.status === 'waiting_human' && task.needsLook ? task.needsLook.reason : L.stepText(task.currentStep);
          if (step && text) { step.textContent = text; step.title = text; }
          const img = card.querySelector('.thumb img');
          if (img && latestShot(task) && img.getAttribute('src') !== shotUrl(latestShot(task))) img.src = shotUrl(latestShot(task));
          return;
        }
      }
      refresh();
      return;
    }
    refresh();
  }
  // Running clocks on cards and rows.
  setInterval(() => document.querySelectorAll('[data-elapsed]').forEach(node => { node.textContent = elapsed(node.dataset.elapsed); }), 1000);
  // Relative times ("2 分钟前") go stale; a quiet re-read every minute keeps the home page honest.
  setInterval(() => { if (S.route.name === 'home' && document.visibilityState === 'visible') refresh(); }, 60000);

  async function start() {
    applyTheme(store.get('theme', 'system'));
    applyUiConfig(S.uiConfig);
    api.get('/api/ui-config').then(cfg => { applyUiConfig(cfg); if (S.route.name === 'home') refresh(); }).catch(() => undefined);
    route();
    api.get('/api/summary').then(summary => { S.summary = summary; renderNav(); }).catch(() => undefined);
    api.get('/api/clients').then(data => { S.clients = data; renderNav(); }).catch(() => undefined);
    api.get('/api/human-help').then(data => { S.helps = (data || []).filter(help => help.status === 'pending' || help.status === 'claimed'); renderNav(); }).catch(() => undefined);
    api.get('/api/settings').then(settings => {
      S.settings = settings;
      applyTheme(settings.theme);
      if (!MOCK && settings.uiLanguage && I.normalize(settings.uiLanguage) !== I.locale) location.reload();
    }).catch(() => undefined);
    api.events(onEvent);
  }

  /* ---------------- mock backend (?mock=1, preview.html) ---------------- */
  function mockApi() {
    const MOCK_NOW = Date.parse('2026-12-08T02:30:00Z');
    const FILES = { summary: 'summary', tasks: 'tasks', details: 'task-details', help: 'human-help', clients: 'clients', skills: 'skills', storage: 'storage', settings: 'settings', status: 'status' };
    let db;
    const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/;
    const shift = (value, delta) => {
      if (typeof value === 'string') return ISO.test(value) ? new Date(Date.parse(value) + delta).toISOString() : value;
      if (Array.isArray(value)) return value.map(item => shift(item, delta));
      if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shift(item, delta)]));
      return value;
    };
    async function load() {
      if (db) return db;
      let raw = window.__WAYMARK_MOCK__;
      if (!raw) {
        raw = {};
        await Promise.all(Object.entries(FILES).map(async ([key, file]) => { raw[key] = await (await fetch(`/assets/mock/${file}.json`)).json(); }));
      }
      const data = shift(JSON.parse(JSON.stringify(raw)), Date.now() - MOCK_NOW);
      db = { ...data, tasks: data.tasks.tasks, settings: { ...data.settings, theme: store.get('theme', data.settings.theme), uiLanguage: I.locale } };
      // One task object per id, shared by the list and its detail.
      const byId = new Map(db.tasks.map(task => [task.id, task]));
      for (const detail of Object.values(db.details)) detail.task = byId.get(detail.task.id) || detail.task;
      return db;
    }
    const listeners = new Set();
    const emit = (type, data) => listeners.forEach(listener => listener({ type, data }));
    const now = () => new Date().toISOString();
    const pending = help => help.status === 'pending' || help.status === 'claimed';
    const live = task => task.status === 'working' || task.status === 'waiting_human';
    const byStart = (a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt);
    function summary() {
      const tasks = db.tasks.slice().sort(byStart);
      const clients = db.clients.clients.filter(client => client.connected).map(({ kind, label }) => ({ kind, label }));
      return { ...db.summary, now: now(), working: tasks.filter(live).length, happeningNow: tasks.filter(live), needsLook: db.help.filter(pending), recent: tasks.filter(task => !live(task)).slice(0, 5), connected: clients };
    }
    function tasks(params) {
      const q = (params.get('q') || '').toLowerCase();
      let list = db.tasks.slice().sort(byStart).filter(task =>
        (!q || (task.name + ' ' + task.sites.join(' ')).toLowerCase().includes(q)) &&
        (!params.get('client') || task.client.kind === params.get('client')) &&
        (!params.get('status') || params.get('status').split(',').includes(task.status)) &&
        (params.get('needsLook') !== 'true' || task.status === 'failed' || task.status === 'waiting_human' || Boolean(task.needsLook)) &&
        (!params.get('before') || Date.parse(task.startedAt) < Date.parse(params.get('before'))));
      const limit = Number(params.get('limit')) || 30;
      const page = list.slice(0, limit);
      return { tasks: page, nextBefore: list.length > limit ? page[page.length - 1].startedAt : null };
    }
    const notFound = () => { throw new HttpError(404, 'Not found'); };
    async function get(path) {
      await load();
      await new Promise(resolve => setTimeout(resolve, 120));
      const url = new URL(path, 'http://mock');
      const parts = url.pathname.split('/').filter(Boolean).slice(1);
      const clone = value => JSON.parse(JSON.stringify(value));
      switch (parts[0]) {
        case 'summary': return clone(summary());
        case 'tasks': return clone(parts[1] ? (db.details[parts[1]] || notFound()) : tasks(url.searchParams));
        case 'human-help': return clone(db.help);
        case 'clients': return clone(db.clients);
        case 'skills': return clone(parts[1] ? db.skills.find(skill => skill.name === parts[1]) || notFound() : db.skills);
        case 'storage': return clone(db.storage);
        case 'settings': return clone(db.settings);
        case 'status': return clone(db.status);
        case 'ui-config': return clone(db.uiConfig || DEFAULT_UI_CONFIG);
        case 'ui-behavior': return { totalEvents: 18, windowFocusCount: 6, maxConcurrentTabsSeen: 16, focusP90LagMs: 12, countsByType: {}, routeCounts: {}, suggestions: [] };
        case 'health': return { ok: true, status: 'healthy', livePages: 6, inFlightNavigations: 2, queuedNavigations: 0, eventLoopLagMs: { p90: 4 }, cdpRttP90Ms: 9 };
        case 'insights': return {
          generatedAt: now(), range: { days: Number(url.searchParams.get('days')) || 7 },
          metrics: [
            { id: 'calls', value: 184 }, { id: 'actions', value: 142 }, { id: 'failures', value: 3 }, { id: 'successRate', value: 97.9 },
            { id: 'agents', value: 3 }, { id: 'sessions', value: 9 }, { id: 'tabs', value: 14 },
            { id: 'tokensBrowserIo', value: 64200, estimate: true }, { id: 'tokensReported', value: 0 },
            { id: 'tokensSavedCaptcha', value: 18000, estimate: true }, { id: 'tokensSavedDiffs', value: 42600, estimate: true },
            { id: 'tokensSavedVsScreenshots', value: 54000, estimate: true }, { id: 'tokensSavedBatch', value: 9600, estimate: true },
            { id: 'tokensSavedTruncation', value: 4200 }, { id: 'tokensWastedRedundantSnapshots', value: 800, estimate: true },
            { id: 'ocrRuns', value: 7 }, { id: 'ocrSolved', value: 6 }, { id: 'ocrSuccessRate', value: 85.7 },
            { id: 'pointerPaths', value: 142 }, { id: 'pointerClicks', value: 88 }, { id: 'humanKeystrokes', value: 1920 },
            { id: 'idleMoves', value: 46 }, { id: 'idleScrolls', value: 14 }, { id: 'idleVisits', value: 4 }, { id: 'idleBehaviours', value: 18 },
            { id: 'pacingSeconds', value: 64 }, { id: 'challengesDetected', value: 8 }, { id: 'humanHandoffs', value: 1 }, { id: 'blockedByChallenge', value: 1 },
            { id: 'isolatedPastes', value: 5 }, { id: 'screenshots', value: 36 }, { id: 'snapshots', value: 24 }, { id: 'reads', value: 18 },
            { id: 'thinkSeconds', value: 420 }, { id: 'browserSeconds', value: 190 }, { id: 'waitSeconds', value: 45 }, { id: 'secondsSavedCaptcha', value: 120 }
          ],
          agents: [{ agent: 'claude-code', label: 'Claude Code', sessions: 5, actions: 86, successRate: 98.8, tokensPerSession: 7200 }, { agent: 'codex', label: 'Codex', sessions: 4, actions: 56, successRate: 96.4, tokensPerSession: 5400 }],
          daily: [{ day: '2026-12-07', actions: 54, agents: { 'claude-code': 34, codex: 20 } }, { day: '2026-12-08', actions: 88, agents: { 'claude-code': 52, codex: 36 } }],
          heatmap: Array.from({ length: 7 }, () => Array.from({ length: 24 }, (_, h) => (h >= 9 && h <= 22 ? 3 : 0))),
          tools: [{ tool: 'act', calls: 82, avgMs: 210 }, { tool: 'snapshot', calls: 24, avgMs: 95 }, { tool: 'batch', calls: 8, avgMs: 640 }],
          failures: { byCategory: [{ category: 'timeout', count: 3, example: 'Timeout 5000ms' }] },
          sites: [{ host: 'github.com', navigations: 12, actions: 64, failures: 1, p50NavigateMs: 650, p90NavigateMs: 1200, challenges: 0 }]
        };
        default: return notFound();
      }
    }
    function resolveHelp(id, status) {
      const help = db.help.find(item => item.id === id) || notFound();
      help.status = status;
      if (status !== 'claimed') help.resolvedAt = now();
      const task = db.tasks.find(item => item.id === help.taskId);
      if (task && status !== 'claimed') { task.status = 'working'; delete task.needsLook; task.currentStep = status === 'resolved' ? t("核实页面状态") : t("求助已取消，换个办法继续"); emit('task', task); }
      emit('help', help);
      return { ok: true, help };
    }
    async function post(path, body = {}) {
      await load();
      await new Promise(resolve => setTimeout(resolve, 150));
      const parts = new URL(path, 'http://mock').pathname.split('/').filter(Boolean).slice(1);
      if (parts[0] === 'tasks' && parts[2] === 'stop') {
        const task = db.tasks.find(item => item.id === parts[1]) || notFound();
        task.status = 'stopped'; task.endedAt = now(); delete task.needsLook;
        db.help.filter(help => help.taskId === task.id && pending(help)).forEach(help => { help.status = 'cancelled'; emit('help', help); });
        emit('task', task);
        return { ok: true, closedTabs: body.closeTabs ? task.tabs || 0 : 0 };
      }
      if (parts[0] === 'tasks' && parts[2] === 'watch') return { ok: true };
      if (parts[0] === 'tasks' && parts[2] === 'skill') {
        const task = db.tasks.find(item => item.id === parts[1]) || notFound();
        const skill = { name: 'waymark-' + task.id, description: task.name, sites: task.sites, runs: 0, createdAt: now(), fromTask: task.id };
        db.skills.unshift(skill);
        return skill;
      }
      if (parts[0] === 'human-help' && parts.length === 1) return { ok: true, id: 'test', test: Boolean(body.test) };
      if (parts[0] === 'human-help' && parts[2] === 'resolve') return resolveHelp(parts[1], 'resolved');
      if (parts[0] === 'human-help' && parts[2] === 'cancel') return resolveHelp(parts[1], 'cancelled');
      if (parts[0] === 'human-help' && parts[2] === 'claim') return resolveHelp(parts[1], 'claimed');
      if (parts[0] === 'settings') {
        const { slots, ambientMouseEnabled, ...rest } = body;
        Object.assign(db.settings, rest);
        if (typeof ambientMouseEnabled === 'boolean') db.settings.ambientMouse = { enabled: ambientMouseEnabled };
        for (const [slot, provider] of Object.entries(slots || {})) if (db.settings.slots[slot]) db.settings.slots[slot].active = provider;
        return { ok: true };
      }
      if (parts[0] === 'storage' && parts[1] === 'cleanup') {
        const freed = Math.round(db.storage.recordingsBytes * 0.6);
        db.storage.recordingsBytes -= freed; db.storage.totalBytes -= freed;
        return { ok: true, freedBytes: freed };
      }
      if (parts[0] === 'ui-config') {
        db.uiConfig = { ...(db.uiConfig || DEFAULT_UI_CONFIG), ...body, modules: { ...DEFAULT_UI_CONFIG.modules, ...(db.uiConfig?.modules || {}), ...(body.modules || {}) } };
        emit('ui-config', db.uiConfig);
        return { ok: true, config: db.uiConfig };
      }
      if (parts[0] === 'ui-behavior') return { ok: true, accepted: 1, config: db.uiConfig || DEFAULT_UI_CONFIG, insights: { suggestions: [] } };
      if (parts[0] === 'clients' && parts[2] === 'connect') {
        const client = db.clients.clients.find(item => item.kind === parts[1]) || notFound();
        client.connected = true; client.lastSeen = now();
        return { ok: true, message: t("已把 Waymark 写进 {0}（原文件已备份为 .bak）。", [client.configPath || 'MCP config']) };
      }
      return notFound();
    }
    // Running tasks move on every few seconds, the way /api/events would report them.
    const STEPS = ['点击「下一页」', '读取页面文字 · 11.2 KB', '向下滚动', '打开职位详情', '对比岗位要求与简历', '填写筛选条件', '读取页面结构 · 96 个可交互元素'];
    function events(handler) {
      listeners.add(handler);
      handler({ type: 'connected', data: {} });
      if (events.timer) return;
      events.timer = setInterval(() => {
        if (!db) return;
        for (const task of db.tasks.filter(item => item.status === 'working')) {
          task.currentStep = STEPS[(STEPS.indexOf(task.currentStep) + 1 + Math.floor(Math.random() * 2)) % STEPS.length];
          task.stats.actions += 1; task.lastActivityAt = now();
          emit('task', task);
        }
      }, 3000);
    }
    return { get, post, events };
  }
  /** A drawn stand-in for a screenshot (mock mode only). */
  function mockShot(name) {
    let h = 0;
    for (const ch of name) h = (h * 33 + ch.charCodeAt(0)) >>> 0;
    const palette = ['#5b5bd6', '#0f9d76', '#d9822b', '#c2417a', '#2f80ed', '#7c5cff'];
    const color = palette[h % palette.length];
    const error = name.endsWith(':err');
    const rows = Array.from({ length: 5 }, (_, i) => `<rect x="24" y="${70 + i * 24}" width="${120 + (h >> (i + 2)) % 140}" height="9" rx="4" fill="#d8dbe6"/><rect x="24" y="${82 + i * 24}" width="${60 + (h >> (i + 5)) % 90}" height="6" rx="3" fill="#e9ebf2"/>`).join('');
    const cards = Array.from({ length: 3 }, (_, i) => `<rect x="${330 + (i % 1) * 0}" y="${64 + i * 40}" width="140" height="32" rx="6" fill="#f2f3f8" stroke="#e3e5ec"/>`).join('');
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 496 279"><rect width="496" height="279" fill="#fff"/><rect width="496" height="40" fill="${color}"/><rect x="20" y="14" width="70" height="12" rx="6" fill="#fff" opacity=".85"/><rect x="380" y="12" width="96" height="16" rx="8" fill="#fff" opacity=".35"/>${error ? '<rect x="148" y="90" width="200" height="100" rx="10" fill="#fde8e8"/><circle cx="248" cy="124" r="14" fill="#d14343"/><rect x="198" y="150" width="100" height="9" rx="4" fill="#e7a3a3"/>' : rows + cards}<rect x="24" y="${error ? 220 : 196}" width="86" height="22" rx="6" fill="${color}" opacity=".9"/></svg>`;
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }

  start();
})();
