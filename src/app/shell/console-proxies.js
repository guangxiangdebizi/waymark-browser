// The proxy pool (#235): its nodes with region, delay and who leaves through them; the subscriptions, the lists that
// anybody can read (#321) and the speed test in the head. How an account gets a node is its matter (console-accounts.js).
(function () {
  'use strict';

  const { t, th } = window.WaymarkI18n;
  const { esc } = window.AgentLabels;
  const { ago } = window.WaymarkList;
  const X = window.WaymarkExits, { placeName, cleanName, delayHtml, region, reasonOf } = X;

  const usersHtml = (row, labels) => row.usedBy.map(name => `<a href="#/network?open=${encodeURIComponent(name)}">${esc(labels.get(name) || name)}</a>`).join(', ');
  /** Where nodes come from, and the way to be rid of it. A public list says that it is one, and of how many it is made where its page only names others. */
  const sourceHtml = (ctx, { provider, nodes, subscription, publicList, lists }) => `<span class="nw-feed"><span><span translate="no">${esc(provider)}</span>${publicList ? ` · ${esc(lists ? t('公开列表，最近 {0} 份', [lists]) : t('公开列表'))}` : ''} · ${esc(t('{0} 个节点', [nodes]))}</span><button class="icon-btn" data-do="drop" ${publicList ? `data-list="${publicList}"` : `data-feed="${subscription}"`} aria-label="${esc(publicList ? t('移除 {0}', [provider]) : t('移除订阅 {0}', [provider]))}">${ctx.ic('x')}</button></span>`;
  /** To a site a node is the address it leaves from, so there can be as many visitors as there are addresses. As long as nodes are being measured, it says of how many this is known. */
  const exitsText = ({ alive, exits: { nodes, addresses } }) => nodes < alive ? t('能用 {0} 个，其中量过的 {1} 个共有 {2} 个出口地址。网站按出口地址认访客。', [alive, nodes, addresses])
    : t('能用 {0} 个，出口地址 {1} 个。网站按出口地址认访客。', [alive, addresses]);
  /** Whether the country of a node was measured or is only what its name says. */
  const measuredText = ({ region, measured, label }) => !region ? '' : !measured ? t('按名字，还没量过') : label ? t('实测，名字写的是{0}', [placeName(label)]) : t('实测');

  /** How far a test is, and how the last one went where it did not come to its end. */
  function jobHtml(ctx, job) {
    if (X.testing({ job })) return `<div class="px-wait" role="status">${ctx.ic('spin')}<span class="px-run">${esc(job.total ? t('正在测速：{0} / {1}', [job.done, job.total]) : t('正在准备测速…'))}<i aria-hidden="true"><b style="width:${job.total ? Math.round(job.done / job.total * 100) : 0}%"></b></i></span></div>`;
    return job.state === 'complete' ? '' : `<p class="wl-note" role="alert">${ctx.ic('alert')}<span>${esc(job.total ? t('上次测速没有测完：{0} / {1}。没测到的节点还是以前的结果。', [job.done, job.total]) : t('上次测速没有开始。请看上面的原因，或者再试一次。'))}</span></p>`;
  }
  /** The pool goes over the person's VPN and nobody has said that it should. */
  const vpnHtml = (ctx, { adapters, warning }) => warning && adapters?.virtual
    ? `<p class="wl-note">${ctx.ic('alert')}<span>${esc(t('这台电脑开着 VPN（{0}），代理池现在从它走，会用掉它的流量。', [adapters.system]))} <a href="#/rules">${th('改走法')}</a></span></p>` : '';

  const kindOf = (ctx, state) => ({
    route: 'proxies', title: t('代理'), search: t('搜索节点或地区'), lede: t('代理池里的节点。每个账号可以各走各的，在账号的“出口”里选。'), className: 'px',
    head: `<button class="btn slim" data-do="test" aria-label="${th('测速')}">${ctx.ic('gauge')}<span>${th('测速')}</span></button><button class="btn primary slim" data-do="add" aria-label="${th('添加')}">${ctx.ic('plus')}<span>${th('添加')}</span></button>`,
    empty: `<div class="empty"><div class="ill">${ctx.ic('globe')}</div><b>${th('还没有代理节点')}</b><p>${th('粘贴机场的订阅地址，或者直接粘贴节点链接。加好以后，每个账号可以各走各的节点。')}</p><button class="btn primary" data-do="add">${ctx.ic('plus')}${th('添加订阅或节点')}</button></div>`,
    name: row => cleanName(row.name),
    columns: [
      { id: 'name', label: t('节点'), p: 0, slot: 'name', min: 180, width: 'minmax(180px,1.6fr)', sort: row => cleanName(row.name), cell: row => `${region(row.region)}<span class="ellipsis" translate="no">${esc(cleanName(row.name))}</span>${row.publicList ? `<span class="wl-tag">${th('公开')}</span>` : ''}` },
      { id: 'delay', label: t('延迟'), p: 1, slot: 'side', num: true, min: 70, width: 'minmax(70px,max-content)', sort: row => row.delay, cell: row => delayHtml(row.delay) || `<span class="sub">${th('未测')}</span>` },
      { id: 'used', label: t('在用的账号'), p: 1, slot: 'second', min: 120, width: 'minmax(120px,1fr)', sort: row => -row.usedBy.length, cell: row => row.usedBy.length ? esc(X.namesOf(row.usedBy, state().labels, 2)) : '<span class="sub">–</span>' },
      { id: 'region', label: t('地区'), p: 2, min: 80, width: 'minmax(80px,max-content)', sort: row => placeName(row.region), cell: row => esc(placeName(row.region)) },
      { id: 'type', label: t('协议'), p: 3, min: 80, width: 'minmax(80px,max-content)', sort: row => row.type, cell: row => `<span class="sub" translate="no">${esc(row.type)}</span>` }
    ],
    text: row => [row.name, row.region, placeName(row.region), row.type, ...row.usedBy, ...row.usedBy.map(name => state().labels.get(name))].filter(Boolean).join(' '),
    // Whose they are comes first, where there are both.
    filters: [{ id: 'own', label: t('自己的'), test: row => !row.publicList && Boolean(state().status?.publicLists) }, { id: 'public', label: t('公开的'), test: row => Boolean(row.publicList) },
      { id: 'alive', label: t('能用'), test: row => typeof row.delay === 'number' }, { id: 'used', label: t('在用'), test: row => row.usedBy.length > 0 }, { id: 'dead', label: t('不通'), test: row => row.delay === null }],
    groups: [{ id: 'region', label: t('地区'), of: row => row.region && row.region !== '?' ? placeName(row.region) : '', rest: t('未标地区') }], group: '', sort: 'delay',
    notes: () => {
      const { status } = state(), failure = X.poolFailure(status.pool), sources = [...status.subscriptions, ...status.publicLists || []];
      return [failure && { key: 'pool', html: `<p class="wl-note" role="alert">${ctx.ic('alert')}<span>${esc(failure)}</span></p>` },
        status.configured && !status.nodes && !failure && { key: 'loading', html: `<p class="px-wait" role="status">${ctx.ic('spin')}${th('正在载入节点…')}</p>` },
        status.job && jobHtml(ctx, status.job) && { key: 'job', html: jobHtml(ctx, status.job) }, vpnHtml(ctx, status) && { key: 'vpn', html: vpnHtml(ctx, status) },
        (sources.length || status.exits) && { key: 'feeds', html: `<div class="nw-feeds">${sources.map(one => sourceHtml(ctx, one)).join('')}${sources.length ? `<button class="btn sm" data-do="refresh">${status.publicLists ? th('重新读取') : th('更新订阅')}</button>` : ''}${status.exits ? `<span class="px-exits">${esc(exitsText(status))}</span>` : ''}</div>` },
        // Left out for somebody with limited rights, who cannot change it either.
        status.directHosts && { key: 'direct', html: `<div class="nw-feeds"><span class="sub">${esc(status.directHosts.length ? t('不走代理的网站：{0}', [X.namesOf(status.directHosts, new Map(), 2)]) : t('不走代理的网站：无'))}</span><button class="btn sm" data-do="direct" aria-label="${th('修改不走代理的网站')}">${th('编辑')}</button></div>` }];
    },
    detail: row => {
      const { subscriptions, publicLists = [] } = state().status, feed = row.publicList ? publicLists[row.publicList - 1] : subscriptions[row.subscription - 1];
      const facts = [[t('地区'), `${esc(placeName(row.region))}<span class="sub">${esc(measuredText(row))}</span>`], [t('延迟'), `${delayHtml(row.delay) || th('未测')}${row.checkedAt ? ` <span class="sub">${esc(ago(row.checkedAt))}</span>` : ''}`], [t('协议'), `<span translate="no">${esc(row.type)}</span>`],
        [t('来自'), feed ? `<span translate="no">${esc(feed.provider)}</span>${row.publicList ? `<span class="sub">${th('公开列表，只给不保留登录的账号用')}</span>` : ''}` : th('手动添加')], ...(row.certificate ? [[t('证书'), row.certificate === 'unchecked' ? th('不检查，你同意过') : th('列表要求不检查，Waymark 照样检查，所以可能连不上')]] : []), [t('在用的账号'), usersHtml(row, state().labels) || '–']];
      return [{ key: 'facts', html: `<dl class="wl-dl">${facts.map(([name, value]) => `<dt>${esc(name)}</dt><dd>${value}</dd>`).join('')}</dl>` }];
    }
  });

  window.WaymarkList.findable.push({ route: 'proxies', icon: 'globe', load: async ctx => {
    const [{ profiles = [] }, nodes] = await Promise.all([ctx.api.get('/api/settings'), X.allNodes(ctx)]), labels = new Map(profiles.map(profile => [profile.name, X.labelOf(profile)]));
    return { kind: kindOf(ctx, () => ({ labels })), rows: nodes.map(node => ({ ...node, id: node.name })) };
  } });

  window.WaymarkProxies = async ctx => {
    let state;
    const list = ctx.list(window.WaymarkList.create(ctx, { ...kindOf(ctx, () => state), run }));
    list.show();
    const load = X.follow(ctx, async active => {
      const next = await X.read(ctx, () => load());
      if (!active()) return undefined;
      if (state && X.testing(state.status) && next.status.job?.state === 'complete') ctx.toast(t('测完了：{0} 个节点能用', [next.status.alive]));
      state = next;
      list.update(next.nodes.map(node => ({ ...node, id: node.name })));
      return next.status;
    });
    list.reload = load;
    async function busy(button, body) {
      const html = button.innerHTML;
      button.disabled = true;
      button.innerHTML = `${ctx.ic('spin')}${esc(button.textContent)}`;
      button.classList.add('spinning');
      try { return await ctx.api.post('/api/network', body); }
      finally { if (ctx.active()) await load(); button.disabled = false; button.innerHTML = html; button.classList.remove('spinning'); }
    }
    const ACTIONS = {
      async add() { if (await X.add(ctx)) await load(); },
      async direct() {
        const done = await X.editDirect(ctx, { title: t('不走代理的网站'), hosts: state.status.directHosts, note: t('一行一个。所有账号打开它们时都直接连接，它们会看到这台电脑的真实 IP。适合公司内网和家里的设备。'),
          save: directHosts => ctx.api.post('/api/network', { action: 'settings', directHosts }) });
        if (done) await load();
      },
      test: (_row, button) => busy(button, { action: 'test' }), refresh: (_row, button) => busy(button, { action: 'refresh' }),
      async drop(_row, button) {
        const { feed, list } = button.dataset, from = list && state.status.publicLists[list - 1].provider;
        const { value } = await ctx.dialog({ title: list ? t('移除“{0}”？', [from]) : t('移除这个订阅？'), body: `<p>${th('它的节点会从代理池里拿掉，正在用这些节点的账号要另选出口。')}</p>`, actions: [{ label: t('取消'), value: false }, { label: t('移除'), value: true, danger: true }] });
        if (value) { await ctx.api.post('/api/network', { action: 'remove', ...(list ? { publicList: Number(list) } : { subscription: Number(feed) }) }); await load(); }
      }
    };
    async function run(act, row, button) { try { await ACTIONS[act](row, button); } catch (error) { ctx.toast(reasonOf(error)); } }
    await load();
  };
})();
