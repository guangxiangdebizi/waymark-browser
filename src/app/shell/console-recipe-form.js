// The form of an automation (#94, #330), drawn from its inputs: filled in by hand, by a paste, or with what an earlier
// run or a schedule had. The same form starts a run, makes a schedule and changes one.
(function () {
  'use strict';

  const { t, th } = window.WaymarkI18n;
  const { esc, account } = window.AgentLabels;
  const When = window.WaymarkWhen, Drafts = window.WaymarkDrafts;
  const EFFECTS = ['read', 'draft', 'publish', 'delete', 'pay'];
  const needsGrant = effect => EFFECTS.indexOf(effect) > 1;
  const grantText = effect => ({ publish: t('发布'), delete: t('删除'), pay: t('付款') }[effect] ?? effect);
  /** What a person says to a run that stands at its draft: go on, or not this time. */
  const draftActs = (run, effects) => run.status !== 'gated' || !effects ? '' : `<button class="btn sm primary" data-rc="grant" data-run="${esc(run.run)}" data-effect="${esc(effects)}">${th('允许{0}并继续', [grantText(effects)])}</button><button class="btn sm" data-rc="stop" data-run="${esc(run.run)}">${th('这次不做了')}</button>`;
  const statusName = status => ({ running: t('正在运行'), succeeded: t('完成'), gated: t('停在草稿，等你允许'), check_failed: t('读回不一致'), failed: t('失败'), stopped: t('已停止'), interrupted: t('中断，可继续'), needs_look: t('请先看一眼') }[status] ?? status);

  /** A recipe in the person's language: its package brings the words, and what it has none for stays as written. */
  function inWords(recipe) {
    const say = text => (text && Object.hasOwn(recipe.words ?? {}, text) ? recipe.words[text] : text);
    const field = item => ({ ...item, title: say(item.title), description: say(item.description), ...(item.enum ? { said: item.enum.map(say) } : {}), ...(item.items?.enum ? { choices: item.items.enum.map(value => [value, say(value)]) } : {}), ...(item.items?.properties ? { items: { ...item.items, properties: fields(item.items.properties) } } : {}) });
    const fields = properties => Object.fromEntries(Object.entries(properties).map(([name, item]) => [name, { ...field(item), names: [name, item.title, say(item.title)] }]));
    return { ...recipe, name: say(recipe.name), description: say(recipe.description), phases: recipe.phases.map(phase => ({ ...phase, title: say(phase.title) })), inputs: { ...recipe.inputs, properties: fields(recipe.inputs.properties) } };
  }

  // ------------------------------------------------------------------------------------------------ one field
  /** The values one of which can be chosen, each by what it is called in the person's language. */
  const optionsHtml = (field, chosen) => field.enum.map((value, i) => `<option value="${esc(value)}"${value === chosen ? ' selected' : ''}>${esc(field.said?.[i] ?? value)}</option>`).join('');
  function fieldHtml(name, field, value, required) {
    const label = `${esc(field.title || name)}${required ? ' *' : ''}`, id = `rf-${esc(name)}`, help = field.description ? `<small class="muted">${esc(field.description)}</small>` : '';
    const val = value ?? field.default;
    if (field.type === 'boolean') return `<div class="rc-field"><label class="rc-check"><input type="checkbox" data-field="${esc(name)}"${val ? ' checked' : ''}> ${label}</label>${help}</div>`;
    if (field.choices) return `<fieldset class="rc-choices" data-field="${esc(name)}" data-choices><legend>${label}</legend>${help}<div>${field.choices.map(([item, said]) => `<label><input type="checkbox" value="${esc(item)}"${(val ?? []).includes(item) ? ' checked' : ''}><span>${esc(said)}</span></label>`).join('')}</div></fieldset>`;
    let control;
    if (field.enum) control = `<select class="select" id="${id}" data-field="${esc(name)}">${optionsHtml(field, val)}</select>`;
    else if (field.type === 'number' || field.type === 'integer') control = `<input class="input" type="number" inputmode="decimal" step="any" id="${id}" data-field="${esc(name)}" value="${esc(val ?? '')}"${field.minimum !== undefined ? ` min="${field.minimum}"` : ''}${field.maximum !== undefined ? ` max="${field.maximum}"` : ''}>`;
    else if (field.type === 'array' && field.items.type === 'object') return listOfRows(name, field, Array.isArray(val) && val.length ? val : required ? [{}] : [], label, help);
    else if (field.type === 'array') control = `<textarea class="input" rows="3" id="${id}" data-field="${esc(name)}" data-list="${esc(field.items.type)}" placeholder="${th('一行一个')}">${esc((Array.isArray(val) ? val : []).join('\n'))}</textarea>`;
    else if (field.format === 'multiline') control = `<textarea class="input" rows="${Math.min(12, Math.max(4, String(val ?? '').split('\n').length + 1))}" spellcheck="false" id="${id}" data-field="${esc(name)}"${field.maxLength ? ` maxlength="${field.maxLength}"` : ''}>${esc(val ?? '')}</textarea>`;
    else control = `<input class="input" id="${id}" data-field="${esc(name)}" type="${field.format === 'secret' ? 'password' : 'text'}" value="${esc(val ?? '')}"${field.maxLength ? ` maxlength="${field.maxLength}"` : ''}${field.format === 'file' ? ` placeholder="${th('这台电脑上的文件路径，例如 {0}', ['D:\\videos\\trip.mp4'])}"` : ''}>`;
    const hint = field.format === 'file' ? `<small class="muted">${th('文件要在允许上传的文件夹里')}</small>` : field.format === 'secret' ? `<small class="muted">${th('只用于这次运行，不会写进记录')}</small>` : '';
    return `<label class="rc-field" for="${id}"><span>${label}</span>${control}${help}${hint}</label>`;
  }

  function listOfRows(name, field, rows, label, help) {
    const props = field.items.properties, row = (item, i) => `<div class="rc-row" data-row="${i}">${Object.entries(props).map(([key, inner]) => `<label class="rc-field"><span>${esc(inner.title || key)}</span>${inner.enum
      ? `<select class="select" data-sub="${esc(key)}" data-names="${esc(inner.names.filter(Boolean).join('\n'))}">${optionsHtml(inner, item[key])}</select>`
      : `<input class="input" data-sub="${esc(key)}" data-names="${esc(inner.names.filter(Boolean).join('\n'))}" type="${inner.type === 'number' || inner.type === 'integer' ? 'number' : 'text'}" value="${esc(item[key] ?? '')}">`}</label>`).join('')}
      <button type="button" class="btn sm ghost" data-rc-del aria-label="${th('删掉这一行')}">✕</button></div>`;
    return `<fieldset class="rc-list" data-field="${esc(name)}" data-max="${field.maxItems ?? Infinity}"><legend>${label}</legend>${help}<small class="muted">${th('在表格里复制几行，粘贴到第一格，就能一次填好。')}</small><div class="rc-rows">${rows.map(row).join('')}</div>
      <template>${row({}, 'new')}</template><button type="button" class="btn sm" data-rc-add>${th('加一行')}</button></fieldset>`;
  }


  // ------------------------------------------------------------------------------------------------ the whole form
  function formHtml(recipe, values = {}, profiles = [], extra = '') {
    const { properties, required = [], order = [] } = recipe.inputs;
    const names = [...order, ...Object.keys(properties).filter(name => !order.includes(name))];
    // A strategy reads with visitors of its own, so there is no account to choose.
    const profile = profiles.length > 1 && !recipe.strategy ? `<label class="rc-field"><span>${th('用哪个账号（需要已登录 {0}）', [recipe.signIn || recipe.sites[0] || ''])}</span><select class="select" data-profile>${profiles.map(item => `<option value="${esc(item.name)}"${item.name === values.__profile ? ' selected' : ''}>${esc(account(item.name, profiles))}</option>`).join('')}</select></label>` : '';
    return `<form class="rc-form">${names.map(name => fieldHtml(name, properties[name], values[name], required.includes(name))).join('')}${profile}${extra}</form>`;
  }

  // These forms are read by the buttons beside them. The page allows no handler inside its HTML.
  document.addEventListener('submit', event => { if (event.target.matches('.rc-form')) event.preventDefault(); });

  function readForm(box, recipe) {
    const values = {};
    for (const el of box.querySelectorAll('[data-field]')) {
      const name = el.dataset.field, field = recipe.inputs.properties[name];
      if (el.dataset.choices !== undefined) values[name] = [...el.querySelectorAll('input:checked')].map(input => input.value);
      else if (el.localName === 'fieldset') {
        values[name] = [...el.querySelectorAll('.rc-rows .rc-row')].map(row => Object.fromEntries([...row.querySelectorAll('[data-sub]')].filter(input => input.value !== '').map(input => [input.dataset.sub, input.type === 'number' ? Number(input.value) : input.value]))).filter(row => Object.keys(row).length);
      } else if (el.type === 'checkbox') values[name] = el.checked;
      else if (el.dataset.list) { const lines = el.value.split('\n').map(line => line.trim()).filter(Boolean); values[name] = el.dataset.list === 'number' ? lines.map(Number) : lines; }
      else if (field.type === 'number' || field.type === 'integer') { if (el.value !== '') values[name] = Number(el.value); }
      else if (el.value !== '') values[name] = el.value;
    }
    return { values, profile: box.querySelector('[data-profile]')?.value };
  }

  /** What is missing or out of bounds, in the person's language. The server looks once more, and says it in English. */
  function gapIn(box, { inputs: { properties, required = [] } }, values) {
    const name = required.find(item => values[item] === undefined || Array.isArray(values[item]) && !values[item].length);
    // The time has a sentence of its own, which the server reads (console-when.js).
    const wrong = [...box.querySelectorAll('.rc-form input:invalid')].find(input => !input.closest('.wh'));
    if (name) return t('请填写“{0}”。', [properties[name].title || name]);
    return wrong ? [wrong.closest('.rc-field')?.querySelector('span')?.textContent.trim(), wrong.validationMessage].filter(Boolean).join(' · ') : '';
  }

  function addRow(set) {
    const rows = set.querySelector('.rc-rows');
    if (rows.children.length < Number(set.dataset.max)) rows.append(set.querySelector('template').content.cloneNode(true));
    return rows.lastElementChild;
  }

  /** Rows copied from a spreadsheet (tabs) or a CSV file, from the cell they are pasted into. A first line of column names says the order. */
  function pasteRows(event) {
    const cell = event.target.closest?.('.rc-list [data-sub]'), text = event.clipboardData?.getData('text/plain').replace(/\r/g, '').replace(/\n+$/, '');
    if (!cell || !text || !/[\n\t]/.test(text)) return;
    event.preventDefault();
    const set = cell.closest('.rc-list'), columns = [...cell.closest('.rc-row').querySelectorAll('[data-sub]')], split = text.includes('\t') ? '\t' : /[,，]/;
    const lines = text.split('\n').filter(line => line.trim()).map(line => line.split(split).map(part => part.trim().replace(/^"(.*)"$/, '$1')));
    const named = lines[0].map(part => columns.find(column => column.dataset.names.toLowerCase().split('\n').includes(part.toLowerCase()))?.dataset.sub);
    const order = named.every(Boolean) ? (lines.shift(), named) : columns.slice(columns.indexOf(cell)).map(column => column.dataset.sub);
    let row = cell.closest('.rc-row');
    for (const [at, line] of lines.entries()) {
      if (at) { const next = row.nextElementSibling; if (!next && row.parentElement.children.length >= Number(set.dataset.max)) break; row = next ?? addRow(set); }
      for (const [i, key] of order.entries()) {
        const input = row.querySelector(`[data-sub="${CSS.escape(key)}"]`);
        // A site that is not one of the choices is left open: a wrong one would be read without anybody noticing.
        if (line[i] !== undefined) input.value = input.localName === 'select' ? [...input.options].find(option => [option.value, option.text].some(word => word.toLowerCase() === line[i].toLowerCase()))?.value ?? '' : line[i];
      }
    }
  }

  /** The list editor inside the open dialog. The layer outlives each dialog, so this is done once. */
  function wireForm() {
    const layer = document.querySelector('#layer');
    if (!layer || layer.dataset.rcWired) return;
    layer.dataset.rcWired = '1';
    layer.addEventListener('paste', pasteRows);
    layer.addEventListener('click', event => {
      const add = event.target.closest('[data-rc-add]'), del = event.target.closest('[data-rc-del]');
      if (add) { addRow(add.closest('.rc-list')); event.stopPropagation(); }
      if (del) { del.closest('.rc-row').remove(); event.stopPropagation(); }
    }, true);
  }

  /** What a yes to a schedule is for (#476): what stands in the form now, or whatever is put in later. */
  const coversHtml = covers => `<fieldset class="rc-covers"><legend>${th('以后 AI 换了内容或账号，要先给你看吗？')}</legend>
    <label class="rc-check"><input type="radio" name="rc-covers" value="content"${covers === 'any' ? '' : ' checked'}> <span>${th('要。先停在草稿，等我看过再继续')}</span></label>
    <label class="rc-check"><input type="radio" name="rc-covers" value="any"${covers === 'any' ? ' checked' : ''}> <span>${th('不用，填什么就做什么。适合每天换内容的任务，或者内容来自别的任务、新文件的任务')}</span></label></fieldset>`;

  /** To be told needs a place to be told at. */
  async function sayWhere(ctx, box) {
    const tell = box?.querySelector('[data-field="tell"]');
    if (!tell || (await ctx.api.get('/api/notifications').catch(() => ({ channels: [1] }))).channels.length || !tell.isConnected) return;
    tell.closest('.rc-field').insertAdjacentHTML('beforeend', `<small class="rc-warn">${th('还没有设置发到哪个群或手机。')} <a href="/home#/settings?section=asking&setting=notify-channels" target="_blank" rel="noopener">${th('去设置')}</a></small>`);
  }

  /**
   * Asks until it is right or given up. Answers with the run it started, or true once something was saved.
   * `mode`: `run` now, `schedule`, `setup` (a strategy: either, as the person says), `edit` (the schedule `plan`).
   * `often`: `once`, to begin with the choice to look only this time.
   */
  async function ask(ctx, recipe, { mode, values: given = {}, plan, profiles = [], often }) {
    const { api, dialog, toast } = ctx, clocked = mode !== 'run', titles = { run: t('运行“{0}”', [recipe.name]), schedule: t('定时运行“{0}”', [recipe.name]), setup: recipe.name, edit: t('编辑“{0}”', [plan?.name ?? recipe.name]) };
    // One that begins with the answers of an earlier run is about that run, and nothing half filled in belongs to it.
    const draft = mode === 'edit' ? `edit:${plan.id}:${plan.revision}` : Object.keys(given).length ? '' : `${mode}:${recipe.id}`;
    // All that stands in the form. After a mistake it is drawn again with it, so that nothing has to be typed twice.
    const begin = { values: given, profile: plan?.profile, often: { mode: often, ...(plan ? { text: When.sentence(plan) } : {}) }, name: plan?.name, allowed: Boolean(plan?.recipe?.grant), covers: plan?.recipe?.grant ? plan.recipe.grant.covers ?? 'any' : 'content' };
    let typed = draft && Drafts.of(draft) || begin, error = '';
    for (;;) {
      const grant = needsGrant(recipe.effects) ? `<label class="rc-check rc-grant"><input type="checkbox" data-grant${typed.allowed ? ' checked' : ''}> ${clocked ? th('允许这个定时任务{0}（错过的不会补跑）', [grantText(recipe.effects)]) : th('这次允许它{0}', [grantText(recipe.effects)])}</label>
        <p class="muted">${clocked ? th('不勾也能保存，但这个任务会是关着的，到点不会运行。') : th('不勾就停在草稿，读回检查做完后等你看。')}</p>${clocked ? coversHtml(typed.covers) : ''}` : '';
      const named = mode === 'edit' ? `<label class="rc-field"><span>${th('任务名称')}</span><input class="input" data-name maxlength="80" value="${esc(typed.name)}"></label>` : '';
      const extra = (clocked ? When.html({ ...typed.often, once: mode === 'setup' ? t('只看这一次') : undefined, ...(recipe.strategy ? { legend: t('多久看一次') } : {}) }) : '') + named + grant;
      wireForm();
      const before = draft && Drafts.of(draft) === typed;
      const shown = dialog({ title: titles[mode], wide: true,
        body: `${before ? Drafts.notice() : ''}${mode === 'setup' ? `<p>${esc(recipe.description)}</p>` : ''}${error ? `<p class="pz-fail" role="alert">${esc(error)}</p>` : ''}${formHtml(recipe, { ...typed.values, __profile: typed.profile }, profiles, extra)}`,
        actions: [{ label: t('取消'), value: false }, { label: mode === 'setup' ? t('开始盯') : mode === 'run' ? t('运行') : mode === 'edit' ? t('保存') : t('保存定时'), primary: true, value: true }] });
      const place = document.querySelector('#layer .dialog');
      void sayWhere(ctx, place);
      When.wire(place, { api, plan });
      // On a phone the first field would bring up the keyboard over a form nobody has read yet.
      if (!matchMedia('(pointer:coarse)').matches) place.querySelector('.rc-form :is(textarea,input:not([type=checkbox],[type=radio]))')?.focus();
      place.querySelector('h3').scrollIntoView({ block: 'nearest' });
      const now = (box = place) => ({ ...readForm(box, recipe), often: clocked ? When.typed(box) : typed.often, name: box.querySelector('[data-name]')?.value, allowed: Boolean(box.querySelector('[data-grant]')?.checked), covers: box.querySelector('[name=rc-covers]:checked')?.value });
      // A password is typed anew, and so is a yes to what cannot be taken back.
      const lasting = () => { const all = now(); return { ...all, allowed: begin.allowed, covers: begin.covers, values: Object.fromEntries(Object.entries(all.values).filter(([name]) => recipe.inputs.properties[name].format !== 'secret')) }; };
      const closed = draft ? Drafts.follow(place, draft, () => { const value = lasting(); return { value, lasting: value }; }) : () => undefined;
      if (before) place.querySelector('[data-afresh]').onclick = () => ctx.closeLayer('afresh');
      const { value, box } = await shown;
      if (value === 'afresh') { closed(true); typed = begin; continue; }
      if (!value) { closed(value === false); return false; }
      typed = now(box);
      closed(false);
      try {
        const gap = gapIn(box, recipe, typed.values);
        if (gap) throw new Error(gap);
        const when = clocked ? await When.read(box) : undefined, name = typed.name?.trim() || plan?.name;
        const { said, run } = await send(api, recipe, { mode, plan, name, when, inputs: typed.values, profile: typed.profile, allowed: typed.allowed, covers: typed.covers });
        toast(said);
        if (draft) Drafts.drop(draft);
        return run ?? true;
      } catch (failure) { error = When.reason({ ...failure.data, message: failure.message }); }
    }
  }

  /** What the filled-in form is for. Answers with what to tell the person, and the run it started. */
  async function send(api, recipe, { mode, plan, name, when, inputs, profile, allowed, covers }) {
    const at = `/api/recipes/${encodeURIComponent(recipe.id)}`, body = { inputs, ...(profile ? { profile } : {}), ...(allowed ? { grant: recipe.effects, ...(covers ? { covers } : {}) } : {}) };
    // Without what it needs to go through with it, a schedule is kept, and turned off.
    const may = allowed || !needsGrant(recipe.effects), off = t('已保存，但任务是关着的，到点不会运行。');
    if (mode === 'edit') {
      const { id, revision, limitMinutes } = plan, enabled = may && plan.enabled;
      // It is for the version that is installed now, which the person has before them; so is what they allow it.
      await api.post(`/api/schedules/${encodeURIComponent(id)}`, { name, enabled, ...when, ...(limitMinutes ? { limitMinutes } : {}), ...(profile ?? plan.profile ? { profile: profile ?? plan.profile } : {}), revision,
        recipe: { id: recipe.id, version: recipe.installed.version, effects: recipe.effects, inputs, ...(allowed ? { grant: { effect: recipe.effects, by: 'console', at: new Date().toISOString(), covers } } : {}) } });
      return { said: enabled ? t('已保存') : off };
    }
    if (!when) { const run = await api.post(`${at}/run`, { ...body, ...(mode === 'setup' ? { again: true } : {}) }); return { said: recipe.strategy ? t('正在看…') : t('开始运行：{0}', [statusName(run.status)]), run: run.run }; }
    const { id } = await api.post(`${at}/schedule`, { ...body, ...when, enabled: may });
    if (mode === 'schedule') return { said: may ? t('已保存，在“定时任务”里可以看到和关掉') : off };
    // The first look is what later ones are compared with, so it is made at once.
    try { await api.post(`/api/schedules/${encodeURIComponent(id)}/run`, {}); return { said: t('已保存，正在看第一次') }; } catch { return { said: t('已保存，到点就看') }; }
  }

  window.WaymarkRecipeForm = {
    inWords, ask, statusName, grantText, draftActs, needsGrant, EFFECTS,
    /** Parts of the form, for the one of a script (console-mounted.js). */
    fieldHtml, readForm, gapIn, wireForm,
    /** Opens the form of a schedule that runs an automation, with what it has. True: something was saved. */
    async edit(ctx, plan) {
      const [{ recipes }, { profiles = [] }] = await Promise.all([ctx.api.get(`/api/recipes?lang=${encodeURIComponent(document.documentElement.lang)}`), ctx.api.get('/api/schedules')]), found = recipes.find(item => item.id === plan.recipe.id);
      if (!found?.installed) throw new Error(t('这个自动化已经不在了，所以不能改。'));
      return Boolean(await ask(ctx, inWords(found), { mode: 'edit', plan, values: plan.recipe.inputs, profiles }));
    }
  };
})();
