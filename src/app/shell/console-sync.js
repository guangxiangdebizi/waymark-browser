// Accounts kept in sync between a person's own computers (#123): one line on the account, one window for everything a
// person decides about it, and a card in the settings that shows where they are kept. All of it is GET /api/sync and
// POST /api/sync/<account>/<verb>; the command line does the same with `waymark sync`.
(function () {
  'use strict';

  const { locale, t, th } = window.WaymarkI18n;
  const { esc } = window.AgentLabels;
  const MIN_PASSPHRASE = 12;
  const inDialog = selector => document.querySelector('#layer ' + selector);
  const at = iso => {
    const date = new Date(iso), day = date.toDateString() === new Date().toDateString() ? {} : { month: 'short', day: 'numeric' };
    return window.WaymarkI18n.at(date, { ...day, hour: '2-digit', minute: '2-digit', hour12: false });
  };
  const size = count => count >= 1048576 ? `${(count / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(count / 1024))} KB`;

  const labelOf = profile => profile.isDefault ? t('默认账号') : profile.label || profile.name;

  const CAUSES = { 'sign-in': () => t('存放的地方不接受这个用户名或密码'), full: () => t('存放的地方已经满了') };
  /** How an account stands, for somebody who does not know what a lease is. `state` comes from src/sync/status.ts. */
  const WORDS = {
    synced: s => s.at ? t('已同步，最近一次改动在 {0}', [at(s.at)]) : t('已同步'), waiting: () => t('等待第一次上传'), sending: () => t('正在上传…'),
    open: () => t('正在这台电脑上用，关掉浏览器后自动上传'), overlap: s => t('这里和 {0} 同时开着，请先关掉一边', [s.computer]),
    'in-use': s => t('{0} 正在用，从 {1} 开始', [s.computer, at(s.since)]), unsent: () => t('这台电脑上的改动还没传出去，会自动重试'),
    newer: s => t('{0} 上有更新的内容，打开时自动取来', [s.computer]), arriving: () => t('更新的内容还在传到这台电脑的路上'),
    conflict: () => t('有两份内容，请选一份'), review: () => t('上次浏览器意外退出，请确认留哪一份'),
    'review-there': s => t('{0} 上的浏览器意外退出，那边还没处理', [s.computer]), ask: s => t('{0} 上有更新的内容，要你先同意', [s.computer]),
    offline: s => (CAUSES[s.cause] || (() => t('现在连不上存放的地方')))(), problem: () => t('同步出错')
  };
  const TONE = { conflict: 'warn', review: 'warn', 'review-there': 'warn', ask: 'warn', overlap: 'warn', offline: 'warn', problem: 'warn', 'in-use': 'busy' };
  const words = status => (WORDS[status.state] || WORDS.problem)(status);

  const REASONS = {
    'other-system': d => t('它来自 {0}，那是一台 {1} 电脑。同一个账号换到另一种系统上，网站可能会发现。', [d.from, d.system]),
    'own-device': d => t('这个账号用的是电脑本身的设备信息，所以网站会把 {0} 和这台电脑看成两台设备。', [d.from]),
    proxy: d => t('它在 {0} 上走那台电脑自己的代理，这台电脑没有这个代理。可以先给它选一个出口；直接同意的话，网站会看到这台电脑的地址。', [d.from]),
    'older-browser': d => t('它是 {0} 版浏览器写下的，这台电脑上是 {1} 版，可能读不出来。最好先更新浏览器。', [d.theirs, d.here])
  };
  const REFUSED = {
    'sync-passphrase': () => t('口令打不开这里已有的内容。请填另一台电脑上设的那个口令。'), 'sync-folder': () => t('这个文件夹用不了。请填一个已经存在、几台电脑都能看到的文件夹的完整路径。'),
    'sync-secrets': () => t('这台电脑的加密存储现在不能用，口令没地方安全存放，所以没有开启。'), 'sync-engine': () => t('只有用 Chrome、Edge 或 Chromium 的账号能同步。请先在“编辑”里换浏览器引擎。'),
    'sync-anonymous': () => t('这个账号关掉就清空，没有可以同步的内容。'), 'sync-address': () => t('地址不对。要用 https:// 开头的地址；自己内网里的可以用 http://。'), 'sync-s3': () => t('请填好存储桶、访问密钥 ID 和密钥。')
  };
  const reasonOf = error => error.code === 'PROFILE_BUSY' ? t('这个账号还开着。先关掉它的标签页再试。') : error.code === 'SYNC_OFFLINE' ? CAUSES[error.reason]?.() || t('现在连不上存放的地方，没有改动。') : REFUSED[error.reason]?.() || error.message;

  /** The line under an account's name. Nothing where sync is off. */
  function line(status) {
    if (!status) return '';
    const tone = TONE[status.state] || '';
    return `<span class="sy-line ${tone}"><i aria-hidden="true"></i><span>${esc(words(status))}</span></span>`;
  }

  const url = (name, verb) => `/api/sync/${encodeURIComponent(name)}/${verb}`;
  /** Runs one request for a form in the dialog; what went wrong is said there and the form stays filled in. */
  async function send(ctx, box, work) {
    box.classList.add('nw-busy');
    try { const answer = await work(); ctx.closeLayer(true); return answer; }
    catch (error) {
      box.classList.remove('nw-busy');
      const text = inDialog('#sy-err');
      if (text) { text.textContent = reasonOf(error); text.hidden = false; text.scrollIntoView({ block: 'nearest' }); }
      return undefined;
    }
  }
  const ERROR = '<p class="nw-err" id="sy-err" role="alert" hidden></p>';

  // ----- turning it on -----
  const field = (id, label, more = '', hint = '') => `<div class="prof-field"><label for="sy-${id}">${label}</label><input class="input" id="sy-${id}" spellcheck="false" autocapitalize="off" autocomplete="off" ${more}>${hint ? `<small>${hint}</small>` : ''}</div>`;
  function placeFields(sync) {
    const known = sync.places.filter(place => place.ready);
    return `${known.length ? `<div class="nw-pick sy-places" role="radiogroup" aria-label="${th('放在哪里')}">${known.map((place, n) => `<label class="nw-opt"><input type="radio" name="sy-place" value="${esc(place.id)}"${n ? '' : ' checked'}><span class="name" translate="no">${esc(place.where)}</span></label>`).join('')}
        <label class="nw-opt"><input type="radio" name="sy-place" value=""><span class="name">${th('换一个地方')}</span></label></div>` : ''}
      <div id="sy-new"${known.length ? ' hidden' : ''}>
        <div class="prof-field"><label for="sy-kind">${th('放在哪里')}</label><select id="sy-kind"><option value="folder">${th('几台电脑共用的文件夹')}</option><option value="webdav">${th('WebDAV（Nextcloud、群晖等）')}</option><option value="s3">${th('S3 存储桶')}</option></select></div>
        <div data-kind="folder">${field('folder', th('文件夹的完整路径'), `placeholder="${/win/i.test(navigator.platform) ? 'D:\\OneDrive\\Waymark' : '/home/me/Sync'}"`, th('OneDrive、Syncthing、共享盘里的文件夹都行，几台电脑都要能看到它。'))}${sync.chooser ? `<button type="button" class="btn sm" id="sy-choose">${th('选择文件夹…')}</button>` : ''}</div>
        <div data-kind="webdav" hidden>${field('url', th('地址'), 'inputmode="url" placeholder="https://cloud.example/remote.php/dav/files/me"')}${field('user', th('用户名'))}${field('password', th('密码'), 'type="password"')}</div>
        <div data-kind="s3" hidden>${field('bucket', th('存储桶'))}${field('endpoint', th('服务地址（亚马逊的不用填）'), 'inputmode="url" placeholder="https://…"')}${field('region', th('区域'), 'placeholder="us-east-1"')}${field('access', th('访问密钥 ID'))}${field('secret', th('访问密钥'), 'type="password"')}</div>
        ${field('pass', th('同步口令（至少 12 个字）'), 'type="password"', th('内容先用它加密再放进去。另一台电脑上填同一个口令。忘了谁也打不开，请自己记好。'))}
        <div id="sy-again-row">${field('again', th('再填一次'), 'type="password"')}</div>
      </div>`;
  }
  function wirePlace(ctx, form) {
    const value = id => form.querySelector('#sy-' + id).value.trim();
    const place = () => form.querySelector('input[name="sy-place"]:checked')?.value;
    const show = () => { form.querySelector('#sy-new').hidden = Boolean(place()); for (const part of form.querySelectorAll('[data-kind]')) part.hidden = part.dataset.kind !== value('kind'); };
    form.addEventListener('change', show);
    form.querySelector('#sy-choose')?.addEventListener('click', async () => { try { const { folder } = await ctx.api.post('/api/sync/folder', {}); if (folder) form.querySelector('#sy-folder').value = folder; } catch (error) { ctx.toast(reasonOf(error)); } });
    /** What to send, or a sentence that says what is missing. */
    return again => {
      if (place()) return { place: place() };
      const kind = value('kind'), passphrase = form.querySelector('#sy-pass').value;
      if (passphrase.length < MIN_PASSPHRASE) return t('口令至少要 {0} 个字。', [MIN_PASSPHRASE]);
      if (again && passphrase !== form.querySelector('#sy-again').value) return t('两次填的口令不一样。');
      const some = object => Object.fromEntries(Object.entries(object).filter(([, text]) => text));
      if (kind === 'webdav') return { storage: kind, settings: some({ url: value('url'), user: value('user') }), secrets: some({ password: form.querySelector('#sy-password').value }), passphrase };
      if (kind === 's3') return { storage: kind, settings: some({ bucket: value('bucket'), url: value('endpoint'), region: value('region'), accessKeyId: value('access') }), secrets: some({ secretAccessKey: form.querySelector('#sy-secret').value }), passphrase };
      return { storage: kind, settings: { folder: value('folder') }, passphrase };
    };
  }
  const complain = text => { const box = inDialog('#sy-err'); box.textContent = text; box.hidden = false; };

  async function turnOn(ctx, sync, profile) {
    const label = labelOf(profile);
    const done = ctx.dialog({ title: t('让“{0}”在几台电脑之间保持同步', [label]), body: `<form class="nw-form" id="sy-on" autocomplete="off">
      <p>${th('关掉浏览器后自动上传，在另一台电脑打开时自动取来：登录状态、网站数据、账号设置都在。同一时间只在一台电脑上打开。')}</p>
      ${placeFields(sync)}${ERROR}</form>`, actions: [{ label: t('取消'), value: false }, { label: t('开始同步'), submit: 'sy-on', primary: true }] });
    const form = inDialog('#sy-on'), read = wirePlace(ctx, form);
    (form.querySelector('#sy-new').hidden ? inDialog('.acts [form=sy-on]') : form.querySelector('#sy-folder')).focus();
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const request = read(true);
      if (typeof request === 'string') return complain(request);
      const status = await send(ctx, form, () => ctx.api.post(url(profile.name, 'enable'), request));
      if (status) ctx.toast(words(status));
    });
    return (await done).value === true;
  }

  // ----- one that is on -----
  const versionHtml = (version, status) => {
    const marks = [version.newest && status.state !== 'conflict' ? t('最新') : '', version.here ? t('这台电脑上的') : '', version.aside ? t('搁置的') : ''].filter(Boolean).join(' · ');
    return `<div class="sy-version"><div><b>${esc(version.computer)}</b><span>${esc([at(version.at), size(version.bytes), marks].filter(Boolean).join(' · '))}</span></div>
      <button class="btn sm" data-sy-keep="${esc(version.id)}"${status.versions.length === 1 ? ' disabled' : ''}>${th('用这一份')}</button></div>`;
  };
  function decisionHtml(status) {
    const { state, versions = [] } = status;
    if (state === 'review') return `<p>${th('上次浏览器没有正常关闭，所以这台电脑上的内容还没有上传。选一份继续用；没选的那份也会留着，之后可以换回来。')}</p>
      <div class="sy-pick"><button class="btn primary" data-sy-keep="here">${th('用这台电脑上的内容')}</button><button class="btn" data-sy-keep="there"${versions.length ? '' : ' disabled'}>${th('回到上次上传的内容')}</button></div>`;
    if (state === 'conflict') return `<p>${th('两台电脑各自改过，所以有两份。选一份继续用；没选的那份也会留着，之后可以换回来。')}</p>${versions.filter(version => version.newest).map(version => versionHtml(version, status)).join('')}`;
    if (state === 'ask') return `${(status.reasons || []).map(({ reason, detail }) => `<p>${esc(REASONS[reason]?.(detail) || reason)}</p>`).join('')}<button class="btn primary" data-sy="agree">${th('同意，在这台电脑上也用')}</button>`;
    if (state === 'in-use' || state === 'review-there' || state === 'offline') return `<p>${th(state === 'offline' ? '不知道别的电脑是不是正在用。仍然在这里打开的话，如果那边也在用，会变成两份内容，到时再选；两份都不会丢。' : '最好先在那台电脑上关掉。那台电脑关不了的话，可以仍然在这里打开；那边之后传来的会成为第二份，到时再选，两份都不会丢。')}</p>
      <button class="btn" data-sy="anyway">${th('仍然在这里打开')}</button>`;
    return '';
  }

  async function manage(ctx, status, profile) {
    const label = labelOf(profile), older = (status.versions || []).filter(version => !(status.state === 'conflict' && version.newest));
    const settled = !['conflict', 'review', 'open', 'overlap'].includes(status.state);
    const done = ctx.dialog({ title: t('“{0}”的同步', [label]), body: `<div class="sy-box" id="sy-box"><p class="sy-now">${line(status)}</p>
      ${status.state === 'problem' && status.message ? `<p class="muted">${esc(status.message)}</p>` : ''}
      ${decisionHtml(status)}
      <dl class="sy-facts"><div><dt>${th('放在')}</dt><dd translate="no">${esc(status.where)}</dd></div></dl>
      ${settled ? `<button class="btn" data-sy="now">${th('现在就同步')}</button>` : ''}
      ${older.length > 1 && settled ? `<details><summary>${th('以前的内容')}</summary>${older.map(version => versionHtml(version, status)).join('')}</details>` : ''}
      ${ERROR}
      <button class="btn danger" data-sy="off">${th('这台电脑不再同步')}</button></div>`, actions: [{ label: t('关闭窗口'), value: false }] });
    const box = inDialog('#sy-box'), post = (verb, body = {}) => ctx.api.post(url(profile.name, verb), body);
    const WORK = {
      agree: () => post('resolve', { agree: true }), anyway: () => post('resolve', { openAnyway: true }).then(() => ctx.profileAction('profile-open', profile.name)),
      now: () => post('pull'), off: () => post('disable')
    };
    const SAID = { agree: () => t('已同意，内容取来了'), now: () => t('已同步'), off: () => t('已停止同步。内容都还在这台电脑上，别的电脑也不受影响。') };
    box.addEventListener('click', async event => {
      const button = event.target.closest('[data-sy],[data-sy-keep]');
      if (!button || button.disabled) return;
      const { sy, syKeep } = button.dataset;
      const answer = await send(ctx, box, syKeep ? () => post('resolve', { keep: syKeep }) : WORK[sy]);
      if (answer && (syKeep || SAID[sy])) ctx.toast(syKeep ? t('好了，接着用这一份') : SAID[sy]());
    });
    return (await done).value === true;
  }

  /** The window for one account: to turn sync on, or to see and decide. True when something changed. */
  async function open(ctx, profile) {
    const sync = await ctx.api.get('/api/sync?refresh=1&profile=' + encodeURIComponent(profile.name));
    const status = sync.profiles.find(item => item.profile === profile.name);
    return status ? await manage(ctx, status, profile) : await turnOn(ctx, sync, profile);
  }

  // ----- in the settings -----
  /** Brings an account from another computer here: the storage first, then the accounts it holds. */
  async function fetchAccount(ctx, sync) {
    const done = ctx.dialog({ title: t('从另一台电脑取来账号'), body: `<form class="nw-form" id="sy-get" autocomplete="off"><p>${th('选另一台电脑同步用的那个地方，填同一个口令。')}</p>
      ${placeFields(sync)}<div id="sy-found"></div>${ERROR}</form>`, actions: [{ label: t('关闭窗口'), value: false }, { label: t('看看里面有什么'), submit: 'sy-get', primary: true }] });
    const form = inDialog('#sy-get'), read = wirePlace(ctx, form), found = form.querySelector('#sy-found');
    form.querySelector('#sy-again-row').hidden = true;
    let request;
    form.addEventListener('submit', async event => {
      event.preventDefault();
      request = read(false);
      if (typeof request === 'string') return complain(request);
      form.classList.add('nw-busy'); inDialog('#sy-err').hidden = true;
      try {
        const { profiles } = await ctx.api.post('/api/sync/offered', request);
        found.innerHTML = profiles.length ? profiles.map(item => `<div class="sy-version"><div><b translate="no">${esc(item.profile)}</b><span>${esc(`${item.computer} · ${at(item.at)}`)}</span></div>
          <button type="button" class="btn sm" data-sy-get="${esc(item.profile)}"${item.synced ? ' disabled' : ''}>${item.synced ? th('已在同步') : th('取到这台电脑')}</button></div>`).join('') : `<p class="muted">${th('这里还没有同步的账号。先在另一台电脑上开启。')}</p>`;
      } catch (error) { complain(reasonOf(error)); }
      form.classList.remove('nw-busy');
    });
    found.addEventListener('click', async event => {
      const button = event.target.closest('[data-sy-get]');
      if (!button || button.disabled) return;
      const status = await send(ctx, form, () => ctx.api.post(url(button.dataset.syGet, 'enable'), request));
      if (status) ctx.toast(t('{0} 已经在这台电脑上了', [button.dataset.syGet]));
    });
    return (await done).value === true;
  }

  function settingsHtml(sync, ctx) {
    const named = name => labelOf(ctx.profiles.find(profile => profile.name === name) || { name });
    return `<h3 class="set">${th('多台电脑之间同步')}</h3><div class="card group" id="sync-card">
      <div class="setting"><div class="txt"><b>${th('在另一台电脑上接着用')}</b><p>${th('在“账号”里打开某个账号的菜单，选“保持同步”。没开的账号不会离开这台电脑。')}</p></div>
        <button class="btn" data-sy-set="get">${ctx.ic('download')}${th('从另一台电脑取来账号')}</button></div>
      ${sync.profiles.map(status => `<div class="nt-row" data-sy-profile="${esc(status.profile)}"><div class="nt-who"><b translate="no">${esc(named(status.profile))}</b>${line(status)}<span translate="no">${esc(status.where)}</span></div>
        <button class="btn sm${status.needsPerson ? ' primary' : ''}" data-sy-set="open">${status.needsPerson ? th('去处理') : th('详情')}</button></div>`).join('')}</div>`;
  }
  let page;
  /** Draws the card into `slot`, a part of the settings, from what is known or asked for now. */
  async function settings(ctx, slot = document.getElementById('sync-settings'), given) {
    if (!slot) return;
    slot.id = 'sync-settings';
    page = ctx;
    const sync = given || await ctx.api.get('/api/sync').catch(() => undefined);
    // Without an answer this Waymark is an older one, or a preview: then there is nothing to show.
    if (!sync || !slot.isConnected) return;
    slot.innerHTML = settingsHtml(sync, ctx);
    slot.onclick = async event => {
      const button = event.target.closest('[data-sy-set]');
      if (!button) return;
      const name = button.closest('[data-sy-profile]')?.dataset.syProfile;
      try { if (button.dataset.sySet === 'get' ? await fetchAccount(ctx, sync) : await open(ctx, ctx.profiles.find(profile => profile.name === name) || { name })) await settings(ctx); } catch (error) { ctx.toast(reasonOf(error)); }
    };
  }

  /** The server says that something changed: whatever shows it is asked for again. */
  function changed() {
    window.dispatchEvent(new Event('waymark-sync'));
    if (page && document.getElementById('sync-settings') && document.querySelector('#layer')?.hidden) settings(page).catch(() => undefined);
  }
  window.WaymarkSync = { line, words, open, settings, changed };
})();
