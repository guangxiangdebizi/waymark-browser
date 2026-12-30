// Several things of a list at once (#238): choosing them, the bar with what can be done, and what came of it. The server
// does the work (src/tasks/BulkJobs.ts) and judges each thing when its turn comes, so it goes on when this page is closed.
//
// kind.bulk: { kind, idOf(row), may(row), acts(rows), reason(item), more(job), reload() }
//   acts     [{ id, label, icon, danger, done(n), ask(rows) }]: what fits the chosen rows, the usual ones first. `done`
//            says what was done to n things. `ask` puts a question first and answers { options } or, for no, nothing;
//            `own(rows)` does the act in the page, for one that changes nothing.
//   reason   the words for why one was kept, where the list knows better than WHY
//   more     further buttons below a result: [{ label, danger, run }]
(function () {
  'use strict';

  const { t, th } = window.WaymarkI18n;
  const { esc } = window.AgentLabels;
  const MOUSE = matchMedia('(hover: hover) and (pointer: fine)'), PHONE = matchMedia('(max-width: 860px)');
  /** As many acts as stand in the bar; the rest is in its menu. */
  const SHOWN = () => PHONE.matches ? 2 : 4;
  const POLL_MS = 400;
  const WHY = {
    gone: () => t('已经不在了'), already: () => t('本来就是这样'), running: () => t('正在运行'), 'in-trash': () => t('在回收站里'), 'not-in-trash': () => t('不在回收站里'),
    'already-asked': () => t('已经排着队了'), 'default-profile': () => t('默认账号不能这样改'), 'open-tabs': () => t('还开着标签页'), working: () => t('AI 正在用'),
    busy: () => t('正在打开或修改'), declared: () => t('写在配置文件里，要到那里改'), stopped: () => t('还没轮到它，Waymark 就关了'), 'too-late': () => t('隔得太久，不能撤销了')
  };
  /** Another try would come to the same. */
  const SETTLED = new Set(['gone', 'already', 'already-asked', 'default-profile', 'declared', 'too-late', 'in-trash', 'not-in-trash']);

  /** `list`: { root(), rows(), rowOf(id), found(), drawn(), narrow(), open(), draw() } of console-list.js; `rows` are those of this part, found or not. */
  function create(ctx, kind, list) {
    const { api, ic } = ctx, { patch } = window.WaymarkList, own = kind.bulk;
    /** id of a row -> its name, whatever is searched for meanwhile and also when the thing is gone by now. */
    const chosen = new Map();
    let choosing = false, last, job, timer, starting = false;
    const may = row => !own.may || own.may(row), idOf = row => String(own.idOf?.(row) ?? row.id);
    const reasonOf = item => own.reason?.(item) || WHY[item.reason]?.() || item.message || item.reason;
    const usable = () => list.rows().filter(may).length > 1;
    /** Whether rows have a box: always beside a mouse, where there is room; on a phone, or beside a row that is read,
     *  once one wants to choose. */
    const column = () => usable() && (choosing || chosen.size > 0 || (MOUSE.matches && !list.narrow() && !list.open()));
    const rowsOf = () => [...chosen].map(([id, name]) => list.rowOf(id) || { id, name, gone: true });

    function cell(row) {
      if (!column()) return '';
      const id = String(row.id);
      return `<div class="wl-c wl-pick" role="cell" data-p="0" data-slot="pick">${may(row) ? `<label><input type="checkbox" data-f="pick" data-pick="${esc(id)}" aria-label="${esc(t('选择 {0}', [kind.name(row)]))}"${chosen.has(id) ? ' checked' : ''}></label>` : ''}</div>`;
    }
    const head = () => column() ? `<div class="wl-c wl-pick" role="columnheader" data-p="0"><label><input type="checkbox" data-f="pick-all" data-pick-all aria-label="${th('选择列出的全部')}"></label></div>` : '';

    function toggle(id, on, range) {
      const drawn = list.drawn(), from = range && last !== undefined ? drawn.indexOf(last) : -1, to = drawn.indexOf(id);
      const ids = from < 0 || to < 0 ? [id] : drawn.slice(Math.min(from, to), Math.max(from, to) + 1);
      for (const one of ids) { const row = list.rowOf(one); if (!row || !may(row)) continue; if (on) chosen.set(one, kind.name(row)); else chosen.delete(one); }
      last = id;
    }
    function all(on) { for (const row of list.found().filter(may)) if (on) chosen.set(String(row.id), kind.name(row)); else chosen.delete(String(row.id)); }
    function clear() { chosen.clear(); choosing = false; last = undefined; }

    const button = (act, label, { icon, cls = '', disabled } = {}) => `<button type="button" class="btn sm ${cls}" data-f="bulk-${act}" data-bulk="${act}"${disabled ? ' disabled' : ''}>${icon ? ic(icon) : ''}<span>${esc(label)}</span></button>`;
    function barItems() {
      const rows = rowsOf(), acts = own.acts(rows), shown = acts.slice(0, SHOWN()), rest = acts.length > shown.length || PHONE.matches;
      const hidden = [...chosen.keys()].filter(id => !list.drawn().includes(id)).length, open = list.found().filter(may).filter(({ id }) => !chosen.has(String(id))).length;
      const off = !chosen.size || starting || Boolean(job && !job.endedAt);
      return [
        { key: 'count', html: `<span class="wl-picked-n" role="status"><b>${esc(chosen.size ? t('已选 {0} 个', [chosen.size]) : t('选几个'))}</b>${hidden ? ` <small>${esc(t('{0} 个没显示', [hidden]))}</small>` : ''}</span>` },
        ...(open && !PHONE.matches ? [{ key: 'all', html: button('all', t('全选 {0} 个', [list.found().filter(may).length])) }] : []),
        ...shown.map(act => ({ key: 'act:' + act.id, html: button('act:' + act.id, act.label, { icon: act.icon, cls: act.danger ? 'danger' : '', disabled: off }) })),
        ...(rest ? [{ key: 'more', html: `<button type="button" class="icon-btn" data-f="bulk-more" data-bulk="more" aria-haspopup="menu" aria-label="${th('更多操作')}">${ic('more')}</button>` }] : []),
        { key: 'none', html: `<button type="button" class="icon-btn" data-f="bulk-none" data-bulk="none" aria-label="${th('不选了')}" title="${th('不选了')}">${ic('x')}</button>` }
      ];
    }
    function menu(anchor) {
      const acts = own.acts(rowsOf()), found = list.found().filter(may), open = found.some(({ id }) => !chosen.has(String(id)));
      ctx.openMenu(anchor, [
        ...(chosen.size ? acts.slice(SHOWN()).map(act => ({ label: act.label, icon: act.icon, danger: act.danger, run: () => begin(act) })) : []),
        open ? { label: t('全选 {0} 个', [found.length]), icon: 'check', run: () => { all(true); list.draw(); } } : { label: t('全部不选'), icon: 'x', run: () => { chosen.clear(); list.draw(); } }
      ]);
    }

    const wordsOf = act => act.startsWith('undo-') ? n => t('撤销了 {0} 个', [n]) : own.acts([]).concat(own.others || []).find(({ id }) => id === act)?.done || (n => t('办好了 {0} 个', [n]));
    function resultItems() {
      if (!job) return [];
      const kept = job.items.filter(({ state }) => state === 'kept'), done = job.items.filter(({ state }) => state === 'done').length;
      if (!job.endedAt) return [{ key: 'run', html: `<div class="wl-result" role="status"><b>${esc(t('正在处理：{0} / {1}', [done + kept.length, job.items.length]))}</b><small>${th('关掉这一页也会做完。')}</small></div>` }];
      const reasons = new Map();
      for (const item of kept) { const why = reasonOf(item); reasons.set(why, [...reasons.get(why) || [], item.name]); }
      const again = kept.filter(({ reason }) => !SETTLED.has(reason)), more = own.more?.(job) || [];
      return [{ key: 'done', html: `<div class="wl-result${kept.length ? ' kept' : ''}" role="status"><div class="wl-result-top"><b>${esc([done ? wordsOf(job.act)(done) : '', kept.length ? t('{0} 个没动', [kept.length]) : ''].filter(Boolean).join(' · '))}</b>
        ${done && job.canUndo ? button('undo', t('撤销')) : ''}${again.length && !job.act.startsWith('undo-') ? button('again', t('再试这 {0} 个', [again.length])) : ''}${more.map((one, index) => button('extra:' + index, one.label, { cls: one.danger ? 'danger' : '' })).join('')}
        <button type="button" class="icon-btn" data-f="bulk-dismiss" data-bulk="dismiss" aria-label="${th('知道了，收起')}" title="${th('知道了，收起')}">${ic('x')}</button></div>
        ${reasons.size ? `<dl>${[...reasons].map(([why, names]) => `<div><dt>${esc(why)}</dt><dd>${names.map(name => `<span translate="no">${esc(name)}</span>`).join('')}</dd></div>`).join('')}</dl>` : ''}</div>` }];
    }

    /** After each drawing of the list. */
    function draw() {
      const root = list.root(), bar = root?.querySelector('.wl-picked');
      if (!bar) return;
      // Where the names of the columns have no row of their own, the bar has one, and stays until it is sent away.
      if (chosen.size && list.narrow()) choosing = true;
      const shown = usable() && (choosing || chosen.size > 0);
      bar.hidden = !shown;
      root.toggleAttribute('data-picking', column());
      root.toggleAttribute('data-picked', shown);
      patch(bar, shown ? barItems() : []);
      document.documentElement.style.setProperty('--pick-h', shown && PHONE.matches ? bar.offsetHeight + 8 + 'px' : '0px');
      const choose = root.querySelector('.wl-choose');
      choose.hidden = !usable() || column();
      const box = root.querySelector('[data-pick-all]');
      if (box) { const found = list.found().filter(may), some = found.filter(({ id }) => chosen.has(String(id))).length; box.checked = some > 0 && some === found.length; box.indeterminate = some > 0 && some < found.length; }
      patch(root.querySelector('.wl-results'), resultItems());
    }

    async function begin(act, rows = rowsOf(), options = {}) {
      if (act.own) { if (await act.own(rows) !== false) { clear(); list.draw(); } return; }
      if (act.ask) { const answer = await act.ask(rows); if (!answer) return; options = answer.options || {}; rows = answer.rows || rows; }
      await start(act.id, rows.map(row => ({ id: idOf(row), name: row.gone ? row.name : kind.name(row) })), options);
    }
    async function start(act, items, options) {
      starting = true; draw();
      try { job = await api.post('/api/bulk', { kind: own.kind, act, items, options }); clear(); }
      catch (error) { ctx.toast(error.reason === 'bulk-busy' ? t('上一批还没做完，等它做完再来。') : error.message); if (error.reason === 'bulk-busy') await look(); }
      finally { starting = false; }
      list.draw();
      await follow();
    }
    /** Until it is done; then the list is read again, and somebody who is further down hears of it. */
    async function follow() {
      clearTimeout(timer);
      if (!job || !ctx.active()) return;
      if (!job.endedAt) {
        await new Promise(resolve => { timer = setTimeout(resolve, POLL_MS); });
        if (!ctx.active()) return;
        await look();
        if (job?.endedAt) { await own.reload().catch(() => undefined); tell(); } else draw();
        return await follow();
      }
      draw();
    }
    function tell() {
      const place = list.root()?.querySelector('.wl-result');
      if (!place) return;
      const { bottom } = place.getBoundingClientRect();
      if (bottom < 0) ctx.toast(place.querySelector('b').textContent, { label: t('看结果'), run: () => list.root().querySelector('.wl-results').scrollIntoView({ block: 'center' }) });
    }
    async function look() { try { const { jobs } = await api.get('/api/bulk'); job = (jobs || []).find(item => item.kind === own.kind); } catch { /* asked again in a moment, or a Waymark without it */ } }
    async function settle(verb) { const { id } = job; job = verb === 'undo' ? await api.post(`/api/bulk/${id}/undo`) : (await api.post(`/api/bulk/${id}/dismiss`), undefined); draw(); await follow(); }

    /** What a press here does, or nothing when it was not for this part of the list. Asked before the event is over. */
    function press(event) {
      const at = selector => event.target.closest?.(selector), change = work => () => { work(); list.draw(); };
      if (at('[data-choose]')) return change(() => { choosing = true; });
      if (at('[data-pick]')) { const box = at('[data-pick]'), on = box.checked; return change(() => toggle(box.dataset.pick, on, event.shiftKey)); }
      // Beside the box is the box: a press that misses it by a hair is not meant for the row. The label passes it on.
      if (at('.wl-pick label') && !at('input')) return () => undefined;
      if (at('[data-pick-all]')) { const on = at('[data-pick-all]').checked; return change(() => all(on)); }
      const button = at('[data-bulk]');
      if (button) {
        const [what, which] = button.dataset.bulk.split(':');
        return {
          all: change(() => all(true)), none: change(clear), more: () => menu(button), act: () => begin(own.acts(rowsOf()).find(({ id }) => id === which)), extra: () => own.more(job)[Number(which)].run(start),
          again: () => start(job.act, job.items.filter(({ state, reason }) => state === 'kept' && !SETTLED.has(reason)).map(({ id, name }) => ({ id, name })), job.options)
        }[what] || (() => settle(what));
      }
      // While choosing with a finger, the whole row is the box.
      const row = choosing && !MOUSE.matches && !at('button') && at('.wl-table [data-row]');
      if (!row) return undefined;
      event.preventDefault();
      return change(() => toggle(row.dataset.row, !chosen.has(row.dataset.row)));
    }

    return {
      cell, head, column, draw, press,
      /** Escape gives up choosing before it closes anything else. */
      escape() { if (!choosing && !chosen.size) return false; clear(); list.draw(); return true; },
      /** What is still at work, or was done while this page was closed. */
      async resume() { await look(); if (job) await follow(); }
    };
  }

  window.WaymarkBulk = { create };
})();
