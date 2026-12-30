// One automation on one page (#481): when it runs, what came of it last, and every run, whoever or whatever began it. The
// page of automations (console-recipes.js) shows it for ?open=<id>. Its timers are the schedules of the page of schedules
// and are changed with the same calls, so both pages say the same at once.
(function () {
  'use strict';

  const { t, th } = window.WaymarkI18n;
  const { esc } = window.AgentLabels;
  const { ago, clock } = window.WaymarkList;
  const at = encodeURIComponent;

  /** When it runs next, or why it does not. */
  function nextOf(plan) {
    const { nextText, overdue } = window.WaymarkSchedules;
    return !plan.enabled ? t('已暂停') : plan.last?.status === 'running' ? t('正在运行…') : plan.nextAt && !overdue(plan) ? t('下次 {0}', [clock(plan.nextAt, plan.timezone)]) : nextText(plan);
  }
  function timerHtml(plan, recipe, told) {
    const said = window.WaymarkWhen.said(plan), named = plan.name !== recipe.name, busy = plan.last?.status === 'running', { last } = plan, id = ` data-id="${esc(plan.id)}"`;
    // What is told whole beside it is not said again.
    const came = last && !busy && told?.schedule !== plan.id ? last.summary || window.WaymarkSchedules.why(last) : '';
    return `<div class="rc-timer" data-plan="${esc(plan.id)}"><div class="rc-timer-head"><a href="#/schedules?open=${at(plan.id)}"${named ? ' translate="no"' : ''}>${esc(named ? plan.name : said)}</a>
        <label class="switch"><input type="checkbox" role="switch" data-rc="turn"${id}${plan.enabled ? ' checked' : ''} aria-label="${th('启用定时运行')}: ${esc(plan.name)}"><span></span></label></div>
      <small class="muted">${esc([named ? said : '', nextOf(plan)].filter(Boolean).join(' · '))}</small>
      ${came ? `<p${last.status === 'failed' ? ' class="bad"' : ''}><small class="muted">${esc(ago(last.latestAt || last.at))}</small> <span translate="no">${esc(came)}</span></p>` : ''}
      <div class="pz-acts"><button class="btn sm" data-rc="plan-run"${id}${busy ? ' disabled' : ''}>${th('现在跑一次')}</button><button class="btn sm ghost" data-rc="plan-edit"${id}>${th('编辑')}</button></div></div>`;
  }
  /** So many timers and so many runs are gone through by eye; the others are a press away. */
  const TIMERS = 4, FEW = 8;
  const timersHtml = (recipe, plans, told) => `<div class="card rc-timers">${plans.length ? '' : `<p class="muted">${th('现在只在你点了以后才跑。')}</p>`}${plans.slice(0, TIMERS).map(plan => timerHtml(plan, recipe, told)).join('')}
    ${plans.length > TIMERS ? `<details class="rc-older"><summary>${esc(t('另外 {0} 个', [plans.length - TIMERS]))}</summary>${plans.slice(TIMERS).map(plan => timerHtml(plan, recipe, told)).join('')}</details>` : ''}${recipe.strategy ? '' : `<button class="btn sm rc-timer-add" data-rc="schedule" data-id="${esc(recipe.id)}">${plans.length ? th('再加一个…') : th('让它自己定时跑…')}</button>`}</div>`;

  /** A timer that is called like its automation is called by when it runs. */
  const nameOf = (plan, recipe) => plan.name === recipe.name ? window.WaymarkWhen.said(plan) : plan.name;
  /** Who or what began a run: a timer, or somebody by hand. */
  function begunBy(run, plans, recipe) {
    const plan = plans.find(({ id }) => id === run.schedule);
    return plan ? nameOf(plan, recipe) : run.schedule ? t('定时') : t('手动');
  }
  /** What a run left, below what the list says of it. `before`: the last one that went well, where this one did not. */
  function leftHtml(run, before, ic) {
    const { blocks = [] } = run.report ?? {}, files = run.files ?? [], address = `/api/recipes/runs/${at(run.run)}`;
    return `${blocks.length || files.length ? `<div class="rc-left">${window.WaymarkResults.html({ mode: 'recipe', result: { blocks }, files }, { ic, files: `${address}/files` })}</div>` : ''}
      ${run.rows || blocks.length ? `<div class="pz-acts"><button type="button" class="btn sm" data-export="${esc(address)}">${ic('download')}${th('导出全部')}</button></div>` : ''}
      ${before ? `<div class="rc-before"><p><b>${th('上次成功')}</b> <small class="muted">${esc(ago(before.endedAt || before.startedAt))}</small> <span translate="no">${esc(before.report?.summary ?? '')}</span></p><button class="btn sm ghost" data-rc="found" data-run="${esc(before.run)}">${th('看结果')}</button></div>` : ''}`;
  }

  /**
   * What stands in each of the four places of the page, as keyed parts (patch.js). On a phone the timers come before the
   * last run, whose table may be long. `told`: the run that is told whole.
   * `more`: there may be older runs than those that were read. `runCard` draws a run as the list of all automations does.
   */
  function places(recipe, { plans: all, runs, told, more, ic }, { runCard, headHtml }) {
    const plans = all.filter(plan => plan.recipe?.id === recipe.id), going = runs.filter(({ status }) => status === 'running'), over = runs.filter(({ status }) => status !== 'running');
    // Under the name of the automation, the name of a run is who or what began it.
    const card = run => runCard(run, { ...recipe, name: begunBy(run, plans, recipe) });
    const part = (key, title, html) => ({ key, html: `<section><h2 class="sec">${title}</h2>${html}</section>` });
    const newest = told && over[0]?.run === told.run, rest = newest ? over.slice(1) : over, older = rest.slice(FEW);
    // The one right below it is seen anyway.
    const well = told && told.status !== 'succeeded' ? over.find(({ status, startedAt }) => status === 'succeeded' && startedAt < told.startedAt) : undefined, before = well === rest[0] ? undefined : well;
    const list = `<div class="card rc-runs">${rest.slice(0, FEW).map(card).join('')}${older.length ? `<details class="rc-older"><summary>${esc(t('更早的 {0} 次', [older.length]))}</summary>${older.map(card).join('')}${more ? `<button class="btn sm ghost" data-rc="older">${th('再往前看')}</button>` : ''}</details>` : ''}</div>`;
    return {
      top: [{ key: 'head', html: headHtml(recipe) }],
      last: [...(going.length ? [part('now', th('正在运行'), `<div class="card rc-runs rc-top">${going.map(card).join('')}</div>`)] : []), ...(told ? [part('told:' + told.run, newest ? th('上次运行') : th('这次运行'), `<div class="card rc-runs rc-told">${card({ ...told, whole: true })}${leftHtml(told, before, ic)}</div>`)] : going.length ? [] : [part('none', th('上次运行'), `<p class="card muted rc-none">${th('还没有运行过。')}</p>`)])],
      side: recipe.installed || recipe.strategy || recipe.mounted ? [part('timers', th('什么时候跑'), timersHtml(recipe, plans, newest ? told : undefined))] : [],
      runs: rest.length ? [part('runs', newest ? th('更早的运行') : th('运行记录'), list)] : []
    };
  }

  window.WaymarkAutomation = { places, linkTo: id => '#/automations?open=' + at(id) };
})();
