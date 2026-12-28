// Client setup is a file change or an import handoff. Only a task observed by Waymark counts as activity.
(function () {
  'use strict';
  const { t, th } = window.WaymarkI18n;
  const C = window.WaymarkClients, { esc } = window.AgentLabels;
  const title = client => client.kind === 'qwen-work' ? t('千问办公') : client.label || C.meta(client.kind).label;
  const prompt = () => t('请用 Waymark 列出当前标签页，不要打开或修改页面。');
  const elsewhere = client => t('登记在另一个地址 {0}，不是这个 Waymark', [client.elsewhere]);
  const issue = client => client.setupIssue === 'disabled' ? t('已停用，请在应用内启用')
    : client.setupIssue === 'invalid' ? t('配置无法识别，原文件未改动')
    : client.setupIssue === 'update' ? t('需要更新配置') : '';
  const imported = client => !client.configPath && Boolean(client.setupConfig);
  const ready = client => client.configured || (client.configured === undefined && client.connected && !imported(client));
  const problem = client => client.elsewhere ? elsewhere(client) : issue(client);
  const setup = client => client.setupConfig || client.setupCommand || '';
  const instructions = client => client.kind === 'qwen-work' ? t('扩展 → 连接器 → 添加 → 粘贴 JSON 配置。导入后在“已安装”中启用。')
    : client.kind === 'cherry-studio' ? t('在 MCP 服务器中导入并启用，再为助手选择 Waymark。')
    : client.kind === 'trae' ? t('在 TRAE 国内版的 MCP 设置中确认添加，再为智能体启用。')
    : client.kind === 'other' ? t('把下面的内容加到它的 MCP 配置里：')
    : t('在应用的 MCP 设置中导入以下配置并启用 Waymark。');
  const clientOf = (data, kind) => [...(data.clients || []), ...(data.imports || [])].find(item => item.kind === kind);
  const shown = value => `<pre translate="no" tabindex="0">${esc(value)}</pre>`;

  window.WaymarkConnections = ({ api, S, ic, copy, dateTime, dialog, failed, openMenu, current, paint, renderNav, skillCard }) => {
    let filter = '', group = 'all', generation = 0;
    const host = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
    const localLink = client => {
      const prefix = { vscode: 'vscode:mcp/install?', 'lm-studio': 'lmstudio://add_mcp?', 'cherry-studio': 'cherrystudio://mcp/install?', trae: 'trae-cn://trae.ai-ide/mcp-import?' }[client.kind];
      return host && prefix && client.installUrl?.startsWith(prefix) ? client.installUrl : '';
    };
    const copyButton = (value, label = t('复制配置')) => `<button class="btn" data-act="copy" data-text="${esc(value)}">${ic('copy')}${esc(label)}</button>`;
    const proof = () => `<div class="cx-test"><p>${th('把这句话发给 AI，完成后刷新此页查看最近活动。')}</p>${shown(prompt())}${copyButton(prompt(), t('复制这句话'))}</div>`;
    function guide(client) {
      const link = !problem(client) && localLink(client);
      const detail = client.configPath ? t('把下面的内容加到 {0}：', [client.configPath]) : instructions(client);
      const config = setup(client);
      return dialog({ title: title(client), body: `
        ${problem(client) ? `<p class="cx-problem">${esc(problem(client))}</p>` : ''}
        <p class="cx-path">${esc(detail)}</p>
        ${shown(config)}
        <div class="cx-actions">${link ? `<a class="btn primary cx-install" href="${esc(link)}">${ic('external')}${th('在应用中打开')}</a>` : ''}${copyButton(config)}</div>
        ${client.configPath ? `<p>${th('保存后重启这个 AI。')}</p>` : ''}
        ${proof()}`, actions: [{ label: t('知道了') }] });
    }
    function card(client) {
      const name = title(client), manual = imported(client), trouble = problem(client);
      const subtitle = trouble || (client.active ? t('正在使用 Waymark') : ready(client) ? t('已配置')
        : manual ? t('应用内导入') : client.installed ? t('已安装，还没连接 Waymark') : t('这台电脑上没有找到'));
      const stamp = client.lastSeen ? `<span>${th('最近活动')} · ${esc(dateTime(client.lastSeen))}</span>` : '';
      const mode = client.setupIssue && (client.setupIssue !== 'update' || client.kind === 'codex') ? 'client-guide'
        : client.elsewhere ? 'connect' : client.active || ready(client) ? 'client-check'
        : manual ? 'client-import' : client.installed ? 'connect' : localLink(client) ? 'client-import' : 'client-guide';
      const label = mode === 'client-check' ? t('验证连接')
        : mode === 'client-import' ? (localLink(client) ? t('导入') : t('复制配置')) : mode === 'client-guide' ? t('手动设置步骤')
        : client.elsewhere ? t('改到这里') : client.setupIssue ? t('更新配置') : t('一键连接');
      return `<article class="card client" data-client="${esc(client.kind)}">
        ${C.avatar(client, 32)}<div class="txt"><b>${esc(name)}</b>
          <span class="${trouble ? 'cx-problem' : client.active ? 'cx-live' : ''}">${esc(subtitle)}</span>${stamp}</div>
        <button class="btn sm ${mode === 'connect' ? 'primary' : mode === 'client-import' ? 'soft' : ''}" data-act="${mode}" data-kind="${esc(client.kind)}">${esc(label)}</button>
        <button class="icon-btn" data-act="client-menu" data-kind="${esc(client.kind)}" aria-label="${esc(name)} · ${th('更多操作')}">${ic('more')}</button></article>`;
    }
    function body(data) {
      const buckets = [
        ['active', t('正在使用 Waymark'), []], ['configured', t('已配置'), []],
        ['configure', t('可以连接'), []], ['import', t('应用内导入'), []], ['manual', t('手动设置步骤'), []]
      ];
      for (const c of [...(data.clients || []), ...(data.imports || [])]) {
        const key = problem(c) ? 2 : c.active ? 0 : ready(c) ? 1 : imported(c) ? 3 : c.installed ? 2 : 4;
        buckets[key][2].push(c);
      }
      const query = filter.toLowerCase().replace(/[\s_-]+/g, '');
      return buckets.map(([key, label, items]) => {
        const matches = items.filter(c => [title(c), c.kind, c.label, c.kind === 'qwen-code' ? t('千问') : '']
          .some(text => (text || '').toLowerCase().replace(/[\s_-]+/g, '').includes(query)));
        if (!matches.length || group !== 'all' && group !== key) return '';
        return `<section class="cx-section"><h2>${esc(label)} <small>${matches.length}</small></h2><div class="cx-grid">${matches.map(card).join('')}</div></section>`;
      }).join('') || `<div class="empty">${th('没有找到。')} <button class="btn" data-act="client-clear">${th('全部显示')}</button></div>`;
    }
    function show(data, token) {
      if (!current(token)) return;
      S.clients = data;
      renderNav();
      paint(token, `<div class="cx"><div class="cx-heading"><h1 class="page">${th('已连接的 AI')}</h1>
        <button class="btn" data-act="client-refresh">${ic('spin')}${th('刷新')}</button></div>
        <p class="lede">${th('一键连接会修改运行 Waymark 的电脑上的配置。导入需在目标应用中确认。')}</p>
        <div class="card mcp-card"><div class="t"><span class="ico">${ic('link')}</span>${th('Waymark 的 MCP 地址')}</div>
        <div class="copyline"><code translate="no">${esc(data.mcp)}</code>${copyButton(data.mcp, t('复制地址'))}</div>
        <p class="cx-note">${th('本机地址只适用于运行 Waymark 的电脑。')}</p></div>
        <div class="cx-tools"><label class="search">${ic('search')}<input class="input" id="client-search" type="search" autocomplete="off" placeholder="${th('搜索 AI 应用')}" aria-label="${th('搜索 AI 应用')}" value="${esc(filter)}"></label>
        <select class="select" id="client-filter" aria-label="${th('全部 AI')}">${[['all', t('全部 AI')], ['active', t('正在使用 Waymark')], ['configured', t('已配置')], ['configure', t('可以连接')], ['import', t('应用内导入')], ['manual', t('手动设置步骤')]].map(([value, label]) => `<option value="${value}"${group === value ? ' selected' : ''}>${esc(label)}</option>`).join('')}</select></div>
        <div id="cx-list">${body(data)}</div>
        <div class="card manual"><span class="ico">${ic('grid')}</span><div class="txt"><b>${th('用的是别的 AI？')}</b><div class="sub">${th('把下面的内容加到它的 MCP 配置里：')}</div></div>
        <button class="btn" data-act="client-generic">${th('手动设置步骤')}</button></div>${skillCard()}</div>`);
      const input = document.querySelector('#client-search'), choice = document.querySelector('#client-filter');
      const update = () => { document.querySelector('#cx-list').innerHTML = body(data); };
      input.oninput = () => { filter = input.value; update(); };
      choice.onchange = () => { group = choice.value; update(); };
    }
    async function load(token) {
      const id = ++generation;
      const data = await api.get('/api/clients');
      if (id !== generation || !current(token)) return;
      show(data, token);
      return data;
    }
    async function connect(el) {
      const client = clientOf(S.clients, el.dataset.kind), token = S.renderToken;
      if (!client || el.disabled) return;
      el.disabled = true;
      const move = Boolean(client.elsewhere);
      try {
        if (move) {
          const answer = await dialog({ title: title(client), body: `<p class="cx-path">${esc(elsewhere(client))}</p>${shown(S.clients.mcp)}`,
            actions: [{ label: t('取消') }, { label: t('改到这里'), primary: true, value: true }] });
          if (!answer.value || !current(token)) return;
        }
        const result = await api.post('/api/clients/' + encodeURIComponent(client.kind) + '/connect', move ? { move: true } : {});
        if (!current(token)) return;
        if (!result?.ok || result.elsewhere) {
          await dialog({ title: title(client), body: `<p class="cx-problem">${esc(result?.elsewhere ? elsewhere(result) : t('无法确认配置，请刷新后检查。'))}</p>` });
          if (current(token)) await load(token);
          return;
        }
        const fresh = await load(token);
        if (!fresh || !current(token)) return;
        const verified = clientOf(fresh, client.kind);
        if (!verified?.configured || problem(verified)) {
          await dialog({ title: title(client), body: `<p class="cx-problem">${esc(verified && problem(verified) || t('无法确认配置，请刷新后检查。'))}</p>` });
          return;
        }
        await dialog({ title: title(client), body: `<p class="cx-ready">${ic('check')}${th('已配置')}</p>
          ${result.path ? shown(result.path) : ''}${result.backup ? `<p>${th('备份文件')}</p>${shown(result.backup)}` : ''}
          <p>${th('重启一次这个 AI，它就能看到 Waymark。')}</p>${proof()}` });
      } catch (err) { if (current(token)) failed(err); }
      finally { el.disabled = false; }
    }
    function menu(el) {
      const c = clientOf(S.clients, el.dataset.kind);
      if (!c) return;
      const value = setup(c);
      openMenu(el, [
        value && { label: t('复制配置'), icon: 'copy', run: () => copy(value) },
        c.setupCommand && c.setupCommand !== value && { label: t('复制命令'), icon: 'copy', run: () => copy(c.setupCommand) },
        { label: t('手动设置步骤'), icon: 'steps', run: () => guide(c) },
        c.lastSeen && { label: t('查看它做过的任务'), icon: 'history', run: () => { location.hash = '#/history?client=' + encodeURIComponent(c.kind); } }
      ].filter(Boolean));
    }
    const guideFor = el => {
      const client = clientOf(S.clients, el.dataset.kind);
      if (!client) return;
      guide(client);
      if (el.dataset.act === 'client-import' && !localLink(client)) void copy(setup(client));
    };
    const actions = {
      connect, 'client-menu': menu, 'client-guide': guideFor, 'client-import': guideFor,
      'client-refresh': async el => {
        el.disabled = true;
        try { await load(S.renderToken); } catch (err) { failed(err); } finally { el.disabled = false; }
      },
      'client-check': async el => {
        const token = S.renderToken;
        el.disabled = true;
        try {
          const data = await load(token), client = data && clientOf(data, el.dataset.kind);
          if (!client || !current(token)) return;
          if (problem(client) || !(ready(client) || client.active)) return guide(client);
          const activity = client.lastSeen ? th('最近活动') + ' · ' + esc(dateTime(client.lastSeen)) : th('还没有任务');
          await dialog({ title: title(client), body: `<p class="cx-ready">${client.active ? th('正在使用 Waymark') : th('已配置')}</p><p>${activity}</p>${proof()}` });
        } catch (error) { if (current(token)) failed(error); }
        finally { el.disabled = false; }
      },
      'client-clear': () => { filter = ''; group = 'all'; show(S.clients, S.renderToken); },
      'client-generic': () => guide({ kind: 'other', label: 'MCP', setupConfig: S.clients.manual || JSON.stringify({ mcpServers: { waymark: { url: S.clients.mcp } } }, null, 2) })
    };
    return { load, actions };
  };
})();
