// A stand-in for window.agentShell (preload.cts) so the shell can run in an ordinary browser: preview-shell.html and
// the tab-strip tests use it. Never loaded by the app (index.html does not include it; build-preview.ts inlines it).
// ?tabs=40 sets the number of tabs, ?active=<index> the active one, ?panel=0 closes the side panel.
(function () {
  if (window.agentShell) return;
  const q = new URLSearchParams(location.search);
  const N = Math.max(1, Math.min(200, Number(q.get('tabs')) || 10));
  const raw = JSON.parse(JSON.stringify(window.__WAYMARK_MOCK__ || {}));
  const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/;
  const delta = Date.now() - Date.parse('2026-12-08T02:30:00Z');
  const shift = value => typeof value === 'string' ? (ISO.test(value) ? new Date(Date.parse(value) + delta).toISOString() : value)
    : Array.isArray(value) ? value.map(shift) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shift(v)])) : value;
  const db = shift(raw);
  const tasks = new Map((db.tasks?.tasks || []).map(task => [task.id, task]));
  // The server's language wins in the app; here the page's own language does.
  if (db.status) db.status.uiLanguage = q.get('lang') || document.documentElement.lang || 'zh-CN';
  const API = 'http://127.0.0.1:9520';

  const icon = (letter, color) => 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" rx="4" fill="${color}"/><text x="8" y="11.6" font-family="Arial,sans-serif" font-size="10" font-weight="700" fill="#fff" text-anchor="middle">${letter}</text></svg>`);
  const SITES = [
    ['Hacker News', 'https://news.ycombinator.com/', 'Y', '#ff6600'], ['Welcome to Python.org', 'https://www.python.org/', 'P', '#3776ab'],
    ['HTML（超文本标记语言）| MDN', 'https://developer.mozilla.org/zh-CN/docs/Web/HTML', 'M', '#1b1b1b'], ['Example Domains', 'https://www.iana.org/help/example-domains', 'I', '#2f6fb3'],
    ['百度一下，你就知道', 'https://www.baidu.com/', 'B', '#2932e1'], ['简介 | Electron', 'https://www.electronjs.org/zh/docs/latest', 'E', '#47848f'],
    ['Node.js — 在任何地方运行 JavaScript', 'https://nodejs.org/zh-cn', 'N', '#5fa04e'], ['Wikipedia', 'https://www.wikipedia.org/', 'W', '#636466'],
    ['Stack Overflow', 'https://stackoverflow.com/questions', 'S', '#f48024'], ['GitHub Docs', 'https://docs.github.com/', 'G', '#24292f']
  ];
  let nextId = 101, nextPage = 20;
  const tab = (title, url, extra = {}) => ({ id: nextId++, pageId: nextPage++, title, url, favicon: extra.favicon, loading: false, active: false, owner: 'user', canGoBack: true, canGoForward: false, isHome: false, zoom: 100, error: null, ...extra });
  const site = i => { const [title, url, letter, color] = SITES[i % SITES.length]; return tab(title, url, { favicon: icon(letter, color) }); };
  const taskTab = (taskId, title, url, letter, color, extra = {}) => {
    const task = tasks.get(taskId);
    return tab(title, url, { favicon: icon(letter, color), owner: 'agent', agent: task?.client.label, client: task?.client, taskId, groupId: task?.groupId, ...extra });
  };
  // Layout for 10 tabs, then extra tabs go to the recruiting group, an ended group with failed pages, and user tabs.
  const extra = Math.max(0, N - 10);
  const zp = (i) => taskTab('t7k2m9qa', ['BOSS直聘 · 前端开发职位', '前端开发工程师（React）- 某科技公司', '高级前端 · 远程 · 25-40K', '前端 Leader · 杭州'][i % 4] + (i > 3 ? ` (${i})` : ''), `https://www.zhipin.com/job_detail/${1000 + i}.html`, 'Z', '#00bebd');
  const list = [tab('主页 · Waymark', API + '/home', { isHome: true, canGoBack: false })];
  for (let i = 0; i < 3 + Math.min(extra, 9); i++) list.push(zp(i));
  list.push(site(0), site(1));
  list.push(taskTab('c0dx41pe', 'Issues · guangxiangdebizi/waymark-browser', 'https://github.com/guangxiangdebizi/waymark-browser/issues', 'G', '#24292f'),
    taskTab('c0dx41pe', '#25 多会话身份互相覆盖 · Issue', 'https://github.com/guangxiangdebizi/waymark-browser/issues/25', 'G', '#24292f'));
  list.push(taskTab('w5lg8n2b', '请稍候… | linux.do', 'https://linux.do/', 'L', '#e1a51a'));
  list.push(taskTab('a9v3hq0r', '2026 开发者大会报名', 'https://forms.example.org/devcon-2026', 'F', '#7c5cff'));
  if (extra > 9) {
    for (let i = 0; i < Math.min(3, extra - 9); i++) list.push(taskTab('f4n6b0yt', i < 2 ? '无法访问此网站' : '发票列表 · 2026-11', `https://invoice.example.com/download/${i + 2}`, 'I', '#0e7490', { error: i < 2 ? 'NAVIGATION_FAILED' : null }));
  }
  for (let i = 2; list.length < N; i++) list.push(site(i));
  let tabs = list.slice(0, N);
  const activeIndex = q.has('active') ? Number(q.get('active')) : N > 14 ? Math.min(N - 1, 30) : Math.min(N - 1, 2);
  tabs[Math.max(0, Math.min(tabs.length - 1, activeIndex))].active = true;

  // Help requests point at the tabs of their tasks.
  let helps = (db.help || []).map(help => ({ ...help, tabId: tabs.find(item => item.taskId === help.taskId)?.id }));
  const listeners = { tabs: new Set(), panel: new Set(), command: new Set(), work: new Set(), help: new Set(), api: new Set() };
  const emit = (name, value) => listeners[name].forEach(fn => { try { fn(value); } catch (error) { console.error(error); } });
  const publish = () => emit('tabs', tabs.map(item => ({ ...item })));
  let panelOpen = q.get('panel') !== '0';
  let insets = { top: 0, right: 0, bottom: 0, left: 0 };
  const working = new Map();

  // A drawn page stands in for the WebContentsView, positioned the way main would (TOP 84, panel, insets).
  const page = document.createElement('div');
  page.id = 'mock-page';
  page.style.cssText = 'position:fixed;background:#fff left top/cover no-repeat;transition:none';
  function pageShot(item) {
    if (!item) return '';
    const hue = (item.id * 47) % 360;
    const err = item.error;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 800"><rect width="1200" height="800" fill="#fff"/>${err
      ? `<text x="120" y="260" font-family="Segoe UI,Arial" font-size="40" fill="#202124">无法访问此网站</text><text x="120" y="310" font-family="Segoe UI,Arial" font-size="20" fill="#5f6368">${new URL(item.url).hostname} 的响应时间过长。</text><text x="120" y="350" font-family="Consolas,monospace" font-size="16" fill="#5f6368">ERR_CONNECTION_TIMED_OUT</text>`
      : `<rect width="1200" height="64" fill="hsl(${hue},55%,45%)"/><text x="40" y="42" font-family="Segoe UI,Arial" font-size="22" font-weight="700" fill="#fff">${item.title.replace(/[<&]/g, '')}</text>${Array.from({ length: 9 }, (_, i) => `<rect x="40" y="${110 + i * 64}" width="${380 + (i * 97) % 300}" height="16" rx="8" fill="#e3e5ec"/><rect x="40" y="${134 + i * 64}" width="${200 + (i * 53) % 260}" height="10" rx="5" fill="#eef0f5"/>`).join('')}<rect x="820" y="110" width="320" height="220" rx="14" fill="hsl(${hue},60%,96%)" stroke="hsl(${hue},40%,85%)"/>`}</svg>`;
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }
  function drawPage() {
    if (!document.body) return;
    if (!page.isConnected) document.body.append(page);
    const current = tabs.find(item => item.active);
    page.style.top = 84 + insets.top + 'px';
    page.style.left = insets.left + 'px';
    page.style.right = (panelOpen ? 380 : 0) + insets.right + 'px';
    page.style.bottom = insets.bottom + 'px';
    const shot = pageShot(current);
    if (page.dataset.shot !== shot) { page.dataset.shot = shot; page.style.backgroundImage = shot ? `url("${shot}")` : 'none'; }
  }
  document.addEventListener('DOMContentLoaded', drawPage);

  function activate(id) { if (!tabs.some(item => item.id === id)) return; tabs.forEach(item => { item.active = item.id === id; }); publish(); drawPage(); }
  function close(id) {
    const index = tabs.findIndex(item => item.id === id);
    if (index < 0) return;
    const wasActive = tabs[index].active;
    tabs.splice(index, 1);
    if (wasActive && tabs.length) (tabs[index] || tabs[index - 1]).active = true;
    helps = helps.filter(help => help.tabId !== id);
    publish(); drawPage();
  }
  function newTab(url) {
    tabs.forEach(item => { item.active = false; });
    const created = tab(url ? url : '主页 · Waymark', url || API + '/home', { active: true, isHome: !url, canGoBack: false });
    tabs.push(created);
    publish(); drawPage();
    return created.id;
  }
  // Running tasks act now and then, the way main reports agent actions (DESIGN 1.4).
  const STEPS = ['点击「下一页」', '读取页面文字', '向下滚动', '打开职位详情', '填写筛选条件'];
  let step = 0;
  setInterval(() => {
    for (const taskId of ['t7k2m9qa', 'c0dx41pe']) {
      const target = tabs.filter(item => item.taskId === taskId).find(item => item.active) || tabs.find(item => item.taskId === taskId);
      if (!target) continue;
      const previous = working.get(target.id) || {};
      if (previous.takenOver) continue;
      working.set(target.id, { tabId: target.id, taskId, acting: true, locked: true, step: STEPS[step++ % STEPS.length] });
      emit('work', [...working.values()]);
      setTimeout(() => { const now = working.get(target.id); if (now && !now.takenOver) { working.set(target.id, { ...now, acting: false }); emit('work', [...working.values()]); } }, 1300);
    }
  }, 3200);

  function route(path) {
    const url = new URL(path, API);
    const parts = url.pathname.split('/').filter(Boolean).slice(1);
    if (parts[0] === 'status') return { ...db.status, tabs: tabs.length };
    if (parts[0] === 'settings') return db.settings;
    if (parts[0] === 'human-help') return helps;
    if (parts[0] === 'tasks' && parts[1]) {
      const detail = db.details?.[parts[1]];
      if (!detail) throw new Error('Not found');
      const steps = detail.steps.map(item => ({ ...item, pageId: tabs.find(t2 => t2.taskId === parts[1])?.pageId }));
      return { ...detail, task: tasks.get(parts[1]) || detail.task, steps };
    }
    if (parts[0] === 'tasks') {
      const wanted = (url.searchParams.get('status') || '').split(',').filter(Boolean);
      return { tasks: [...tasks.values()].filter(task => !wanted.length || wanted.includes(task.status)), nextBefore: null };
    }
    if (parts[0] === 'audit') {
      return tabs.filter(item => item.owner === 'user' && !item.isHome).slice(0, 12).map((item, i) => ({
        id: 'ev' + item.id, sequence: 1000 - i, timestamp: new Date(Date.now() - (i + 1) * 47000).toISOString(), action: 'tabs.new', status: 'success', pageId: item.pageId,
        session: 'default', after: { url: item.url, title: item.title }, target: { url: item.url }
      }));
    }
    throw new Error('Not found: ' + path);
  }
  function apiPost(path, body) {
    const parts = new URL(path, API).pathname.split('/').filter(Boolean).slice(1);
    if (parts[0] === 'human-help' && parts[2]) {
      const help = helps.find(item => item.id === parts[1]);
      if (!help) throw new Error('Unknown help request');
      help.status = { resolve: 'resolved', cancel: 'cancelled', claim: 'claimed' }[parts[2]] || help.status;
      if (help.status !== 'claimed') {
        const task = tasks.get(help.taskId);
        if (task) { task.status = 'working'; delete task.needsLook; task.currentStep = '核实页面状态'; emit('api', { type: 'task', data: task }); }
        helps = helps.filter(item => item.id !== help.id);
      }
      emit('help', helps);
      return { ok: true };
    }
    if (parts[0] === 'tasks' && parts[2] === 'stop') {
      const task = tasks.get(parts[1]);
      if (task) { task.status = 'stopped'; task.endedAt = new Date().toISOString(); emit('api', { type: 'task', data: task }); }
      return { ok: true };
    }
    if (parts[0] === 'control') { db.status.paused = Boolean(body?.paused); return { ok: true, paused: db.status.paused }; }
    return { ok: true };
  }
  const later = value => new Promise(resolve => setTimeout(() => resolve(value), 30));
  const sub = name => fn => { listeners[name].add(fn); return () => listeners[name].delete(fn); };

  window.agentShell = {
    list: () => later(tabs.map(item => ({ ...item }))),
    newTab: url => later(newTab(url)),
    activate: id => later(activate(id)),
    close: id => later(close(id)),
    closeTabs: ids => later(ids.forEach(close)),
    navigate: (id, url) => { const item = tabs.find(t2 => t2.id === id); if (item) { item.url = url; item.title = url; publish(); drawPage(); } return later(); },
    history: () => later(), zoom: () => later(), tabMenu: id => { console.log('tab menu', id); return later(); },
    move: (id, beforeId) => {
      const index = tabs.findIndex(item => item.id === id);
      const [moved] = tabs.splice(index, 1);
      const at = beforeId == null ? tabs.length : tabs.findIndex(item => item.id === beforeId);
      tabs.splice(at < 0 ? tabs.length : at, 0, moved);
      publish();
      return later();
    },
    focusOrigin: origin => { const item = tabs.find(t2 => t2.url.startsWith(origin)); if (item) activate(item.id); return later(Boolean(item)); },
    devtools: () => later(),
    getPanel: () => later(panelOpen),
    setPanel: open => { panelOpen = Boolean(open); emit('panel', panelOpen); drawPage(); return later(); },
    copy: text => { navigator.clipboard?.writeText(text).catch(() => undefined); return later(); },
    apiGet: path => { try { return later(JSON.parse(JSON.stringify(route(path)))); } catch (error) { return Promise.reject(error); } },
    apiPost: (path, body) => { try { return later(apiPost(path, body)); } catch (error) { return Promise.reject(error); } },
    info: () => later({ api: API, home: API + '/home', mcp: API + '/mcp', platform: 'win32', version: '0.9.0' }),
    openWindow: () => later(true),
    openConsole: () => { const home = tabs.find(item => item.isHome); if (home) activate(home.id); else newTab(); return later(); },
    setPageInsets: next => { insets = { ...insets, ...next }; drawPage(); return later(); },
    overlay: open => { page.style.visibility = open ? 'hidden' : 'visible'; return later(open ? page.dataset.shot || null : null); },
    takeover: (tabId, on) => { const now = working.get(tabId) || { tabId, taskId: tabs.find(item => item.id === tabId)?.taskId }; working.set(tabId, { ...now, takenOver: on, acting: false }); emit('work', [...working.values()]); return later(true); },
    onTabs: sub('tabs'), onPanel: sub('panel'), onCommand: sub('command'), onWork: sub('work'), onHumanHelp: sub('help'), onApiEvent: sub('api'),
    /** Test hooks. */
    __mock: { tabs: () => tabs, close, activate, newTab, emit }
  };
})();
