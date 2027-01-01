// The console (/home): the router, what its pages share, and the pages without a file of their own: a task, skills,
// connected agents and settings. Where things are is in console-places.js, the lists are on console-list.js.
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
  const release = boot.version ? `Waymark ${boot.version}` : 'Waymark';
  const query = new URLSearchParams(location.search);
  const MOCK = query.get('mock') === '1' || Boolean(window.__WAYMARK_MOCK__);
  const store = {
    get: (key, fallback) => { try { const value = localStorage.getItem('wm.' + key); return value === null ? fallback : JSON.parse(value); } catch { return fallback; } },
    set: (key, value) => { try { localStorage.setItem('wm.' + key, JSON.stringify(value)); } catch { /* storage unavailable */ } }
  };

  /* ---------------- icons ---------------- */
  const ICONS = {
    info: '<circle cx="8" cy="8" r="5.5"/><path d="M8 7.4v3.2M8 5.3v.1"/>',
    fold: '<path d="m4 6 4 4 4-4"/>',
    play: '<path d="M5 3.4v9.2l7.2-4.6z"/>',
    pause: '<path d="M5.5 3.5v9M10.5 3.5v9"/>',
    calendar: '<rect x="2" y="3.5" width="12" height="10.5" rx="2"/><path d="M5 2v3m6-3v3M2 7h12M5 10h2m2 0h2"/>',
    home: '<path d="M2.5 7.2 8 2.8l5.5 4.4V13a.5.5 0 0 1-.5.5H10V10H6v3.5H3a.5.5 0 0 1-.5-.5z"/>',
    history: '<path d="M2.7 8a5.3 5.3 0 1 0 1.6-3.8M2.5 2.5v2.4h2.4M8 5v3.2l2 1.3"/>',
    skills: '<path d="M4 2.5h8a.5.5 0 0 1 .5.5v10.5L8 11l-4.5 2.5V3a.5.5 0 0 1 .5-.5z"/>',
    sliders: '<path d="M2.5 4.5h6M11.5 4.5h2M2.5 11.5h2M7.5 11.5h6"/><circle cx="10" cy="4.5" r="1.5"/><circle cx="6" cy="11.5" r="1.5"/>',
    menu: '<rect x="2" y="3" width="12" height="10" rx="2"/><path d="M6 3v10"/>',
    plug: '<path d="M6 2.5v3M10 2.5v3M4 5.5h8v2a4 4 0 0 1-8 0zM8 11.5v2"/>',
    gear: '<circle cx="8" cy="8" r="2"/><path d="M8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M3.6 12.4l1.1-1.1M11.3 4.7l1.1-1.1"/>',
    search: '<circle cx="7" cy="7" r="4.2"/><path d="m10.2 10.2 3.3 3.3"/>',
    'list-search': '<path d="M2.5 4h11M2.5 8h4M2.5 12h4"/><circle cx="10.6" cy="9.8" r="2.4"/><path d="m12.4 11.6 1.6 1.6"/>',
    pause: '<path d="M5.5 3.5v9M10.5 3.5v9"/>',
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
    folder: '<path d="M2.5 4.5h4l1.2 1.5h5.8v7h-11z"/>',
    download: '<path d="M8 2.5v7.5M4.8 7 8 10.2 11.2 7M3 13.5h10"/>',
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
    gauge: '<path d="M2.8 11a5.5 5.5 0 1 1 10.4 0"/><path d="m8 9 2.5-3"/>',
    chat: '<path d="M3.5 3h9A1.5 1.5 0 0 1 14 4.5v5a1.5 1.5 0 0 1-1.5 1.5H8L4.8 13.5V11H3.5A1.5 1.5 0 0 1 2 9.5v-5A1.5 1.5 0 0 1 3.5 3z"/><path d="M5.2 6h5.6M5.2 8.2h3.4"/>',
    up: '<path d="M8 13V3.5M3.8 7.5 8 3.3l4.2 4.2"/>',
    edit: '<path d="M10.5 3 13 5.5 6 12.5H3.5V10z"/>',
    list: '<path d="M3 4h10M3 8h10M3 12h7"/>'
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
  const clock = iso => I.at(iso, { hour: '2-digit', minute: '2-digit', hour12: false });
  const dateTime = iso => I.at(iso, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
  function savedText(seconds) {
    const hours = seconds / 3600;
    return hours >= 1 ? t("{0} 小时", [hours >= 10 ? Math.round(hours) : Math.round(hours * 10) / 10]) : t("{0} 分钟", [Math.max(0, Math.round(seconds / 60))]);
  }
  const hosts = sites => (sites || []).map(C.host).filter(Boolean);
  const shotUrl = name => !name ? '' : name.startsWith('mock:') ? mockShot(name) : name.startsWith('data:') ? name : '/api/audit/screens/' + encodeURIComponent(name);
  /** A finger and no mouse: whoever holds this screen is not at the computer the windows are on (#230). */
  const AWAY = matchMedia('(pointer: coarse) and (hover: none)');
  function openLiveView(page) {
    if (!page) { toast(t("这个任务现在没有打开的网页")); return; }
    location.href = `/copilot/${page}?back=${encodeURIComponent(location.hash || '#/')}`;
  }
  /** The page of a task as a live picture one can touch, in this browser. */
  const openLive = async task => openLiveView((await api.post(`/api/tasks/${encodeURIComponent(task)}/watch`, { show: false })).page);
  /** The page where the person is: its own window at the computer, the live view elsewhere or where there is no window. */
  async function showTask(task, said) {
    if (AWAY.matches) { await openLive(task); return; }
    const shown = await api.post(`/api/tasks/${encodeURIComponent(task)}/watch`);
    if (shown?.window === false) openLiveView(shown.page); else toast(said);
  }
  async function showTab(id) {
    const { page, window } = await api.post('/api/tabs/activate', { id, show: !AWAY.matches });
    if (window) toast(t("已在 Waymark 窗口里打开")); else openLiveView(page);
  }
  async function arrangeWindows(layout) {
    try {
      const result = await api.post('/api/windows', { action: 'arrange', layout });
      toast(result.complete ? t("已排列 {0} 个窗口", [result.arranged]) : t("已排列 {0} 个窗口，请检查其余窗口的大小限制。", [result.arranged]));
    } catch (error) { failed(error); }
  }
  // A picture may be gone: kept for some days only, or not readable (#228). Then the site's sign stands there, as where there never was one.
  document.addEventListener('error', event => {
    const img = event.target;
    if (!(img instanceof HTMLImageElement) || img.dataset.site === undefined) return;
    const instead = document.createElement('span');
    instead.className = 'ph';
    instead.innerHTML = C.siteAvatar(img.dataset.site, Number(img.dataset.size) || 22);
    img.replaceWith(instead);
  }, true);
  const latestShot = task => (task.thumbnails || [])[task.thumbnails.length - 1];
  function greeting() {
    const hour = Number(new Date().toLocaleString('en-US', { timeZone: I.zone(), hour: 'numeric', hourCycle: 'h23' }));
    if (hour >= 5 && hour < 11) return t("早上好");
    if (hour >= 11 && hour < 13) return t("中午好");
    if (hour >= 13 && hour < 18) return t("下午好");
    if (hour >= 18 && hour < 23) return t("晚上好");
    return t("夜深了");
  }

  /* ---------------- data ---------------- */
  class HttpError extends Error { constructor(status, message, data) { super(message); this.status = status; this.reason = data?.reason; this.code = data?.code; this.data = data; } }
  /** The words for no answer at all. What a browser says of it ("Failed to fetch") is no language of this page, and helps nobody. */
  async function reach(path, options) {
    try { return await fetch(path, options); }
    catch (error) { if (error.name === 'AbortError') throw error; throw new HttpError(0, t('没有收到 Waymark 的回答。确认它还在运行，再试一次。')); }
  }
  const sent = method => async (path, body) => {
    const response = await reach(path, { method, headers: { 'content-type': 'application/json', accept: 'application/json', 'x-waymark-local-settings': 'console' }, body: JSON.stringify(body ?? {}) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new HttpError(response.status, data.error || 'HTTP ' + response.status, data);
    return data;
  };
  const realApi = {
    async get(path, options) {
      const response = await reach(path, { headers: { accept: 'application/json' }, ...options });
      if (!response.ok) { const data = await response.json().catch(() => ({})); throw new HttpError(response.status, data.error || 'HTTP ' + response.status, data); }
      return response.json();
    },
    post: sent('POST'), patch: sent('PATCH'), del: sent('DELETE'), file: path => reach(path),
    /**
     * Live changes. A browser keeps six connections to one address, for all its tabs together, so a stream in every
     * console tab left none for the seventh. One tab holds the stream and passes on what comes; when it closes, the
     * lock goes to another.
     */
    events(handler) {
      const channel = navigator.locks && typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('wm-events') : undefined;
      if (!channel) { realApi.stream(handler); return; }
      channel.onmessage = event => handler(event.data);
      const asked = Date.now();
      navigator.locks.request('wm-events', () => {
        // Another tab had it until now: what came while the stream changed hands nobody has heard.
        if (Date.now() - asked > 1000) handler({ type: 'disconnected', data: {} });
        realApi.stream(message => { handler(message); channel.postMessage(message); });
        return new Promise(() => { /* held until the tab goes */ });
      }).catch(() => realApi.stream(handler));
    },
    stream(handler) {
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
        for (const type of ['task', 'task-removed', 'help', 'status', 'summary', 'ui-config', 'sync', 'downloads', 'assistant', 'changed', 'safety.confirm_required', 'safety.confirm_resolved']) source.addEventListener(type, forward(type));
        source.onmessage = event => { try { const message = JSON.parse(event.data); if (message && message.type) handler(message); } catch { /* keep-alive */ } };
      };
      // Without /api/events (an older backend, or the stream dropped) the current page is re-read every 5 s instead.
      const startPolling = () => { if (!poll) poll = setInterval(() => handler({ type: 'summary', data: {} }), 5000); };
      open();
    }
  };
  const api = MOCK ? mockApi() : realApi;
  /** Without the estimate of saved tokens: no page here shows it, and a month of the ledger is gone through for it. */
  const SUMMARY = '/api/summary?savings=0';

  const DEFAULT_UI_CONFIG = {
    preset: 'standard', toolbarActions: 'collapsed', density: 'comfortable', consoleWidth: 'auto', guidance: 'auto',
    focusPolicy: 'preserve-user', thumbnailPolicy: 'auto', autoOpenPanel: true, autoCollapseThreshold: 0,
    modules: { assistant: true, insights: true, skills: true, agents: true, networkCard: true, ambientToggle: true, fleetHud: false, behaviorAdvisor: true },
    behavior: { enabled: true, cooldownHours: 72 }
  };
  const S = {
    route: { name: 'home' }, summary: null, clients: null, settings: null, helps: [], detail: null, live: true,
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
    document.documentElement.dataset.width = S.uiConfig.consoleWidth || 'auto';
    places.guide();
    renderNav();
  }

  /* ---------------- shell helpers ---------------- */
  /** A word on what happened; `act` ({ label, run }) takes it back, and stays long enough to be reached. */
  function toast(text, act) {
    const box = $('#toast');
    box.textContent = text;
    box.hidden = false;
    if (act) {
      const button = Object.assign(document.createElement('button'), { type: 'button', textContent: act.label });
      button.onclick = () => { box.hidden = true; act.run(); };
      box.append(button);
    }
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { box.hidden = true; }, act ? 8000 : 2600);
  }
  async function copy(text, message) {
    try { await navigator.clipboard.writeText(text); }
    catch {
      const area = Object.assign(document.createElement('textarea'), { value: text });
      area.style.position = 'fixed'; area.style.opacity = '0';
      document.body.append(area); area.select();
      let copied = false;
      try { copied = document.execCommand('copy'); } catch { /* let the person select the text below */ }
      area.remove();
      if (!copied) {
        const existing = document.querySelector('#layer:not([hidden]) pre');
        if (existing && existing.textContent === text) {
          const range = document.createRange();
          range.selectNodeContents(existing);
          window.getSelection().removeAllRanges();
          window.getSelection().addRange(range);
          toast(t('复制失败，请手动复制。'));
        } else await dialog({ title: t('复制失败，请手动复制。'), body: `<pre translate="no">${esc(text)}</pre>` });
        return;
      }
    }
    toast(message || t("已复制"));
  }
  const failed = error => toast(t("操作失败：") + (error?.message || error));
  const confirmPanel = window.WaymarkConfirm({ api, toast, failed, elsewhere: id => assistant.asks(id) });

  let layerResolve;
  /** What is asked comes before the page: behind it nothing is reached by Tab, a press or a screen reader. */
  function openLayer(html) {
    // Dismiss only the previous action's message. The new dialog can still report errors.
    clearTimeout(toast.timer);
    $('#toast').hidden = true;
    closeLayer.focus = document.activeElement;
    const layer = $('#layer');
    layer.innerHTML = html;
    layer.hidden = false;
    $('#app').inert = true;
    return layer;
  }
  function closeLayer(value) {
    const layer = $('#layer');
    if (layer.hidden) return;
    layer.hidden = true;
    layer.innerHTML = '';
    $('#app').inert = false;
    const resolve = layerResolve; layerResolve = undefined;
    resolve?.(value);
    closeLayer.focus?.focus?.();
  }
  /** A modal; resolves with the value of the button pressed (undefined when dismissed) and the dialog element. */
  /** An action with `submit` sends the form of that id: whatever ends a dialog stands beside Cancel, and the last of them is what one came for (#481). */
  function dialog({ title, body = '', actions = [{ label: t("知道了"), value: true, primary: true }], wide }) {
    closeMenu();
    closeLayer();
    const layer = openLayer(`<div class="dialog" tabindex="-1" role="dialog" aria-modal="true" aria-labelledby="dlg-title"${wide ? ' style="width:min(760px,100%)"' : ''}>
      <h3 id="dlg-title">${esc(title)}</h3>${body}
      <div class="acts">${actions.map((action, index) => `<button class="btn${action.primary ? ' primary' : ''}${action.danger ? ' danger' : ''}"${action.id ? ` id="${action.id}"` : ''}${action.submit ? ` form="${action.submit}"` : ` type="button" data-dlg="${index}"`}>${esc(action.label)}</button>`).join('')}</div></div>`);
    const box = layer.querySelector('.dialog'), button = box.querySelector('.btn.primary') || box.querySelector('.btn');
    // A long result has its buttons at its end, and is read from its beginning (#354).
    const inSight = button && button.getBoundingClientRect().bottom <= Math.min(innerHeight, box.getBoundingClientRect().bottom);
    (inSight ? button : box).focus({ preventScroll: true });
    return new Promise(resolve => {
      layerResolve = value => resolve({ value, box });
      // Text marked with the mouse may be let go outside the dialog: only a press that began there closes it.
      let from;
      layer.onpointerdown = event => { from = event.target; };
      layer.onclick = event => {
        const button = event.target.closest('[data-dlg]');
        if (button) closeLayer(actions[Number(button.dataset.dlg)].value);
        else if (event.target === layer && from === layer) closeLayer(undefined);
      };
    });
  }
  function lightbox(src) {
    openLayer(`<img class="lightbox" src="${esc(src)}" alt="">`).onclick = () => closeLayer();
  }
  let menuBox, menuAnchor;
  function closeMenu() {
    const held = menuBox?.contains(document.activeElement);
    menuBox?.remove(); menuBox = undefined;
    if (held) menuAnchor.focus({ preventScroll: true });
  }
  /** `note` is one line about what the menu belongs to; it is read out with the menu and cannot be chosen. An item with
   *  `html` draws itself. `left`: the menu begins where the anchor does, and not ends there. */
  function openMenu(anchor, items, note = '', { left = false, cls = '' } = {}) {
    const again = menuBox && menuAnchor === anchor;
    closeMenu();
    if (again) return undefined; // the button of an open menu closes it
    menuAnchor = anchor;
    menuBox = document.createElement('div');
    menuBox.className = `menu ${cls}`;
    menuBox.setAttribute('role', 'menu');
    if (note) menuBox.setAttribute('aria-describedby', 'menu-note');
    menuBox.innerHTML = (note ? `<p class="menu-note" id="menu-note">${esc(note)}</p>` : '') + items.map((item, index) => `<button role="menuitem" class="${item.cls || (item.danger ? 'danger' : '')}"${item.current ? ' aria-current="true"' : ''} data-menu="${index}">${item.html || (item.icon ? ic(item.icon) : '') + esc(item.label)}</button>`).join('');
    document.body.append(menuBox);
    const rect = anchor.getBoundingClientRect(), width = menuBox.offsetWidth, height = menuBox.offsetHeight;
    menuBox.style.left = Math.max(8, Math.min(innerWidth - width - 8, left ? rect.left : rect.right - width)) + 'px';
    // Under its button, else above it; where neither has the room, over it and in sight (a phone held sideways).
    const lowest = innerHeight - height - 8, above = rect.top - height - 6;
    menuBox.style.top = (rect.bottom + 6 <= lowest ? rect.bottom + 6 : above >= 8 ? above : lowest) + 'px';
    window.WaymarkMenuKeys(menuBox, closeMenu);
    menuBox.querySelector('button')?.focus();
    menuBox.addEventListener('click', event => {
      const button = event.target.closest('[data-menu]');
      if (!button) return;
      const item = items[Number(button.dataset.menu)];
      closeMenu();
      item.run();
    });
    return menuBox;
  }
  document.addEventListener('mousedown', event => { if (menuBox && !menuBox.contains(event.target) && !menuAnchor.contains(event.target)) closeMenu(); });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing) return;
    if (menuBox) closeMenu(); else if (!$('#layer').hidden) closeLayer(); else S.list?.escape();
  });
  document.addEventListener('keydown', event => {
    if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.target.closest('input,textarea,select,[contenteditable]') && S.list?.search()) event.preventDefault();
  });

  /** The page starts again in the other language. */
  function languageChanged(code) {
    if (MOCK) { const url = new URL(location.href); url.searchParams.set('lang', code); location.replace(url.href); } else location.reload();
  }
  function applyTheme(theme) {
    if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
    else delete document.documentElement.dataset.theme;
    store.set('theme', theme || 'system');
  }

  /* ---------------- shared pieces ---------------- */
  const HELP_ICON = { login: 'key', captcha: 'shield', approval: 'check', other: 'hand' };
  const empty = (icon, title, text, action = '') => `<div class="empty"><div class="ill">${ic(icon)}</div><b>${esc(title)}</b><p>${esc(text)}</p>${action}</div>`;
  const errorBox = error => `<div class="card">${empty('alert', t("读取失败"), error?.status === 0 ? error.message : t("Waymark 内核没有回应（{0}）。确认 App 仍在运行后刷新这个页面。", [error?.message || error]), `<button class="btn" data-act="reload">${th("重新读取")}</button>`)}</div>`;

  /* ---------------- nav ---------------- */
  const instances = window.WaymarkInstances({ api, ic, openMenu, dialog, toast, release, changed: () => { renderNav(); if (S.route.name === 'home' && S.summary) home.draw(); } });
  const updates = window.WaymarkUpdates({ api, ic, seen: { get: () => store.get('newer-seen', ''), set: version => store.set('newer-seen', version) }, changed: () => { if (S.route.name === 'home' && S.summary) home.draw(); } });
  const places = window.WaymarkPlaces({ S, ic, openMenu, count: () => home.count(), find: () => search.open(), more: instances.more, elsewhere: instances.waits, beside: () => assistantButton() });
  const renderNav = () => places.draw();
  const requests = window.WaymarkRequests({ api, ic, copy, version: release, draw: () => drawTask(), shown: () => S.route.name === 'task' && S.detail?.task.id === S.route.id ? S.detail : undefined });

  /* ---------------- router ---------------- */
  const parseHash = () => places.read(location.hash);
  /** The address of what is shown. The page is not drawn again for it; only a link, Back and Forward report a change. */
  const setHashQuietly = (hash, push = false) => {
    // Marks where Back leads to: the same address can also be a link, which starts the page anew.
    if (push) history.replaceState({ below: true }, '');
    history[push ? 'pushState' : 'replaceState'](null, '', hash);
  };
  window.addEventListener('hashchange', () => {
    const next = parseHash();
    // Back out of an item, or a link to another one of the same list: the list goes there itself.
    if (next.name === S.route.name && S.list?.follow(next.q, Boolean(history.state?.below))) { S.route = next; closeMenu(); closeLayer(); return; }
    route();
  });
  /** What a page with a list needs from the console (console-list.js). */
  const listContext = token => ({ api, ic, toast, dialog, openMenu, closeLayer, failed, copy, showTab, query: S.route.q, place: (hash, push) => { setHashQuietly(hash, push); noteOpened(); }, paint: html => paint(token, html), active: () => current(token), list: list => { S.list = list; return list; }, saw: id => { home.saw(id); renderNav(); },
    // Count previous outcomes once on entry. Finishing work must not move controls during the current visit.
    practised: yes => { if (current(token) && S.practised === undefined) { S.practised = yes; places.guide(); } }
  });
  /** What the person has opened is offered again where they search (console-search.js), and is what "this" means to the assistant. */
  function noteOpened() {
    assistant.moved();
    const { name, id, q } = parseHash(), open = q?.get('open');
    const row = name === 'task' ? S.detail?.task.id === id && S.detail.task : open && S.list?.row?.(open);
    if (!row) return;
    if (name === 'task' || name === 'history') search.saw('history', row.id, L.taskName(row.name), '#/history/' + encodeURIComponent(row.id));
    else search.saw(name, open, S.list.name(row));
  }
  /** Goes to a page and presses the button at its head, as a person would. */
  let starting;
  function startOn(name, act) { starting = { name, act }; if (S.route.name === name) begin(); else location.hash = '#/' + name; }
  function begin() {
    const { name, act } = starting || {};
    starting = undefined;
    if (name === S.route.name) $(`.wl-top [data-do="${act}"]`)?.click();
  }
  function route() {
    closeMenu();
    closeLayer();
    if (document.querySelector('[data-return]')) S.awaySince = undefined;
    S.list = null;
    const [, asked, about] = /^#(\/assistant)(?:\/([\w-]+))?/.exec(location.hash) ?? [];
    if (asked) { setHashQuietly('#/'); void assistant.open({ id: about }); }
    S.route = parseHash();
    $('#main').dataset.kind = places.kind(S.route.name);
    renderNav();
    const token = ++S.renderToken;
    S.visit = S.practised = undefined;
    if (S.uiConfig?.behavior?.enabled !== false) {
      api.post('/api/ui-behavior/events', { type: 'console_route', target: S.route.name }).then(({ visit }) => {
        if (!current(token) || !visit || S.uiConfig.behavior.enabled === false) return;
        S.visit = visit;
        if (visit.awaySince) S.awaySince = visit.awaySince;
        places.guide();
        if (S.route.name === 'home' && S.awaySince) home.draw();
      }).catch(() => undefined);
    }
    const schedules = token => window.WaymarkSchedules(listContext(token));
    const tabs = token => window.WaymarkTabs({ ...listContext(token), goTo: showTab, arrange: arrangeWindows, away: AWAY.matches });
    const downloads = token => window.WaymarkDownloads({ ...listContext(token), away: AWAY.matches });
    const accountContext = token => ({ ...listContext(token), engineLabel, engineOptions: profileEngineOptionsHtml, swatches: profileSwatchesHtml, settingsRead: settings => { S.settings = settings; },
      profileAction: (name, profile, button, warning = '') => ACTIONS[name]({ dataset: { profile, warning }, set disabled(value) { if (button) button.disabled = value; } }) });
    const network = token => window.WaymarkAccounts(accountContext(token));
    const proxies = token => window.WaymarkProxies(accountContext(token)), rules = token => window.WaymarkRules(accountContext(token)), signIns = token => window.WaymarkSignInList(listContext(token));
    const settings = token => window.WaymarkSettings({ ...listContext(token), S, release, engineLabel, applyUiConfig, applyTheme, languageChanged, get profiles() { return S.settings?.profiles || []; }, profileAction: (name, profile) => ACTIONS[name]({ dataset: { profile } }) });
    const automations = token => window.WaymarkRecipes(listContext(token));
    const view = { home: viewHome, tabs, downloads, schedules, network, proxies, rules, 'sign-ins': signIns, automations, insights: viewInsights, history: viewHistory, task: viewTask, skills: viewSkills, agents: viewAgents, settings }[S.route.name];
    document.title = places.title(S.route.name) + ' · Waymark';
    window.scrollTo(0, 0);
    view(token).then(() => { if (current(token)) { noteOpened(); begin(); } }, error => { if (token === S.renderToken) $('#view').innerHTML = errorBox(error); });
  }
  const current = token => token === S.renderToken;
  const paint = (token, html) => { if (current(token)) { $('#view').innerHTML = html; places.dress($('#view'), token); } return current(token); };

  /* ---------------- search over everything ---------------- */
  const search = window.WaymarkSearch({ api, ic, failed, context: () => ({ ...listContext(S.renderToken), took, latestShot, shotUrl, finished }), pages: () => places.pages(), acts: () => [
    { id: 'new-account', label: t("新建账号"), words: 'new account profile add create', icon: 'plus', run: () => startOn('network', 'new') },
    { id: 'new-schedule', label: t("新建定时任务"), words: 'new schedule plan add create', icon: 'plus', run: () => startOn('schedules', 'add') },
    ...(hasAssistant() ? [{ id: 'assistant', label: t('问助手'), words: 'assistant ask chat ai help talk', icon: 'chat', run: () => assistant.open() }, { id: 'assistant-model', label: t('助手用的模型'), words: 'assistant model provider api key deepseek openai claude gpt gemini kimi qwen glm ollama', icon: 'sliders', run: () => assistant.open({ to: 'connections' }) }] : []),
    { id: 'add-script', label: t("添加脚本"), words: 'add script automation mount python powershell node run', icon: 'plus', run: () => startOn('automations', 'add') },
    S.paused ? { id: 'resume', label: t("恢复 AI"), words: 'resume agents continue all', icon: 'play', run: () => pauseAll(false) } : { id: 'pause', label: t("暂停所有 AI"), words: 'pause stop all agents hold', icon: 'pause', run: () => pauseAll(true) },
    // The windows are on the computer, and whoever holds a phone does not see them.
    ...(AWAY.matches ? [] : [['grid', t("网格平铺")], ['columns', t("分列平铺")], ['cascade', t("层叠窗口")]].map(([layout, label]) => ({ id: 'arrange-' + layout, label: t("排列窗口：{0}", [label]), words: 'arrange windows tile ' + layout, icon: 'grid', run: () => arrangeWindows(layout) })))
  ] });
  async function pauseAll(paused) {
    ({ paused: S.paused } = await api.post('/api/control', { paused }));
    toast(S.paused ? t("已暂停：AI 的所有操作会被拒绝") : t("已恢复 AI 自动化"));
  }
  // Only here: a page that is shown in a tab of its own has its Ctrl+K for itself.
  document.addEventListener('keydown', event => {
    if (event.key.toLowerCase() !== 'k' || !(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey || !$('#layer').hidden) return;
    event.preventDefault();
    closeMenu();
    search.open();
  });
  {
    const button = Object.assign(document.createElement('button'), { type: 'button', className: 'find', title: t("搜索一切"), ariaLabel: t("搜索一切"), innerHTML: `${ic('search')}<span>${th("搜索一切")}</span><kbd>${/^Mac/.test(navigator.platform) ? '⌘K' : 'Ctrl K'}</kbd>` });
    button.addEventListener('click', () => search.open());
    $('#nav-links').before(button);
    window.WaymarkMenu({ ic });
  }

  /* ---------------- the assistant beside the page ---------------- */
  /** By the name of a view: what the things on it are together, and what one of them is that is open. */
  const LOOKED_AT = { home: ['home'], history: ['tasks', 'task'], tabs: ['tabs', 'tab'], schedules: ['schedules', 'schedule'], network: ['accounts', 'account'], proxies: ['accounts'], rules: ['accounts'], 'sign-ins': ['accounts'], automations: ['automations'], insights: ['results'], settings: ['settings'] };
  function lookedAt() {
    const route = location.hash || '#/', { name, id, q } = parseHash();
    if (name === 'task') return { route, kind: 'task', id, title: S.detail?.task.id === id ? L.taskName(S.detail.task.name) : '' };
    const [many = 'other', one] = LOOKED_AT[name] ?? [], open = one && q?.get('open'), row = open && S.list?.row?.(open);
    return row ? { route, kind: one, id: open, title: S.list.name(row) } : { route, kind: many };
  }
  const assistant = window.WaymarkAssistant({
    api, ic, toast, failed, copy, dialog, openMenu, lightbox, elapsed, page: lookedAt, listContext: () => listContext(S.renderToken), streaming: () => S.live, mcp: () => S.clients?.mcp || boot.mcp,
    changed: () => { renderNav(); if (S.route.name === 'home') home.draw(); }, opened: () => renderNav(), asking: () => confirmPanel.refresh(),
    showPage: page => showTab(page), showRun: id => window.WaymarkRecipes.showRun(listContext(S.renderToken), id),
    /** The name of the page that an address in its answer leads to; nothing for one there is not. */
    pageNamed: address => { const { name } = places.read(address); return name !== 'home' || /^#\/(?:home)?(?:\?|$)/.test(address) ? places.title(name) : undefined; },
    /** Something of this page was changed from beside it. */
    touched(name) {
      if (name === 'automations' || name === 'schedules') { home.invalidate(); refresh(); }
      if (name === 'tabs') window.WaymarkTabs.changed(); else if (name === 'downloads') window.WaymarkDownloads.changed();
      else if (S.route.name === name) S.list?.reload?.()?.catch(() => undefined);
      else if (S.route.name === 'home' && name !== 'automations' && name !== 'schedules') refresh();
    }
  });
  const hasAssistant = () => assistant.there && S.uiConfig?.modules?.assistant !== false;
  /** It stands among the pages and is none: it opens beside the one that is there. */
  function assistantButton() {
    if (!hasAssistant()) return [];
    const { waiting, working, unread } = assistant, state = waiting ? `<span class="badge" title="${th('等你处理')}">${waiting}</span>` : working || unread ? `<i class="as-dot${working ? ' on' : ''}" title="${working ? th('正在做事') : th('有新的')}"></i>` : `<small>${/^Mac/.test(navigator.platform) ? '⌘J' : 'Ctrl J'}</small>`;
    return [{ key: 'assistant', html: `<a href="#/assistant" role="button" class="as-open" data-act="assistant" aria-expanded="${assistant.isOpen()}" aria-keyshortcuts="Control+J">${ic('chat')}<span>${th('助手')}</span>${state}</a>` }];
  }
  document.addEventListener('keydown', event => {
    if (event.key.toLowerCase() !== 'j' || !(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey || !$('#layer').hidden || !hasAssistant()) return;
    event.preventDefault();
    closeMenu();
    assistant.toggle();
  });
  /** Home has one line to say what one wants. */
  const sayLine = () => hasAssistant() && { key: 'say', html: `<form class="hm-line" id="say">${ic('chat')}<input class="input" id="say-q" autocomplete="off" enterkeyhint="send" placeholder="${th('告诉助手你想做什么')}" title="${th('想让 Waymark 做什么？比如：每天早上 8 点看看几家竞品的价格，变了就告诉我')}" aria-label="${th('告诉助手你想做什么')}"><button type="submit" class="btn primary as-send" aria-label="${th('发送')}" title="${th('发送')}">${ic('up')}</button></form>` };

  /* ---------------- home ---------------- */
  async function loadHomeExtras() {
    const mods = S.uiConfig?.modules || {};
    const tasks = [
      mods.fleetHud ? api.get('/api/health').then(h => { S.fleetHealth = h; }).catch(() => { S.fleetHealth = null; }) : Promise.resolve(),
      (mods.behaviorAdvisor !== false && S.uiConfig?.behavior?.enabled !== false)
        ? api.get('/api/ui-behavior/insights').then(b => { S.behaviorInsights = b; }).catch(() => { S.behaviorInsights = null; })
        : Promise.resolve(),
      api.get('/api/claims').then(({ claims }) => { S.holds = claims || []; }).catch(() => { S.holds = []; })
    ];
    await Promise.all(tasks);
  }
  const home = window.WaymarkHome({ api, ic, S, elapsed, greeting, shotUrl, latestShot, boot, onboarding: () => onboarding(), extras: {
    top: summary => [summary.degraded && { key: 'degraded', html: `<div class="degraded">${ic('alert')}<span>${th("浏览器内核暂时不可用，AI 的操作会直接返回 BROWSER_DEGRADED；Waymark 每 30 秒尝试自动恢复一次。")}</span></div>` }, instances.line(), updates.line()],
    say: sayLine,
    end: () => [[fleetHudHtml(), 'hud'], [behaviorAdvisorHtml(), 'advisor']].map(([html, key]) => html && { key, html })
  } });
  async function viewHome(token) {
    paint(token, home.html());
    if (S.summary) home.draw();
    void updates.look();
    const [summary] = await Promise.all([api.get(SUMMARY), loadHomeExtras(), home.slow(true)]);
    S.summary = summary;
    S.helps = summary.needsLook || S.helps;
    renderNav();
    if (current(token)) home.draw();
  }
  function fleetHudHtml() {
    if (!S.uiConfig?.modules?.fleetHud || !S.fleetHealth) return '';
    const h = S.fleetHealth;
    const tone = h.status === 'healthy' ? 'ok' : h.status === 'degraded' ? 'warn' : 'bad';
    return `<div class="fleet-hud" id="fleet-hud">
      <span class="fh-item"><span class="dot ${tone}"></span><b>${th("运行状态")}</b></span>
      <span class="fh-item">${th("打开的标签")} <b>${esc(String(h.livePages ?? 0))}</b></span>
      <span class="fh-item">${th("正在加载")} <b>${esc(String(h.inFlightNavigations ?? 0))}</b> / ${th("排队")} <b>${esc(String(h.queuedNavigations ?? 0))}</b></span>
      <span class="fh-item">${th("界面延迟")} <b>${esc(String(Math.round(h.eventLoopLagMs?.p90 ?? 0)))} ms</b></span>
      <span class="fh-item">${th("浏览器延迟")} <b>${esc(String(Math.round(h.cdpRttP90Ms ?? 0)))} ms</b></span>
    </div>`;
  }
  const SUGGESTION_TEXT = {
    'high-concurrency-fleet': () => [t("标签很多，切换起来可能会卡"), t("换成“多任务”样式，后台标签会自动折叠，截图也只在需要时做。")],
    'disable-auto-open-panel': () => [t("不再自动弹出 AI 侧栏？"), t("你好几次在它弹出后马上关掉了。改成需要时自己点开。")],
    'expand-toolbar-icons': () => [t("把常用按钮直接放到右上角？"), t("你经常点开那个菜单，直接放出来能少点一次。")],
    'switch-to-simple-preset': () => [t("换成“简洁”样式？"), t("你最近没用过数据和技能页，收起来会清爽一些。")],
  };
  function behaviorAdvisorHtml() {
    if (S.uiConfig?.modules?.behaviorAdvisor === false || S.uiConfig?.behavior?.enabled === false) return '';
    const first = S.behaviorInsights?.suggestions?.[0];
    if (!first) return '';
    const [title, reason] = SUGGESTION_TEXT[first.id]?.() || [first.title, first.reason];
    return `<div class="advisor-card" id="behavior-advisor">
      <div class="adv-txt">
        <span class="adv-tag">${ic('bulb')}${th("界面建议")}</span>
        <b>${esc(title)}</b>
        <p>${esc(reason)}</p>
      </div>
      <div class="acts">
        <button class="btn primary sm" data-act="adv-accept" data-id="${esc(first.id)}">${ic('check')}${th("一键采纳")}</button>
        <button class="btn ghost sm" data-act="adv-dismiss" data-id="${esc(first.id)}">${th("暂不调整")}</button>
      </div>
    </div>`;
  }
  function onboarding() {
    const mcp = S.clients?.mcp || boot.mcp || '';
    const direct = `<section class="hm-direct"><b>${th('不用接 AI 也能开始')}</b>
      <div><a class="btn" href="#/automations">${ic('play')}${th('选用现成工具')}</a>
      <button class="btn" data-act="start-schedule">${ic('calendar')}${th('新建定时任务')}</button>
      <button class="btn" data-act="start-script">${ic('plus')}${th('添加脚本')}</button></div></section>`;
    if (hasAssistant()) return `<div class="empty hm-first">${direct}<b>${th('写一句话就能开始')}</b><p>${th('在上面写你想要的，或者点一个试试：')}</p>
      <div class="as-start-rows">${assistant.examples.map(text => `<button type="button" class="as-start-row" data-act="say" data-text="${esc(text)}"><span>${esc(text)}</span>${ic('arrow')}</button>`).join('')}</div>
      <p class="hm-own">${th('已经在用 Claude Code、Codex 或 Cursor？也可以让它们来用 Waymark。')}<br><a href="#/agents">${th('连接一个 AI')}</a></p></div>`;
    return `<div class="empty" style="padding:28px">${direct}<div class="ill">${ic('plug')}</div><b>${th("连接你的第一个 AI")}</b><p>${th("Waymark 是给 AI 用的浏览器。把 MCP 地址交给 Claude Code、Codex 或 Cursor，它做的每件事都会作为一个任务出现在这里。")}</p>
      <div class="onboard"><div><i>1</i><br>${th("复制 MCP 地址")}<br><code>${esc(mcp)}</code></div><div><i>2</i><br>${th("在“已连接的 AI”里一键连接，或手动添加到你的 AI")}</div><div><i>3</i><br>${th("跟 AI 说：用 Waymark 打开一个网页")}</div></div>
      <div style="margin-top:18px;display:flex;gap:8px;justify-content:center"><button class="btn" data-act="copy" data-text="${esc(mcp)}">${ic('copy')}${th("复制地址")}</button><a class="btn primary" href="#/agents">${th("连接一个 AI")}</a></div></div>`;
  }

  /* ---------------- insights ---------------- */
  async function viewInsights(token) {
    const view = $('#view');
    paint(token, `<h1 class="page">${th("数据面板")}</h1><div class="skeleton" style="height:120px;margin-top:20px"></div><div class="skeleton"></div>`);
    const load = async (patch = {}) => {
      const state = S.insights = { ...S.insights, ...patch };
      const q = new URLSearchParams({ days: String(state.days) });
      if (state.agent) q.set('agent', state.agent);
      const latest = () => current(token) && state === S.insights;
      let report;
      try { report = await api.get('/api/insights?' + q); }
      catch (error) { if (latest()) view.innerHTML = errorBox(error); return; }
      if (!latest()) return;
      report.agents = window.WaymarkCharts.named(report.agents);
      if (!state.agent) state.agentsSeen = (report.agents || []).map(a => ({ agent: a.agent, label: a.label }));
      window.WaymarkConsoleInsights.render(view, report, state, change => load(change).catch(failed), { ic, openMenu, toast, failed, dateTime });
      places.dress(view, token);
    };
    await load();
  }

  /* ---------------- history ---------------- */
  const tick = () => { if (!lost) document.querySelectorAll('[data-elapsed]').forEach(node => { node.textContent = elapsed(node.dataset.elapsed); }); };
  const viewHistory = token => window.WaymarkTasks({ ...listContext(token), took, latestShot, shotUrl, finished, tick });

  /* ---------------- task detail ---------------- */
  async function viewTask(token) {
    S.detail = null;
    S.detailShowAll = false;
    paint(token, `<a class="back" href="#/history">${ic('back')}${th("运行记录")}</a><div class="skeleton" style="height:180px"></div><div class="skeleton"></div>`);
    let detail;
    try { detail = await readTask(); }
    catch (error) {
      if (error.status === 404) { paint(token, `<a class="back" href="#/history">${ic('back')}${th("运行记录")}</a><div class="card">${empty('history', t("找不到这个任务"), t("它可能已经按保留天数被清理了。"))}</div>`); return; }
      throw error;
    }
    if (!paint(token, '')) return;
    S.detail = detail;
    drawTask();
  }
  /** The newest steps; the others are asked for by whoever wants to see them. */
  const STEPS = 150;
  async function readTask(id = S.route.id) {
    const all = S.detailShowAll, detail = await api.get(`/api/tasks/${encodeURIComponent(id)}?timeline=0${all ? '' : `&steps=${STEPS}`}`);
    return all === S.detailShowAll ? detail : await readTask(id);
  }
  /** Drawn at every step of the task: only what is new or different, so the page stays under whoever reads or presses there. */
  function drawTask() {
    requests.follow();
    const { task, steps, stepsTotal = steps.length, tabs } = S.detail;
    const sites = hosts(task.sites);
    const end = task.endedAt || (isLive(task) ? null : task.lastActivityAt);
    const ordered = steps.slice().reverse();
    const shown = S.detailShowAll ? ordered : ordered.slice(-STEPS);
    const hidden = stepsTotal - shown.length;
    const needs = task.needsLook;
    const heroShot = latestShot(task) || steps.find(step => step.screenshot)?.screenshot || '';
    const heroVisual = heroShot
      ? `<button type="button" class="thumb thumb-btn" data-act="shot" data-shot="${esc(heroShot)}"><img src="${esc(shotUrl(heroShot))}" alt="" data-site="${esc(task.sites?.[0] || task.name)}" data-size="28"><span class="zoom-tag">${ic('eye')}${th("点击查看画面")}</span></button>`
      : `<div class="thumb thumb-badge" aria-hidden="true">${C.siteAvatar(sites[0] || task.name, 40)}</div>`;
    window.WaymarkPatch.patch($('#view'), [
      { key: 'back', html: `<a class="back" href="#/history">${ic('back')}${th("运行记录")}</a>` },
      { key: 'head', html: `<div class="detail-head">
        ${heroVisual}
        <div class="info">
          ${statusPill(task.status)}
          <h1>${esc(L.taskName(task.name))}</h1>
          <div class="meta"><span class="who">${C.avatar(task.client, 18)}${esc(C.label(task.client))}${task.client?.version ? ' ' + esc(task.client.version) : ''}</span><span class="sep"></span><span>${esc(dateTime(task.startedAt))}</span><span class="sep"></span>
            ${isLive(task) ? `<span>${th("已进行")} <span data-elapsed="${esc(task.startedAt)}">${esc(elapsed(task.startedAt))}</span></span>` : `<span>${esc(t("用时 {0}", [duration((Date.parse(end) - Date.parse(task.startedAt)) / 1000)]))}</span>`}
            ${task.profile && task.profile !== 'default' ? `<span class="sep"></span><a href="#/network?open=${encodeURIComponent(task.profile)}" translate="no">${esc(L.account(task.profile, S.settings?.profiles))}</a>` : ''}</div>
          ${sites.length ? `<div class="chips">${sites.map(site => `<span class="chip">${C.siteAvatar(site, 18)}${esc(site)}</span>`).join('')}</div>` : ''}
          <div class="detail-acts">
            ${isLive(task) ? `<button class="btn" data-act="watch" data-task="${esc(task.id)}">${ic('eye')}${th("查看")}</button><button class="btn ghost danger" data-act="stop" data-task="${esc(task.id)}">${ic('stop')}${th("停止任务")}</button>`
              : finished(task) ? `<button class="btn soft" data-act="make-skill" data-task="${esc(task.id)}">${ic('bookmark')}${th("存成技能")}</button>` : ''}
            <button class="btn ghost" data-act="copy" data-text="${esc(task.id)}" data-msg="${th("已复制任务 ID")}">${ic('copy')}${th("复制任务 ID")}</button>
          </div>
        </div>
      </div>` },
      { key: 'stats', html: `<div class="stats">
        <div class="stat"><span>${th("动作")}</span><b>${task.stats?.actions ?? 0}</b></div>
        <div class="stat${task.stats?.failed ? ' bad' : ''}"><span>${th("失败")}</span><b>${task.stats?.failed ?? 0}</b></div>
        <div class="stat"><span>${th("帮你省下")}</span><b>${esc(savedText(task.stats?.secondsSaved || 0))}</b></div>
        <div class="stat"><span>${th("标签")}</span><b>${tabs.length}</b></div>
      </div>` },
      needs && { key: 'needs', html: `<div class="banner ${needs.kind === 'error' ? 'bad' : 'warn'}">${ic(needs.kind === 'error' ? 'alert' : HELP_ICON[needs.kind] || 'hand')}<span class="txt">${esc(needs.reason)}</span>${needs.helpId && isLive(task) ? `<button class="btn primary sm" data-act="help-go" data-help="${esc(needs.helpId)}" data-task="${esc(task.id)}">${th("去处理")}</button>` : ''}</div>` },
      tabs.length && { key: 'tabs', html: `<h2 class="sec">${th("当时的标签")}<small>${tabs.length}</small></h2>` },
      tabs.length && { key: 'tabs-grid', html: `<div class="tabs-grid">${tabs.map(tab => `<div class="tabcard${tab.error ? ' err' : ''}${tab.open ? '' : ' closed'}">${C.siteAvatar(tab.url, 22)}<div class="txt"><b class="ellipsis" title="${esc(tab.title || C.host(tab.url))}">${esc(tab.title || C.host(tab.url))}</b><small class="ellipsis">${esc(tab.error ? t("打开失败") + ' · ' : '')}${esc(C.host(tab.url))} · ${esc(!tab.open ? t("已关闭") : tab.state === 'suspended' ? t("已挂起") : tab.state === 'waiting' ? t("待加载") : t("已加载"))}</small></div></div>`).join('')}</div>` },
      { key: 'steps', html: `<h2 class="sec">${th("每一步")}<small>${esc((stepsTotal === 1 ? t("共 1 步") : t("共 {0} 步", [stepsTotal])))}</small></h2>` },
      { key: 'line', html: '<div class="card tl"></div>' }
    ].filter(Boolean));
    window.WaymarkPatch.patch($('#view .tl'), [
      hidden && { key: 'older', html: `<div style="padding:8px 16px 12px 68px"><button class="btn sm" data-act="all-steps">${esc(t("显示更早的 {0} 步", [hidden]))}</button></div>` },
      ...shown.map(step => ({ key: 'step:' + step.id, html: stepHtml(step) })),
      !shown.length && { key: 'none', html: `<div class="empty">${th("这个任务还没有记录到步骤。")}</div>` }
    ].filter(Boolean));
  }
  function stepHtml(step) {
    const dur = step.durationMs >= 200 ? (step.durationMs >= 1000 ? (step.durationMs / 1000).toFixed(1) + 's' : Math.round(step.durationMs) + 'ms') : '';
    return `<div class="step ${esc(step.status)}">
      <span class="ico">${stepIcon(step.action)}</span>
      <div class="step-body"><div class="what">${esc(L.stepText(step.text))}${step.status === 'started' ? ' …' : ''}</div>
        ${step.url ? `<div class="url" title="${esc(step.url)}">${esc(step.url)}</div>` : ''}
        ${step.error ? `<div class="err">${esc(String(step.error).split('\n')[0].slice(0, 300))}</div>` : ''}${requests.buttonHtml(step)}</div>
      <div class="step-aside">
        ${step.screenshot ? `<button class="shot" data-act="shot" data-shot="${esc(step.screenshot)}" aria-label="${th("放大截图")}"><img src="${esc(shotUrl(step.screenshot))}" alt="" loading="lazy" data-site="${esc(step.url || '')}"></button>` : ''}
        <div class="when-col"><span class="when" title="${esc(I.at(step.at, { hour12: false }))}">${esc(I.at(step.at, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }))}</span>${dur ? `<span class="dur">${esc(dur)}</span>` : ''}</div>
      </div>${requests.panelHtml(step)}</div>`;
  }

  /* ---------------- skills ---------------- */
  async function viewSkills(token) {
    paint(token, `<h1 class="page">${th("技能")}</h1><p class="lede">${th("点一下复制，粘贴给你的 AI，它就会按这个技能去做。")}</p><div class="skeleton"></div>`);
    await drawSkills(token);
  }
  /** An agent saves or uses one while the page is open. */
  const skillsAgain = window.WaymarkPace(600, async () => { if (S.route.name === 'skills') await drawSkills(S.renderToken).catch(() => undefined); });
  async function drawSkills(token) {
    let skills = [], unavailable = false;
    try { skills = await api.get('/api/skills'); }
    catch (error) { if (error.status === 404) unavailable = true; else throw error; }
    if (!current(token)) return;
    const tip = `<div class="tip">${ic('bulb')}<span>${th("想要新技能？做完一个任务后，跟你的 AI 说")}</span><code>${th("把这个存成 Waymark 技能")}</code><button class="btn ghost sm" data-act="copy" data-text="${th("把这个存成 Waymark 技能")}">${ic('copy')}${th("复制")}</button></div>`;
    paint(token, `<h1 class="page">${th("技能")}</h1><p class="lede">${th("点一下复制，粘贴给你的 AI，它就会按这个技能去做。")}</p>
      <div style="margin:-8px 0 22px"><button class="btn ghost" data-act="manual-skill">${ic('plus')}${th("手动写一个")}</button></div>
      ${skills.length ? `<div class="skills">${skills.map(skillCard).join('')}</div>${tip}`
        : `<div class="card">${empty('skills', t("还没有技能"), unavailable ? t("技能会在 0.9.x 开放。到时候，做完一个任务后可以在历史里点“存成技能”，下次一句话就能让 AI 照做。") : t("做完一个任务后，在它的页面上点“存成技能”，或者跟 AI 说“把这个存成 Waymark 技能”。下次一句话就能让 AI 照做。"), `<a class="btn" href="#/history">${th("去挑一个任务")}</a>`)}</div>${tip}`}`);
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
  const connections = window.WaymarkConnections({ api, S, ic, copy, dateTime, dialog, failed, openMenu, current, paint, renderNav,
    skillCard: () => `<div class="card manual"><span class="ico">${ic('bookmark')}</span><div class="txt"><b>${th("教 AI 省着用 Waymark")}</b><div class="sub">${th("给 Claude Code、Codex、Cursor、Antigravity 装一份说明：几步并成一次、只读需要的行、卡住时叫你。平时不占它的上下文，用到时才读。你改过的那份不会被覆盖。")}</div></div>
        <button class="btn" data-act="install-skills">${ic('plus')}${th("安装说明")}</button></div>` });
  async function viewAgents(token) {
    paint(token, `<h1 class="page">${th("已连接的 AI")}</h1><div class="skeleton"></div>`);
    await connections.load(token);
  }

  /* ---------------- what an account is asked for ---------------- */
  const PROFILE_COLORS = ['#e8590c', '#1c7ed6', '#2f9e44', '#ae3ec9', '#f08c00', '#0c8599', '#e03131', '#5c7cfa'];
  const ENGINE_LABELS = { chrome: 'Chrome', edge: 'Edge', electron: 'Electron', chromium: 'Chromium', firefox: 'Firefox', camoufox: 'Camoufox', auto: 'Auto' };
  const engineLabel = value => ENGINE_LABELS[String(value || '').toLowerCase()] || String(value || 'Chrome');
  function profileEngineOptionsHtml(selected) {
    const opts = [
      ['auto', t("自动（真 Chrome 优先）")],
      ['chrome', 'Google Chrome'],
      ['edge', 'Microsoft Edge'],
      ['electron', t("Electron 内置")]
    ];
    if (selected && !opts.some(([value]) => value === selected)) opts.push([selected, engineLabel(selected)]);
    return opts.map(([value, label]) => `<option value="${esc(value)}"${selected === value ? ' selected' : ''}>${esc(label)}</option>`).join('');
  }
  function profileSwatchesHtml(targetId, selected) {
    return `<div class="prof-swatches">${PROFILE_COLORS.map(color => `<button type="button" class="prof-swatch${selected?.toLowerCase() === color ? ' on' : ''}" data-act="profile-swatch" data-target="${esc(targetId)}" data-color="${color}" style="--c:${color}" aria-label="${esc(color)}"></button>`).join('')}</div>`;
  }
  /** What the act of an account changed is read again by the page that shows it. */
  const reloadList = async () => { await S.list?.reload?.(); };

  /* ---------------- actions ---------------- */
  const ACTIONS = {
    'start-script': () => startOn('automations', 'add'),
    'start-schedule': () => startOn('schedules', 'add'),
    reload: () => route(),
    find: () => search.open(),
    assistant: (el, event) => { if (event.ctrlKey || event.metaKey || event.shiftKey) return; event.preventDefault(); if (assistant.isOpen()) assistant.shut(); else void assistant.open(); },
    say: el => assistant.open({ text: el.dataset.text }), 'assistant-models': () => assistant.open({ to: 'connections' }),
    'saved-info': (el, event) => {
      event.preventDefault();
      dialog({ title: t("“省下的时间”怎么算"), body: `<p>${th("Waymark 按人自己做每类动作的平均耗时估算（打开一个页面、读一屏内容、填一个表单……），再减去 AI 实际花的时间。这是估计值，不是计时。")}</p><p>${th("估算用的参数在 config 的 insights.assumptions 里，可以按你的习惯调整。")}</p>`,
        actions: [{ label: t("看运行记录"), value: 'history' }, { label: t("知道了"), value: true, primary: true }] })
        .then(({ value }) => { if (value === 'history') location.hash = '#/history'; });
    },
    async watch(el) {
      try { await showTask(el.dataset.task, t("已切到这个任务的标签")); }
      catch (error) { failed(error); }
    },
    async live(el) {
      try { await openLive(el.dataset.task); }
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
    async hold(el) {
      try { await api.post(`/api/claims/${encodeURIComponent(el.dataset.id)}/${el.dataset.verb}`, {}); toast(el.dataset.verb === 'take' ? t("归你了，AI 会绕开它") : t("已放开")); refresh(); }
      catch (error) { if (error.status === 404) { toast(t("已经没人占用了")); refresh(); } else failed(error); }
    },
    async 'help-go'(el) {
      // "claim" is optional on the backend; the tab is what matters.
      api.post(`/api/human-help/${encodeURIComponent(el.dataset.help)}/claim`).catch(() => undefined);
      try { await showTask(el.dataset.task, t("已切到需要你处理的页面，处理完点“完成”")); }
      catch (error) { failed(error); }
    },
    'help-more'(el) {
      const run = name => () => ACTIONS[name](el);
      openMenu(el, [
        { label: t("完成"), icon: 'check', run: run('help-done') },
        { label: t("在这里打开实时画面"), icon: 'eye', run: run('live') },
        { label: t("查看这个任务"), icon: 'history', run: () => { location.hash = '#/history/' + encodeURIComponent(el.dataset.task); } },
        { label: t("取消这次求助"), icon: 'x', danger: true, run: run('help-cancel') }
      ]);
    },
    'home-all'(el) { home.toggle(el.dataset.part); },
    /** Which clock counts. Every time on every page changes with it. */
    async zone(el) { try { await api.post('/api/settings', { readerTimezone: el.dataset.zone, ...('all' in el.dataset ? { uiTimezone: el.dataset.zone } : {}) }); location.reload(); } catch (error) { failed(error); } },
    async 'plans-why'(el) { try { await home.why(el.dataset.plan); renderNav(); } catch (error) { failed(error); } },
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
    'step-requests': el => requests.toggle(el.dataset),
    'step-report': el => requests.report(el.dataset),
    shot: (el, event) => { event.preventDefault(); if (el.dataset.shot) lightbox(shotUrl(el.dataset.shot)); },
    'all-steps': async el => {
      const token = S.renderToken;
      el.disabled = S.detailShowAll = true;
      try { const detail = await readTask(); if (current(token)) { S.detail = detail; drawTask(); } } catch (error) { S.detailShowAll = el.disabled = false; failed(error); }
    },
    ...connections.actions,
    async 'install-skills'(el) {
      const SAID = { installed: () => t("已装好"), updated: () => t("已更新"), current: () => t("已经是最新的"), shared: () => t("和别的 AI 共用一份，不用再装"), kept: () => t("你改过这份，没有动它"), failed: () => t("没有写进去") };
      el.disabled = true;
      try {
        const { whole, words } = await api.get('/api/clients/install-skills');
        const { value, box } = await dialog({ title: t("AI 的使用说明"), body: `<p>${th("全文 {0} 词。想让它短一点，就填一个词数：放不下的章节会放进旁边的文件，AI 用到时才打开，不会丢。以后更新也照这个长度。", [whole])}</p>
          <label class="ps-field">${th("主文件放多少词")}<input class="input" id="skill-words" type="number" min="0" step="100" inputmode="numeric" value="${words ?? ''}" placeholder="${th("留空就是全文")}"></label>`,
          actions: [{ label: t("取消") }, { label: t("安装说明"), value: true, primary: true }] }) || {};
        if (!value) { el.disabled = false; return; }
        const wanted = box.querySelector('#skill-words').value.trim();
        const { clients } = await api.post('/api/clients/install-skills', { words: wanted === '' ? 'all' : Math.max(0, Math.round(Number(wanted))) });
        await dialog({ title: t("AI 的使用说明"), body: `<dl class="stored nt-skills">${clients.map(item => `<div><dt><b>${esc(item.label)}</b></dt><dd>${esc((SAID[item.status] || SAID.failed)())}</dd><code class="prof-path" translate="no">${esc(item.path)}</code></div>`).join('')}</dl><p style="margin-top:12px">${th("重启这些 AI，或新开一个会话，它们就能找到。")}</p>` });
      } catch (error) { failed(error); }
      el.disabled = false;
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
      dialog({ wide: true, title: skill.name, body: `<p>${esc(skill.description)}</p><p class="muted">${esc(t("位置：skills/{0}/SKILL.md", [skill.name]))}${skill.fromTask ? ' · ' + esc(t("来自任务 {0}", [skill.fromTask])) : ''}</p>${markdown ? `<pre translate="no">${esc(markdown)}</pre>` : ''}`,
        actions: [{ label: t("关闭"), value: false }, { label: t("复制使用语句"), value: true, primary: true }] })
        .then(({ value }) => { if (value) copy(`use the ${skill.name} skill`); });
    },
    'manual-skill': () => {
      const template = `---\nname: my-skill\ndescription: ${t("一句话说明这个技能做什么")}\n---\n\n# ${t("站点")}\n- example.com\n\n# ${t("步骤")}\n1. ...\n\n# ${t("注意")}\n- ...\n`;
      dialog({ wide: true, title: t("手动写一个技能"), body: `<p>${th("在 Waymark 数据目录的 skills/<名字>/SKILL.md 新建文件，按下面的格式写，保存后会出现在这里。")}</p><pre translate="no">${esc(template)}</pre>`,
        actions: [{ label: t("关闭"), value: false }, { label: t("复制模板"), value: true, primary: true }] })
        .then(({ value }) => { if (value) copy(template); });
    },
    async 'test-notify'(el) {
      el.disabled = true;
      try { await api.post('/api/human-help', { kind: 'other', reason: t("这是一条测试通知"), test: true }); toast(t("已发送测试通知，看看屏幕角落")); }
      catch (error) { failed(error); }
      setTimeout(() => { el.disabled = false; }, 1500);
    },
    async cleanup(el) {
      el.disabled = true;
      try { if (await window.WaymarkStored.cleanup({ api, dialog, toast, failed }, S.settings?.historyDays || 30)) await S.list?.reload?.(); } catch (error) { failed(error); } finally { el.disabled = false; }
    },
    async 'copies-tidy'(el) {
      el.disabled = true;
      try { if (await window.WaymarkStored.tidyCopies({ api, dialog, toast, failed })) await S.list?.reload?.(); } catch (error) { failed(error); } finally { el.disabled = false; }
    },
    async 'copies-always'(el) {
      const on = el.checked;
      el.disabled = true;
      try { await api.post('/api/storage/copies', { always: on }); toast(t("已保存")); await S.list?.reload?.(); } catch (error) { el.checked = !on; failed(error); } finally { el.disabled = false; }
    },
    'newer-seen': () => updates.dismiss(),
    async 'updates-ask'(el) {
      el.disabled = true;
      try { await api.post('/api/updates/ask'); await S.list?.reload?.(); } catch (error) { failed(error); } finally { el.disabled = false; }
    },
    async diagnostics() {
      let status = null;
      try { status = await api.get('/api/status'); } catch (error) { status = { error: String(error?.message || error) }; }
      const info = { waymark: status?.version, locale: I.locale, userAgent: navigator.userAgent, page: location.origin + location.pathname, theme: store.get('theme', 'system'),
        status: status && { paused: status.paused, degraded: status.degraded, busy: status.busy, tabs: status.tabs, todayActions: status.todayActions, mcp: status.mcp, slots: status.slots && Object.fromEntries(Object.entries(status.slots).map(([key, value]) => [key, value.active])), error: status.error } };
      copy(JSON.stringify(info, null, 2), t("已复制诊断信息"));
    },
    async 'ui-reset'() {
      try {
        const res = await api.post('/api/ui-config/reset', { preset: 'standard' });
        if (res?.config) { applyUiConfig(res.config); S.list?.heard?.(res.config); }
        toast(t("已恢复默认界面"));
      } catch (error) { failed(error); }
    },
    async 'ui-clear-behavior'() {
      try {
        await api.post('/api/ui-behavior/clear', {});
        S.behaviorInsights = { suggestions: [], totalEvents: 0 };
        S.visit = S.awaySince = undefined;
        places.guide();
        toast(t("已清空统计"));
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
    'profile-swatch'(el) {
      const target = document.getElementById(el.dataset.target);
      if (target) target.value = el.dataset.color;
      el.parentElement?.querySelectorAll('.prof-swatch').forEach(btn => btn.classList.toggle('on', btn === el));
    },
    async 'profile-open'(el) {
      const name = el.dataset.profile;
      el.disabled = true;
      try {
        await api.post('/api/profiles/' + encodeURIComponent(name) + '/open-tab', {});
        toast(t("已用 {0} 打开新标签页", [name]));
        await reloadList();
      } catch (error) { failed(error); }
      finally { el.disabled = false; }
    },
    async 'profile-resume'(el) {
      const name = el.dataset.profile;
      el.disabled = true;
      try {
        await api.post('/api/profiles/' + encodeURIComponent(name) + '/reset-breaker', {});
        toast(t("已恢复 {0} 的自动化", [name]));
        await reloadList();
      } catch (error) { failed(error); el.disabled = false; }
    },
    async 'profile-edit'(el) {
      const name = el.dataset.profile;
      const p = (S.settings?.profiles || []).find(item => item.name === name);
      if (!p) return;
      const color = /^#[0-9a-f]{3,8}$/i.test(p.color || '') ? p.color : PROFILE_COLORS[0];
      const kernel = p.browserMode === 'kernel';
      const currentEngine = p.configuredEngine || (kernel ? 'auto' : p.engine) || 'auto';
      const { value, box } = await dialog({
        title: t("编辑账号“{0}”", [name]),
        body: `<div class="prof-edit-form" style="display:flex;flex-direction:column;gap:12px">
          <div class="prof-field"><label for="prof-edit-label">${th("备注名称")}</label><input id="prof-edit-label" value="${esc(p.label || name)}" maxlength="24"></div>
          <div class="prof-field"><label for="prof-edit-engine">${th("浏览器引擎")}</label><select id="prof-edit-engine"${kernel ? ' disabled' : ''}>${profileEngineOptionsHtml(currentEngine)}</select>
            ${kernel ? `<small>${th('内核模式优先。要改引擎，请先在“设置 → 通用”切回原有策略。')}</small>` : ''}</div>
          <div class="prof-field"><label for="prof-edit-color">${th("标识颜色")}</label><div class="prof-color-row">${profileSwatchesHtml('prof-edit-color', color)}<input id="prof-edit-color" class="prof-color-input" value="${esc(color)}"></div></div>
        </div>`,
        actions: [{ label: t("取消"), value: false }, { label: t("保存"), value: true, primary: true }]
      });
      if (!value) return;
      const patch = {};
      const nextLabel = box.querySelector('#prof-edit-label')?.value.trim();
      const nextColor = box.querySelector('#prof-edit-color')?.value.trim();
      const nextEngine = box.querySelector('#prof-edit-engine')?.value;
      if (nextLabel) patch.label = nextLabel;
      if (nextColor) patch.color = nextColor;
      if (!kernel && nextEngine && nextEngine !== currentEngine) patch.engine = nextEngine;
      try {
        await api.patch('/api/profiles/' + encodeURIComponent(name), patch);
        toast(t("已保存"));
        await reloadList();
      } catch (error) { failed(error); }
    },
    async 'profile-migrate'(el) {
      const name = el.dataset.profile;
      el.disabled = true;
      try {
        const preview = await api.post('/api/profiles/' + encodeURIComponent(name) + '/migrate-engine', { dryRun: true, targetEngine: 'chrome' });
        const domainsHtml = preview.domains?.length
          ? `<div class="prof-domains">${preview.domains.slice(0, 20).map(d => `<code translate="no">${esc(d)}</code>`).join('')}</div>`
          : `<p>${th("当前没有需要迁入的站点 Cookie，切换后将直接使用真 Chrome。")}</p>`;
        const { value } = await dialog({
          title: t("将“{0}”迁移到 Chrome？", [name]),
          body: `<p>${esc(t("预计迁移 {0} 条 Electron Cookie 至 Chrome。", [preview.cookieCount || 0]))}</p>${domainsHtml}<p>${th("不会删除原有 Electron 数据；确认后将导入会话 Cookie 并把该配置切换为 Chrome 引擎。")}</p>`,
          actions: [{ label: t("取消"), value: false }, { label: t("确认迁移到 Chrome"), value: true, primary: true }]
        });
        if (!value) return;
        const result = await api.post('/api/profiles/' + encodeURIComponent(name) + '/migrate-engine', { dryRun: false, targetEngine: 'chrome' });
        toast(t("已迁移 {0} 到 Chrome（导入 {1} 条 Cookie）", [name, result.imported || 0]));
        await reloadList();
      } catch (error) { failed(error); }
      finally { el.disabled = false; }
    },
    async 'profile-delete'(el) {
      const name = el.dataset.profile;
      const { value } = await dialog({
        title: t("把账号“{0}”移到回收站？", [name]),
        body: `<p>${th("它会从列表里消失，登录状态和浏览数据都留着，可以从回收站恢复。")}</p>${el.dataset.warning ? `<p class="warn">${esc(el.dataset.warning)}</p>` : ''}`,
        actions: [{ label: t("取消"), value: false }, { label: t("移到回收站"), value: true, danger: true }]
      });
      if (!value) return;
      el.disabled = true;
      try {
        await api.del('/api/profiles/' + encodeURIComponent(name));
        toast(t("已把 {0} 移到回收站", [name]));
        await reloadList();
      } catch (error) { failed(error); el.disabled = false; }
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
    return [S.summary?.happeningNow, S.summary?.recent, S.route.name === 'history' ? S.list?.rows : null, S.detail ? [S.detail.task] : null].flat().filter(Boolean).find(task => task.id === id);
  }
  document.addEventListener('click', event => {
    const target = event.target.closest('[data-act]');
    if (target && ACTIONS[target.dataset.act]) { ACTIONS[target.dataset.act](target, event); return; }
    const row = event.target.closest('[data-href]');
    if (row && !event.target.closest('a,button')) location.hash = row.dataset.href;
  });
  document.addEventListener('submit', async event => {
    if (event.target.id === 'say') { event.preventDefault(); const field = $('#say-q'), text = field.value.trim(); field.value = ''; void assistant.open({ text }); return; }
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
  /** Why Waymark tells this page nothing, and when it last did. As long as that is so the page says from when it is, and its clocks stand. */
  let lost = '', answered = Date.now();
  function heard(error) {
    const why = !error ? '' : error.status === 401 ? 'token' : 'silent', since = [window.WaymarkList.clock(answered)];
    if (!why) answered = Date.now();
    if (lost === why) return;
    lost = why;
    document.documentElement.toggleAttribute('data-lost', Boolean(why));
    $('#lost').innerHTML = { '': '',
      silent: `<b>${th('{0} 起 Waymark 没有回应', since)}</b><span>${th('这里显示的是那时的情况。会一直再试，连上就更新。')}</span>`,
      token: `<b>${th('Waymark 现在要求访问令牌')}</b><span>${th('这里显示的是 {0} 的情况。控制台现在只能在 Waymark 窗口里打开。', since)}</span>` }[why];
  }
  /** Re-read what the current page shows, at most every 400 ms, however many events come (#382). */
  const refresh = window.WaymarkPace(400, async () => {
    const token = S.renderToken, { name, id } = S.route;
    if (name === 'tabs') window.WaymarkTabs.changed();
    try {
      // What waits for the person is counted in the navigation, and that is there on every page.
      const [summary, detail] = await Promise.all([api.get(SUMMARY), name === 'task' && S.detail && readTask(id).catch(() => undefined), home.slow(), name === 'home' && loadHomeExtras()]);
      heard();
      S.summary = summary;
      S.helps = summary.needsLook || [];
      renderNav();
      if (!current(token)) return;
      if (name === 'home') home.draw();
      else if (detail) { S.detail = detail; drawTask(); }
    } catch (error) { if (!S.live) heard(error); /* what is shown stays; the next event or poll tries again */ }
  });
  /** What each page shows of what can be changed elsewhere (src/http/changes.ts): on another screen, by an agent, a program or by itself. */
  const SHOWS = { schedules: ['schedules', 'automations', 'accounts'], automations: ['automations', 'schedules'], network: ['accounts', 'network', 'settings'], proxies: ['network', 'accounts'], rules: ['network', 'accounts'], 'sign-ins': ['sign-ins', 'accounts'], settings: ['settings', 'automations', 'sign-ins'] };
  const listAgain = window.WaymarkPace(600, async () => { await S.list?.reload?.(); });
  function changed(of) {
    if (of === 'settings') void settingsAgain();
    if (of === 'schedules' || of === 'automations') { home.invalidate(); refresh(); }
    if (SHOWS[S.route.name]?.includes(of)) listAgain();
    if (of === 'skills') skillsAgain();
  }
  /** Colours follow at once. The language and the zone stand in every word of the page, so it starts anew, as soon as nobody has anything open in it. */
  async function settingsAgain() {
    const settings = await api.get('/api/settings').catch(() => undefined);
    if (!settings) return;
    S.settings = settings;
    applyTheme(settings.theme);
    clearTimeout(settingsAgain.timer);
    if (MOCK || I.normalize(settings.uiLanguage || I.locale) === I.locale && (settings.readerTimezone || settings.uiTimezone || '') === (document.documentElement.dataset.timezone || '')) return;
    if ($('#layer').hidden && !S.list?.editing && !assistant.isOpen()) location.reload(); else settingsAgain.timer = setTimeout(settingsAgain, 5000);
  }
  function onEvent(event) { if (event.type === 'sync') { window.WaymarkSync.changed(); return; }
    // What happens while there is no stream nobody tells: it is read again, as long as there is none and when it is back.
    const untold = !S.live && /^(summary|connected)$/.test(event.type);
    if (event.type === 'downloads' || untold) window.WaymarkDownloads.changed();
    if (event.type === 'downloads') return;
    if (event.type === 'changed') { changed(event.data.of); return; }
    if (event.type === 'assistant' || event.type === 'connected') assistant.heard(event.data);
    if (event.type === 'assistant') return;
    if (untold) window.WaymarkTasks.changed();
    if (/^(connected|summary|safety\.)/.test(event.type)) confirmPanel.refresh();
    if (event.type.startsWith('safety.')) return;
    if (event.type === 'connected') { S.live = true; if (untold) refresh(); return; }
    if (event.type === 'disconnected') { if (S.live) answered = Date.now(); S.live = false; refresh(); return; }
    if (event.type === 'status' && typeof event.data?.paused === 'boolean') S.paused = event.data.paused;
    if (event.type === 'ui-config' && event.data) {
      applyUiConfig(event.data);
      if (S.route.name === 'settings') S.list?.heard?.(event.data);
      else if (S.route.name === 'home') refresh();
      return;
    }
    if (event.type === 'task' && event.data?.id) {
      const task = event.data;
      if (S.route.name === 'history') { S.list?.put?.(task); return; }
      if (S.route.name === 'task' && S.route.id !== task.id) return;
      const known = S.route.name === 'home' && S.summary?.happeningNow?.find(item => item.id === task.id);
      // A step on a running task changes its line; anything else re-reads the summary.
      if (known && known.status === task.status && Boolean(known.needsLook) === Boolean(task.needsLook)) { Object.assign(known, task); home.draw(); return; }
      refresh();
      return;
    }
    if (event.type === 'task-removed') S.list?.drop?.(event.data.id);
    refresh();
  }
  // Running clocks on cards and rows.
  setInterval(tick, 1000);
  // "2 分钟前", "今天" and how long a tab was idle go stale without any event: a quiet look every minute, and when somebody comes back to the page.
  const look = () => { if (document.visibilityState !== 'visible') return; S.list?.draw?.(); refresh(); };
  setInterval(look, 60000);
  document.addEventListener('visibilitychange', look);

  async function start() {
    applyTheme(store.get('theme', 'system'));
    applyUiConfig(S.uiConfig);
    api.get('/api/ui-config').then(cfg => { applyUiConfig(cfg); if (S.route.name === 'home') refresh(); }).catch(() => undefined);
    route();
    api.get(SUMMARY).then(summary => { S.summary = summary; renderNav(); }).catch(() => undefined);
    home.slow().then(renderNav);
    void instances.look();
    if (S.route.name !== 'agents') api.get('/api/clients').then(data => {
      if (!S.clients) { S.clients = data; renderNav(); }
    }).catch(() => undefined);
    api.get('/api/human-help').then(data => { S.helps = (data || []).filter(help => help.status === 'pending' || help.status === 'claimed'); renderNav(); }).catch(() => undefined);
    api.get('/api/settings').then(settings => {
      S.settings = settings;
      applyTheme(settings.theme);
      if (S.route.name === 'home' && S.summary) home.draw();
      if (!MOCK && settings.uiLanguage && I.normalize(settings.uiLanguage) !== I.locale) location.reload();
    }).catch(() => undefined);
    api.get('/api/status').then(({ paused }) => { S.paused = paused; }).catch(() => undefined);
    void assistant.resume();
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
        case 'tabs': {
          const list = db.tasks.slice(0, 8), rows = list.map((task, index) => ({ id: index + 1, url: task.sites?.[0] || 'https://example.com', title: task.name, profile: 'default', taskId: task.id, agent: task.client.kind, idleMs: index * 1500000, state: index === 6 ? 'suspended' : index === 7 ? 'waiting' : 'loaded', ...(live(task) ? { keep: 'active_task' } : index > 5 ? { keep: 'may_resume' } : { tidy: 'close' }) }));
          return clone({ tabs: rows, counts: { loaded: rows.filter(row => row.state === 'loaded').length, suspended: rows.filter(row => row.state === 'suspended').length, waiting: rows.filter(row => row.state === 'waiting').length }, tasks: list });
        }
        case 'downloads': return clone({ folder: true, tasks: db.tasks.slice(0, 4), files: db.downloads ||= [['orders-2026-12.xlsx', 48213, 'saved'], ['invoice 1042.pdf', 182004, 'saved'], ['setup.exe', 5210044, 'quarantined'], ['photos.zip', 0, 'running'], ['price-list.csv', 0, 'not_saved']]
          .map(([name, size, status], i) => ({ id: 'd' + i, name, bytes: size, status, scan: status === 'quarantined' ? 'flagged' : 'clean', executable: name.endsWith('.exe'), url: 'https://shop.example/files/' + name, profile: 'default', taskId: db.tasks[i % 4]?.id, createdAt: new Date(Date.now() - i * 5_400_000).toISOString(), ...(status === 'saved' ? { path: `C:\\Waymark\\data\\downloads\\d${i}\\file\\${name}` } : {}) })) });
        case 'clients': return clone(db.clients);
        case 'skills': return clone(parts[1] ? db.skills.find(skill => skill.name === parts[1]) || notFound() : db.skills);
        case 'storage': return clone(db.storage);
        case 'settings': return clone(db.settings);
        case 'plaza': return clone(parts[1] ? [] : { packages: [], requests: [], slots: Object.entries(db.settings.slots || {}).map(([slot, { active, providers }]) => ({ slot, active, builtin: providers[0].id, providers, packages: [] })) });
        case 'sign-ins': return clone(db.signIns ||= { enabled: true, autoSave: true, approval: 'auto', available: true, accounts: [
          { id: 'a1', profile: 'default', origin: 'https://github.com', account: 'you***@example.com', savedAt: now(), signedInAt: now(), usedAt: now(), usedBy: db.tasks[0]?.name, current: true },
          { id: 'a2', profile: 'default', origin: 'https://shop.example', account: 'ann***@example.test', savedAt: now(), signedInAt: now(), current: true },
          { id: 'a3', profile: 'default', origin: 'https://shop.example', account: 'ben***@example.test', savedAt: '2026-12-01T08:00:00Z', refusedAt: now(), current: false }
        ] });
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
      if (parts[0] === 'sign-ins') {
        const all = await get('/api/sign-ins').then(() => db.signIns), item = all.accounts.find(account => account.id === parts[1]);
        if (!item) Object.assign(all, body);
        else if (parts[2] === 'remove') all.accounts = all.accounts.filter(account => account !== item);
        else if (parts[2] === 'choose') all.accounts.forEach(account => { if (account.origin === item.origin) account.current = account === item; });
        else { item.paused = parts[2] === 'pause'; delete item.refusedAt; }
        return JSON.parse(JSON.stringify(all));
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
      if (parts[0] === 'profiles' && parts[1] && parts[2] === 'migrate-engine') {
        const name = decodeURIComponent(parts[1]);
        if (body.dryRun) return { profile: name, dryRun: true, fromEngine: 'electron', targetEngine: 'chrome', cookieCount: 2, domains: ['example.com'], legacyElectron: true };
        const found = (db.settings.profiles || []).find(p => p.name === name);
        if (found) { found.engine = 'chrome'; found.effectiveEngine = 'chrome'; found.legacyElectron = false; }
        return { profile: name, migrated: true, dryRun: false, imported: 2, domains: ['example.com'] };
      }
      if (parts[0] === 'profiles' && parts[1] && parts[2] === 'open-tab') return { ok: true, id: 99, profile: decodeURIComponent(parts[1]) };
      if (parts[0] === 'clients' && parts[2] === 'connect') {
        const client = db.clients.clients.find(item => item.kind === parts[1]) || notFound();
        client.connected = client.configured = true; delete client.elsewhere;
        return { ok: true, message: t("已把 Waymark 写进 {0}（原文件已备份为 .bak）。", [client.configPath || 'MCP config']) };
      }
      return notFound();
    }
    // Running tasks move on every few seconds, the way /api/events would report them. i18n-ignore: mock task data, which the server sends as written.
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
    async function patch(path, body = {}) {
      await load();
      const parts = new URL(path, 'http://mock').pathname.split('/').filter(Boolean).slice(1);
      if (parts[0] === 'profiles' && parts[1]) {
        const name = decodeURIComponent(parts[1]);
        db.settings.profiles ||= [];
        const existing = db.settings.profiles.find(p => p.name === name);
        const eff = body.engine && body.engine !== 'auto' ? body.engine : 'chrome';
        if (existing) Object.assign(existing, body, { effectiveEngine: eff, legacyElectron: eff === 'electron' });
        else db.settings.profiles.push({ name, label: body.label || name, color: body.color || '#1c7ed6', proxy: body.proxy || 'system', engine: body.engine || 'auto', effectiveEngine: eff, legacyElectron: eff === 'electron', isDefault: false, openTabs: 0 });
        return { profile: name, configured: true };
      }
      return notFound();
    }
    async function del(path) {
      await load();
      const parts = new URL(path, 'http://mock').pathname.split('/').filter(Boolean).slice(1);
      if (parts[0] === 'profiles' && parts[1]) {
        const name = decodeURIComponent(parts[1]);
        db.settings.profiles = (db.settings.profiles || []).filter(p => p.name !== name);
        return { profile: name, deleted: true };
      }
      return notFound();
    }
    return { get, post, patch, del, events };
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
