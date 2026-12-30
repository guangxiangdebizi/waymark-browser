// Exits: which way an account leaves, and the pool of proxies. What the accounts (console-accounts.js), the proxies
// (console-proxies.js) and their dialogs share. It only asks /api/network, whose actions are those of the MCP tool
// `network`, so what a person can do here an AI can do too.
(function () {
  'use strict';

  const { locale, t, th } = window.WaymarkI18n;
  const { esc } = window.AgentLabels;
  const COLORS = ['#e8590c', '#1c7ed6', '#2f9e44', '#ae3ec9', '#f08c00', '#0c8599', '#e03131', '#5c7cfa'];
  const places = (() => { try { return new Intl.DisplayNames([locale], { type: 'region', style: 'short' }); } catch { return undefined; } })();
  const placeName = code => { if (!code || code === '?') return t('未标地区'); try { return (places?.of(code) || code).replace(/^中国(香港|澳门)特别行政区$/, '$1'); } catch { return code; } };
  // Windows has no flag glyphs: a flag in a node's name would show as two loose letters beside the region.
  const cleanName = name => String(name || '').replace(/[\u{1F1E6}-\u{1F1FF}]{2}\s*/gu, '').trim() || name;
  const colorOf = (value, name) => /^#[0-9a-f]{3,8}$/i.test(value || '') ? value : COLORS[[...name].reduce((sum, c) => sum + c.charCodeAt(0), 0) % COLORS.length];

  function delayHtml(delay) {
    if (delay === undefined) return '';
    if (delay === null) return `<span class="nw-ms dead">${th('不通')}</span>`;
    return `<span class="nw-ms ${delay < 400 ? 'fast' : delay > 1200 ? 'slow' : ''}">${esc(delay)} ms</span>`;
  }
  const region = code => code ? `<span class="nw-cc" title="${esc(placeName(code))}">${esc(code)}</span>` : '';

  const WHY = {
    policy: () => t('Windows 的安全策略拦下了代理内核。'), denied: () => t('系统不允许启动代理内核。'),
    transport: () => t('代理内核没有下载成功，稍后会自动重试。'), deadline: () => t('代理内核下载超时，稍后会自动重试。'),
    unavailable: () => t('没有读到可用的节点。')
  };
  const namesIn = ({ data }) => (data?.nodes || []).join('、');
  const REFUSED = {
    'pool-empty': () => t('代理池还是空的，先添加订阅或节点。'), 'node-unknown': () => t('代理池里已经没有这个节点了，刷新页面再选。'),
    'node-dead': () => t('这条线路现在不通，账号还留在原来的出口。'), 'no-other-node': () => t('没有别的节点能用，账号还留在原来的出口。'),
    'feed-address': () => t('这不像订阅地址。单个代理请写成 http://用户名:密码@地址:端口。'), 'feed-known': () => t('这个地址已经加过了。'),
    'node-anonymous-only': () => t('这些节点来自公开列表，只给不保留登录的账号用。没有改动。'),
    'node-certificate': error => t('“{0}”的链接要求不检查服务器的证书，中间的人就可能看到经过它的内容，所以没有添加。确定认识这个服务器，再点“仍然添加”。', [namesIn(error)]), 'node-encryption': error => t('内核不认识“{0}”用的 VLESS 加密方式，它连不上，所以没有添加。', [namesIn(error)]),
    'feed-unreadable': () => t('读不到这个地址，或者里面没有支持的节点。没有保存。'),
    'feed-not-public': () => t('这个地址里有节点，但没能当成订阅读出来：也许刚才没连上，也许它会跳到别的地址。没有保存，请再试一次。如果它是谁都能打开的列表，请加到“公开列表”。'), 'nodes-unreadable': () => t('没有认出节点。请粘贴订阅地址，或者节点链接，一行一个。'),
    'pool-in-use': () => t('还有账号在用代理池，先给它们换个出口再移除。'), 'profile-busy': () => t('这个账号正在工作，等它停下来再换。'),
    'profile-working': ({ data }) => t('{0} 正在用这个账号。这个改动会关掉它的 {1} 个标签页，它做到一半的事会断掉。', [(data?.tasks || []).map(task => window.AgentLabels.taskName(task.name)).join('、') || 'AI', data?.tabs ?? '?']),
    'default-profile': () => t('默认账号跟着统一的代理设置走。要单独给它选出口，请新建一个账号。'), 'no-exit': () => t('没有可用的节点'),
    'test-busy': () => t('正在测另一批节点，等它测完再试。'),
    'rule-road': ({ data }) => t('这条路现在用不了：{0}。这台电脑上没有这个网卡，或者没有这个代理。没有改动。', [String(data?.road ?? '?').replace(/^(interface|via):/, '')]),
    'rule-condition': ({ data }) => data?.key === 'name' ? t('规则的名字不能和别的规则一样，也不能有 @ 和 /。没有改动。') : data?.key === 'domainSuffix' ? t('“网站”里只写网站名，比如 example.com。没有改动。') : t('有一个条件 Waymark 认不出来，没有改动。'), 'rule-limit': () => t('每天的上限要大于 0；要“换下一条路”，先选一条“不通就”走的路。没有改动。'),
    'rule-hop': ({ data }) => t('连不上要先经过的代理（{0}）。先把那个软件打开，再试一次。没有改动。', [data?.port ? '127.0.0.1:' + data.port : data?.hop ?? '?']),
    'direct-host': ({ data }) => t('“{0}”不是网站名，也不是网段。只写网站名，不带 https://、端口和路径。没有改动。', [data?.entry || '']),
    'exit-in-use': ({ data }) => t('这个出口已经有账号在用（{0}），没有改动。网站会把它们算成同一个访客，多一个账号也不会多出访问次数。换一个出口；要在同一个出口上分开几个账号，把设置文件里的 network.maxProfilesPerExit 调大，再重启 Waymark。', [(data.profiles || []).join(', ') || '…'])
  };
  const reasonOf = error => REFUSED[error.reason]?.(error) || (error.code === 'SECRET_STORE_UNAVAILABLE' ? t('这台电脑的加密存储现在不能用，所以没有保存。先在这台电脑上登录系统，再重启 Waymark；没有人登录的电脑，可以把 WAYMARK_KEY_BACKEND 设成 file。') : error.message);

  /** The words for a refusal of one account among several; nothing where this table has none. */
  const refused = data => { const { reason } = data; return Object.hasOwn(REFUSED, reason) && reason !== 'profile-working' && reason !== 'exit-in-use' ? REFUSED[reason]({ data }) : reason === 'profile-working' ? t('AI 正在用') : reason === 'exit-in-use' ? t('没有空着的出口了') : undefined; };

  /** What keeps the pool from working, or nothing. */
  function poolFailure(pool) {
    if (pool?.state !== 'failed') return '';
    const { cause, stage } = pool.failure || {};
    return `${WHY[cause]?.() || t('代理池没有启动（{0}）。', [[stage, cause].filter(Boolean).join(' / ') || '?'])} ${t('走代理池的账号现在打不开网页，不会改走直连。')}`;
  }

  /**
   * Why an account waits in vain for a node of the pool, which runs: nothing it was given answers ('none'), or only nodes
   * of public lists do, and those it may not have ('public'). Empty while it may still get one.
   */
  function lacks({ status, nodes }, profile, { route = '', node } = {}) {
    const wanted = /^pool:(.+)$/i.exec(route)?.[1], code = /^region:(.+)$/i.exec(wanted || '')?.[1].toUpperCase();
    if (!wanted || wanted === 'none' || node || status.pool.state !== 'running') return '';
    const fit = nodes.filter(one => one.delay !== null && (wanted === 'auto' || (wanted === 'public' ? one.publicList : code ? one.region === code : one.name === wanted)));
    return !fit.length ? 'none' : profile.anonymous || fit.some(one => !one.publicList) ? '' : 'public';
  }

  /** What the exit button of an account says. `lacking` is the word of lacks(). */
  function exitText(route, profile, running, lacking) {
    if (route?.node) return `${region(route.region)}<span class="name">${esc(cleanName(route.node))}</span>${delayHtml(route.delay)}`;
    const way = route?.route || '';
    if (way.startsWith('pool:')) {
      if (way === 'pool:none') return `<span class="name">${esc(t('直接出去 · 按网络规则'))}</span>`;
      const wanted = way.slice(5), code = /^region:(.+)$/i.exec(wanted)?.[1];
      return `<span class="name">${esc(wanted === 'auto' ? t('代理池 · 自动') : wanted === 'public' ? t('代理池 · 公开节点') : code ? t('代理池 · {0}', [placeName(code.toUpperCase())]) : cleanName(wanted))}</span>${lacking ? `<span class="nw-ms dead">${th('没有可用的节点')}</span>` : `<span class="nw-ms">${running && !route.resting ? th('连接中…') : th('用时启动')}</span>`}`;
    }
    const name = way === 'direct' ? t('直连') : way === 'proxy' ? profile.proxy : t('跟随系统代理');
    return `<span class="name">${esc(name)}</span>`;
  }

  /** What an account waits for, as the server says it (roadRuntime.ts). */
  const HELD = { rule: () => t('规则不让它出去。'), adapter: () => t('在等：它要走的网卡现在不在。'), node: () => t('在等：从它走的路连不上节点。') };
  /** Which way an account of the pool takes to its node (#387), in few words; nothing where there is nothing to say. */
  function roadOf(route) {
    const { underlay = 'system', adapter, virtual, waiting, held, firstHop } = route?.path || {};
    if (!route?.path) return '';
    if (waiting) return HELD[held]?.() ?? HELD.node();
    if (firstHop) return t('先经过 {0}', [firstHop]);
    if (virtual) return t('从 VPN（{0}）', [adapter || '?']);
    return underlay === 'system' || !adapter ? '' : t('直接从 {0}', [adapter]);
  }

  const labelOf = profile => profile.isDefault ? t('默认账号') : profile.label || profile.name;
  /** A few names, and how many more: twenty accounts on one line would hide the rest of the page. */
  function namesOf(names, labels, most = 3) {
    const shown = names.slice(0, most).map(name => labels.get(name) || name).join(t('、'));
    return names.length > most ? t('{0} 等 {1} 个', [shown, names.length]) : shown;
  }

  /**
   * What of the pool a profile may leave through: nodes of public lists serve only those that keep no sign-ins (#321), so
   * an account is not even offered them. `any`: there is something to offer, also while the pool sleeps and its nodes are
   * not known yet. `regions`: [code, how many nodes], the largest first.
   */
  function poolFor({ status, nodes }, anonymous) {
    const lists = status.publicLists || [], open = anonymous ? nodes : nodes.filter(node => !node.publicList), regions = new Map();
    for (const { region: code } of open) if (code) regions.set(code, (regions.get(code) || 0) + 1);
    return { nodes: open, regions: [...regions].sort((a, b) => b[1] - a[1]), any: status.configured && Boolean(anonymous || !lists.length || status.subscriptions.length || open.length), shared: open.filter(node => node.publicList).length };
  }

  const inDialog = selector => document.querySelector('#layer ' + selector);

  /** Says in the open dialog why nothing was changed, and offers to go on where only tabs in use are in the way. */
  function sayRefused(error, anyway) {
    const line = inDialog('#nw-err');
    if (!line) return;
    line.textContent = reasonOf(error) + ' ';
    line.hidden = false;
    if (error.reason === 'profile-working') {
      const button = document.createElement('button');
      button.className = 'btn sm danger';
      button.type = 'button';
      button.textContent = t('关掉标签，继续换');
      button.onclick = anyway;
      line.append(button);
    }
    line.scrollIntoView({ block: 'nearest' });
  }

  /** So many nodes are drawn at a time: a public list has thousands. */
  const NODES_AT_ONCE = 80;
  async function pickExit(ctx, state, profile) {
    const { dialog } = ctx, now = state.status.profiles.find(item => item.profile === profile.name)?.route || '';
    const inPool = now.startsWith('pool:'), pool = poolFor(state, profile.anonymous);
    const option = (value, label, extra = '') => `<button class="nw-opt${(value === now || 'pool:' + value === now) ? ' on' : ''}" data-node="${esc(value)}"><span class="name">${label}</span>${extra}</button>`;
    const many = count => `<small>${esc(t('{0} 个节点', [count]))}</small>`;
    const nodesHtml = (query, most = NODES_AT_ONCE) => {
      const fit = pool.nodes.filter(node => !query || (node.name + ' ' + placeName(node.region)).toLowerCase().includes(query)), rest = fit.length - most;
      return fit.slice(0, most).map(node => option(node.name, esc(cleanName(node.name)), region(node.region) + delayHtml(node.delay))).join('') + (rest > 0 ? `<button type="button" class="wl-more" data-more="${most}">${esc(t('再显示 {0} 个', [Math.min(NODES_AT_ONCE, rest)]))} <small>${esc(t('还有 {0} 个', [rest]))}</small></button>` : '')
        || `<p class="muted">${th('没有匹配的节点')}</p>`;
    };
    const closing = profile.openTabs ? `<p class="muted">${esc(inPool ? t('在代理池里换节点不会关标签页；换到代理池外面会关掉这个账号的 {0} 个标签页。', [profile.openTabs]) : t('换出口会关掉这个账号打开的 {0} 个标签页。', [profile.openTabs]))}</p>` : '';
    const done = dialog({ title: t('{0} 从哪里出去', [profile.label || profile.name]), body: `${closing}
      ${pool.nodes.length > 8 ? `<input class="input" id="nw-q" style="width:100%" placeholder="${th('搜索节点或地区')}" aria-label="${th('搜索节点或地区')}">` : ''}
      <div class="nw-pick">${pool.any ? `<h4>${th('代理池')}</h4>${option('auto', th('自动选最快的'))}${pool.shared ? option('public', th('公开节点里最快的'), many(pool.shared)) : ''}${pool.regions.map(([code, count]) => option('region:' + code, esc(placeName(code)), many(count))).join('')}
        ${pool.nodes.length ? `<h4>${th('指定节点')}</h4><div id="nw-list" style="display:contents">${nodesHtml('')}</div>` : ''}` : state.status.configured ? `<p class="muted">${th('代理池里只有公开列表的节点，它们只给不保留登录的账号用。')}</p>` : ''}
        <h4>${th('不走节点')}</h4>${option('direct', th('直连'))}${option('none', th('直连，按网络规则走'), `<small>${th('可以绕开 VPN')}</small>`)}${option('system', th('跟随系统代理'))}
        <form class="nw-own" id="nw-own"><input class="input" placeholder="http://127.0.0.1:7890" aria-label="${th('自己的代理地址')}"><button class="btn">${th('使用')}</button></form></div>
      <p class="nw-err" id="nw-err" role="alert" hidden></p>`, actions: [{ label: t('取消'), value: false }] });
    // A dialog begins at its first button, and here that one stands at the end of a long list.
    inDialog('.nw-pick').scrollTop = 0;
    (inDialog('.nw-opt.on') || inDialog('.nw-opt')).focus();
    const send = async work => {
      const box = inDialog('.nw-pick');
      box.classList.add('nw-busy');
      try { await work(''); ctx.closeLayer(true); }
      catch (error) {
        box.classList.remove('nw-busy');
        sayRefused(error, () => send(() => work('?force=1')));
      }
    };
    inDialog('.nw-pick').addEventListener('click', event => {
      const chosen = event.target.closest('[data-node]'), more = event.target.closest('[data-more]');
      if (more) {
        const list = inDialog('#nw-list'), shown = Number(more.dataset.more);
        list.innerHTML = nodesHtml(inDialog('#nw-q')?.value.trim().toLowerCase() ?? '', shown + NODES_AT_ONCE);
        list.querySelectorAll('.nw-opt')[shown]?.focus();
      }
      if (chosen) send(sure => ctx.api.post('/api/network' + sure, { action: 'assign', profile: profile.name, node: chosen.dataset.node }));
    });
    inDialog('#nw-own').addEventListener('submit', event => {
      event.preventDefault();
      const value = event.target.querySelector('input').value.trim();
      if (value) send(sure => ctx.api.patch('/api/profiles/' + encodeURIComponent(profile.name) + sure, { proxy: value }));
    });
    inDialog('#nw-q')?.addEventListener('input', event => { const query = event.target.value.trim().toLowerCase(); inDialog('#nw-list').innerHTML = nodesHtml(query);
      for (const button of document.querySelectorAll('#layer [data-node^="region:"]')) button.hidden = !button.textContent.toLowerCase().includes(query); });
    return (await done).value === true;
  }

  /** One box for whatever a provider hands out: an address alone is a subscription, anything else is nodes. */
  function ownInput(text) {
    const lines = text.trim().split(/\s*\n\s*/).filter(Boolean);
    if (lines.length === 1 && /^https?:\/\//i.test(lines[0])) {
      try { const url = new URL(lines[0]); if (!url.username && !url.hash && (url.pathname !== '/' || url.search)) return { url: lines[0] }; } catch { /* let the server say so */ }
    }
    return { nodes: text };
  }
  /** The one address of a public list. What stands behind a # is a place on the page and not another page. */
  function listInput(text) {
    if (/\s/.test(text.trim())) return undefined;
    try { const url = new URL(text.trim()); url.hash = ''; return /^https?:$/.test(url.protocol) ? { url: url.href, public: true } : undefined; } catch { return undefined; }
  }
  /** Whose an address is decides whom its nodes serve. What most people have comes first, and is chosen already. */
  const KINDS = {
    own: { input: ownInput, name: () => t('我自己的'), about: () => t('粘贴机场给你的订阅地址；也可以粘贴节点链接，一行一个。地址和密码会加密保存在这台电脑上。'), label: () => t('订阅地址或节点链接'),
      like: 'https://example.com/sub?token=…\nvless://…  ss://…  trojan://…  http://user:pass@host:port' },
    public: { input: listInput, name: () => t('公开列表'), about: () => t('粘贴一个谁都能打开的网址：免费节点的列表，或者每天发新列表的网页。它的节点只给不保留登录的账号用，采集用的就是这种账号。'), label: () => t('公开列表的网址'), like: 'https://example.com/feed' }
  };
  async function addToPool(ctx) {
    const done = ctx.dialog({ title: t('添加订阅或节点'), body: `<form class="nw-form" id="nw-add"><div class="seg" role="radiogroup" aria-label="${th('这是谁的')}">${Object.entries(KINDS).map(([kind, { name }]) => `<button type="button" role="radio" data-kind="${kind}">${esc(name())}</button>`).join('')}</div>
      <p id="nw-about"></p><textarea class="input" spellcheck="false" autocapitalize="off" aria-describedby="nw-about"></textarea>
      <p class="nw-err" id="nw-err" role="alert" hidden></p><button class="btn" data-sure hidden>${th('仍然添加')}</button></form>`, actions: [{ label: t('取消'), value: false }, { label: t('添加'), submit: 'nw-add', primary: true }] });
    const form = inDialog('#nw-add'), area = form.querySelector('textarea'), line = form.querySelector('#nw-err'), button = inDialog('.acts [form=nw-add]'), anyway = form.querySelector('[data-sure]');
    let kind, changed = false;
    const idle = (text, ask) => { form.classList.remove('nw-busy'); button.textContent = t('添加'); say(text); anyway.hidden = !ask; };
    const say = text => { line.textContent = text; line.hidden = !text; };
    const choose = next => {
      kind = KINDS[next];
      for (const one of form.querySelectorAll('[data-kind]')) { const on = one.dataset.kind === next; one.setAttribute('aria-checked', String(on)); one.classList.toggle('on', on); one.classList.toggle('accent', on); }
      form.querySelector('#nw-about').textContent = kind.about();
      area.setAttribute('aria-label', kind.label());
      area.placeholder = kind.like;
      say('');
      area.focus();
    };
    form.querySelector('.seg').addEventListener('click', event => { const one = event.target.closest('[data-kind]'); if (one) choose(one.dataset.kind); });
    choose('own');
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (!area.value.trim()) return;
      const sure = event.submitter?.dataset.sure !== undefined, asked = kind.input(area.value);
      if (!asked) { say(t('这里一次填一个网址，以 https:// 开头。节点链接请放到“我自己的”里。')); return; }
      say('');
      anyway.hidden = true;
      form.classList.add('nw-busy');
      // A page that names twenty lists takes some seconds.
      button.innerHTML = `${ctx.ic('spin')}${th('读取中…')}`;
      try {
        const { added, publicList, leftOut = [], ignored = [] } = await ctx.api.post('/api/network', { action: 'add', ...asked, ...(sure ? { insecure: true } : {}) });
        changed = true;
        // An address that only names lists is known for one by itself, whatever was chosen.
        ctx.toast(publicList ? t('已添加 {0} 个公开节点，只给不保留登录的账号用', [added]) : t('已添加 {0} 个节点', [added]));
        const unsure = leftOut.filter(({ reason }) => reason === 'certificate').map(({ node }) => node), unknown = leftOut.filter(({ reason }) => reason === 'encryption').map(({ node }) => node);
        const notes = [...ignored.map(({ node, options }) => t('已添加“{0}”，但链接里的 {1} 用不上。如果它不通，多半是这个原因。', [node, options.join('、')])), unsure.length && t('“{0}”的链接要求不检查服务器的证书，中间的人就可能看到经过它的内容，所以没有添加。确定认识这个服务器，再点“仍然添加”。', [unsure.join('、')]), unknown.length && t('内核不认识“{0}”用的 VLESS 加密方式，它连不上，所以没有添加。', [unknown.join('、')])].filter(Boolean);
        if (!notes.length) { ctx.closeLayer(true); return; }
        // Some went in, and there is something to know about them or about the others: it stays until it has been read.
        idle(notes.join('\n'), unsure.length > 0);
      } catch (error) { idle(reasonOf(error), error.reason === 'node-certificate'); }
    });
    return (await done).value === true || changed;
  }

  /**
   * The hosts that go around the proxy, one per line: of one account, or of all of them. `save(hosts, sure)` sends the
   * list; `sure` is '?force=1' once the person has said that tabs in use may close.
   */
  async function editDirect(ctx, { title, hosts, note, save }) {
    const done = ctx.dialog({ title, body: `<form class="nw-form" id="nw-direct"><p id="nw-direct-note">${esc(note)}</p>
      <textarea class="input" rows="5" spellcheck="false" autocapitalize="off" aria-label="${th('不走代理的网站')}" aria-describedby="nw-direct-note" placeholder="intranet.example.com&#10;*.corp.example.com&#10;10.0.0.0/8">${esc((hosts || []).join('\n'))}</textarea>
      <p class="nw-err" id="nw-err" role="alert" hidden></p></form>`, actions: [{ label: t('取消'), value: false }, { label: t('保存'), submit: 'nw-direct', primary: true }] });
    const form = inDialog('#nw-direct'), area = form.querySelector('textarea');
    area.focus();
    const send = async sure => {
      form.classList.add('nw-busy');
      try {
        const answer = await save(area.value.split(/[\s,，;；]+/).filter(Boolean), sure);
        ctx.toast(answer.afterRelaunch ? t('已保存。正在运行的浏览器下次启动时生效：{0}', [answer.afterRelaunch.join(t('、'))]) : t('已保存'));
        ctx.closeLayer(true);
      } catch (error) { form.classList.remove('nw-busy'); sayRefused(error, () => send('?force=1')); }
    };
    form.addEventListener('submit', event => { event.preventDefault(); send(''); });
    return (await done).value === true;
  }

  /** All of them: the fastest come first, and behind the hundreds of a public list the person's own would be cut off. */
  const allNodes = async ctx => (await ctx.api.post('/api/network', { action: 'nodes', limit: Number.MAX_SAFE_INTEGER })).nodes || [];
  /** Settings, the network and its nodes, read together. With `again`, the first look at a pool that sleeps wakes it. */
  let woken = false;
  async function read(ctx, again) {
    const [settings, status, nodes] = await Promise.all([ctx.api.get('/api/settings'), ctx.api.get('/api/network'), allNodes(ctx)]);
    ctx.settingsRead(settings);
    // A path names its adapter; whether that is a VPN is known of the computer.
    for (const { path } of status.profiles) if (path) path.virtual ??= (path.underlay ?? 'system') === 'system' && Boolean(status.adapters?.virtual);
    // Until the pool runs its nodes are unknown, and there would be nothing to choose from.
    if (again && status.pool.state === 'idle' && status.configured && !woken) { woken = true; ctx.api.post('/api/network', { action: 'test' }).then(again).catch(() => undefined); }
    const profiles = settings.profiles || [];
    return { settings, status, nodes, profiles, phoneModels: settings.phoneModels || [], labels: new Map(profiles.map(profile => [profile.name, labelOf(profile)])) };
  }
  /** Nodes are being measured (#390): the answer to a test is that it has begun. */
  const testing = ({ job }) => Boolean(job && !job.finishedAt);
  /** The pool is starting, or an account has just been given a node. */
  const connecting = ({ pool, profiles, configured, nodes }) => configured && pool.state !== 'failed' && (!nodes || profiles.some(item => item.route.startsWith('pool:') && item.route !== 'pool:none' && !item.node));

  /** So many looks in a row come quickly. Within them an account has its node, or gets none for a while. */
  const SOON = 20;
  /** Reads now, whenever something was done, and every now and then while the page is looked at and nothing is asked of the person. */
  function follow(ctx, load) {
    let timer, ticket = 0, soon = 0;
    const now = () => { soon = 0; return look(); };
    async function look() {
      const mine = ++ticket;
      clearTimeout(timer);
      const status = await load(() => ctx.active() && mine === ticket);
      if (ctx.active() && mine === ticket) timer = setTimeout(() => { if (ctx.active()) (document.hidden || !document.querySelector('#layer').hidden ? Promise.resolve(tick()) : look()).catch(tick); }, status && (testing(status) || connecting(status) && soon++ < SOON) ? 1500 : 15000);
    }
    const tick = () => { clearTimeout(timer); if (ctx.active()) timer = setTimeout(() => look().catch(tick), 15000); };
    return now;
  }

  window.WaymarkExits = { COLORS, placeName, cleanName, colorOf, delayHtml, region, reasonOf, refused, poolFailure, poolFor, lacks, exitText, roadOf, labelOf, namesOf, pick: pickExit, add: addToPool, editDirect, inDialog, allNodes, read, follow, testing };
})();
