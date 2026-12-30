// What the console says of versions (GET /api/updates): a line on Home when there is a newer one (#293), and in the
// settings what was found and how automatic updates stand (#427).
(function () {
  'use strict';

  const { t, th } = window.WaymarkI18n;
  const { esc } = window.AgentLabels;
  const { clock } = window.WaymarkList;
  /** Between two sentences goes a space, except after the full stop that is wide enough by itself. */
  const say = (...sentences) => sentences.filter(Boolean).reduce((all, next) => all + (all.endsWith('。') ? '' : ' ') + next);
  const there = ({ latest, version }) => t('Waymark {0} 已经发布，这里运行的是 {1}。', [latest, version]);

  function said(found) {
    const { latest, newer, version, askedAt, problem } = found, at = askedAt && clock(askedAt);
    return say(newer ? there(found) : latest && !problem ? t('这里运行的 {0} 已经是最新版本。', [version]) : '',
      problem ? t('没有查到最新版本（{0}）。', [problem]) : '', at ? t('上次查看：{0}', [at]) : t('还没有查看过。'));
  }

  const DONE = { current: () => t('已经是最新版本。'), updated: () => t('更新成功。'), blocked: failed, held: failed };
  function failed() { return t('没有更新成功。在终端运行 {0} 看原因。', ['waymark update status']); }
  function automatic({ enabled, hours, state, at, latest, waiting }) {
    if (!enabled) return t('没有开启。用 {0} 启动的 Waymark 可以在终端运行 {1} 开启。', ['waymark start', 'waymark update enable']);
    const how = hours ? t('已开启，每 {0} 小时检查一次。', [hours]) : t('已开启。');
    const last = waiting.length ? t('版本 {0} 在等这些端口空闲：{1}。', [latest, waiting.map(({ port }) => port).join(', ')]) : DONE[state]?.() || '';
    return say(how, last, at ? t('上次查看：{0}', [clock(at)]) : '');
  }

  window.WaymarkUpdates = ({ api, ic, seen, changed }) => {
    let found;
    return {
      /** Home does not wait for it: the place where Waymark is published may take its time, or be out of reach. */
      look: () => api.get('/api/updates').then(answer => { found = answer; changed(); }, () => undefined),
      line() {
        if (!found?.newer || seen.get() === found.latest) return undefined;
        return { key: 'newer', html: `<div class="in-line in-ask">${ic('info')}<span>${esc(say(there(found), found.automatic?.enabled && t('空闲时会自动更新。')))}</span>${found.page ? `<a class="btn sm" href="${esc(found.page)}" target="_blank" rel="noopener">${th('看看改了什么')}</a>` : ''}<button type="button" class="btn sm" data-act="newer-seen">${th('知道了')}</button></div>` };
      },
      /** This version is not mentioned on Home again in this browser. The next one is. */
      dismiss() { seen.set(found.latest); changed(); }
    };
  };
  Object.assign(window.WaymarkUpdates, { said, automatic });
})();
