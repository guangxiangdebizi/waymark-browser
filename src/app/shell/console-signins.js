// Saved sign-ins (#59): what is kept, who used it last, and a person's hand on each, as a view of the accounts (#235).
// The switches for all of them are in the settings (console-settings-registry.js). Everything here is
// GET and POST /api/sign-ins; the command line has the switches as `waymark passwords`. No answer holds a password.
(function () {
  'use strict';

  const { locale, t, th } = window.WaymarkI18n;
  const { esc, taskName } = window.AgentLabels;
  const at = iso => window.WaymarkI18n.at(iso, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
  const hostOf = origin => { try { return new URL(origin).host; } catch { return origin; } };
  const nameOf = account => account.account || t('（只有密码）');
  const reasonOf = error => error.code === 'SECRET_STORE_UNAVAILABLE' ? t('这台电脑的加密存储现在不能用，所以暂时存不了登录。') : error.message;

  function stateOf(account) {
    if (account.refusedAt) return `<span class="bad">${th('网站没接受这个密码，先停用了。你在网页上重新登录一次就会恢复。')}</span>`;
    if (account.paused) return `<span class="warn">${th('已暂停，AI 不会用它')}</span>`;
    if (!account.usedAt) return `<span>${th('AI 还没用过')}</span>`;
    return `<span>${esc(account.usedBy ? t('上次使用 {0} · {1}', [at(account.usedAt), taskName(account.usedBy)]) : t('上次使用 {0}', [at(account.usedAt)]))}</span>`;
  }

  /** What the settings say of the list. */
  const linkHtml = state => `<a class="card si-link" href="#/sign-ins"><b>${th('已存登录')}</b><span>${!state.available ? th('这台电脑的加密存储现在不能用，所以暂时存不了登录。') : esc(t('{0} 个，在“账号”里查看、暂停或删除', [(state.accounts || []).length]))}</span></a>`;

  /* ---- the list ---- */
  const seen = account => [account.usedAt, account.signedInAt, account.savedAt].filter(Boolean).sort().at(-1);
  const short = account => account.refusedAt ? ['failed', t('网站拒绝了')] : account.paused ? ['waiting_human', t('已暂停')] : account.usedAt ? ['done', t('在用')] : ['', t('没用过')];
  const kindOf = (ctx, state) => ({
    route: 'sign-ins', title: t('已存登录'), search: t('搜索网站或账号'), lede: t('你在网页上登录过的账号，加密存在这台电脑上。AI 只知道登没登上，看不到账号和密码。'), className: 'si',
    head: `<a class="btn slim" href="#/settings?section=signins" aria-label="${th('设置')}">${ctx.ic('gear')}<span>${th('设置')}</span></a>`,
    empty: `<div class="empty"><div class="ill">${ctx.ic('key')}</div><b>${th('还没有保存的登录')}</b><p>${th('在网页上登录一次，就会出现在这里。')}</p></div>`,
    name: row => hostOf(row.origin),
    columns: [
      { id: 'site', label: t('网站'), p: 0, slot: 'name', min: 170, width: 'minmax(170px,1.3fr)', sort: row => hostOf(row.origin), cell: row => `${window.WaymarkClients.siteAvatar(row.origin, 22)}<span class="ellipsis" translate="no">${esc(hostOf(row.origin))}</span>` },
      { id: 'state', label: t('状态'), p: 1, slot: 'side', min: 100, width: 'minmax(100px,max-content)', sort: row => row.refusedAt ? 0 : row.paused ? 1 : row.usedAt ? 2 : 3, cell: row => { const [look, words] = short(row); return `<span class="wl-st ${look}">${esc(words)}</span>`; } },
      { id: 'who', label: t('登录名'), p: 1, slot: 'second', min: 140, width: 'minmax(140px,1fr)', sort: nameOf, cell: row => `<span translate="no">${esc(nameOf(row))}</span>${row.several && row.current ? ` <em class="wl-tag">${th('优先使用')}</em>` : ''}` },
      { id: 'account', label: t('账号'), p: 2, min: 100, width: 'minmax(100px,max-content)', sort: row => row.owner, cell: row => esc(row.owner) },
      { id: 'used', label: t('上次使用'), p: 3, num: true, min: 90, width: 'max-content', sort: row => row.usedAt, cell: row => row.usedAt ? esc(window.WaymarkList.ago(row.usedAt)) : '<span class="sub">–</span>' }
    ],
    text: row => [hostOf(row.origin), row.account, row.owner, row.profile].filter(Boolean).join(' '),
    filters: [{ id: 'refused', label: t('网站拒绝了'), alarm: true, test: row => Boolean(row.refusedAt) }, { id: 'paused', label: t('已暂停'), test: row => Boolean(row.paused) }, { id: 'unused', label: t('没用过'), test: row => !row.usedAt }],
    groups: [{ id: 'account', label: t('账号'), of: row => row.owner }, { id: 'site', label: t('网站'), of: row => hostOf(row.origin) }], group: '', sort: '',
    notes: () => [!state().available ? { key: 'off', html: `<p class="wl-note" role="status">${ctx.ic('alert')}<span>${th('这台电脑的加密存储现在不能用，所以暂时存不了登录。')}</span></p>` }
      : !state().enabled && { key: 'unused', html: `<p class="wl-note" role="status">${ctx.ic('info')}<span>${th('AI 现在不会用保存的登录，也不会存新的。')} <a href="#/settings?section=signins">${th('在设置里打开')}</a></span></p>` }],
    detail: row => [
      { key: 'acts', html: `<div class="wl-acts">${row.several && !row.current ? `<button class="btn sm primary" data-f="choose" data-do="choose">${th('改用这个')}</button>` : ''}<button class="btn sm" data-f="pause" data-do="${row.paused || row.refusedAt ? 'resume' : 'pause'}">${row.paused || row.refusedAt ? th('恢复使用') : th('暂停')}</button><button class="btn sm" data-f="rename" data-do="rename">${th('改登录名')}</button><button class="btn sm danger" data-f="remove" data-do="remove">${th('删除')}</button></div>` },
      { key: 'state', html: `<p class="si-state">${stateOf(row)}</p>` },
      { key: 'facts', html: `<dl class="wl-dl">${[[t('网站'), `<span translate="no">${esc(row.origin)}</span>`], [t('登录名'), `<span translate="no">${esc(nameOf(row))}</span>`], [t('账号'), `<a href="#/network?open=${encodeURIComponent(row.profile)}">${esc(row.owner)}</a>`], [t('保存于'), row.savedAt && esc(at(row.savedAt))], [t('上次登录'), row.signedInAt && esc(at(row.signedInAt))]].filter(([, value]) => value).map(([name, value]) => `<dt>${esc(name)}</dt><dd>${value}</dd>`).join('')}</dl>` }
    ]
  });

  /** The saved sign-ins with the name of their account, the one used last first. */
  function rowsOf(accounts, profiles) {
    const ownerOf = name => { const profile = profiles.find(item => item.name === name); return !profile || profile.isDefault ? t('默认账号') : profile.label || profile.name; };
    const same = (a, b) => a.profile === b.profile && a.origin === b.origin;
    return accounts.map(account => ({ ...account, owner: ownerOf(account.profile), several: accounts.some(other => other !== account && same(other, account)) })).sort((a, b) => (seen(b) || '').localeCompare(seen(a) || ''));
  }
  window.WaymarkList.findable.push({ route: 'sign-ins', icon: 'key', load: async ctx => {
    const [state, { profiles = [] }] = await Promise.all([ctx.api.get('/api/sign-ins'), ctx.api.get('/api/settings')]);
    return { kind: kindOf(ctx, () => state), rows: rowsOf(state.accounts, profiles) };
  } });

  window.WaymarkSignInList = async ctx => {
    let state;
    const list = ctx.list(window.WaymarkList.create(ctx, { ...kindOf(ctx, () => state), run }));
    list.show();
    const { profiles = [] } = await ctx.api.get('/api/settings');
    const show = next => { state = { ...state, ...next }; list.update(rowsOf(state.accounts, profiles)); };
    /** The whole name, which nothing here shows: typed again, and corrected in the dialog if it is not taken. */
    async function rename(row) {
      const done = ctx.dialog({ title: t('{0} 的登录名', [hostOf(row.origin)]), body: `<form class="nw-form" id="si-name" autocomplete="off"><div class="prof-field"><label for="si-name-v">${th('填在网站上登录用的完整账号。只改存在这台电脑上的，密码不变。')}</label>
        <input id="si-name-v" class="input" maxlength="512" autocapitalize="off" spellcheck="false" required></div><p class="nw-err" role="alert" hidden></p></form>`, actions: [{ label: t('取消'), value: false }, { label: t('保存'), submit: 'si-name', primary: true }] });
      const form = document.querySelector('#layer #si-name'), input = form.querySelector('input'), line = form.querySelector('.nw-err');
      input.focus();
      form.addEventListener('submit', async event => {
        event.preventDefault();
        try { show(await ctx.api.post(`/api/sign-ins/${encodeURIComponent(row.id)}/rename`, { account: input.value })); ctx.toast(t('已保存')); ctx.closeLayer(true); }
        catch (error) { line.textContent = reasonOf(error); line.hidden = false; }
      });
      await done;
    }
    async function run(act, row) {
      if (act === 'rename') return rename(row);
      if (act === 'remove') {
        const { value } = await ctx.dialog({ title: t('删除 {0} 的登录？', [hostOf(row.origin)]), body: `<p>${th('只删掉存在这台电脑上的账号和密码，不会退出网站。')}</p>`, actions: [{ label: t('取消'), value: false }, { label: t('删除'), value: true, danger: true }] });
        if (value !== true) return;
      }
      try { show(await ctx.api.post(`/api/sign-ins/${encodeURIComponent(row.id)}/${act}`, {})); if (act === 'remove') ctx.toast(t('已删除')); }
      catch (error) { ctx.toast(reasonOf(error)); }
    }
    list.reload = async () => { const next = await ctx.api.get('/api/sign-ins'); if (ctx.active()) show(next); };
    await list.reload();
  };

  window.WaymarkSignIns = { linkHtml, hostOf, stateHtml: stateOf };
})();
