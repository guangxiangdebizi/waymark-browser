// When a schedule runs, said in one sentence that the server reads (src/schedules/when.ts): the field for it in every form
// that makes or changes a schedule, and how the page says it back. Whoever would rather press than write has buttons and
// fields below the sentence. They write it, so there is one place where the time stands.
// Data: POST /api/schedules/when.
(function () {
  'use strict';

  const { locale, t, th, at, zone } = window.WaymarkI18n;
  const { esc } = window.AgentLabels;
  const EVERY_DAY = [1, 2, 3, 4, 5, 6, 7];
  const dayNames = EVERY_DAY.map(day => new Date(2024, 0, day).toLocaleDateString(locale, { weekday: 'short' }));

  // ------------------------------------------------------------------------------------------------ in the words of the page
  const stamp = (iso, timeZone = zone()) => at(iso, { timeZone, weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', ...(new Date(iso).getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }) });
  const lastOf = path => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
  const daysText = days => days.length === 7 ? t('每天') : String(days) === '1,2,3,4,5' ? `${dayNames[0]}–${dayNames[4]}` : days.map(day => dayNames[day - 1]).join(' ');
  /** When a plan runs, in a few words. `follows`: the schedule it comes after, as the list names it. */
  function said({ interval, once, after, arrives, days, time, timezone, follows }) {
    if (once) return t('{0}，只一次', [stamp(once, timezone)]);
    if (after) return t(after.on === 'end' ? '“{0}”结束后' : '“{0}”成功后', [follows?.name ?? t('另一个定时任务')]);
    if (arrives) return arrives.pattern ? t('“{0}”里来了 {1}', [lastOf(arrives.folder), arrives.pattern]) : t('“{0}”里来了新文件', [lastOf(arrives.folder)]);
    if (!interval) return `${daysText(days)} ${time}`;
    const { every, unit } = interval;
    return unit === 'minutes' ? t('每 {0} 分钟', [every]) : unit === 'days' ? every === 1 ? t('每 24 小时') : t('每 {0} 天', [every]) : every === 1 ? t('每小时') : t('每 {0} 小时', [every]);
  }

  /** Why a sentence says no time that a schedule can have, by the code of the server and with what it names. */
  const either = ({ dates }) => t('可能是 {0}，也可能是 {1}。', dates);
  const WRONG = {
    EMPTY: () => t('还没写什么时候运行。'), NOT_UNDERSTOOD: ({ rest }) => rest ? t('没看懂“{0}”。', [rest]) : t('这句话里没有时间。'),
    NO_TIME: () => t('没说几点。'), NO_DAY: () => t('没说是只一次，还是每天都要。'), NO_WEEKDAY: () => t('没说是星期几。'),
    ONCE_OR_WEEKLY: ({ day }) => t('可以是只有下个{0}，也可以是每个{0}。', [dayNames[day - 1]]),
    WHICH_WEEK: either, WHICH_DATE: either, WHICH_MIDNIGHT: about => about.dates ? either(about) : about.days ? either({ dates: about.days.map(day => `${dayNames[day - 1]} 00:00`) }) : t('24:00 已经是第二天了，要说清楚是哪一天。'),
    WHICH_HOUR: ({ time }) => t('{0} 和写的上午、下午对不上。', [time]), EVERY_OR_GAP: ({ days }) => t('可以是每 {0} 天，也可以是每 {1} 天。', [days, days + 1]),
    MANY_TIMES: () => t('一个任务只有一个钟点。几个钟点就建几个任务，或者改成每隔一段时间。'), MANY_DAYS: () => t('隔几周一次的话，只能选一个星期几。'), TWO_WAYS: () => t('里面说了两种时间，只能留一种。'),
    TOO_OFTEN: ({ least }) => t('间隔最短 {0} 分钟。', [least]), TOO_FAR: () => t('太久了，最长十年。'), BY_MONTH: () => t('不能按月或按年。可以按星期几，或者每隔多少天。'),
    STARTS_LATER: ({ date }) => t('按钟点的任务会从最近一次开始，等不到 {0}。改成每隔一段时间，就能定从哪天起。', [date]), ENDS: () => t('任务没有结束的日子。不再需要时关掉它，或者只跑一次。'),
    WINDOW: () => t('不能只在一天里的某几个小时运行。'), NOW: () => t('现在就要跑的话不用定时，直接点“立即运行”。'), PAST: ({ at: time }) => t('{0} 已经过了。', [time]),
    NO_SUCH_DATE: () => t('没有这一天。'), NO_SUCH_TIME: ({ time, zone: there }) => there ? t('没有 {0}：那天时钟会拨快，正好跳过它。', [time]) : t('没有 {0} 这个时间。', [time]),
    OTHER_WEEKDAY: ({ date, day }) => t('{0} 是{1}，和写的星期几对不上。', [date, dayNames[day - 1]]),
    NO_SCHEDULE: ({ name }) => t('没有叫“{0}”的定时任务。', [name]), SEVERAL_SCHEDULES: ({ name, ids }) => t('有 {0} 个定时任务都叫“{1}”，在下面选一个。', [ids.length, name]),
    ONLY_FAILED: () => t('不能只接在失败的运行后面。可以接在每次结束后，或者每次成功后。'), NO_FOLDER: () => t('没说是哪个文件夹。要写完整的路径。'),
    CRON: ({ why }) => why === 'dates' ? t('按几号来的 crontab 用不了，可以按星期几。') : why === 'uneven' ? t('这几次之间隔得不一样长，一个任务只有一个钟点。') : t('这不是一行能用的 crontab。'),
    NEEDS_GRANT: ({ effect }) => t('要先允许它{0}：点“编辑”，勾上允许再保存。', [window.WaymarkRecipeForm.grantText(effect)]), CHANGED_SINCE: () => t('你看过以后它又变了，所以没有允许。再看一眼。'),
    CIRCLE: ({ names }) => { const turn = [...names].reverse(); return t('这样会绕成一圈，自己触发自己：{0}', [[...turn, turn[0]].join(' → ')]); },
    IN_TRASH: ({ name }) => t('“{0}”在回收站里，先把它还原。', [name]), NO_SUCH_FOLDER: ({ folder }) => t('没有这个文件夹：{0}', [folder]),
    FOLDER_CLOSED: ({ folder, why }) => why === 'TOO_MANY_FILES' ? t('{0} 里的文件太多。写明看哪种文件，或者换一个专门放新文件的文件夹。', [folder]) : t('打不开这个文件夹：{0}', [folder])
  };
  /** What the server refused, in the language of the page where this knows it. */
  const reason = ({ code, about, message }) => Object.hasOwn(WRONG, code ?? '') ? WRONG[code](about ?? {}) : message;

  // ------------------------------------------------------------------------------------------------ in a sentence
  // The server reads Chinese and English. These words are for it, and no text of the page.
  const CHINESE = /^zh/.test(locale), WORDS = locale === 'zh-TW'
    ? { daily: '每天', every: '每', week: '週', numbers: '一二三四五六日', to: '至', minutes: '分鐘', hours: '小時', days: '天', from: '，從', since: '起', once: '一次', end: '結束後', success: '成功後', inside: '裡有新', of: '的', files: '檔案時' } // i18n-ignore
    : { daily: '每天', every: '每', week: '周', numbers: '一二三四五六日', to: '至', minutes: '分钟', hours: '小时', days: '天', from: '，从', since: '起', once: '一次', end: '结束后', success: '成功后', inside: '里有新', of: '的', files: '文件时' }; // i18n-ignore
  const ENGLISH_DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
  /** A name in quotes that are not in it. */
  const quoted = name => { const [open, close] = [...(CHINESE ? ['“”'] : []), '""', '“”', '「」', '『』', '《》'].find(pair => ![...pair].some(sign => name.includes(sign))) ?? '""'; return open + name + close; };
  const patternText = pattern => /[\s,;，；]/.test(pattern) ? quoted(pattern) : pattern;
  function weekText(days) {
    if (days.length === 7) return CHINESE ? WORDS.daily : 'every day';
    const names = days.map(day => CHINESE ? WORDS.week + WORDS.numbers[day - 1] : ENGLISH_DAYS[day - 1]);
    if (String(days) === '1,2,3,4,5') return CHINESE ? names[0] + WORDS.to + names[4] : 'Monday to Friday';
    return CHINESE ? (names.length === 1 ? WORDS.every : '') + names.join('、') : `every ${names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`}`;
  }
  /** The time as the fields below the sentence have it, as a sentence that the server reads: Chinese on a Chinese page, or else English. */
  const SENTENCES = {
    days: ({ time, days }) => CHINESE ? `${weekText(days)} ${time}` : `${weekText(days)} at ${time}`,
    every: ({ every, unit, from }) => CHINESE ? `${WORDS.every} ${every} ${WORDS[unit]}${from ? `${WORDS.from} ${from} ${WORDS.since}` : ''}` : `every ${every} ${every === 1 ? unit.slice(0, -1) : unit}${from ? ` from ${from}` : ''}`,
    once: ({ at: time }) => CHINESE ? `${time} ${WORDS.once}` : `once on ${time.replace(' ', ' at ')}`,
    after: ({ name, on }) => CHINESE ? `${quoted(name)}${WORDS[on]}` : `after ${quoted(name)} ${on === 'end' ? 'ends' : 'succeeds'}`,
    files: ({ folder, pattern }) => CHINESE ? `${quoted(folder)}${WORDS.inside}${pattern ? `${WORDS.of} ${patternText(pattern)} ` : ''}${WORDS.files}` : `when a file${pattern ? ` matching ${patternText(pattern)}` : ''} arrives in ${quoted(folder)}`
  };
  const sentenceOf = shape => SENTENCES[shape.kind](shape) + (shape.zone === zone() || shape.kind === 'after' || shape.kind === 'files' ? '' : ` (${shape.zone})`);

  /** 2026-12-29 09:00 by the clock of a zone. */
  const wall = (iso, timeZone) => new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso));
  /** The name by which the server knows the schedule that a plan follows: its own sentence has it, or the id where two have one name. */
  const calledIn = (sentence, id) => /^after .(.*). (?:ends|succeeds)$/s.exec(sentence ?? '')?.[1] ?? id;
  /** The times of a plan as the fields below the sentence have them. */
  function shapeOf({ time, days, interval, once, after, arrives, timezone, said: sentence }) {
    if (once) return { kind: 'once', zone: timezone, at: wall(once, timezone) };
    if (after) return { kind: 'after', zone: timezone, schedule: after.schedule, name: calledIn(sentence, after.schedule), on: after.on };
    if (arrives) return { kind: 'files', zone: timezone, folder: arrives.folder, pattern: arrives.pattern ?? '' };
    // An interval that begins now was given no beginning.
    if (interval) return { kind: 'every', zone: timezone, every: interval.every, unit: interval.unit, from: Math.abs(Date.parse(interval.anchor) - Date.now()) < 120_000 ? '' : wall(interval.anchor, timezone) };
    return { kind: 'days', zone: timezone, time, days };
  }
  const sentence = plan => sentenceOf(shapeOf(plan));

  // ------------------------------------------------------------------------------------------------ the field
  const KINDS = () => [['days', t('每天或每周')], ['every', t('每隔一段时间')], ['once', t('到点跑一次')], ['after', t('接在另一个任务后面')], ['files', t('来了新文件')]];
  /** A schedule nobody has said anything about yet. */
  const usual = () => sentenceOf({ kind: 'days', zone: zone(), time: '09:00', days: EVERY_DAY });
  /**
   * `once`: what it is called to run it not by itself, where that is a choice; `mode` says which of the two is chosen.
   * What stands here is kept by `typed` for a form that is drawn again.
   */
  function html({ text = usual(), mode = 'clock', legend = t('什么时候跑'), once } = {}) {
    const way = (value, label) => `<label class="rc-check"><input type="radio" name="rc-often" value="${value}"${mode === value ? ' checked' : ''}> ${esc(label)}</label>`;
    return `<fieldset class="rc-often wh"><legend>${esc(legend)}</legend>${once ? `<div class="wh-ways">${way('clock', t('自动'))}${way('once', once)}</div>` : ''}
      <div class="wh-time"><input class="input" data-when maxlength="1000" spellcheck="false" autocomplete="off" autocapitalize="off" enterkeyhint="done" aria-label="${esc(legend)}" value="${esc(text)}" placeholder="${th('例如：{0}', [CHINESE ? SENTENCES.days({ time: '08:30', days: [1, 2, 3, 4, 5] }) : 'every weekday at 8:30'])}">
        <div class="wh-kinds">${KINDS().map(([kind, label]) => `<button type="button" data-when-kind="${kind}" aria-pressed="false">${esc(label)}</button>`).join('')}</div>
        <div class="wh-parts" hidden></div><div class="wh-read" role="status"></div></div></fieldset>`;
  }

  const select = (part, label, options, chosen) => `<select class="select" data-part="${part}" aria-label="${esc(label)}">${options.map(([value, name]) => `<option value="${esc(value)}"${String(value) === String(chosen) ? ' selected' : ''}>${esc(name)}</option>`).join('')}</select>`;
  /** What can be pressed or picked instead of written, by the kind of time. */
  const PARTS = {
    days: ({ time, days }) => `<input class="input" type="time" data-part="time" value="${esc(time)}" aria-label="${th('时间')}"><div class="sc-days" role="group" aria-label="${th('只在某几天')}">${dayNames.map((day, i) => `<label><input type="checkbox" data-part="day" value="${i + 1}"${days.includes(i + 1) ? ' checked' : ''}><span>${esc(day)}</span></label>`).join('')}</div>`,
    every: ({ every, unit, from }) => `<input class="input" type="number" min="1" inputmode="numeric" data-part="every" value="${esc(every)}" aria-label="${th('间隔数量')}">${select('unit', t('单位'), [['minutes', t('分钟')], ['hours', t('小时')], ['days', t('天')]], unit)}<input class="input" type="datetime-local" data-part="from" value="${esc(from.replace(' ', 'T'))}" aria-label="${th('起始：{0}', [''])}">`,
    once: ({ at: time }) => `<input class="input" type="datetime-local" data-part="at" value="${esc(time.replace(' ', 'T'))}" aria-label="${th('时间')}">`,
    after: ({ schedule, on }, others) => select('schedule', t('另一个定时任务'), [...(others.some(({ id }) => id === schedule) ? [] : [['', t('选一个…')]]), ...others.map(({ id, name }) => [id, name])], schedule) + select('on', t('在它的哪次运行之后'), [['success', t('每次成功后')], ['end', t('每次结束后，不管成没成功')]], on),
    files: ({ folder, pattern }) => `<input class="input wh-folder" data-part="folder" value="${esc(folder)}" spellcheck="false" autocapitalize="off" aria-label="${th('文件夹')}" placeholder="${th('文件夹的完整路径')}"><input class="input" data-part="pattern" value="${esc(pattern)}" spellcheck="false" autocapitalize="off" aria-label="${th('只看哪些文件')}" placeholder="${th('只看哪些文件，例如 {0}', ['*.xlsx'])}">`
  };
  /** What the fields say now. Undefined: one of them says nothing yet. */
  function partsOf(place, shape) {
    const value = part => place.querySelector(`[data-part="${part}"]`)?.value.trim() ?? '', days = [...place.querySelectorAll('[data-part="day"]:checked')].map(({ value: day }) => Number(day));
    const now = { days: () => value('time') && days.length ? { time: value('time'), days } : undefined, every: () => Number.isInteger(Number(value('every'))) && Number(value('every')) > 0 ? { every: Number(value('every')), unit: value('unit'), from: value('from').replace('T', ' ') } : undefined,
      once: () => value('at') ? { at: value('at').replace('T', ' ') } : undefined, after: () => value('schedule') ? { schedule: value('schedule'), on: value('on') } : undefined, files: () => value('folder') ? { folder: value('folder'), pattern: value('pattern') } : undefined }[shape.kind]();
    return now && { ...shape, ...now };
  }

  /** The state of each field on the page, for as long as it is there. */
  const states = new WeakMap();
  const fieldOf = place => place.querySelector('.wh');
  const textOf = field => field.querySelector('[data-when]').value.trim();

  /** Schedules by the name the server knows them by: the id, where two have one name. */
  async function others(state) {
    const { items } = await state.api.get('/api/schedules'), count = new Map(), plain = name => name.normalize('NFKC').toLowerCase().trim();
    for (const { name } of items) count.set(plain(name), (count.get(plain(name)) ?? 0) + 1);
    return items.filter(({ id }) => id !== state.plan?.id).map(({ id, name }) => ({ id, name, called: count.get(plain(name)) === 1 ? name : id }));
  }

  function drawParts(field, state) {
    const place = field.querySelector('.wh-parts'), { shape } = state, shows = shape && !(shape.kind === 'after' && !state.others);
    place.hidden = !shows;
    if (!shows) return;
    // Who is at work in one of these fields wrote the sentence with it, so it says the same already.
    const now = place.dataset.kind === shape.kind ? partsOf(place, shape) : undefined;
    if (now && JSON.stringify(now) === JSON.stringify(shape)) return;
    place.dataset.kind = shape.kind;
    place.innerHTML = PARTS[shape.kind](shape, state.others);
  }

  function readingHtml({ when, said: sentence, next, there }, state) {
    const elsewhere = next.length && when.timezone !== zone(), name = state.others?.find(({ id }) => id === when.after?.schedule)?.name ?? calledIn(sentence, '');
    const more = when.after ? when.after.on === 'end' ? t('它每次结束后就接着运行，不管成没成功。') : t('它每次成功后就接着运行；没成功就不运行。')
      : when.arrives ? t('有文件放进来或改过，放好以后就运行，一起来的算一次。') + (there ? ' ' + t('现在里面的 {0} 个不算。', [there]) : '')
        : when.once ? '' : t(elsewhere ? '按你这里的时间，接下来：{0}' : '接下来：{0}', [next.map(time => stamp(time)).join(' · ')]);
    return `<b>${esc(said({ ...when, follows: { name } }))}</b>${elsewhere ? ` <span>${esc(when.timezone)}${when.once ? ` · ${esc(t('按你这里的时间是 {0}', [stamp(when.once)]))}` : ''}</span>` : ''}${more ? `<p>${esc(more)}</p>` : ''}${sentence.includes('(each of 24 hours)') ? `<p>${th('1 天按 24 小时计算，时钟拨快拨慢后钟点会变。')}</p>` : ''}`;
  }
  const problemHtml = problem => `<p class="wh-wrong">${esc(reason(problem))}</p><div class="wh-try">${problem.examples.map(example => `<button type="button" class="btn sm" data-when-say="${esc(example)}">${esc(example)}</button>`).join('')}</div>`;

  function draw(field, state) {
    const read = field.querySelector('.wh-read'), { answer, text } = state, { problem } = answer;
    if (answer.when) state.shape = shapeOf({ days: EVERY_DAY, ...answer.when, said: answer.said });
    // Nobody has to know how a schedule is called to find it.
    else if (['NO_SCHEDULE', 'SEVERAL_SCHEDULES'].includes(problem.code) && state.others?.length) state.shape = { kind: 'after', zone: state.zone, on: 'success' };
    if (state.shape?.kind === 'days') state.daily = state.shape;
    for (const button of field.querySelectorAll('[data-when-kind]')) button.setAttribute('aria-pressed', String(button.dataset.whenKind === state.shape?.kind));
    field.classList.toggle('wh-unclear', Boolean(problem) && state.kept !== text);
    read.innerHTML = !text ? '' : problem ? problemHtml(problem) : readingHtml(answer, state);
    drawParts(field, state);
  }

  /** Has the server read what stands in the field. An answer to an earlier sentence is not shown any more. */
  async function look(field, state) {
    const text = textOf(field), ticket = ++state.ticket;
    clearTimeout(state.timer);
    let answer = { problem: { code: 'EMPTY', examples: [] } }, heard = true;
    if (text) try { answer = await state.api.post('/api/schedules/when', { text, timezone: state.zone, ...(state.plan ? { id: state.plan.id } : {}) }); } catch (error) { answer = { problem: { message: error.message, examples: [] } }; heard = false; }
    if (ticket !== state.ticket) return;
    if ((answer.when?.after || /_SCHEDULES?$/.test(answer.problem?.code)) && !state.others) state.others = await others(state).catch(() => undefined);
    if (ticket !== state.ticket) return;
    Object.assign(state, { answer, text, heard });
    draw(field, state);
  }

  /** Puts a sentence into the field and has it read. `kept`: the fields below wrote it, so they stay as they are, also while it is not whole. */
  function say(field, state, text, kept = false) {
    field.querySelector('[data-when]').value = text;
    state.kept = kept ? text : undefined;
    return look(field, state);
  }

  /** The kind that was pressed, filled in with what is known, for somebody to change. Which schedule or folder is meant nobody can know. */
  async function begin(field, state, kind) {
    const ticket = ++state.ticket;
    clearTimeout(state.timer);
    // Remember edits even when the preview for the previous choice has not returned yet.
    if (state.shape?.kind === 'days') state.daily = state.shape;
    if (state.shape?.kind === 'every') state.interval = state.shape;
    const { time = '09:00', days = EVERY_DAY } = state.daily ?? {};
    if (kind === 'after') state.others ??= await others(state).catch(() => []);
    if (ticket !== state.ticket) return;
    if (kind === 'after' && !state.others.length) { field.querySelector('.wh-read').innerHTML = `<p class="wh-wrong">${th('还没有别的定时任务，先建一个。')}</p>`; return; }
    const tomorrow = wall(Date.now() + 86_400_000, state.zone).slice(0, 10);
    state.shape = { kind, zone: state.zone, ...{ days: state.daily ?? { time, days }, every: state.interval ?? { every: 6, unit: 'hours', from: '' }, once: { at: `${tomorrow} ${time}` }, after: { on: 'success' }, files: { folder: '', pattern: '' } }[kind] };
    drawParts(field, state);
    const known = kind !== 'after' && kind !== 'files';
    await say(field, state, known ? sentenceOf(state.shape) : '', true);
    if (!known) field.querySelector('.wh-parts [data-part]').focus();
  }

  /** Makes the field in `place` work. `plan`: the schedule that is changed. */
  function wire(place, { api, plan }) {
    const field = fieldOf(place), input = field?.querySelector('[data-when]');
    if (!field) return;
    const state = { api, plan, zone: plan?.timezone ?? zone(), ticket: 0, first: plan && sentence(plan) };
    states.set(field, state);
    const auto = () => { const way = field.querySelector('[name="rc-often"][value="clock"]'); if (way) way.checked = true; };
    input.addEventListener('input', () => { auto(); ++state.ticket; clearTimeout(state.timer); state.timer = setTimeout(() => look(field, state), 300); });
    field.addEventListener('click', event => {
      const kind = event.target.closest('[data-when-kind]')?.dataset.whenKind, example = event.target.closest('[data-when-say]')?.dataset.whenSay;
      if (kind) { auto(); void begin(field, state, kind); } else if (example) { auto(); void say(field, state, example); input.focus(); }
    });
    field.querySelector('.wh-parts').addEventListener('change', event => {
      const parts = event.currentTarget, shape = partsOf(parts, state.shape);
      // A week has one day at least, and a field that was emptied is still being filled in.
      auto();
      if (!shape) {
        if (event.target.dataset.part === 'day') event.target.checked = true;
        else {
          ++state.ticket;
          clearTimeout(state.timer);
          input.value = '';
          field.querySelector('.wh-read').textContent = '';
        }
        return;
      }
      if (shape.kind === 'after') shape.name = state.others.find(({ id }) => id === shape.schedule)?.called ?? shape.schedule;
      state.shape = shape;
      void say(field, state, sentenceOf(shape), true);
    });
    void look(field, state);
  }

  /** What stands in the form, for one that is drawn again. */
  const typed = place => ({ text: fieldOf(place).querySelector('[data-when]').value, mode: place.querySelector('[name="rc-often"]:checked')?.value ?? 'clock' });
  const timesOf = plan => Object.fromEntries(['time', 'days', 'timezone', 'interval', 'once', 'after', 'arrives'].filter(name => plan[name] !== undefined).map(name => [name, plan[name]]));
  /** The fields of the request that say when it runs. Undefined: not by itself. Where the form says nothing that works it throws, in the language of the page. */
  async function read(place) {
    const field = fieldOf(place), state = states.get(field), text = textOf(field);
    if (typed(place).mode === 'once') return undefined;
    // Untouched, the plan keeps its times to the minute.
    if (state.plan && text === state.first) return timesOf(state.plan);
    if (state.text !== text || !state.heard) await look(field, state);
    if (text !== textOf(field) || !state.answer || state.text !== text) throw new Error(t('还没写什么时候运行。'));
    if (state.answer.problem) { field.querySelector('[data-when]').focus({ preventScroll: true }); throw new Error(reason(state.answer.problem)); }
    return { when: text, timezone: state.zone };
  }

  /** What kind of time stands there: `days`, `every`, `once`, `after` or `files`. */
  const kindIn = place => states.get(fieldOf(place)).shape?.kind;

  window.WaymarkWhen = { said, sentence, stamp, reason, html, wire, typed, read, kindIn, lastOf };
})();
