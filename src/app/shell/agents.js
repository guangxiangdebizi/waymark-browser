// Agent manager: agents -> sessions -> tabs -> steps, in the page's language (i18n.cjs).
(function () {
  const esc = window.WaymarkCharts.esc;
  const { t, at } = window.WaymarkI18n;
  const D = {
    title: t('管理中心'),
    subtitle: t('哪个 AI、哪个窗口、在哪些标签页里做了什么，每一步都可追溯'),
    search: t('搜索网址、标题、错误、会话或窗口'),
    openInsights: t('数据面板 →'),
    agents: 'Agent',
    sessions: t('会话'),
    trace: t('溯源'),
    loading: t('读取中…'),
    none: t('这段时间没有记录。'),
    pick: t('选择左侧的会话，查看它的每一步。'),
    allAgents: t('全部 AI'),
    sessionsN: t('{0} 个会话'),
    steps: t('{0} 步'),
    fails: t('失败 {0}'),
    tabsN: t('{0} 个标签页'),
    inferred: t('推断会话'),
    identity: t('身份来源'),
    client: t('客户端'),
    window: t('窗口'),
    duration: t('时长'),
    calls: t('工具调用'),
    actions: t('动作'),
    failures: t('失败'),
    tokens: t('token（估算）'),
    reported: t('已上报 token'),
    start: t('开始'),
    end: t('结束'),
    tabs: t('用到的标签页'),
    openedBy: t('由 {0} 打开'),
    openedHere: t('本会话打开'),
    usedOnly: t('使用了已有标签页'),
    idle: t('显示空闲行为'),
    failOnly: t('只看失败'),
    allTabs: t('全部标签页'),
    snapshot: t('AI 当时依据的页面快照'),
    snapshotId: t('快照 ID'),
    screenshot: t('操作后的页面'),
    noShot: t('没有截图（可在配置 audit.captureScreenshots 打开）'),
    target: t('目标'),
    before: t('之前'),
    after: t('之后'),
    error: t('错误'),
    provider: t('执行者'),
    detail: t('附加'),
    call: t('调用'),
    active: t('正在工作'),
    ids: {
      declared: t('自报'),
      'mcp-client': t('MCP 客户端'),
      env: t('环境变量'),
      'user-agent': t('UA 推断'),
      tty: t('终端（人）'),
      'local-ui': t('本地界面'),
      system: t('系统'),
      unknown: t('未知'),
      legacy: t('旧记录')
    },
    act: {
      navigate: t('打开'),
      click: t('点击'),
      fill: t('填写'),
      type: t('输入'),
      select: t('选择'),
      press: t('按键'),
      scroll: t('滚动'),
      hover: t('悬停'),
      paste: t('粘贴'),
      copy: t('复制'),
      read: t('读取页面'),
      snapshot: t('快照'),
      screenshot: t('截图'),
      wait: t('等待'),
      'tabs.new': t('新建标签页'),
      'tabs.close': t('关闭标签页'),
      'tabs.active': t('切换标签页'),
      'session.named': t('命名会话'),
      'agent.connected': t('AI 连接'),
      'usage.reported': t('上报用量'),
      'challenge.detected': t('发现验证'),
      'challenge.ocr_running': t('ddddocr 识别中'),
      'challenge.input': t('ddddocr 输入整理'),
      'challenge.ocr_filled': t('ddddocr 已填入'),
      'challenge.resolved_unverified': t('验证已通过'),
      'challenge.ai_recovery_required': t('交给 AI'),
      'challenge.human_required': t('需要人工'),
      'challenge.automation_blocked': t('自动化被拦下'),
      'mouse.ambient': t('鼠标游走'),
      'idle.scroll': t('空闲滚动'),
      'idle.click': t('空闲点击'),
      'idle.visit': t('空闲浏览'),
      'settings.control': t('暂停/恢复')
    },
    ago: {
      s: t('{0} 秒前'),
      m: t('{0} 分钟前'),
      h: t('{0} 小时前'),
      d: t('{0} 天前')
    }
  };
  const f = (text, ...values) => String(text).replace(/\{(\d+)\}/g, (_, i) => values[i] ?? '');
  const $ = selector => document.querySelector(selector);
  const params = new URLSearchParams(location.search);
  const state = { days: 7, q: '', agent: params.get('agent') || '', session: params.get('session') || '', focusEvent: params.get('event') || '', tree: null, detail: null, idle: false, failOnly: false, tab: '', open: new Set() };
  const colors = new Map();
  const colorOf = agent => { if (!colors.has(agent)) colors.set(agent, `var(--series-${(colors.size % 8) + 1})`); return colors.get(agent); };
  const ago = ts => { const s = Math.max(0, (Date.now() - Date.parse(ts)) / 1000); return s < 60 ? f(D.ago.s, Math.round(s)) : s < 3600 ? f(D.ago.m, Math.round(s / 60)) : s < 86400 ? f(D.ago.h, Math.round(s / 3600)) : f(D.ago.d, Math.round(s / 86400)); };
  const durText = ms => ms < 60000 ? `${Math.round(ms / 1000)}s` : ms < 3600000 ? `${Math.round(ms / 60000)} min` : `${(ms / 3600000).toFixed(1)} h`;
  const time = ts => at(ts, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const host = url => { try { return new URL(url).host; } catch { return url || ''; } };
  const initials = label => label.replace(/[^A-Za-z0-9一-鿿 ]/g, '').split(/\s+/).filter(Boolean).map(w => w[0]).join('').slice(0, 2).toUpperCase() || '?';

  document.querySelectorAll('[data-i]').forEach(node => { node.textContent = D[node.dataset.i] ?? ''; });
  $('#q').placeholder = D.search;
  document.title = 'Waymark · ' + D.title;
  document.querySelectorAll('#range button').forEach(button => button.addEventListener('click', () => {
    state.days = Number(button.dataset.days);
    document.querySelectorAll('#range button').forEach(b => b.classList.toggle('on', b === button));
    loadTree();
  }));
  let typing;
  $('#q').addEventListener('input', event => { clearTimeout(typing); typing = setTimeout(() => { state.q = event.target.value; loadTree(); }, 250); });

  let asked = 0;
  async function loadTree() {
    const mine = ++asked, query = new URLSearchParams({ days: String(state.days) });
    if (state.q) query.set('q', state.q);
    let tree;
    try { tree = await fetch('/api/agents?' + query).then(r => r.json()); } catch { return; }
    if (mine !== asked) return; // an answer to what was searched for before
    state.tree = { ...tree, agents: WaymarkCharts.named(tree.agents) };
    state.tree.agents.map(a => a.agent).sort().forEach(colorOf);
    if (state.session && !state.agent) state.agent = state.tree.agents.find(a => a.sessions.some(s => s.key === state.session))?.agent || '';
    renderAgents();
    renderSessions();
    if (state.session) loadDetail(state.session, false);
    else $('#detail').innerHTML = `<div class="empty">${esc(state.tree.agents.length ? D.pick : D.none)}</div>`;
  }

  function renderAgents() {
    const agents = state.tree.agents;
    const total = agents.reduce((n, a) => n + a.sessions.length, 0);
    $('#agents').innerHTML = `<div class="item${state.agent ? '' : ' sel'}" data-agent=""><div class="av" style="background:var(--text-3)">∑</div><div class="body"><div class="name">${esc(D.allAgents)}</div><div class="meta">${esc(f(D.sessionsN, total))}</div></div></div>` +
      agents.map(a => `<div class="item${state.agent === a.agent ? ' sel' : ''}" data-agent="${esc(a.agent)}"><div class="av" style="background:${colorOf(a.agent)}">${esc(initials(a.label))}</div><div class="body">
        <div class="name">${esc(a.label)}</div><div class="meta">${esc(f(D.sessionsN, a.sessions.length))} · ${esc(f(D.steps, a.actions))}${a.failures ? ` · <span class="bad-n">${esc(f(D.fails, a.failures))}</span>` : ''}</div>
        <div class="meta">${Object.keys(a.identity).map(k => `<span class="tag ${esc(k)}">${esc(D.ids[k] || k)}</span>`).join('')} ${esc(ago(a.lastSeen))}</div></div></div>`).join('') || `<div class="empty">${esc(D.none)}</div>`;
    $('#agents').querySelectorAll('.item').forEach(item => item.addEventListener('click', () => { state.agent = item.dataset.agent; renderAgents(); renderSessions(); }));
  }

  function renderSessions() {
    const sessions = state.tree.agents.filter(a => !state.agent || a.agent === state.agent).flatMap(a => a.sessions).sort((a, b) => b.end.localeCompare(a.end));
    $('#sessions').innerHTML = sessions.map(s => `<div class="item${state.session === s.key ? ' sel' : ''}" data-key="${esc(s.key)}"><div class="av" style="background:${colorOf(s.agent)};width:10px;height:34px;border-radius:5px"></div><div class="body">
      <div class="name">${esc(s.label)}</div>
      <div class="meta">${esc(WaymarkCharts.called(s.agent, s.agentLabel))}${s.window ? ' · ' + esc(s.window) : ''} · ${esc(ago(s.end))} · ${esc(durText(s.durationMs))}</div>
      <div class="meta">${esc(f(D.steps, s.actions))} · ${esc(f(D.tabsN, s.tabs.length))}${s.failures ? ` · <span class="bad-n">${esc(f(D.fails, s.failures))}</span>` : ''}${s.inferred ? ` · <span class="tag">${esc(D.inferred)}</span>` : ''}</div>
      <div class="hosts">${esc(s.hosts.join(' · '))}</div></div></div>`).join('') || `<div class="empty">${esc(D.none)}</div>`;
    $('#sessions').querySelectorAll('.item').forEach(item => item.addEventListener('click', () => { state.session = item.dataset.key; state.tab = ''; state.open.clear(); renderSessions(); loadDetail(state.session, true); }));
  }

  async function loadDetail(key, push) {
    if (push) history.replaceState(null, '', `?session=${encodeURIComponent(key)}`);
    const path = `/api/sessions/${encodeURIComponent(key)}${state.idle ? '?idle=1' : ''}`, response = await fetch(path), text = await response.text();
    if (state.session !== key) return; // another one was chosen meanwhile
    // It is read again every twenty seconds: what has not changed stays, with the words that are marked in it.
    if (!push && state.drawn === path + text) return;
    state.drawn = path + text;
    if (!response.ok) { $('#detail').innerHTML = `<div class="empty">${esc(D.none)}</div>`; return; }
    state.detail = JSON.parse(text);
    if (state.focusEvent) { state.open.add(state.focusEvent); }
    renderDetail();
    if (state.focusEvent) { document.querySelector(`[data-id="${CSS.escape(state.focusEvent)}"]`)?.scrollIntoView({ block: 'center' }); state.focusEvent = ''; }
  }

  function describe(event) {
    const target = event.target || {};
    const name = D.act[event.action] || event.action;
    let what = name;
    if (event.action === 'navigate') what += ' ' + host(event.after?.url || target.url);
    else if (target.ref) what += ' · ' + target.ref;
    else if (target.fields) what += ' · ' + target.fields.map(x => x.ref).join(', ');
    else if (target.key) what += ' · ' + target.key;
    if (target.valueLength !== undefined) what += ` (${target.valueLength})`;
    return what;
  }

  function renderDetail() {
    const { session: s, tabs, timeline } = state.detail;
    const steps = timeline.filter(e => (!state.tab || `${e.run}:${e.pageId}` === state.tab) && (!state.failOnly || e.status === 'failure'))
      .filter((e, i, all) => !(e.status === 'started' && all.some(o => o.actor?.call && o.actor?.call === e.actor?.call && o.action === e.action && (o.status === 'success' || o.status === 'failure'))));
    $('#detail').innerHTML = `<div class="dh"><div class="item" style="padding:0;border:0;cursor:default"><div class="av" style="background:${colorOf(s.agent)};width:44px;height:44px;border-radius:14px;font-size:15px">${esc(initials(s.agentLabel))}</div></div>
      <div style="flex:1;min-width:0"><h2>${esc(s.label)}</h2><div class="muted" style="font-size:13px">${esc(WaymarkCharts.called(s.agent, s.agentLabel))} · <span class="tag ${esc(s.identity)}">${esc(D.identity)}: ${esc(D.ids[s.identity] || s.identity)}</span>${s.client ? ` <span class="tag">${esc(D.client)}: ${esc(s.client)}</span>` : ''}${s.window ? ` <span class="tag">${esc(D.window)}: ${esc(s.window)}</span>` : ''}${s.inferred ? ` <span class="tag">${esc(D.inferred)}</span>` : ''}</div>
      <div class="muted" style="font-size:12px;margin-top:4px">${esc(at(s.start))} → ${esc(at(s.end))}</div></div></div>
      <div class="facts"><div class="fact"><span>${D.duration}</span><b>${esc(durText(s.durationMs))}</b></div><div class="fact"><span>${D.actions}</span><b>${s.actions}</b></div><div class="fact"><span>${D.failures}</span><b>${s.failures}</b></div><div class="fact"><span>${s.tokensReported ? D.reported : D.tokens}</span><b>${(s.tokensReported ?? s.tokensEstimated).toLocaleString()}</b></div></div>
      <div class="tabs"><div class="tabc${state.tab ? '' : ' on'}" data-tab=""><b>${esc(D.allTabs)}</b><span>${esc(f(D.steps, timeline.length))}</span></div>${tabs.map(t => `<div class="tabc${state.tab === t.tab ? ' on' : ''}" data-tab="${esc(t.tab)}" title="${esc(t.lastUrl || '')}"><b>#${t.pageId} ${esc(t.lastTitle || host(t.lastUrl) || '')}</b><span>${esc(t.openedHere ? D.openedHere : t.openedBy ? f(D.openedBy, t.openedBy) : D.usedOnly)} · ${esc(f(D.steps, t.steps))}</span></div>`).join('')}</div>
      <div class="tools"><label><input type="checkbox" id="idle"${state.idle ? ' checked' : ''}> ${esc(D.idle)}</label><label><input type="checkbox" id="failonly"${state.failOnly ? ' checked' : ''}> ${esc(D.failOnly)}</label></div>
      <div id="steps">${steps.map(stepHtml).join('') || `<div class="empty">${esc(D.none)}</div>`}</div>`;
    $('#detail').querySelectorAll('.tabc').forEach(chip => chip.addEventListener('click', () => { state.tab = chip.dataset.tab; renderDetail(); }));
    $('#idle').addEventListener('change', event => { state.idle = event.target.checked; loadDetail(state.session, false); });
    $('#failonly').addEventListener('change', event => { state.failOnly = event.target.checked; renderDetail(); });
    $('#detail').querySelectorAll('.step').forEach(row => row.addEventListener('click', () => toggle(row.dataset.id)));
    for (const id of state.open) fillMore(id);
  }

  function stepHtml(event) {
    const idle = event.action === 'mouse.ambient' || event.action.startsWith('idle.');
    const place = event.after?.url || event.before?.url || '';
    const shot = event.screenshot ? `<img class="thumb" loading="lazy" src="/api/audit/screens/${encodeURIComponent(event.screenshot)}" alt="">` : '';
    return `<div class="step ${esc(event.status)}${idle ? ' idle' : ''}" data-id="${esc(event.id)}"><span class="t">${esc(time(event.timestamp))}</span><span class="ic">${event.status === 'failure' ? '!' : idle ? '~' : event.action.startsWith('challenge') ? '◆' : '›'}</span>
      <div class="w"><b>${esc(describe(event))}</b>${event.tool ? ` <span class="tag">${esc(event.tool)}${event.responseChars ? ' · ' + Math.round(event.responseChars / 4) + ' tok' : ''}</span>` : ''}<div class="u">${esc(event.after?.title || event.before?.title || '')} ${esc(place)}</div>${event.error ? `<div class="e">${esc(event.error.split('\n')[0])}</div>` : ''}</div>
      <div class="r">${event.durationMs !== undefined ? esc(event.durationMs + ' ms') : ''}${shot}</div></div>${state.open.has(event.id) ? `<div class="more" id="more-${esc(event.id)}">…</div>` : ''}`;
  }

  function toggle(id) {
    if (state.open.has(id)) state.open.delete(id); else state.open.add(id);
    renderDetail();
  }

  // The ledger's own record of the basis: snapshot id and the SHA-256 Waymark stored with the step (never recomputed here).
  const basisBlock = (e, esc, D) => e.basisSnapshotId || e.basisSnapshotHash ? `<dl class="kv basis" style="margin-top:6px">${e.basisSnapshotId ? `<dt>${D.snapshotId}</dt><dd style="font:12px/1.5 'Cascadia Mono',Consolas,monospace;word-break:break-all">${esc(e.basisSnapshotId)}</dd>` : ''}${e.basisSnapshotHash ? `<dt>SHA-256</dt><dd class="sha256" style="font:12px/1.5 'Cascadia Mono',Consolas,monospace;word-break:break-all">${esc(e.basisSnapshotHash)}</dd>` : ''}</dl>` : '';

  async function fillMore(id) {
    const box = document.getElementById('more-' + id);
    if (!box) return;
    const item = await fetch('/api/audit/events/' + encodeURIComponent(id)).then(r => r.ok ? r.json() : null).catch(() => null);
    if (!item) { box.textContent = '—'; return; }
    const e = item.event;
    const ref = e.target?.ref || e.target?.fields?.[0]?.ref;
    const snap = item.snapshot?.text ? esc(item.snapshot.text).replace(ref ? new RegExp(`(\\[ref=${ref}\\][^\\n]*)`) : /$^/, '<mark>$1</mark>') : '';
    box.innerHTML = `<dl class="kv">${e.target ? `<dt>${D.target}</dt><dd class="mono">${esc(JSON.stringify(e.target))}</dd>` : ''}${e.before ? `<dt>${D.before}</dt><dd>${esc(e.before.title)} · ${esc(e.before.url)}</dd>` : ''}${e.after ? `<dt>${D.after}</dt><dd>${esc(e.after.title)} · ${esc(e.after.url)}</dd>` : ''}${e.capabilities?.length ? `<dt>${D.provider}</dt><dd>${esc(e.capabilities.map(c => c.id + '@' + c.version).join(', '))}</dd>` : ''}${e.actor?.call ? `<dt>${D.call}</dt><dd class="mono">${esc(e.actor.tool || '')} ${esc(e.actor.call)}</dd>` : ''}${e.detail ? `<dt>${D.detail}</dt><dd class="mono">${esc(JSON.stringify(e.detail))}</dd>` : ''}${e.error ? `<dt>${D.error}</dt><dd>${esc(e.error)}</dd>` : ''}</dl>
      ${e.screenshot ? `<div style="margin-top:10px"><b>${D.screenshot}</b><img src="/api/audit/screens/${encodeURIComponent(e.screenshot)}" alt=""></div>` : ['navigate', 'click', 'fill', 'type', 'select', 'press', 'scroll', 'hover', 'paste'].includes(e.action) ? `<div class="muted" style="margin-top:8px">${D.noShot}</div>` : ''}
      ${snap || e.basisSnapshotHash ? `<div style="margin-top:10px"><b>${D.snapshot}</b>${basisBlock(e, esc, D)}${snap ? `<pre>${snap}</pre>` : ''}</div>` : ''}`;
  }

  async function live() {
    try {
      const status = await fetch('/api/status').then(r => r.json());
      $('#live').innerHTML = (status.activeAgents || []).map(a => `<span class="pill" title="${esc(D.active)}"><span class="dot ok"></span>${esc(WaymarkCharts.called(a.agent, a.label))} · ${esc(ago(a.lastCallAt))}</span>`).join('');
    } catch { /* offline */ }
  }

  loadTree();
  live();
  // Poll only while visible; a hidden manager window costs nothing.
  setInterval(() => { if (document.hidden) return; live(); }, 5000);
  setInterval(() => { if (!document.hidden) loadTree(); }, 20000);
})();
