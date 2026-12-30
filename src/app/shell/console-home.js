// Home (#234): is something waiting for me, what runs, what comes next. Its length follows the window and not the amount
// of work: there is a budget of rows, and whatever waits for the person spends from it first.
(function () {
  'use strict';

  const { t, th, at } = window.WaymarkI18n;
  const L = window.AgentLabels, C = window.WaymarkClients;
  const { esc } = L;
  const { patch, ago, clock } = window.WaymarkList;
  const KIND = { login: ['key', () => t('需要登录')], captcha: ['shield', () => t('人机验证')], approval: ['check', () => t('需要你确认')], other: ['hand', () => t('需要你帮忙')] };
  const STATE = { done: ['done', () => t('完成')], idle: ['', () => t('闲置结束')], stopped: ['', () => t('已停止')], failed: ['failed', () => t('失败')] };
  const RAN = { succeeded: 'done', failed: 'failed', check_failed: 'failed', gated: 'waiting_human', needs_look: 'waiting_human' };
  /** What a phone may be scrolled for the whole page. */
  const LONG = 1.6;
  /** A height in the tokens of the page (src/web/tokensCss.ts): it differs with the density and for a finger. */
  const token = name => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--' + name));
  /** What the head, the three headings and the end of the page take of a window. */
  const frame = narrow => 117 + token('page') + (narrow ? 84 : token('page-end')) + 1.8 * (token('sec') + token('under'));
  /** On a phone, where the first line starts and how high one with a reason in two lines is: what waits stays on the first screen. */
  const PHONE_TOP = 215, PHONE_ROW = 69;
  /** The sources that change seldom are asked for again after this, however many events come. */
  const SLOW_MS = 15_000, AGAIN_MS = 2_000;
  /** So many of the runs that somebody started by hand; those of schedules are told with their schedule. */
  const LAST = 5;
  const hosts = sites => (sites || []).map(C.host).filter(Boolean);
  const waiting = help => help.status === 'pending' || help.status === 'claimed';
  /** Schedules whose last run went wrong and that nobody has looked at since. A paused one was dealt with. */
  const broken = plans => (plans || []).filter(plan => !plan.seen && !plan.look && (plan.health ? ['thin', 'failing', 'stale'].includes(plan.health.state) : plan.enabled && ['failed', 'interrupted'].includes(plan.last?.status) && plan.last.code !== 'STOPPED'));

  /** Schedules that do no more than a draft until the person has seen what was changed (#476). */
  const looks = plans => (plans || []).filter(({ look }) => look && !look.seen);

  window.WaymarkHome = ({ api, ic, S, elapsed, greeting, shotUrl, latestShot, boot, onboarding, extras }) => {
    let read = 0, revision = 0, plans = [], installs = [], runs = [];
    const opened = new Set();
    const text = task => L.taskName(task.name);

    async function slow(force) {
      if (!force && Date.now() - read < SLOW_MS) return;
      read = Date.now();
      const mine = ++revision;
      // Without an answer what is known stays, and is asked for again soon.
      const late = () => { if (mine === revision) read = Date.now() - SLOW_MS + AGAIN_MS; };
      await Promise.all([
        api.get('/api/schedules').then(({ items }) => { if (mine === revision) plans = items || []; }).catch(late),
        api.get('/api/plaza').then(({ requests }) => { if (mine === revision) installs = requests || []; }).catch(late),
        api.get(`/api/recipes/runs?by=hand&limit=${LAST}&lang=${encodeURIComponent(document.documentElement.lang)}`).then(({ runs: own }) => { if (mine === revision) runs = own || []; }).catch(late)
      ]);
    }
    /** How much waits for the person: the number at Home in the navigation. */
    const count = () => S.helps.filter(waiting).length + broken(plans).length + looks(plans).length + installs.length;

    const icon = (name, tone = '') => `<span class="hm-ic ${tone}">${ic(name)}</span>`;
    const stamp = when => when.since ? `<time data-elapsed="${esc(when.since)}"></time>` : `<time>${esc(ago(when))}</time>`;
    /** `when` is an instant (how long ago) or `{since}` (a running clock); a phone reads it in the second line. */
    const line = (key, lead, title, sub, when, right, href = '') => ({ key, html: `<div class="hm-row"${href ? ` data-href="${esc(href)}"` : ''}>${lead}<div class="hm-t">${href ? `<a href="${esc(href)}" data-f="open"><b>${esc(title)}</b></a>` : `<b title="${esc(title)}">${esc(title)}</b>`}<span title="${esc(sub)}">${when ? `<i>${stamp(when)}${sub ? ' · ' : ''}</i>` : ''}${esc(sub)}</span></div>${when ? stamp(when) : ''}${right}</div>` });
    const button = (act, label, data, cls = '') => `<button class="btn sm ${cls}" data-f="${act}" data-act="${act}" ${data}>${esc(label)}</button>`;

    function helpLine(help) {
      const [name, kind] = KIND[help.kind] || KIND.other, data = `data-help="${esc(help.id)}" data-task="${esc(help.taskId)}"`;
      return line('help:' + help.id, icon(name), help.reason || kind(), [L.taskName(help.taskName), help.origin && C.host(help.origin), C.label(help.client)].filter(Boolean).join(' · '),
        help.createdAt, `${button('help-go', t('我来处理'), data, 'soft')}<span class="hm-wide">${button('help-done', t('完成'), data)}</span><button class="icon-btn" data-f="help-more" data-act="help-more" ${data} aria-label="${th('更多操作')}">${ic('more')}</button>`);
    }
    const planLine = plan => line('plan:' + plan.id, icon('alert', 'bad'), plan.health ? plan.name : t('定时任务没跑成：{0}', [plan.name]), plan.health?.why || window.WaymarkSchedules.why(plan.last), plan.last.latestAt || plan.last.at, button('plans-why', t('看原因'), `data-plan="${esc(plan.id)}"`));
    const lookLine = plan => line('look:' + plan.id, icon('hand'), t('“{0}”等你看一眼', [plan.name]), plan.look.said, '', `<a class="btn sm soft" data-f="look" href="#/schedules?open=${encodeURIComponent(plan.id)}">${th('去看看')}</a>`);
    function needs(most) {
      const asked = [...looks(plans).map(lookLine), ...installs.map(item => line('install:' + item.id, icon(item.recipe ? 'play' : 'download'), item.recipe ? t('AI 想加一个自动化：{0}', [item.name || item.packageId]) : t('AI 请你安装：{0}', [item.packageId]), item.requestedBy || '', '', `<a class="btn sm soft" data-f="install" href="${item.recipe ? '#/automations' : '#/settings?section=acting'}">${th('去看看')}</a>`)), ...S.helps.filter(waiting).map(helpLine)];
      const failed = broken(plans), all = [...asked, ...failed.map(planLine)];
      if (all.length <= most || opened.has('needs')) return { all: all.length, rows: all };
      // Many requests must not hide that schedules fail: those keep a line, together if they are several.
      const together = failed.length > 1 ? [line('plans', icon('alert', 'bad'), t('{0} 个定时任务需要查看', [failed.length]), failed.map(plan => plan.name).join(', '), failed[0].last.latestAt || failed[0].last.at, button('plans-why', t('看原因'), ''))] : failed.map(planLine);
      return { all: all.length, rows: [...asked.slice(0, Math.max(1, most - together.length)), ...together] };
    }
    function runningLine(task) {
      const step = task.status === 'waiting_human' && task.needsLook ? task.needsLook.reason : L.stepText(task.currentStep) || t('正在准备…');
      const shot = latestShot(task), site = task.sites?.[0] || task.name;
      return line('task:' + task.id, `<span class="hm-shot">${shot ? `<img src="${esc(shotUrl(shot))}" alt="" loading="lazy" data-site="${esc(site)}">` : `<span class="ph">${C.siteAvatar(site, 22)}</span>`}</span>`, text(task), [C.label(task.client), step, ...hosts(task.sites).slice(0, 1)].join(' · '),
        { since: task.startedAt }, `${button('watch', t('查看'), `data-task="${esc(task.id)}"`)}<button class="icon-btn" data-f="stop" data-act="stop" data-task="${esc(task.id)}" title="${th('停止')}" aria-label="${th('停止')}">${ic('stop')}</button>`, '#/history/' + encodeURIComponent(task.id));
    }
    const nextLine = plan => line('next:' + plan.id, `<b class="hm-at">${esc(clock(plan.nextAt).split(/,? /).at(-1))}</b>`, plan.name, [window.WaymarkSchedules.overdue(plan) && window.WaymarkSchedules.nextText(plan), plan.module || C.host(plan.items?.[0]?.url || plan.url)].filter(Boolean).join(' · '), window.WaymarkSchedules.overdue(plan) ? '' : plan.nextAt, '', '#/schedules?open=' + encodeURIComponent(plan.id));
    const doneLine = task => line('done:' + task.id, C.siteAvatar(task.sites?.[0] || task.name, 24), text(task), [C.label(task.client), ago(task.endedAt || task.startedAt)].join(' · '), '', `<span class="wl-st ${STATE[task.status]?.[0] || ''}">${esc(STATE[task.status]?.[1]() || task.status)}</span>`, '#/history/' + encodeURIComponent(task.id));
    /** An automation that somebody started: how far it is, or what came of it. The page of that automation tells it whole. */
    function runLine(run) {
      const { done = 0, total = 0, now = '' } = run.counted ?? {}, going = run.status === 'running', name = run.recipe.name || run.recipe.id;
      const said = going ? [total ? t(run.programs ? '做了 {0}/{1}' : '看了 {0}/{1}', [done, total]) : t('正在运行'), now].filter(Boolean).join(' · ') : [run.error ? window.WaymarkMounted.whyText(run) : run.report?.summary, ago(run.endedAt || run.startedAt)].filter(Boolean).join(' · ');
      return line('run:' + run.run, icon('play', 'calm'), name, said, going ? { since: run.startedAt } : '', going ? '' : `<span class="wl-st ${RAN[run.status] ?? ''}">${esc(window.WaymarkRecipeForm.statusName(run.status))}</span>`, `${window.WaymarkAutomation.linkTo(run.recipe.id)}&run=${encodeURIComponent(run.run)}`);
    }
    const endOf = one => one.endedAt || one.startedAt;
    const holdLine = hold => line('hold:' + hold.id, icon('hand'), hold.object, [C.host(hold.site), hold.task ? t('{0} 正在用', [L.taskName(hold.task.name)]) : t('你拿着，AI 不会动'), hold.kind === 'form' && t('有没保存的内容')].filter(Boolean).join(' · '), '',
      `<button class="btn sm" data-f="hold" data-act="hold" data-verb="${hold.task ? 'take' : 'free'}" data-id="${esc(hold.id)}">${hold.task ? th('我来接手') : th('放开')}</button>`);

    /** The parts of the page and their rows, spent from the budget. */
    function parts(summary) {
      // Not innerHeight: on a phone that one changes while the address bar slides away, and lines would come and go.
      const { clientWidth, clientHeight: height } = document.documentElement, narrow = clientWidth <= 860, clientHeight = height - (document.querySelector('.hm-say')?.offsetHeight ?? 0), live = [...(summary.happeningNow || []).map(task => [task, runningLine]), ...runs.filter(run => run.status === 'running').map(run => [run, runLine])];
      const done = [...(summary.recent || []).filter(task => STATE[task.status]).map(task => [task, doneLine]), ...runs.filter(run => run.status !== 'running').map(run => [run, runLine])].sort(([a], [b]) => endOf(b).localeCompare(endOf(a)));
      const room = Math.max(9, Math.floor((clientHeight * (narrow ? LONG : 1) - frame(narrow)) / (narrow ? token('row-2') + 2 : token('row') + 7))), below = narrow ? 6 : 3;
      const need = needs(Math.max(3, Math.min(room - below - Math.min(live.length, 2), narrow ? Math.floor((clientHeight - PHONE_TOP) / PHONE_ROW) : Infinity)));
      const used = opened.has('needs') ? Math.min(need.rows.length, room - below) : need.rows.length;
      const running = opened.has('live') ? live.length : Math.min(live.length, Math.max(2, room - below - used));
      const rest = Math.max(3, Math.min(5, Math.floor((room - used - running) / (narrow ? 2 : 1))));
      const next = plans.filter(plan => plan.enabled && plan.nextAt).sort((a, b) => a.nextAt.localeCompare(b.nextAt));
      const quiet = !need.rows.length && !live.length;
      const pair = next.length > 0 && done.length > 0;
      return [
        need.rows.length && { key: 'needs', cls: 'need', title: t('需要你处理'), total: need.all, more: need.all > need.rows.length || opened.has('needs'), rows: need.rows },
        live.length && { key: 'live', title: t('正在进行'), total: live.length, more: live.length > running || opened.has('live'), rows: live.slice(0, running).map(([one, lineOf]) => lineOf(one)) },
        quiet && { key: 'quiet', bare: `<p class="hm-quiet">${ic('sparkle')}${th('现在没有 AI 在工作，也没有事等你。')}</p>` },
        S.holds?.length && { key: 'holds', title: t('AI 占用着的内容'), total: S.holds.length, rows: S.holds.slice(0, 3).map(holdLine) },
        next.length && { key: 'next', half: pair, title: t('接下来'), link: ['#/schedules', t('全部定时任务')], rows: next.slice(0, rest).map(nextLine) },
        done.length && { key: 'done', half: pair, title: t('刚完成'), link: ['#/history', t('全部任务')], rows: done.slice(0, rest).map(([one, lineOf]) => lineOf(one)) }
      ].filter(Boolean);
    }

    /**
     * The clock here is another than the one Waymark goes by, and whoever sits here has not said which one they want to
     * read: that is asked once. It is for this browser alone (src/core/readerClock.ts). Where nobody has set a clock for
     * Waymark itself, the first who says "mine" sets that one too: the messages it sends come to them.
     */
    function clocks() {
      const { readerTimezone, uiTimezone, systemTimezone } = S.settings || {}, here = window.WaymarkI18n.here(), there = uiTimezone || systemTimezone;
      const wall = (timeZone, day) => new Intl.DateTimeFormat('sv-SE', { timeZone, dateStyle: 'short', timeStyle: 'short' }).format(Date.now() + day * 86_400_000);
      // Two names of one clock are no difference, and in half a year one of them may have changed to another hour.
      if (readerTimezone || !there || [0, 182].every(day => wall(here, day) === wall(there, day))) return;
      const now = timeZone => at(Date.now(), { timeZone, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
      return { key: 'clocks', html: `<div class="in-line in-ask">${ic('info')}<span>${uiTimezone ? th('你这里是 {0}，这个 Waymark 用的时间是 {1}（{2}）。你看到的时间按哪边写？', [now(here), now(there), there]) : th('你这里是 {0}，运行 Waymark 的电脑上是 {1}。时间都按哪边写？', [now(here), now(there)])}</span><button type="button" class="btn sm soft" data-f="here" data-act="zone" data-zone="${esc(here)}"${uiTimezone ? '' : ' data-all'}>${th('按我这里')}</button><button type="button" class="btn sm" data-f="there" data-act="zone" data-zone="${esc(there)}">${uiTimezone ? th('按 Waymark 的') : th('按那台电脑')}</button></div>` };
    }

    /** The recent task list may be truncated. Count only what is visible, not a purported total. */
    function sinceLastVisit(summary) {
      if (!S.awaySince || S.uiConfig?.behavior?.enabled === false || S.uiConfig?.guidance === 'never') return;
      const since = Date.parse(S.awaySince);
      const tasks = (summary.recent || []).filter(task => Date.parse(task.endedAt) > since);
      const updated = plans.filter(plan => Date.parse(plan.last?.latestAt || plan.last?.at) > since);
      if (!tasks.length && !updated.length) return;
      const message = th('上次访问后，最近记录里有 {0} 个任务结束，{1} 个定时任务有新记录。', [tasks.length, updated.length]);
      return { key: 'return', html: `<p class="in-line" data-return>${message} <a href="#/history">${th('运行记录')}</a> · <a href="#/schedules">${th('定时任务')}</a></p>` };
    }

    function draw() {
      const view = document.querySelector('.hm'), summary = S.summary;
      if (!view || !summary) return;
      patch(view.querySelector('.hm-say'), [extras.say?.()].filter(Boolean));
      // What is wrong, or waits elsewhere, is said before the first agent is connected as well.
      patch(view.querySelector('.hm-top'), [...extras.top(summary), clocks(), sinceLastVisit(summary)].filter(Boolean));
      const live = summary.happeningNow || [];
      if (!live.length && !(summary.recent || []).length && !plans.length && !S.helps.length && !runs.length) { patch(view.querySelector('.hm-parts'), [{ key: 'first', html: `<div class="card">${onboarding()}</div>` }]); return; }
      const all = parts(summary);
      patch(view.querySelector('.hm-parts'), all.map(({ key, cls = '', half, title, link, bare }) => ({ key, html: bare || `<section class="hm-part ${cls}${half ? ' half' : ''}"><h2><span>${esc(title)}</span><small></small>${link ? `<a href="${link[0]}">${esc(link[1])}</a>` : `<button data-f="all" data-act="home-all" data-part="${key}" hidden></button>`}</h2><div class="hm-rows"></div></section>` })));
      for (const { key, total, more, rows } of all) {
        const part = view.querySelector(`.hm-parts>[data-key="${key}"]`), toggle = part.querySelector('[data-act=home-all]');
        if (!rows) continue;
        part.querySelector('h2 small').textContent = total ?? '';
        if (toggle) { toggle.hidden = !more; toggle.textContent = opened.has(key) ? t('收起') : t('全部 {0} 个', [total]); }
        patch(part.querySelector('.hm-rows'), rows);
      }
      for (const node of view.querySelectorAll('[data-elapsed]')) node.textContent = elapsed(node.dataset.elapsed);
      patch(view.querySelector('.hm-end'), extras.end(summary).filter(Boolean));
      // Use the short count at the same breakpoint as the compact navigation (tokensCss.ts).
      const lede = view.querySelector('.hm-lede'), narrow = document.documentElement.clientWidth <= 1060;
      const said = !live.length ? t('现在没有 AI 在工作。')
        : narrow ? (live.length === 1 ? t('1 个任务进行中') : t('{0} 个任务进行中', [live.length]))
        : live.length === 1 ? t('你的 AI 正在做 1 件事。') : t('你的 AI 正在做 {0} 件事。', [live.length]);
      if (lede.textContent !== said) lede.textContent = said;
    }

    let resized;
    addEventListener('resize', () => { clearTimeout(resized); resized = setTimeout(draw, 150); });

    return {
      count,
      broken: () => broken(plans),
      html: () => {
        const quick = (boot.quickLinks || []).map(link => `<a href="${esc(link.url)}" translate="no">${C.siteAvatar(link.url, 20)}${esc(link.name)}</a>`).join('');
        return `<section class="hm"><header class="wl-top"><h1 class="page">${esc(greeting())}</h1><span class="hm-lede"></span>
          <div class="hm-ask"><form class="search" id="go" role="search">${ic('search')}<input class="input" id="go-q" placeholder="${th('搜索或输入网址')}" autocomplete="off" spellcheck="false" aria-label="${th('搜索或输入网址')}"></form><button type="button" class="icon-btn hm-find" data-act="find" aria-label="${th('搜索一切')}" title="${th('搜索一切')}">${ic('list-search')}</button></div></header>
          <div class="hm-say"></div>${quick ? `<div class="quick">${quick}</div>` : ''}<div class="hm-top"></div><div class="hm-parts"><div class="skeleton" data-key="wait"></div></div><div class="hm-end"></div></section>`;
      },
      draw, slow,
      // An install decision or changed schedule supersedes even an in-flight response.
      invalidate() { read = 0; revision++; },
      toggle(part) { if (!opened.delete(part)) opened.add(part); draw(); },
      /** The person goes to see why: that counts as seen, here and on every other device. */
      async why(id) {
        const failed = broken(plans).filter(plan => !id || plan.id === id);
        location.hash = failed.length === 1 ? `#/schedules?show=failed&open=${encodeURIComponent(failed[0].id)}` : '#/schedules?show=failed';
        await Promise.all(failed.map(plan => api.post(`/api/schedules/${encodeURIComponent(plan.id)}/seen`, {}).then(() => { plan.seen = true; })));
      },
      saw(id) { const plan = plans.find(item => item.id === id); if (plan) plan.seen = true; }
    };
  };
})();
