// Scripts of one's own as automations (docs/mounting.md): dropped, pasted or pointed at, read without being run, filled in,
// tried at once, watched while they run, and changed later. Part of the automations page (console-recipes.js).
// Data: /api/recipes/inspect, /add, /:id/draft, /runs/:run/log (src/web/recipeRoutes.ts).
(function () {
  'use strict';

  const { t, th } = window.WaymarkI18n;
  const { esc } = window.AgentLabels;
  const { ago } = window.WaymarkList;
  const When = window.WaymarkWhen, Drafts = window.WaymarkDrafts;
  const { fieldHtml, readForm, gapIn, wireForm, statusName, draftActs, needsGrant } = window.WaymarkRecipeForm;
  const nameOf = path => String(path).split(/[\\/]/).at(-1);
  /** What a new script is called while nobody has saved it (console-drafts.js). */
  const NEW = 'script';
  const ENDINGS = '.py,.pyw,.js,.mjs,.cjs,.ps1,.sh,.bash,.bat,.cmd';

  // ------------------------------------------------------------------------------------------------ what is wrong, in words
  /** What stands against a script, by the code the server gives it. Its own words are left as they are. */
  const NOTES = {
    PACKAGES_MISSING: ({ packages, python }) => ({ text: t('运行它的 Python 里还没有这些包：{0}', [packages]), command: pip(python, packages) }),
    OTHER_PYTHON: ({ python }) => ({ text: t('会用这个 Python 运行，它需要的包都在里面：{0}', [python]), calm: true }),
    MODULES_ELSEWHERE: ({ modules }) => ({ text: t('从这里没有找到：{0}。脚本自己加了 Python 的查找路径，运行时也许能找到，试跑一次就知道。', [modules]), calm: true }),
    THERE: ({ name }) => ({ text: t('这个已经挂着了，名字是“{0}”。再添加一次，改的就是它。', [name]), calm: true }),
    ASKS: () => ({ text: t('脚本会停下来等人输入，自动运行时没有人在。改成参数，它就会变成这里的一个框。') }),
    REPEATS: () => ({ text: t('脚本自己会一直循环下去。去掉循环，在下面设好多久跑一次就行；不然到时间会被结束。') }),
    COMMANDS: ({ count }) => ({ text: t('脚本里有 {0} 个子命令。把要用的那个写在“另加的参数”最前面。', [count]) }),
    MISTAKE: ({ line, message }) => ({ text: t('脚本第 {0} 行写错了：{1}', [line, message]) }),
    NO_INTERPRETER: ({ runner }) => ({ text: runner === 'python' ? t('这台电脑上没有找到 Python。装好以后就能运行。') : t('这台电脑上没有能运行它的程序。') }),
    NOT_READ: () => ({ text: t('没能读出脚本要填什么。它照样能运行，参数可以写在“另加的参数”里。') })
  };
  const quoted = path => /\s/.test(path) ? `"${path}"` : path;
  const pip = (python, packages) => `${quoted(python)} -m pip install ${packages}`;
  const commandHtml = command => `<span class="rc-command"><code translate="no">${esc(command)}</code><button type="button" class="btn sm" data-copy-command="${esc(command)}">${th('复制')}</button></span>`;
  function noteHtml({ code, about = {}, text }) {
    const { text: said, command, calm } = Object.hasOwn(NOTES, code) ? NOTES[code](about) : { text };
    return `<li class="${calm ? 'calm' : ''}">${esc(said)}${command ? commandHtml(command) : ''}</li>`;
  }

  /** Why a run of a script failed. `said`: its own last words. */
  const WHY = {
    PACKAGE_MISSING: ({ package: name, python }) => ({ text: t('脚本需要 {0}，运行它的程序里没有。装上再运行一次：', [name]), command: python ? pip(python, name) : `npm install ${name}` }),
    ASKED_FOR_INPUT: () => ({ text: t('脚本停下来等人输入，但自动运行时没有人在。改成参数，它就会变成表单里的一个框。') }),
    FILE_MISSING: ({ path }) => ({ text: t('脚本没有找到文件 {0}。不是完整路径的，会从脚本所在的文件夹找起。', [path]) }),
    SCRIPT_ERROR: () => ({ text: t('脚本本身有写错的地方，没有跑起来。') }),
    PROGRAM_GONE: ({ path }) => ({ text: t('脚本已经不在原来的位置：{0}。放回去，或者从新位置再添加一次。', [path]) }),
    PROGRAM_CHANGED: () => ({ text: t('脚本在你允许之后被改过，所以没有运行。看一遍新的内容，再添加一次。') }),
    NO_INTERPRETER: ({ runner }) => NOTES.NO_INTERPRETER({ runner }),
    PROGRAM_SAYS_FAILED: () => ({ text: '' }),
    PROGRAM_FAILED: ({ exit }) => ({ text: exit === undefined || exit === null ? t('脚本被外面结束了。') : t('脚本没有正常结束（退出码 {0}）。', [exit]) })
  };
  /** The same in one line, for a card and for Home. */
  function whyText({ error }) {
    const { reason, about = {}, message = '' } = error ?? {}, { text } = Object.hasOwn(WHY, reason) ? WHY[reason](about) : { text: '' };
    return (text || String(about.said ?? message).trim().split('\n').at(-1)).replace(/[：:]\s*$/, '');
  }
  function whyHtml({ error }) {
    if (!error) return '';
    const about = error.about ?? {}, { text, command } = Object.hasOwn(WHY, error.reason) ? WHY[error.reason](about) : { text: '' }, said = about.said ?? (text ? '' : error.message);
    return `<div class="pz-fail rc-why" role="alert">${text ? `<p>${esc(text)}</p>` : ''}${command ? commandHtml(command) : ''}${said ? `<pre translate="no">${esc(said)}</pre>` : ''}</div>`;
  }

  // ------------------------------------------------------------------------------------------------ cards
  const DOES = { publish: () => t('会发布'), delete: () => t('会删除'), pay: () => t('会付款') };
  const effectWarn = effect => needsGrant(effect) ? `<span class="pz-badge warn">${esc(DOES[effect]?.() ?? effect)}</span>` : '';
  /** Where it lies, and whether its file counts or a copy of it. */
  function placeHtml({ effects, mounted: { file } }) {
    const kept = !/[\\/]/.test(file);
    return `<p class="rc-places">${effectWarn(effects)} <span translate="no" title="${esc(file)}">${esc(kept ? file : nameOf(file))}</span> · ${kept ? th('内容存在 Waymark 里') : th('跟着原文件走，改了就生效')}</p>`;
  }
  const saidOf = ({ description, mounted: { file } }) => description === nameOf(file) ? '' : description;
  const actsHtml = (recipe, ic) => `<button class="btn sm primary" data-rc="start" data-id="${esc(recipe.id)}">${th('运行')}</button><button class="btn sm ghost" data-rc="more" data-id="${esc(recipe.id)}" aria-haspopup="menu" aria-label="${th('更多操作：{0}', [recipe.name])}">${ic('more')}</button>`;
  /** A script that is hung up: what it is, where it lies, when it runs, and what it said last. */
  function card(recipe, plans, runs, { setupHtml, ic }) {
    const mine = plans.filter(plan => plan.recipe?.id === recipe.id), last = runs.find(run => run.recipe.id === recipe.id && run.status !== 'running'), said = saidOf(recipe);
    return `<article class="card rc-card rc-mine" data-id="${esc(recipe.id)}"><div class="rc-head"><h3 translate="no"><a href="${window.WaymarkAutomation.linkTo(recipe.id)}">${esc(recipe.name)}</a></h3><span class="rc-mine-acts">${actsHtml(recipe, ic)}</span></div>
      ${said ? `<p translate="no">${esc(said)}</p>` : ''}
      ${placeHtml(recipe)}
      ${mine.length ? `<div class="rc-setups">${mine.map(setupHtml).join('')}</div>` : last ? `<p class="rc-last"><span class="pz-badge ${last.status === 'succeeded' ? 'ok' : 'bad'}">${esc(statusName(last.status))}</span> <small class="muted">${esc(ago(last.startedAt))}</small> ${last.error ? `<span>${esc(whyText(last))}</span>` : `<span translate="no">${esc(last.report?.summary ?? '')}</span>`}</p>` : ''}
      ${mine.length ? '' : `<div class="pz-acts"><button class="btn sm" data-rc="schedule" data-id="${esc(recipe.id)}">${th('让它自己定时跑…')}</button></div>`}</article>`;
  }

  /** Before the first one there is a place for it, and it says what may be put there. */
  const emptyCard = () => `<button type="button" class="card rc-drop" data-rc="add"><b>${th('把你的脚本挂上来')}</b><span>${th('把文件拖到这里，或者点一下，粘贴路径、命令或代码。Waymark 先读一遍，列出要填什么、缺什么，不会直接运行。')}</span></button>`;

  /** One run of a script: how far it is and what it says while it works, or what came of it. */
  function runHtml(run, recipe, plans, { badge, duration, when, STATUS_CLASS }) {
    const { done = 0, total = 0, now = '' } = run.counted ?? {}, running = run.status === 'running', plan = plans.find(({ id }) => id === run.schedule), files = run.files ?? [];
    const lines = (run.log ?? '').trimEnd().split('\n').slice(-6).join('\n');
    return `<div class="rc-run" data-run="${esc(run.run)}"><div class="rc-run-main"><b translate="no">${esc(plan?.name ?? recipe.name)}</b> ${running ? '' : badge(run.status === 'interrupted' ? t('没跑完') : statusName(run.status), STATUS_CLASS[run.status] ?? '')}
      <small class="muted">${esc([when(run.startedAt), duration(run.durationMs)].filter(Boolean).join(' · '))}</small>
      ${running ? `<p class="rc-now" role="status">${total ? esc(t('做了 {0}/{1}', [done, total])) : th('正在运行…')}${now ? ` · <span translate="no">${esc(now)}</span>` : ''}</p>${total ? `<progress max="${total}" value="${done}" aria-label="${th('进度')}"></progress>` : ''}${lines ? `<pre class="rc-log" translate="no">${esc(lines)}</pre>` : ''}`
        : run.report?.summary ? `<p class="rc-said" translate="no">${esc(run.report.summary)}</p>` : run.status === 'succeeded' ? `<p class="muted">${th('跑完了，脚本没有留下话。')}</p>` : ''}
      ${running ? '' : whyHtml(run)}${files.length && !run.whole ? `<p class="muted">${esc(t('留下 {0} 个文件', [files.length]))}: <span translate="no">${esc(files.slice(0, 3).map(file => file.name).join(t('、')))}</span></p>` : ''}</div>
      <div class="pz-acts">${running ? `<button class="btn sm danger" data-rc="stop" data-run="${esc(run.run)}">${th('停止')}</button>`
        : `${draftActs(run, recipe.effects)}${(run.rows || files.length || run.report?.summary) && !run.whole ? `<button class="btn sm" data-rc="found" data-run="${esc(run.run)}">${th('看结果')}</button>` : ''}${run.programs ? `<button class="btn sm ghost" data-rc="log" data-run="${esc(run.run)}">${th('看过程')}</button>` : ''}${recipe.gone ? '' : `<button class="btn sm ghost" data-rc="restart" data-run="${esc(run.run)}">${th('再来一次')}</button>`}`}</div></div>`;
  }

  /** What an AI wants to hang up. A person sees what would run before they say yes: the program that starts it, its words and its text. */
  function proposalHtml({ request, by, at, draft, program, script, changes }) {
    const { properties } = draft.inputs, wants = Object.entries(properties).map(([name, field]) => field.title || name), { source } = draft, words = wordsText(draft.args), name = changes && changes !== draft.name ? `${changes} → ${draft.name}` : draft.name;
    const says = (label, value) => value ? `<p class="muted rc-note">${th(label)}: <span translate="no">${esc(value)}</span></p>` : '';
    return `<article class="card rc-card rc-proposal" data-request="${esc(request)}"><div class="rc-head"><h3>${esc(t(changes ? 'AI 想改“{0}”' : 'AI 想加一个自动化：{0}', [name]))}</h3><small class="muted">${esc([by, ago(at)].join(' · '))}</small></div>
      ${draft.description && draft.description !== nameOf(source.path ?? source.file) ? `<p translate="no">${esc(draft.description)}</p>` : ''}
      <p>${effectWarn(draft.effect)} ${esc(wants.length ? t('运行时要填：{0}', [wants.join(t('、'))]) : t('什么都不用填。'))} ${source.path ? `<span translate="no">${esc(source.path)}</span>` : ''}</p>
      ${says('用哪个程序运行', program === source.path ? '' : program)}${says('另加的参数', words)}
      ${script === undefined ? '' : `<details class="rc-more"><summary>${th('看它要运行的脚本')}</summary><pre class="rc-log rc-log-all" translate="no" tabindex="0">${esc(script)}</pre></details>`}
      <p class="muted rc-note">${th('允许之后它才能运行，用的是你在这台电脑上的权限。')}</p>
      <div class="pz-acts"><button class="btn sm" data-rc="decline" data-request="${esc(request)}">${th('不要')}</button><button class="btn sm primary" data-rc="allow" data-request="${esc(request)}">${th('允许')}</button></div></article>`;
  }

  // ------------------------------------------------------------------------------------------------ which script
  /** Why a script could not be read, in the person's language. */
  function refusal(error) {
    const { reason, path = '' } = error.data?.data ?? {};
    return ({ SCRIPT_GONE: t('{0} 不在那里。检查一下路径；在 Windows 上按住 Shift 右键点文件，可以“复制为路径”。', [path]), SCRIPT_FOLDER: t('{0} 是一个文件夹。选里面的脚本：', [path]),
      SCRIPT_PATH: t('这里面没有脚本的完整路径，例如 {0}', ['C:\\work\\check.py']), SCRIPT_KIND: t('认不出这是什么脚本。能用的是：{0}', [ENDINGS.replaceAll(',', ' ')]) })[reason] ?? error.message;
  }

  /** Asks for a script and answers with what was read in it. What is dropped or pasted is read at once; `file`: it was dropped on the page. */
  function choose(ctx, file) {
    return new Promise(resolve => {
      const before = file ? undefined : Drafts.of(NEW);
      const shown = ctx.dialog({ title: t('添加脚本'), wide: true, actions: [{ label: t('取消') }],
        body: `<div class="rc-source">${before ? `<p class="rc-kept" role="status">${esc(t('“{0}”还没有存。', [before.now.name]))} <button type="button" data-goon>${th('接着填')}</button></p>` : ''}<textarea class="input" data-source rows="6" spellcheck="false" aria-label="${th('脚本')}" placeholder="${th('把脚本文件拖进来，或者粘贴：\n· 文件的完整路径\n· 平时启动它的那行命令\n· 脚本的内容')}"></textarea>
          <p class="rc-source-said muted" role="status">${th('先读一遍，告诉你它要填什么、缺什么。读的时候不会运行它。')}</p><div class="rc-found"></div>
          <div class="rc-source-acts"><label class="btn sm">${th('选择文件…')}<input type="file" accept="${ENDINGS}" data-file></label><button type="button" class="btn sm primary" data-read disabled>${th('读一下')}</button></div></div>` });
      const box = document.querySelector('#layer .rc-source'), text = box.querySelector('[data-source]'), said = box.querySelector('.rc-source-said'), next = box.querySelector('[data-read]'), found = box.querySelector('.rc-found');
      let ticket = 0;
      if (before) box.querySelector('[data-goon]').onclick = () => resolve({ before });
      const read = async source => {
        const mine = ++ticket;
        said.className = 'rc-source-said rc-now';
        said.textContent = t('正在读脚本…');
        found.innerHTML = '';
        try {
          const draft = await ctx.api.post('/api/recipes/inspect', source);
          if (mine === ticket && box.isConnected) resolve(draft);
        } catch (error) {
          if (mine !== ticket || !box.isConnected) return;
          said.className = 'rc-source-said pz-fail';
          said.textContent = refusal(error);
          found.innerHTML = (error.data?.data?.scripts ?? []).slice(0, 40).map(path => `<button type="button" class="btn sm" data-pick="${esc(path)}" translate="no">${esc(nameOf(path))}</button>`).join('');
        }
      };
      const readText = () => { if (text.value.trim()) void read({ content: text.value }); }, readFile = one => {
        if (!one) return;
        // As it is, and not as text: only the computer it comes from knows its code page.
        const reader = new FileReader();
        reader.onload = () => void read({ file: one.name, bytes: String(reader.result).replace(/^[^,]*,/, '') });
        reader.readAsDataURL(one);
      };
      text.addEventListener('input', () => { next.disabled = !text.value.trim(); });
      // Nobody types a script here letter by letter, so what is pasted is all of it.
      text.addEventListener('paste', () => setTimeout(readText));
      text.addEventListener('keydown', event => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey || !text.value.includes('\n'))) { event.preventDefault(); readText(); } });
      next.onclick = readText;
      box.querySelector('[data-file]').onchange = event => readFile(event.target.files[0]);
      found.onclick = event => { const pick = event.target.closest('[data-pick]'); if (pick) { text.value = pick.dataset.pick; readText(); } };
      box.closest('.dialog').addEventListener('dragover', event => event.preventDefault());
      box.closest('.dialog').addEventListener('drop', event => { event.preventDefault(); const [one] = event.dataTransfer.files; if (one) void readFile(one); else { text.value = event.dataTransfer.getData('text/plain'); readText(); } });
      if (!matchMedia('(pointer:coarse)').matches) text.focus();
      if (file) void readFile(file);
      shown.then(() => resolve(undefined));
    });
  }

  // ------------------------------------------------------------------------------------------------ what it is, and when
  const EFFECT_CHOICES = () => [['draft', t('不会')], ['publish', t('会发布内容')], ['delete', t('会删除东西')], ['pay', t('会付款')]];
  const wordsText = args => args.filter(arg => typeof arg === 'string').map(word => /\s/.test(word) || !word ? `"${word}"` : word).join(' ');
  const wordsIn = line => [...line.matchAll(/"([^"]*)"|(\S+)/g)].map(([, whole, word]) => whole ?? word);

  function fieldsHtml({ inputs: { properties, required, order = [] } }) {
    const names = [...order, ...Object.keys(properties).filter(name => !order.includes(name))];
    if (!names.length) return `<p class="muted">${th('这个脚本什么都不用填。')}</p>`;
    return `<fieldset class="rc-group"><legend>${th('它要知道的')}</legend><small class="muted">${th('先填好常用的，以后每次运行都可以改。')}</small>${names.map(name => fieldHtml(name, { ...properties[name], names: [name] }, undefined, required.includes(name))).join('')}</fieldset>`;
  }

  function draftHtml(draft, { often, editing, error, before }) {
    const { source, notes = [] } = draft, kept = 'content' in source;
    return `${before ? Drafts.notice() : ''}${error ? `<p class="pz-fail" role="alert">${esc(error)}</p>` : ''}<form class="rc-form">
      <label class="rc-field"><span>${th('名字')}</span><input class="input" data-draft="name" maxlength="80" value="${esc(draft.name)}"></label>
      <label class="rc-field"><span>${th('它做什么')}</span><textarea class="input rc-about" rows="2" maxlength="600" data-draft="description">${esc(draft.description === nameOf(source.path ?? source.file) ? '' : draft.description)}</textarea></label>
      <p class="rc-from muted">${kept ? th('存一份副本在 Waymark 里：{0}。原文件以后改了，这里不会跟着变；想跟着变，就填它的完整路径。', [source.file]) : th('跟着原文件走，改了就生效：{0}', [source.path])}</p>
      ${notes.length ? `<ul class="rc-notes">${notes.map(noteHtml).join('')}</ul>` : ''}
      ${fieldsHtml(draft)}
      ${editing ? '' : When.html({ ...often, once: t('我点了才跑') })}
      ${kept ? `<details class="rc-more"${editing ? ' open' : ''}><summary>${th('脚本内容')}</summary><textarea class="input rc-code" rows="12" spellcheck="false" data-draft="content" aria-label="${th('脚本内容')}">${esc(source.content)}</textarea></details>` : ''}
      <details class="rc-more"><summary>${th('更多设置')}</summary>
        <label class="rc-field"><span>${th('它会做收不回来的事吗')}</span><select class="select" data-draft="effect">${EFFECT_CHOICES().map(([value, label]) => `<option value="${value}"${value === draft.effect ? ' selected' : ''}>${esc(label)}</option>`).join('')}</select><small class="muted">${th('会的话，每次运行或每个定时任务都要先得到你的允许。')}</small></label>
        <label class="rc-field"><span>${th('最多跑几分钟')}</span><input class="input" type="number" min="1" inputmode="numeric" data-draft="limitMinutes" value="${esc(draft.limitMinutes ?? '')}" placeholder="60"></label>
        <label class="rc-field"><span>${th('另加的参数')}</span><input class="input" data-draft="words" spellcheck="false" value="${esc(wordsText(draft.args))}"><small class="muted">${th('每次都原样带上，写在其他参数前面。')}</small></label>
        ${draft.with === 'command' ? '' : `<label class="rc-field"><span>${th('用哪个程序运行')}</span><input class="input" data-draft="interpreter" spellcheck="false" value="${esc(draft.interpreter ?? '')}" placeholder="${th('留空就用平常那个')}"></label>`}
      </details></form>`;
  }

  /** What stands in the form, as the draft it makes. The answers become what the form begins with from now on; a password is given anew. */
  function typedDraft(box, draft) {
    const at = name => box.querySelector(`[data-draft="${name}"]`)?.value ?? '', { values } = readForm(box, draft), secrets = {}, properties = structuredClone(draft.inputs.properties);
    for (const [name, field] of Object.entries(properties)) {
      if (field.format === 'secret') { if (values[name]) secrets[name] = values[name]; continue; }
      if (field.type === 'array' && field.items.type === 'object') continue;
      const value = values[name], empty = value === undefined || value === '' || value === false || Array.isArray(value) && !value.length;
      if (empty) delete field.default; else field.default = value;
    }
    const { source, interpreter: _with, limitMinutes: _limit, ...rest } = draft, limit = Number(at('limitMinutes'));
    return { values, secrets, draft: { ...rest, name: at('name').trim() || draft.name, description: at('description').trim(), source: 'content' in source ? { ...source, content: at('content') || source.content } : source,
      inputs: { ...draft.inputs, properties }, args: [...wordsIn(at('words')), ...draft.args.filter(arg => typeof arg !== 'string')], effect: at('effect') || draft.effect, ...(at('interpreter').trim() ? { interpreter: at('interpreter').trim() } : {}), ...(Number.isInteger(limit) && limit > 0 ? { limitMinutes: limit } : {}) } };
  }

  async function copyCommand(ctx, event) {
    const wanted = event.target.closest('[data-copy-command]');
    if (wanted) { event.stopPropagation(); await ctx.copy(wanted.dataset.copyCommand); }
  }

  /**
   * The form of a draft. Answers with the run it started, true once it is saved, or false when it was given up.
   * `editing`: a script that is hung up already; its times are those of its schedules, which have forms of their own.
   */
  async function fill(ctx, draft, { editing = false, before } = {}) {
    const { api, dialog, toast } = ctx, name = editing ? `script:${draft.id}` : NEW;
    // A script may say itself when it is to run.
    let often = before?.often ?? { mode: draft.when ? 'clock' : 'once', ...(draft.when ? { text: draft.when } : {}) }, now = before?.now ?? draft, error = '';
    for (;;) {
      wireForm();
      const shown = dialog({ title: editing ? t('修改“{0}”', [draft.name]) : t('添加“{0}”', [now.name]), wide: true, body: draftHtml(now, { often, editing, error, before: editing && before }),
        actions: [{ label: t('取消'), value: false }, { label: t('只保存'), value: 'save' }, { label: editing ? t('保存并运行') : t('保存并试跑'), value: 'try', primary: true }] });
      const place = document.querySelector('#layer .dialog');
      place.addEventListener('click', event => void copyCommand(ctx, event));
      When.wire(place, { api });
      const closed = Drafts.follow(place, name, () => {
        const value = { now: { ...typedDraft(place, now).draft, notes: now.notes }, often: editing ? often : When.typed(place) };
        // The text of a script may hold a key, so it stays in this page. Without it there is nothing to go on with later.
        return { value, lasting: 'content' in value.now.source ? null : value };
      });
      if (editing && before) place.querySelector('[data-afresh]').onclick = () => ctx.closeLayer('afresh');
      const { value, box } = await shown;
      closed(value === false || value === 'afresh');
      if (value === 'afresh') { before = undefined; now = draft; error = ''; continue; }
      if (!value) return false;
      const { draft: given, values, secrets } = typedDraft(box, now);
      if (!editing) often = When.typed(box);
      now = { ...given, notes: now.notes };
      try {
        const clocked = !editing && often.mode !== 'once', gap = value === 'try' || clocked ? gapIn(box, now, values) : '';
        if (gap) throw new Error(gap);
        const when = clocked ? await When.read(box) : undefined;
        const { id } = await api.post('/api/recipes/add', { draft: { ...given, when: undefined } }), at = `/api/recipes/${encodeURIComponent(id)}`;
        // From here on it is there, whatever comes of its schedule, so another try changes it.
        now = { ...now, id };
        if (when) await api.post(`${at}/schedule`, { inputs: secrets, ...when, enabled: !needsGrant(given.effect) });
        Drafts.drop(name);
        if (value === 'try') { const run = await api.post(`${at}/run`, { inputs: secrets }); toast(t('已保存，正在试跑')); return run.run; }
        toast(when ? t('已保存，到点就跑') : t('已保存'));
        return true;
      } catch (failure) { error = When.reason({ ...failure.data, message: failure.message }); }
    }
  }

  const add = async (ctx, file) => {
    const draft = await choose(ctx, file);
    return !draft ? false : draft.before ? await fill(ctx, draft.before.now, { before: draft.before }) : await fill(ctx, draft);
  };
  /** The same for a script that is here already: { file, content }. */
  const addText = async (ctx, source) => await fill(ctx, await ctx.api.post('/api/recipes/inspect', source));
  const edit = async (ctx, id) => await fill(ctx, await ctx.api.get(`/api/recipes/${encodeURIComponent(id)}/draft`), { editing: true, before: Drafts.of(`script:${id}`) });

  /** Away with it and its schedules, and back with both for as long as the message stands there. */
  async function remove(ctx, recipe, plans, reload) {
    const count = plans.filter(plan => plan.recipe?.id === recipe.id).length;
    const { value } = await ctx.dialog({ title: t('移除“{0}”？', [recipe.name]), body: `<p>${/[\\/]/.test(recipe.mounted.file) ? th('只是不再由 Waymark 运行，脚本文件本身不动。') : th('存在 Waymark 里的脚本内容会留 30 天，之后删除。')}${count ? ` ${esc(t('它的 {0} 个定时任务也会一起停掉。', [count]))}` : ''}</p>`, actions: [{ label: t('取消') }, { label: t('移除'), danger: true, value: true }] });
    if (!value) return false;
    const gone = await ctx.api.del(`/api/recipes/${encodeURIComponent(recipe.id)}`);
    ctx.toast(t('已移除“{0}”', [recipe.name]), gone.removed ? { label: t('撤销'), run: async () => { await ctx.api.post(`/api/recipes/removed/${encodeURIComponent(gone.removed)}/restore`, { schedules: gone.schedules }); await reload(); } } : undefined);
    return true;
  }

  /** All a script has said, from where one looks for a mistake: the end. */
  async function showLog(ctx, run, name) {
    const at = `/api/recipes/runs/${encodeURIComponent(run)}/log`, { text, more } = await ctx.api.get(at);
    const shown = ctx.dialog({ title: t('“{0}”的运行过程', [name]), wide: true, body: `${more ? `<p class="muted">${th('前面还有一些，这里是最后的部分。')}</p>` : ''}<pre class="rc-log rc-log-all" translate="no" tabindex="0">${text ? esc(text) : th('脚本什么都没说。')}</pre>`, actions: [{ label: t('复制'), value: 'copy' }, { label: t('知道了'), value: true, primary: true }] });
    const lines = document.querySelector('#layer .rc-log-all');
    lines.scrollTop = lines.scrollHeight;
    if ((await shown).value === 'copy') await ctx.copy(text);
  }

  /** A file dropped anywhere on the page is meant for it. */
  function wireDrop(root, take) {
    const files = event => [...event.dataTransfer?.types ?? []].includes('Files');
    root.addEventListener('dragover', event => { if (files(event)) { event.preventDefault(); root.classList.add('rc-dropping'); } });
    root.addEventListener('dragleave', event => { if (!root.contains(event.relatedTarget)) root.classList.remove('rc-dropping'); });
    root.addEventListener('drop', event => { root.classList.remove('rc-dropping'); if (!files(event)) return; event.preventDefault(); take(event.dataTransfer.files[0]); });
  }

  window.WaymarkMounted = { card, actsHtml, placeHtml, saidOf, emptyCard, proposalHtml, runHtml, whyHtml, whyText, add, addText, edit, remove, showLog, wireDrop, copyCommand };
})();
