// What was done, by an AI or by the clock (#232, #237, #481): a line for each task by day, newest first. The pane has the gist of one; every step
// of it is on its own page. The server hands out the newest first; older ones come when asked for, or when searched.
(function () {
  'use strict';

  const { t, th, at } = window.WaymarkI18n;
  const L = window.AgentLabels, C = window.WaymarkClients;
  const { esc, taskName } = L;
  const { clock } = window.WaymarkList;
  const MOST = 200;
  const LOOK = { working: ['working', () => t('进行中')], waiting_human: ['waiting_human', () => t('等你处理')], done: ['done', () => t('完成')], idle: ['', () => t('闲置结束')], stopped: ['', () => t('已停止')], failed: ['failed', () => t('失败')] };
  const live = task => task.status === 'working' || task.status === 'waiting_human';
  const hosts = task => (task.sites || []).map(C.host).filter(Boolean);
  const time = iso => at(iso, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

  const kindOf = (ctx, state) => {
    const lasted = task => live(task) ? `<span data-elapsed="${esc(task.startedAt)}"></span>` : esc(ctx.took(task));
    return {
      route: 'history', title: t('运行记录'), search: t('搜索任务名或网站'), lede: t('用 Waymark 做过的每件事，最新的在最上面。AI 做的、定时任务和脚本自己跑的都在这里，点开一个可以看到每一步。'), className: 'tk',
      empty: `<div class="empty"><div class="ill">${ctx.ic('history')}</div><b>${th('还没有任务')}</b><p>${th('AI 和定时任务用 Waymark 做过的事会按天列在这里，保留天数可以在设置里改。')}</p><a class="btn" href="#/agents">${th('连接一个 AI')}</a></div>`,
      name: task => taskName(task.name),
      columns: [
        { id: 'name', label: t('任务'), p: 0, slot: 'name', min: 220, width: 'minmax(220px,2.2fr)', sort: task => taskName(task.name), cell: task => `${C.siteAvatar(task.sites?.[0] || task.name, 22)}<span class="ellipsis">${esc(taskName(task.name))}</span>` },
        { id: 'status', label: t('状态'), p: 1, slot: 'side', min: 100, width: 'minmax(100px,max-content)', sort: task => task.status, cell: task => `<span class="wl-st ${LOOK[task.status]?.[0] || ''}">${esc(LOOK[task.status]?.[1]() || task.status)}</span>` },
        { id: 'ai', label: 'AI', p: 1, slot: 'second', min: 130, width: 'minmax(130px,max-content)', sort: task => C.label(task.client), cell: task => `<span class="tb-who">${C.avatar(task.client, 16)}<span class="ellipsis">${esc(C.label(task.client))}</span><i class="tk-at"> · ${esc(time(task.startedAt))}</i></span>` },
        { id: 'site', label: t('网站'), p: 3, min: 140, width: 'minmax(140px,1fr)', sort: task => hosts(task)[0], cell: task => `<span class="sub" translate="no">${esc(hosts(task).slice(0, 3).join(', ') || '–')}</span>` },
        { id: 'start', label: t('开始'), p: 2, num: true, min: 60, width: 'max-content', sort: task => task.startedAt, cell: task => esc(time(task.startedAt)) },
        { id: 'time', label: t('用时'), p: 2, num: true, min: 90, width: 'minmax(90px,max-content)', cell: lasted }
      ],
      text: task => [taskName(task.name), task.name, C.label(task.client), ...(task.sites || []), task.profile].join(' '),
      filters: [
        { id: 'live', label: t('进行中'), test: live }, { id: 'needs', label: t('需要看一下'), alarm: true, test: task => Boolean(task.needsLook) }, { id: 'failed', label: t('失败'), test: task => task.status === 'failed' },
        ...C.ORDER.filter(kind => kind !== 'unknown').map(kind => ({ id: 'ai-' + kind, label: C.meta(kind).label, test: task => task.client?.kind === kind || kind === 'claude-desktop' && /^(claude[-_ ]desktop|claude-ai)$/i.test(task.client?.label) })),
        { id: 'scheduled', label: t('定时任务'), test: task => C.scheduled(task.client) }
      ],
      groups: [{ id: 'day', label: t('日期'), of: task => L.dayLabel(task.startedAt), asFound: true }, { id: 'ai', label: 'AI', of: task => C.label(task.client) }, { id: 'account', label: t('账号'), of: task => task.profile || '' }], group: 'day', sort: '-start', near: true,
      act: () => ({ id: 'steps', label: t('查看每一步'), icon: 'arrow' }),
      partial: () => Boolean(state().before),
      tail: () => state().before ? [{ key: 'older', html: `<button class="wl-more" data-f="older" data-do="older">${th('显示更早的任务')}</button>` }] : [],
      detail: task => {
        const shot = ctx.latestShot(task), facts = [
          [t('状态'), `<span class="wl-st ${LOOK[task.status]?.[0] || ''}">${esc(LOOK[task.status]?.[1]() || task.status)}</span>`], ['AI', `${esc(C.label(task.client))}${task.client?.version ? ' ' + esc(task.client.version) : ''}`],
          [t('开始'), esc(clock(task.startedAt))], [t('用时'), lasted(task)], [t('账号'), task.profile && `<a href="#/network?open=${encodeURIComponent(task.profile)}" translate="no">${esc(task.profile === 'default' ? t('默认账号') : task.profile)}</a>`],
          [t('网站'), hosts(task).map(host => `<span translate="no">${esc(host)}</span>`).join(', ')], [t('动作'), `${task.stats?.actions ?? 0}${task.stats?.failed ? ` · ${esc(t('失败 {0}', [task.stats.failed]))}` : ''}`]
        ];
        return [
          { key: 'acts', html: `<div class="wl-acts"><a class="btn sm primary" data-f="steps" href="#/history/${encodeURIComponent(task.id)}">${th('查看每一步')}</a>${live(task) ? `<button class="btn sm" data-f="watch" data-act="watch" data-task="${esc(task.id)}">${th('查看')}</button><button class="btn sm danger" data-f="stop" data-act="stop" data-task="${esc(task.id)}">${th('停止')}</button>` : ctx.finished(task) ? `<button class="btn sm" data-f="skill" data-act="make-skill" data-task="${esc(task.id)}">${th('存成技能')}</button>` : ''}</div>` },
          task.needsLook && { key: 'needs', html: `<div class="wl-note">${ctx.ic('alert')}<span>${esc(task.needsLook.reason)}</span></div>` },
          shot && { key: 'shot', html: `<button type="button" class="tk-shot" data-act="shot" data-shot="${esc(shot)}" aria-label="${th('点击查看画面')}"><img src="${esc(ctx.shotUrl(shot))}" alt="" data-site="${esc(task.sites?.[0] || task.name)}" data-size="28"></button>` },
          { key: 'facts', html: `<dl class="wl-dl">${facts.filter(([, value]) => value).map(([name, value]) => `<dt>${esc(name)}</dt><dd>${value}</dd>`).join('')}</dl>` }
        ];
      }
    };
  };

  /** Addresses of before (?filter=needs, ?client=codex) in the words of the list. */
  function renamed(query) {
    const next = new URLSearchParams(query), client = next.get('client');
    if (next.get('filter') === 'needs') next.set('show', 'needs'); else if (client) next.set('show', 'ai-' + client);
    next.delete('filter'); next.delete('client');
    return next;
  }

  window.WaymarkList.findable.push({
    route: 'history', icon: 'steps', daily: true, load: async ctx => ({ kind: kindOf(ctx, () => ({})), rows: (await ctx.api.get('/api/tasks?limit=' + MOST)).tasks }),
    more: async (api, q) => (await api.get('/api/tasks?' + new URLSearchParams({ limit: 10, q }))).tasks, page: task => '#/history/' + encodeURIComponent(task.id)
  });

  let shown;
  window.WaymarkTasks = async ctx => {
    const { api } = ctx, state = { before: '' }, known = new Map(), told = new Map();
    let timer, turn = 0, loaded = false;
    const list = shown = ctx.list(window.WaymarkList.create({ ...ctx, query: renamed(ctx.query) }, { ...kindOf(ctx, () => state), run, sought }));
    list.show();
    const draw = () => { if (loaded && ctx.active()) { list.update([...known.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt))); ctx.tick(); } };
    // An answer is as old as its question: what was told of a task after that is newer.
    const fits = (id, since) => !(told.get(id) > since);
    async function ask(query) {
      const since = turn, page = await api.get('/api/tasks?' + new URLSearchParams({ limit: MOST, ...query }));
      for (const task of page.tasks) if (fits(task.id, since)) known.set(task.id, task);
      return page;
    }
    async function load() {
      const since = turn, [page] = await Promise.all([ask(), ask({ needsLook: 'true' })]), there = new Set(page.tasks.map(({ id }) => id));
      if (!loaded) {
        state.before = page.nextBefore || '';
        ctx.practised?.(page.tasks.some(task => task.status === 'done'));
      }
      loaded = true;
      // The answer has all of the newest: one that is missing among them has been cleared away.
      const last = page.nextBefore ? page.tasks.at(-1).startedAt : '';
      for (const { id, startedAt } of [...known.values()]) if (startedAt > last && !there.has(id) && fits(id, since)) known.delete(id);
      draw();
    }
    /** What is searched for may be older than what is here. */
    function sought({ q, show }) {
      clearTimeout(timer);
      const client = show.startsWith('ai-') ? show.slice(3) : '';
      if (!state.before || !q.trim() && !client) return;
      timer = setTimeout(() => ask({ ...(q.trim() ? { q: q.trim() } : {}), ...(client ? { client } : {}) }).then(draw, () => undefined), 250);
    }
    const ACTIONS = {
      steps: task => { location.hash = '#/history/' + encodeURIComponent(task.id); },
      async older() {
        state.before = (await ask({ before: state.before })).nextBefore || '';
        draw();
      }
    };
    async function run(act, task) { await ACTIONS[act](task); }
    list.reload = load;
    // Every step of every task is told, each time with all there is to say of it. Drawn together, a busy page stays quick.
    const soon = window.WaymarkPace(250, async () => draw());
    list.put = task => { told.set(task.id, ++turn); known.set(task.id, task); soon(); };
    list.drop = id => { told.set(id, ++turn); known.delete(id); soon(); };
    await load();
    sought({ q: ctx.query.get('q') || '', show: renamed(ctx.query).get('show') || '' });
  };
  window.WaymarkTasks.changed = window.WaymarkPace(500, async () => { if (document.querySelector('.wl.tk')) await shown?.reload(); });
})();
