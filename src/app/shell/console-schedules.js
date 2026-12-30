(function () {
  'use strict';

  const { locale, t, th } = window.WaymarkI18n;
  const { esc, account, starter, stopper } = window.AgentLabels;
  const { ago, clock } = window.WaymarkList;
  const When = window.WaymarkWhen, Drafts = window.WaymarkDrafts;
  const apiRoot = '/api/schedules';
  /** So long after its time one may still be about to begin. */
  const TURN_MS = 60_000;
  const path = item => apiRoot + '/' + encodeURIComponent(item.id);
  const status = {
    running: ['working', t('运行中')], failed: ['failed', t('失败')],
    succeeded: ['done', t('已完成')], interrupted: ['waiting_human', t('运行中断')], skipped: ['stopped', t('已跳过')]
  };
  /** What a code says beyond the status of a run: its pill, and a sentence in place of the record's own words. */
  const reasons = {
    FAILING: run => ['failed', t('连续失败，已放慢重试'), t('下次尝试不早于 {0}。修好后手动运行一次或重新保存，即恢复原来的频率。', [stamp(new Date(Date.parse(run.latestAt || run.at) + run.retryAfterMs).toISOString())])],
    NOTHING_NEW: () => ['stopped', t('没有新内容'), t('不可能有新内容，所以没有运行。')],
    DONE: () => ['done', t('任务已全部完成'), t('模块报告工作已全部完成，定时运行已关闭。')],
    TIME_BOX: () => ['waiting_human', t('到时停止，还有剩余'), ''],
    STOPPED: () => ['stopped', t('已手动停止'), ''],
    GATED: run => ['waiting_human', t('停在草稿，等你允许'), run.said || ''],
    MISSED: () => ['stopped', t('已错过'), t('发现时已经太晚，所以没有补做。')],
    DIED: () => ['waiting_human', t('Waymark 中途退出'), ''],
    SITE_PACED: () => ['stopped', t('网站休息中'), ''],
    SITE_PUSHBACK: () => ['failed', t('网站拒绝访问'), ''],
    SITE_DEADLOCK: () => ['failed', t('与另一个任务互等'), t('另一个任务在它要去的网站上，又在等它占着的网站，所以这次让出，让另一个任务继续。')],
    DEADLINE: () => ['failed', t('超出时限'), t('到了时限还没有运行完。可以在“编辑”里延长最长运行时间。')],
    ENGINE_BUSY: () => ['waiting_human', t('本机过载'), t('失败原因是这台电脑资源不足，不是网页的问题。')],
    HOST_STARVED: () => ['waiting_human', t('本机过载'), t('失败原因是这台电脑资源不足，不是网页的问题。')],
    // The way to the site (src/schedules/failure.ts has the same sentences for messages).
    OFFLINE: run => ['waiting_human', t('电脑没有联网'), t('这台电脑没有联网，所以没有打开网页（{0}）。', [run.netError || run.code])],
    NAME_NOT_RESOLVED: run => ['failed', t('查不到网址'), t('查不到这个网址的服务器。可能是网址写错了，也可能是域名解析出了问题（{0}）。', [run.netError || run.code])],
    PROXY_FAILED: run => ['failed', t('代理不通'), t('代理没有连通，所以没有打开网页（{0}）。', [run.netError || run.code])],
    TLS_FAILED: run => ['failed', t('加密连接失败'), t('和网站的加密连接没有建立，可能是网站的证书有问题（{0}）。', [run.netError || run.code])],
    UNREACHABLE: run => ['failed', t('网站连不上'), t('连不上这个网站（{0}）。', [run.netError || run.code])],
    NOT_OPENED: run => ['failed', t('网页没有打开'), t('网页没有打开（{0}）。', [run.netError || run.code])],
    // The reason of the first one is in the reader's language already (ecosystem/recipes/runner.ts); all of them are one press away (`missedHtml`). Up to 0.43.0 only the message had it.
    NOTHING_READ: ({ message, run, why }) => {
      const first = why?.values?.first ?? / First reason: (.+)\. The receipt says why/.exec(message ?? '')?.[1];
      return ['failed', t('一个都没读到'), first ? t('这次一个都没读到。第一个的原因：{0}。', [first]) : run ? t('这次一个都没读到。') : t('这次一个都没读到。每一个为什么没读到，在运行记录里。')];
    }
  };
  /** The site did answer, with an error: `HTTP_502`. */
  function answered({ code }) {
    const [, number] = /^HTTP_([1-9]\d\d)$/.exec(code || '') || [];
    return number && ['failed', t('网站返回 {0}', [number]), Number(number) >= 500 ? t('网站返回了 {0}：网站那边出了错。', [number]) : t('网站返回了 {0}，没有给出这个网页。', [number])];
  }
  /** The pill of a run and what its code says, in the words of `reasons` and `status`. */
  const verdict = run => (Object.hasOwn(reasons, run.code ?? '') ? reasons[run.code](run) : answered(run)) || status[run.status] || ['stopped', run.status];
  const stamp = (iso, zone) => new Date(iso).toLocaleString(locale, {
    timeZone: zone || window.WaymarkI18n.zone(), month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  });

  function durationLabel(value) {
    const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/.exec(value);
    if (!match) return value;
    const [, hours, minutes = '0', seconds = '0'] = match;
    const pad = part => part.replace(/^(\d)(?=\.|$)/, '0$1');
    return [hours, pad(minutes), pad(seconds)].filter(Boolean).join(':');
  }

  const objectTypes = {
    VideoObject: t('视频'), VideoGame: t('游戏'), SoftwareApplication: t('软件'),
    WebApplication: t('网页应用'), MobileApplication: t('移动应用'), CreativeWork: t('创作作品')
  };
  const metricNames = {
    views: t('播放量'), likes: t('点赞'), comments: t('评论'), shares: t('分享'), downloads: t('下载次数'),
    plays: t('游玩 / 播放次数（按页面定义）'), ratings: t('评分次数'), reviews: t('评价数')
  };
  function metadataHtml(meta, change, zone) {
    if (meta?.ambiguous) return '<p class="sub">' + th('页面包含多个对象，未合并计数。') + '</p>';
    if (!Object.hasOwn(objectTypes, meta?.type)) return '';
    let compared = false;
    const counts = Object.entries(metricNames).map(([key, label]) => {
      if (!Number.isFinite(meta[key])) return '';
      const diff = change?.delta?.[key];
      const comparison = Number.isFinite(diff) ? diff.toLocaleString(locale, { signDisplay: 'exceptZero' }) : '';
      if (comparison) compared = true;
      return `<span data-metric="${key}">${esc(label)} <b>${esc(meta[key].toLocaleString(locale))}</b>
        ${comparison ? '(' + esc(comparison) + ')' : ''}</span>`;
    }).join('');
    const published = meta.published ? th('发布：{0}', [meta.published]) : '';
    const duration = meta.duration ? th('时长：{0}', [durationLabel(meta.duration)]) : '';
    return `<section class="sc-video" data-type="${esc(meta.type)}"><b>${esc(objectTypes[meta.type])}</b> ${[published, duration].filter(Boolean).join(' · ')}
      ${counts ? '<div class="sc-row">' + counts + '</div>' : ''}
      ${compared ? '<small>' + th('括号内为较 {0} 的变化量', [stamp(change.since, zone)]) + '</small>' : ''}</section>`;
  }

  function windowsHtml(windows) {
    if (!windows?.length) return '';
    return `<div class="sc-windows">${windows.map(w => {
      const delta = w.deltaCharacters;
      return `<div><b>${th('近 {0} 天', [w.days])}</b><br>${th('{0} 次采样 · {1} 种内容', [w.samples, w.distinct])}
        <br>${delta == null ? th('暂无对照') : th('较平均值 {0} 字符', [(delta > 0 ? '+' : '') + delta])}</div>`;
    }).join('')}</div>`;
  }

  /** The receipt of an automation is found by the run of its schedule too. */
  const missedHtml = ({ code, run }, ic) => code === 'NOTHING_READ' && run ? `<button type="button" class="btn sm" data-do="missed" data-receipt="${esc(run)}">${ic('info')}${th('看每一个为什么没读到')}</button>` : '';

  /** What a person allowed a schedule and has not seen since (#476): what it was, what it is, and one press for it. A run by hand that nobody has allowed waits here too (#504). */
  function lookHtml({ look, recipe, enabled }) {
    const { grantText } = window.WaymarkRecipeForm, value = (label, text, cls = '') => `<small class="sub">${label}</small><div class="${cls}">${text ? esc(text) : `<span class="sub">${th('（空）')}</span>`}</div>`;
    const hidden = `<span class="sub">${th('密码不显示')}</span>`, both = ({ was, is, ...one }) => 'was' in one || was !== undefined || is !== undefined ? value(th('原来'), was, 'was') + value(th('现在'), is) : `<div>${hidden}</div>`;
    const rows = [...(look.changed ?? []).map(one => [one.name, both(one)]), ...(look.open ?? []).map(one => [one.name, value(th('现在'), one.is)])];
    const button = (id, label, cls = '') => `<button type="button" class="btn ${cls}" data-do="${id}" data-f="${id}">${label}</button>`;
    return `<section class="sc-look" role="status"><h3>${th('等你看一眼')}</h3><p>${esc(look.said)}</p>${rows.length ? `<dl translate="no">${rows.map(([name, html]) => `<div><dt>${esc(name)}</dt><dd>${html}</dd></div>`).join('')}</dl>` : ''}
      <div class="wl-acts">${button('allow', look.share ? th('允许并开启') : look.run ? th('允许{0}并继续', [grantText(recipe.grant?.effect ?? recipe.effects)]) : th('允许'), 'primary')}${look.run ? button('decline', th('这次不做了')) : ''}${look.seen ? '' : button('later', th('先放着'))}</div></section>`;
  }
  /** How far it may go by itself, and with what. */
  const grantHtml = ({ recipe: { grant } }) => `${esc(window.WaymarkRecipeForm.grantText(grant.effect))} · ${grant.covers === 'content' ? th('只限你看过的内容') : `${th('填什么就做什么')} <button type="button" class="btn sm" data-do="narrow" data-f="narrow">${th('改成先给我看')}</button>`}`;

  /** What a run returned: a round as the list of its visits, anything else by its kind (console-results.js). */
  function returnedHtml(run, plan, ic, card) {
    if (run.resultOmitted) return `<button type="button" class="btn sm" data-result="omitted" data-load="${esc(run.run)}">${th('显示这次的结果')}</button>`;
    const { rows } = run.result ?? {};
    if (run.mode === 'items' && Array.isArray(rows)) return visitsHtml(rows);
    return window.WaymarkResults.html(run, { ic, card, files: `${path({ id: plan })}/runs/${encodeURIComponent(run.run)}/files` });
  }

  /** A round over a list: where it went, why there, and what was new. */
  function visitsHtml(rows) {
    const why = { first: t('首次访问'), maxAge: t('到最长间隔'), score: t('最可能更新') };
    const rate = value => value >= 1 ? t('每天约 {0} 条', [value.toFixed(1)]) : t('约 {0} 天一条', [Math.round(1 / value)]);
    const rest = hours => hours == null ? '' : hours < 48 ? t('距上次 {0} 小时', [Math.round(hours)]) : t('距上次 {0} 天', [Math.round(hours / 24)]);
    const found = row => row.outcome !== 'content' ? [verdict({ code: row.outcome, status: row.outcome })[1], 'failed'] : row.new == null ? [t('建立基线'), ''] : row.new ? [t('{0} 条新内容', [row.new]), 'done'] : [t('没有新内容'), ''];
    return `<ul class="sc-visits" data-result="visits">${rows.map(row => {
      const [said, tone] = found(row);
      return `<li><div><b translate="no">${esc(row.item)}</b><small>${esc([why[row.by], row.by === 'first' ? '' : rest(row.ageHours), row.by === 'first' ? '' : rate(row.perDay)].filter(Boolean).join(' · '))}</small></div><span class="pill ${tone}">${esc(said)}</span></li>`;
    }).join('')}</ul>`;
  }

  /** What a run came to, in one sentence. The words of a module come before Waymark's, and a count before nothing. */
  function conclusion(run, why) {
    const { round, summary, status: state, rows } = run;
    if (round?.pages && !why) return [t('访问 {0} 页，{1} 页有新内容。', [round.pages, round.fresh]), round.failed ? t('{0} 页没有取到内容。', [round.failed]) : '', run.more ? t('时间到了，还有剩余。') : ''].filter(Boolean).join(' ');
    if (why || state === 'running') return why || '';
    // The record of an automation begins with its status, which the colour and the pill say already.
    if (state !== 'succeeded') return run.said || (run.message || '').replace(/^(?:failed|stopped|interrupted): /, '');
    if (summary || run.features) return '';
    if (rows !== undefined) return t('返回 {0} 行', [rows]);
    return run.mode === 'module' && run.result === undefined && !run.files ? t('模块运行完成，没有返回内容。') : run.mode === 'module' || run.mode === 'recipe' ? t('运行完成。') : run.message || '';
  }

  /** Who set the run off, and who ended it by hand; an agent leads to its task. */
  function whoHtml({ startedBy, stoppedBy, trigger }) {
    const [, whole] = starter(startedBy), said = whole || (trigger === 'manual' ? t('手动') : ''), end = stopper(stoppedBy);
    const to = startedBy?.task ? `#/history/${encodeURIComponent(startedBy.task)}` : startedBy?.schedule ? `#/schedules?open=${encodeURIComponent(startedBy.schedule)}` : '';
    return [said && (to ? `<a href="${to}">${esc(said)}</a>` : esc(said)), end && esc(end)].filter(Boolean).map(one => ' · ' + one).join('');
  }
  /** The files a run was for. */
  const cameText = ({ arrived = [] }) => arrived.length ? t('来的文件：{0}', [arrived.slice(0, 5).map(When.lastOf).join(t('、')) + (arrived.length > 5 ? ` ${t('等 {0} 个', [arrived.length])}` : '')]) : '';

  /** Times that came and went without a run, so that nobody looks for their numbers. */
  function missedText({ missed, missedFrom, missedTo }, zone) {
    if (!missed || !missedFrom) return '';
    return missed === 1 ? t('错过了 1 次：{0}。', [stamp(missedFrom, zone)]) : t('错过了 {0} 次：{1} 至 {2}。', [missed, stamp(missedFrom, zone), stamp(missedTo, zone)]);
  }

  function result(run, zone, plan, { ic, card = false, label: before = '' }) {
    if (!run) return '<span class="sub">' + th('暂无运行记录') + '</span>';
    const [tone, label, why] = verdict(run), said = conclusion(run, why), f = run.features, { excerpt } = run;
    return `<div class="sc-row">${before ? `<b>${esc(before)}</b>` : ''}<span class="pill ${tone}">${esc(label)}</span>
      <time class="sub">${esc(stamp(run.latestAt || run.at, zone))}${run.times > 1 ? ' · ' + th('{0} 次', [run.times]) : ''}</time><span class="sub sc-who">${whoHtml(run).replace(/^ · /, '')}</span></div>
      ${run.summary ? `<p class="sc-summary" translate="no">${esc(run.summary)}</p>` : ''}
      ${said ? `<div class="sc-text">${esc(said)}</div>` : ''}
      ${missedHtml(run, ic)}
      ${missedText(run, zone) ? `<div class="sub">${esc(missedText(run, zone))}</div>` : ''}
      ${cameText(run) ? `<div class="sub" translate="no">${esc(cameText(run))}</div>` : ''}
      ${excerpt ? `<div class="sc-excerpt" translate="no">${excerpt.title ? `<b>${esc(excerpt.title)}</b>` : ''}<p>${esc(excerpt.text)}</p></div>` : ''}
      ${metadataHtml(f?.metadata, run.change, zone)}
      ${windowsHtml(run.windows)}
      ${f ? `<div class="sub sc-counts">${th('{0} 字符 · {1} 行 · {2} 个数字', [f.characters, f.lines, f.numbers])}</div>` : ''}
      ${returnedHtml(run, plan, ic, card)}
      ${run.analysis ? `<div class="sc-text sc-analysis" translate="no">${esc(run.analysis)}</div>` : ''}`;
  }

  /** Why a workflow module whose time has come has not started (src/schedules/moduleLane.ts). */
  const waits = {
    SAME_MODULE: ({ schedule }) => t('到时间了，在等“{0}”结束：同一个模块不会同时运行两次。', [schedule]),
    MODULES_FULL: ({ limit }) => t('到时间了，正在排队：最多同时运行 {0} 个模块。', [limit]),
    SITE_IN_USE: ({ site }) => t('到时间了，在等另一个任务离开 {0}。', [site]),
    LOW_MEMORY: ({ freeMb }) => t('到时间了，在等内存：现在只剩约 {0} MB 可用。别的模块结束后就会运行。', [Math.round(freeMb / 100) * 100]),
    // Of one that waits for files (src/schedules/folderWatch.ts).
    NO_FOLDER: ({ folder }) => t('现在读不到文件夹 {0}。读得到以后会接着看。', [folder]),
    OWN_FILES: () => t('新文件像是它自己放进去的，所以隔一会儿再看，免得没完没了地运行。')
  };
  function waitingHtml({ waiting, asked }) {
    if (!waiting || !Object.hasOwn(waits, waiting.code)) return asked ? `<p class="sc-waiting">${th('排着队，有空位就运行')}</p>` : '';
    return `<p class="sc-waiting">${esc(waits[waiting.code](waiting))}${waiting.code === 'MODULES_FULL' ? ` <a href="#/settings?section=tabs&setting=modules-at-once">${th('修改数量')}</a>` : ''}</p>`;
  }

  /** The list a schedule goes back to: how long, on which sites, and what the visits have shown about them. */
  function listHtml(item) {
    const sites = [...new Set(item.items.map(({ url }) => new URL(url).hostname))];
    const names = sites.length > 3 ? th('{0} 等 {1} 个站点', [sites.slice(0, 3).join(', '), sites.length]) : esc(sites.join(', '));
    const late = Object.entries(item.delays || {}).map(([site, days]) => th('{0} 的新内容约 {1} 天后才可见，提前访问看不到', [site, days]));
    return `<b>${th('{0} 个页面，优先访问最可能更新的', [item.items.length])}</b> · <span translate="no">${names}</span><br>${th('每个页面最长 {0} 天访问一次', [item.maxAgeDays ?? maxAgeDays])}${late.length ? '<br>' + late.join('<br>') : ''}`;
  }

  /** Which automation, and what this schedule of it is about. */
  function recipeHtml({ recipe, recipeSaid: said, limitMinutes }) {
    const about = said?.about ?? [];
    return `<a href="${window.WaymarkAutomation.linkTo(recipe.id)}">${esc(said?.name || recipe.id)}</a>${about.length ? `<br><span translate="no">${esc(about.slice(0, 12).join(t('、')))}${about.length > 12 ? ` ${esc(t('等 {0} 个', [about.length]))}` : ''}</span>` : ''}${limitMinutes ? `<br>${th('最长 {0} 分钟', [limitMinutes])}` : ''}`;
  }

  /** MODULE_MINUTES and PAGE_MINUTES in src/schedules/plan.ts. */
  const moduleMinutes = 15, pageMinutes = 3;
  /** MAX_AGE_DAYS in src/schedules/rounds.ts. */
  const maxAgeDays = 14;

  const link = ({ id, name }) => `<a href="#/schedules?open=${encodeURIComponent(id)}" translate="no">${esc(name)}</a>`;
  /** Why one that comes after another schedule will not run: that one does not run itself. */
  const strandedText = ({ follows, enabled }) => !follows || !enabled || follows.state === 'on' ? '' : follows.state === 'off' ? t('“{0}”已暂停。它不运行，这个任务也不会运行。', [follows.name])
    : follows.state === 'trashed' ? t('“{0}”在回收站里，所以这个任务不会运行。', [follows.name]) : t('它原来跟着的任务已经不在，所以不会再运行。编辑它，另选一个。');
  function cadence(item) {
    const { timezone, interval, once, after, arrives, follows } = item, mode = interval ? 'interval' : once ? 'once' : after ? 'after' : arrives ? 'arrives' : 'calendar', stranded = strandedText(item);
    const more = interval ? th('起始：{0}', [new Date(interval.anchor).toLocaleString(locale, { timeZone: timezone, dateStyle: 'medium', timeStyle: 'short', hourCycle: 'h23' })])
      : arrives ? `<span translate="no">${esc(arrives.folder)}</span>` : stranded ? `<span class="why">${esc(stranded)}</span>` : follows?.state === 'on' ? link({ id: follows.schedule, name: follows.name }) : '';
    return `<div class="sc-clock" data-mode="${mode}"><b>${esc(When.said(item))}</b>${after || arrives ? '' : ` <span>${esc(timezone)}</span>`}</div>${more ? `<div class="sub">${more}</div>` : ''}`;
  }

  const waitText = ({ waiting }) => waiting && Object.hasOwn(waits, waiting.code) ? waits[waiting.code](waiting) : '';
  const accountOf = (item, data) => account(item.profile, data.profiles);
  const targetOf = item => item.recipe ? [item.recipeSaid?.name, ...(item.recipeSaid?.about ?? [])].filter(Boolean).join(' ') : item.items ? [...new Set(item.items.map(({ url }) => new URL(url).hostname))].join(', ') : item.module || item.url || '';
  const siteOf = item => { if (item.recipe) return item.recipeSaid?.name || item.recipe.id; try { return new URL(item.items?.[0]?.url || item.url).hostname.replace(/^www\./, ''); } catch { return item.module || ''; } };
  /** Its time is over and it has not begun: many came due together, after a weekend without Waymark for example, and they take turns. */
  const overdue = ({ enabled, trash, nextAt, last }) => Boolean(enabled && !trash && nextAt) && Date.parse(nextAt) < Date.now() - TURN_MS && last?.status !== 'running';
  /** Its next time, or what it waits for: nothing for one that is off. */
  const nextText = item => !item.enabled || item.trash ? '' : overdue(item) ? t('已到点，排队中') : item.nextAt ? clock(item.nextAt, item.timezone) : item.after ? t('等“{0}”', [item.follows?.name ?? t('另一个定时任务')]) : item.arrives ? t('等新文件') : '';
  const nextHtml = item => item.nextAt && !overdue(item) && nextText(item) ? esc(nextText(item)) : `<span class="sub">${esc(nextText(item) || '–')}</span>`;
  /** One that ran at its only time is not paused: it is done. */
  const offText = ({ once, last }) => once && Date.parse(once) <= Date.now() && last ? t('已跑完') : t('已暂停');
  const HEALTH = { new: t('样本不足'), steady: t('正常'), thin: t('结果变少'), slow: t('运行变慢'), stale: t('长期无更新'), failing: t('失败'), finished: t('已跑完'), paused: t('已暂停') };
  const TIDY = { finished: t('已跑完'), paused: t('已暂停且 30 天未动'), duplicate: t('另有相同的定时任务'), failing: t('连续两周未成功') };

  /** The one line a person reads in the morning: why it waits, what came out, or why nothing did. */
  function gistHtml(item) {
    if (item.trash) return `<span class="sub">${th('运行记录都还在，可以还原。')}</span>`;
    const waiting = waitText(item), run = item.last;
    if (waiting || item.asked) return `<span class="soft">${esc(waiting || t('排着队，有空位就运行'))}</span>`;
    if (item.look) return `<span class="why" title="${esc(item.look.said)}">${esc(item.look.said)}</span>`;
    if (strandedText(item)) return `<span class="why">${esc(strandedText(item))}</span>`;
    if (item.tidy) return `<span title="${esc(item.health.why)}">${esc(TIDY[item.tidy.reason])}</span>`;
    if (item.health && ['thin', 'slow', 'stale', 'failing'].includes(item.health.state)) return `<span class="why" title="${esc(item.health.why)}">${esc(item.health.why)}</span>`;
    if (!run) return `<span class="sub">${th('暂无运行记录')}</span>`;
    const [tone, , why] = verdict(run), { excerpt, features: f } = run, said = run.summary || conclusion(run, why);
    if (said) return `<span${tone === 'failed' ? ' class="why"' : ''}>${esc(said)}</span>`;
    if (excerpt) return `<span translate="no">${esc([excerpt.title, String(excerpt.text || '').split('\n')[0]].filter(Boolean).join(' · '))}</span>`;
    return f ? th('{0} 字符 · {1} 行 · {2} 个数字', [f.characters, f.lines, f.numbers]) : '';
  }
  const lastHtml = ({ last, trash }) => {
    if (trash) return `<span class="wl-st">${esc(t('{0} 删除', [clock(trash.trashedAt)]))}</span>`;
    if (!last) return '<span class="sub">–</span>';
    const [tone, label] = verdict(last);
    return `<span class="wl-st ${tone}"><span class="ellipsis">${esc(label)}</span></span> <span class="sub">${esc(ago(last.latestAt || last.at))}</span>`;
  };
  const wentWrong = ({ last, health, look }) => look ? true : health ? ['thin', 'failing', 'stale'].includes(health.state) : Boolean(last) && ['failed', 'waiting_human'].includes(verdict(last)[0]);
  /** What is about to run. One that watches a folder may wait for days. */
  const active = item => item.last?.status === 'running' || overdue(item) || Boolean(item.asked || waitText(item) && !item.arrives);

  /** What the console's list shows of schedules (console-list.js). `data()` is the last answer of the server. */
  function kindOf(ctx, data, run) {
    const { ic } = ctx;
    return {
      route: 'schedules', className: 'sc', title: t('定时任务'), search: t('查找定时任务'), sort: 'next', name: item => item.name,
      lede: t('按计划打开网页、执行脚本，再由本机 AI 分析结果。定时运行需要保持 Waymark 在线，或用 waymark schedules install 交给系统按时启动。'),
      head: `<button class="btn primary" data-do="add" data-sc="add">${ic('plus')}${th('新建定时任务')}</button>`,
      empty: `<div class="empty"><div class="ill">${ic('calendar')}</div><b>${th('还没有定时任务')}</b><p>${th('选一个网页、脚本或现成的工具，再定个时间。')}</p></div>`,
      columns: [
        { id: 'name', label: t('任务'), p: 0, slot: 'name', min: 190, width: 'minmax(190px,1.5fr)', sort: item => item.name,
          cell: item => `<span class="ellipsis">${esc(item.name)}</span>${item.enabled || item.trash ? '' : `<span class="wl-tag">${esc(offText(item))}</span>`}${item.enabled && item.health && item.health.state !== 'new' ? `<span class="wl-tag" title="${esc(item.health.why)}">${esc(HEALTH[item.health.state])}</span>` : ''}` },
        { id: 'last', label: t('上次'), p: 0, slot: 'side', min: 150, width: 'fit-content(230px)', sort: item => item.last?.latestAt || item.last?.at, cell: lastHtml },
        { id: 'said', label: t('结论'), p: 1, slot: 'second', min: 190, width: 'minmax(190px,1.6fr)', cell: gistHtml },
        { id: 'next', label: t('下次'), p: 2, min: 110, width: 'fit-content(170px)', sort: item => item.enabled && !item.trash ? item.nextAt : undefined,
          cell: nextHtml },
        { id: 'plan', label: t('安排'), p: 3, min: 110, width: 'fit-content(150px)', sort: When.said, cell: item => esc(When.said(item)) },
        { id: 'account', label: t('账号'), p: 4, min: 90, width: 'fit-content(140px)', sort: item => accountOf(item, data()), cell: item => esc(accountOf(item, data())) }
      ],
      text: item => [item.name, targetOf(item), accountOf(item, data()), item.cohort, item.script].filter(Boolean).join(' '),
      filters: [
        { id: 'failed', label: t('需要查看'), alarm: true, test: wentWrong },
        { id: 'tidy', label: t('可整理'), reveal: true, test: item => Boolean(item.tidy) },
        { id: 'active', label: t('运行或排队中'), test: active },
        { id: 'on', label: t('已启用'), test: item => item.enabled && !item.trash },
        { id: 'off', label: t('已暂停'), test: item => !item.enabled && !item.trash },
        { id: 'trash', label: t('回收站'), apart: true, test: item => Boolean(item.trash) }
      ],
      groups: [{ id: 'site', label: t('网站'), of: siteOf }, { id: 'account', label: t('账号'), of: item => accountOf(item, data()) }, { id: 'cohort', label: t('跟踪分组'), by: t('按跟踪的分组'), of: item => item.cohort }],
      act: item => item.trash ? undefined : item.last?.status === 'running' ? { id: 'stop', label: t('停止运行'), icon: 'stop' } : { id: 'run', label: t('立即运行'), icon: 'play' },
      bulk: { kind: 'schedules', acts: severalActs, others: [RESTORE], reload: run?.reload },
      detail: item => item.trash ? trashDetail(item, data()) : detail(item, data(), ic),
      stamp: item => [item.last?.run, item.last?.status, item.last?.latestAt || item.last?.at].join(),
      opened: (item, body) => { if (item.trash) return undefined; if (wentWrong(item) && !item.look && !item.seen) { item.seen = true; ctx.saw(item.id); ctx.api.post(path(item) + '/seen', {}).catch(() => undefined); } return recent(ctx, item, body); },
      run
    };
  }

  const RESTORE = { id: 'restore', label: t('还原'), icon: 'history', done: n => t('还原了 {0} 个', [n]) };
  /** What fits several schedules at once (console-bulk.js); what they mostly are decides what comes first. */
  function severalActs(items) {
    if (items.length && items.every(item => item.trash)) return [RESTORE];
    const pause = { id: 'pause', label: t('暂停'), icon: 'pause', done: n => t('暂停了 {0} 个', [n]) }, resume = { id: 'resume', label: t('恢复'), icon: 'play', done: n => t('恢复了 {0} 个', [n]) };
    const on = items.filter(item => item.enabled).length, turn = !items.length ? [pause, resume] : on === items.length ? [pause] : !on ? [resume] : on * 2 >= items.length ? [pause, resume] : [resume, pause];
    const trash = { id: 'trash', label: t('移到回收站'), icon: 'trash', danger: true, done: n => t('{0} 个移到了回收站', [n]) };
    const acts = [...turn, { id: 'run', label: t('有空位就运行'), icon: 'spin', done: n => t('{0} 个排上了队，有空位就运行', [n]) }];
    if (items.length && items.every(row => row.tidy) && document.querySelector('.sc [data-show="tidy"][aria-pressed="true"]')) return [trash, ...acts];
    return [...acts, trash];
  }
  function trashDetail(item, data) {
    return [{ key: 'acts', html: `<div class="wl-acts"><button type="button" class="btn sm" data-f="restore" data-do="restore">${th('还原')}</button><button type="button" class="btn sm danger" data-f="purge" data-do="purge">${th('彻底删除')}</button></div>` },
      { key: 'why', html: `<p>${esc(t('{0} 移到了回收站。在这里它不会运行，也不会自己消失；运行记录和文件都还在。', [stamp(item.trash.trashedAt)]))}</p>` },
      { key: 'plan', html: `<dl class="wl-dl"><dt>${th('安排')}</dt><dd>${esc(When.said(item))}</dd><dt>${th('账号')}</dt><dd>${esc(accountOf(item, data))}</dd></dl>` }];
  }

  function detail(item, data, ic) {
    const busy = item.last?.status === 'running';
    const button = (id, label, cls = '', disabled = false, inner = esc(label)) => `<button type="button" class="${cls || 'btn'}" data-do="${id}" data-sc="${id}" data-f="${id}" title="${esc(label)}" aria-label="${esc(label)}"${disabled ? ' disabled' : ''}>${inner}</button>`;
    const fact = (label, value) => value ? `<dt>${esc(label)}</dt><dd>${value}</dd>` : '';
    const waiting = waitingHtml(item);
    return [
      { key: 'acts', html: `<div class="wl-acts">${busy ? button('stop', t('停止运行'), 'btn primary') : button('run', t('立即运行'), 'btn primary')}${button('edit', t('编辑'), '', busy)}${button('toggle', item.enabled ? t('暂停') : t('恢复'), '', busy)}${button('more', t('更多操作'), 'icon-btn', false, ic('more'))}</div>` },
      item.look && { key: 'look', html: lookHtml(item) },
      // The page of the automation has its other timers, and the runs that somebody began by hand.
      item.recipe && { key: 'of', html: `<dl class="wl-dl">${fact(t('自动化'), recipeHtml(item))}</dl>` },
      waiting && { key: 'wait', html: waiting },
      // Of one that has never run there is nothing to judge, and the next part says so.
      item.health && (item.last || item.health.state !== 'new') && { key: 'health', html: `<section class="sc-health"><h3>${esc(HEALTH[item.health.state])}</h3>${esc(item.health.why)}${item.health.whatChanged ? `<p>${esc(item.health.whatChanged)}</p>` : ''}${item.tidy ? `<p class="sub">${esc(TIDY[item.tidy.reason])} ${item.tidy.twin ? link(data.items.find(p => p.id === item.tidy.twin) || { id: item.tidy.twin, name: item.tidy.twin }) : ''}</p>` : ''}</section>` },
      { key: 'last', html: `<section class="sc-item"><h3>${th('上次运行')}</h3><div class="sc-recent">${result(item.last, item.timezone, item.id, { ic, card: true })}</div></section>` },
      item.last?.before && { key: 'before', html: `<section class="sc-item"><h3>${th('上次成功')}</h3><div class="sc-recent sc-before">${result(item.last.before, item.timezone, item.id, { ic, card: true })}</div></section>` },
      { key: 'runs', html: `<section><h3>${th('运行记录')}</h3><div class="sc-runs"><p class="sub">${th('读取中…')}</p></div>${button('runs', t('打开完整记录'), 'btn sm', false, ic('history') + th('打开完整记录'))}</section>` },
      { key: 'plan', html: `<section><h3>${th('安排')}</h3>${cadence(item)}<dl class="wl-dl">
        ${fact(t('下次运行'), !item.enabled ? esc(offText(item)) : overdue(item) ? esc(nextText(item)) : item.nextAt ? `<time class="sc-next" datetime="${esc(item.nextAt)}">${esc(stamp(item.nextAt, item.timezone))}</time>` : '')}
        ${fact(t('接着运行'), item.followedBy?.map(link).join('<br>'))}
        ${item.recipe && !item.profile ? '' : fact(t('账号'), esc(accountOf(item, data)))}
        ${item.items ? fact(t('页面列表'), listHtml(item) + `<br>${th('每轮 {0} 页', [item.visits])}`) : item.recipe ? '' : item.module ? fact(t('工作流模块'), `<span translate="no">${esc(item.module)}</span><br>${th('最长 {0} 分钟', [item.limitMinutes ?? moduleMinutes])}`) : fact(t('网址'), `<span translate="no">${esc(item.url)}</span>${item.limitMinutes ? `<br>${th('最长 {0} 分钟', [item.limitMinutes])}` : ''}`)}
        ${item.recipe?.grant ? fact(t('允许到'), grantHtml(item)) : ''}
        ${item.module || item.recipe ? '' : fact(t('站内脚本'), item.script ? `<span translate="no">${esc(item.script)}</span>` : th('仅读取页面'))}
        ${fact(t('跟踪分组'), item.cohort && `<span class="sc-cohort" translate="no">${esc(item.cohort)}</span>`)}
        ${fact(t('AI 分析指令'), item.instruction && esc(item.instruction))}</dl></section>` }
    ];
  }

  /** The last runs in a line each. What they returned needs room, and is in the full record. */
  async function recent({ api, active: shown }, item, body) {
    const { runs } = item.last ? await api.get(path(item) + '/runs') : { runs: [] };
    const place = body.querySelector('.sc-runs');
    if (!shown() || !place?.isConnected) return;
    place.innerHTML = charts(runs) + (runs.slice(0, 7).map(run => {
      const [tone, label, why] = verdict(run), said = [run.summary || conclusion(run, why), missedText(run, item.timezone)].filter(Boolean).join(' ');
      return `<div class="sc-run"><span class="wl-st ${tone}">${esc(label)}</span><span class="ellipsis" title="${esc(said)}">${esc(said)}</span><small class="sub" title="${esc([starter(run.startedBy)[1], stopper(run.stoppedBy)].filter(Boolean).join(' · '))}">${esc(starter(run.startedBy)[0] || (run.trigger === 'manual' ? t('手动') : ''))}</small><time class="sub">${esc(stamp(run.latestAt || run.at, item.timezone))}</time></div>`;
    }).join('') || `<p class="sub">${th('暂无运行记录')}</p>`);
  }

  function charts(runs) {
    const ended = runs.filter(run => run.status === 'succeeded').reverse();
    const chart = (field, title, scale = 1) => {
      const values = ended.map(run => run[field] / scale).filter(Number.isFinite);
      if (values.length < 2) return '';
      const top = Math.max(1, ...values);
      const bars = ended.map(({ at, epoch, [field]: raw }, i) => {
        const value = raw / scale, changed = epoch && ended[i - 1]?.epoch && epoch !== ended[i - 1].epoch;
        const height = Number.isFinite(value) ? Math.round(32 * value / top) : 0;
        return `<g><title>${esc(stamp(at))} · ${Number.isFinite(value) ? value : '–'}${epoch ? ' · ' + th('方法 {0}', [epoch]) : ''}</title>${changed ? `<path d="M${i * 5} 0v36" stroke="currentColor"/>` : ''}<rect x="${i * 5 + 1}" y="${34 - height}" width="3" height="${height}" fill="currentColor"/></g>`;
      });
      return `<div class="sub">${esc(title)} · 0–${esc(top.toLocaleString(locale))}</div><svg role="img" aria-label="${esc(title)}" width="100%" height="36" viewBox="0 0 ${bars.length * 5} 36" preserveAspectRatio="none">${bars.join('')}</svg>`;
    };
    return chart('rows', t('返回行数')) + chart('durationMs', t('耗时（秒）'), 1000);
  }


  /** The page to read and the account to read it in. */
  function pageFields(item, data) {
    const known = data.profiles || [{ name: 'default' }];
    const gone = item?.profile && !known.some(p => p.name === item.profile);
    const profiles = known.map(p => `<option value="${esc(p.name)}"${(item?.profile || 'default') === p.name ? ' selected' : ''}>${esc(account(p.name, known) + (p.name !== 'default' && p.label && p.label !== p.name ? ` (${p.name})` : ''))}</option>`);
    if (gone) profiles.push(`<option selected value="${esc(item.profile)}">${th('不可用：{0}', [item.profile])}</option>`);
    return `<fieldset class="sc-frequency" data-kind="page">
        <label>${th('起始网址')}<input class="input" name="url" required type="url" maxlength="2048" placeholder="https://example.com/" value="${esc(item?.url || '')}"></label>
        </fieldset><fieldset class="sc-frequency" data-kind="page items">
        <label>${th('使用哪个账号')}<select class="select" name="profile">${profiles.join('')}</select>
          <small>${th('任务会使用这个账号的登录状态、代理和浏览器引擎。')}</small></label>
        </fieldset><fieldset class="sc-frequency" data-kind="page">
        <label>${th('跟踪分组（可选）')}<input class="input" name="cohort" maxlength="64" value="${esc(item?.cohort ?? '')}" placeholder="${th('例如：游戏 / 同平台 / 同品类')}"></label>
        </fieldset>`;
  }

  /** What is done with the page once it is open. */
  function readingFields(item, data) {
    const missing = item?.script && !data.scripts.includes(item.script);
    const options = data.scripts.map(name => `<option${item?.script === name ? ' selected' : ''}>${esc(name)}</option>`);
    return `<fieldset class="sc-frequency" data-kind="page items">
        <label>${th('站内脚本')}<select class="select" name="script"><option value="">${th('仅读取页面')}</option>
          ${missing ? `<option selected value="${esc(item.script)}">${th('不可用：{0}', [item.script])}</option>` : ''}${options.join('')}</select>
          <small>${th('只列出同站导航、滚动、等待和读取脚本。')}</small></label>
        <label>${th('最长运行时间（分钟）')}<input class="input" name="limitMinutes" type="number" inputmode="numeric" min="1" step="1" value="${esc(item?.module ? '' : item?.limitMinutes ?? '')}">
          <small>${th('留空：读一个网页最多 {0} 分钟，一组网页按每页 1.5 分钟再加 5 分钟。', [pageMinutes])}</small></label>
        </fieldset><fieldset class="sc-frequency" data-kind="page">
        <label>${th('AI 分析指令（可选）')}<textarea class="input" name="instruction" maxlength="2000" rows="3" placeholder="${th('例如：提取标题和播放量，标出缺失字段。')}">${esc(item?.instruction || '')}</textarea>
          <small>${data.agentReady ? th('本机模型仅读取采集结果，不执行网页指令。') : th('未配置本机模型。留空即可只运行采集。')}</small></label>
        </fieldset>`;
  }

  /** One line for each page of a list: its name, its address and, where it counts more or less than the others, a weight. */
  const lineOf = ({ name, url, weight }) => `${name} ${url}${weight === undefined ? '' : ' ' + weight}`;
  function listFields(item) {
    return `<fieldset class="sc-frequency" data-kind="items">
        <label>${th('页面列表')}<textarea class="input" name="items" rows="8" required spellcheck="false" placeholder="${th('例如：')}&#10;频道 A https://example.com/@a&#10;频道 B https://example.com/@b 2">${esc((item?.items || []).map(lineOf).join('\n'))}</textarea>
          <small>${th('每行一个：名称、网址，可在末尾加权重（默认 1）。')}</small></label>
        <div class="sc-period">
          <label>${th('每轮访问页数')}<input class="input" name="visits" type="number" inputmode="numeric" min="1" step="1" required value="${esc(item?.visits ?? 10)}"></label>
          <label>${th('最长间隔（天）')}<input class="input" name="maxAgeDays" type="number" inputmode="numeric" min="1" step="1" required value="${esc(item?.maxAgeDays ?? maxAgeDays)}"></label>
        </div>
        </fieldset>`;
  }

  /** What a schedule does: read a page, go back to a list of pages, or run a workflow module. */
  function moduleFields(item, data) {
    const modules = data.modules || [], none = !modules.length && !item?.module;
    const kinds = `<label>${th('运行内容')}<select class="select" name="kind"><option value="page">${th('读取网页')}</option>
          <option value="items"${item?.items ? ' selected' : ''}>${th('回访一组网页')}</option>
          ${none ? '' : `<option value="module"${item?.module ? ' selected' : ''}>${th('工作流模块')}</option>`}</select></label>`;
    if (none) return kinds;
    const options = modules.map(({ id, description, trusted }) => {
      const label = description && description !== id ? `${id}: ${description}` : id;
      return `<option value="${esc(id)}"${item?.module === id ? ' selected' : ''}${trusted ? '' : ' disabled'}>${trusted ? esc(label) : th('未受信任：{0}', [label])}</option>`;
    });
    if (item?.module && !modules.some(({ id }) => id === item.module)) options.push(`<option selected value="${esc(item.module)}">${th('不可用：{0}', [item.module])}</option>`);
    return `${kinds}
        <fieldset class="sc-frequency" data-kind="module">
        <label>${th('工作流模块')}<select class="select" name="module" required>${options.join('')}</select>
          <small>${th('只能运行哈希已写入 ecosystem.trustedModules 的模块。模块自行决定访问哪些网站和使用哪个账号。')}</small></label>
        <label>${th('最长运行时间（分钟）')}<input class="input" name="limitMinutes" type="number" inputmode="numeric" min="1" step="1" required value="${esc(item?.limitMinutes ?? moduleMinutes)}"></label>
        <label>${th('监视的文件或文件夹（可选）')}<input class="input" name="watch" maxlength="1024" value="${esc(item?.watch ?? '')}" placeholder="${th('例如：{0}', ['/data/inbox'])}">
          <small>${th('自上次成功运行后没有变化时，到点也不运行。填写完整路径。')}</small></label>
        </fieldset>`;
  }

  function editor(item, data, before) {
    return `<form class="sc-form" autocomplete="off">${before ? Drafts.notice() : ''}
        <label>${th('任务名称')}<input class="input" name="name" required maxlength="80" value="${esc(item?.name || '')}" placeholder="${th('例如：每日视频数据')}"></label>
        ${moduleFields(item, data)}
        ${listFields(item)}
        ${pageFields(item, data)}
        ${When.html(before?.when ? { text: before.when } : item ? { text: When.sentence(item) } : {})}
        ${readingFields(item, data)}
        <label class="sc-check"><input type="checkbox" name="enabled" ${item?.enabled === false ? '' : 'checked'}>${th('启用定时运行')}</label>
        <div role="alert" hidden></div>
        <footer class="sc-row"><button type="button" class="btn" data-sc="cancel">${th('取消')}</button>
          <button type="submit" class="btn primary">${th('保存')}</button></footer>
      </form>`;
  }

  async function readPlan(form, data, item) {
    const raw = new FormData(form);
    const value = key => String(raw.get(key) || '').trim();
    if (!value('name')) throw Error(t('请填写“{0}”。', [t('任务名称')]));
    const what = value('kind') === 'module' ? readModule(value, item) : value('kind') === 'items' ? readList(value, data, item) : readPage(value, data);
    const when = await When.read(form);
    if ((what.items || what.cohort) && !['days', 'every'].includes(When.kindIn(form))) throw Error(t('这种任务要一轮一轮地跑，只能选每天、每周或者每隔一段时间。'));
    return { name: value('name'), enabled: raw.has('enabled'), ...when, ...what };
  }

  function minutesOf(value) {
    const minutes = Number(value('limitMinutes'));
    if (!Number.isInteger(minutes) || minutes < 1) throw Error(t('请输入不小于 1 的整数。'));
    return minutes;
  }

  function readModule(value, item) {
    if (!value('module')) throw Error(t('请选择一个受信任的模块。'));
    const limitMinutes = minutesOf(value);
    // Written only when it says something, so that saving an unchanged plan keeps its revision.
    return { module: value('module'), ...(limitMinutes === moduleMinutes && item?.limitMinutes === undefined ? {} : { limitMinutes }), ...(value('watch') ? { watch: value('watch') } : {}) };
  }

  function checkUrl(text) {
    const url = URL.canParse(text) && new URL(text);
    if (!url || !['http:', 'https:'].includes(url.protocol) || text.includes('#') || url.username || url.password)
      throw Error(t('请输入不含登录凭据和片段的 HTTP 或 HTTPS 网址。'));
  }

  /** The account and the script, which a page and a list of pages have in common. */
  function readVisit(value, data) {
    const plan = {};
    if (value('profile') && value('profile') !== 'default') plan.profile = value('profile');
    if (value('script')) {
      if (!data.scripts.includes(value('script'))) throw Error(t('请重新选择脚本。'));
      plan.script = value('script');
    }
    if (value('limitMinutes')) plan.limitMinutes = minutesOf(value);
    return plan;
  }

  function readList(value, data, item) {
    const items = value('items').split('\n').map(line => line.trim()).filter(Boolean).map((line, index) => {
      const match = /^(?:(.*?)\s+)?(https?:\/\/\S+)(?:\s+(\d+(?:\.\d+)?))?$/i.exec(line);
      if (!match) throw Error(t('第 {0} 行应为“名称 网址”，末尾可加权重。', [index + 1]));
      const [, name, url, weight] = match;
      checkUrl(url);
      return { name: (name || new URL(url).pathname.split('/').filter(Boolean).at(-1) || new URL(url).hostname).slice(0, 80), url, ...(weight ? { weight: Number(weight) } : {}) };
    });
    if (items.length < 2) throw Error(t('请至少填写两个页面。'));
    const age = Number(value('maxAgeDays'));
    return { items, visits: Number(value('visits')), ...(age === maxAgeDays && item?.maxAgeDays === undefined ? {} : { maxAgeDays: age }), ...readVisit(value, data) };
  }

  function readPage(value, data) {
    checkUrl(value('url'));
    const page = { url: value('url'), ...readVisit(value, data) };
    if (value('cohort')) page.cohort = value('cohort');
    if (value('instruction')) {
      if (!data.agentReady) throw Error(t('要保存分析指令，请先配置本机模型。'));
      page.instruction = value('instruction');
    }
    return page;
  }

  const AUTOMATION = 'automation:';
  /** Scripts and ready-made tools run by the clock too, so whoever looks for them here finds them. */
  async function offerAutomations({ api, active }, form) {
    const { recipes = [] } = await api.get(`/api/recipes?lang=${encodeURIComponent(locale)}`).catch(() => ({}));
    if (!active() || !form.isConnected) return;
    const there = recipes.filter(recipe => recipe.installed).map(window.WaymarkRecipeForm.inWords);
    for (const [label, own] of [[t('我的自动化'), true], [t('现成的工具'), false]]) {
      const some = there.filter(recipe => Boolean(recipe.mounted?.own) === own);
      if (some.length) form.elements.kind.insertAdjacentHTML('beforeend', `<optgroup label="${esc(label)}" translate="no">${some.map(({ id, name }) => `<option value="${AUTOMATION}${esc(id)}">${esc(name)}</option>`).join('')}</optgroup>`);
    }
    form.recipes = there;
  }

  function showEditor(ctx, place, item, data, back) {
    const { api, active, toast } = ctx, draft = item ? `schedule:${item.id}:${item.revision}` : 'schedule', before = Drafts.of(draft);
    place.innerHTML = editor(item, data, before);
    const form = place.querySelector('.sc-form'), fields = () => [...form.elements].filter(field => field.name && !field.name.startsWith('rc-')), shown = () => fields().filter(field => !field.matches(':disabled'));
    for (const field of before ? fields() : []) if (Object.hasOwn(before.fields, field.name)) { if (field.type === 'checkbox') field.checked = before.fields[field.name]; else field.value = before.fields[field.name]; }
    const automate = async id => {
      const recipe = form.recipes.find(one => one.id === id);
      if (await window.WaymarkRecipeForm.ask(ctx, recipe, { mode: recipe.strategy ? 'setup' : 'schedule', profiles: data.profiles }) && active()) { closed(true); back(); }
    };
    const sync = () => {
      const kind = form.elements.kind.value;
      for (const fields of form.querySelectorAll('.sc-frequency')) {
        fields.disabled = fields.hidden = !fields.dataset.kind.split(' ').includes(kind);
      }
      form.querySelector('[role=alert]').hidden = true;
    };
    form.elements.kind.onchange = event => {
      const { value } = event.target;
      if (!value.startsWith(AUTOMATION)) { sync(); return; }
      // An automation asks for what it needs in a form of its own. Given up, this one is as it was.
      event.target.value = 'page';
      sync();
      void automate(value.slice(AUTOMATION.length));
    };
    sync();
    if (!item) offerAutomations(ctx, form);
    When.wire(form, { api, plan: item });
    // The sentence has its own live feedback. Do not keep a rejected version below a corrected one.
    const clearError = () => { form.querySelector('[role=alert]').hidden = true; };
    form.addEventListener('input', clearError);
    form.querySelector('.wh').addEventListener('click', event => {
      if (event.target.closest('[data-when-say],[data-when-kind]')) clearError();
    });
    const closed = Drafts.follow(form, draft, () => { const value = { fields: Object.fromEntries(shown().map(field => [field.name, field.type === 'checkbox' ? field.checked : field.value])), when: When.typed(form).text }; return { value, lasting: value }; });
    if (before) form.querySelector('[data-afresh]').onclick = () => { closed(true); showEditor(ctx, place, item, data, back); };
    form.querySelector('[data-sc="cancel"]').onclick = () => { closed(true); back(); };
    form.elements.name.focus({ preventScroll: true });
    form.onsubmit = async event => {
      event.preventDefault();
      const alert = form.querySelector('[role="alert"]');
      let saved;
      if (form.ariaBusy === 'true') return;
      const lock = value => {
        form.ariaBusy = String(value);
        form.querySelectorAll('button').forEach(button => { button.disabled = value; });
      };
      try {
        alert.hidden = true;
        lock(true);
        const plan = await readPlan(form, data, item);
        saved = await api.post(item ? path(item) : apiRoot, item ? { ...plan, revision: item.revision } : plan);
      } catch (error) {
        alert.textContent = When.reason({ ...error.data, message: error.message });
        alert.hidden = false;
        lock(false);
        return;
      }
      closed(true);
      if (active()) { toast(t('已保存')); back(saved?.id); }
    };
  }

  function choices(review) {
    const decision = review === 'adopt' ? th('已采纳') : review === 'reject' ? th('未采纳') : th('待评估');
    const button = (id, label) => `<button class="btn ${id === 'adopt' ? 'soft' : ''}" data-decision="${id}"
      aria-pressed="${review === id}" ${review === id ? 'disabled' : ''}>${label}</button>`;
    return `<span role="status">${decision}</span>${button('adopt', th('采纳到下轮分析'))}${button('reject', th('不采纳'))}`;
  }

  async function history(ctx, item) {
    const { api, active, dialog, ic } = ctx;
    const { runs } = await api.get(path(item) + '/runs');
    if (!active()) return;
    const runHtml = run => `${result(run, item.timezone, item.id, { ic })}
      ${run.run && run.rows ? `<button type="button" class="btn sm" data-export="${esc(run.run)}">${ic('download')}${th('导出这次的 {0} 行', [run.rows])}</button>` : ''}
      ${run.analysis && run.run ? `<div class="sc-row sc-review" data-run="${esc(run.run)}">${choices(run.review)}</div>` : ''}`;
    const rows = runs.map(run => `<div class="sc-recent">${runHtml(run)}</div>`).join('');
    const help = runs.some(run => run.analysis) ? '<p>' + th('下次分析同一来源时，仅参考最近一条已采纳的结果。不会修改脚本。') + '</p>' : '';
    const shown = dialog({ title: t('运行记录'), wide: true,
      body: `<div class="sc-log">${help}${esc(item.timezone)}${rows || '<p>' + th('暂无运行记录') + '</p>'}</div>` });
    const log = document.querySelector('.sc-log');
    log.parentElement.scrollTop = 0;
    log.onclick = async event => {
      const wanted = event.target.closest('[data-export]');
      if (wanted) { window.WaymarkExport(ctx, wanted, `${path(item)}/runs/${encodeURIComponent(wanted.dataset.export)}`); return; }
      const missed = event.target.closest('[data-receipt]');
      if (missed) { try { await window.WaymarkRecipes.showRun(ctx, missed.dataset.receipt, () => item.name); } catch (error) { ctx.failed(error); } return; }
      const load = event.target.closest('[data-load]');
      // The list holds the newest megabyte of results; an older one is read when somebody wants to see it.
      if (load) {
        load.disabled = true;
        try { const one = await api.get(`${path(item)}/runs/${encodeURIComponent(load.dataset.load)}`); if (load.isConnected) load.closest('.sc-recent').innerHTML = runHtml(one); }
        catch (error) { load.disabled = false; ctx.failed(error); }
        return;
      }
      const button = event.target.closest('[data-decision]');
      if (!button || button.disabled || !active()) return;
      const row = button.closest('[data-run]');
      const decision = button.dataset.decision;
      const controls = row.querySelectorAll('button');
      controls.forEach(b => { b.disabled = true; });
      try {
        await api.post(path(item) + '/review', { run: row.dataset.run, decision });
        row.innerHTML = choices(decision);
      } catch (error) {
        row.querySelector('[role=status]').textContent = error.message;
        controls.forEach(b => { b.disabled = b.getAttribute('aria-pressed') === 'true'; });
      }
    };
    await shown;
  }

  async function act(ctx, action, item) {
    const { api, active, dialog } = ctx;
    if (action === 'runs') return history(ctx, item);
    if (action === 'purge') {
      const { value } = await dialog({ title: t('彻底删除“{0}”？', [item.name]), body: `<p class="sc-text">${th('它的运行记录和文件会从磁盘上删掉，不能恢复。')}</p>`,
        actions: [{ label: t('取消') }, { label: t('彻底删除'), danger: true, value: true }] });
      if (value && active()) await api.post(path(item) + '/purge', {});
    } else if (action === 'remove' || action === 'restore') await api.post(path(item) + '/' + action, {});
    else if (action === 'later') await api.post(path(item) + '/seen', {});
    // The revision says what the person had before them: what was changed after that is not allowed with it.
    else if (action === 'allow' && item.look?.share) await api.post(path(item) + '/enabled', { enabled: true });
    else if (action === 'allow' || action === 'narrow') await api.post(`/api/recipes/schedules/${encodeURIComponent(item.id)}/grant`, { effect: item.recipe.grant?.effect ?? item.recipe.effects, covers: item.recipe.grant ? 'content' : 'run', revision: item.revision, ...(action === 'allow' && item.look?.run ? { go: item.look.run } : {}) });
    else if (action === 'decline') await api.post(`/api/recipes/runs/${encodeURIComponent(item.look.recipeRun)}/stop`, {});
    else if (action === 'toggle') await api.post(path(item) + '/enabled', { enabled: !item.enabled });
    else if (action === 'run' || action === 'stop') await api.post(path(item) + '/' + action, {});
  }

  window.WaymarkList.findable.push({ route: 'schedules', icon: 'calendar', daily: true, load: async ctx => { const data = await ctx.api.get(apiRoot); return { kind: kindOf(ctx, () => data), rows: data.items }; } });

  window.WaymarkSchedules = async ctx => {
    const { api, active: shown, openMenu, toast } = ctx;
    let revision = 0, timer, data = { items: [] };
    run.reload = load;
    const list = ctx.list(window.WaymarkList.create(ctx, kindOf(ctx, () => data, run)));
    list.reload = load;

    async function load() {
      const ticket = ++revision;
      clearTimeout(timer);
      try {
        const fresh = await api.get(apiRoot + '?preview=1');
        if (!shown() || ticket !== revision) return;
        data = fresh;
        ctx.practised?.(data.items.some(item => item.last?.status === 'succeeded'));
        list.update([...data.items, ...(data.trash || []).map(({ trashedAt, ...plan }) => ({ ...plan, trash: { trashedAt } }))]);
      } catch (error) {
        if (!shown() || ticket !== revision) return;
        list.fail(error);
      }
      // Looked at again sooner while something runs. Only rows that changed are drawn (console-list.js).
      timer = setTimeout(() => { if (shown()) load(); }, data.items.some(active) ? 2000 : 15000);
    }
    async function edit(item) {
      // An automation has a form of its own (console-recipe-form.js).
      if (item?.recipe) { try { if (await window.WaymarkRecipeForm.edit(ctx, item)) await load(); } catch (error) { list.fail(error, true); } return; }
      showEditor(ctx, list.edit(item ? t('编辑定时任务') : t('新建定时任务'), item?.id), item, data, async id => {
        list.done();
        const from = location.hash;
        await load();
        if (id && !item && shown()) list.arrive(id, from);
      });
    }
    async function run(action, item, button) {
      if (action === 'add') { edit(); return; }
      if (action === 'edit') { await edit(item); return; }
      if (action === 'missed') { try { await window.WaymarkRecipes.showRun(ctx, button.dataset.receipt, () => item.name); } catch (error) { ctx.failed(error); } return; }
      if (action === 'more') {
        openMenu(button, [
          { label: t('导出'), icon: 'download', run: () => window.WaymarkExport(ctx, button, path(item) + '/runs') },
          item.last?.status === 'running' ? null : { label: t('移到回收站'), icon: 'trash', danger: true, run: () => run('remove', item) }
        ].filter(Boolean));
        return;
      }
      if (button) button.disabled = true;
      try {
        await act(ctx, action, item);
        if (action === 'allow') toast(item.look?.run ? t('已允许，正在接着做') : t('已允许'));
        if (action === 'narrow') toast(t('已保存'));
        if (action === 'decline') toast(t('这次不做了。以后想做，再运行一次就行。'));
        if (action === 'toggle') toast(item.enabled ? t('已暂停') : t('已恢复'));
        if (action === 'remove') toast(t('已把 {0} 移到回收站', [item.name]), { label: t('撤销'), run: () => run('restore', item) });
        if (action === 'restore') toast(t('已还原 {0}', [item.name]));
      } catch (error) {
        list.fail(new Error(When.reason({ ...error.data, message: error.message })), true);
        if (button?.isConnected) button.disabled = false;
        return;
      }
      if (button?.isConnected) button.disabled = false;
      if (shown() && action !== 'runs') await load();
    }
    list.show();
    await load();
  };
  /** Why the last run came to nothing, for the lines on Home. */
  window.WaymarkSchedules.why = run => conclusion(run, verdict(run)[2]);
  /** Its next time, or what it waits for, in a few words; empty for one that is off. And whether that time is over already. */
  Object.assign(window.WaymarkSchedules, { nextText, overdue });
  /** When it runs, in a few words. */
  window.WaymarkSchedules.planText = When.said;
})();
