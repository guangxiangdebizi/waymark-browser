// Every tab in one list (#209, #236): find it, go to it, close it, and tidy up what finished tasks left. What is loaded,
// whose it is and why it stays comes from GET /api/tabs; POST /api/tabs/* judges every tab again when it is acted on.
(function () {
  'use strict';

  const { t, th } = window.WaymarkI18n;
  const { esc, taskName } = window.AgentLabels;
  const C = window.WaymarkClients;
  /** [look, word, what it means] */
  const STATES = { loaded: ['done', () => t('已加载'), () => t('占着内存')], suspended: ['', () => t('已挂起'), () => t('用到时再打开')], waiting: ['', () => t('待加载'), () => t('重启后还没打开过')] };
  const HOUR = 3_600_000;
  const KEEP = {
    agent_call: () => t('AI 正在操作'), recipe_run: () => t('自动化正在用'), confirmation: () => t('等你确认一个操作'), upload: () => t('正在选要上传的文件'),
    human_takeover: () => t('你接管着'), human_help: () => t('等你帮忙'), challenge: () => t('有验证还没过'), active_task: () => t('任务还在进行'),
    human_tab: () => t('你打开或用过'), foreground: () => t('正显示在窗口里'), page_state: () => t('重新打开会丢内容'), unsaved_input: () => t('有没提交的内容，或页面没回应'),
    may_resume: () => t('任务只是闲置，可能会继续'), unknown_task: () => t('不知道是哪个任务开的'), other_process: () => t('在另一个引擎进程里，看不到内容')
  };
  const STATUS = { working: () => t('进行中'), waiting_human: () => t('等你处理'), done: () => t('已完成'), idle: () => t('闲置结束'), stopped: () => t('已停止'), failed: () => t('失败') };
  const keepText = reason => (KEEP[reason] || KEEP.unknown_task)();
  function ago(ms) {
    const minutes = Math.floor(ms / 60000);
    if (minutes < 1) return t('刚用过');
    if (minutes < 60) return t('闲置 {0} 分钟', [minutes]);
    return minutes < 1440 ? t('闲置 {0} 小时', [Math.floor(minutes / 60)]) : t('闲置 {0} 天', [Math.floor(minutes / 1440)]);
  }

  const titleOf = tab => tab.title || C.host(tab.url) || t('空白页');
  const live = task => Boolean(task && ['working', 'waiting_human'].includes(task.status));
  const ownerOf = tab => tab.task ? taskName(tab.task.name) : tab.agent && tab.agent !== 'human' ? t('AI 打开的') : t('你打开的');

  const kindOf = ctx => ({
    route: 'tabs', title: t('标签'), search: t('搜索标题、网址或任务'), lede: t('AI 和你打开的网页都在这里。挂起的和待加载的不占网页内存，用到时会自己打开。'), className: 'tb',
    head: `<button class="icon-btn" data-do="more" aria-label="${th('更多操作')}">${ctx.ic('more')}</button>`,
    empty: `<div class="empty"><div class="ill">${ctx.ic('tabs')}</div><b>${th('现在没有打开的网页')}</b><p>${th('AI 或你打开网页后，会出现在这里。')}</p></div>`,
    name: titleOf,
    columns: [
      { id: 'title', label: t('标题'), p: 0, slot: 'name', min: 220, width: 'minmax(220px,2.2fr)', sort: titleOf, cell: tab => `${C.siteAvatar(tab.url, 22)}<span class="ellipsis">${esc(titleOf(tab))}</span>` },
      { id: 'state', label: t('状态'), p: 1, slot: 'side', min: 90, width: 'minmax(90px,max-content)', sort: tab => Object.keys(STATES).indexOf(tab.state), cell: tab => `<span class="wl-st ${STATES[tab.state][0]}">${esc(STATES[tab.state][1]())}</span>` },
      { id: 'site', label: t('网址'), p: 1, slot: 'second', min: 130, width: 'minmax(130px,1fr)', sort: tab => C.host(tab.url), cell: tab => `<span class="sub" translate="no">${esc(C.host(tab.url) || tab.url)}</span>` },
      { id: 'task', label: t('任务'), p: 2, min: 150, width: 'minmax(150px,1.2fr)', sort: ownerOf, cell: tab => `${tab.task ? `<span class="tb-who">${C.avatar(tab.task.client, 16)}<span class="ellipsis">${esc(ownerOf(tab))}</span></span>` : `<span class="sub">${esc(ownerOf(tab))}</span>`}` },
      { id: 'account', label: t('账号'), p: 3, min: 90, width: 'minmax(90px,max-content)', sort: tab => tab.account, cell: tab => esc(tab.account) },
      { id: 'idle', label: t('上次使用'), p: 2, num: true, min: 90, width: 'max-content', sort: tab => tab.idleMs, cell: tab => tab.idleMs === undefined ? '<span class="sub">–</span>' : esc(ago(tab.idleMs)) }
    ],
    text: tab => [tab.title, tab.url, tab.account, tab.profile, ownerOf(tab), tab.task?.client.label].filter(Boolean).join(' '),
    filters: [
      { id: 'loaded', label: t('已加载'), test: tab => tab.state === 'loaded' }, { id: 'suspended', label: t('已挂起'), test: tab => tab.state === 'suspended' }, { id: 'waiting', label: t('待加载'), test: tab => tab.state === 'waiting' },
      { id: 'live', label: t('进行中的任务'), test: tab => live(tab.task) }, { id: 'idle', label: t('闲置 1 小时以上'), test: tab => tab.idleMs >= HOUR }, { id: 'tidy', label: t('可以整理'), test: tab => Boolean(tab.tidy) }
    ],
    groups: [{ id: 'account', label: t('账号'), of: tab => tab.account }, { id: 'task', label: t('任务'), of: tab => tab.task ? ownerOf(tab) : '', rest: t('不属于任何任务') }, { id: 'site', label: t('网站'), of: tab => C.host(tab.url) }], group: '', sort: 'idle', near: true,
    act: tab => ({ id: 'go', label: t('去这个标签'), icon: 'external' }),
    bulk: {
      kind: 'tabs', reload: ctx.reload, reason: ({ reason }) => KEEP[reason]?.(),
      acts: () => [{ id: 'close', label: t('关闭标签'), icon: 'x', danger: true, done: n => t('关闭了 {0} 个', [n]) }, { id: 'suspend', label: t('挂起'), icon: 'spin', done: n => t('挂起了 {0} 个', [n]) }],
      more: job => ctx.anyway(job)
    },
    notes: tabs => {
      const free = tabs.filter(tab => tab.tidy).length;
      return [free && { key: 'tidy', html: `<div class="tb-tidy"><span><b>${esc(free === 1 ? t('已结束的任务留下了 1 个临时页') : t('已结束的任务留下了 {0} 个临时页', [free]))}</b></span><button class="btn sm soft" data-f="tidy" data-do="tidy">${th('查看并整理')}</button></div>` }];
    },
    detail: tab => [
      { key: 'acts', html: `<div class="wl-acts"><button class="btn sm primary" data-f="go" data-do="go">${th('去这个标签')}</button>${tab.state === 'loaded' && !['human_tab', 'foreground', 'other_process'].includes(tab.keep) ? `<button class="btn sm" data-f="suspend" data-do="suspend">${th('挂起')}</button>` : ''}<button class="btn sm danger" data-f="close" data-do="close">${th('关闭标签')}</button></div>` },
      { key: 'facts', html: `<dl class="wl-dl">${[[t('网址'), `<span translate="no">${esc(tab.url)}</span>`], [t('账号'), `<a href="#/network?open=${encodeURIComponent(tab.profile)}">${esc(tab.account)}</a>`],
        [t('任务'), tab.task ? `<a href="#/history/${encodeURIComponent(tab.task.id)}">${esc(ownerOf(tab))}</a><span class="sub">${esc([tab.task.client.label, STATUS[tab.task.status]?.() || tab.task.status].join(' · '))}</span>` : esc(ownerOf(tab))],
        [t('状态'), `${esc(STATES[tab.state][1]())}<span class="sub">${esc(STATES[tab.state][2]())}</span>`], [t('自动整理'), esc(tab.tidy ? t('可以整理') : t('不会动它：{0}', [keepText(tab.keep)]))], [t('上次使用'), tab.idleMs === undefined ? '' : esc(ago(tab.idleMs))]]
        .filter(([, value]) => value).map(([name, value]) => `<dt>${esc(name)}</dt><dd>${value}</dd>`).join('')}</dl>` }
    ]
  });

  /** A list to look through before something happens to several tabs. Only what is still ticked is taken. */
  async function pick(ctx, { title, intro, tabs, small, button, after = '', danger }) {
    const done = ctx.dialog({ wide: true, title, body: `<p>${intro}</p><div class="tb-pick" id="tb-pick">${tabs.map(tab => `<label class="check"><input type="checkbox" checked value="${tab.id}">${C.siteAvatar(tab.url, 20)}<span class="txt"><b class="ellipsis">${esc(titleOf(tab))}</b><small>${small(tab)}</small></span></label>`).join('')}</div>${after}`,
      actions: [{ label: t('取消'), value: false }, { label: button, value: true, primary: !danger, danger }] });
    const chosen = new Set(tabs.map(({ id }) => id)), go = document.querySelector('#layer .dialog .btn:is(.primary,.danger)');
    document.getElementById('tb-pick').addEventListener('change', event => { const id = Number(event.target.value); if (event.target.checked) chosen.add(id); else chosen.delete(id); go.disabled = !chosen.size; });
    return (await done).value === true && chosen.size ? [...chosen] : undefined;
  }
  const placeOf = tab => `${esc(C.host(tab.url) || tab.url)} · ${esc(tab.account)}`;

  const labelsOf = async api => new Map((await api.get('/api/settings').catch(() => ({}))).profiles?.map(profile => [profile.name, profile.isDefault ? t('默认账号') : profile.label || profile.name]));
  /** The tabs with the task and the name of the account they belong to. */
  async function rowsOf(api, labels) {
    const [data, names] = await Promise.all([api.get('/api/tabs'), labels]), tasks = new Map(data.tasks.map(task => [task.id, task]));
    return data.tabs.map(tab => ({ ...tab, task: tasks.get(tab.taskId), account: names.get(tab.profile) || (tab.profile === 'default' ? t('默认账号') : tab.profile) }));
  }
  window.WaymarkList.findable.push({ route: 'tabs', icon: 'tabs', daily: true, load: async ctx => ({ kind: kindOf(ctx), rows: await rowsOf(ctx.api, labelsOf(ctx.api)) }) });

  let current;
  window.WaymarkTabs = async ctx => {
    const { api } = ctx, list = ctx.list(window.WaymarkList.create(ctx, { ...kindOf({ ...ctx, reload: () => load(), anyway }), run }));
    let labels;
    current = list;
    list.show();
    async function load() {
      labels ??= labelsOf(api);
      const rows = await rowsOf(api, labels);
      if (ctx.active()) list.update(rows);
    }
    list.reload = load;

    async function close(ids, anyway = false) {
      const named = new Map(list.rows.map(tab => [tab.id, tab])), { done, kept } = await api.post('/api/tabs/close', { ids, ...(anyway ? { anyway } : {}) });
      await load();
      if (done.length) ctx.toast(done.length === 1 ? t('关闭了 1 个标签') : t('关闭了 {0} 个', [done.length]), { label: t('撤销'), run: () => reopen(done.map(({ id }) => id)).catch(ctx.failed) });
      const stay = kept.filter(({ id, reason }) => reason !== 'gone' && named.has(id));
      if (!stay.length || anyway) return;
      const reasons = new Map(stay.map(({ id, reason }) => [id, reason]));
      const more = await pick(ctx, { title: stay.length === 1 ? t('这个标签还没关') : t('{0} 个标签还没关', [stay.length]), intro: th('关掉的话，下面写的事会断掉，没保存的内容会丢。'), tabs: stay.map(({ id }) => named.get(id)), small: tab => `<em class="close">${esc(keepText(reasons.get(tab.id)))}</em> · ${placeOf(tab)}`, button: t('仍然关闭'), danger: true });
      if (more) await close(more, true);
    }
    /** Of the tabs that several were closed with and that stayed: those that are lost only if the person says so. */
    function anyway({ act, items, options }) {
      const stay = new Map(items.filter(({ state, reason }) => state === 'kept' && KEEP[reason]).map(item => [Number(item.id), item])), tabs = (list.rows || []).filter(tab => stay.has(tab.id));
      if (act !== 'close' || options.anyway || !tabs.length) return [];
      return [{ label: t('仍然关闭…'), danger: true, run: async start => {
        const ids = await pick(ctx, { title: tabs.length === 1 ? t('这个标签还没关') : t('{0} 个标签还没关', [tabs.length]), intro: th('关掉的话，下面写的事会断掉，没保存的内容会丢。'), tabs, small: tab => `<em class="close">${esc(keepText(stay.get(tab.id).reason))}</em> · ${placeOf(tab)}`, button: t('仍然关闭'), danger: true });
        if (ids) await start('close', ids.map(id => ({ id: String(id), name: stay.get(id).name })), { anyway: true });
      } }];
    }
    async function reopen(ids) {
      const { opened, failed } = await api.post('/api/tabs/reopen', { ids });
      ctx.toast(failed.length ? t('{0} 个没能重新打开', [failed.length]) : opened.length ? t('重新打开了') : t('隔得太久，不能撤销了'));
      await load();
    }
    async function tidy() {
      await load();
      const free = list.rows.filter(tab => tab.tidy), kept = new Map();
      if (!free.length) { ctx.toast(t('现在没有可以整理的页面')); return; }
      for (const { tidy, keep } of list.rows) if (!tidy) kept.set(keep, (kept.get(keep) || 0) + 1);
      const closes = free.some(tab => tab.tidy === 'close'), suspends = free.some(tab => tab.tidy === 'suspend');
      const ids = await pick(ctx, { title: t('整理已结束任务的临时页'), intro: `${th('你用过的、没提交的、还在进行的都不会动。')} ${closes ? th('“将关闭”的不再保留，地址在历史里还能找到。') : ''}${suspends ? ' ' + th('“将挂起”的只放掉内存，那个任务继续时会自己打开。') : ''}`, tabs: free, button: t('整理选中的'),
        small: tab => `<em class="${tab.tidy}">${tab.tidy === 'close' ? th('将关闭') : th('将挂起')}</em> · ${placeOf(tab)}`,
        after: kept.size ? `<p class="tb-kept"><b>${esc(t('留着 {0} 个', [list.rows.length - free.length]))}</b> ${[...kept].map(([reason, number]) => esc(`${keepText(reason)} (${number})`)).join(' · ')}</p>` : '' });
      if (!ids) return;
      const result = await api.post('/api/tabs/tidy', { ids });
      ctx.toast([result.closed.length && t('关闭了 {0} 个', [result.closed.length]), result.suspended.length && t('挂起了 {0} 个', [result.suspended.length]), result.kept.length && t('{0} 个刚有人在用，留着了', [result.kept.length])].filter(Boolean).join(' · '));
      await load();
    }
    const ACTIONS = {
      go: tab => ctx.goTo(tab.id), close: tab => close([tab.id]), tidy,
      async suspend(tab) {
        const { kept } = await api.post('/api/tabs/suspend', { ids: [tab.id] });
        ctx.toast(kept.length ? t('没有挂起：{0}', [keepText(kept[0].reason)]) : t('已挂起，用到时会自己打开'));
        await load();
      },
      more(_tab, button) {
        const found = list.found, layout = (kind, label) => ({ label: t('排列窗口：{0}', [label]), icon: 'grid', run: () => ctx.arrange(kind) });
        ctx.openMenu(button, [
          found.length ? { label: found.length === 1 ? t('关闭列出的 1 个标签…') : t('关闭列出的 {0} 个标签…', [found.length]), icon: 'x', danger: true, run: async () => {
            const ids = await pick(ctx, { title: t('关闭标签'), intro: th('正在用的和有没提交内容的会留下来，并告诉你是哪些。'), tabs: found, small: placeOf, button: t('关闭选中的'), danger: true });
            if (ids) await close(ids).catch(ctx.failed);
          } } : null,
          ...(ctx.away ? [] : [layout('grid', t('网格平铺')), layout('columns', t('分列平铺')), layout('cascade', t('层叠窗口'))])
        ].filter(Boolean));
      }
    };
    async function run(act, tab, button) { await ACTIONS[act](tab, button); }
    await load();
  };
  /** A tab or a task changed. Not while a question has the person's attention. */
  window.WaymarkTabs.changed = window.WaymarkPace(800, async () => { if (document.querySelector('.wl.tb') && document.getElementById('layer').hidden) await current?.reload(); });
})();
