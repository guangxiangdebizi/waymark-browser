// Automations (#94): ready-made strategies that collect and say what is new (#330), and recipes that act on a site. Pick
// one, fill in its form (console-recipe-form.js), run it now or by the clock, and read what came of it. A run that acts
// stops at the draft unless the person allows more for that run; a running one shows how far it is and can be stopped.
// Data: /api/recipes (src/web/recipeRoutes.ts), /api/schedules; update and roll back: /api/plaza.
(function () {
  'use strict';

  const { locale, t, th } = window.WaymarkI18n;
  const { esc } = window.AgentLabels;
  const { ago } = window.WaymarkList;
  const { inWords, ask, statusName, grantText, needsGrant, EFFECTS } = window.WaymarkRecipeForm;
  const effectName = effect => ({ read: t('只读'), draft: t('草稿'), publish: t('发布'), delete: t('删除'), pay: t('付款') }[effect] ?? effect);
  const STATUS_CLASS = { succeeded: 'ok', gated: 'on', running: 'on', check_failed: 'warn', needs_look: 'warn', failed: 'bad', stopped: '', interrupted: '' };
  const MARK = { done: '✓', running: '…', gated: '⏸', failed: '✗', stopped: '■', waiting: '·' };
  const badge = (text, cls = '') => `<span class="pz-badge ${cls}">${esc(text)}</span>`;
  const duration = ms => ms === undefined ? '' : ms < 60_000 ? t('{0} 秒', [Math.round(ms / 100) / 10]) : t('{0} 分钟', [Math.round(ms / 6000) / 10]);
  const when = at => at ? window.WaymarkI18n.at(at) : '';
  const runInWords = (run, recipe) => ({ ...run, phases: run.phases.map(phase => ({ ...phase, title: recipe?.phases.find(item => item.name === phase.name)?.title ?? phase.title })) });

  /** Going on with the same text ends the same way. */
  const textRefused = run => run.status === 'failed' && run.error?.reason === 'CONTENT_REFUSED';
  /** What comes next, in the person's language (the record's own `next` is for the CLI and agents). */
  function nextText(run) {
    const open = run.phases.find(phase => phase.status !== 'done'), title = open ? open.title || open.name : '';
    if (run.alreadyDone) return t('这件事已经做过了，没有重做。要再做一次，请明确要求。');
    if (run.stands && !['gated', 'needs_look'].includes(run.status)) return t(run.status === 'succeeded' ? '{0} 没放行，可能要做人机验证。页面还开着：点“去处理”，做完再运行一次。' : '{0} 没放行，可能要做人机验证。页面还开着：点“去处理”，做完再点“继续”。', [new URL(run.stands.origin).hostname]);
    if (!open) return '';
    if (textRefused(run)) return t('“{0}”的文字没有通过内容检查。改过文字再运行一次；文字不改，每次都会停在这里。', [run.error.field]);
    if (run.status === 'gated') return t('停在“{0}”之前：这一步会{1}，这次只允许到{2}。你允许后从这里继续，前面的不重做。', [title, effectName(open.effect), effectName(run.grant)]);
    if (run.status === 'needs_look') return t('“{0}”在中断前可能已经做了。请到网站上看一眼，再告诉我有没有发生。', [title]);
    if (['failed', 'stopped', 'interrupted', 'check_failed'].includes(run.status)) return t('点“继续”从“{0}”接着做，前面做完的步骤不会重做。', [title]);
    return '';
  }
  const phaseNote = phase => phase.status === 'gated' ? t('要允许“{0}”', [effectName(phase.effect)]) : phase.status === 'done' && phase.note ? t('已经发生过，没有重做') : '';

  function permissionText(permission) {
    if (permission.startsWith('origin:')) return t('打开 {0}', [permission.slice(7)]);
    return { read: t('读取网页'), write: t('在网页上操作（点击、填写、提交）'), upload: t('上传文件'), code: t('在 Waymark 里运行代码') }[permission] ?? permission;
  }

  // ---------------------------------------------------------------------------------------------- strategies
  const planText = ({ interval, days, time }) => !interval ? `${days.length === 7 ? t('每天') : days.map(n => new Date(2024, 0, n).toLocaleDateString(locale, { weekday: 'short' })).join(' ')} ${time}`
    : interval.unit === 'days' ? interval.every === 1 ? t('每 24 小时') : t('每 {0} 天', [interval.every]) : interval.every === 1 ? t('每小时') : t('每 {0} 小时', [interval.every]);
  /** One that was set up: what it watches, when, and what it said last. */
  const setupHtml = plan => `<a class="rc-setup" href="#/schedules?open=${encodeURIComponent(plan.id)}"><b translate="no">${esc(plan.name)}</b><small class="muted">${esc([plan.enabled ? planText(plan) : t('已暂停'), plan.last ? ago(plan.last.latestAt || plan.last.at) : ''].filter(Boolean).join(' · '))}</small>
    ${plan.last?.status === 'running' ? `<span>${th('正在看…')}</span>` : plan.last?.summary ? `<span translate="no">${esc(plan.last.summary)}</span>` : plan.last ? `<span class="bad">${esc(window.WaymarkSchedules.why(plan.last))}</span>` : ''}</a>`;

  function strategyCard(recipe, plans) {
    const mine = plans.filter(plan => plan.recipe?.id === recipe.id);
    return `<article class="card rc-card rc-strategy"><div class="rc-head"><h3>${esc(recipe.name)}</h3><button class="btn sm primary" data-rc="setup" data-id="${esc(recipe.id)}">${mine.length ? th('再加一个…') : th('填一下就用…')}</button></div>
      <p>${esc(recipe.description)}</p>${recipe.places?.length > 1 ? `<p class="rc-places" translate="no">${esc(recipe.places.join(t('、')))}</p>` : ''}
      ${mine.length ? `<div class="rc-setups">${mine.map(setupHtml).join('')}</div>` : ''}</article>`;
  }

  /** A run that collects: how far it is, or the sentence it ended with. */
  function strategyRun(run, recipe, plans) {
    const { done = 0, total = 0, now = '' } = run.counted ?? {}, running = run.status === 'running', nothing = run.error?.reason === 'NOTHING_READ', about = run.about ?? [], plan = plans.find(({ id }) => id === run.schedule);
    // It begins anew each time, so there is nothing to go on with.
    const came = run.status === 'interrupted' ? t('没跑完') : nothing ? t('一个都没读到') : statusName(run.status);
    return `<div class="rc-run" data-run="${esc(run.run)}"><div class="rc-run-main"><b>${esc(plan?.name ?? recipe.name)}</b> ${running || run.status === 'succeeded' ? '' : badge(came, STATUS_CLASS[run.status] ?? '')}
      <small class="muted">${about.length && !plan ? `<span translate="no">${esc(about.slice(0, 3).join(t('、')))}</span>${about.length > 3 ? ` ${esc(t('等 {0} 个', [about.length]))}` : ''} · ` : ''}${esc([when(run.startedAt), duration(run.durationMs)].filter(Boolean).join(' · '))}</small>
      ${running ? `<p class="rc-now" role="status">${total ? esc(t('看了 {0}/{1}', [done, total])) : th('正在打开网页…')}${now ? ` · <span translate="no">${esc(now)}</span>` : ''}</p><progress max="${total || 1}" value="${done}" aria-label="${th('进度')}"></progress>`
        : run.report ? `<p class="rc-said" translate="no">${esc(run.report.summary)}</p>` : ''}
      ${run.error && !nothing ? `<p class="pz-fail">${esc(run.error.message)}</p>` : ''}</div>
      <div class="pz-acts">${running ? `<button class="btn sm danger" data-rc="stop" data-run="${esc(run.run)}">${th('停止')}</button>`
        : `${run.report ? `<button class="btn sm" data-rc="found" data-run="${esc(run.run)}">${th('看结果')}</button>` : ''}<button class="btn sm ghost" data-rc="again" data-run="${esc(run.run)}">${th('再来一次…')}</button>`}</div></div>`;
  }

  // ---------------------------------------------------------------------------------------------- other recipes
  function phaseLine(recipe) {
    return `<ol class="rc-phases">${recipe.phases.map(phase => `<li>${esc(phase.title || phase.name)} ${badge(effectName(phase.effect), needsGrant(phase.effect) ? 'warn' : '')}</li>`).join('')}</ol>`;
  }

  function recipeCard(recipe) {
    const installed = recipe.installed, top = recipe.effects;
    const acts = !installed ? `<button class="btn sm primary" data-rc="install" data-id="${esc(recipe.id)}">${th('安装…')}</button>`
      : [`<button class="btn sm primary" data-rc="run" data-id="${esc(recipe.id)}">${th('运行…')}</button>`, `<button class="btn sm" data-rc="schedule" data-id="${esc(recipe.id)}">${th('定时…')}</button>`,
        recipe.update ? `<button class="btn sm" data-rc="update" data-id="${esc(recipe.id)}">${th('更新到 v{0}…', [recipe.version])}</button>` : '',
        installed.previous ? `<button class="btn sm ghost" data-rc="rollback" data-id="${esc(recipe.id)}">${th('回滚到 v{0}', [installed.previous])}</button>` : ''].join('');
    return `<article class="card rc-card"><div class="rc-head"><h3>${esc(recipe.name)} <small class="muted">v${esc(installed?.version ?? recipe.version)}</small></h3>${installed && !recipe.ready ? badge(t('已安装'), 'ok') : ''}</div>
      <p>${esc(recipe.description)}</p>
      <div class="pz-badges">${badge(t('最多到：{0}', [effectName(top)]), needsGrant(top) ? 'warn' : 'on')}${recipe.sites.map(site => badge(site)).join('')}${recipe.signIn ? badge(t('要登录 {0}', [recipe.signIn])) : ''}</div>
      ${needsGrant(top) ? `<p class="muted rc-note">${th('默认停在草稿；要{0}，每次运行或每个定时任务都要你允许。', [grantText(top)])}</p>` : ''}
      ${phaseLine(recipe)}<div class="pz-acts">${acts}</div></article>`;
  }

  function runCard(run, { recipes, plans }) {
    const recipe = recipes.find(item => item.id === run.recipe.id), name = recipe?.name ?? run.recipe.id;
    if (recipe?.strategy) return strategyRun(run, recipe, plans);
    const failed = run.checks.filter(check => !check.ok);
    const buttons = [
      run.status === 'running' ? `<button class="btn sm danger" data-rc="stop" data-run="${esc(run.run)}">${th('停止')}</button>` : '',
      run.status === 'gated' && recipe ? `<button class="btn sm primary" data-rc="grant" data-run="${esc(run.run)}" data-effect="${esc(recipe.effects)}">${th('允许{0}并继续', [grantText(recipe.effects)])}</button>` : '',
      run.status === 'needs_look' ? `<button class="btn sm" data-rc="seen" data-run="${esc(run.run)}" data-phase="${esc(run.phase)}">${th('已经发生了')}</button><button class="btn sm" data-rc="unseen" data-run="${esc(run.run)}" data-phase="${esc(run.phase)}">${th('没有发生，继续')}</button>` : '',
      run.stands ? `<button class="btn sm primary" data-rc="stands" data-page="${esc(run.stands.page)}">${th('去处理')}</button>` : '',
      ['failed', 'stopped', 'interrupted', 'check_failed'].includes(run.status) && !textRefused(run) ? `<button class="btn sm" data-rc="resume" data-run="${esc(run.run)}">${th('继续')}</button>` : '',
      `<button class="btn sm ghost" data-rc="receipt" data-run="${esc(run.run)}">${th('验收单')}</button>`].join('');
    return `<div class="rc-run" data-run="${esc(run.run)}"><div class="rc-run-main">
      <b>${esc(name)}</b> ${badge(statusName(run.status), STATUS_CLASS[run.status] ?? '')}
      <small class="muted">${esc(when(run.startedAt))}${run.durationMs !== undefined ? ' · ' + esc(duration(run.durationMs)) : ''} · ${esc(run.profile)}</small>
      <div class="rc-steps">${run.phases.map(phase => `<span class="rc-step ${esc(phase.status)}" title="${esc(effectName(phase.effect))}">${MARK[phase.status] ?? '·'} ${esc(phase.title || phase.name)}</span>`).join('')}</div>
      ${run.status === 'running' && run.phase ? `<p class="rc-now" role="status">${th('正在：{0}', [run.phases.find(phase => phase.name === run.phase)?.title || run.phase])}</p>` : ''}
      ${failed.length ? `<p class="pz-fail" role="alert">${failed.map(check => esc(t('{0}：页面上是 {1}，应为 {2}', [check.field, JSON.stringify(check.actual), JSON.stringify(check.expected)]))).join('<br>')}</p>` : ''}
      ${run.sites ? `<p class="muted">${Object.entries(run.sites).map(([site, tally]) => esc(t('{0}：读了 {1}/{2}，失败 {3}，被拒 {4}，作品 {5} 条', [site, tally.read, tally.due, tally.failed, tally.refused, tally.works]))).join(' · ')}</p>` : ''}
      ${nextText(run) ? `<p class="rc-next">${esc(nextText(run))}</p>` : ''}</div><div class="pz-acts">${buttons}</div></div>`;
  }

  function receiptBody(run) {
    const acts = run.phases.some(phase => phase.effect !== 'read');
    const rows = [[t('状态'), statusName(run.status)], ...(acts ? [[t('允许到'), effectName(run.grant) + (run.grantedBy ? ` (${run.grantedBy})` : '')]] : []), [t('开始'), when(run.startedAt)], [t('用时'), duration(run.durationMs)]];
    return `<dl class="rc-dl">${rows.map(([key, value]) => `<dt>${esc(key)}</dt><dd>${esc(value)}</dd>`).join('')}</dl>
      <h4>${th('步骤')}</h4><ul class="pz-perms">${run.phases.map(phase => `<li>${MARK[phase.status] ?? '·'} ${esc(phase.title || phase.name)} · ${esc(effectName(phase.effect))}${phase.ms ? ' · ' + esc(duration(phase.ms)) : ''}${phaseNote(phase) ? ' · ' + esc(phaseNote(phase)) : ''}</li>`).join('')}</ul>
      ${run.checks.length ? `<h4>${th('读回检查')}</h4><ul class="pz-perms">${run.checks.map(check => `<li>${check.ok ? '✓' : '✗'} ${esc(check.field)}${check.ok ? '' : ` · ${esc(JSON.stringify(check.actual))} ≠ ${esc(JSON.stringify(check.expected))}`}${check.screenshot ? ` · <a href="/api/recipes/runs/${encodeURIComponent(run.run)}/screenshots/${encodeURIComponent(check.screenshot)}" target="_blank" rel="noopener">${th('截图')}</a>` : ''}</li>`).join('')}</ul>` : ''}
      ${Object.keys(run.fields || {}).length ? `<h4>${th('结果')}</h4><dl class="rc-dl">${Object.entries(run.fields).map(([key, value]) => `<dt>${esc(key)}</dt><dd>${esc(value ?? '—')}</dd>`).join('')}</dl>` : ''}
      ${run.rows ? `<p>${th('读到 {0} 行', [run.rows.count])}</p>` : ''}
      ${run.sites ? `<ul class="pz-perms">${Object.entries(run.sites).map(([site, tally]) => `<li>${esc(t('{0}：读了 {1}/{2}，失败 {3}，被拒 {4}，作品 {5} 条', [site, tally.read, tally.due, tally.failed, tally.refused, tally.works]))}${tally.newest ? ' · ' + esc(t('最新作品：{0}', [new Date(tally.newest).toLocaleDateString()])) : ''}</li>`).join('')}</ul>` : ''}
      ${run.sites ? Object.entries(run.sites).filter(([, tally]) => tally.missed.length).map(([site, tally]) => `<h4>${esc(t('{0} 没读到', [site]))}</h4><ul class="pz-perms" translate="no">${tally.missed.map(item => `<li>${esc(item)}</li>`).join('')}</ul>`).join('') : ''}
      ${run.error ? `<p class="pz-fail">${esc(run.error.message)}</p>` : ''}${nextText(run) ? `<p>${esc(nextText(run))}</p>` : ''}`;
  }

  /** So many are gone through by eye. */
  const FEW = 4;
  /** The newest are what one looks for; the others are a press away. */
  const runsHtml = (runs, data, open) => `${runs.slice(0, FEW).map(run => runCard(run, data)).join('')}${runs.length > FEW ? `<details class="rc-older"${open ? ' open' : ''}><summary>${esc(t('更早的 {0} 次', [runs.length - FEW]))}</summary>${runs.slice(FEW).map(run => runCard(run, data)).join('')}</details>` : ''}`;
  function pageHtml(data, filter) {
    const strategies = data.recipes.filter(recipe => recipe.strategy), others = data.recipes.filter(recipe => !recipe.strategy);
    const sites = [...new Set(others.flatMap(recipe => recipe.sites))].sort();
    const shown = others.filter(recipe => (!filter.site || recipe.sites.includes(filter.site)) && (!filter.effect || recipe.effects === filter.effect));
    // What somebody has started here is what they wait for, so it stays on top with what came of it.
    const running = data.runs.filter(run => run.status === 'running'), top = data.runs.filter(run => run.status === 'running' || filter.mine.has(run.run)), over = data.runs.filter(run => !top.includes(run));
    return `<div class="pz rc"><div class="page-head"><h1 class="page">${th('自动化')}</h1>
      <p class="lede">${th('挑一个，填一下，马上就能用。采集类不用登录任何账号。')}</p></div>
      <p class="pz-alert" role="alert" hidden></p>
      ${top.length ? `<h2 class="sec">${running.length ? th('正在运行') : th('刚跑完')}</h2><div class="card rc-runs rc-top">${top.map(run => runCard(run, data)).join('')}</div>` : ''}
      ${strategies.length ? `<h2 class="sec">${th('现成的采集')}</h2><div class="rc-grid">${strategies.map(recipe => strategyCard(recipe, data.plans)).join('')}</div>` : ''}
      ${over.length ? `<h2 class="sec">${th('运行记录')}</h2><div class="card rc-runs">${runsHtml(over, data, filter.older)}</div>` : ''}
      <h2 class="sec">${th('其他自动化')}</h2>
      ${others.length > FEW ? `<div class="rc-filters"><label class="rc-field"><span>${th('网站')}</span><select class="select" data-filter="site"><option value="">${th('全部网站')}</option>${sites.map(site => `<option${site === filter.site ? ' selected' : ''}>${esc(site)}</option>`).join('')}</select></label>
        <label class="rc-field"><span>${th('最多到')}</span><select class="select" data-filter="effect"><option value="">${th('不限')}</option>${EFFECTS.map(effect => `<option value="${effect}"${effect === filter.effect ? ' selected' : ''}>${esc(effectName(effect))}</option>`).join('')}</select></label></div>` : ''}
      <div class="rc-grid">${shown.map(recipeCard).join('') || `<p class="muted">${th('没有符合的自动化。它们随 Waymark 自带，也可以放在插件文件夹里，或者把保存的脚本存成自动化。')}</p>`}</div></div>`;
  }

  window.WaymarkRecipes = async ctx => {
    const { api, active, paint, dialog, toast, ic, showTab } = ctx;
    let data, timer, painted, revision = 0;
    const filter = { site: '', effect: '', older: false, mine: new Set() };
    const recipeOf = id => data.recipes.find(item => item.id === id), runOf = id => data.runs.find(item => item.run === id);
    /** `asked`: by somebody, and not by the clock. Then what is shown is painted anew in any case. */
    async function load(asked = true) {
      const ticket = ++revision, latest = () => active() && ticket === revision;
      clearTimeout(timer);
      try {
        const [fresh, schedules] = await Promise.all([api.get(`/api/recipes?lang=${encodeURIComponent(document.documentElement.lang)}`), api.get('/api/schedules').catch(() => ({ items: [], profiles: [] }))]);
        if (!latest()) return;
        data = { recipes: fresh.recipes.map(inWords), runs: [], plans: (schedules.items ?? []).filter(plan => plan.recipe), profiles: schedules.profiles ?? [] };
        data.runs = fresh.runs.map(run => runInWords(run, recipeOf(run.recipe.id)));
        show(asked);
      } finally {
        // While a run goes on, its phase is shown as it changes. At other times only a schedule can have begun one.
        const busy = data && (data.runs.some(run => run.status === 'running') || data.plans.some(plan => plan.last?.status === 'running'));
        if (latest()) timer = setTimeout(() => { if (active()) load(false).catch(() => undefined); }, busy ? 1500 : 15_000);
      }
    }
    function show(asked) {
      const html = pageHtml(data, filter);
      // Nothing new, or somebody is just choosing from a list: the page stays as it is under their hands.
      if (!asked && (html === painted || document.querySelector('.rc select:focus'))) return;
      if (!paint(html)) return;
      painted = html;
      const root = document.querySelector('.rc');
      root.onclick = click;
      // The page is painted anew while a run goes on, and what somebody has opened stays open.
      root.addEventListener('toggle', event => { if (event.target.matches('.rc-older')) filter.older = event.target.open; }, true);
      root.onchange = event => { const select = event.target.closest('[data-filter]'); if (select) { filter[select.dataset.filter] = select.value; load(); } };
    }
    const alertBox = message => { const box = document.querySelector('.rc .pz-alert'); if (box) { box.textContent = message; box.hidden = false; box.scrollIntoView({ block: 'center' }); } };

    /** What a strategy found: the sentence, the table one reads, and what lies behind it. */
    async function showFound(id) {
      const run = await api.get(`/api/recipes/runs/${encodeURIComponent(id)}`), { summary, blocks } = run.report, address = `/api/recipes/runs/${encodeURIComponent(id)}`;
      const shown = dialog({ title: recipeOf(run.recipe.id)?.name ?? run.recipe.id, wide: true, body: `<div class="sc-log"><p class="sc-summary" translate="no">${esc(summary)}</p>${window.WaymarkResults.html({ mode: 'recipe', result: { blocks } }, { ic, files: address })}
        <button type="button" class="btn sm" data-export>${ic('download')}${th('导出全部')}</button></div>`, actions: [{ label: t('知道了'), value: true }] });
      const log = document.querySelector('#layer .sc-log');
      log.onclick = event => { const wanted = event.target.closest('[data-export]'); if (wanted) window.WaymarkExport(ctx, wanted, address); };
      await shown;
    }

    async function changePackage(action, id, recipe) {
      const diff = action === 'update' ? await api.get(`/api/plaza/packages/${encodeURIComponent(id)}/diff`) : undefined;
      const body = action === 'install' ? `<p>${esc(recipe.description)}</p><p><b>${th('它会获得：')}</b></p><ul class="pz-perms">${recipe.permissions.map(item => `<li>${esc(permissionText(item))}</li>`).join('')}</ul>
        <p><b>${th('它分这几步：')}</b></p>${phaseLine(recipe)}<p class="muted">${th('装好后不会自己运行。')}</p>`
        : `<p>${th('从 v{0} 到 v{1}', [diff.from, diff.to])}</p>${diff.addedPermissions.length ? `<p><b>${th('新要的权限：')}</b></p><ul class="pz-perms">${diff.addedPermissions.map(item => `<li>${esc(permissionText(item))}</li>`).join('')}</ul>` : ''}${diff.changed.length ? `<p><b>${th('改动的设置：')}</b></p><ul class="pz-perms">${diff.changed.map(item => `<li>${esc(item)}</li>`).join('')}</ul>` : ''}<p class="muted">${recipe.effects === 'read' ? th('已有的定时任务会接着用新版本；换了大版本的，要编辑一下才会再跑。') : th('已有的定时任务要编辑一次，才会用新版本再跑。')}</p>`;
      const { value } = await dialog({ title: action === 'install' ? t('安装“{0}”？', [recipe.name]) : t('更新“{0}”？', [recipe.name]), body, wide: true, actions: [{ label: t('取消') }, { label: action === 'install' ? t('安装') : t('更新'), primary: true, value: true }] });
      if (!value) return false;
      if (action === 'install') await api.post(`/api/recipes/${encodeURIComponent(id)}/install`, {});
      else await api.post(`/api/plaza/packages/${encodeURIComponent(id)}/update`, { grant: recipe.permissions });
      toast(action === 'install' ? t('已安装') : t('已更新'));
      return true;
    }

    const started = made => { if (typeof made === 'string') filter.mine.add(made); return made; };
    async function run(button) {
      const { rc: action, id, run: runId } = button.dataset, recipe = id && recipeOf(id), at = `/api/recipes/runs/${encodeURIComponent(runId)}`;
      if (action === 'install' || action === 'update') return await changePackage(action, id, recipe);
      if (action === 'rollback') { await api.post(`/api/plaza/packages/${encodeURIComponent(id)}/rollback`); toast(t('已回滚')); }
      else if (['run', 'schedule', 'setup'].includes(action)) return started(await ask(ctx, recipe, { mode: action, profiles: data.profiles }));
      else if (action === 'again') { const before = runOf(runId); return started(await ask(ctx, recipeOf(before.recipe.id), { mode: 'setup', values: before.inputs, often: 'once' })); }
      else if (action === 'found') { await showFound(runId); return false; }
      else if (action === 'stop') await api.post(`${at}/stop`, {});
      else if (action === 'grant') {
        const { value } = await dialog({ title: t('允许这次运行{0}？', [grantText(button.dataset.effect)]), body: `<p>${th('读回检查都通过了。允许后它会从停下的地方继续，前面做过的不会重做。这一步做了就撤不回来。')}</p>`, actions: [{ label: t('取消') }, { label: t('允许并继续'), primary: true, value: true }] });
        if (!value) return false;
        await api.post(`${at}/resume`, { grant: button.dataset.effect });
      } else if (action === 'seen' || action === 'unseen') await api.post(`${at}/resume`, { looked: { phase: button.dataset.phase, happened: action === 'seen' } });
      else if (action === 'resume') await api.post(`${at}/resume`, {});
      else if (action === 'stands') { await showTab(Number(button.dataset.page)); return false; }
      else if (action === 'receipt') { const receipt = await api.get(at); await dialog({ title: t('验收单'), body: receiptBody(runInWords(receipt, recipeOf(receipt.recipe.id))), wide: true }); return false; }
      return true;
    }
    async function click(event) {
      const button = event.target.closest('[data-rc]');
      if (!button || button.disabled || !active()) return;
      button.disabled = true;
      try {
        const made = await run(button);
        if (made && active()) await load();
        if (typeof made === 'string') document.querySelector('.rc-top')?.scrollIntoView({ block: 'nearest' });
      }
      catch (error) { alertBox(error.message); }
      finally { button.disabled = false; }
    }
    paint('<div class="skeleton"></div>');
    try { await load(); } catch (error) { paint(`<div class="pz"><p role="alert">${esc(error.message)}</p></div>`); }
  };
})();
