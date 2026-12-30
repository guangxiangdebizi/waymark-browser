// What Waymark keeps on this computer, in the settings: how much of it there is (GET /api/storage), and what an upgrade
// carries over (GET /api/state, the same numbers as the MCP tool `instance` gives).
(function () {
  'use strict';

  const { t, th } = window.WaymarkI18n;
  const { esc } = window.AgentLabels;
  const { clock } = window.WaymarkList;
  const ROWS = [
    ['settings', 'profiles', () => t('账号'), n => t('{0} 个', [n + 1])],
    ['cookies', 'cookies', () => t('登录 Cookie'), n => t('{0} 条', [n])],
    ['settings', 'feeds', () => t('代理订阅'), n => t('{0} 个', [n])],
    ['settings', 'publicLists', () => t('公开的代理列表'), n => t('{0} 个', [n])],
    ['settings', 'nodes', () => t('单独的代理节点'), n => t('{0} 个', [n])],
    ['schedules', 'schedules', () => t('定时任务'), n => t('{0} 个', [n])],
    ['collected', 'collectedItems', () => t('采集到的内容'), n => t('{0} 条', [n])],
    ['tokens', 'tokens', () => t('访问令牌'), n => t('{0} 个', [n])],
    ['skills', 'skills', () => t('技能'), n => t('{0} 个', [n])],
    ['scripts', 'scripts', () => t('保存的操作步骤'), n => t('{0} 个', [n])]
  ];

  function bytes(value) {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let n = Number(value) || 0, i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
    return (n >= 100 || i === 0 ? Math.round(n) : Math.round(n * 100) / 100) + ' ' + units[i];
  }

  const PARTS = [['screenshotsBytes', () => t('截图'), 'var(--series-7)'], ['recordingsBytes', () => t('录像'), 'var(--series-2)'], ['auditBytes', () => t('溯源记录'), 'var(--series-3)'], ['runsBytes', () => t('定时任务的运行记录'), 'var(--series-6)'], ['resultsBytes', () => t('定时任务的结果文件'), 'var(--series-4)'],
    ['answersBytes', () => t('采集的网站原文'), 'var(--series-5)'], ['conversationsBytes', () => t('助手对话'), 'var(--series-1)']];
  /** From when the numbers are: a count takes a while, and the last one is shown meanwhile. */
  const asOf = ({ countedAt }) => countedAt ? `<p class="set-when">${esc(t('截至 {0}', [clock(countedAt)]))}</p>` : '';
  /** The disk space of the history, by what takes it. */
  function space(storage, { ic }) {
    const total = storage.totalBytes || PARTS.reduce((sum, [key]) => sum + (storage[key] || 0), 0);
    return `<h3 class="set">${th('已用空间')}</h3><div class="card group"><div class="setting"><div class="txt"><p>${esc(t('这台电脑上共 {0}。', [bytes(total)]))}</p>${asOf(storage)}
      ${total ? `<div class="bar">${PARTS.map(([key, , color]) => `<i style="width:${storage[key] ? Math.max(0.5, storage[key] / total * 100) : 0}%;background:${color}"></i>`).join('')}</div>` : ''}
      <div class="legend">${PARTS.filter(([key]) => storage[key]).map(([key, label, color]) => `<span><i style="background:${color}"></i>${esc(label())} <b>${esc(bytes(storage[key]))}</b></span>`).join('')}</div></div>
      <button type="button" class="btn" data-act="cleanup">${ic('trash')}${th('立即清理')}</button></div></div>`;
  }

  /** What goes by its age. The first three were always meant by "clean up now"; the others only when somebody picks them. */
  const OLD = [['steps', () => t('操作记录、页面快照和截图'), true], ['recordings', () => t('录像'), true], ['tasks', () => t('任务历史'), true], ['runs', () => t('定时任务的运行记录')], ['conversations', () => t('助手对话')]];
  const AGES = [7, 30, 90, 180, 365];
  const open = (dialog, asked) => { const done = dialog(asked); return { done, box: document.querySelector('.layer .dialog') }; };

  /** Says what is older than a number of days and how much it is, and removes what stays ticked. True when something was removed. */
  async function cleanup({ api, dialog, toast, failed }, days) {
    let last = 0, found;
    const { done, box } = open(dialog, { title: t('立即清理？'), body: `<label class="old-age">${th('比这更早的')} <select class="select" id="old-days">${[...new Set([...AGES, days])].sort((a, b) => a - b).map(n => `<option value="${n}"${n === days ? ' selected' : ''}>${esc(t('{0} 天', [n]))}</option>`).join('')}</select></label>
      <div class="old-parts">${OLD.map(([kind, label, usual]) => `<label><input type="checkbox" data-kind="${kind}"${usual ? ' checked' : ''}><span>${esc(label())}</span><i></i></label>`).join('')}</div><p class="old-sum" role="status"></p>`,
      actions: [{ label: t('取消'), value: false }, { label: t('清理'), value: true, primary: true }] });
    const button = box.querySelector('.btn.primary'), select = box.querySelector('#old-days'), sum = box.querySelector('.old-sum'), ticks = [...box.querySelectorAll('[data-kind]')];
    const partOf = kind => (found?.parts || []).filter(part => part.kind === kind || kind === 'steps' && part.kind === 'screenshots').reduce((all, { count, bytes: size }) => ({ count: all.count + count, bytes: all.bytes + size }), { count: 0, bytes: 0 });
    const picked = () => ticks.filter(tick => tick.checked && !tick.disabled).map(tick => tick.dataset.kind);
    const tell = () => {
      for (const tick of ticks) { const { count, bytes: size } = partOf(tick.dataset.kind); tick.disabled = Boolean(found) && !count; tick.closest('label').querySelector('i').textContent = !found ? '' : count ? `${t('{0} 条', [count])} · ${bytes(size)}` : t('没有'); }
      const kinds = picked();
      button.disabled = !found || !kinds.length;
      sum.textContent = !found ? t('正在算能释放多少…') : kinds.length ? `${t('会释放 {0}。', [bytes(kinds.reduce((all, kind) => all + partOf(kind).bytes, 0))])} ${t('删掉以后找不回来。')}` : t('没有要删的。');
    };
    const count = async () => {
      const turn = ++last;
      found = undefined; tell();
      try { const answer = await api.post('/api/storage/cleanup', { olderThanDays: Number(select.value), dryRun: true, kinds: OLD.map(([kind]) => kind) }); if (turn === last) { found = answer; tell(); } } catch (error) { if (turn === last) sum.textContent = error?.message || String(error); }
    };
    select.addEventListener('change', count);
    box.querySelector('.old-parts').addEventListener('change', tell);
    void count();
    if (!(await done).value) return false;
    try {
      const { freedBytes } = await api.post('/api/storage/cleanup', { olderThanDays: Number(select.value), kinds: picked() });
      toast(t('已清理，释放 {0}', [bytes(freedBytes)]));
      return true;
    } catch (error) { failed(error); return false; }
  }

  const COPY = /^instances\/(\d+)\/backups\/(.+)-(\d{4})(\d\d)(\d\d)-\d{6}$/;
  const copyName = folder => { const of = COPY.exec(folder); return of ? t('端口 {0} 更新前的备份：{1}，{2}', [of[1], of[2], `${of[3]}-${of[4]}-${of[5]}`]) : folder.startsWith('releases/') ? t('旧版本 {0}', [folder.slice(9)]) : t('旧版本的记录 {0}', [folder.replace(/^rollbacks\//, '')]); };
  /** The versions and the backups that updates left beside each other (GET /api/storage/copies). */
  const inNumbers = ({ removed, freedBytes }) => t('{0} 个旧版本和 {1} 份更新前的备份可以清理，能释放 {2}。', [removed.filter(({ folder }) => folder.startsWith('releases/')).length, removed.filter(({ folder }) => COPY.test(folder)).length, bytes(freedBytes)]);
  function copies(found) {
    const { keep, always, last } = found;
    return `<h3 class="set">${th('旧版本和更新备份')}</h3><div class="card group"><div class="setting"><div class="txt"><p>${esc(found.removed.length ? inNumbers(found) : t('没有要清理的旧版本和备份。'))}</p>
      <p>${th('在用的版本、还能退回去的版本，和你自己放的备份都不会动。')}</p>${asOf(found)}</div>${found.removed.length ? `<button type="button" class="btn" data-act="copies-tidy">${th('查看并清理')}</button>` : ''}</div>
      <div class="setting"><div class="txt"><b>${th('更新成功后自动清理')}</b><p>${esc(t('每次更新成功后，只留最近 {0} 个版本，每个端口留最近 {1} 份备份。', [keep.releases, keep.backups]))}</p>${last?.removed ? `<p>${esc(t('上次自动清理：{0}，释放 {1}', [clock(last.at), bytes(last.freedBytes)]))}</p>` : ''}</div>
      <label class="switch"><input type="checkbox" role="switch" data-act="copies-always" aria-label="${th('更新成功后自动清理')}"${always ? ' checked' : ''}><span></span></label></div></div>`;
  }
  /** Shows what goes, asks, and removes that and nothing else. */
  async function tidyCopies({ api, dialog, toast, failed }) {
    try {
      const found = await api.get('/api/storage/copies'), { removed } = found;
      const { value } = await dialog({ title: t('清理旧版本和更新备份？'), body: `<p>${esc(inNumbers(found))} ${th('删掉以后找不回来。')}</p><ul class="old-list">${removed.map(({ folder, bytes: size }) => `<li><span>${esc(copyName(folder))}</span><i>${esc(bytes(size))}</i></li>`).join('')}</ul>`,
        actions: [{ label: t('取消'), value: false }, { label: t('清理'), value: true, primary: true }] });
      if (!value) return false;
      const done = await api.post('/api/storage/copies', { folders: removed.map(({ folder }) => folder) });
      toast(done.failed.length ? t('有 {0} 个没删掉，可能正在使用。释放了 {1}', [done.failed.length, bytes(done.freedBytes)]) : t('已清理，释放 {0}', [bytes(done.freedBytes)]));
      return true;
    } catch (error) { failed(error); return false; }
  }

  function kept(state) {
    // A browser at work holds its cookies; then the number of the start is the last one known.
    const count = (id, name) => {
      const of = inventory => inventory?.items.find(item => item.id === id)?.counts[name];
      return of(state.now) ?? of(state.atStart) ?? 0;
    };
    const place = state.now.items.find(item => item.id === 'settings')?.place || '';
    const last = state.upgrades.at(-1);
    return `<h3 class="set">${th('Waymark 替你保存的东西')}</h3><div class="card group"><div class="setting col"><div class="txt">
      <p>${th('每次升级前自动留一份底，升级后逐项核对，少了就恢复原样。')}</p>${asOf(state)}</div>
      <dl class="stored">${ROWS.map(([id, name, label, unit]) => `<div><dt>${esc(label())}</dt><dd>${esc(unit(count(id, name)))}</dd></div>`).join('')}</dl>
      <div class="txt"><p>${th('存放位置')} <code class="prof-path" translate="no">${esc(place.replace(/[\\/][^\\/]+$/, ''))}</code></p>
      ${last ? `<p>${esc(t('上次升级：{0} → {1}，{2}', [last.from.replace('before 0.31', t('0.30 或更早')), last.to, window.WaymarkI18n.at(last.at)]))}</p>` : ''}</div></div></div>`;
  }

  window.WaymarkStored = { space, kept, bytes, cleanup, copies, tidyCopies };
})();
