// The 0.9 desktop shell: tab strip (tabstrip.js), toolbar, the page-zone pieces of DESIGN 1.3/1.4 (takeover bar,
// working ring, "AI is working" capsule) and the side panel (activity of the current tab + "needs you").
// Data: window.agentShell (preload.cts) for tabs and window state, DESIGN 2 APIs through agentShell.apiGet/apiPost,
// live changes through agentShell.onApiEvent (main relays /api/events) with polling as the fallback.
(() => {
  const I = window.WaymarkI18n;
  const { t, th } = I;
  const shell = window.agentShell;
  const L = window.AgentLabels;
  const C = window.WaymarkClients;
  const R = window.WaymarkInstanceRows;
  const { esc, when, dayLabel } = L;
  const { patch } = window.WaymarkPatch;
  const $ = selector => document.querySelector(selector);
  document.documentElement.classList.toggle('mac', I.platform === 'darwin');
  const store = {
    get: (key, fallback) => { try { const value = localStorage.getItem('ab.' + key); return value === null ? fallback : JSON.parse(value); } catch { return fallback; } },
    set: (key, value) => { try { localStorage.setItem('ab.' + key, JSON.stringify(value)); } catch { /* storage unavailable */ } }
  };
  const EXTRA = {
    chevron: '<path d="m4 6 4 4 4-4"/>', alert: '<path d="M8 2.5 14 13H2z"/><path d="M8 6.5v3M8 11.3v.1"/>', search: '<circle cx="7" cy="7" r="4.2"/><path d="m10.2 10.2 3.3 3.3"/>',
    trash: '<path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5"/>', check: '<path d="m3.5 8.5 3 3 6-7"/>', stop: '<rect x="3.5" y="3.5" width="9" height="9" rx="1.5"/>',
    hand: '<path d="M5.5 8V3.8a1 1 0 0 1 2 0V7.5M7.5 7V3a1 1 0 0 1 2 0v4M9.5 7.2V4a1 1 0 0 1 2 0v5.5c0 2.3-1.6 4-3.8 4-1.6 0-2.5-.7-3.4-2L2.7 8.9a1 1 0 0 1 1.5-1.3l1.3 1.2"/>',
    key: '<circle cx="5.5" cy="10.5" r="3"/><path d="m7.7 8.3 5.3-5.3M11 5l1.5 1.5"/>', lock: '<rect x="3.5" y="7" width="9" height="6.5" rx="1.5"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/>',
    console: '<rect x="2" y="2.5" width="12" height="11" rx="2"/><path d="M5.5 2.5v11M8 6h3.5M8 9h2.5"/>', panel: '<rect x="2" y="3" width="12" height="10" rx="2"/><path d="M10 3v10"/>',
    tabs: '<rect x="2.5" y="4" width="11" height="9" rx="1.5"/><path d="M2.5 7h11M6 4v3"/>', eye: '<path d="M1.8 8S4 3.8 8 3.8 14.2 8 14.2 8 12 12.2 8 12.2 1.8 8 1.8 8z"/><circle cx="8" cy="8" r="1.8"/>',
    pause: '<path d="M5.5 3.5v9M10.5 3.5v9"/>', play: '<path d="M5 3.5v9l7-4.5z"/>', target: '<circle cx="8" cy="8" r="5"/><circle cx="8" cy="8" r="1.5"/>'
  };
  const icon = name => EXTRA[name] ? `<svg viewBox="0 0 16 16" aria-hidden="true">${EXTRA[name]}</svg>` : L.icon(name);

  const state = {
    tabs: [], profiles: [], info: null, status: null, online: false, tasks: new Map(), helps: [], working: new Map(), settings: { showWorking: true, lockInputWhileWorking: true },
    uiConfig: { preset: 'standard', toolbarActions: 'collapsed', density: 'comfortable', autoCollapseThreshold: 0, modules: { networkCard: true, ambientToggle: true }, behavior: { enabled: true } },
    events: [], steps: new Map(), filter: store.get('filter', 'all'), showAmbient: store.get('showAmbient', false), panelOpen: true, panelOpenedAt: 0, insets: '', live: false, editing: false,
    controls: new Map(), network: new Map()
  };
  const behaviorQueue = [];
  let behaviorTimer = 0;
  function trackBehavior(type, extra = {}) {
    if (state.uiConfig?.behavior?.enabled === false || !shell.apiPost) return;
    behaviorQueue.push({ type, concurrentTabs: state.tabs.length, ...extra });
    if (behaviorTimer) return;
    behaviorTimer = setTimeout(() => {
      behaviorTimer = 0;
      const events = behaviorQueue.splice(0, 50);
      if (events.length) shell.apiPost('/api/ui-behavior/events', { events }).catch(() => undefined);
    }, 1200);
  }
  function applyUiConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return;
    state.uiConfig = { ...state.uiConfig, ...cfg, modules: { ...state.uiConfig.modules, ...(cfg.modules || {}) } };
    document.body.dataset.preset = state.uiConfig.preset || 'standard';
    document.body.dataset.toolbar = state.uiConfig.toolbarActions || 'collapsed';
    document.body.dataset.density = state.uiConfig.density || 'comfortable';
    $('#open-console').dataset.tip = t("控制台 (Ctrl+Shift+H)");
    $('#panel-toggle').dataset.tip = t("AI 面板 (Ctrl+Shift+B)");
    $('#more').dataset.tip = t("工作台与界面模式");
    const filters = $('#panel-filters');
    if (filters) filters.hidden = state.uiConfig.modules?.ambientToggle === false;
  }
  const active = () => state.tabs.find(tab => tab.active);
  const live = task => task && (task.status === 'working' || task.status === 'waiting_human');
  const pendingHelps = () => state.helps.filter(help => help.status === 'pending' || help.status === 'claimed');
  // CAPTCHA and bot-wall jobs from /api/status: what local OCR and the agent could not clear comes to the person here.
  const OPEN_CHALLENGE = ['detected', 'ocr_running', 'ai_recovery_required', 'human_required', 'human_takeover'];
  const openChallenges = () => (state.status?.challenges || []).filter(job => OPEN_CHALLENGE.includes(job.status));
  const needsCount = () => pendingHelps().length + openChallenges().length;

  /* ---------------- toast / overlay / menus ---------------- */
  function toast(text) {
    const box = $('#toast');
    box.textContent = text;
    box.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { box.hidden = true; }, 2200);
  }
  // Popovers need the page view out of the way (it is drawn above this document). overlay(true) asks main for a still
  // of the page, shows it dimmed under the popover and hides the live view; overlay(false) puts the page back.
  let overlayDepth = 0;
  async function overlay(open) {
    const snap = $('#snapshot');
    if (open) {
      if (overlayDepth++ > 0) return;
      let still = null;
      try { still = shell.overlay ? await shell.overlay(true) : null; } catch { still = null; }
      if (!overlayDepth) return; // closed again meanwhile: the page is there itself
      snap.style.backgroundImage = still ? `url("${String(still).replace(/"/g, '%22')}")` : '';
      snap.hidden = false;
    } else if (overlayDepth > 0 && --overlayDepth === 0) {
      snap.hidden = true;
      snap.style.backgroundImage = '';
      try { await shell.overlay?.(false); } catch { /* the page comes back on the next layout anyway */ }
    }
  }
  $('#snapshot').addEventListener('mousedown', () => { strip.closePop(); closeMenu(); });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') { strip.closePop(); closeMenu(); }
    const ctrl = event.ctrlKey || event.metaKey;
    if (ctrl && event.shiftKey && event.key.toLowerCase() === 'a') { event.preventDefault(); strip.openPop(); }
    if (ctrl && event.shiftKey && event.key.toLowerCase() === 'h') { event.preventDefault(); openConsole(); }
  });
  const ENGINE_LABEL = { chrome: 'Chrome', edge: 'Edge', electron: 'Electron', chromium: 'Chromium', firefox: 'Firefox', camoufox: 'Camoufox', auto: 'Auto' };
  const engineBadge = engine => ENGINE_LABEL[String(engine || '').toLowerCase()] || String(engine || 'Chrome');
  let menuOpen = null, menuAnchor;
  async function openMenu(anchor, items) {
    if (menuOpen) { closeMenu(); return; }
    menuOpen = items;
    await overlay(true);
    if (menuOpen !== items) return; // closed again while the picture of the page was taken
    const box = $('#menu-pop');
    box.innerHTML = items.map((item, index) => {
      if (item.separator) return '<div class="menu-sep"></div>';
      if (item.heading) return `<div class="menu-head">${esc(item.heading)}</div>`;
      const lead = item.color ? `<span class="menu-sw" style="--c:${esc(item.color)}"></span>` : icon(item.icon || 'check');
      const tail = item.count ? `<span class="count">${item.count}</span>` : item.badge ? `<span class="menu-badge">${esc(item.badge)}</span>` : '';
      if (item.html) return `<button role="menuitem" class="${item.cls || ''}"${item.current ? ' aria-current="true"' : ''} data-menu="${index}">${item.html}</button>`;
      return `<button role="menuitem" data-menu="${index}">${lead}<span class="menu-lbl">${esc(item.label)}</span>${tail}</button>`;
    }).join('');
    box.classList.toggle('wide', items.some(item => item.html));
    box.hidden = false;
    const rect = anchor.getBoundingClientRect();
    box.style.top = Math.min(innerHeight - box.offsetHeight - 8, rect.bottom + 6) + 'px';
    const left = rect.left + box.offsetWidth <= innerWidth - 8
      ? Math.max(8, rect.left)
      : Math.max(8, innerWidth - box.offsetWidth - 8);
    box.style.left = left + 'px';
    box.style.right = 'auto';
    box.scrollTop = 0;
    menuAnchor = anchor;
    window.WaymarkMenuKeys(box, closeMenu);
    box.querySelector('button')?.focus();
    box.onclick = event => {
      const button = event.target.closest('[data-menu]');
      if (!button) return;
      closeMenu();
      items[Number(button.dataset.menu)].run();
    };
  }
  function closeMenu() {
    if (!menuOpen) return;
    menuOpen = null;
    const box = $('#menu-pop'), held = box.contains(document.activeElement);
    box.hidden = true;
    if (held) menuAnchor.focus();
    overlay(false);
  }

  /* ---------------- tab strip ---------------- */
  const strip = window.WaymarkTabStrip.create({ shell, t, th, esc, icon, clients: C, overlay, toast, store, openConsole });
  function pushMeta() {
    strip.setMeta({
      tasks: state.tasks,
      helps: pendingHelps(),
      challenges: openChallenges(),
      working: state.working,
      showWorking: state.settings.showWorking !== false,
      autoCollapseThreshold: Number(state.uiConfig?.autoCollapseThreshold || 0),
      accounts: state.profiles.length,
    });
  }

  /* ---------------- the Waymarks of this computer ---------------- */
  // They share this window (#338): the name beside the logo says which one it shows, and the list behind it brings another
  // one here. With one Waymark there is nothing to see of any of this. Main looks at them while the window is there.
  const instances = { items: [], said: '' };
  function renderInstances() {
    const { items, said } = instances, own = items.find(item => item.self), button = $('#instance'), waits = R.waitsIn(items);
    const html = items.length < 2 || !own ? '' : `<span class="ellipsis" translate="no">${esc(said || R.nameOf(own))}</span>${waits ? `<span class="count">${waits}</span>` : ''}${icon('chevron')}`;
    if (button.dataset.html === html) return;
    button.dataset.html = button.innerHTML = html;
    button.hidden = !html;
    button.classList.toggle('busy', Boolean(said));
    button.title = html && t('这台电脑上的 Waymark：现在是 {0}', [R.nameOf(own)]) + (waits ? ' · ' + t('别的那里有 {0} 件事等你', [waits]) : '');
    button.setAttribute('aria-label', button.title);
    strip.relayout();
    if (menuOpen && $('#menu-pop').querySelector('.in-row')) items.forEach((item, index) => { const row = $('#menu-pop').querySelectorAll('.in-row')[index]; if (row) row.innerHTML = instanceRow(item); });
  }
  const instanceRow = item => R.rowHtml(item, { check: icon('check'), starts: true });
  const showInstance = item => item.self || R.show(item, {
    open: async port => (await shell.apiPost(`/api/instances/${port}/open`, {})).opened,
    list: async () => (await shell.apiGet('/api/instances')).items ?? [],
    say: (text, stays) => { instances.said = stays ? t('正在启动') + '…' : ''; renderInstances(); if (text) toast(text); },
    visit: ({ port }) => shell.newTab(`http://127.0.0.1:${port}/home`)
  });
  $('#instance').addEventListener('click', event => openMenu(event.currentTarget, [
    ...instances.items.map(item => ({ html: instanceRow(item), cls: 'in-row' + (item.state === 'stopped' ? ' off' : ''), current: item.self, run: () => showInstance(item) })),
    { separator: true },
    { icon: 'gear', label: t('起名字…'), run: () => openConsole('names') }
  ]));
  shell.onInstances?.(items => { instances.items = items || []; renderInstances(); });

  /* ---------------- toolbar ---------------- */
  function renderToolbar() {
    const tab = active();
    $('#back').disabled = !tab?.canGoBack;
    $('#forward').disabled = !tab?.canGoForward;
    $('#reload').classList.toggle('loading', Boolean(tab?.loading));
    $('#reload').title = tab?.loading ? t("停止加载") : t("重新加载 (Ctrl+R)");
    $('#zoom-tag').hidden = !tab || tab.zoom === 100;
    $('#zoom-tag').textContent = (tab?.zoom ?? 100) + '%';
    // "+" and Ctrl+T stay with the default account whatever is in front, so they say it where that is another one (#415).
    newTabBtn.title = tab?.profile ? `${t("在默认账号里新建标签页 (Ctrl+T)")}\n${t("要在“{0}”里新建，点旁边的箭头", [accountOf(tab)])}` : t("新标签页 (Ctrl+T)");
    newTabBtn.setAttribute('aria-label', newTabBtn.title);
    const failure = tab?.addressFailure;
    const retry = $('#address-retry');
    retry.hidden = !failure;
    if (failure) {
      const reason = failure.code === 'ENGINE_EXITED' ? t('浏览器启动后立即退出。请检查该配置是否已在使用。')
        : failure.code ? t('网页没有打开（{0}）。', [failure.code]) : t('页面打开失败');
      retry.querySelector('span').textContent = t('重试');
      retry.title = reason;
      retry.setAttribute('aria-label', reason + ' ' + t('重试'));
    }
    if (!state.editing) {
      // Do not put a failed destination above an unrelated, still live document.
      const empty = !tab || tab.isHome || tab.url.startsWith('about:blank');
      $('#address').value = failure && (empty || /^(chrome|edge)-error:/.test(tab.url)) ? failure.address : empty ? '' : prettyUrl(tab.url);
      setSiteKind(tab);
    }
    renderPill();
  }
  const accountOf = tab => tab.profileLabel || tab.profile;
  function prettyUrl(url) { try { return decodeURI(url); } catch { return url; } }
  function setSiteKind(tab) {
    const site = $('#site-icon');
    if (!state.editing && tab?.addressFailure) { site.dataset.kind = 'info'; site.title = $('#address-retry').title; return; }
    if (state.editing || !tab || tab.isHome || !tab.url || tab.url.startsWith('about:')) { site.dataset.kind = 'search'; site.title = ''; return; }
    const secure = tab.url.startsWith('https://');
    site.dataset.kind = secure ? 'secure' : 'info';
    site.title = secure ? t("连接是安全的") : t("此连接不是 HTTPS");
  }
  const STATUS_TEXT = { working: () => t("进行中"), waiting_human: () => t("等你处理"), done: () => t("已完成"), idle: () => t("闲置结束"), stopped: () => t("已停止"), failed: () => t("失败") };
  function renderPill() {
    const pill = $('#ai-pill');
    const text = $('#ai-pill-text');
    const tab = active();
    const task = tab?.taskId ? state.tasks.get(tab.taskId) : undefined;
    const client = tab ? strip.clientOf(tab) : null;
    const helps = pendingHelps();
    const needs = needsCount();
    pill.className = 'ai-pill';
    pill.style.removeProperty('--g');
    pill.querySelector('.cl-av')?.remove();
    if (tab && client && (task || tab.owner === 'agent')) {
      pill.classList.add('task');
      pill.style.setProperty('--g', C.color(client));
      const status = task ? task.status : 'working';
      pill.classList.add(status === 'waiting_human' ? 'alert' : status === 'working' ? (state.working.get(tab.id)?.acting ? 'busy' : 'ok') : 'idle');
      pill.querySelector('.dot').insertAdjacentHTML('afterend', C.avatar(client, 18));
      pill.querySelector('.dot').hidden = true;
      text.innerHTML = task ? `<b>${esc(L.taskName(task.name))}</b> · ${esc(STATUS_TEXT[task.status]?.() || task.status)}` : `<b>${esc(C.label(client))}</b> · ${th("打开的标签")}`;
      pill.title = (task ? t("{0} 的任务“{1}”", [C.label(client), L.taskName(task.name)]) + ' · ' + (STATUS_TEXT[task.status]?.() || '') : t("由 {0} 打开", [C.label(client)])) + '\n' + t("点击打开 AI 面板");
      return;
    }
    pill.querySelector('.dot').hidden = false;
    const status = state.status;
    const running = [...state.tasks.values()].filter(live).length;
    let label;
    if (!state.online || !status) { pill.classList.add('alert'); label = t("MCP 未连接"); }
    else if (status.degraded) { pill.classList.add('alert'); label = t("浏览器内核降级中"); }
    else if (needs) { pill.classList.add('alert'); label = (Number(needs) === 1 ? t("1 件事需要你处理") : t("{0} 件事需要你处理", [needs])); }
    else if (status.paused) { pill.classList.add('paused'); label = t("AI 已暂停"); }
    else if (status.busy > 0) { pill.classList.add('busy'); label = running ? (Number(running) === 1 ? t("1 个任务进行中") : t("{0} 个任务进行中", [running])) : t("AI 正在操作"); }
    else { pill.classList.add('ok'); label = running ? (Number(running) === 1 ? t("1 个任务进行中") : t("{0} 个任务进行中", [running])) : status.lastActionAt && Date.now() - Date.parse(status.lastActionAt) < 60000 ? t("AI 刚刚操作过") : t("AI 就绪"); }
    text.textContent = label;
    pill.title = label + '\n' + t("点击打开 AI 面板");
  }
  function renderCounts() {
    const count = needsCount();
    for (const id of ['#console-count', '#more-count']) { $(id).hidden = !count; $(id).textContent = String(count); }
  }

  async function openProfilePicker(anchor) {
    let profiles = state.profiles.length ? state.profiles : (state.settings?.profiles || []);
    if (!profiles.length && shell.listProfiles) {
      try { profiles = await shell.listProfiles(); } catch { /* fallback below */ }
    }
    if (!profiles.length) profiles = [{ name: 'default', label: 'default', color: '#5b5bd6', effectiveEngine: 'chrome' }];
    const here = active(), openIn = profile => () => { shell.newTab(undefined, profile); setTimeout(focusAddress, 60); };
    const items = [
      ...(here?.profile ? [{ icon: 'tab', label: t("在“{0}”里新建标签页", [accountOf(here)]), run: openIn(here.profile) }, { separator: true }] : []),
      { heading: t("选择账号新建标签页") },
      ...profiles.map(p => ({
        color: /^#[0-9a-f]{3,8}$/i.test(p.color || '') ? p.color : '#868e96',
        label: p.name === 'default' ? t("默认账号") : (p.label && p.label !== p.name ? `${p.label} (${p.name})` : p.name),
        badge: engineBadge(p.effectiveEngine || p.engine || 'chrome'),
        run: openIn(p.name)
      })),
      { separator: true },
      { icon: 'console', label: t("账号与代理…"), run: () => openConsole('network') }
    ];
    openMenu(anchor, items);
  }
  const newTabBtn = $('#new-tab');
  let longPressTimer = 0, longPressFired = false, pressOrigin = null;
  const cancelLongPress = () => { clearTimeout(longPressTimer); longPressTimer = 0; pressOrigin = null; };
  newTabBtn.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    longPressFired = false;
    pressOrigin = { x: event.clientX, y: event.clientY };
    clearTimeout(longPressTimer);
    longPressTimer = setTimeout(() => {
      longPressFired = true;
      openProfilePicker(newTabBtn);
    }, 450);
  });
  newTabBtn.addEventListener('pointermove', event => {
    if (pressOrigin && Math.hypot(event.clientX - pressOrigin.x, event.clientY - pressOrigin.y) > 10) cancelLongPress();
  });
  newTabBtn.addEventListener('pointerup', cancelLongPress);
  newTabBtn.addEventListener('pointercancel', cancelLongPress);
  newTabBtn.addEventListener('pointerleave', cancelLongPress);
  newTabBtn.addEventListener('contextmenu', event => { event.preventDefault(); cancelLongPress(); openProfilePicker(newTabBtn); });
  newTabBtn.addEventListener('click', () => {
    if (longPressFired) { longPressFired = false; return; }
    shell.newTab();
    setTimeout(focusAddress, 60);
  });
  $('#new-tab-profiles')?.addEventListener('click', event => { event.preventDefault(); openProfilePicker(event.currentTarget); });
  $('#back').addEventListener('click', () => active() && shell.history(active().id, 'back'));
  $('#forward').addEventListener('click', () => active() && shell.history(active().id, 'forward'));
  $('#reload').addEventListener('click', () => active() && shell.history(active().id, active().loading ? 'stop' : 'reload'));
  $('#home').addEventListener('click', () => active() ? shell.history(active().id, 'home') : shell.newTab());
  $('#zoom-tag').addEventListener('click', () => active() && shell.zoom(active().id, 0));
  const address = $('#address');
  $('#address-retry').addEventListener('click', () => {
    const tab = active();
    if (tab?.addressFailure) shell.navigate(tab.id, tab.addressFailure.address);
  });
  function focusAddress() { address.focus(); address.select(); }
  address.addEventListener('focus', () => { state.editing = true; $('#omnibox').classList.add('focus'); setSiteKind(active()); setTimeout(() => address.select(), 0); });
  address.addEventListener('blur', () => { state.editing = false; $('#omnibox').classList.remove('focus'); renderToolbar(); });
  address.addEventListener('keydown', event => { if (event.key === 'Escape') { state.editing = false; renderToolbar(); address.blur(); } });
  $('#omnibox').addEventListener('submit', event => {
    event.preventDefault();
    const value = address.value.trim();
    if (!value) return;
    const tab = active();
    if (tab) shell.navigate(tab.id, value); else shell.newTab(value);
    state.editing = false;
    address.blur();
  });

  function openConsole(route = '') {
    if (shell.openConsole) shell.openConsole(route);
    else shell.newTab((state.info?.home || '') + (route ? '#/' + route : ''));
  }
  $('#logo').addEventListener('click', () => openConsole());
  $('#open-console').addEventListener('click', () => openConsole(pendingHelps().length ? '' : ''));
  $('#panel-console').addEventListener('click', () => { const task = active()?.taskId; openConsole(task ? 'history/' + encodeURIComponent(task) : ''); });
  $('#panel-toggle').addEventListener('click', async () => {
    const next = !(await shell.getPanel());
    trackBehavior('panel_toggle', { target: next ? 'open' : 'close' });
    await shell.setPanel(next);
  });
  $('#ai-pill').addEventListener('click', async () => { if (!(await shell.getPanel())) { trackBehavior('panel_toggle', { target: 'pill' }); await shell.setPanel(true); } });
  async function switchPreset(preset) {
    try {
      const res = await shell.apiPost('/api/ui-config', { preset });
      if (res?.config) applyUiConfig(res.config);
      trackBehavior('preset_change', { target: preset });
      scheduleRender();
      toast(t("已切换界面模式"));
    } catch (error) { toast(t("操作失败：") + (error?.message || error)); }
  }
  $('#more').addEventListener('click', event => {
    trackBehavior('toolbar_menu_open');
    const cur = state.uiConfig?.preset || 'standard';
    openMenu(event.currentTarget, [
      { icon: 'console', label: t("打开控制台"), count: pendingHelps().length, run: () => openConsole() },
      { icon: 'key', label: t("保存的登录"), run: () => openConsole('settings?section=signins') },
      { icon: 'panel', label: state.panelOpen ? t("隐藏 AI 面板") : t("显示 AI 面板"), run: () => shell.setPanel(!state.panelOpen) },
      { icon: 'tabs', label: t("所有标签"), run: () => strip.openPop() },
      { separator: true },
      { heading: t("界面样式") },
      { icon: cur === 'simple' ? 'check' : 'eye', label: t("简洁"), run: () => switchPreset('simple') },
      { icon: cur === 'standard' ? 'check' : 'console', label: t("标准"), run: () => switchPreset('standard') },
      { icon: cur === 'pro' ? 'check' : 'target', label: t("多任务"), run: () => switchPreset('pro') },
      // Closing the window leaves this one running, so there is another way to end it.
      ...(state.info?.outlivesWindow ? [{ separator: true }, { icon: 'power', label: t("退出 Waymark"), run: () => shell.quit() }] : []),
    ]);
  });

  /* ---------------- page zone: takeover bar, ring, capsule ---------------- */
  const HELP_ICON = { login: 'key', captcha: 'shield', approval: 'check', other: 'hand' };
  function renderPageZone() {
    const tab = active();
    const zone = $('#pagezone');
    const task = tab?.taskId ? state.tasks.get(tab.taskId) : undefined;
    const client = tab ? strip.clientOf(tab) : null;
    const work = tab ? state.working.get(tab.id) : undefined;
    const help = tab ? strip.helpFor(tab) : undefined;
    const color = client ? C.color(client) : 'var(--warn)';
    zone.style.setProperty('--g', color);
    const showWorking = state.settings.showWorking !== false;
    const ring = Boolean(tab && showWorking && (live(task) || work?.acting || work?.takenOver));

    const takeover = $('#takeover');
    takeover.hidden = !help;
    if (help) {
      const claimed = help.status === 'claimed';
      patch(takeover, [{ key: 'ico', html: `<span class="ico">${icon(HELP_ICON[help.kind] || 'hand')}</span>` },
        { key: 'txt', html: `<span class="txt"><b>${esc(t("{0} 需要你：", [help.taskName || C.label(help.client)]))}</b>${esc(help.reason)}<span class="muted">${esc(claimed ? t("处理好后点“完成”，AI 会接着做") : C.label(help.client) + (help.origin ? ' · ' + C.host(help.origin) : ''))}</span></span>` },
        ...(claimed ? [] : [{ key: 'claim', html: `<button class="btn primary" data-help-cmd="claim" data-help="${esc(help.id)}">${th("我来处理")}</button>` }]),
        { key: 'resolve', html: `<button class="btn${claimed ? ' primary' : ''}" data-help-cmd="resolve" data-help="${esc(help.id)}">${icon('check')}${th("完成")}</button>` },
        { key: 'cancel', html: `<button class="btn ghost" data-help-cmd="cancel" data-help="${esc(help.id)}">${th("取消")}</button>` }]);
    }

    $('#ring').hidden = !ring;
    $('#ring').classList.toggle('acting', Boolean(work?.acting));
    const bar = $('#workbar');
    bar.hidden = !ring;
    if (ring) {
      const taken = Boolean(work?.takenOver);
      const locked = Boolean(work?.locked && state.settings.lockInputWhileWorking !== false && !taken);
      const step = L.stepText(work?.step || task?.currentStep);
      patch(bar, [{ key: 'capsule', html: `<div class="capsule${taken ? ' taken' : ''}">${client ? C.avatar(client, 16) : ''}<span class="beat${work?.acting ? ' on' : ''}"></span>
        <span class="txt">${taken ? th("你已接管，AI 在这个页面上暂停") : task?.status === 'waiting_human' ? `<b>${esc(C.label(client))}</b> ${th("在等你处理")}` : `<b>${esc(C.label(client))}</b> ${th("正在操作")}${step ? ' · ' + esc(step) : ''}`}</span>
        ${locked ? `<span class="lock" title="${th("AI 动作进行时会挡住你的点击和输入")}">${icon('lock')}</span>` : ''}
        <button data-f="take" data-takeover="${taken ? 'off' : 'on'}" title="${taken ? th("把页面交还给 AI") : th("暂停 AI 在这个页面上的操作，由你来")}">${taken ? th("交还") : th("接管")}</button></div>` }]);
    }
    const insets = { top: help ? 44 : ring ? 2 : 0, right: ring ? 2 : 0, bottom: ring ? 30 : 0, left: ring ? 2 : 0 };
    const key = `${tab?.id ?? 0}:${JSON.stringify(insets)}`;
    if (key !== state.insets) { state.insets = key; shell.setPageInsets?.(insets); }
  }
  async function helpCommand(id, command) {
    const help = state.helps.find(item => item.id === id);
    if (command === 'claim') {
      // The tab is what matters; a backend without a claim state ignores the call.
      if (help) { help.status = 'claimed'; renderAll(); }
      const tab = state.tabs.find(item => item.id === help?.tabId) || state.tabs.find(item => help?.taskId && item.taskId === help.taskId);
      if (tab) shell.activate(tab.id);
      shell.apiPost(`/api/human-help/${encodeURIComponent(id)}/claim`, {}).catch(() => undefined);
      return;
    }
    try {
      await shell.apiPost(`/api/human-help/${encodeURIComponent(id)}/${command}`, {});
      if (help) help.status = command === 'resolve' ? 'resolved' : 'cancelled';
      toast(command === 'resolve' ? t("已告诉 AI：你处理好了") : t("已取消这次求助"));
    } catch (error) { toast(t("操作失败：") + (error?.message || error)); }
    renderAll();
    loadHelps();
  }
  document.addEventListener('click', event => {
    const help = event.target.closest('[data-help-cmd]');
    if (help) { helpCommand(help.dataset.help, help.dataset.helpCmd); return; }
    const challenge = event.target.closest('[data-challenge-cmd]');
    if (challenge) { challengeCommand(challenge.dataset.challenge, challenge.dataset.challengeCmd); return; }
    const focusJob = event.target.closest('[data-challenge-focus]');
    if (focusJob) { locateChallenge(openChallenges().find(job => job.id === focusJob.dataset.challengeFocus)); return; }
    const reread = event.target.closest('[data-controls]');
    if (reread) { void loadControls(reread.dataset.controls); renderNeeds(); return; }
    const take = event.target.closest('[data-takeover]');
    if (take) { trackBehavior('takeover_click', { target: take.dataset.takeover }); takeover(take.dataset.takeover === 'on'); return; }
    const locate = event.target.closest('[data-locate]');
    if (locate) {
      const helpItem = state.helps.find(item => item.id === locate.dataset.locate);
      const tab = state.tabs.find(item => item.id === helpItem?.tabId) || state.tabs.find(item => helpItem?.taskId && item.taskId === helpItem.taskId);
      if (tab) shell.activate(tab.id);
      else if (helpItem?.origin) shell.focusOrigin(helpItem.origin).then(found => { if (!found) toast(t("没有找到对应的标签页")); });
      return;
    }
    const stop = event.target.closest('[data-stop-task]');
    if (stop) { stopTask(stop.dataset.stopTask); return; }
    const pause = event.target.closest('#pause-btn');
    if (pause) { post('/api/control', { paused: !state.status?.paused }, state.status?.paused ? t("已恢复 AI 自动化") : t("已暂停：AI 的所有操作会被拒绝")); }
  });
  async function takeover(on) {
    const tab = active();
    if (!tab) return;
    if (!shell.takeover) { toast(t("当前内核还不支持接管")); return; }
    try {
      const before = state.working;
      const accepted = await shell.takeover(tab.id, on);
      if (active()?.id !== tab.id) return;
      if (accepted !== true) { toast(t("操作失败：") + (on ? t("接管") : t("交还"))); return; }
      // A new work list may already show another hold, e.g. a task-wide pause after a tab handback.
      if (state.working !== before && Boolean(state.working.get(tab.id)?.takenOver) !== on) return;
      toast(on ? t("已接管：AI 在这个页面上暂停，读取不受影响") : t("已交还给 AI"));
    } catch (error) { if (active()?.id === tab.id) toast(t("操作失败：") + (error?.message || error)); }
  }
  let stopArmed = null;
  async function stopTask(id) {
    // Two clicks: the first arms the button for three seconds (no dialogs in the shell).
    if (stopArmed !== id) {
      stopArmed = id;
      renderPanel();
      setTimeout(() => { if (stopArmed === id) { stopArmed = null; renderPanel(); } }, 3000);
      return;
    }
    stopArmed = null;
    try {
      await shell.apiPost(`/api/tasks/${encodeURIComponent(id)}/stop`, { closeTabs: false });
      const task = state.tasks.get(id);
      if (task) task.status = 'stopped';
      toast(t("已停止：这个任务不能再操作页面"));
    } catch (error) { toast(t("操作失败：") + (error?.message || error)); }
    renderAll();
  }
  async function post(path, body, message) {
    try { await shell.apiPost(path, body); if (message) toast(message); }
    catch (error) { toast(t("操作失败：") + (error?.message || error)); }
    await loadStatus();
    renderPanel();
  }

  /* ---------------- side panel ---------------- */
  function applyPanel(open) {
    if (!open && state.panelOpen && state.panelOpenedAt && Date.now() - state.panelOpenedAt < 1500) {
      trackBehavior('panel_quick_close', { durationMs: Date.now() - state.panelOpenedAt });
    }
    if (open && !state.panelOpen) state.panelOpenedAt = Date.now();
    state.panelOpen = open;
    document.body.classList.toggle('panel-closed', !open);
    $('#panel-toggle').classList.toggle('on', open);
    renderPanel();
    if (open) loadTimeline(true);
  }
  shell.onPanel(applyPanel);
  /* ---------------- challenges (CAPTCHA, bot walls) ---------------- */
  function stepState(job) {
    const order = ['ocr', 'ai', 'human'];
    const now = { detected: 'ocr', ocr_running: 'ocr', ai_recovery_required: 'ai', human_required: 'human', human_takeover: 'human' }[job.status];
    const index = order.indexOf(now);
    return order.map(step => order.indexOf(step) < index ? 'done' : step === now ? 'now' : '');
  }
  // For the person who took over: the controls the page declares, as the browser reports them (GET
  // /api/challenges/:id/controls). Counts of roles only, for the document and its frames; not a kind of challenge, and
  // nothing to locate. A read that fails only changes this text, never the takeover buttons.
  function controlsHtml(job) {
    const got = state.controls.get(job.id);
    let body;
    if (!got || got.loading) body = `<div>${th("正在读取控件…")}</div>`;
    else if (!got.available) body = `<div>${th("暂时无法读取控件信息")}</div>`;
    else {
      const roles = counts => Object.entries(counts.controls).map(([role, count]) => `${role} ${count}`).join(' · ') || t("无声明控件");
      const line = (text, counts, unreadable) => {
        const rest = [counts.canvas ? `canvas ${counts.canvas}` : '', counts.images ? `img ${counts.images}` : '',
          counts.focusableWithoutRole ? t("可聚焦但无角色 {0}", [counts.focusableWithoutRole]) : '', unreadable ? t("无法读取 {0}", [unreadable]) : ''].filter(Boolean).join(' · ');
        return `<div>${text}${rest ? th("；无控件语义：{0}", [rest]) : ''}</div>`;
      };
      const sub = got.subdocuments;
      body = line(th("主文档：{0}", [roles(got.main)]), got.main, 0)
        + (sub.found || sub.read ? line(th("子文档（已读取 {0}/{1}）：{2}", [sub.read, Math.max(sub.found, sub.read), roles(sub)]), sub, sub.unreadable) : '')
        + `<div>${th("只列出浏览器提供的控件类别，不判断验证类型。")}</div>`;
    }
    return `<div class="controls"><b>${th("页面声明的控件")}</b> <button class="link" data-controls="${esc(job.id)}">${th("重新读取")}</button>${body}</div>`;
  }
  async function loadControls(id) {
    const pending = { loading: true };
    state.controls.set(id, pending);
    let got;
    try { got = await shell.apiGet('/api/challenges/' + encodeURIComponent(id) + '/controls'); }
    catch { got = { available: false }; }
    // The takeover ended, or a newer read started, meanwhile: this result is not shown.
    if (state.controls.get(id) !== pending) return;
    state.controls.set(id, got);
    if (state.panelOpen) renderNeeds();
  }
  function challengeCard(job) {
    const steps = stepState(job);
    const actions = [
      `<button class="btn sm" data-challenge-focus="${esc(job.id)}">${icon('target')}${th("定位标签页")}</button>`,
      ['detected', 'ai_recovery_required', 'human_required'].includes(job.status) ? `<button class="btn sm primary" data-challenge-cmd="human_start" data-challenge="${esc(job.id)}">${th("我来处理")}</button>` : '',
      job.status === 'human_takeover' ? `<button class="btn sm primary" data-challenge-cmd="human_complete" data-challenge="${esc(job.id)}">${th("我已完成验证")}</button>` : '',
      `<button class="btn sm ghost" data-challenge-cmd="cancel" data-challenge="${esc(job.id)}">${th("取消")}</button>`
    ].join('');
    return `<div class="need challenge" data-job="${esc(job.id)}">
      <div class="top"><span class="ico">${icon('shield')}</span><b title="${esc(job.origin)}">${esc(C.host(job.origin) || job.origin)}</b><span class="pill ${esc(L.CHALLENGE_TONE[job.status] || '')}">${esc(L.CHALLENGE_LABEL[job.status] || job.status)}</span></div>
      <div class="steps"><span class="${steps[0]}">${th("本地 OCR")}</span><span class="${steps[1]}">${th("AI 处理")}</span><span class="${steps[2]}">${th("人工")}</span></div>
      <p>${esc(L.challengeDetail(job.detail))}</p>
      <div class="meta">${esc(L.KIND_LABEL[job.kind] || job.kind)} · ${th('识别尝试：OCR {0} · AI {1}', [job.ocrAttempts, job.aiAttempts])} · ${esc(when(job.updatedAt))}</div>
      ${job.status === 'human_takeover' ? controlsHtml(job) : ''}
      <div class="acts">${actions}</div></div>`;
  }
  function locateChallenge(job) {
    const id = job && (job.tabId ?? state.tabs.find(tab => tab.pageId === job.pageId)?.id);
    if (id !== undefined) shell.activate(id);
    else toast(t("没有找到对应的标签页"));
  }

  async function challengeCommand(id, command) {
    const job = openChallenges().find(item => item.id === id);
    if (command === 'human_start' && job) locateChallenge(job);
    const messages = { human_start: t("AI 已暂停这个页面，请在页面里完成验证"), human_complete: t("已交还 AI 继续任务"), cancel: t("已取消") };
    await post(`/api/challenges/${encodeURIComponent(id)}/${command}`, {}, messages[command]);
    renderAll();
  }

  function renderNeeds() {
    const box = $('#p-needs');
    const helps = pendingHelps();
    const jobs = openChallenges();
    const held = jobs.filter(job => job.status === 'human_takeover');
    for (const id of [...state.controls.keys()]) if (!held.some(job => job.id === id)) state.controls.delete(id);
    for (const job of held) if (!state.controls.has(job.id)) void loadControls(job.id);
    const total = helps.length + jobs.length;
    box.hidden = !total;
    patch(box, !total ? [] : [{ key: 'title', html: `<div class="p-title"><b>${th("需要你处理")} · ${total}</b></div>` }, ...jobs.map(job => ({ key: 'job:' + job.id, html: challengeCard(job) })), ...helps.map(help => ({ key: 'help:' + help.id, html: `<div class="need">
      <div class="top">${C.avatar(help.client, 18)}<b title="${esc(L.taskName(help.taskName))}">${esc(L.taskName(help.taskName) || C.label(help.client))}</b><span class="pill waiting_human">${esc({ login: t("需要登录"), captcha: t("人机验证"), approval: t("需要你确认"), other: t("需要你帮忙") }[help.kind] || help.kind)}</span></div>
      <p>${esc(help.reason)}${help.origin ? ' · ' + esc(C.host(help.origin)) : ''} · ${esc(when(help.createdAt))}</p>
      <div class="acts"><button class="btn sm" data-locate="${esc(help.id)}">${icon('target')}${th("定位标签")}</button>
        ${help.status === 'claimed' ? '' : `<button class="btn sm primary" data-help-cmd="claim" data-help="${esc(help.id)}">${th("我来处理")}</button>`}
        <button class="btn sm" data-help-cmd="resolve" data-help="${esc(help.id)}">${th("完成")}</button>
        <button class="btn sm ghost" data-help-cmd="cancel" data-help="${esc(help.id)}">${th("取消")}</button></div></div>` }))]);
  }
  function renderTaskCard() {
    const card = html => patch($('#p-task'), [{ key: 'card', html }]);
    const tab = active();
    const status = state.status;
    const task = tab?.taskId ? state.tasks.get(tab.taskId) : undefined;
    const client = tab ? strip.clientOf(tab) : null;
    if (tab && client && task) {
      const work = state.working.get(tab.id);
      const step = task.status === 'waiting_human' && task.needsLook ? task.needsLook.reason : L.stepText(work?.step || task.currentStep);
      card(`<div class="task-card grouped" style="--g:${C.color(client)}">
        <div class="head">${C.avatar(client, 20)}<b title="${esc(L.taskName(task.name))}">${esc(L.taskName(task.name))}</b><span class="pill ${esc(task.status)}">${esc(STATUS_TEXT[task.status]?.() || task.status)}</span></div>
        <div class="now"><span title="${esc(step)}">${esc(step || C.label(client))}</span>${live(task) ? `<span class="t" data-elapsed="${esc(task.startedAt)}">${esc(elapsedText(task.startedAt))}</span>` : ''}</div>
        <div class="acts">
          ${live(task) ? `<button class="btn sm" data-f="take" data-takeover="${work?.takenOver ? 'off' : 'on'}">${icon(work?.takenOver ? 'play' : 'hand')}${work?.takenOver ? th("交还") : th("接管这个页面")}</button>
          <button class="btn sm ghost danger${stopArmed === task.id ? ' primary' : ''}" data-f="stop" data-stop-task="${esc(task.id)}">${stopArmed === task.id ? th("再点一次停止") : icon('stop') + th("停止任务")}</button>` : ''}
        </div></div>`);
      return;
    }
    if (tab && client) {
      card(`<div class="task-card grouped" style="--g:${C.color(client)}"><div class="head">${C.avatar(client, 20)}<b>${esc(t("由 {0} 打开", [C.label(client)]))}</b></div><p>${th("这个标签不属于正在进行的任务。")}</p></div>`);
      return;
    }
    const paused = Boolean(status?.paused);
    card(`<div class="task-card${paused ? ' paused' : ''}">
      <div class="head"><span class="dot ${state.online ? (paused ? 'warn' : 'ok') : 'bad'}"></span><b>${paused ? th("AI 已暂停，浏览器由你控制") : status?.busy ? th("AI 正在操作浏览器") : th("AI 可以操作浏览器")}</b>
        ${state.online ? `<button class="btn sm${paused ? ' primary' : ''}" id="pause-btn" data-f="pause">${icon(paused ? 'play' : 'pause')}${paused ? th("恢复 AI") : th("暂停全部 AI")}</button>` : ''}</div>
      <p>${tab?.isHome ? th("你正在查看 Waymark 控制台。AI 打开网页后的实时操作会显示在对应网页标签的侧栏里。") : tab ? th("这是你自己打开的标签。AI 要在这里点击或输入时，会收到“这是用户的标签”的提醒。") : ''}${status ? ' ' + esc(t("今日 {0} 次动作 · {1} 个标签页", [status.todayActions ?? 0, status.tabs ?? state.tabs.length])) : ''}</p></div>`);
  }
  function elapsedText(fromIso) {
    const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(fromIso)) / 1000));
    const h = Math.floor(seconds / 3600), m = Math.floor(seconds % 3600 / 60), s = seconds % 60;
    return h ? t("{0} 时 {1} 分", [h, m]) : m ? t("{0} 分 {1} 秒", [m, String(s).padStart(2, '0')]) : t("{0} 秒", [s]);
  }
  setInterval(() => document.querySelectorAll('[data-elapsed]').forEach(node => { node.textContent = elapsedText(node.dataset.elapsed); }), 1000);

  // The timeline is the current tab's: its task's steps for a task tab, otherwise audit events on that page.
  async function loadTimeline(force) {
    if (!state.panelOpen) return;
    const tab = active();
    const key = tab ? (tab.taskId ? 'task:' + tab.taskId : 'tab:' + tab.id) : '';
    if (!force && key === loadTimeline.key && Date.now() - (loadTimeline.at || 0) < 1500) { renderTimeline(); return; }
    loadTimeline.key = key;
    loadTimeline.at = Date.now();
    try {
      if (tab?.taskId) {
        const since = turn, detail = await shell.apiGet(`/api/tasks/${encodeURIComponent(tab.taskId)}?timeline=0`);
        state.steps.set(tab.taskId, detail.steps || []);
        if (detail.task) read(detail.task, since);
      } else {
        state.events = await shell.apiGet(`/api/audit/events?limit=200&ambient=${state.showAmbient ? 1 : 0}`);
      }
    } catch { /* the panel says it is offline */ }
    renderTimeline();
  }
  function renderTimeline() {
    const box = $('#timeline');
    const tab = active();
    // Up to 150 rows: drawn again only when one of these changed (the minute is for "x minutes ago").
    const inputs = [state.online, tab?.id, tab?.url, tab?.taskId, tab?.pageId, state.filter, tab?.taskId ? state.steps.get(tab.taskId) : state.events, Math.floor(Date.now() / 60000)];
    if (renderTimeline.drawn && inputs.every((value, index) => value === renderTimeline.drawn[index])) return;
    renderTimeline.drawn = inputs;
    if (!state.online) { patch(box, [{ key: 'offline', html: `<div class="empty"><b>${th("未连接到浏览器内核")}</b>${th("请用 npm run app 启动完整 App")}</div>` }]); return; }
    let rows;
    if (tab?.taskId) {
      // The whole task's steps: an agent often reads in one tab and acts in another.
      rows = (state.steps.get(tab.taskId) || [])
        .map(step => ({ id: step.id, at: step.at, icon: STEP_ICON[step.action] || (step.action?.startsWith('challenge') ? 'shield' : 'globe'), what: L.stepText(step.text), where: step.url ? C.host(step.url) : '', status: step.status, error: step.error, action: step.action }));
    } else {
      const host = tab ? C.host(tab.url) : '';
      const filtered = tab?.isHome
        ? L.collapseStarted(state.events).filter(event => event.action !== 'tabs.list')
        : L.collapseStarted(state.events).filter(event => event.action !== 'tabs.list' && (!tab || tab.pageId != null ? event.pageId === tab?.pageId : [event.before?.url, event.after?.url, event.target?.url].some(url => url && C.host(url) === host)));
      rows = filtered
        .map(event => { const info = L.describe(event, { home: state.info?.home, api: state.info?.api }); return { id: event.id, at: event.timestamp, icon: info.icon, what: info.what, where: L.place(event, { home: state.info?.home, api: state.info?.api }), status: event.status, error: event.error, action: event.action }; });
    }
    rows = rows.filter(row => (state.filter !== 'failure' || row.status === 'failure') && (state.filter !== 'act' || L.ACT_ACTIONS.includes(row.action) || ['click', 'fill', 'type', 'press', 'select', 'navigate', 'tabs.new'].includes(row.action)));
    if (!rows.length) {
      patch(box, [{ key: 'none', html: `<div class="empty"><b>${state.filter === 'failure' ? th("没有失败的动作") : th("这个标签还没有 AI 操作")}</b>${th("AI 在这个标签里打开、点击、读取时，每一步都会出现在这里。")}</div>` }]);
      return;
    }
    const items = [];
    let day = '';
    for (const row of rows.slice(0, 150)) {
      const label = dayLabel(row.at);
      if (label !== day) { day = label; items.push({ key: 'day:' + label, html: `<div class="day">${esc(label)}</div>` }); }
      const kind = row.status === 'failure' ? 'failure' : row.status === 'started' ? 'started' : row.action?.startsWith('challenge') ? 'challenge' : '';
      items.push({ key: row.id, html: `<div class="ev ${kind}"><span class="ico">${icon(row.icon)}</span><div class="main"><div class="what">${esc(row.what)}${row.status === 'started' ? ' …' : ''}</div>${row.where ? `<div class="where">${esc(row.where)}</div>` : ''}${row.error ? `<div class="err">${esc(String(row.error).split('\n')[0].slice(0, 200))}</div>` : ''}</div><span class="when" title="${esc(I.at(row.at, { hour12: false }))}">${esc(when(row.at, true))}</span></div>` });
    }
    patch(box, items);
  }
  const STEP_ICON = { 'tabs.new': 'tab', 'tabs.close': 'tab', click: 'click', hover: 'hover', fill: 'fill', type: 'key', press: 'key', read: 'read', snapshot: 'snapshot', scroll: 'scroll', wait: 'wait', navigate: 'nav', 'session.named': 'tag' };
  function renderNetwork() {
    const box = $('#p-network');
    const tab = active();
    if (!tab || !state.online || !state.panelOpen || state.uiConfig?.modules?.networkCard === false) { box.hidden = true; return; }
    const profile = tab.profile || 'default';
    let entry = state.network.get(profile);
    if (!entry || Date.now() >= entry.expires) {
      entry = { expires: Date.now() + 30000, data: entry?.data };
      state.network.set(profile, entry);
      shell.apiGet(`/api/profiles?profile=${encodeURIComponent(profile)}`).then(data => {
        entry.data = data;
        if ((active()?.profile || 'default') === profile) renderNetwork();
      }).catch(() => undefined);
    }
    const data = entry.data;
    box.hidden = !data?.proxy;
    if (box.hidden) return;
    const egress = data.egress;
    patch(box, [{ key: 'network', html: `<div class="task-card"><div class="head"><b>${th("网络出口")} · ${esc(data.label || profile)}</b>${egress?.mismatch ? `<span class="pill warn">${th("出口不一致")}</span>` : ''}</div>
      <p>${esc(data.proxy)}</p>${egress ? `<p title="${esc(I.at(egress.observedAt))}">${th("国内：{0} · 国外：{1}", [egress.domestic || '—', egress.international || '—'])}</p>` : ''}
      ${data.systemTun?.length ? `<p>${th("系统 TUN：{0}。直连流量仍受系统路由影响。", [data.systemTun.join(', ')])}</p>` : ''}</div>` }]);
  }

  function renderPanel() {
    $('#mcp-dot').className = 'dot ' + (state.online ? (state.status?.degraded ? 'warn' : 'ok') : 'bad');
    $('#mcp-state').textContent = !state.online ? t("MCP 未连接（App 内核未启动或已退出）") : state.status?.degraded ? t("浏览器内核降级中，正在自动恢复") : t("MCP 在线 · {0}", [state.info?.mcp ?? '']);
    $('#panel-console').hidden = Boolean(active()?.isHome);
    if (!state.panelOpen) return;
    renderNeeds();
    renderTaskCard();
    renderNetwork();
    document.querySelectorAll('#filter-chips button').forEach(button => button.classList.toggle('on', button.dataset.filter === state.filter));
    $('#show-ambient').checked = state.showAmbient;
    $('#show-ambient').parentElement.hidden = Boolean(active()?.taskId);
    renderTimeline();
  }
  $('#filter-chips').addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    state.filter = button.dataset.filter;
    store.set('filter', state.filter);
    renderPanel();
  });
  $('#show-ambient').addEventListener('change', event => { state.showAmbient = event.target.checked; store.set('showAmbient', state.showAmbient); loadTimeline(true); });
  $('#copy-mcp').addEventListener('click', () => { shell.copy(state.info?.mcp || ''); toast(t("已复制")); });

  /* ---------------- data ---------------- */
  function renderAll() {
    pushMeta();
    renderToolbar();
    renderCounts();
    renderPageZone();
    renderPanel();
  }
  const scheduleRender = window.WaymarkPace.paced(renderAll);
  async function loadUiConfig() {
    try { applyUiConfig(await shell.apiGet('/api/ui-config')); } catch { applyUiConfig(state.uiConfig); }
  }
  async function loadStatus() {
    try {
      state.status = await shell.apiGet('/api/status');
      if (state.status?.uiConfig) applyUiConfig(state.status.uiConfig);
      if (state.status.uiLanguage && I.normalize(state.status.uiLanguage) !== I.locale) {
        const url = new URL(location.href);
        url.searchParams.set('lang', state.status.uiLanguage);
        location.replace(url.href);
        return;
      }
      state.online = true;
    } catch { state.online = false; }
  }
  // An answer is as old as its question: what an event told of a task after that is newer.
  const told = new WeakMap();
  let turn = 0;
  function read(task, since) { if (!(told.get(state.tasks.get(task.id)) > since)) state.tasks.set(task.id, task); }
  async function loadTasks() {
    const since = turn;
    try {
      const data = await shell.apiGet('/api/tasks?status=working,waiting_human&limit=50');
      for (const task of data.tasks || []) read(task, since);
    } catch { /* older backend: groups fall back to the tab's own client */ }
    // Groups of tasks that already ended still need a name and a grey chip.
    const missing = [...new Set(state.tabs.map(tab => tab.taskId).filter(id => id && !state.tasks.has(id) && !loadTasks.asked.has(id)))];
    if (!missing.length) return;
    for (const id of missing) loadTasks.asked.add(id);
    // All at once: to ask for a single task is to ask for its steps, which are looked for in the ledger.
    try { for (const task of (await shell.apiGet(`/api/tasks?limit=500&ids=${missing.map(encodeURIComponent).join(',')}`)).tasks || []) read(task, since); } catch { /* unknown tasks */ }
  }
  loadTasks.asked = new Set();
  async function loadHelps() {
    try { state.helps = await shell.apiGet('/api/human-help'); } catch { /* keep the last list */ }
    renderAll();
  }
  async function loadSettings() {
    try {
      const settings = await shell.apiGet('/api/settings');
      state.settings = { ...state.settings, ...settings };
      if (Array.isArray(settings.profiles)) state.profiles = settings.profiles;
      const theme = settings.theme;
      if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme; else delete document.documentElement.dataset.theme;
      document.documentElement.dataset.timezone = settings.readerTimezone || settings.uiTimezone || '';
    } catch { /* defaults */ }
  }
  shell.onProfiles?.(list => { if (Array.isArray(list)) state.profiles = list; });
  shell.onTabs(next => {
    const before = active()?.id;
    state.tabs = next;
    strip.setTabs(next);
    if (state.tabs.some(tab => tab.taskId && !state.tasks.has(tab.taskId) && !loadTasks.asked.has(tab.taskId))) loadTasks().then(scheduleRender);
    if (active()?.id === before) scheduleRender();
    else {
      scheduleRender.now();
      if (before !== undefined) trackBehavior('tab_switch');
      loadTimeline(true);
    }
  });
  shell.onCommand(command => {
    if (command === 'focus-address') focusAddress();
    else if (command === 'all-tabs') strip.openPop();
    else if (command === 'open-console') openConsole();
    else if (command.startsWith('console:')) openConsole(command.slice('console:'.length));
  });
  // DESIGN 1.4: which tabs an agent is acting on right now (and whether input is locked or the user took over).
  shell.onWork?.(list => {
    state.working = new Map((list || []).map(item => [item.tabId, item]));
    scheduleRender();
  });
  shell.onWindowFocused?.(({ concurrentTabs } = {}) => {
    const t0 = performance.now();
    requestAnimationFrame(() => {
      trackBehavior('window_focus', { concurrentTabs: concurrentTabs ?? state.tabs.length, lagMs: Math.round(performance.now() - t0) });
    });
  });
  // DESIGN 1.3: open human-help requests, pushed by main (it also raises the system notification).
  shell.onHumanHelp?.(list => { state.helps = list || []; scheduleRender(); });
  let eventTimer;
  shell.onApiEvent?.(event => {
    state.live = true;
    if (event.type === 'ui-config' && event.data) {
      applyUiConfig(event.data);
      scheduleRender();
    } else if (event.type === 'task' && event.data?.id) {
      told.set(event.data, ++turn);
      state.tasks.set(event.data.id, event.data);
      if (active()?.taskId === event.data.id) { clearTimeout(eventTimer); eventTimer = setTimeout(() => loadTimeline(true), 300); }
      scheduleRender();
    } else if (event.type === 'help' && event.data?.id) {
      const index = state.helps.findIndex(help => help.id === event.data.id);
      if (index >= 0) state.helps[index] = { ...state.helps[index], ...event.data }; else state.helps.push(event.data);
      scheduleRender();
    } else if (event.type === 'status') {
      state.status = { ...state.status, ...event.data };
      scheduleRender();
    } else if (event.type === 'changed') { if (event.data?.of === 'settings') loadSettings().then(renderAll); }
    else if (event.type === 'disconnected') state.live = false;
  });

  async function init() {
    applyUiConfig(state.uiConfig);
    state.info = await shell.info();
    $('#logo').title += ` · Waymark ${state.info.version}`;
    applyPanel(await shell.getPanel());
    state.tabs = await shell.list();
    strip.setTabs(state.tabs);
    renderToolbar();
    await Promise.all([loadUiConfig(), loadSettings(), loadStatus(), loadTasks()]);
    try { state.helps = await shell.apiGet('/api/human-help'); } catch { /* none */ }
    renderAll();
    loadTimeline(true);
    // Status stays polled (it is also the "is the kernel up" check); tasks and help come over onApiEvent when main
    // relays /api/events, and are re-read here only as the fallback.
    setInterval(async () => {
      await loadStatus();
      if (!state.live) { await loadTasks(); try { state.helps = await shell.apiGet('/api/human-help'); } catch { /* keep */ } }
      renderAll();
      if (state.panelOpen && !state.live) loadTimeline(true);
    }, 4000);
    setInterval(loadSettings, 30000);
  }
  init();
  window.WaymarkShell = { strip, state };
})();
