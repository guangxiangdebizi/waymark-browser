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

  const PARTS = [['screenshotsBytes', () => t('截图'), 'var(--series-7)'], ['recordingsBytes', () => t('录像'), 'var(--series-2)'], ['auditBytes', () => t('溯源记录'), 'var(--series-3)'], ['resultsBytes', () => t('定时任务的结果文件'), 'var(--series-4)'], ['answersBytes', () => t('采集的网站原文'), 'var(--series-5)']];
  /** From when the numbers are: a count takes a while, and the last one is shown meanwhile. */
  const asOf = ({ countedAt }) => countedAt ? `<p class="set-when">${esc(t('截至 {0}', [clock(countedAt)]))}</p>` : '';
  /** The disk space of the history, by what takes it. */
  function space(storage, { ic }) {
    const total = storage.totalBytes || PARTS.reduce((sum, [key]) => sum + (storage[key] || 0), 0);
    return `<h3 class="set">${th('已用空间')}</h3><div class="card group"><div class="setting"><div class="txt"><p>${esc(t('这台电脑上共 {0}：截图 {1}，录像 {2}，溯源记录 {3}，定时任务的结果文件 {4}，采集的网站原文 {5}。', [bytes(total), ...PARTS.map(([key]) => bytes(storage[key]))]))}</p>${asOf(storage)}
      ${total ? `<div class="bar">${PARTS.map(([key, , color]) => `<i style="width:${storage[key] ? Math.max(0.5, storage[key] / total * 100) : 0}%;background:${color}"></i>`).join('')}</div>` : ''}
      <div class="legend">${PARTS.map(([, label, color]) => `<span><i style="background:${color}"></i>${esc(label())}</span>`).join('')}</div></div>
      <button type="button" class="btn" data-act="cleanup">${ic('trash')}${th('立即清理')}</button></div></div>`;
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

  window.WaymarkStored = { space, kept, bytes };
})();
