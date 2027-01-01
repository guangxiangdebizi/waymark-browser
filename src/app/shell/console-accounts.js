// The accounts (#235): a line for each, what needs the person first, and everything about one of them in the pane.
// States are only what this Waymark knows; whether a site still knows an account it cannot say without asking the site.
(function () {
  'use strict';

  const { locale, t, th } = window.WaymarkI18n;
  const { esc, taskName } = window.AgentLabels;
  const { ago, patch } = window.WaymarkList;
  const X = window.WaymarkExits, { COLORS, placeName, cleanName, colorOf, reasonOf, exitText, labelOf, namesOf, inDialog } = X;
  const FINGER = matchMedia('(pointer: coarse)');

  /** One line on a profile's device and how fast it types. What the server cannot know is left out. */
  function personText(profile) {
    const { device, typing } = profile.person || {};
    if (!device) return '';
    const computer = { host: '这台电脑本身', windows: 'Windows 电脑', macos: 'Mac', linux: 'Linux 电脑' };
    return [device.phone || t(computer[device.computer]), typing === 'at-once' ? t('文字一次填入') : typing ? t('打字约每分钟 {0} 词', [typing]) : ''].filter(Boolean).join(' · ');
  }

  /** The graphics card its sites see (#213). */
  const cardText = ({ person }) => !person?.card ? '' : person.card.own ? t('{0}，这台电脑自己的', [person.card.name]) : t('{0}，不是这台电脑的：仔细检查的网站看得出显卡名改过', [person.card.name]);

  const exitOf = row => exitText(row.route, row, row.running, row.lacks);
  /** The way to its node, where that is worth a word: over the VPN of this computer, around it, through another proxy first. */
  const roadHtml = ({ route }) => { const text = X.roadOf(route); return text ? `<span class="sub">${esc(text)} <a href="#/rules">${th('网络规则')}</a></span>` : ''; };
  /** One that Waymark made to collect with (src/ecosystem/collect/visitors.ts), and nobody's account. */
  const collects = row => Boolean(row.anonymous) && /^collect-\d+$/.test(row.name);
  /** The state of an account, worst first: [look, words]. */
  function stateOf(row) {
    if (row.trash) return ['', t('{0} 删除', [dayOf(row.trash.trashedAt)])];
    if (row.workflowStopped) return ['failed', t('自动化已停止')];
    if (row.sync?.needsPerson) return ['waiting_human', window.WaymarkSync.words(row.sync)];
    if (row.signIns.some(item => item.refusedAt)) return ['waiting_human', t('有登录被网站拒绝')];
    if (row.tasks.length) return ['working', t('AI 正在用')];
    return row.openTabs ? ['done', t('开着')] : ['', t('没在用')];
  }
  const dayOf = at => { try { return window.WaymarkI18n.at(at, { month: 'short', day: 'numeric' }); } catch { return at; } };
  const wants = row => !row.trash && Boolean(row.workflowStopped || row.sync?.needsPerson || row.signIns.some(item => item.refusedAt));
  const shares = row => row.route?.sharedExit && (row.route.sharedExit.overLimit || /^(?:pool:|proxy$)/.test(row.route.route || ''));
  const button = (act, label, cls = '') => `<button class="btn sm ${cls}" data-f="${act}" data-do="${act}">${esc(label)}</button>`;
  const note = (ic, key, html, role = 'status') => ({ key, html: `<p class="wl-note" role="${role}">${ic('alert')}<span>${html}</span></p>` });

  const kindOf = (ctx, state) => ({
    route: 'network', title: t('账号'), search: t('搜索账号、分组或出口'), lede: t('每个账号都是一个独立的浏览器，有自己的登录状态和出口。'), className: 'ac',
    head: `<button class="icon-btn" data-do="files" aria-label="${th('更多操作')}">${ctx.ic('more')}</button><button class="btn primary slim" data-do="new" aria-label="${th('新建账号')}">${ctx.ic('plus')}<span>${th('新建账号')}</span></button>`,
    empty: '', name: row => labelOf(row),
    columns: [
      { id: 'name', label: t('账号'), p: 0, slot: 'name', min: 150, width: 'minmax(150px,1.4fr)', sort: row => labelOf(row), cell: row => `<i class="ac-dot" style="--c:${row.trash ? 'var(--text-3)' : esc(colorOf(row.color, row.name))}" aria-hidden="true">${esc([...labelOf(row)][0].toUpperCase())}</i><span class="ellipsis">${esc(labelOf(row))}</span>${row.layout ? `<span class="wl-tag">${th('手机')}</span>` : ''}` },
      { id: 'state', label: t('状态'), p: 1, slot: 'side', min: 110, width: 'minmax(110px,max-content)', sort: row => wants(row) ? 0 : row.tasks?.length ? 1 : row.openTabs ? 2 : 3, cell: row => { const [look, words] = stateOf(row); return `<span class="wl-st ${look}">${esc(words)}</span>`; } },
      { id: 'exit', label: t('出口'), p: 1, slot: 'second', min: 170, width: 'minmax(170px,1.2fr)', sort: row => row.route?.region || row.route?.route, cell: row => row.trash ? '' : row.isDefault || FINGER.matches ? `<span class="ac-exit">${exitOf(row)}</span>` : `<button class="ac-exit" data-f="exit" data-do="exit" aria-label="${esc(t('更换 {0} 的出口', [labelOf(row)]))}">${exitOf(row)}</button>` },
      { id: 'tabs', label: t('标签'), p: 2, num: true, min: 50, width: 'max-content', sort: row => row.openTabs || 0, cell: row => row.openTabs ? esc(row.openTabs) : '<span class="sub">–</span>' },
      { id: 'group', label: t('分组'), p: 3, min: 90, width: 'minmax(90px,max-content)', sort: row => row.group, cell: row => row.group ? `<span translate="no">${esc(row.group)}</span>` : '<span class="sub">–</span>' }
    ],
    text: row => [row.name, row.label, labelOf(row), row.group, row.route?.node, row.route?.route, row.route?.region && placeName(row.route.region), ...(row.signIns || []).map(item => item.origin)].filter(Boolean).join(' '),
    filters: [
      { id: 'wants', label: t('要你处理'), alarm: true, test: wants }, { id: 'busy', label: t('AI 正在用'), test: row => row.tasks?.length > 0 },
      { id: 'open', label: t('开着标签'), test: row => row.openTabs > 0 }, { id: 'shared', label: t('同一个出口'), test: shares }, { id: 'trash', label: t('回收站'), apart: true, test: row => Boolean(row.trash) }
    ],
    groups: [{ id: 'group', label: t('分组'), by: t('显示分组'), of: row => row.group || '', restFirst: true, rest: t('未分组'), late: rows => rows.every(collects) }], group: 'group', sort: '', near: true,
    act: row => row.trash ? undefined : { id: 'open', label: t('打开 {0}', [labelOf(row)]), icon: 'external' },
    bulk: ctx.several,
    notes: () => notes(ctx, state()), detail: row => row.trash ? trashDetail(row) : detail(ctx, state(), row), stamp: row => row.trash ? '' : row.tasks.map(({ id }) => id).join(),
    opened: (row, place) => { if (!row.trash) return recent(ctx, row, place); }
  });

  function notes({ ic }, { profiles, status, labels, trash }) {
    const exits = new Map(), failure = X.poolFailure(status.pool);
    for (const { profile, sharedExit } of status.profiles) if (sharedExit?.overLimit) exits.set(sharedExit.id, [...exits.get(sharedExit.id) || [], profile]);
    return [
      failure && note(ic, 'pool', esc(failure), 'alert'),
      profiles.some(profile => profile.signInsKept === false) && note(ic, 'kept', th('这台电脑现在存不住登录状态，关掉浏览器就要重新登录。')),
      exits.size && note(ic, 'crowded', `${[...exits.values()].map(names => esc(t('{0} 用的是同一个出口。', [namesOf(names, labels)]))).join(' ')} ${th('它们照常工作。网站会把同一个出口算成一个访客，所以访问上限和暂停由它们共用。')}`),
      ...(trash?.pendingRemovals || []).map(item => note(ic, 'left:' + item.profile, esc(t('{0} 的文件夹还没删掉，下次启动会再试：{1}', [item.profile, item.lastError || '']))))
    ];
  }

  /** So many schedules of an account stand in its pane; the list of schedules has all of them, and room for them. */
  const FEW = 5;
  function plansHtml(row) {
    const { plans } = row, next = plan => plan.enabled && plan.nextAt || '9', first = [...plans].sort((a, b) => next(a).localeCompare(next(b))).slice(0, plans.length > FEW + 1 ? FEW : plans.length);
    return plans.length ? `<div class="wl-links">${first.map(plan => `<a href="#/schedules?open=${encodeURIComponent(plan.id)}" translate="no">${esc(plan.name)}</a>`).join('')}${first.length < plans.length ? `<a href="#/schedules?q=${encodeURIComponent(labelOf(row))}"><b>${esc(t('全部 {0} 个', [plans.length]))}</b></a>` : ''}</div>` : '';
  }

  /** What the pane says of an account. */
  function detail({ ic, engineLabel }, { labels, sync }, row) {
    const facts = [
      [t('出口'), `<span class="ac-exit">${exitOf(row)}</span>${roadHtml(row)}${shares(row) ? `<span class="sub">${esc(t('和 {0} 同一个出口', [namesOf(row.route.sharedExit.with, labels, 3)]))}</span>` : row.lacks === 'public' ? `<span class="sub">${th('现在能用的只有公开列表里的节点，它们只给不保留登录的账号用。')}</span>` : ''}`],
      [t('不走代理的网站'), row.directHosts ? `<span translate="no">${esc(namesOf(row.directHosts, new Map(), 5))}</span>` : ''],
      [t('登录状态'), row.anonymous ? `${th('不保留，关掉就清空')}${collects(row) ? `<span class="sub">${th('Waymark 采集时自己用的账号')}</span>` : ''}` : ''],
      [t('设备'), esc(personText(row) || row.layout?.model || '')],
      [t('显卡'), esc(cardText(row))],
      [t('浏览器引擎'), esc(engineLabel(row.effectiveEngine || row.engine))], [t('标识'), `<code translate="no">${esc(row.name)}</code>`],
      [t('浏览器模式'), row.browserMode === 'kernel' ? th('内核模式') : row.browserMode === 'compat' ? th('兼容补丁模式') : ''],
      [t('分组'), row.group ? `<span translate="no">${esc(row.group)}</span>` : ''], [t('标签'), row.openTabs ? `<a href="#/tabs?q=${encodeURIComponent(labelOf(row))}">${esc(row.openTabs === 1 ? t('1 个标签') : t('{0} 个标签', [row.openTabs]))}</a>` : ''],
      [t('定时任务'), plansHtml(row)]
    ].filter(([, value]) => value);
    const signIns = row.signIns.map(item => `<li><a href="#/sign-ins?open=${encodeURIComponent(item.id)}" translate="no">${esc(window.WaymarkSignIns.hostOf(item.origin))}</a><span>${window.WaymarkSignIns.stateHtml(item)}</span></li>`).join('');
    return [
      { key: 'acts', html: `<div class="wl-acts">${button('open', t('打开'), 'primary')}${row.isDefault ? '' : button('exit', t('换出口')) + button('edit', t('编辑'))}<button class="icon-btn" data-f="more" data-do="more" aria-label="${th('更多操作')}">${ic('more')}</button></div>` },
      row.workflowStopped && { key: 'stopped', html: `<div class="wl-note ac-stop">${ic('alert')}<span><b>${esc(t('自动化已停止：{0}', [row.workflowStopped.reason]))}</b><small>${esc(ago(row.workflowStopped.since))}</small>${button('resume', t('我已处理，恢复自动化'))}</span></div>` },
      row.sync && { key: 'sync', html: `<div>${window.WaymarkSync.line(row.sync)}${row.sync.needsPerson ? button('sync', t('去处理')) : ''}</div>` },
      { key: 'facts', html: `<dl class="wl-dl">${facts.map(([name, value]) => `<dt>${esc(name)}</dt><dd>${value}</dd>`).join('')}</dl>` },
      { key: 'now', html: row.tasks.length ? `<div><h3>${th('正在进行')}</h3><ul class="ac-list">${row.tasks.map(taskLine).join('')}</ul></div>` : '<div hidden></div>' },
      { key: 'signins', html: signIns ? `<div><h3>${th('已存登录')}</h3><ul class="ac-list">${signIns}</ul></div>` : '<div hidden></div>' },
      { key: 'answers', html: row.siteAnswers?.length ? `<div><h3>${th('网站权限')}</h3><ul class="ac-list">${row.siteAnswers.map(answerLine).join('')}</ul></div>` : '<div hidden></div>' },
      { key: 'recent', html: '<div class="ac-recent"></div>' }
    ];
  }
  /** What a site may use of this computer, as the person told it on its tab. The words are those of the question (windowText.ts). */
  const permissionName = id => ({ camera: t('摄像头'), microphone: t('麦克风'), location: t('你的位置'), notifications: t('桌面通知'), clipboard: t('剪贴板里的内容'), midi: t('MIDI 设备'),
    screens: t('所有显示器和窗口位置'), presence: t('你是否在电脑前'), network: t('本地网络里的设备'), files: t('修改你为它打开的文件') }[id] || id);
  const answerLine = ({ site, permission, allowed }) => {
    const host = window.WaymarkSignIns.hostOf(site), name = permissionName(permission);
    return `<li><div class="ac-said"><b translate="no" title="${esc(host)}">${esc(host)}</b><span>${esc(name)} · ${allowed ? th('已允许') : `<span class="warn">${th('未允许')}</span>`}</span></div><button class="btn sm" data-f="ask:${esc(site)}:${esc(permission)}" data-do="ask" data-site="${esc(site)}" data-permission="${esc(permission)}" aria-label="${esc(t('{0} 的“{1}”下次重新询问', [host, name]))}">${th('下次重新询问')}</button></li>`;
  };
  const taskLine = task => `<li><a href="#/history/${encodeURIComponent(task.id)}">${esc(taskName(task.name))}</a><span>${esc(ago(task.startedAt))}</span></li>`;
  async function recent({ api }, row, place) {
    const { tasks = [] } = await api.get(`/api/tasks?profile=${encodeURIComponent(row.name)}&status=done,idle,stopped,failed&limit=5`), box = place.querySelector('.ac-recent');
    if (box) patch(box, tasks.length ? [{ key: 'tasks', html: `<div><h3>${th('最近的任务')}</h3><ul class="ac-list">${tasks.map(taskLine).join('')}</ul></div>` }] : []);
  }
  function trashDetail({ trash }) {
    return [{ key: 'why', html: `<p>${esc(trash.folderUnchanged ? t('登录状态和浏览数据都还在，可以还原。') : t('文件夹已变动，不能恢复'))}</p>` },
      { key: 'acts', html: `<div class="wl-acts"><button class="btn sm" data-f="restore" data-do="restore"${trash.folderUnchanged ? '' : ' disabled'}>${th('还原')}</button><button class="btn sm danger" data-f="purge" data-do="purge"${trash.folderUnchanged ? '' : ' disabled'}>${th('彻底删除')}</button></div>` }];
  }

  async function newAccount(ctx, state) {
    const taken = new Set(state.profiles.map(profile => profile.name));
    let n = state.profiles.length;
    while (taken.has('account-' + n)) n++;
    const color = COLORS[state.profiles.length % COLORS.length];
    /** What it may leave through. Nodes of public lists are only for one that keeps no sign-ins. */
    const exits = anonymous => {
      const pool = X.poolFor(state, anonymous);
      return `<option value="">${th('跟随系统代理')}</option>${pool.any ? `<option value="auto">${th('代理池 · 自动')}</option>${pool.shared ? `<option value="public">${th('代理池 · 公开节点')}</option>` : ''}${pool.regions.map(([code]) => `<option value="region:${esc(code)}">${esc(t('代理池 · {0}', [placeName(code)]))}</option>`).join('')}` : ''}<option value="direct">${th('直连')}</option><option value="none">${th('直连，按网络规则走')}</option>`;
    };
    const done = ctx.dialog({ title: t('新建账号'), body: `<form class="nw-form" id="profile-create-form" autocomplete="off">
      <div class="prof-field"><label for="prof-new-label">${th('名称')}</label><input id="prof-new-label" maxlength="24" placeholder="${th('例如：运营号 A')}"></div>
      <div class="prof-field"><label for="prof-new-form">${th('设备')}</label><select id="prof-new-form">
        <option value="desktop">${th('电脑')}</option>
        ${state.phoneModels.length ? `<option value="phone">${th('手机')}</option>` : ''}</select></div>
      <div class="prof-field" id="prof-model-row" hidden>
        <label for="prof-new-model">${th('手机型号')}</label>
        <select id="prof-new-model" aria-describedby="prof-layout-note">${state.phoneModels.map(model=>`<option>${esc(model)}</option>`).join('')}</select>
        <small id="prof-layout-note">${th('网站看到的是一台 Android 手机：型号、屏幕和触控都是手机的。显卡、字体和传感器仍是这台电脑的，没有用真机核对过。使用独立的匿名账号。')}</small></div>
      <div class="prof-field"><label for="prof-new-exit">${th('出口')}</label><select id="prof-new-exit">${exits(false)}</select></div>
      ${state.settings?.newProfileMode === 'kernel' ? `<small id="prof-new-mode">${th('内核模式')} · ${th('改用本机指定的内核。数据单独保存，需重新登录。')}</small>` : ''}
      <details><summary>${th('更多选项')}</summary><div class="nw-form" style="margin:0">
        <div class="prof-field"><label for="prof-new-name">${th('标识（AI 用它指定这个账号）')}</label><input id="prof-new-name" pattern="[a-z0-9_\\-]{1,32}" value="account-${n}"></div>
        <div class="prof-field"><label for="prof-new-engine">${th('浏览器引擎')}</label><select id="prof-new-engine">${ctx.engineOptions('auto')}</select></div>
        <div class="prof-field" id="prof-card-row"><label for="prof-new-card">${th('显卡')}</label><select id="prof-new-card" aria-describedby="prof-card-note">
          <option value="">${th('这台电脑自己的')}</option><option value="random">${th('另一张，只给这个账号')}</option></select>
          <small id="prof-card-note"></small></div>
        <div class="prof-field"><label class="nw-check"><input type="checkbox" id="prof-new-anon" aria-describedby="prof-anon-note"> ${th('不保留登录')}</label>
          <small id="prof-anon-note">${th('关掉就清空，网站每次都当它是新访客。适合采集，也能用公开列表里的节点。建好以后不能改。')}</small></div>
        <div class="prof-field"><label for="prof-new-color">${th('标识颜色')}</label><div class="prof-color-row">${ctx.swatches('prof-new-color', color)}<input id="prof-new-color" class="prof-color-input" value="${color}"></div></div></div></details>
      <p class="nw-err" id="nw-err" role="alert" hidden></p></form>`, actions: [{ label: t('取消'), value: false }, { label: t('创建'), submit: 'profile-create-form', primary: true, id: 'prof-new-submit' }] });
    const form = inDialog('#profile-create-form'), field = id => form.querySelector('#' + id), id = field('prof-new-name');
    const label = field('prof-new-label');
    const engine = field('prof-new-engine');
    if (field('prof-new-mode')) engine.onchange = () => { field('prof-new-mode').hidden = engine.value !== 'auto'; };
    const device = field('prof-new-form');
    device.onchange = () => { field('prof-model-row').hidden = device.value !== 'phone'; field('prof-card-row').hidden = device.value === 'phone'; };
    const card = field('prof-new-card');
    (card.onchange = () => { field('prof-card-note').textContent = card.value ? t('仔细检查的网站看得出显卡名改过，但看不出原来是哪张。') : t('网站看不出任何改动。这台电脑上的账号会显示同一张卡，屏幕和核数各不相同。'); })();
    const anon = field('prof-new-anon'), way = field('prof-new-exit');
    anon.onchange = () => { const { value } = way; way.innerHTML = exits(anon.checked); way.value = [...way.options].some(option => option.value === value) ? value : ''; };
    label.focus();
    let typed = false;
    id.addEventListener('input', () => { typed = true; });
    label.addEventListener('input', () => {
      const slug = label.value.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
      if (!typed) id.value = slug && !taken.has(slug) ? slug : 'account-' + n;
    });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const name = id.value.trim().toLowerCase(), exit = field('prof-new-exit').value;
      const fail = message => { const line = form.querySelector('#nw-err'); line.textContent = message; line.hidden = false; form.classList.remove('nw-busy'); };
      if (!/^[a-z0-9_-]{1,32}$/.test(name) || taken.has(name)) return fail(taken.has(name) ? t('这个标识已经有了，换一个。') : t('标识只能用小写字母、数字、短横线和下划线，最多 32 位。'));
      form.classList.add('nw-busy');
      try {
        // A name is all a profile needs (#114); what else was chosen is set on it next. A phone is one from its first moment: no account that is there becomes one, so what is set makes it.
        if (device.value !== 'phone') await ctx.api.post('/api/profiles', { name, engine: engine.value, ...(anon.checked ? { anonymous: true } : {}) });
        await ctx.api.patch('/api/profiles/' + encodeURIComponent(name), { label: label.value.trim() || name, color: field('prof-new-color').value.trim() || color,
          ...(device.value === 'phone' ? { engine: engine.value } : {}),
          ...(device.value === 'phone' ? { device: { form:'phone', model:field('prof-new-model').value } } : card.value ? { device: { gpu: card.value } } : {}),
          ...(exit === 'direct' ? { proxy: 'direct' } : exit ? { proxy: 'pool:' + exit } : {}) });
        ctx.toast(t('已创建账号 {0}', [name]));
        ctx.closeLayer(name);
      } catch (error) { fail(reasonOf(error)); }
    });
    return (await done).value;
  }

  /** Copy, group, restore, remove for good, export and import (#114). Each is one call of /api/profiles. */
  function lifecycleActions(ctx, state, load) {
    const { api, dialog } = ctx, complain = error => ctx.toast(reasonOf(error));
    const named = target => state().profiles.find(profile => profile.name === target.dataset.profile);
    const ask = async (title, label, value, list = []) => {
      const done = dialog({ title, body: `<form class="nw-form" id="nw-ask" autocomplete="off"><div class="prof-field"><label for="nw-ask-v">${esc(label)}</label>
        <input id="nw-ask-v" class="input" value="${esc(value)}"${list.length ? ' list="nw-ask-l"' : ''}>${list.length ? `<datalist id="nw-ask-l">${list.map(item => `<option value="${esc(item)}">`).join('')}</datalist>` : ''}</div>
        <p class="nw-err" id="nw-err" role="alert" hidden></p></form>`, actions: [{ label: t('取消'), value: false }, { label: t('确定'), submit: 'nw-ask', primary: true }] });
      const form = inDialog('#nw-ask'), input = form.querySelector('input');
      input.focus(); input.select();
      return new Promise(resolve => {
        form.addEventListener('submit', event => { event.preventDefault(); resolve({ value: input.value.trim(), form }); });
        done.then(() => resolve(undefined));
      });
    };
    const settle = async (answer, work, message) => {
      if (!answer) return;
      try { await work(answer.value); ctx.toast(message(answer.value)); ctx.closeLayer(true); await load(); }
      catch (error) { const line = answer.form.querySelector('#nw-err'); line.textContent = reasonOf(error); line.hidden = false; }
    };
    return {
      async duplicate(button) {
        const profile = named(button), taken = new Set(state().profiles.map(item => item.name));
        let n = 2; while (taken.has(`${profile.name}-${n}`)) n++;
        await settle(await ask(t('复制账号“{0}”', [profile.label || profile.name]), t('新账号的标识'), `${profile.name}-${n}`),
          to => api.post(`/api/profiles/${encodeURIComponent(profile.name)}/duplicate`, { to }), to => t('已复制为 {0}，登录状态没有复制', [to]));
      },
      async group(button) {
        const profile = named(button), groups = [...new Set(state().profiles.map(item => item.group).filter(Boolean))];
        await settle(await ask(t('“{0}”的分组', [profile.label || profile.name]), t('分组名称（留空：不分组）'), profile.group || '', groups),
          group => api.patch(`/api/profiles/${encodeURIComponent(profile.name)}`, { group }), group => group ? t('已放进分组 {0}', [group]) : t('已移出分组'));
      },
      async restore(name) {
        try { await api.post(`/api/profiles/trash/${encodeURIComponent(name)}/restore`, {}); ctx.toast(t('已恢复账号 {0}', [name])); await load(); } catch (error) { complain(error); }
      },
      async purge(name) {
        const { value } = await dialog({ title: t('彻底删除“{0}”？', [name]), body: `<p>${th('它的登录状态和浏览数据会从磁盘上删掉，不能恢复。')}</p>`, actions: [{ label: t('取消'), value: false }, { label: t('彻底删除'), value: true, danger: true }] });
        if (!value) return;
        try { const answer = await api.del(`/api/profiles/trash/${encodeURIComponent(name)}`); ctx.toast(answer.kept || (answer.removed ? t('已彻底删除 {0}', [name]) : t('{0} 的文件夹下次启动再删', [name]))); await load(); } catch (error) { complain(error); }
      },
      /** A group for several, or nothing when the person thinks better of it. */
      async groupFor(rows) {
        const groups = [...new Set(state().profiles.map(item => item.group).filter(Boolean))], same = rows.every(row => row.group === rows[0].group) ? rows[0].group || '' : '';
        const answer = await ask(t('{0} 个账号的分组', [rows.length]), t('分组名称（留空：不分组）'), same, groups);
        if (answer) ctx.closeLayer(true);
        return answer && { options: { group: answer.value } };
      },
      /** All accounts, or those of these names. */
      async export(names) {
        const doc = await api.get('/api/profiles/export' + (names ? '?profiles=' + names.map(encodeURIComponent).join(',') : '')), link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' }));
        link.download = `waymark-profiles-${new Date().toISOString().slice(0, 10)}.json`;
        link.click(); setTimeout(() => URL.revokeObjectURL(link.href), 1000);
        ctx.toast(t('已导出 {0} 个账号，不含密码', [doc.profiles.length]));
      },
      import() {
        const input = Object.assign(document.createElement('input'), { type: 'file', accept: 'application/json,.json' });
        input.onchange = async () => {
          try {
            const answer = await api.post('/api/profiles/import', JSON.parse(await input.files[0].text()));
            ctx.toast(t('新建 {0} 个，更新 {1} 个，{2} 个没变，{3} 个失败', [answer.created.length, answer.updated.length, answer.unchanged.length, answer.failed.length]));
            await load();
          } catch (error) { complain(error); }
        };
        input.click();
      }
    };
  }

  window.WaymarkList.findable.push({ route: 'network', icon: 'globe', daily: true, load: async ctx => {
    const [{ profiles = [] }, network] = await Promise.all([ctx.api.get('/api/settings'), ctx.api.get('/api/network').catch(() => ({}))]), routes = new Map((network.profiles || []).map(item => [item.profile, item]));
    return { kind: kindOf(ctx), rows: profiles.map(profile => ({ ...profile, id: profile.name, route: routes.get(profile.name), running: network.pool?.state === 'running', signIns: [], tasks: [] })) };
  } });

  /** What fits several accounts at once (console-bulk.js). One fixed exit is not among it: a second account behind it is refused. */
  function several(ctx, state, life, reload) {
    const many = (rows, one, more) => rows === 1 ? one : t(more, [rows]);
    /** What of the pool every one of them may have. */
    const poolOf = rows => X.poolFor(state(), rows.every(row => row.anonymous));
    const RESTORE = { id: 'restore', label: t('还原'), icon: 'history', done: n => t('还原了 {0} 个', [n]) };
    /** The list before anything goes: what is in use stands apart, and what would fail without them is named. */
    async function askTrash(rows) {
      const { items } = await ctx.api.post('/api/bulk', { kind: 'accounts', act: 'trash', look: true, items: rows.map(row => ({ id: row.name, name: labelOf(row) })) });
      const by = new Map(rows.map(row => [row.name, row])), free = items.filter(item => !item.reason), kept = items.filter(item => item.reason);
      const why = { 'open-tabs': t('还开着标签页'), working: t('AI 正在用'), busy: t('正在打开或修改'), declared: t('写在配置文件里，要到那里改'), gone: t('已经不在了') };
      const plans = free.flatMap(({ id }) => (by.get(id)?.plans || []).filter(plan => plan.enabled).map(plan => [plan.name, by.get(id)]));
      const line = (name, more = '', cls = '') => `<li><b translate="no">${esc(name)}</b>${more ? `<span class="${cls}">${esc(more)}</span>` : ''}</li>`;
      const { value } = await ctx.dialog({ wide: true, title: free.length ? t('把 {0} 个账号移到回收站？', [free.length]) : t('这些账号现在都不能移'),
        body: `${free.length ? `<p>${th('登录状态和浏览数据都留着，可以从回收站恢复。')}</p><ul class="bk-list">${free.map(({ name }) => line(name)).join('')}</ul>` : ''}
          ${plans.length ? `<h4 class="bk-h">${th('这些定时任务在用它们，之后会失败')}</h4><ul class="bk-list">${plans.map(([name, row]) => line(name, labelOf(row))).join('')}</ul>` : ''}
          ${kept.length ? `<h4 class="bk-h">${th('这些在用，不会动')}</h4><ul class="bk-list">${kept.map(({ name, reason, message }) => line(name, why[reason] || message || reason, 'warn')).join('')}</ul>` : ''}`,
        actions: [{ label: free.length ? t('取消') : t('知道了'), value: false }, ...(free.length ? [{ label: t('移到回收站'), value: true, danger: true }] : [])] });
      return value && free.length ? { rows: free.map(({ id }) => by.get(id)) } : undefined;
    }
    async function askExit(rows) {
      const { regions } = poolOf(rows);
      const option = (value, label, more = '') => `<button type="button" class="nw-opt" data-node="${esc(value)}"><span class="name">${esc(label)}</span>${more ? `<small>${esc(more)}</small>` : ''}</button>`;
      const done = ctx.dialog({ title: many(rows.length, t('1 个账号从哪里出去'), '{0} 个账号从哪里出去'), body: `<p>${th('每个账号各用一个还没人用的节点。AI 正在用的不会动；原来不走代理池的，开着的标签页会关掉。')}</p>
        <div class="nw-pick">${option('auto', t('自动选最快的'))}${regions.map(([code, count]) => option('region:' + code, placeName(code), t('{0} 个节点', [count]))).join('')}</div>`, actions: [{ label: t('取消'), value: undefined }] });
      inDialog('.nw-pick').addEventListener('click', event => { const chosen = event.target.closest('[data-node]'); if (chosen) ctx.closeLayer(chosen.dataset.node); });
      const { value } = await done;
      return value && { options: { node: value } };
    }
    return {
      kind: 'accounts', idOf: row => row.name, may: row => !row.isDefault, reload, others: [RESTORE],
      reason: ({ reason, message }) => reason && !['gone', 'working', 'busy', 'open-tabs'].includes(reason) ? X.refused({ reason, message }) : undefined,
      acts: rows => rows.length && rows.every(row => row.trash) ? [RESTORE] : [
        { id: 'group', label: t('放进分组'), icon: 'grid', ask: life.groupFor, done: n => t('{0} 个换了分组', [n]) },
        ...(state() && poolOf(rows).any ? [{ id: 'exit', label: t('换出口'), icon: 'globe', ask: askExit, done: n => t('{0} 个换了出口', [n]) }] : []),
        { id: 'export', label: t('导出'), icon: 'download', own: chosen => life.export(chosen.filter(row => !row.trash).map(row => row.name)) },
        { id: 'trash', label: t('移到回收站'), icon: 'trash', danger: true, ask: askTrash, done: n => t('{0} 个移到了回收站', [n]) }
      ]
    };
  }

  /** The list that is shown, or was last: one listener for all visits. */
  let synced;
  window.addEventListener('waymark-sync', () => synced?.());

  window.WaymarkAccounts = async ctx => {
    const { api } = ctx;
    let state;
    const life = lifecycleActions(ctx, () => state, () => load());
    const list = ctx.list(window.WaymarkList.create(ctx, { ...kindOf({ ...ctx, several: several(ctx, () => state, life, () => load()) }, () => state), run }));
    list.show();
    const load = X.follow(ctx, async active => {
      const quiet = (path, none) => api.get(path).catch(() => none);
      const [base, trash, sync, stored, plans, running] = await Promise.all([X.read(ctx, load), quiet('/api/profiles/trash'), quiet('/api/sync'), quiet('/api/sign-ins', {}), quiet('/api/schedules', {}), quiet('/api/tasks?status=working,waiting_human&limit=500', {})]);
      if (!active()) return undefined;
      const by = (items, name) => (items || []).filter(item => item.profile === name), routes = new Map(base.status.profiles.map(item => [item.profile, item]));
      state = { ...base, trash, sync };
      list.update([
        ...base.profiles.map(profile => ({ ...profile, id: profile.name, route: routes.get(profile.name), running: base.status.pool.state === 'running', lacks: X.lacks(base, profile, routes.get(profile.name)), sync: by(sync?.profiles, profile.name)[0], signIns: by(stored.accounts, profile.name), tasks: by(running.tasks, profile.name),
          plans: (plans.items || []).filter(plan => (plan.profile || (plan.module ? '' : 'default')) === profile.name) })),
        ...(trash?.trash || []).map(entry => ({ id: 'trash:' + entry.name, name: entry.name, trash: entry }))
      ]);
      return base.status;
    });
    list.reload = load;
    const complain = error => ctx.toast(reasonOf(error));
    const ACTIONS = {
      open: (row, button) => ctx.profileAction('profile-open', row.name, button), resume: row => ctx.profileAction('profile-resume', row.name), edit: row => ctx.profileAction('profile-edit', row.name),
      async exit(row) { if (await X.pick(ctx, state, row)) await load(); },
      async direct(row) {
        const done = await X.editDirect(ctx, { title: t('{0} 不走代理的网站', [labelOf(row)]), hosts: row.directHosts, note: t('一行一个。这个账号打开它们时直接连接，它们会看到这台电脑的真实 IP。对所有账号生效的写在“代理”页。改动后这个账号的浏览器会重新启动。'),
          save: (directHosts, sure) => api.patch('/api/profiles/' + encodeURIComponent(row.name) + sure, { directHosts }) });
        if (done) await load();
      },
      async sync(row) { if (await window.WaymarkSync.open(ctx, row)) await load(); },
      async ask(row, { dataset: { site, permission } }) { await api.del(`/api/profiles/${encodeURIComponent(row.name)}/site-permissions`, { site, permission }); await load(); },
      restore: row => life.restore(row.name), purge: row => life.purge(row.name),
      async new() { const name = await newAccount(ctx, state); if (!name) return; const from = location.hash; await load(); if (ctx.active()) list.arrive(name, from); },
      files(_row, button) { ctx.openMenu(button, [{ label: t('导入'), icon: 'download', run: () => life.import() }, { label: t('导出'), icon: 'external', run: () => life.export().catch(complain) }]); },
      more(row, button) {
        const act = name => () => ctx.profileAction(name, row.name), named = { dataset: { profile: row.name } }, plans = row.plans.map(({ name }) => name);
        ctx.openMenu(button, [
          /^pool:(auto|region:)/i.test(row.route?.route || '') ? { label: t('换一个节点'), icon: 'globe', run: () => api.post('/api/network', { action: 'rotate', profile: row.name }).then(answer => { ctx.toast(t('已换到 {0}', [cleanName(answer.exit.node)])); return load(); }).catch(complain) } : null,
          row.isDefault ? null : { label: t('不走代理的网站'), icon: 'globe', run: () => ACTIONS.direct(row).catch(complain) },
          { label: t('记忆'), icon: 'bookmark', run: () => window.WaymarkMemory(ctx, row).catch(complain) },
          state.sync ? { label: row.sync ? t('同步') : t('保持同步'), icon: 'monitor', run: () => ACTIONS.sync(row).catch(complain) } : null,
          { label: t('复制账号'), icon: 'copy', run: () => life.duplicate(named) }, row.isDefault ? null : { label: t('分组'), icon: 'grid', run: () => life.group(named) },
          row.legacyElectron || row.effectiveEngine === 'electron' ? { label: t('迁移到 Chrome'), icon: 'external', run: act('profile-migrate') } : null,
          { label: t('复制标识'), icon: 'copy', run: () => ctx.copy(row.name) },
          row.isDefault ? null : { label: t('移到回收站'), icon: 'trash', danger: true, run: row.openTabs ? () => ctx.toast(t('先关掉这个账号打开的标签页，再删除。')) : () => ctx.profileAction('profile-delete', row.name, undefined, plans.length ? t('这些定时任务在用它，之后会失败：{0}', [plans.join(', ')]) : '') }
        ].filter(Boolean));
      }
    };
    async function run(act, row, button) { try { await ACTIONS[act](row, button); } catch (error) { complain(error); } }
    synced = () => { if (ctx.active() && document.querySelector('#layer').hidden) load().catch(() => undefined); };
    await load();
  };
})();
