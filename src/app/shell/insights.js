// Insights dashboard: GET /api/insights and render, in the page's language (i18n.cjs).
(function () {
  const C = window.WaymarkCharts;
  const esc = C.esc;
  const { t, locale } = window.WaymarkI18n;
  const D = {
    title: t('数据面板'),
    subtitle: t('AI 在 Waymark 里做了什么、Waymark 替它做了什么、哪里还能更好'),
    loading: t('读取中…'),
    openManager: t('打开管理中心 →'),
    allAgents: t('全部 agent'),
    steps: t('AI 步骤'),
    stepsNote: t('{0} 个 agent · {1} 个会话 · {2} 个标签页'),
    success: t('动作成功率'),
    successNote: t('{0} 次动作，失败 {1}'),
    tokens: t('浏览器往返 token'),
    tokensNote: t('已上报真实用量 {0}'),
    saved: t('Waymark 帮省的 token'),
    savedNote: t('另省人工时间约 {0}'),
    automationTitle: t('Waymark 替 agent 做了什么'),
    automationLead: t('这些操作在本地完成，不经过模型，不花 token。'),
    ocr: t('ddddocr 识别'),
    ocrNote: t('成功 {0} · 成功率 {1}%'),
    pointer: t('拟人鼠标轨迹'),
    pointerNote: t('其中点击 {0} 次'),
    keys: t('拟人键入字符'),
    keysNote: t('按键时长与间隔像人一样'),
    idle: t('空闲时随机游走'),
    idleNote: t('滚动 {0} · 浏览 {1} · 共 {2} 次行为'),
    pacing: t('反应时间补齐'),
    pacingNote: t('AI 回得比人快时等的秒数'),
    challenges: t('人机验证 / 反爬拦截'),
    challengesNote: t('交给人处理 {0} · 阻止自动化 {1}'),
    paste: t('隔离剪贴板粘贴'),
    pasteNote: t('不碰系统剪贴板'),
    screens: t('溯源截图'),
    screensNote: t('快照 {0} · 读取 {1}'),
    trendTitle: t('每天的 AI 步骤'),
    trendLead: t('按 agent 堆叠；悬停查看当天明细。'),
    heatTitle: t('活跃时段'),
    heatLead: t('一周中各小时的 AI 步骤数（本机时间）。'),
    agentsTitle: t('Agent 对比'),
    agentsLead: t('同样的浏览器，不同 agent 的效率。'),
    savingsTitle: t('节省与消耗'),
    savingsLead: t('带「估算」的数字依赖下方假设，可在配置 insights 中修改。'),
    recsTitle: t('改进建议'),
    recsLead: t('根据溯源记录自动发现的问题和机会。'),
    noRecs: t('暂时没有发现需要改进的地方。'),
    repeatTitle: t('重复度'),
    repeatLead: t('反复出现的网址和步骤序列，适合缓存、写成脚本或做成技能。'),
    urls: t('重复访问的页面'),
    seqs: t('重复的步骤序列'),
    noRepeat: t('没有明显重复。'),
    redundant: t('页面未变却重复快照：{0} 次'),
    failTitle: t('失败分析'),
    failLead: t('失败按原因归类，点开管理中心可看到每一步。'),
    noFail: t('没有失败。'),
    recentFail: t('最近失败'),
    sitesTitle: t('站点'),
    sitesLead: t('最常操作的站点、失败率和加载速度。'),
    toolsTitle: t('工具调用'),
    timeTitle: t('时间花在哪'),
    estimate: t('估算'),
    assumptionsTitle: t('估算假设'),
    foot: t('所有数据只保存在这台电脑上，Waymark 不上传任何记录。'),
    col: {
      agent: 'Agent',
      sessions: t('会话'),
      steps: t('动作'),
      rate: t('成功率'),
      avgSteps: t('平均步数/会话'),
      avgMin: t('平均时长(分)'),
      tokens: t('token/会话（估）'),
      identity: t('身份来源'),
      host: t('站点'),
      nav: t('打开'),
      fail: t('失败'),
      p50: t('加载 p50'),
      p90: t('加载 p90'),
      chall: t('验证'),
      tool: t('工具'),
      calls: t('调用'),
      avgMs: t('平均耗时'),
      tok: t('token（估）'),
      url: t('页面'),
      count: t('次数'),
      seq: t('步骤'),
      when: t('时间'),
      what: t('动作'),
      err: t('错误')
    },
    time: {
      browserSeconds: t('浏览器执行'),
      thinkSeconds: t('Agent 思考（调用间隔）'),
      waitSeconds: t('等待页面'),
      pacingSeconds: t('拟人节奏等待')
    },
    save: {
      tokensSavedCaptcha: t('验证码本地识别'),
      tokensSavedDiffs: t('动作返回差异而非整页快照'),
      tokensSavedTruncation: t('长页面截断未发送'),
      tokensSavedVsScreenshots: t('文本快照代替截图'),
      tokensSavedBatch: t('微动作批处理省去往返'),
      tokensWastedRedundantSnapshots: t('重复快照浪费'),
      tokensBrowserIo: t('浏览器往返总量'),
      tokensReported: t('Agent 上报的真实用量')
    },
    cat: {
      stale_ref: t('元素引用过期'),
      not_visible: t('元素不可见'),
      paused: t('被用户暂停'),
      timeout: t('超时'),
      network: t('网络 / 导航错误'),
      closed_page: t('页面已关闭'),
      bad_input: t('参数错误'),
      other: t('其他')
    },
    sev: {
      high: t('优先处理'),
      medium: t('建议'),
      info: t('提示')
    },
    formula: {
      tokensSavedCaptcha: t('本地识别成功数 × AI 识别一次的 token × 无 OCR 时平均尝试次数'),
      tokensSavedDiffs: t('每次动作：(该标签页上次快照大小 − 动作返回大小) ÷ 每 token 字符数'),
      tokensSavedVsScreenshots: t('每次快照/读取：max(0, 一张截图的 token − 返回的 token)'),
      tokensSavedBatch: t('每次 batch 调用：(完成步数 - 1) × 1200 估算省去的大模型往返 token'),
      tokensSavedTruncation: t('read 超出上限而没有发给 agent 的页面文字'),
      tokensWastedRedundantSnapshots: t('与本会话该标签页上一次快照完全相同的快照大小 ÷ 每 token 字符数'),
      tokensBrowserIo: t('每次工具调用的（请求 + 返回）字符数 ÷ 每 token 字符数（截图图片字节不计）')
    },

    ids: {
      declared: t('自报'),
      'mcp-client': t('MCP 客户端'),
      env: t('环境变量'),
      'user-agent': t('UA 推断'),
      tty: t('终端'),
      'local-ui': t('本地界面'),
      system: t('系统'),
      unknown: t('未知'),
      legacy: t('旧记录')
    },
    days: [t('周日'), t('周一'), t('周二'), t('周三'), t('周四'), t('周五'), t('周六')],
    sec: t('{0} 秒'),
    min: t('{0} 分钟'),
    hour: t('{0} 小时'),
    assume: {
      charsPerToken: t('每 token 字符数'),
      screenshotTokens: t('一张截图的视觉 token'),
      captchaTokensPerAttempt: t('AI 识别一次验证码的 token'),
      captchaAttemptsWithoutOcr: t('无本地 OCR 时平均尝试次数'),
      humanSecondsPerCaptcha: t('人工解一次验证码（秒）'),
      sessionGapMinutes: t('会话切分间隔（分钟）'),
      thinkCapSeconds: t('思考时间单次上限（秒）'),
      slowNavigateMs: t('慢页面阈值（毫秒）'),
      repeatThreshold: t('重复判定次数')
    },
    rec: {
      agent_failure_rate: [t('{agent} 的动作成功率只有 {rate}%'), t('共失败 {failures} 次。看看失败分类：多数是引用过期或元素不可见时，让它在导航后先 snapshot，再按返回的 changes 操作。')],
      site_failure_rate: [t('{host} 上的失败偏多'), t('{actions} 次动作失败 {failures} 次。这个站点可能有动态页面或拦截，可考虑加等待条件、或为它写专门的步骤。')],
      stale_refs: [t('元素引用过期 {count} 次'), t('页面变化后还在用旧的 ref。动作结果里已经带了 changes 和新 ref，agent 应优先使用它们而不是旧快照。')],
      redundant_snapshots: [t('页面没变却重复快照 {count} 次'), t('大约浪费 {tokens} token。动作返回的 changes 已经描述了变化，同一页面无需再次 snapshot。')],
      repeated_url: [t('{url} 被打开了 {count} 次'), t('分布在 {sessions} 个会话里。如果内容变化不频繁，可以缓存结果，或把这段流程做成脚本 / 技能。')],
      repeated_sequence: [t('同一串 {steps} 步操作重复了 {count} 次'), t('{sequence}。这是固定流程的信号，适合写成脚本或技能，省掉每次的推理 token。')],
      slow_site: [t('{host} 加载较慢'), t('90% 的打开耗时在 {p90} 秒以内。可以在这个站点上减少整页跳转，或接受更长的等待。')],
      challenge_hotspot: [t('{host} 经常需要人工验证'), t('已交给人 {count} 次。可以提前人工登录保持会话，或把它加入受保护站点。')],
      large_reads: [t('有 {count} 次读取超过 2 万字符'), t('共约 {tokens} token。用 snapshot 或给 read 加 limit，只取需要的部分。')],
      long_sessions: [t('{count} 个会话超过 40 步'), t('最长 {max} 步。可以拆分任务，或检查是否在原地反复尝试。')],
      think_bound: [t('时间主要花在 agent 思考上'), t('思考约 {think} 分钟，浏览器执行约 {browser} 分钟。提速应从减少模型往返入手，而不是浏览器。')],
      unknown_agent: [t('有 {count} 次调用无法识别是哪个 agent'), t('给 MCP 地址加上 ?agent=名字，或设置 X-Waymark-Agent 请求头、CLI 的 --agent / WAYMARK_AGENT，溯源就能分清。')],
      captcha_saved: [t('本地识别了 {count} 个验证码'), t('估算为 agent 省下约 {tokens} token、人工约 {seconds} 秒。')]
    }
  };
  const f = (text, ...values) => String(text).replace(/\{(\d+)\}/g, (_, i) => values[i] ?? '');
  const named = (text, params) => esc(String(text).replace(/\{(\w+)\}/g, (_, key) => params[key] ?? ''));
  const nf = new Intl.NumberFormat(locale);
  const num = value => {
    const n = Number(value) || 0;
    if (Math.abs(n) >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M';
    if (Math.abs(n) >= 1e4) return (n / 1e3).toFixed(n >= 1e5 ? 0 : 1) + 'k';
    return nf.format(Math.round(n * 10) / 10);
  };
  const dur = seconds => seconds >= 3600 ? f(D.hour, (seconds / 3600).toFixed(1)) : seconds >= 90 ? f(D.min, Math.round(seconds / 60)) : f(D.sec, Math.round(seconds));
  const SERIES = n => `var(--series-${(n % 8) + 1})`;
  const I = {
    ocr: '<svg viewBox="0 0 16 16"><rect x="2" y="4" width="12" height="8" rx="2"/><path d="M5 8h1M8 8h3"/></svg>',
    pointer: '<svg viewBox="0 0 16 16"><path d="M4 2.5 12 8l-3.6.8L10.5 13l-1.6.8-2.1-4.2L4 12z"/></svg>',
    keys: '<svg viewBox="0 0 16 16"><rect x="1.5" y="4" width="13" height="8" rx="1.6"/><path d="M4 7h.1M6.5 7h.1M9 7h.1M11.5 7h.1M5 9.5h6"/></svg>',
    idle: '<svg viewBox="0 0 16 16"><path d="M2 10c2-4 4 2 6-2s4 2 6-2"/></svg>',
    pacing: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8.5" r="5"/><path d="M8 6v3l2 1M6.5 2h3"/></svg>',
    shield: '<svg viewBox="0 0 16 16"><path d="M8 2 3 4v4c0 3 2.2 5 5 6 2.8-1 5-3 5-6V4z"/></svg>',
    clip: '<svg viewBox="0 0 16 16"><rect x="4" y="3" width="8" height="11" rx="1.5"/><path d="M6 3V2h4v1"/></svg>',
    camera: '<svg viewBox="0 0 16 16"><rect x="2" y="4.5" width="12" height="8.5" rx="2"/><circle cx="8" cy="8.7" r="2.3"/><path d="M6 4.5 7 3h2l1 1.5"/></svg>'
  };

  const params = new URLSearchParams(location.search);
  const state = { days: Number(params.get('days')) || 7, agent: params.get('agent') || '', agentsSeen: [] };
  document.querySelectorAll('[data-i]').forEach(node => { node.textContent = D[node.dataset.i] ?? node.textContent; });
  document.title = 'Waymark · ' + D.title;
  document.querySelectorAll('#range button').forEach(button => {
    button.classList.toggle('on', Number(button.dataset.days) === state.days);
    button.addEventListener('click', () => { state.days = Number(button.dataset.days); document.querySelectorAll('#range button').forEach(b => b.classList.toggle('on', b === button)); load(); });
  });
  $('#agent').addEventListener('change', event => { state.agent = event.target.value; load(); });
  function $(selector) { return document.querySelector(selector); }

  // Agent colors follow the agent, never its rank: the order agents were first seen fixes their slot.
  const colorSlots = new Map();
  const colorOf = agent => { if (!colorSlots.has(agent)) colorSlots.set(agent, SERIES(colorSlots.size)); return colorSlots.get(agent); };

  async function load() {
    const query = new URLSearchParams({ days: String(state.days) });
    if (state.agent) query.set('agent', state.agent);
    let report;
    try { report = await fetch('/api/insights?' + query).then(r => r.json()); }
    catch (error) { $('#main').innerHTML = `<div class="empty">${esc(error.message)}</div>`; return; }
    if (!state.agent) {
      state.agentsSeen = report.agents.map(a => ({ agent: a.agent, label: a.label }));
      [...report.agents].sort((a, b) => a.agent.localeCompare(b.agent)).forEach(a => colorOf(a.agent));
    }
    $('#agent').innerHTML = `<option value="">${esc(D.allAgents)}</option>` + state.agentsSeen.map(a => `<option value="${esc(a.agent)}"${a.agent === state.agent ? ' selected' : ''}>${esc(a.label)}</option>`).join('');
    render(report);
  }

  function render(r) {
    const m = Object.fromEntries(r.metrics.map(x => [x.id, x.value]));
    const savedTokens = m.tokensSavedCaptcha + m.tokensSavedDiffs + m.tokensSavedTruncation + m.tokensSavedVsScreenshots + (m.tokensSavedBatch || 0);
    const html = [];
    html.push(`<section class="hero">
      <div class="card"><span class="k">${esc(D.steps)}</span><span class="v">${num(m.calls || m.actions)}</span><span class="n">${esc(f(D.stepsNote, m.agents, m.sessions, m.tabs))}</span></div>
      <div class="card with-ring">${C.ring(m.successRate, m.successRate >= 90 ? 'var(--ok)' : m.successRate >= 70 ? 'var(--warn)' : 'var(--bad)')}<div style="display:flex;flex-direction:column;gap:4px"><span class="k">${esc(D.success)}</span><span class="v">${m.actions ? m.successRate + '%' : '—'}</span><span class="n">${esc(f(D.successNote, num(m.actions), num(m.failures)))}</span></div></div>
      <div class="card"><span class="k">${esc(D.tokens)}<span class="est">${esc(D.estimate)}</span></span><span class="v">${num(m.tokensBrowserIo)}</span><span class="n">${esc(f(D.tokensNote, m.tokensReported ? num(m.tokensReported) : '—'))}</span></div>
      <div class="card"><span class="k">${esc(D.saved)}<span class="est">${esc(D.estimate)}</span></span><span class="v">${num(savedTokens)}</span><span class="n">${esc(f(D.savedNote, dur(m.secondsSavedCaptcha)))}</span></div>
    </section>`);

    const auto = (icon, value, key, note) => `<div class="auto"><div class="ic">${I[icon]}</div><div class="v">${esc(value)}</div><div class="k">${esc(key)}</div><div class="n">${esc(note)}</div></div>`;
    html.push(`<h2>${esc(D.automationTitle)}</h2><p class="lead">${esc(D.automationLead)}</p><section class="autos">
      ${auto('ocr', num(m.ocrRuns), D.ocr, f(D.ocrNote, num(m.ocrSolved), m.ocrSuccessRate))}
      ${auto('pointer', num(m.pointerPaths), D.pointer, f(D.pointerNote, num(m.pointerClicks)))}
      ${auto('keys', num(m.humanKeystrokes), D.keys, D.keysNote)}
      ${auto('idle', num(m.idleMoves), D.idle, f(D.idleNote, num(m.idleScrolls), num(m.idleVisits), num(m.idleBehaviours)))}
      ${auto('pacing', dur(m.pacingSeconds), D.pacing, D.pacingNote)}
      ${auto('shield', num(m.challengesDetected), D.challenges, f(D.challengesNote, num(m.humanHandoffs), num(m.blockedByChallenge)))}
      ${auto('clip', num(m.isolatedPastes), D.paste, D.pasteNote)}
      ${auto('camera', num(m.screenshots), D.screens, f(D.screensNote, num(m.snapshots), num(m.reads)))}
    </section>`);

    html.push(`<section class="grid2" style="margin-top:26px">
      <div class="card box"><h3>${esc(D.trendTitle)}</h3><p class="lead">${esc(D.trendLead)}</p><div class="legend" id="trend-legend"></div><div id="trend"></div></div>
      <div class="card box"><h3>${esc(D.heatTitle)}</h3><p class="lead">${esc(D.heatLead)}</p><div id="heat"></div></div>
    </section>`);

    html.push(`<h2>${esc(D.recsTitle)}</h2><p class="lead">${esc(D.recsLead)}</p>`);
    html.push(r.recommendations.length ? `<section class="recs">${r.recommendations.map(rec => {
      const text = D.rec[rec.id] || [rec.id, ''];
      const sessions = rec.evidence?.sessions?.length ? `<div class="ev"><a href="/agents?session=${encodeURIComponent(rec.evidence.sessions[0])}">${t('查看相关会话 →')}</a></div>` : '';
      return `<div class="card rec ${rec.severity}"><div class="sev">${esc(D.sev[rec.severity])}</div><h4>${named(text[0], rec.params)}</h4><p>${named(text[1], rec.params)}</p>${sessions}</div>`;
    }).join('')}</section>` : `<div class="card empty">${esc(D.noRecs)}</div>`);

    html.push(`<h2>${esc(D.agentsTitle)}</h2><p class="lead">${esc(D.agentsLead)}</p><div class="card box" style="overflow:auto">${r.agents.length ? `<table class="t"><thead><tr><th>${D.col.agent}</th><th class="num">${D.col.sessions}</th><th class="num">${D.col.steps}</th><th class="num">${D.col.rate}</th><th class="num">${D.col.avgSteps}</th><th class="num">${D.col.avgMin}</th><th class="num">${D.col.tokens}</th><th>${D.col.identity}</th></tr></thead><tbody>${r.agents.map(a => `<tr>
      <td><span style="display:inline-flex;align-items:center;gap:8px"><i class="swatch" style="background:${colorOf(a.agent)}"></i><a href="/agents?agent=${encodeURIComponent(a.agent)}">${esc(a.label)}</a></span></td><td class="num">${num(a.sessions)}</td><td class="num">${num(a.actions)}</td>
      <td class="num">${a.actions ? a.successRate + '%' : '—'}</td><td class="num">${a.avgStepsPerSession}</td><td class="num">${a.avgSessionMinutes}</td><td class="num">${num(a.tokensPerSession)}</td>
      <td>${Object.entries(a.identity).map(([k, v]) => `<span class="tag ${esc(k)}">${esc(D.ids[k] || k)} ${v}</span>`).join('')}</td></tr>`).join('')}</tbody></table>` : `<div class="empty">—</div>`}</div>`);

    const saveRow = id => { const metric = r.metrics.find(x => x.id === id); return metric ? `<div class="save"><span>${esc(D.save[id])}${metric.estimate ? `<span class="est">${esc(D.estimate)}</span>` : ''}</span><b>${num(metric.value)}</b>${metric.formula ? `<small>${esc((D.formula && D.formula[id]) || metric.formula)}</small>` : ''}</div>` : ''; };
    html.push(`<section class="grid3" style="margin-top:26px">
      <div class="card box"><h3>${esc(D.savingsTitle)}</h3><p class="lead">${esc(D.savingsLead)}</p>${['tokensSavedCaptcha', 'tokensSavedDiffs', 'tokensSavedVsScreenshots', 'tokensSavedBatch', 'tokensSavedTruncation', 'tokensWastedRedundantSnapshots', 'tokensBrowserIo', 'tokensReported'].map(saveRow).join('')}</div>
      <div class="card box"><h3>${esc(D.timeTitle)}</h3><div id="time"></div><h3 style="margin-top:22px">${esc(D.toolsTitle)}</h3><div id="tools"></div></div>
      <div class="card box"><h3>${esc(D.failTitle)}</h3><p class="lead">${esc(D.failLead)}</p><div id="fails"></div>${r.failures.recent.length ? `<h3 style="margin-top:18px">${esc(D.recentFail)}</h3>${r.failures.recent.slice(0, 5).map(x => `<div style="font-size:12.5px;padding:6px 0;border-bottom:1px solid var(--line)"><a href="/agents?session=${encodeURIComponent(x.sessionKey)}&event=${encodeURIComponent(x.eventId)}">${esc(x.action)}</a> · <span class="muted">${esc(new Date(x.at).toLocaleString())}</span><div class="muted" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(x.error)}</div></div>`).join('')}` : ''}</div>
    </section>`);

    html.push(`<h2>${esc(D.repeatTitle)}</h2><p class="lead">${esc(D.repeatLead)}</p><section class="grid2">
      <div class="card box"><h3>${esc(D.urls)}</h3>${r.repetition.urls.length ? `<table class="t"><thead><tr><th>${D.col.url}</th><th class="num">${D.col.count}</th><th class="num">${D.col.sessions}</th></tr></thead><tbody>${r.repetition.urls.slice(0, 8).map(u => `<tr><td class="mono">${esc(u.url)}</td><td class="num">${u.count}</td><td class="num">${u.sessions}</td></tr>`).join('')}</tbody></table>` : `<div class="muted">${esc(D.noRepeat)}</div>`}
        <p class="muted" style="margin:12px 0 0;font-size:12.5px">${esc(f(D.redundant, r.repetition.redundantSnapshots))}</p></div>
      <div class="card box"><h3>${esc(D.seqs)}</h3>${r.repetition.sequences.length ? r.repetition.sequences.slice(0, 6).map(s => `<div style="padding:8px 0;border-bottom:1px solid var(--line)"><b>${s.count}×</b> <span class="seq">${esc(s.steps)}</span></div>`).join('') : `<div class="muted">${esc(D.noRepeat)}</div>`}</div>
    </section>`);

    html.push(`<h2>${esc(D.sitesTitle)}</h2><p class="lead">${esc(D.sitesLead)}</p><div class="card box" style="overflow:auto">${r.sites.length ? `<table class="t"><thead><tr><th>${D.col.host}</th><th class="num">${D.col.nav}</th><th class="num">${D.col.steps}</th><th class="num">${D.col.fail}</th><th class="num">${D.col.p50}</th><th class="num">${D.col.p90}</th><th class="num">${D.col.chall}</th><th>${D.col.agent}</th></tr></thead><tbody>${r.sites.slice(0, 12).map(s => `<tr><td>${esc(s.host)}</td><td class="num">${s.navigations}</td><td class="num">${s.actions}</td><td class="num">${s.failures}</td><td class="num">${s.p50NavigateMs ? (s.p50NavigateMs / 1000).toFixed(1) + ' s' : '—'}</td><td class="num">${s.p90NavigateMs ? (s.p90NavigateMs / 1000).toFixed(1) + ' s' : '—'}</td><td class="num">${s.challenges}</td><td>${s.agents.map(a => `<i class="swatch" title="${esc(a)}" style="background:${colorOf(a)};margin-right:3px"></i>`).join('')}</td></tr>`).join('')}</tbody></table>` : `<div class="empty">—</div>`}</div>`);

    html.push(`<h2>${esc(D.assumptionsTitle)}</h2><div class="card box assume">${Object.entries(r.assumptions).map(([k, v]) => `<span>${esc(D.assume[k] || k)}: <b>${esc(v)}</b></span>`).join('')}</div>`);
    html.push(`<p class="foot">${esc(D.foot)} · ${esc(new Date(r.generatedAt).toLocaleString())}</p>`);
    $('#main').innerHTML = html.join('');

    // Daily columns, one series per agent (top 7 by volume + Other), fixed color per agent.
    const agentIds = [...new Set(r.daily.flatMap(d => Object.keys(d.agents)))];
    const totals = Object.fromEntries(agentIds.map(a => [a, r.daily.reduce((s, d) => s + (d.agents[a] || 0), 0)]));
    agentIds.sort((a, b) => totals[b] - totals[a]);
    const shown = agentIds.slice(0, 7), rest = agentIds.slice(7);
    const label = id => (r.agents.find(a => a.agent === id)?.label) || (id === 'waymark' ? 'Waymark' : id);
    const series = shown.map(a => ({ name: label(a), color: colorOf(a), values: r.daily.map(d => d.agents[a] || 0) }));
    if (rest.length) series.push({ name: t('其他'), color: 'var(--text-3)', values: r.daily.map(d => rest.reduce((s, a) => s + (d.agents[a] || 0), 0)) });
    if (!series.length) series.push({ name: D.steps, color: 'var(--series-1)', values: r.daily.map(d => d.actions) });
    $('#trend-legend').innerHTML = series.length > 1 ? series.map(s => `<span><i class="swatch" style="background:${s.color}"></i>${esc(s.name)}</span>`).join('') : '';
    const dayLabel = day => { const [, mm, dd] = day.split('-'); return `${Number(mm)}/${Number(dd)}`; };
    C.columns($('#trend'), { labels: r.daily.map(d => dayLabel(d.day)), series, format: num, emptyText: '—' });
    // Monday first reads naturally in both languages.
    const order = [1, 2, 3, 4, 5, 6, 0];
    C.heatmap($('#heat'), { matrix: order.map(i => r.heatmap[i]), rows: order.map(i => D.days[i]), format: num, unit: D.steps });
    C.hbars($('#time'), { rows: ['thinkSeconds', 'browserSeconds', 'waitSeconds', 'pacingSeconds'].map((id, i) => ({ label: D.time[id], value: m[id] || 0, color: SERIES(i) })), format: dur });
    C.hbars($('#tools'), { rows: r.tools.slice(0, 8).map(t => ({ label: t.tool, value: t.calls, title: `${t.tool}: ${t.calls} · ${t.avgMs} ms · ${t.tokens} tok` })), format: num });
    if (r.failures.byCategory.length) C.hbars($('#fails'), { rows: r.failures.byCategory.map(c => ({ label: D.cat[c.category] || c.category, value: c.count, title: c.example })), format: num, color: 'var(--bad)' });
    else $('#fails').innerHTML = `<div class="muted">${esc(D.noFail)}</div>`;
  }

  addEventListener('resize', () => { clearTimeout(window.__wmResize); window.__wmResize = setTimeout(load, 250); });
  load();
  setInterval(() => { if (!document.hidden) load(); }, 30000);
})();
