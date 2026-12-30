// The network rules (#388): which way the traffic of the proxy pool takes out of this computer. A road is the way to a
// node (over the VPN of this computer, around it, through another proxy first); which node an account has is its matter
// (console-accounts.js). It only asks /api/network, action `rules`, which an AI can ask too. Every change is sent at once
// and can be taken back; the server checks it, and what it refuses is said in the person's words (console-network.js).
(function () {
  'use strict';

  const { t, th } = window.WaymarkI18n;
  const { esc } = window.AgentLabels;
  const { patch } = window.WaymarkList;
  const X = window.WaymarkExits, { cleanName, reasonOf, inDialog } = X;
  const bytes = value => window.WaymarkStored.bytes(value);
  const UNITS = [['GB', 1024 ** 3], ['MB', 1024 ** 2]];
  const listOf = value => value === undefined ? [] : Array.isArray(value) ? value : [value];

  // ------------------------------------------------------------------------------------------------ words
  const PRESETS = {
    system: { name: () => t('跟随这台电脑'), about: () => t('和别的软件走同一条路。开着 VPN 就从 VPN 走。') },
    'no-vpn': { name: () => t('不用我的 VPN'), about: () => t('绕开 VPN 直接出去，一点它的流量都不用。只有经过 VPN 才连得上的节点会用不了。') },
    'save-vpn': { name: () => t('省着用 VPN'), about: () => t('先直接出去；连不上时，网页才改从 VPN 走。脚本下载从不走 VPN。') },
    through: { name: () => t('先经过一个代理'), about: () => t('所有流量先进你指定的代理端口，再到节点。') }
  };
  const PURPOSES = { browser: () => t('打开网页'), download: () => t('脚本下载') };
  const KINDS = { account: () => t('保留登录的账号'), anonymous: () => t('不保留登录的账号') };

  function hopText(hop) { return !hop ? '?' : hop.port ? `127.0.0.1:${hop.port}` : cleanName(hop.node); }
  /** A road in few words, as it stands in a rule. */
  function roadText(road, hops) {
    if (road === 'system') return t('跟随这台电脑');
    if (road === 'direct') return t('直接出去');
    if (road === 'block') return t('不让出去');
    if (road?.startsWith('interface:')) return t('网卡 {0}', [road.slice(10)]);
    return t('先经过 {0}', [hopText(hops[road?.slice(4)])]);
  }
  /** What a rule is about. A rule without conditions is about everything. */
  function whenText({ when = {} }, labels) {
    const sites = listOf(when.domainSuffix);
    return [when.profile ? labels.get(when.profile) || when.profile : KINDS[when.kind]?.(), PURPOSES[when.purpose]?.(), sites.length ? X.namesOf(sites, new Map(), 2) : '',
      when.virtual === undefined ? '' : when.virtual ? t('开着 VPN 时') : t('没开 VPN 时')].filter(Boolean).join(' · ') || t('所有流量');
  }
  const limitText = ({ bytesPerDay, then }) => then === 'next' ? t('每天 {0}，用完换下一条路', [bytes(bytesPerDay)]) : t('每天 {0}，用完就停', [bytes(bytesPerDay)]);

  /** Why a road does not answer (roadProbe.ts), as a person can act on it. */
  const WHY = { unreachable: () => t('从这条路连不到外面'), 'rule-hop': () => t('那个代理没有打开，或者端口不对'), 'rule-road': () => t('这台电脑上现在没有这个网卡') };

  // ------------------------------------------------------------------------------------------------ the page
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  /** What a preset would make of a rule, whatever the hop is called: which one is in use is told by what the rules do. */
  const kindOf = (road = 'system') => road.replace(/^via:.*/, 'via:');
  const bare = rules => rules.map(({ name: _name, enabled, underlay, fallback, ...rest }) => ({ ...rest, underlay: kindOf(underlay), fallback: listOf(fallback).map(kindOf), on: enabled !== false }));
  const presetOf = ({ rules, presets, underlay }) => presets.find(preset => same(bare(preset.rules), bare(rules)) && kindOf(preset.underlay) === kindOf(underlay))?.id;

  /** Who leaves through the pool, by the road each has when no rule says otherwise. Rules reach nobody else. */
  const inPool = status => status.profiles.filter(({ route }) => route.startsWith('pool:'));

  /** The road of an account before the pool has run, by the settings alone. */
  function plannedRoad({ status, underlay }, profile) {
    const road = status.profileUnderlays?.[profile] ?? underlay ?? 'system', { adapters = {} } = status;
    return { underlay: road, virtual: road === 'system' ? adapters.virtual : adapters.choices?.find(({ name }) => road === 'interface:' + name)?.virtual, firstHop: road.startsWith('via:') ? road.slice(4) : undefined };
  }
  /** What an account waits for: the adapter of its road, a node that answers, or nothing, since a rule keeps it in. */
  const HELD = { adapter: names => t('{0} 在等：它要走的网卡现在不在。', [names]), node: names => t('{0} 在等：从它走的路连不上节点。', [names]), rule: names => t('规则不让 {0} 出去。', [names]) };

  function nowHtml(ctx, state) {
    const { status, labels, hops } = state, { adapters = {} } = status, pooled = inPool(status), roadsOf = pooled.map(({ profile, path }) => path ?? plannedRoad(state, profile)).filter(({ held }) => held !== 'rule'), over = roadsOf.filter(({ virtual }) => virtual), hop = roadsOf.some(({ firstHop }) => firstHop), computer = adapters.system
      ? adapters.virtual ? t('这台电脑开着 VPN（{0}），别的软件都从它走。', [adapters.system]) : t('这台电脑没有开 VPN，从 {0} 直接上网。', [adapters.system])
      : t('看不出这台电脑现在从哪个网卡上网。');
    const own = !pooled.length ? t('现在没有账号走代理池，所以规则还没有可管的流量。')
      : over.length && over.length === roadsOf.length ? t('Waymark 的代理池现在也从 VPN 走，会用掉它的流量。')
      // A first hop is another program, often the VPN's own: what it does with the traffic cannot be seen from here.
      : over.length && hop ? t('Waymark 的代理池里，{0} 个账号从 VPN 走。', [over.length])
      : hop ? t('Waymark 的代理池先经过你指定的代理。它走不走 VPN，由那个软件决定。')
      : !over.length ? adapters.virtual && roadsOf.length ? t('Waymark 的代理池绕开了 VPN，不用它的流量。') : '' : t('Waymark 的代理池里，{0} 个账号从 VPN 走，{1} 个绕开了它。', [over.length, roadsOf.length - over.length]);
    const warn = over.length > 0, spent = new Map();
    // Several rules may use one road; what a person pays for is the road.
    for (const { road, adapter, virtual, up, down } of status.traffic?.roads || []) {
      const via = road.startsWith('via:'), name = virtual && !via ? t('从 VPN（{0}）', [adapter ?? '?']) : adapter && !via ? t('直接从 {0}', [adapter]) : roadText(road, hops);
      spent.set(name, { virtual, sum: (spent.get(name)?.sum ?? 0) + up + down });
    }
    const roads = [...spent].filter(([, { sum }]) => sum > 0).sort(([, a], [, b]) => b.sum - a.sum), most = roads[0]?.[1].sum;
    const used = roads.map(([name, { virtual, sum }]) => `<li><span>${esc(name)}</span><i aria-hidden="true"><b class="${virtual ? 'warn' : ''}" style="width:${Math.max(2, Math.round(sum / most * 100))}%"></b></i><strong>${esc(bytes(sum))}</strong></li>`).join('');
    const strays = Object.keys(HELD).flatMap(why => { const held = pooled.filter(({ path }) => path?.waiting && (path.held ?? 'node') === why); return held.length ? [HELD[why](X.namesOf(held.map(({ profile }) => profile), labels))] : []; });
    return `<section class="card nr-now"><p class="${warn ? 'warn' : ''}">${ctx.ic(warn ? 'alert' : 'globe')}<span>${esc(computer)}${own ? ` <b>${esc(own)}</b>` : ''}${!pooled.length ? ` <a href="#/network">${th('去给账号选出口')}</a>` : ''}</span></p>
      ${strays.map(said => `<p class="warn">${ctx.ic('alert')}<span>${esc(said)}</span></p>`).join('')}
      ${used ? `<h2>${th('今天的流量')}</h2><ul class="nr-used">${used}</ul>` : status.traffic ? `<p class="sub">${th('今天代理池还没有流量。')}</p>` : ''}
      ${status.meterError ? `<p class="warn">${ctx.ic('alert')}<span>${th('流量记录读不出来或存不下，今天的数字和每天的上限可能算少了。')}</span></p>` : ''}</section>`;
  }

  function presetsHtml(state) {
    const now = presetOf(state);
    return `<section><h2 class="sec">${th('怎么走')}</h2><div class="nr-presets" role="radiogroup" aria-label="${th('怎么走')}">${state.presets.filter(({ id }) => PRESETS[id]).map(({ id }) => `<button type="button" role="radio" class="preset-card${id === now ? ' on' : ''}" aria-checked="${id === now}" data-do="preset" data-id="${esc(id)}" data-f="preset-${esc(id)}"><b>${esc(PRESETS[id].name())}</b><span>${esc(PRESETS[id].about())}</span></button>`).join('')}</div></section>`;
  }

  function ruleHtml(ctx, state, rule, i) {
    const { hops, labels, status } = state, on = rule.enabled !== false, spent = rule.limit && status.traffic ? status.traffic.roads.find(({ rule: of, limit }) => of === i + 1 && limit)?.limit.used ?? 0 : undefined;
    const step = (word, value, kind = '') => `<span class="nr-step${kind}"><small>${esc(word)}</small>${esc(value)}</span>`, next = ctx.ic('arrow');
    const flow = [step(t('当'), whenText(rule, labels)), step(t('走'), roadText(rule.underlay, hops), ' road'), ...listOf(rule.fallback).map(road => step(t('不通就'), roadText(road, hops)))].join(next);
    return `<li class="${on ? '' : 'off'}"><span class="nr-no" aria-hidden="true">${i + 1}</span>
      <button type="button" class="nr-body" data-do="edit" data-i="${i}" data-f="edit-${i}" aria-label="${esc(t('编辑第 {0} 条规则', [i + 1]))}">${rule.name ? `<b>${esc(rule.name)}</b>` : ''}<span class="nr-flow">${flow}</span>${rule.limit ? `<span class="sub">${esc(limitText(rule.limit))}${spent === undefined ? '' : ` · ${esc(t('今天用了 {0}', [bytes(spent)]))}`}</span>` : ''}</button>
      <label class="switch"><input type="checkbox" data-switch="${i}" data-f="switch-${i}" aria-label="${esc(t('用第 {0} 条规则', [i + 1]))}"${on ? ' checked' : ''}><span></span></label>
      <button type="button" class="icon-btn" data-do="more" data-i="${i}" data-f="more-${i}" aria-haspopup="menu" aria-label="${th('更多操作')}">${ctx.ic('more')}</button></li>`;
  }
  function rulesHtml(ctx, state) {
    const { rules, labels, status, underlay = 'system' } = state, apart = Object.entries(status.profileUnderlays ?? {});
    return `<section><h2 class="sec">${th('规则')}<button type="button" class="btn sm nr-add" data-do="add" data-f="add">${ctx.ic('plus')}${th('加一条')}</button></h2>
      <p class="nr-how">${th('从上往下看，第一条符合的算数。它们只管走代理池的账号；直连和跟随系统代理的账号、这台电脑上别的软件都不受影响。')}</p>
      <ol class="card nr-rules">${rules.map((rule, i) => ruleHtml(ctx, state, rule, i)).join('')}
        ${apart.map(([name, road]) => `<li class="rest"><span class="nr-no" aria-hidden="true">·</span><span class="nr-body"><b>${esc(labels.get(name) || name)}</b><span class="sub">${esc(roadText(road, state.hops))}</span></span><button type="button" class="icon-btn" data-do="apart" data-profile="${esc(name)}" data-f="apart-${esc(name)}" aria-label="${esc(t('不再给 {0} 单独一条路', [labels.get(name) || name]))}">${ctx.ic('x')}</button></li>`).join('')}
        <li class="rest"><span class="nr-no" aria-hidden="true">·</span><label class="nr-body" for="nr-rest"><b>${rules.length || apart.length ? th('其余的流量') : th('所有流量')}</b></label><select class="select" id="nr-rest" data-f="rest">${roadOptions(state, underlay, ['system', 'direct'])}</select></li></ol></section>`;
  }
  const tryHtml = (ctx, { labels, status }) => `<section><h2 class="sec">${th('试一个网址')}</h2><form class="card nr-try" id="nr-try"><p class="nr-how">${th('看一个网址会用哪条规则、从哪里出去。不会真的打开它。')}</p>
      <div class="nr-fields"><label class="wide"><span>${th('网址')}</span><input class="input" name="url" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="https://www.example.com/" data-f="url"></label>
      <label><span>${th('哪个账号')}</span><select class="select" name="profile" data-f="who">${status.profiles.map(({ profile, route }) => [profile, route]).sort(([, a], [, b]) => b.startsWith('pool:') - a.startsWith('pool:')).map(([name]) => `<option value="${esc(name)}">${esc(labels.get(name) || name)}</option>`).join('')}</select></label>
      <label><span>${th('用来')}</span><select class="select" name="purpose" data-f="what"><option value="browser">${th('打开网页')}</option><option value="download">${th('用脚本下载')}</option></select></label></div>
      <div class="nr-acts"><button class="btn primary" data-f="look">${th('看看怎么走')}</button><button type="button" class="btn" data-do="check" data-f="check">${th('检查每条路通不通')}</button></div>
      <div id="nr-said" role="status"></div></form></section>`;

  /** What the server says about an address, as a person would tell it. */
  function saidHtml(ctx, { status, labels, hops, rules }, { url, profile, purpose }, { outside, rule, path, next = [], limited }) {
    const who = labels.get(profile) || profile, ownLine = status.profiles.find(one => one.profile === profile)?.route === 'pool:none';
    if (outside) return `<p>${ctx.ic('info')}<span>${esc(outside === 'direct-host' ? t('这个网站在“不走代理的网站”里，所有账号都直接连它，规则管不到。') : t('{0} 没有走代理池，规则管不到它。', [who]))} <a href="${outside === 'direct-host' ? '#/proxies' : `#/network?open=${encodeURIComponent(profile)}`}">${th('去改')}</a></span></p>`;
    const stop = word => `<span class="nr-step">${word}</span>`, by = rule === undefined ? t('没有规则符合，按“其余的流量”走。') : t('用第 {0} 条规则：{1}', [rule, rules[rule - 1]?.name || whenText(rules[rule - 1] ?? {}, labels)]);
    const way = path.underlay === 'block' ? [] : [path.adapter ? `<small>${path.virtual ? 'VPN' : th('网卡')}</small>${esc(path.adapter)}` : '', path.firstHop ? `<small>${th('先经过')}</small>${esc(hopText(hops[path.firstHop]) === '?' ? path.firstHop : hopText(hops[path.firstHop]))}` : '', path.node ? `<small>${th('节点')}</small>${esc(cleanName(path.node))}` : ownLine ? '' : `<small>${th('节点')}</small>${th('用时再选')}`, `<small>${th('网站')}</small>${esc(new URL(url).hostname)}`].filter(Boolean);
    return `<p>${ctx.ic('check')}<span>${esc(by)}</span></p>${way.length ? `<div class="nr-flow">${[`<small>${th('账号')}</small>${esc(who)}`, ...way].map(stop).join(ctx.ic('arrow'))}</div>` : `<p>${ctx.ic('stop')}<span>${esc(purpose === 'download' ? t('规则不让它下载。') : t('规则不让它出去。'))}</span></p>`}
      ${next.length ? `<p class="sub">${esc(t('不通就：{0}', [next.map(road => roadText(road, hops)).join(t('、'))]))}</p>` : ''}${limited ? `<p class="sub">${esc(t('今天用了 {0}，上限 {1}', [bytes(limited.used), bytes(limited.bytesPerDay)]))}</p>` : ''}`;
  }

  // ------------------------------------------------------------------------------------------------ one rule
  const option = (value, label, chosen) => `<option value="${esc(value)}"${value === chosen ? ' selected' : ''}>${esc(label)}</option>`;
  /** The roads one can choose. `only` leaves out what needs to be typed; what is set and not among them is kept, as a card that is unplugged comes back. */
  function roadOptions({ hops, status, nodes }, chosen, only) {
    const cards = (status.adapters?.choices ?? []).map(({ name }) => 'interface:' + name), via = Object.keys(hops).map(name => 'via:' + name);
    const known = [...(only ?? ['system', 'direct', 'block']), ...cards, ...via], own = nodes.some(node => !node.publicList);
    return [...known, ...(chosen && !known.includes(chosen) && !chosen.startsWith('new-') ? [chosen] : [])].map(road => option(road, road === 'direct' ? t('直接出去，绕开 VPN') : roadText(road, hops), chosen)).join('')
      + (only ? '' : option('new-port', t('先经过这台电脑上的一个代理端口…'), chosen) + (own ? option('new-node', t('先经过我的一个节点…'), chosen) : ''));
  }
  const portHtml = () => `<div class="nr-new"><label><span>${th('端口')}</span><input class="input" type="number" min="1" max="65535" inputmode="numeric" data-port placeholder="7890"></label><label><span>${th('类型')}</span><select class="select" data-type><option value="http">${th('HTTP 或混合')}</option><option value="socks5">SOCKS5</option></select></label></div>`;
  const nodeHtml = nodes => `<div class="nr-new"><label class="wide"><span>${th('节点')}</span><select class="select" data-node>${nodes.filter(node => !node.publicList).map(node => option(node.name, cleanName(node.name))).join('')}</select></label></div>`;

  /** The name of a site, however it was pasted: with https://, a path, a port or a star before it. */
  const siteIn = text => text.trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/^\*?\.+/, '').replace(/[/:?#].*$/, '');

  /** Reads a chosen road, and gives a proxy that was typed in its name. */
  function roadIn(select, hops) {
    const box = select.closest('.nr-road');
    if (select.value === 'new-port') {
      const port = Number(box.querySelector('[data-port]').value), type = box.querySelector('[data-type]').value;
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(t('请填代理的端口，1 到 65535。'));
      const name = Object.keys(hops).find(key => hops[key].port === port && hops[key].type === type) ?? `${type}-${port}`;
      hops[name] = { type, port };
      return 'via:' + name;
    }
    if (select.value === 'new-node') {
      const node = box.querySelector('[data-node]').value;
      let name = Object.keys(hops).find(key => hops[key].node === node), i = 1;
      if (!name) { while (hops['node-' + i]) i++; name = 'node-' + i; }
      hops[name] = { node };
      return 'via:' + name;
    }
    return select.value;
  }

  /** The proxies that a rule, an account of its own or the rest still names. One that nobody names any more is not kept. */
  function usedHops(rules, hops, underlay, apart = {}) {
    const named = new Set([underlay, ...Object.values(apart), ...rules.flatMap(({ underlay: road, fallback }) => [road, ...listOf(fallback)])].filter(road => road?.startsWith('via:')).map(road => road.slice(4)));
    return Object.fromEntries(Object.entries(hops).filter(([name]) => named.has(name)));
  }

  /** The form of a rule. `save({ rule, hops })` refuses by throwing, and the form stays with all that was typed. */
  async function editRule(ctx, state, rule, save) {
    const { when = {}, limit } = rule ?? {}, { status, labels } = state, sites = listOf(when.domainSuffix), unit = limit && limit.bytesPerDay < UNITS[0][1] ? 'MB' : 'GB';
    const who = [['', t('所有账号')], ...Object.entries(KINDS).map(([kind, say]) => ['kind:' + kind, say()]), ...inPool(status).map(({ profile }) => ['of:' + profile, labels.get(profile) || profile])];
    const whose = when.profile ? 'of:' + when.profile : when.kind ? 'kind:' + when.kind : '';
    if (when.profile && !who.some(([value]) => value === whose)) who.push([whose, labels.get(when.profile) || when.profile]);
    const roadRow = (road, i) => `<div class="nr-road"><label><span>${i ? th('不通就') : th('走')}</span><select class="select" data-road data-f="road-${i}">${i ? option('', t('停下来等'), road ?? '') : ''}${roadOptions(state, road)}</select></label></div>`;
    const done = ctx.dialog({ title: rule ? t('编辑规则') : t('加一条规则'), wide: true, body: `<form class="nr-form" id="nr-form">
      <fieldset><legend>${th('什么流量')}</legend><div class="nr-fields">
        <label><span>${th('账号')}</span><select class="select" name="who">${who.map(([value, label]) => option(value, label, whose)).join('')}</select></label>
        <label><span>${th('用来')}</span><select class="select" name="purpose">${option('', t('网页和下载'), when.purpose ?? '')}${option('browser', t('只有网页'), when.purpose)}${option('download', t('只有脚本下载'), when.purpose)}</select></label>
        <label><span>VPN</span><select class="select" name="virtual">${option('', t('开没开都算'), when.virtual === undefined ? '' : null)}${option('yes', t('开着 VPN 时'), when.virtual === true ? 'yes' : null)}${option('no', t('没开 VPN 时'), when.virtual === false ? 'no' : null)}</select></label>
        <label class="wide"><span>${th('网站')}</span><textarea class="input" name="sites" rows="2" spellcheck="false" autocapitalize="off" placeholder="example.com">${esc(sites.join('\n'))}</textarea><small>${th('一行一个，包括它的子网站。留空就是所有网站。')}</small></label></div>
        <small>${th('网页里点的下载和网页走同一条连接，算网页。脚本下载是指用 waymark network proxy 拿到地址的程序。')}</small></fieldset>
      <fieldset><legend>${th('走哪条路')}</legend><div id="nr-roads">${[rule?.underlay ?? 'direct', ...listOf(rule?.fallback), undefined].map(roadRow).join('')}</div></fieldset>
      <fieldset><legend>${th('每天最多用多少')}</legend><div class="nr-fields"><label><span>${th('流量')}</span><span class="nr-size"><input class="input" type="number" min="0" step="any" inputmode="decimal" name="most" value="${limit ? esc(Math.round(limit.bytesPerDay / UNITS.find(([name]) => name === unit)[1] * 100) / 100) : ''}" placeholder="${th('不限')}"><select class="select" name="unit" aria-label="${th('单位')}">${UNITS.map(([name]) => option(name, name, unit)).join('')}</select></span></label>
        <label><span>${th('用完以后')}</span><select class="select" name="then">${option('stop', t('停到第二天'), limit?.then)}${option('next', t('换下一条路'), limit?.then)}</select></label></div></fieldset>
      <label class="nr-name"><span>${th('名字（可以不填）')}</span><input class="input" name="name" maxlength="80" value="${esc(rule?.name ?? '')}"></label>
      <p class="nw-err" id="nw-err" role="alert" hidden></p></form>`, actions: [{ label: t('取消'), value: false }, { label: t('保存'), submit: 'nr-form', primary: true }] });
    const form = inDialog('#nr-form'), roads = form.querySelector('#nr-roads'), all = () => [...roads.querySelectorAll('[data-road]')];
    /** One empty place after the last road, and none after a road that has no other behind it. */
    function arrange() {
      const chosen = all();
      const end = chosen.findIndex((select, i) => i ? !select.value : select.value === 'block');
      if (end >= 0) for (const select of chosen.slice(end + 1)) select.closest('.nr-road').remove();
      const last = all().at(-1);
      if (last.value && last.value !== 'block') roads.insertAdjacentHTML('beforeend', roadRow(undefined, all().length));
      const next = form.elements.then.querySelector('[value=next]');
      next.disabled = all().filter(select => select.value).length < 2;
      if (next.disabled) form.elements.then.value = 'stop';
    }
    arrange();
    roads.addEventListener('change', event => {
      const select = event.target.closest('[data-road]');
      if (!select) return;
      const box = select.closest('.nr-road');
      box.querySelector('.nr-new')?.remove();
      if (select.value.startsWith('new-')) { box.insertAdjacentHTML('beforeend', select.value === 'new-port' ? portHtml() : nodeHtml(state.nodes)); box.querySelector('.nr-new :is(input,select)').focus(); }
      arrange();
    });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      // The button is outside the form and stays alive while the form waits.
      if (form.classList.contains('nw-busy')) return;
      const line = form.querySelector('#nw-err'), fields = form.elements;
      line.hidden = true;
      try {
        const hops = { ...state.hops }, [underlay, ...fallback] = all().filter(select => select.value).map(select => roadIn(select, hops)), most = Number(fields.most.value) * UNITS.find(([name]) => name === fields.unit.value)[1];
        const suffixes = [...new Set(fields.sites.value.split(/[\s,，;；]+/).map(siteIn).filter(Boolean))], [, key, value] = /^(kind|of):(.+)$/.exec(fields.who.value) ?? [];
        const conditions = { ...(key ? { [key === 'of' ? 'profile' : 'kind']: value } : {}), ...(fields.purpose.value ? { purpose: fields.purpose.value } : {}), ...(suffixes.length ? { domainSuffix: suffixes } : {}), ...(fields.virtual.value ? { virtual: fields.virtual.value === 'yes' } : {}) };
        form.classList.add('nw-busy');
        await save({ hops, rule: { ...(fields.name.value.trim() ? { name: fields.name.value.trim() } : {}), ...(rule?.enabled === false ? { enabled: false } : {}), ...(Object.keys(conditions).length ? { when: conditions } : {}), underlay, ...(fallback.length ? { fallback } : {}), ...(most > 0 ? { limit: { bytesPerDay: Math.round(most), then: fields.then.value } } : {}) } });
        ctx.closeLayer(true);
      } catch (error) { form.classList.remove('nw-busy'); line.textContent = reasonOf(error); line.hidden = false; line.scrollIntoView({ block: 'nearest' }); }
    });
    return (await done).value === true;
  }

  /** The proxy that everything goes through first. `save(hop)` refuses by throwing. */
  async function askHop(ctx, state, save) {
    const own = state.nodes.some(node => !node.publicList), done = ctx.dialog({ title: PRESETS.through.name(), body: `<form class="nr-form" id="nr-hop"><p class="nr-how">${th('比如你的 VPN 软件在这台电脑上开的端口。Clash 一般是 7890。')}</p>
      <div class="nr-road"><label><span>${th('先经过')}</span><select class="select" data-road>${option('new-port', t('这台电脑上的一个代理端口'))}${own ? option('new-node', t('我的一个节点')) : ''}</select></label>${portHtml()}</div>
      <p class="nw-err" id="nw-err" role="alert" hidden></p></form>`, actions: [{ label: t('取消'), value: false }, { label: t('保存'), submit: 'nr-hop', primary: true }] });
    const form = inDialog('#nr-hop'), select = form.querySelector('[data-road]'), line = form.querySelector('#nw-err');
    select.addEventListener('change', () => { form.querySelector('.nr-new').outerHTML = select.value === 'new-port' ? portHtml() : nodeHtml(state.nodes); });
    form.querySelector('[data-port]').focus();
    form.addEventListener('submit', async event => {
      event.preventDefault();
      line.hidden = true;
      try { const hops = {}, name = roadIn(select, hops).slice(4); form.classList.add('nw-busy'); await save(hops[name]); ctx.closeLayer(true); }
      catch (error) { form.classList.remove('nw-busy'); line.textContent = reasonOf(error); line.hidden = false; }
    });
    return (await done).value === true;
  }

  // ------------------------------------------------------------------------------------------------ the view
  window.WaymarkRules = async ctx => {
    const ask = body => ctx.api.post('/api/network', { action: 'rules', ...body });
    if (!ctx.paint(`<h1 class="page">${th('网络规则')}</h1><p class="lede">${th('代理池的流量从哪条路离开这台电脑。只管 Waymark 自己，不改这台电脑的网络设置，也不影响别的软件。')}</p><div class="nr"><div class="skeleton" data-key="wait"></div></div>`)) return;
    const root = document.querySelector('.nr');
    let state;
    const load = X.follow(ctx, async active => {
      const [read, rules] = await Promise.all([X.read(ctx), ask({ op: 'get' })]);
      if (!active()) return undefined;
      state = { ...read, hops: {}, ...rules };
      draw();
      return read.status;
    });
    const draw = () => patch(root, [{ key: 'now', html: nowHtml(ctx, state) }, { key: 'presets', html: presetsHtml(state) }, { key: 'rules', html: rulesHtml(ctx, state) }, { key: 'try', html: tryHtml(ctx, state) }]);

    /** Sends all of it at once: rules and the road of the rest change together or not at all. */
    async function save(change, quiet) {
      const before = { rules: state.rules, hops: state.hops, underlay: state.underlay ?? 'system' }, next = { ...before, ...change };
      next.hops = usedHops(next.rules, { ...before.hops, ...next.hops }, next.underlay, state.status.profileUnderlays);
      await ask({ op: 'set', ...next });
      await load();
      if (!quiet) ctx.toast(t('已保存'), { label: t('撤销'), run: () => save(before, true).catch(failed) });
    }
    const failed = error => { ctx.toast(reasonOf(error)); draw(); };
    const swap = (i, rule) => state.rules.map((old, at) => at === i ? rule : old);
    const moved = (i, by) => { const rules = [...state.rules], [rule] = rules.splice(i, 1); rules.splice(i + by, 0, rule); return rules; };

    const ACTIONS = {
      add: () => editRule(ctx, state, undefined, ({ rule, hops }) => save({ rules: [...state.rules, rule], hops })),
      edit: ({ i }) => editRule(ctx, state, state.rules[i], ({ rule, hops }) => save({ rules: swap(Number(i), rule), hops })),
      more({ i }, button) {
        const at = Number(i);
        ctx.openMenu(button, [{ label: t('编辑'), run: () => press('edit', { i }) }, ...(at ? [{ label: t('上移'), run: () => save({ rules: moved(at, -1) }).catch(failed) }] : []), ...(at < state.rules.length - 1 ? [{ label: t('下移'), run: () => save({ rules: moved(at, 1) }).catch(failed) }] : []),
          { label: t('删除'), danger: true, run: () => save({ rules: state.rules.filter((_, index) => index !== at) }).catch(failed) }]);
      },
      async apart({ profile }) { await ctx.api.post('/api/network', { action: 'settings', profile, underlay: null }); await load(); },
      async preset({ id }) {
        const preset = state.presets.find(one => one.id === id);
        if (presetOf(state) === id && !preset.needs) return;
        // Rules somebody has made themselves are not lost by a press on a card.
        if (state.rules.length && !presetOf(state)) {
          const { value } = await ctx.dialog({ title: t('换成“{0}”？', [PRESETS[id].name()]), body: `<p>${esc(t('你现在有 {0} 条规则，换了以后它们会被替换。刚换完可以撤销。', [state.rules.length]))}</p>`, actions: [{ label: t('取消'), value: false }, { label: t('替换'), value: true, primary: true }] });
          if (!value) return;
        }
        const change = { rules: preset.rules, hops: {}, underlay: preset.underlay ?? 'system' }, apart = Object.values(state.status.profileUnderlays ?? {});
        if (preset.needs === 'hop') await askHop(ctx, state, hop => {
          // An account with a road of its own keeps the proxy it was given, so the new one takes a name that is free.
          let name = 'first';
          for (let i = 2; apart.includes('via:' + name) && !same(state.hops[name], hop); i++) name = 'first-' + i;
          const named = road => road === 'via:first' ? 'via:' + name : road;
          return save({ hops: { [name]: hop }, underlay: named(change.underlay), rules: change.rules.map(rule => ({ ...rule, underlay: named(rule.underlay), ...(rule.fallback ? { fallback: listOf(rule.fallback).map(named) } : {}) })) });
        });
        else await save(change);
      },
      async check(_data, button) {
        const said = root.querySelector('#nr-said'), html = button.innerHTML;
        button.disabled = true;
        button.classList.add('spinning');
        button.innerHTML = `${ctx.ic('spin')}${th('检查中…')}`;
        try {
          const { roads } = await ask({ op: 'test', rules: state.rules, hops: state.hops });
          said.innerHTML = `<ul class="nr-roads">${roads.filter(({ road }) => road !== 'block').map(({ road, adapter, ok, ms, why }) => `<li>${ctx.ic(ok ? 'check' : 'x')}<span><b>${esc(roadText(road, state.hops))}</b>${adapter && !road.startsWith('interface:') ? ` <span class="sub">${esc(adapter)}</span>` : ''}${ok ? '' : ` <span class="bad">${esc(WHY[why] ? t('不通：{0}', [WHY[why]()]) : t('不通'))}</span>`}</span>${ok && ms !== undefined ? `<span class="nw-ms">${esc(ms)} ms</span>` : ''}</li>`).join('')}</ul>`;
        } finally { button.disabled = false; button.classList.remove('spinning'); button.innerHTML = html; }
      }
    };
    async function press(name, data, button) { try { await ACTIONS[name](data, button); } catch (error) { failed(error); } }
    root.addEventListener('click', event => { const button = event.target.closest('[data-do]'); if (button) void press(button.dataset.do, button.dataset, button); });
    root.addEventListener('change', event => {
      const { target } = event, at = target.dataset.switch;
      if (at !== undefined) { const { enabled: _enabled, ...rule } = state.rules[at]; save({ rules: swap(Number(at), target.checked ? rule : { ...rule, enabled: false }) }, true).catch(failed); }
      else if (target.id === 'nr-rest') save({ underlay: target.value }).catch(failed);
    });
    root.addEventListener('submit', event => {
      event.preventDefault();
      const { url, profile, purpose } = Object.fromEntries(new FormData(event.target)), said = root.querySelector('#nr-said');
      if (!url.trim()) { event.target.elements.url.focus(); return; }
      const asked = { url: /^[a-z]+:\/\//i.test(url.trim()) ? url.trim() : 'https://' + url.trim(), profile, purpose };
      ask({ op: 'explain', ...asked }).then(answer => { said.innerHTML = saidHtml(ctx, state, asked, answer); }, error => { said.innerHTML = `<p class="nw-err">${esc(reasonOf(error))}</p>`; });
    });
    await load();
  };
})();
