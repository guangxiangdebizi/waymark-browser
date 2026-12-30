// What a conversation with the assistant looks like (docs/assistant.md): what was said, what was done as quiet lines between
// it, what came of it as things and not as words about them, and what only the person may decide. The parts come from
// GET /api/assistant/conversations/:id; this file makes HTML of them and knows nothing of requests. Everything in them was
// written by a model or a site, so all of it goes through esc(), and an address only leads somewhere when it is pressed.
(function () {
  'use strict';

  const { t, th, locale, at: clockOf } = window.WaymarkI18n;
  const { esc, dayLabel } = window.AgentLabels;
  const { clock } = window.WaymarkList;
  const words = window.WaymarkAssistantWords;
  /** Lines of steps that stand open at the end of a turn, and while it is at work. */
  const FEW = 3, LAST = 2;
  /** Of a table in a conversation; the rest is in the file one can save. */
  const ROWS = 8;

  const seconds = ms => ms >= 90_000 ? t('{0} 分钟', [Math.round(ms / 60_000)]) : ms >= 950 ? t('{0} 秒', [Math.round(ms / 1000)]) : '';
  /** An address of this Waymark. Nothing a model wrote is loaded from elsewhere. */
  const ours = address => typeof address === 'string' && /^\/api\/[\w-]/.test(address) ? address : undefined;
  const bytes = value => window.WaymarkStored.bytes(value);
  /** `data-f` says which control it is, for the focus (patch.js); `of` tells the same one of several steps apart. */
  const act = (name, label, { cls = '', data = '', of = '' } = {}) => `<button type="button" class="btn sm ${cls}" data-as="${name}" data-f="${esc(name + of)}"${data}>${esc(label)}</button>`;

  // ------------------------------------------------------------------------------------------------ what was said
  /** Languages a script of which this Waymark can hang up, by the name after the fence, and the ending of its file. */
  const RUNS = { python: 'py', py: 'py', javascript: 'js', js: 'js', mjs: 'mjs', powershell: 'ps1', ps1: 'ps1', bash: 'sh', sh: 'sh', shell: 'sh', bat: 'bat', cmd: 'bat' };
  const codeHtml = (text, language, { name = '' } = {}) => `<div class="as-code"><div class="as-code-head"><span translate="no">${esc(name || language)}</span>${act('copy-code', t('复制'), { cls: 'ghost' })}${Object.hasOwn(RUNS, language.toLowerCase()) && text.includes('\n') ? act('mount', t('加到自动化…'), { cls: 'ghost', data: ` data-ending="${RUNS[language.toLowerCase()]}" data-name="${esc(name)}"` }) : ''}</div><pre tabindex="0" translate="no"><code>${esc(text)}</code></pre></div>`;
  /** A table in a text can be taken along as it is shown: a spreadsheet takes lines with tabs. */
  const tableWith = html => `<div class="as-table">${html}${act('copy-table', t('复制表格'), { cls: 'ghost' })}</div>`;
  const text = (value, { pageNamed }) => window.WaymarkResults.markdown({ text: value }, { code: codeHtml, table: tableWith, pageNamed });

  function saidHtml(part, look) {
    const { ic } = look;
    if (part.by !== 'person') return `<article class="as-said" aria-label="${th('助手')}"${part.done === false ? ' aria-busy="true"' : ''}>${text(part.text, look)}</article>`;
    const at = words.place(part.place);
    return `<article class="as-mine" aria-label="${th('你')}" title="${esc(clockOf(part.at, { hour12: false }))}"><p translate="no">${esc(part.text)}</p>${at ? `<small>${ic(at.icon)}<span translate="no">${esc(at.text)}</span></small>` : ''}</article>`;
  }

  // ------------------------------------------------------------------------------------------------ what was done
  const plain = value => typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  /** What a call was given: a line for each field, and never a wall of brackets. */
  const givenHtml = input => {
    const fields = Object.entries(input ?? {}).filter(([, value]) => value !== undefined && value !== null && value !== '');
    return fields.length ? `<dl class="as-given" translate="no">${fields.map(([name, value]) => { const said = plain(value); return `<dt>${esc(name)}</dt><dd>${said.length > 90 || said.includes('\n') ? `<pre tabindex="0">${esc(said)}</pre>` : esc(said)}</dd>`; }).join('')}</dl>` : '';
  };
  function moreHtml(part, whole) {
    const { input, output, error, tool } = { ...part, ...whole }, to = words.leads(part), of = ':' + part.id;
    return `<div class="as-more">${to ? `<p>${to.href ? `<a href="${esc(to.href)}">${esc(to.label)}</a>` : `<button type="button" class="as-link" data-as="${to.act}" data-id="${esc(to.id)}">${esc(to.label)}</button>`}</p>` : ''}
      ${error?.message ? `<p class="as-why" translate="no">${esc(error.message)}</p>` : ''}${givenHtml(input)}${output ? `<pre tabindex="0" translate="no">${esc(output)}</pre>` : ''}
      <div class="as-tools"><code translate="no">${esc(tool)}</code>${part.whole === false && !whole ? act('whole', t('看全部'), { cls: 'ghost', of }) : ''}${act('copy-mcp', t('复制 MCP 调用'), { cls: 'ghost', of })}${act('copy-curl', t('复制 curl'), { cls: 'ghost', of })}</div></div>`;
  }
  function stepHtml(part, { ic, opened, wholes }) {
    if (part.kind === 'thought') return `<details class="as-step" data-part="${esc(part.id)}"${opened.has(part.id) ? ' open' : ''}><summary data-f="${esc(part.id)}">${ic(part.done === false ? 'spin' : 'bulb')}<span>${part.done === false ? th('正在想…') : th('想了想')}</span></summary>${opened.has(part.id) ? `<div class="as-more as-thought" translate="no">${esc(part.text)}</div>` : ''}</details>`;
    const { icon, text: said } = words.step(part), open = opened.has(part.id), running = part.state === 'running', time = running ? `<small data-since="${esc(part.at)}"></small>` : seconds(part.ms) ? `<small>${esc(seconds(part.ms))}</small>` : '';
    return `<details class="as-step ${esc(part.state)}" data-part="${esc(part.id)}"${open ? ' open' : ''}><summary data-f="${esc(part.id)}" title="${esc(part.about?.title ?? '')}">${ic(running ? 'spin' : part.state === 'failed' ? 'x' : icon)}<span>${esc(said)}</span>${time}</summary>${open ? moreHtml(part, wholes.get(part.id)) : ''}</details>`;
  }
  /** Steps that follow each other. A few stand as they are; more are one line that opens, and while it works the last of them are in sight. */
  function stepsHtml(parts, tail, look) {
    const { ic, opened } = look, key = 'steps:' + parts[0].id, open = opened.has(key), done = parts.filter(({ kind }) => kind === 'did'), last = tail ? parts.slice(-LAST) : [];
    if (parts.length <= FEW) return `<div class="as-steps">${parts.map(part => stepHtml(part, look)).join('')}</div>`;
    const before = tail ? done.filter(part => !last.includes(part)) : done, failed = before.filter(({ state }) => state === 'failed').length, took = seconds(before.reduce((sum, { ms = 0 }) => sum + ms, 0));
    const said = [t('做了 {0} 步', [before.length]), failed && t('{0} 步没成', [failed]), took].filter(Boolean).join(' · ');
    return `<div class="as-steps"><button type="button" class="as-sum" data-as="fold" data-f="fold" data-id="${esc(key)}" aria-expanded="${open}">${ic('fold')}<span>${esc(said)}</span></button>${(open ? parts : last).map(part => stepHtml(part, look)).join('')}</div>`;
  }

  // ------------------------------------------------------------------------------------------------ what came of it
  /** A thing that has a state of its own is read when it is shown (console-assistant.js), and looks as it is now. */
  const LIVE = new Set(['schedule', 'automation', 'run']);
  const THINGS = {
    table({ columns = [], rows = [], total, href }) {
      const shown = window.WaymarkResults.table({ columns: columns.map((label, index) => ({ key: String(index), label })), rows: rows.slice(0, ROWS).map(row => Object.fromEntries(columns.map((_, index) => [index, row[index]]))), total: total ?? rows.length });
      return `<div class="as-thing as-table">${shown}<div class="as-acts">${ours(href) ? act('export', t('导出'), { data: ` data-href="${esc(href)}"` }) : act('copy-table', t('复制表格'))}</div></div>`;
    },
    picture: ({ src, alt = '' }) => ours(src) ? `<button type="button" class="as-picture" data-as="picture" data-src="${esc(src)}" aria-label="${esc(alt || t('放大截图'))}"><img src="${esc(src)}" alt="${esc(alt)}" loading="lazy"></button>` : '',
    file: ({ name, href, bytes: size }) => `<div class="as-thing as-row"><span class="txt"><b translate="no">${esc(name)}</b>${Number.isFinite(size) ? `<small>${esc(bytes(size))}</small>` : ''}</span>${ours(href) ? `<a class="btn sm" href="${esc(href)}" download="${esc(name)}">${th('保存')}</a>` : ''}</div>`,
    script: ({ name, language = '', text: source }) => codeHtml(source, language || String(name).split('.').at(-1), { name }),
    task: ({ id, name }) => `<a class="as-thing as-row" href="#/history/${encodeURIComponent(id)}"><span class="txt"><b>${esc(name || t('AI 任务'))}</b><small>${th('查看每一步')}</small></span></a>`
  };
  const nameOfThing = ({ what, id, href, src, name }) => `${what}:${id ?? href ?? src ?? name ?? ''}`;
  function thingHtml(thing) {
    if (LIVE.has(thing.what)) return `<div class="as-thing as-live" data-thing="${esc(thing.what)}" data-id="${esc(thing.id)}"><div class="skeleton"></div></div>`;
    return Object.hasOwn(THINGS, thing.what) ? THINGS[thing.what](thing) : '';
  }

  const cardHtml = html => `<div class="as-card">${html}</div>`, goneHtml = text => cardHtml(`<p class="muted">${esc(text)}</p>`);
  /** The state of now of a schedule: what it does, when it comes, and the switch. */
  function scheduleHtml(plan, ic) {
    if (!plan) return goneHtml(t('这个定时任务已经不在了。'));
    const { nextText, overdue } = window.WaymarkSchedules, next = !plan.enabled ? t('已暂停') : plan.nextAt && !overdue(plan) ? t('下次 {0}', [clock(plan.nextAt, plan.timezone)]) : nextText(plan), busy = plan.last?.status === 'running', last = plan.last && !busy ? plan.last.summary || window.WaymarkSchedules.why(plan.last) : '';
    return cardHtml(`<div class="as-row"><span class="hm-ic">${ic('calendar')}</span><a class="txt" href="#/schedules?open=${encodeURIComponent(plan.id)}"><b translate="no">${esc(plan.name)}</b><small>${esc([window.WaymarkSchedules.planText(plan), next].filter(Boolean).join(' · '))}</small></a>
      <label class="switch"><input type="checkbox" role="switch" data-as="switch" data-f="switch" data-id="${esc(plan.id)}"${plan.enabled ? ' checked' : ''} aria-label="${th('启用定时运行')}: ${esc(plan.name)}"><span></span></label></div>
      ${last ? `<p class="as-told" translate="no">${esc(last)}</p>` : ''}<div class="as-acts">${act('run-plan', busy ? t('正在运行…') : t('现在跑一次'), { data: ` data-id="${esc(plan.id)}"${busy ? ' disabled' : ''}` })}</div>`);
  }
  function automationHtml(recipe, plans, ic) {
    if (!recipe) return goneHtml(t('这个自动化已经不在了。'));
    const mine = plans.filter(plan => plan.recipe?.id === recipe.id && plan.enabled), data = ` data-id="${esc(recipe.id)}"`;
    const when = mine.length ? mine.map(plan => window.WaymarkSchedules.planText(plan)).slice(0, 2).join(t('、')) : t('点了才跑');
    return cardHtml(`<div class="as-row"><span class="hm-ic">${ic('play')}</span><a class="txt" href="#/automations"><b translate="no">${esc(recipe.name)}</b><small>${esc(when)}</small></a></div>
      <div class="as-acts">${act('run-automation', t('运行'), { data })}${mine.length ? '' : act('plan-automation', t('让它自己定时跑…'), { data })}${recipe.mounted ? act('edit-automation', t('修改…'), { data, cls: 'ghost' }) : ''}</div>`);
  }
  function runHtml(run, name, ic) {
    if (!run) return goneHtml(t('这次运行的记录已经不在了。'));
    const TONE = { succeeded: 'done', running: 'working', failed: 'failed', check_failed: 'failed', gated: 'waiting_human', needs_look: 'waiting_human' }, busy = run.status === 'running';
    return cardHtml(`<div class="as-row"><span class="hm-ic">${ic(busy ? 'spin' : 'play')}</span><span class="txt"><b translate="no">${esc(name || run.recipe?.name || run.recipe?.id || '')}</b><small><span class="wl-st ${TONE[run.status] || ''}">${esc(window.WaymarkRecipeForm.statusName(run.status))}</span></small></span></div>
      ${run.report?.summary ? `<p class="as-told" translate="no">${esc(run.report.summary)}</p>` : run.error?.message ? `<p class="as-why" translate="no">${esc(run.error.message)}</p>` : ''}
      ${busy ? '' : `<div class="as-acts">${act('run', t('看结果'), { data: ` data-id="${esc(run.run)}"` })}</div>`}`);
  }

  // ------------------------------------------------------------------------------------------------ what the person decides
  /** What is asked, why Waymark asks, the words on the two buttons, and what it is called once it is decided. */
  const ASKS = {
    script: ({ title }) => ({ title: t('要加一个自动化：{0}', [title]), why: t('它是一段程序，会用你在这台电脑上的权限运行。看一眼它做什么，再决定。'), yes: t('允许它运行'), no: t('不要'), of: t('自动化“{0}”', [title]) }),
    package: ({ title }) => ({ title: t('要安装：{0}', [title]), why: t('装好以后，它能在 Waymark 里运行。'), yes: t('安装'), no: t('不要'), of: t('安装“{0}”', [title]) }),
    confirm: ({ title }) => ({ title, why: '', yes: t('允许这一次'), no: t('拒绝') }),
    grant: ({ title }) => ({ title: t('要让“{0}”到点自己发布', [title]), why: t('允许以后，它每次到点都会自己做，不再一次次问你。'), yes: t('以后都允许'), no: t('不要'), of: t('定时任务“{0}”', [title]) }),
    help: ({ title }) => ({ title: title || t('要你来处理一下'), why: t('这一步只能你自己做。做完点“我处理好了”，它就接着往下做。'), yes: t('我处理好了'), no: t('不处理'), said: [t('你处理好了：{0}', [title]), t('你没有处理：{0}', [title])] }),
    money: ({ title }) => ({ title: title || t('这个对话用到了你定的上限'), why: t('接着做会继续花模型的钱。'), yes: t('接着做'), no: t('就到这里') })
  };
  // Tool permissions contain the exact MCP arguments. Keep every value visible, including new fields.
  const ASK_FIELDS = { target: '目标', page: '页面', program: '程序', file: '文件', args: '参数', effect: '权限范围', replaces: '替换', action: '操作', name: '名称', profile: '账号', when: '什么时候跑', inputs: '输入参数' };
  const EFFECT = { read: '只读', draft: '草稿', publish: '发布', pay: '付款', delete: '删除' };
  const permissionFields = part => {
    if (part.what !== 'script' && !(part.what === 'confirm' && part.request === null)) return;
    try {
      const data = JSON.parse(part.says);
      if (data && typeof data === 'object' && !Array.isArray(data)) return data;
    } catch { /* A provider or an earlier release may give a sentence instead. */ }
  };
  function askOf(part) {
    const ask = (Object.hasOwn(ASKS, part.what) ? ASKS[part.what] : ASKS.confirm)(part);
    const fields = permissionFields(part);
    if (!fields) return ask;
    const schedule = part.what === 'confirm' && part.title === 'automations schedule' && fields.action === 'schedule';
    if (schedule) {
      ask.title = ask.yes = t('新建定时任务');
      ask.of = [ask.title, fields.id, fields.when].filter(value => typeof value === 'string').join(' · ');
    }
    const rows = Object.entries(fields).map(([name, value]) => {
      if (schedule && name === 'action') return '';
      if (part.what === 'script' && name === 'args' && Array.isArray(value) && !value.length) return '';
      const label = schedule && name === 'id' ? t('自动化') : Object.hasOwn(ASK_FIELDS, name) ? t(ASK_FIELDS[name]) : name;
      const text = name === 'effect' && typeof value === 'string' && Object.hasOwn(EFFECT, value) ? t(EFFECT[value]) : typeof value === 'string' && value.trim() ? value : JSON.stringify(value);
      return `<dt>${esc(label)}</dt><dd translate="no">${esc(text)}</dd>`;
    }).join('');
    ask.fields = rows ? `<dl class="as-fields">${rows}</dl>` : '';
    return ask;
  }
  /** What has to be done on a page is done first, so until somebody has gone there that is the button to press. */
  const goHtml = (part, cls = '') => `<button type="button" class="btn ${cls}" data-as="go" data-f="go" data-part="${esc(part.id)}" data-id="${esc(part.page)}">${th('去处理')}</button>`;
  /**
   * `pending`: the same question as the safety gate has it, with its reasons and the text that would go. `young`: it has
   * just come, and a press that began before was not meant for it.
   */
  function askHtml(part, { ic, pending, busy, went, young }) {
    const ask = askOf(part), { shows } = part;
    if (part.state !== 'open') {
      const what = ask.of ?? ask.title, [yes, no] = ask.said ?? [t('你允许了：{0}', [what]), t('你没有同意：{0}', [what])], said = part.state === 'allowed' ? yes : part.state === 'refused' ? no : t('没有人回答，所以没有做：{0}', [what]);
      return `<p class="as-decided ${esc(part.state)}">${ic(part.state === 'allowed' ? 'check' : 'x')}<span>${esc(said)}</span></p>`;
    }
    const gate = pending && window.WaymarkConfirm.asked(pending), data = ` data-part="${esc(part.id)}"${busy ? ' disabled' : ''}`;
    return `<section class="as-ask card" data-part="${esc(part.id)}" role="group" aria-label="${th('等你确认')}"><div class="cf-head"><span class="cf-dot"></span><b>${part.what === 'help' ? th('等你处理') : th('等你确认')}</b>${part.until ? `<span class="cf-time" data-until="${esc(part.until)}"></span>` : ''}</div>
      <div class="cf-body"><h3>${esc(gate ? gate.title : ask.title)}</h3>${gate ? gate.body : `${ask.fields ?? (part.says && part.says !== part.title ? `<p class="cf-where" translate="no">${esc(part.says)}</p>` : '')}${ask.why ? `<p class="cf-why">${esc(ask.why)}</p>` : ''}`}
      ${shows?.what === 'script' ? `<details class="rc-more"><summary>${th('看它要运行的脚本')}</summary><pre class="rc-log rc-log-all" translate="no" tabindex="0">${esc(shows.text)}</pre></details>` : shows && Object.hasOwn(THINGS, shows.what) ? thingHtml(shows) : ''}</div>
      <div class="cf-acts"${young ? ' aria-disabled="true"' : ''}><button type="button" class="btn" data-as="refuse" data-f="refuse"${data}>${esc(ask.no)}</button>${part.always ? `<button type="button" class="btn" data-as="always" data-f="always"${data}>${th('以后都允许')}</button>` : ''}${part.page && went ? goHtml(part) : ''}<button type="button" class="btn${part.page && !went ? '' : ' primary'}" data-as="allow" data-f="allow"${data}>${esc(ask.yes)}</button>${part.page && !went ? goHtml(part, 'primary') : ''}</div></section>`;
  }

  /** Nobody did anything wrong, and going on is all there is to do. */
  const CALM = new Set(['RESTARTED', 'TOO_FAST', 'WENT_ROUND', 'NO_CONNECTION', 'CONNECTION_GONE']);
  function troubleHtml(part, { over, whoOf }) {
    const { reason, message, helps = [], until } = part, who = whoOf(part.provider);
    if (over) return `<p class="as-note">${esc(words.trouble(reason, who, message))}</p>`;
    return `<section class="as-trouble${CALM.has(reason) ? ' calm' : ''}" role="group" aria-label="${th('没做完')}"><p>${esc(words.trouble(reason, who, message))}${until ? ` <span data-until="${esc(until)}"></span>` : ''}</p>${message ? `<small translate="no">${esc(message)}</small>` : ''}
      ${helps.length ? `<div class="as-acts">${helps.map((help, index) => help.do === 'open' ? `<a class="btn sm${index ? '' : ' primary'}" href="${esc(/^https:\/\//.test(help.href) ? help.href : '#')}" target="_blank" rel="noopener noreferrer">${esc(words.help(help, who))}</a>` : act('help', words.help(help, who, reason), { cls: index ? '' : 'primary', data: ` data-do="${esc(help.do)}"` })).join('')}</div>` : ''}</section>`;
  }

  // ------------------------------------------------------------------------------------------------ all of it
  /**
   * The parts as items of patch.js, { key, html }. What a part looks like is made once and again only when it has changed,
   * so a long conversation costs no more than what is new in it. `look`: what the panel knows beside them (console-assistant.js).
   */
  function blocks(parts, look) {
    const { opened, wholes, pendings, busy, gone, young, made, working, pause } = look, list = [], days = new Map(), last = parts.at(-1), told = new Set();
    const put = (key, stamp, html) => { let one = made.get(key); if (!one || one.stamp !== stamp) made.set(key, one = { key, stamp, html: html() }); if (one.html) list.push(one); };
    const dayOf = at => { const minute = at.slice(0, 16); if (!days.has(minute)) days.set(minute, dayLabel(at)); return days.get(minute); };
    // What runs by the clock is shown with its switch, so it needs no second card as an automation.
    const clocked = new Set(parts.flatMap(({ turn: of, about }) => about?.schedule && about.recipe ? [`${of}:${about.recipe}`] : []));
    let day = '', turn;
    for (let at = 0; at < parts.length;) {
      const part = parts[at], on = dayOf(part.at);
      if (on !== day) { if (day || on !== t('今天')) put('day:' + on, on, () => `<p class="as-day">${esc(on)}</p>`); day = on; }
      if (part.turn !== turn) { turn = part.turn; told.clear(); }
      if (part.kind === 'did' || part.kind === 'thought') {
        let end = at;
        while (end < parts.length && (parts[end].kind === 'did' || parts[end].kind === 'thought')) end++;
        const own = parts.slice(at, end), tail = working && end === parts.length, key = 'steps:' + own[0].id;
        const stamp = [Math.max(...own.map(({ seq }) => seq)), own.length, tail, opened.has(key), ...own.filter(({ id }) => opened.has(id)).map(({ id }) => id + (wholes.has(id) ? '+' : ''))].join();
        put(key, stamp, () => stepsHtml(own, tail, look));
        // A thing that was touched several times in a turn is shown once, and shows what it is by now.
        for (const thing of own.flatMap(({ things = [] }) => things)) {
          const name = nameOfThing(thing);
          if (told.has(name) || thing.what === 'automation' && clocked.has(`${turn}:${thing.id}`)) continue;
          told.add(name);
          put(`thing:${part.turn}:${name}`, name + (thing.total ?? ''), () => thingHtml(thing));
        }
        at = end;
        continue;
      }
      const pending = part.kind === 'asks' && part.state === 'open' ? pendings.get(part.request) : undefined, over = part.kind === 'trouble' && part !== last;
      const DRAWN = { said: () => saidHtml(part, look), asks: () => askHtml(part, { ...look, pending, busy: busy.has(part.id), went: gone.has(part.id), young: young.has(part.id) }), trouble: () => troubleHtml(part, { over, whoOf: look.whoOf }), note: () => `<p class="as-note">${esc(words.note(part))}</p>` };
      if (Object.hasOwn(DRAWN, part.kind)) put(part.id, [part.seq, over, Boolean(pending), busy.has(part.id), gone.has(part.id), young.has(part.id)].join(), DRAWN[part.kind]);
      at++;
    }
    // Between two steps the model is thinking, and somebody who waits wants to know that it is.
    const quiet = working && (!last || last.kind === 'said' && last.done !== false || last.kind === 'did' && last.state !== 'running' || last.kind === 'note' || last.kind === 'asks');
    if (pause) put('thinking', pause.until, () => `<p class="as-thinking">${look.ic('wait')}<span>${esc(words.pause(pause.reason, look.whoOf()))}</span><small data-until="${esc(pause.until)}"></small></p>`);
    else if (quiet) put('thinking', last?.at, () => `<p class="as-thinking">${look.ic('spin')}<span>${th('正在想…')}</span>${last ? `<small data-since="${esc(last.at)}"></small>` : ''}</p>`);
    return list;
  }

  /** What a screen reader is told once a part is whole: not each letter, and the steps not at all. */
  function spoken(part, look) {
    if (part.kind === 'said' && part.by === 'assistant' && part.done !== false) { const box = document.createElement('template'); box.innerHTML = text(part.text, look); for (const button of box.content.querySelectorAll('button')) button.remove(); return box.content.textContent.replace(/\s+/g, ' ').trim(); }
    if (part.kind === 'asks' && part.state === 'open') return `${t('等你确认')}: ${askOf(part).title}`;
    if (part.kind === 'trouble') return words.trouble(part.reason, look.whoOf(part.provider), part.message);
    return '';
  }

  window.WaymarkAssistantParts = { blocks, spoken, scheduleHtml, automationHtml, runHtml, goneHtml, ours };
})();
