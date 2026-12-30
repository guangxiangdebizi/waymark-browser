// Automations (#94): ready-made strategies that collect and say what is new (#330), and recipes that act on a site. Pick
// one, fill in its form (console-recipe-form.js), run it now or by the clock, and read what came of it. A run that acts
// stops at the draft unless the person allows more for that run; a running one shows how far it is and can be stopped.
// Data: /api/recipes (src/web/recipeRoutes.ts), /api/schedules; update and roll back: /api/plaza.
(function () {
  'use strict';

  const { t, th } = window.WaymarkI18n;
  const { esc, account, starter } = window.AgentLabels;
  const { ago } = window.WaymarkList;
  const { inWords, ask, statusName, grantText, draftActs, needsGrant, EFFECTS } = window.WaymarkRecipeForm;
  const mounted = window.WaymarkMounted;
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
  /** One that was set up: what it watches, when, and what it said last. */
  const setupHtml = plan => `<a class="rc-setup" href="#/schedules?open=${encodeURIComponent(plan.id)}"><b translate="no">${esc(plan.name)}</b><small class="muted">${esc([plan.enabled ? window.WaymarkWhen.said(plan) : t('已暂停'), plan.last ? ago(plan.last.latestAt || plan.last.at) : ''].filter(Boolean).join(' · '))}</small>
    ${plan.last?.status === 'running' ? `<span>${th('正在看…')}</span>` : plan.last?.summary ? `<span translate="no">${esc(plan.last.summary)}</span>` : plan.last ? `<span class="bad">${esc(window.WaymarkSchedules.why(plan.last))}</span>` : ''}</a>`;

  /** The name of an automation leads to the page of its own (console-automation.js). */
  const nameHtml = recipe => `<a href="${window.WaymarkAutomation.linkTo(recipe.id)}">${esc(recipe.name)}</a>`;
  const placesHtml = ({ places }) => places?.length > 1 ? `<p class="rc-places" translate="no">${esc(places.join(t('、')))}</p>` : '';
  const setupButton = (recipe, label) => `<button class="btn sm primary" data-rc="setup" data-id="${esc(recipe.id)}">${label}</button>`;
  function strategyCard(recipe, plans) {
    const mine = plans.filter(plan => plan.recipe?.id === recipe.id);
    return `<article class="card rc-card rc-strategy" data-id="${esc(recipe.id)}"><div class="rc-head"><h3>${nameHtml(recipe)}</h3>${setupButton(recipe, mine.length ? th('再加一个…') : th('填一下就用…'))}</div>
      <p>${esc(recipe.description)}</p>${placesHtml(recipe)}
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
        : `${run.report && !run.whole ? `<button class="btn sm" data-rc="found" data-run="${esc(run.run)}">${th('看结果')}</button>` : ''}<button class="btn sm ghost" data-rc="again" data-run="${esc(run.run)}">${th('再来一次…')}</button>`}</div></div>`;
  }

  // ---------------------------------------------------------------------------------------------- other recipes
  function phaseLine(recipe) {
    return `<ol class="rc-phases">${recipe.phases.map(phase => `<li>${esc(phase.title || phase.name)} ${badge(effectName(phase.effect), needsGrant(phase.effect) ? 'warn' : '')}</li>`).join('')}</ol>`;
  }

  /** `timer`: without it where the timers have a place of their own. */
  function recipeActs(recipe, timer = true) {
    const { installed } = recipe;
    return !installed ? `<button class="btn sm primary" data-rc="install" data-id="${esc(recipe.id)}">${th('安装…')}</button>`
      : [`<button class="btn sm primary" data-rc="run" data-id="${esc(recipe.id)}">${th('运行…')}</button>`, timer ? `<button class="btn sm" data-rc="schedule" data-id="${esc(recipe.id)}">${th('定时…')}</button>` : '',
        recipe.update ? `<button class="btn sm" data-rc="update" data-id="${esc(recipe.id)}">${th('更新到 v{0}…', [recipe.version])}</button>` : '',
        installed.previous ? `<button class="btn sm ghost" data-rc="rollback" data-id="${esc(recipe.id)}">${th('回滚到 v{0}', [installed.previous])}</button>` : ''].join('');
  }
  /** How far it goes, where, and in which steps. */
  function recipeFacts(recipe) {
    const top = recipe.effects;
    return `<div class="pz-badges">${badge(t('最多到：{0}', [effectName(top)]), needsGrant(top) ? 'warn' : 'on')}${recipe.sites.map(site => badge(site)).join('')}${recipe.signIn ? badge(t('要登录 {0}', [recipe.signIn])) : ''}</div>
      ${needsGrant(top) ? `<p class="muted rc-note">${th('默认停在草稿；要{0}，每次运行或每个定时任务都要你允许。', [grantText(top)])}</p>` : ''}
      ${phaseLine(recipe)}`;
  }
  function recipeCard(recipe) {
    const { installed } = recipe;
    return `<article class="card rc-card" data-id="${esc(recipe.id)}"><div class="rc-head"><h3>${nameHtml(recipe)} <small class="muted">v${esc(installed?.version ?? recipe.version)}</small></h3>${installed && !recipe.ready ? badge(t('已安装'), 'ok') : ''}</div>
      <p>${esc(recipe.description)}</p>
      ${recipeFacts(recipe)}<div class="pz-acts">${recipeActs(recipe)}</div></article>`;
  }
  /** The head of the page of one automation: what its card says, without its timers and runs. */
  function oneHead(recipe, plans, ic) {
    const mine = Boolean(recipe.mounted?.own), said = mine ? mounted.saidOf(recipe) : recipe.description;
    return `<div class="page-head"><a class="back" href="#/automations">${ic('back')}${th('自动化')}</a><div class="wl-top"><h1 class="page" tabindex="-1"${mine ? ' translate="no"' : ''}>${esc(recipe.name)}</h1><span class="wl-top-acts">${mine ? mounted.actsHtml(recipe, ic) : recipe.strategy ? setupButton(recipe, plans.some(plan => plan.recipe?.id === recipe.id) ? th('再加一个…') : th('填一下就用…')) : recipeActs(recipe, false)}</span></div>
      ${said ? `<p class="lede"${mine ? ' translate="no"' : ''}>${esc(said)}</p>` : ''}${mine ? mounted.placeHtml(recipe) : recipe.strategy ? placesHtml(recipe) : recipeFacts(recipe)}</div>`;
  }

  function runCard(run, { recipes, plans, profiles }) {
    const recipe = recipes.find(item => item.id === run.recipe.id), name = recipe?.name ?? run.recipe.name ?? run.recipe.id;
    if (recipe?.strategy) return strategyRun(run, recipe, plans);
    if (recipe?.mounted || run.programs) return mounted.runHtml(run, recipe ?? { name, gone: true }, plans, { badge, duration, when, STATUS_CLASS });
    const failed = run.checks.filter(check => !check.ok);
    const buttons = [
      run.status === 'running' ? `<button class="btn sm danger" data-rc="stop" data-run="${esc(run.run)}">${th('停止')}</button>` : '',
      draftActs(run, recipe?.effects),
      run.status === 'needs_look' ? `<button class="btn sm" data-rc="seen" data-run="${esc(run.run)}" data-phase="${esc(run.phase)}">${th('已经发生了')}</button><button class="btn sm" data-rc="unseen" data-run="${esc(run.run)}" data-phase="${esc(run.phase)}">${th('没有发生，继续')}</button>` : '',
      run.stands ? `<button class="btn sm primary" data-rc="stands" data-page="${esc(run.stands.page)}">${th('去处理')}</button>` : '',
      ['failed', 'stopped', 'interrupted', 'check_failed'].includes(run.status) && !textRefused(run) ? `<button class="btn sm" data-rc="resume" data-run="${esc(run.run)}">${th('继续')}</button>` : '',
      `<button class="btn sm ghost" data-rc="receipt" data-run="${esc(run.run)}">${th('验收单')}</button>`].join('');
    return `<div class="rc-run" data-run="${esc(run.run)}"><div class="rc-run-main">
      <b>${esc(name)}</b> ${badge(statusName(run.status), STATUS_CLASS[run.status] ?? '')}
      <small class="muted">${esc(when(run.startedAt))}${run.durationMs !== undefined ? ' · ' + esc(duration(run.durationMs)) : ''} · ${esc(account(run.profile, profiles))}</small>
      <div class="rc-steps">${run.phases.map(phase => `<span class="rc-step ${esc(phase.status)}" title="${esc(effectName(phase.effect))}">${MARK[phase.status] ?? '·'} ${esc(phase.title || phase.name)}</span>`).join('')}</div>
      ${run.status === 'running' && run.phase ? `<p class="rc-now" role="status">${th('正在：{0}', [run.phases.find(phase => phase.name === run.phase)?.title || run.phase])}</p>` : ''}
      ${failed.length ? `<p class="pz-fail" role="alert">${failed.map(check => esc(t('{0}：页面上是 {1}，应为 {2}', [check.field, JSON.stringify(check.actual), JSON.stringify(check.expected)]))).join('<br>')}</p>` : ''}
      ${run.sites ? `<p class="muted">${Object.entries(run.sites).map(([site, tally]) => esc(t('{0}：读了 {1}/{2}，失败 {3}，被拒 {4}，作品 {5} 条', [site, tally.read, tally.due, tally.failed, tally.refused, tally.works]))).join(' · ')}</p>` : ''}
      ${nextText(run) ? `<p class="rc-next">${esc(nextText(run))}</p>` : ''}</div><div class="pz-acts">${buttons}</div></div>`;
  }

  function receiptBody(run) {
    const acts = run.phases.some(phase => phase.effect !== 'read');
    const rows = [[t('状态'), statusName(run.status)], ...(acts ? [[t('允许到'), effectName(run.grant) + (run.grantedBy ? ` (${run.grantedBy})` : '')]] : []), ...(run.startedBy ? [[t('谁启动的'), starter(run.startedBy)[1]]] : []), ...(run.filledBy ? [[t('内容由谁改的'), run.filledBy.by || t('某个程序')]] : []), [t('开始'), when(run.startedAt)], [t('用时'), duration(run.durationMs)]];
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
  const runsHtml = (runs, data) => `${runs.slice(0, FEW).map(run => runCard(run, data)).join('')}${runs.length > FEW ? `<details class="rc-older"><summary>${esc(t('更早的 {0} 次', [runs.length - FEW]))}</summary>${runs.slice(FEW).map(run => runCard(run, data)).join('')}</details>` : ''}`;
  const headHtml = ic => `<div class="page-head"><div class="wl-top"><h1 class="page">${th('自动化')}</h1><span class="wl-top-acts"><button class="btn primary" data-rc="add" data-do="add">${ic('plus')}${th('添加脚本…')}</button></span></div>
      <p class="lede">${th('挂上自己的脚本，或者挑一个现成的，填一下就能用。')}</p></div>
      <p class="pz-alert" role="alert" hidden></p>`;
  /** The page below its head, part by part: while a run goes on, only what is different is drawn again (patch.js). */
  function partsOf(data, filter) {
    const mine = data.recipes.filter(recipe => recipe.mounted?.own), strategies = data.recipes.filter(recipe => recipe.strategy), others = data.recipes.filter(recipe => !recipe.strategy && !recipe.mounted?.own);
    const sites = [...new Set(others.flatMap(recipe => recipe.sites))].sort();
    const shown = others.filter(recipe => (!filter.site || recipe.sites.includes(filter.site)) && (!filter.effect || recipe.effects === filter.effect));
    // What somebody has started here is what they wait for, so it stays on top with what came of it.
    const running = data.runs.filter(run => run.status === 'running'), top = data.runs.filter(run => run.status === 'running' || filter.mine.has(run.run)), over = data.runs.filter(run => !top.includes(run));
    const part = (key, there, title, html) => there ? [{ key, html: `<section><h2 class="sec">${title}</h2>${html}</section>` }] : [];
    return [
      ...part('asks', data.proposals.length, th('等你允许'), `<div class="rc-grid">${data.proposals.map(mounted.proposalHtml).join('')}</div>`),
      ...part('top', top.length, running.length ? th('正在运行') : th('刚跑完'), `<div class="card rc-runs rc-top">${top.map(run => runCard(run, data)).join('')}</div>`),
      ...part('mine', true, th('我的自动化'), `<div class="rc-grid">${mine.map(recipe => mounted.card(recipe, data.plans, data.runs, { setupHtml, ic: data.ic })).join('') || mounted.emptyCard()}</div>`),
      ...part('ready', strategies.length, `${th('现成的采集')} <small>${th('不用登录任何账号')}</small>`, `<div class="rc-grid">${strategies.map(recipe => strategyCard(recipe, data.plans)).join('')}</div>`),
      ...part('runs', over.length, th('运行记录'), `<div class="card rc-runs">${runsHtml(over, data)}</div>`),
      ...part('others', true, th('其他自动化'), `${others.length > FEW ? `<div class="rc-filters"><label class="rc-field"><span>${th('网站')}</span><select class="select" data-filter="site"><option value="">${th('全部网站')}</option>${sites.map(site => `<option${site === filter.site ? ' selected' : ''}>${esc(site)}</option>`).join('')}</select></label>
        <label class="rc-field"><span>${th('最多到')}</span><select class="select" data-filter="effect"><option value="">${th('不限')}</option>${EFFECTS.map(effect => `<option value="${effect}"${effect === filter.effect ? ' selected' : ''}>${esc(effectName(effect))}</option>`).join('')}</select></label></div>` : ''}
      <div class="rc-grid">${shown.map(recipeCard).join('') || `<p class="muted">${th('没有符合的自动化。它们随 Waymark 自带，也可以放在插件文件夹里，或者把保存的脚本存成自动化。')}</p>`}</div>`)
    ];
  }

  /** What a run found: the sentence, the table one reads, and what lies behind it. */
  async function showRun(ctx, id, nameOf = () => undefined) {
    const address = `/api/recipes/runs/${encodeURIComponent(id)}`, run = await ctx.api.get(address), { summary = '', blocks = [] } = run.report ?? {}, { ic } = ctx;
    const shown = ctx.dialog({ title: nameOf(run.recipe.id) ?? run.recipe.name ?? run.recipe.id, wide: true, body: `<div class="sc-log">${run.error && run.programs ? mounted.whyHtml(run) : ''}<p class="sc-summary" translate="no">${esc(summary)}</p>${window.WaymarkResults.html({ mode: 'recipe', result: { blocks }, files: run.files }, { ic, files: `${address}/files` })}
      ${run.rows || !run.programs ? `<button type="button" class="btn sm" data-export>${ic('download')}${th('导出全部')}</button>` : ''}</div>`, actions: [{ label: t('知道了'), value: true }] });
    const log = document.querySelector('#layer .sc-log');
    log.onclick = event => { const wanted = event.target.closest('[data-export]'); if (wanted) window.WaymarkExport(ctx, wanted, address); };
    await shown;
  }

  window.WaymarkList.findable.push({ route: 'automations', icon: 'play', daily: true, load: async ctx => ({
    kind: { route: 'automations', title: t('自动化'), name: recipe => recipe.name, text: recipe => [recipe.description, recipe.mounted?.file, ...recipe.sites, ...(recipe.places ?? [])].filter(Boolean).join(' '), columns: [{ slot: 'second', cell: recipe => esc(recipe.description) }] },
    rows: (await ctx.api.get(`/api/recipes?lang=${encodeURIComponent(document.documentElement.lang)}`)).recipes.map(inWords)
  }) });

  /** The server gives no more receipts at once. */
  const MOST = 200;

  window.WaymarkRecipes = async ctx => {
    const { api, active, paint, dialog, toast, ic, showTab, openMenu } = ctx;
    let data, timer, parts, revision = 0;
    // ?open=<id> is the page of that automation. A run that somebody came for, from Home, is told whole there; on the page of all it stands on top, like one they have just started.
    let one = ctx.query.get('open'), asked = ctx.query.get('run'), taken, limit = 50;
    const filter = { site: '', effect: '', mine: new Set([asked].filter(Boolean)) };
    const recipeOf = id => data.recipes.find(item => item.id === id), runOf = id => data.runs.find(item => item.run === id);
    async function load() {
      const ticket = ++revision, latest = () => active() && ticket === revision;
      clearTimeout(timer);
      try {
        const [fresh, schedules] = await Promise.all([api.get(`/api/recipes?lang=${encodeURIComponent(document.documentElement.lang)}`), api.get('/api/schedules').catch(() => ({ items: [], profiles: [] }))]);
        if (!latest()) return;
        if (one && !fresh.recipes.some(({ id }) => id === one)) leave();
        let told;
        if (one) {
          const { runs = [] } = await api.get(`/api/recipes/runs?recipe=${encodeURIComponent(one)}&limit=${limit}`), shown = runs.find(({ run }) => run === asked && run) ?? runs.find(({ status }) => status !== 'running');
          fresh.runs = runs;
          // It is over, so it stays as it was read.
          if (shown && shown.status !== 'running') told = data?.told?.run === shown.run && data.told.status === shown.status ? data.told : await api.get(`/api/recipes/runs/${encodeURIComponent(shown.run)}`).catch(() => shown);
          if (!latest()) return;
        }
        // What a script says while it works is the best sign that it does.
        const logs = await Promise.all(fresh.runs.map(run => run.status === 'running' && fresh.recipes.some(recipe => recipe.mounted && recipe.id === run.recipe.id) ? api.get(`/api/recipes/runs/${encodeURIComponent(run.run)}/log`).then(({ text }) => text, () => '') : ''));
        if (!latest()) return;
        ctx.practised?.(fresh.recipes.some(recipe => recipe.mounted?.own) || fresh.runs.some(run => run.status === 'succeeded'));
        data = { ic, proposals: fresh.proposals ?? [], recipes: fresh.recipes.map(inWords), runs: [], plans: (schedules.items ?? []).filter(plan => plan.recipe), profiles: schedules.profiles ?? [], told, more: fresh.runs.length === limit && limit < MOST };
        data.runs = fresh.runs.map((run, at) => ({ ...runInWords(run, recipeOf(run.recipe.id)), log: logs[at] }));
        if (told) data.told = runInWords(told, recipeOf(one));
        show();
      } finally {
        // While a run goes on, its phase is shown as it changes. At other times only a schedule can have begun one.
        const busy = data && (data.runs.some(run => run.status === 'running') || data.plans.some(plan => plan.last?.status === 'running'));
        if (latest()) timer = setTimeout(() => { if (active()) load().catch(() => undefined); }, busy ? 1500 : 15_000);
      }
    }
    /** There is no such automation any more, or never was: the page of all of them. Whoever has just taken it away knows. */
    function leave() {
      const known = one === taken;
      one = asked = parts = undefined;
      ctx.place('#/automations');
      if (!known) setTimeout(() => alertBox(t('这个自动化已经不在了。')));
    }
    function show() {
      if (!parts?.isConnected) {
        const places = ['top', 'side', 'last', 'runs'];
        if (!paint(one ? `<div class="pz rc rc-one"><p class="pz-alert" role="alert" hidden></p>${places.map(name => `<div class="rc-at-${name}"></div>`).join('')}</div>` : `<div class="pz rc">${headHtml(ic)}<div class="rc-parts"></div></div>`)) return;
        const root = document.querySelector('.rc');
        parts = one ? root : root.querySelector('.rc-parts');
        root.onclick = click;
        root.onchange = event => { const select = event.target.closest('[data-filter]'); if (select) { filter[select.dataset.filter] = select.value; show(); } };
        if (!one) mounted.wireDrop(root, file => begin(() => mounted.add(ctx, file)));
      }
      if (!active()) return;
      if (!one) { window.WaymarkPatch.patch(parts, partsOf(data, filter)); return; }
      const drawn = window.WaymarkAutomation.places(recipeOf(one), data, { headHtml: recipe => oneHead(recipe, data.plans, ic), runCard: (run, recipe) => runCard(run, { ...data, plans: [], recipes: [recipe] }) });
      for (const [name, list] of Object.entries(drawn)) window.WaymarkPatch.patch(parts.querySelector('.rc-at-' + name), list);
    }
    const alertBox = message => { const box = document.querySelector('.rc .pz-alert'); if (box) { box.textContent = message; box.hidden = false; box.scrollIntoView({ block: 'center' }); } };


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

    /** What a script's card offers besides running it. What cannot be done by mistake stands last. */
    function moreOf(recipe, button) {
      const last = data.runs.find(run => run.recipe.id === recipe.id && run.programs), clocks = data.plans.filter(plan => plan.recipe.id === recipe.id);
      const turn = plan => ({ label: `${plan.enabled ? t('暂停定时') : t('恢复定时')}${clocks.length > 1 ? ': ' + plan.name : ''}`, icon: plan.enabled ? 'pause' : 'play', run: () => begin(async () => { await api.post(`/api/schedules/${encodeURIComponent(plan.id)}/enabled`, { enabled: !plan.enabled }); toast(plan.enabled ? t('已暂停') : t('已恢复')); return true; }) });
      openMenu(button, [{ label: t('让它自己定时跑…'), icon: 'calendar', run: () => begin(() => ask(ctx, recipe, { mode: 'schedule', profiles: [] })) }, ...clocks.map(turn), { label: t('修改…'), icon: 'sliders', run: () => begin(() => mounted.edit(ctx, recipe.id)) },
        ...(last ? [{ label: t('看上次的过程'), icon: 'list', run: () => begin(async () => { await mounted.showLog(ctx, last.run, recipe.name); return false; }) }] : []), { label: t('移除…'), icon: 'trash', danger: true, run: () => begin(() => { taken = recipe.id; return mounted.remove(ctx, recipe, data.plans, load); }) }]);
    }
    /** With nothing to fill in there is nothing to ask. */
    const startScript = async recipe => Object.keys(recipe.inputs.properties).length || needsGrant(recipe.effects) ? await ask(ctx, recipe, { mode: 'run', profiles: [] }) : (await api.post(`/api/recipes/${encodeURIComponent(recipe.id)}/run`, {})).run;

    const started = made => { if (typeof made === 'string') filter.mine.add(made); return made; };
    async function run(button) {
      const { rc: action, id, run: runId } = button.dataset, recipe = id && recipeOf(id), at = `/api/recipes/runs/${encodeURIComponent(runId)}`;
      if (action === 'install' || action === 'update') return await changePackage(action, id, recipe);
      if (action === 'rollback') { await api.post(`/api/plaza/packages/${encodeURIComponent(id)}/rollback`); toast(t('已回滚')); }
      else if (['run', 'schedule', 'setup'].includes(action)) return started(await ask(ctx, recipe, { mode: action, profiles: data.profiles }));
      else if (action === 'add') return started(await mounted.add(ctx));
      else if (action === 'allow' || action === 'decline') { await api.post(`/api/plaza/requests/${encodeURIComponent(button.dataset.request)}/${action === 'allow' ? 'approve' : 'decline'}`, {}); toast(action === 'allow' ? t('已允许，可以运行了') : t('没有添加')); }
      else if (action === 'start') return started(await startScript(recipe));
      else if (action === 'more') { moreOf(recipe, button); return false; }
      else if (action === 'turn') { await api.post(`/api/schedules/${encodeURIComponent(id)}/enabled`, { enabled: button.checked }); toast(button.checked ? t('已恢复') : t('已暂停')); }
      else if (action === 'plan-run') await api.post(`/api/schedules/${encodeURIComponent(id)}/run`, {});
      else if (action === 'plan-edit') return await window.WaymarkRecipeForm.edit(ctx, data.plans.find(plan => plan.id === id));
      else if (action === 'older') limit = MOST;
      else if (action === 'log') { const { recipe: { id: of } } = runOf(runId); await mounted.showLog(ctx, runId, recipeOf(of)?.name ?? of); return false; }
      else if (action === 'restart') {
        const before = runOf(runId), again = recipeOf(before.recipe.id);
        // A password is not kept with a run, so it is asked for.
        if (Object.values(again.inputs.properties).some(field => field.format === 'secret')) return started(await ask(ctx, again, { mode: 'run', values: Object.fromEntries(Object.entries(before.inputs).filter(([, value]) => value !== '[secret]')), profiles: [] }));
        return started((await api.post(`/api/recipes/${encodeURIComponent(before.recipe.id)}/run`, { inputs: Object.fromEntries(Object.entries(before.inputs).filter(([, value]) => value !== '[secret]')) })).run);
      } else if (action === 'again') { const before = runOf(runId); return started(await ask(ctx, recipeOf(before.recipe.id), { mode: 'setup', values: before.inputs, often: 'once' })); }
      else if (action === 'found') { await showRun(ctx, runId, id => recipeOf(id)?.name); return false; }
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
    /** Does something, shows the page as it is then, and what was started. */
    async function begin(work) {
      try {
        const made = await work();
        if (made && active()) await load();
        if (typeof made === 'string') { started(made); show(); document.querySelector('.rc-top')?.scrollIntoView({ block: 'nearest' }); }
      } catch (error) {
        // A switch that was pressed shows what counts again.
        if (data && active()) show();
        alertBox(window.WaymarkWhen.reason({ ...error.data, message: error.message }));
      }
    }
    async function click(event) {
      void mounted.copyCommand(ctx, event);
      const wanted = event.target.closest('[data-export]');
      if (wanted) { window.WaymarkExport(ctx, wanted, wanted.dataset.export); return; }
      const button = event.target.closest('[data-rc]');
      if (!button || button.disabled || !active()) return;
      button.disabled = true;
      try { await begin(() => run(button)); } finally { button.disabled = false; }
    }
    paint('<div class="skeleton"></div>');
    // The page is no list, but what changes an automation elsewhere has it read again like one.
    ctx.list({ reload: () => load(false), follow: () => false, escape: () => false, search: () => false, row: id => data && recipeOf(id), name: recipe => recipe.name });
    try {
      await load();
      if (one) {
        ctx.place(location.hash);
        // Its name and not a button: Enter was pressed a moment ago, and once more must not run it.
        document.querySelector('.rc-one h1')?.focus({ preventScroll: true });
      }
    } catch (error) { paint(`<div class="pz"><p role="alert">${esc(error.message)}</p></div>`); }
  };
  window.WaymarkRecipes.showRun = showRun;
})();
