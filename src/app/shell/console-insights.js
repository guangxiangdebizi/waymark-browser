// Global Insights & Token Savings Dashboard embedded inside the Waymark Console (#/insights).
(function (root) {
  'use strict';
  const I = root.WaymarkI18n;
  const C = root.WaymarkCharts;
  const { t, th } = I;
  const esc = root.AgentLabels.esc;

  const SERIES = n => `var(--series-${(n % 8) + 1})`;
  const AUTO_ICONS = {
    ocr: '<rect x="2" y="4" width="12" height="8" rx="2"/><path d="M5 8h1M8 8h3"/>',
    pointer: '<path d="M4 2.5 12 8l-3.6.8L10.5 13l-1.6.8-2.1-4.2L4 12z"/>',
    keys: '<rect x="1.5" y="4" width="13" height="8" rx="1.6"/><path d="M4 7h.1M6.5 7h.1M9 7h.1M11.5 7h.1M5 9.5h6"/>',
    idle: '<path d="M2 10c2-4 4 2 6-2s4 2 6-2"/>',
    pacing: '<circle cx="8" cy="8.5" r="5"/><path d="M8 6v3l2 1M6.5 2h3"/>',
    shield: '<path d="M8 2 3 4v4c0 3 2.2 5 5 6 2.8-1 5-3 5-6V4z"/>',
    clip: '<rect x="4" y="3" width="8" height="11" rx="1.5"/><path d="M6 3V2h4v1"/>',
    camera: '<rect x="2" y="4.5" width="12" height="8.5" rx="2"/><circle cx="8" cy="8.7" r="2.3"/><path d="M6 4.5 7 3h2l1 1.5"/>'
  };

  function dict() {
    const zh = I.locale === 'zh-CN';
    return {
      zh,
      title: t('数据面板'),
      subtitle: zh ? 'AI 在 Waymark 里做了什么、本地自动化省下了多少 Token 与人工时间' : 'What agents did in Waymark, tokens saved locally, and bottlenecks to improve',
      allAgents: zh ? '全部 Agent' : 'All agents',
      steps: zh ? 'AI 步骤' : 'AI steps',
      stepsNote: zh ? '{0} 个 Agent · {1} 个会话 · {2} 个标签页' : '{0} agents · {1} sessions · {2} tabs',
      success: zh ? '动作成功率' : 'Action success',
      successNote: zh ? '{0} 次动作，失败 {1}' : '{0} actions, {1} failed',
      tokens: zh ? '浏览器往返 Token' : 'Browser I/O tokens',
      tokensNote: zh ? 'Agent 上报真实用量：{0}' : 'Reported by agents: {0}',
      saved: zh ? 'Waymark 帮省的 Token' : 'Tokens Waymark saved',
      savedNote: zh ? '另省人工时间约 {0}' : 'Plus about {0} of human time',
      estimate: zh ? '估算' : 'Estimate',
      autoTitle: zh ? 'Waymark 替 AI 做了什么（本地零 Token）' : 'Handled locally without LLM tokens',
      ocr: zh ? '本地 OCR 识别' : 'Local ddddocr',
      ocrNote: zh ? '成功 {0} · 成功率 {1}%' : '{0} solved · {1}% success',
      pointer: zh ? '拟人贝塞尔轨迹' : 'Human pointer paths',
      pointerNote: zh ? '其中点击 {0} 次' : '{0} clicks',
      keys: zh ? '拟人键入字符' : 'Human-typed chars',
      keysNote: zh ? '按键按住与间隔对齐真人' : 'Human hold & flight timing',
      idle: zh ? '思考间隙游走' : 'Idle behaviour',
      idleNote: zh ? '滚动 {0} · 浏览 {1} · 共 {2} 次' : '{0} scrolls · {1} visits · {2} episodes',
      pacing: zh ? '拟人反应补齐' : 'Reaction pacing added',
      pacingNote: zh ? '本地自动节拍控制' : 'Human reaction window',
      challenges: zh ? '风控 / 人机验证' : 'Challenges / walls',
      challengesNote: zh ? '交给人 {0} · 拦截 {1}' : '{0} handed off · {1} blocked',
      paste: zh ? '隔离剪贴板粘贴' : 'Isolated pastes',
      pasteNote: zh ? '不碰系统剪贴板' : 'System clipboard untouched',
      screens: zh ? '溯源与快照' : 'Snapshots & reads',
      screensNote: zh ? '快照 {0} · 读取 {1}' : '{0} snapshots · {1} reads',
      trendTitle: zh ? '每日 AI 步骤' : 'Daily AI steps',
      heatTitle: zh ? '活跃时段热力图' : 'Hourly activity heatmap',
      savingsTitle: zh ? 'Token 节省与消耗账单' : 'Token savings & spend breakdown',
      timeTitle: zh ? '时间分布' : 'Time breakdown',
      toolsTitle: zh ? '高频工具调用' : 'Top MCP tools',
      failTitle: zh ? '失败原因归类' : 'Failures by cause',
      noFail: zh ? '暂无失败记录。' : 'No failures.',
      recsTitle: zh ? '自动诊断建议' : 'Automated recommendations',
      noRecs: zh ? '当前链路健康，暂无需优化项。' : 'No optimization warnings right now.',
      agentsTitle: zh ? 'Agent 横向效率对比' : 'Agents compared',
      sitesTitle: zh ? '高频站点加载与风控统计' : 'Top sites (P50 / P90 & challenges)',
      days: zh ? ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] : ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
      sec: zh ? '{0} 秒' : '{0} s', min: zh ? '{0} 分' : '{0} m', hour: zh ? '{0} 时' : '{0} h',
      saveLabels: {
        tokensSavedCaptcha: zh ? '验证码本地 ddddocr 识别省下' : 'CAPTCHAs solved locally',
        tokensSavedDiffs: zh ? '动作返回增量 diff 而非整页快照' : 'Action diffs vs full snapshots',
        tokensSavedVsScreenshots: zh ? '结构化文本快照代替视觉截图' : 'Text snapshots vs screenshots',
        tokensSavedBatch: zh ? '微动作批处理 (batch) 省去往返' : 'Micro-action batching saved turns',
        tokensSavedTruncation: zh ? '长页面按 limit 截断未发送' : 'Long pages truncated at limit',
        tokensWastedRedundantSnapshots: zh ? '重复无变化快照浪费' : 'Wasted on redundant snapshots',
        tokensBrowserIo: zh ? '浏览器往返 I/O 总估算' : 'Browser I/O total (est.)',
        tokensReported: zh ? 'Agent 主动上报真实用量' : 'Reported real LLM usage'
      },
      timeLabels: {
        browserSeconds: zh ? '浏览器执行' : 'Browser execution',
        thinkSeconds: zh ? 'Agent 思考间隔' : 'Agent thinking',
        waitSeconds: zh ? '等待页面加载' : 'Page waits',
        pacingSeconds: zh ? '拟人节奏等待' : 'Human pacing'
      },
      catLabels: {
        stale_ref: zh ? '元素引用过期' : 'Stale ref', not_visible: zh ? '元素不可见' : 'Not visible',
        paused: zh ? '人工暂停' : 'Paused', timeout: zh ? '超时' : 'Timeout',
        network: zh ? '网络/导航失败' : 'Network error', closed_page: zh ? '标签页关闭' : 'Page closed',
        bad_input: zh ? '参数错误' : 'Bad args', other: zh ? '其他' : 'Other'
      }
    };
  }

  function render(container, r, state, onChange) {
    const D = dict();
    const nf = new Intl.NumberFormat(D.zh ? 'zh-CN' : 'en');
    const num = v => {
      const n = Number(v) || 0;
      if (Math.abs(n) >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M';
      if (Math.abs(n) >= 1e4) return (n / 1e3).toFixed(n >= 1e5 ? 0 : 1) + 'k';
      return nf.format(Math.round(n * 10) / 10);
    };
    const f = (txt, ...vals) => String(txt).replace(/\{(\d+)\}/g, (_, i) => vals[i] ?? '');
    const dur = s => s >= 3600 ? f(D.hour, (s / 3600).toFixed(1)) : s >= 90 ? f(D.min, Math.round(s / 60)) : f(D.sec, Math.round(s));
    const m = Object.fromEntries((r.metrics || []).map(x => [x.id, x.value]));
    const savedTokens = (m.tokensSavedCaptcha || 0) + (m.tokensSavedDiffs || 0) + (m.tokensSavedTruncation || 0) + (m.tokensSavedVsScreenshots || 0) + (m.tokensSavedBatch || 0);
    const savedSecs = (m.secondsSavedCaptcha || 0) + Math.round((m.actions || 0) * 6);
    const colorSlots = new Map();
    const colorOf = a => { if (!colorSlots.has(a)) colorSlots.set(a, SERIES(colorSlots.size)); return colorSlots.get(a); };
    for (const a of [...(r.agents || [])].sort((x, y) => x.agent.localeCompare(y.agent))) colorOf(a.agent);

    const auto = (ic, val, k, n) => `<div class="card ins-auto"><div class="ic"><svg viewBox="0 0 16 16">${AUTO_ICONS[ic]}</svg></div><div class="v">${esc(val)}</div><div class="k">${esc(k)}</div><div class="n">${esc(n)}</div></div>`;
    const saveRow = id => {
      const item = (r.metrics || []).find(x => x.id === id);
      if (!item) return '';
      return `<div class="ins-save"><span>${esc(D.saveLabels[id] || id)}${item.estimate ? `<span class="est">${esc(D.estimate)}</span>` : ''}</span><b>${num(item.value)}</b></div>`;
    };

    const agentOpts = `<option value="">${esc(D.allAgents)}</option>` + (state.agentsSeen || []).map(a => `<option value="${esc(a.agent)}"${a.agent === state.agent ? ' selected' : ''}>${esc(a.label)}</option>`).join('');
    container.innerHTML = `
      <div class="ins-head">
        <div><h1 class="page">${esc(D.title)}</h1><p class="lede" style="margin-bottom:0">${esc(D.subtitle)}</p></div>
        <div class="ins-ctrls">
          <div class="seg" id="ins-range">${[1, 7, 30, 90].map(d => `<button data-days="${d}" class="${state.days === d ? 'on' : ''}">${d === 1 ? '24h' : d + 'd'}</button>`).join('')}</div>
          <select class="select" id="ins-agent" aria-label="${esc(D.allAgents)}">${agentOpts}</select>
          <a class="btn sm" href="/legacy/insights?classic=1" target="_blank" rel="noopener">${th('全屏视图')}</a>
        </div>
      </div>
      <section class="ins-hero">
        <div class="card ins-kpi"><span class="k">${esc(D.steps)}</span><span class="v">${num(m.calls || m.actions)}</span><span class="n">${esc(f(D.stepsNote, m.agents || 0, m.sessions || 0, m.tabs || 0))}</span></div>
        <div class="card ins-kpi ins-ring">${C.ring(m.successRate || 0, (m.successRate || 0) >= 90 ? 'var(--ok)' : (m.successRate || 0) >= 70 ? 'var(--warn)' : 'var(--bad)')}<div><span class="k">${esc(D.success)}</span><span class="v">${m.actions ? m.successRate + '%' : '—'}</span><span class="n">${esc(f(D.successNote, num(m.actions || 0), num(m.failures || 0)))}</span></div></div>
        <div class="card ins-kpi"><span class="k">${esc(D.tokens)} <span class="est">${esc(D.estimate)}</span></span><span class="v">${num(m.tokensBrowserIo || 0)}</span><span class="n">${esc(f(D.tokensNote, m.tokensReported ? num(m.tokensReported) : '—'))}</span></div>
        <div class="card ins-kpi accent"><span class="k">${esc(D.saved)} <span class="est">${esc(D.estimate)}</span></span><span class="v">${num(savedTokens)}</span><span class="n">${esc(f(D.savedNote, dur(savedSecs)))}</span></div>
      </section>
      <h2 class="sec">${esc(D.autoTitle)}</h2>
      <section class="ins-autos">
        ${auto('ocr', num(m.ocrRuns || 0), D.ocr, f(D.ocrNote, num(m.ocrSolved || 0), m.ocrSuccessRate || 0))}
        ${auto('pointer', num(m.pointerPaths || 0), D.pointer, f(D.pointerNote, num(m.pointerClicks || 0)))}
        ${auto('keys', num(m.humanKeystrokes || 0), D.keys, D.keysNote)}
        ${auto('idle', num(m.idleMoves || 0), D.idle, f(D.idleNote, num(m.idleScrolls || 0), num(m.idleVisits || 0), num(m.idleBehaviours || 0)))}
        ${auto('pacing', dur(m.pacingSeconds || 0), D.pacing, D.pacingNote)}
        ${auto('shield', num(m.challengesDetected || 0), D.challenges, f(D.challengesNote, num(m.humanHandoffs || 0), num(m.blockedByChallenge || 0)))}
        ${auto('clip', num(m.isolatedPastes || 0), D.paste, D.pasteNote)}
        ${auto('camera', num(m.screenshots || 0), D.screens, f(D.screensNote, num(m.snapshots || 0), num(m.reads || 0)))}
      </section>
      <section class="ins-grid2">
        <div class="card ins-box"><h3>${esc(D.trendTitle)}</h3><div class="ins-legend" id="ins-legend"></div><div class="ins-chart-wrap" id="ins-trend"></div></div>
        <div class="card ins-box"><h3>${esc(D.heatTitle)}</h3><div class="ins-chart-wrap" id="ins-heat"></div></div>
      </section>
      <section class="ins-grid3">
        <div class="card ins-box"><h3>${esc(D.savingsTitle)}</h3>${['tokensSavedCaptcha', 'tokensSavedDiffs', 'tokensSavedVsScreenshots', 'tokensSavedBatch', 'tokensSavedTruncation', 'tokensWastedRedundantSnapshots', 'tokensBrowserIo', 'tokensReported'].map(saveRow).join('')}</div>
        <div class="card ins-box"><h3>${esc(D.timeTitle)}</h3><div id="ins-time"></div><h3 style="margin-top:18px">${esc(D.toolsTitle)}</h3><div id="ins-tools"></div></div>
        <div class="card ins-box"><h3>${esc(D.failTitle)}</h3><div id="ins-fails"></div></div>
      </section>
      <h2 class="sec">${esc(D.agentsTitle)}</h2>
      <div class="card ins-box" style="overflow:auto">${(r.agents || []).length ? `<table class="t"><thead><tr><th>Agent</th><th class="num">${D.zh ? '会话' : 'Sessions'}</th><th class="num">${D.zh ? '动作' : 'Actions'}</th><th class="num">${D.zh ? '成功率' : 'Success'}</th><th class="num">${D.zh ? 'Token/会话' : 'Tok/sess'}</th></tr></thead><tbody>${r.agents.map(a => `<tr><td><span style="display:inline-flex;align-items:center;gap:8px"><i class="swatch" style="background:${colorOf(a.agent)}"></i>${esc(a.label)}</span></td><td class="num">${num(a.sessions)}</td><td class="num">${num(a.actions)}</td><td class="num">${a.actions ? a.successRate + '%' : '—'}</td><td class="num">${num(a.tokensPerSession)}</td></tr>`).join('')}</tbody></table>` : '<div class="muted">—</div>'}</div>
      <h2 class="sec">${esc(D.sitesTitle)}</h2>
      <div class="card ins-box" style="overflow:auto">${(r.sites || []).length ? `<table class="t"><thead><tr><th>${D.zh ? '站点' : 'Site'}</th><th class="num">${D.zh ? '打开' : 'Opens'}</th><th class="num">${D.zh ? '动作' : 'Actions'}</th><th class="num">${D.zh ? '失败' : 'Fail'}</th><th class="num">p50</th><th class="num">p90</th><th class="num">${D.zh ? '验证' : 'Chall'}</th></tr></thead><tbody>${r.sites.slice(0, 12).map(s => `<tr><td>${esc(s.host)}</td><td class="num">${s.navigations}</td><td class="num">${s.actions}</td><td class="num">${s.failures}</td><td class="num">${s.p50NavigateMs ? (s.p50NavigateMs / 1000).toFixed(1) + 's' : '—'}</td><td class="num">${s.p90NavigateMs ? (s.p90NavigateMs / 1000).toFixed(1) + 's' : '—'}</td><td class="num">${s.challenges}</td></tr>`).join('')}</tbody></table>` : '<div class="muted">—</div>'}</div>`;

    container.querySelectorAll('#ins-range button').forEach(btn => btn.addEventListener('click', () => onChange({ days: Number(btn.dataset.days) })));
    container.querySelector('#ins-agent')?.addEventListener('change', ev => onChange({ agent: ev.target.value }));

    const daily = r.daily || [];
    const agentIds = [...new Set(daily.flatMap(d => Object.keys(d.agents || {})))];
    const totals = Object.fromEntries(agentIds.map(id => [id, daily.reduce((s, d) => s + (d.agents[id] || 0), 0)]));
    agentIds.sort((a, b) => totals[b] - totals[a]);
    const labelOf = id => (r.agents || []).find(a => a.agent === id)?.label || id;
    const series = agentIds.length
      ? agentIds.slice(0, 7).map(id => ({ name: labelOf(id), color: colorOf(id), values: daily.map(d => d.agents[id] || 0) }))
      : [{ name: D.steps, color: 'var(--series-1)', values: daily.map(d => d.actions || 0) }];
    container.querySelector('#ins-legend').innerHTML = series.length > 1 ? series.map(s => `<span><i class="swatch" style="background:${s.color}"></i>${esc(s.name)}</span>`).join('') : '';
    C.columns(container.querySelector('#ins-trend'), { labels: daily.map(d => d.day.slice(5).replace('-', '/')), series, format: num, emptyText: '—' });
    const order = [1, 2, 3, 4, 5, 6, 0];
    if (r.heatmap?.length === 7) C.heatmap(container.querySelector('#ins-heat'), { matrix: order.map(i => r.heatmap[i]), rows: order.map(i => D.days[i]), format: num, unit: D.steps });
    C.hbars(container.querySelector('#ins-time'), { rows: ['thinkSeconds', 'browserSeconds', 'waitSeconds', 'pacingSeconds'].map((id, i) => ({ label: D.timeLabels[id], value: m[id] || 0, color: SERIES(i) })), format: dur });
    C.hbars(container.querySelector('#ins-tools'), { rows: (r.tools || []).slice(0, 8).map(x => ({ label: x.tool, value: x.calls, title: `${x.tool}: ${x.calls} · ${x.avgMs} ms` })), format: num });
    if (r.failures?.byCategory?.length) C.hbars(container.querySelector('#ins-fails'), { rows: r.failures.byCategory.map(c => ({ label: D.catLabels[c.category] || c.category, value: c.count, title: c.example })), format: num, color: 'var(--bad)' });
    else container.querySelector('#ins-fails').innerHTML = `<div class="muted">${esc(D.noFail)}</div>`;
  }

  root.WaymarkConsoleInsights = { render };
})(globalThis);
