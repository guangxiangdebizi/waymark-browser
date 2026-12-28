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
    return {
      title: t('数据面板'),
      subtitle: t('AI 在 Waymark 里做了什么、本地自动化省下了多少 Token 与人工时间'),
      allAgents: t('全部 Agent'),
      steps: t('AI 步骤'),
      stepsNote: t('{0} 个 Agent · {1} 个会话 · {2} 个标签页'),
      success: t('动作成功率'),
      successNote: t('{0} 次动作，失败 {1}'),
      tokens: t('浏览器往返 Token'),
      tokensNote: t('Agent 上报真实用量：{0}'),
      saved: t('Waymark 帮省的 Token'),
      estimate: t('估算'),
      autoTitle: t('Waymark 替 AI 做了什么（本地零 Token）'),
      ocr: t('本地 OCR 识别'),
      ocrNote: t('成功 {0} · 成功率 {1}%'),
      pointer: t('拟人贝塞尔轨迹'),
      pointerNote: t('其中点击 {0} 次'),
      keys: t('拟人键入字符'),
      keysNote: t('按键按住与间隔对齐真人'),
      idle: t('思考间隙游走'),
      idleNote: t('滚动 {0} · 浏览 {1} · 共 {2} 次'),
      pacing: t('拟人反应补齐'),
      pacingNote: t('本地自动节拍控制'),
      challenges: t('风控 / 人机验证'),
      challengesNote: t('交给人 {0} · 拦截 {1}'),
      paste: t('隔离剪贴板粘贴'),
      pasteNote: t('不碰系统剪贴板'),
      screens: t('溯源与快照'),
      screensNote: t('快照 {0} · 读取 {1}'),
      trendTitle: t('每日 AI 步骤'),
      heatTitle: t('活跃时段热力图'),
      savingsTitle: t('Token 节省与消耗账单'),
      timeTitle: t('时间分布'),
      toolsTitle: t('高频工具调用'),
      failTitle: t('失败原因归类'),
      noFail: t('暂无失败记录。'),
      recsTitle: t('自动诊断建议'),
      noRecs: t('当前链路健康，暂无需优化项。'),
      agentsTitle: t('Agent 横向效率对比'),
      sitesTitle: t('高频站点加载与风控统计'),
      days: [t('周日'), t('周一'), t('周二'), t('周三'), t('周四'), t('周五'), t('周六')],
      sec: t('{0} 秒'), min: t('{0} 分'), hour: t('{0} 时'),
      saveLabels: {
        tokensSavedCaptcha: t('验证码本地 ddddocr 识别省下'),
        tokensSavedDiffs: t('动作返回增量 diff 而非整页快照'),
        tokensSavedVsScreenshots: t('结构化文本快照代替视觉截图'),
        tokensSavedBatch: t('微动作批处理 (batch) 省去往返'),
        tokensSavedTruncation: t('长页面按 limit 截断未发送'),
        tokensWastedRedundantSnapshots: t('重复无变化快照浪费'),
        tokensBrowserIo: t('浏览器往返 I/O 总估算'),
        tokensReported: t('Agent 主动上报真实用量')
      },
      timeLabels: {
        browserSeconds: t('浏览器执行'),
        thinkSeconds: t('Agent 思考间隔'),
        waitSeconds: t('等待页面加载'),
        pacingSeconds: t('拟人节奏等待')
      },
      catLabels: {
        stale_ref: t('元素引用过期'), not_visible: t('元素不可见'),
        paused: t('人工暂停'), timeout: t('超时'),
        network: t('网络/导航失败'), closed_page: t('标签页关闭'),
        bad_input: t('参数错误'), other: t('其他')
      }
    };
  }

  function render(container, r, state, onChange, ctx) {
    const D = dict();
    const nf = new Intl.NumberFormat(I.locale);
    const num = v => {
      const n = Number(v) || 0;
      if (Math.abs(n) >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M';
      if (Math.abs(n) >= 1e4) return (n / 1e3).toFixed(n >= 1e5 ? 0 : 1) + 'k';
      return nf.format(Math.round(n * 10) / 10);
    };
    const f = (txt, ...vals) => String(txt).replace(/\{(\d+)\}/g, (_, i) => vals[i] ?? '');
    const dur = s => s >= 3600 ? f(D.hour, (s / 3600).toFixed(1)) : s >= 90 ? f(D.min, Math.round(s / 60)) : f(D.sec, Math.round(s));
    const m = Object.fromEntries((r.metrics || []).map(x => [x.id, x.value]));
    const savedTokens = C.savedTokens(m);
    const query = new URLSearchParams({ days: String(state.days), ...(state.agent ? { agent: state.agent } : {}) });
    const daily = r.daily || [], agents = r.agents || [], recent = r.failures?.recent || [];
    const colors = new Map();
    const colorOf = id => {
      if (!colors.has(id)) colors.set(id, SERIES(colors.size));
      return colors.get(id);
    };
    const series = C.dailySeries(daily, agents, colorOf, t('其他'), D.steps);
    const scope = r.range?.from && r.range?.to ? [ctx.dateTime(r.range.from), ctx.dateTime(r.range.to)].join(' – ') : '';
    const entry = (id, name, color) => {
      const text = `<i class="swatch" style="background:${color}"></i>${esc(name)}`;
      return id && id !== state.agent ? `<button type="button" data-agent="${esc(id)}" title="${th('按 AI 筛选')}">${text}</button>` : `<span>${text}</span>`;
    };
    const trace = x => `/legacy/agents?${esc(new URLSearchParams({ session: x.sessionKey, event: x.eventId }))}`;
    const empty = th('这段时间没有记录。');
    const reported = C.reportedUsage(r, m.tokensReported, num);
    C.hideTip();
    const auto = (ic, val, k, n) => `<div class="card ins-auto"><div class="ic"><svg viewBox="0 0 16 16">${AUTO_ICONS[ic]}</svg></div><div class="v">${esc(val)}</div><div class="k">${esc(k)}</div><div class="n">${esc(n)}</div></div>`;
    const saveRow = id => {
      const item = (r.metrics || []).find(x => x.id === id);
      if (!item) return '';
      return `<div class="ins-save"><span>${esc(D.saveLabels[id] || id)}${item.estimate ? `<span class="est">${esc(D.estimate)}</span>` : ''}</span><b>${id === 'tokensReported' ? reported : num(item.value)}</b></div>`;
    };

    const agentOpts = `<option value="">${esc(D.allAgents)}</option>` + (state.agentsSeen || []).map(a => `<option value="${esc(a.agent)}"${a.agent === state.agent ? ' selected' : ''}>${esc(a.label)}</option>`).join('');
    container.innerHTML = `
      <div class="ins-head">
        <div><h1 class="page">${esc(D.title)}</h1><p class="ins-period">${esc(scope || D.subtitle)}</p></div>
        <div class="ins-ctrls">
          <div class="seg" id="ins-range">${[1, 7, 30, 90].map(d => `<button data-days="${d}" aria-pressed="${state.days === d}" class="${state.days === d ? 'on' : ''}">${d === 1 ? '24h' : d + 'd'}</button>`).join('')}</div>
          <select class="select" id="ins-agent" aria-label="${esc(D.allAgents)}">${agentOpts}</select>
          ${state.agent ? `<button class="btn sm" id="ins-clear" aria-label="${th('清除筛选')}" title="${th('清除筛选')}">${ctx.ic('x')}<span>${th('清除筛选')}</span></button>` : ''}
          <button class="btn sm" id="ins-refresh">${th('刷新')}</button>
          <button class="btn sm" id="ins-export" aria-label="${th('导出')}" title="${th('导出')}">${ctx.ic('download')}<span>${th('导出')}</span></button>
          <a class="btn sm" href="/legacy/insights?classic=1&amp;${esc(query)}" target="_blank" rel="noopener" aria-label="${th('全屏视图')}" title="${th('全屏视图')}">${ctx.ic('external')}<span>${th('全屏视图')}</span></a>
        </div>
      </div>
      <div id="ins-report">
      <section class="ins-hero">
        <div class="card ins-kpi"><span class="k">${esc(D.steps)}</span><span class="v">${num(m.calls || m.actions)}</span><span class="n">${esc(f(D.stepsNote, m.agents || 0, m.sessions || 0, m.tabs || 0))}</span></div>
        <div class="card ins-kpi ins-ring">${m.actions ? C.ring(m.successRate, m.successRate >= 90 ? 'var(--ok)' : m.successRate >= 70 ? 'var(--warn)' : 'var(--bad)') : ''}<div><span class="k">${esc(D.success)}</span><span class="v">${m.actions ? m.successRate + '%' : '—'}</span><span class="n">${esc(f(D.successNote, num(m.actions || 0), num(m.failures || 0)))}</span></div></div>
        <div class="card ins-kpi"><span class="k">${esc(D.tokens)} <span class="est">${esc(D.estimate)}</span></span><span class="v">${num(m.tokensBrowserIo || 0)}</span><span class="n">${esc(f(D.tokensNote, reported))}</span></div>
        <button type="button" class="card ins-kpi accent" aria-controls="ins-savings"><span class="k">${esc(D.saved)} <span class="est">${esc(D.estimate)}</span></span><span class="v">${num(savedTokens)}</span><span class="n">${th('节省与消耗')} ${ctx.ic('arrow')}</span></button>
      </section>
      <section class="ins-grid2">
        <div class="card ins-box"><h3>${esc(D.trendTitle)}</h3><div class="ins-chart-wrap" id="ins-trend"></div><div class="ins-legend" id="ins-legend"></div></div>
        <div class="card ins-box"><h3>${esc(D.failTitle)}</h3><div id="ins-fails"></div>
          ${recent.length ? `<h3 class="ins-sub">${th('最近失败')}</h3>${recent.slice(0, 3).map(x => `<a class="ins-event" href="${trace(x)}" target="_blank" rel="noopener">
            <span><b>${esc(x.action)}</b> · ${esc(ctx.dateTime(x.at))}<small title="${esc(x.error)}">${esc(x.error)}</small></span>${ctx.ic('external')}</a>`).join('')}` : ''}
        </div>
      </section>
      <section class="ins-grid3">
        <div class="card ins-box" id="ins-savings" tabindex="-1"><h3>${esc(D.savingsTitle)}</h3>${['tokensSavedCaptcha', 'tokensSavedDiffs', 'tokensSavedVsScreenshots', 'tokensSavedBatch', 'tokensSavedTruncation', 'tokensWastedRedundantSnapshots', 'tokensBrowserIo', 'tokensReported'].map(saveRow).join('')}</div>
        <div class="card ins-box"><h3>${esc(D.timeTitle)}</h3><div id="ins-time"></div><h3 style="margin-top:18px">${esc(D.toolsTitle)}</h3><div id="ins-tools"></div></div>
        <div class="card ins-box"><h3>${esc(D.heatTitle)}</h3><div class="ins-chart-wrap" id="ins-heat"></div></div>
      </section>
      <details class="ins-more"><summary>${esc(D.autoTitle)}</summary>
      <section class="ins-autos">
        ${auto('ocr', num(m.ocrRuns || 0), D.ocr, m.ocrRuns ? f(D.ocrNote, num(m.ocrSolved || 0), m.ocrSuccessRate || 0) : '—')}
        ${auto('pointer', num(m.pointerPaths || 0), D.pointer, f(D.pointerNote, num(m.pointerClicks || 0)))}
        ${auto('keys', num(m.humanKeystrokes || 0), D.keys, D.keysNote)}
        ${auto('idle', num(m.idleMoves || 0), D.idle, f(D.idleNote, num(m.idleScrolls || 0), num(m.idleVisits || 0), num(m.idleBehaviours || 0)))}
        ${auto('pacing', dur(m.pacingSeconds || 0), D.pacing, D.pacingNote)}
        ${auto('shield', num(m.challengesDetected || 0), D.challenges, f(D.challengesNote, num(m.humanHandoffs || 0), num(m.blockedByChallenge || 0)))}
        ${auto('clip', num(m.isolatedPastes || 0), D.paste, D.pasteNote)}
        ${auto('camera', num(m.screenshots || 0), D.screens, f(D.screensNote, num(m.snapshots || 0), num(m.reads || 0)))}
      </section></details>
      <h2 class="sec">${esc(D.agentsTitle)}</h2>
      <div class="card ins-box" style="overflow:auto">${(r.agents || []).length ? `<table class="t"><thead><tr><th>Agent</th><th class="num">${t('会话')}</th><th class="num">${t('动作')}</th><th class="num">${t('成功率')}</th><th class="num">${th('token/会话（估）')}</th></tr></thead><tbody>${r.agents.map(a => `<tr><td><span class="ins-who">${entry(a.agent, a.label, colorOf(a.agent))}</span></td><td class="num">${num(a.sessions)}</td><td class="num">${num(a.actions)}</td><td class="num">${a.actions ? a.successRate + '%' : '—'}</td><td class="num">${num(a.tokensPerSession)}</td></tr>`).join('')}</tbody></table>` : '<div class="muted">—</div>'}</div>
      <h2 class="sec">${esc(D.sitesTitle)}</h2>
      <div class="card ins-box" style="overflow:auto">${(r.sites || []).length ? `<table class="t"><thead><tr><th>${t('站点')}</th><th class="num">${t('打开')}</th><th class="num">${t('动作')}</th><th class="num">${t('失败')}</th><th class="num">p50</th><th class="num">p90</th><th class="num">${t('验证')}</th></tr></thead><tbody>${r.sites.slice(0, 12).map(s => `<tr><td>${esc(s.host)}</td><td class="num">${s.navigations}</td><td class="num">${s.actions}</td><td class="num">${s.failures}</td><td class="num">${s.p50NavigateMs ? (s.p50NavigateMs / 1000).toFixed(1) + 's' : '—'}</td><td class="num">${s.p90NavigateMs ? (s.p90NavigateMs / 1000).toFixed(1) + 's' : '—'}</td><td class="num">${s.challenges}</td></tr>`).join('')}</tbody></table>` : '<div class="muted">—</div>'}</div></div>`;

    const change = patch => {
      // Keep the controls available during a slow query, but never export or link to stale results.
      C.hideTip();
      container.querySelector('#ins-export').disabled = true;
      container.querySelector('.ins-head a').hidden = true;
      container.querySelector('#ins-report').innerHTML = `<p role="status">${th('读取中…')}</p>`;
      onChange({ days: Number(container.querySelector('#ins-range .on').dataset.days), agent: container.querySelector('#ins-agent').value, ...patch });
    };
    container.querySelectorAll('#ins-range button').forEach(btn => btn.addEventListener('click', () => {
      for (const item of container.querySelectorAll('#ins-range button')) {
        item.classList.toggle('on', item === btn);
        item.setAttribute('aria-pressed', String(item === btn));
      }
      change({});
    }));
    container.querySelector('#ins-export').onclick = ev => root.WaymarkExport(ctx, ev.currentTarget, '/api/insights?' + query);
    container.querySelector('#ins-agent').onchange = () => change({});
    container.querySelector('#ins-refresh').onclick = () => change({});
    const filter = agent => {
      container.querySelector('#ins-agent').value = agent;
      container.querySelector('.ins-head').scrollIntoView({ block: 'start' });
      change({ agent });
    };
    container.querySelector('#ins-clear')?.addEventListener('click', () => filter(''));
    if (!(r.metrics || []).some(item => item.value > 0) && !agents.length && !r.tools?.length && !r.sites?.length) {
      container.querySelector('#ins-report').innerHTML = `<div class="card empty">${empty}</div>`;
      return;
    }
    container.querySelector('[aria-controls="ins-savings"]').onclick = () => {
      const details = container.querySelector('#ins-savings');
      details.focus({ preventScroll: true });
      details.scrollIntoView({ block: 'start' });
    };
    container.querySelector('#ins-legend').innerHTML = series.length > 1 ? series.map(s => entry(s.id, s.name, s.color)).join('') : '';
    container.querySelectorAll('[data-agent]').forEach(btn => btn.addEventListener('click', () => filter(btn.dataset.agent)));
    C.columns(container.querySelector('#ins-trend'), { labels: daily.map(d => d.day.slice(5).replace('-', '/')), series, format: num, emptyText: empty });
    const order = [1, 2, 3, 4, 5, 6, 0];
    if (r.heatmap?.length === 7) C.heatmap(container.querySelector('#ins-heat'), { matrix: order.map(i => r.heatmap[i]), rows: order.map(i => D.days[i]), format: num, unit: D.steps });
    C.hbars(container.querySelector('#ins-time'), { rows: ['thinkSeconds', 'browserSeconds', 'waitSeconds', 'pacingSeconds'].map((id, i) => ({ label: D.timeLabels[id], value: m[id] || 0, color: SERIES(i) })), format: dur });
    C.hbars(container.querySelector('#ins-tools'), { rows: (r.tools || []).slice(0, 8).map(x => ({ label: x.tool, value: x.calls, title: `${x.tool}: ${x.calls} · ${x.avgMs} ms` })), format: num });
    if (r.failures?.byCategory?.length) C.hbars(container.querySelector('#ins-fails'), { rows: r.failures.byCategory.map(c => ({ label: D.catLabels[c.category] || c.category, value: c.count, title: c.example })), format: num, color: 'var(--bad)' });
    else container.querySelector('#ins-fails').innerHTML = `<div class="muted">${m.actions ? esc(D.noFail) : empty}</div>`;
  }

  root.WaymarkConsoleInsights = { render };
})(globalThis);
