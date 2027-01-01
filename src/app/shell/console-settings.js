// The settings (#239): groups by what one wants to change, a search over all of them, and the way back to the default.
// What there is stands in console-settings-registry.js. A row is drawn once; what it says of the present is written into
// it when an answer comes, so nothing jumps while somebody is at it.
(function () {
  'use strict';

  const { t, th } = window.WaymarkI18n;
  const { esc } = window.AgentLabels;
  const { patch } = window.WaymarkList;
  const { GROUPS, SETTINGS, place, formerly } = window.WaymarkSettingsRegistry;
  const Plaza = window.WaymarkPlaza;
  const PHONE = matchMedia('(max-width: 860px)');
  const AGAIN_MS = 700;

  /**
   * Who is asked for what a setting is, and told a new value. `late`: the answer takes a while, because it counts what
   * is on the disk. The page is drawn without it, and it is asked for after everything else. The server gives the last
   * count at once, with its time (`countedAt`), and says when a newer one is on its way (`counting`).
   */
  const SOURCES = {
    settings: { path: '/api/settings', save: '/api/settings' },
    ui: { path: '/api/ui-config', save: '/api/ui-config', take: answer => answer?.config },
    looks: { path: '/api/ui-config/capabilities' },
    safety: { path: '/api/safety', pick: answer => answer?.config, save: '/api/safety', take: answer => answer?.config },
    signins: { path: '/api/sign-ins', save: '/api/sign-ins', take: answer => answer },
    notifications: { path: '/api/notifications', save: '/api/notifications', take: answer => answer },
    plaza: { path: '/api/plaza' }, cards: { path: '/api/plaza/ui-slots' }, sync: { path: '/api/sync' },
    storage: { path: '/api/storage', late: true }, state: { path: '/api/state', late: true }, copies: { path: '/api/storage/copies', late: true }, updates: { path: '/api/updates', late: true }
  };
  /** What the last visit knew, so that the next one is there at once. */
  const known = {};

  const entry = id => SETTINGS.find(one => one.id === id);
  const same = (a, b) => typeof a === 'object' && a && b ? JSON.stringify(Array.isArray(a) ? [...a].sort() : Object.entries(a).sort()) === JSON.stringify(Array.isArray(b) ? [...b].sort() : Object.entries(b).sort()) : a === b;
  const slotOf = one => known.plaza?.slots?.find(({ slot }) => slot === one.slot);
  function valueOf(one) {
    const data = known[one.from];
    if (!data) return undefined;
    if (one.slot) return slotOf(one)?.active;
    const value = one.read ? one.read(data) : data[one.key];
    return one.control === 'ticks' ? Object.fromEntries(one.options.map(([key]) => [key, value?.[key] !== false])) : value;
  }
  /** What it is as long as nobody has changed it; undefined where that cannot be said. */
  function usualOf(one) {
    if (one.slot) return slotOf(one)?.builtin;
    const defaults = one.from === 'ui' ? known.looks?.defaults?.[known.ui.preset] : known.settings?.defaults;
    return defaults && one.usual?.(defaults);
  }
  const optionsOf = (one, value) => typeof one.options === 'function' ? one.options(value) : (one.options || []).map(([key, label, more]) => [key, t(label), more]);
  /** A value in the words of its control. */
  function words(one, value) {
    if (one.slot) return Plaza.PROVIDERS[value] ? t(Plaza.PROVIDERS[value][0]) : value;
    if (typeof value === 'boolean') return value ? t('开') : t('关');
    if (Array.isArray(value) || value && typeof value === 'object') return '';
    return optionsOf(one, value).find(([key]) => key === value)?.[1] ?? String(value);
  }

  const switchHtml = (attributes, label) => `<label class="switch"><input type="checkbox" ${attributes} role="switch"${label ? ` aria-label="${esc(label)}"` : ''}><span></span></label>`;
  const CONTROLS = {
    switch: one => switchHtml(`id="${one.id}" data-f="set"`, t(one.name)),
    seg: (one, ic) => `<div class="seg" id="${one.id}" role="radiogroup" aria-label="${th(one.name)}">${optionsOf(one).map(([value, label, icon]) => `<button type="button" role="radio" data-f="${esc(value)}" data-value="${esc(value)}">${icon ? ic(icon) : ''}${esc(label)}</button>`).join('')}</div>`,
    select: one => `<select class="select" id="${one.id}" data-f="set" aria-label="${th(one.name)}">${optionsOf(one, valueOf(one)).map(([value, label]) => `<option value="${esc(value)}">${esc(label)}</option>`).join('')}</select>`,
    number: one => `<input class="input set-number" id="${one.id}" data-f="set" type="number" inputmode="numeric" min="${one.least}" step="1" required aria-label="${th(one.name)}">`,
    lines: one => `<textarea class="input set-lines" id="${one.id}" data-f="set" rows="4" spellcheck="false" aria-label="${th(one.name)}" placeholder="${esc(one.placeholder || '')}"></textarea>`,
    cards: one => `<div class="preset-grid" id="${one.id}" role="radiogroup" aria-label="${th(one.name)}">${one.options.map(([value, label, hint]) => `<button type="button" class="preset-card" role="radio" data-f="${value}" data-value="${value}"><b>${th(label)}</b><span>${th(hint)}</span></button>`).join('')}</div>`,
    ticks: one => `<div class="mod-grid" id="${one.id}">${one.options.map(([key, label]) => `<label class="mod-item"><span>${th(label)}</span>${switchHtml(`data-f="${key}" data-part="${key}"`)}</label>`).join('')}</div>`,
    link: one => `<a class="btn" href="${esc(one.link[0])}" target="_blank" rel="noopener">${th(one.link[1])}</a>`,
    keys: one => `<dl class="keys" id="${one.id}">${one.options.map(([keys, label]) => `<dt translate="no">${esc(window.WaymarkI18n.shortcutText?.(keys, window.WaymarkI18n.platform) ?? keys)}</dt><dd>${th(label)}</dd>`).join('')}</dl>`,
    none: () => ''
  };

  const wide = one => one.col || one.control === 'cards' || one.control === 'ticks';
  const back = `<button type="button" class="set-back" data-f="back" data-back hidden><i class="set-dot"></i>${th('恢复默认')}</button>`;
  function rowHtml(one, ic, release) {
    const acts = (one.acts || []).map(({ act, label, icon }) => `<button type="button" class="btn sm" data-f="${act}" data-act="${act}">${icon ? ic(icon) : ''}${th(label)}</button>`).join('');
    const link = one.link && one.control !== 'link' ? ` <a href="${esc(one.link[0])}"${one.link[0].startsWith('#') ? '' : ' target="_blank" rel="noopener"'}>${th(one.link[1])}</a>` : '';
    return `<div class="setting${one.needs || one.under ? ' child' : ''}${wide(one) ? ' col' : ''}" data-setting="${one.id}"><div class="txt"><div class="set-name"><b>${th(one.name)}</b>${one.usual ? back : ''}</div>
      ${one.release && release ? `<p translate="no">${esc(release)}</p>` : ''}${one.hint ? `<p>${th(one.hint)}${link}</p>` : ''}<p class="set-also"${one.path ? ' translate="no"' : ''} hidden></p>${acts && one.control !== 'none' ? `<div class="after">${acts}</div>` : ''}</div>${CONTROLS[one.control](one, ic)}${one.control === 'none' ? acts : ''}</div>`;
  }

  /** Writes the present into a row. A field somebody is typing in is left alone, and so is one that was refused. */
  function tell(node, one) {
    const value = valueOf(one), usual = usualOf(one), control = node.querySelector('#' + one.id);
    const off = Boolean(one.needs) && !valueOf(entry(one.needs));
    if (one.control === 'switch') { control.checked = Boolean(value) && !off; control.disabled = off; control.setAttribute('aria-checked', String(control.checked)); }
    else if (one.control === 'seg' || one.control === 'cards') for (const button of control.children) { const on = button.dataset.value === value; button.classList.toggle('on', on); button.classList.toggle('accent', on && one.control === 'seg'); button.setAttribute('aria-checked', String(on)); button.disabled = off; }
    else if (one.control === 'ticks') for (const box of control.querySelectorAll('input')) { box.checked = value[box.dataset.part]; box.setAttribute('aria-checked', String(box.checked)); }
    else if (one.control === 'select') control.value = String(value);
    else if (one.control === 'number' || one.control === 'lines') {
      const text = one.control === 'lines' ? (value || []).join('\n') : String(value);
      if (node.told !== text && control !== document.activeElement) control.value = node.told = text;
    }
    const mark = node.querySelector('[data-back]'), changed = usual !== undefined && !off && !same(value, usual);
    if (mark) {
      mark.hidden = !changed;
      const said = changed ? words(one, usual) : '';
      mark.title = said ? t('你改过。默认是：{0}', [said]) : t('你改过');
    }
    const also = node.querySelector('.set-also'), more = one.also?.(known[one.from]) || '';
    if (also) { also.hidden = !more; if (also.textContent !== more) also.textContent = more; also.classList.toggle('prof-path', Boolean(one.path && more)); }
  }

  const matches = query => { const all = query.toLowerCase().split(/\s+/).filter(Boolean); return SETTINGS.filter(one => all.every(word => one.text.includes(word))); };

  /** The page that is shown, or was last: one listener for all visits, or every visit would leave its page behind. */
  let turned;
  PHONE.addEventListener('change', () => turned?.());

  window.WaymarkSettings = async ctx => {
    const { api, ic, S, release } = ctx;
    let state = read(ctx.query), root, asked = {}, shown = '';
    const following = new Set();
    function read(query) { return { section: query.get('section') || '', q: query.get('q') || '', setting: query.get('setting') || '' }; }
    const $ = selector => root?.querySelector(selector);

    if (S.settings) known.settings ??= S.settings;
    let saves = 0;
    /** Answers where the rest of the console reads them. */
    function heard(name, data) {
      known[name] = data;
      if (name === 'settings') S.settings = data;
      else if (name === 'ui' && data) ctx.applyUiConfig(data);
      else if (name === 'notifications') S.notifications = data;
    }
    function ask(name) {
      const since = saves;
      return asked[name] ??= api.get(SOURCES[name].path).then(answer => {
        // Asked before something was saved, answered after it: that is how it was, so it is asked again.
        if (since !== saves) { delete asked[name]; return ask(name); }
        return heard(name, SOURCES[name].pick ? SOURCES[name].pick(answer) : answer);
      }, error => { if (name === 'settings') throw error; heard(name, null); });
    }
    /** An older Waymark has no answer to some questions; what is theirs is not shown. */
    const there = one => !one.from || (SOURCES[one.from].late ? known[one.from] !== null : Boolean(known[one.from])) && !one.none?.(known[one.from]) && !(one.slot && !slotOf(one)) && !(one.needs && !known[entry(one.needs).from]);

    /** What the address asks for: [the settings, the group they are the whole of]. */
    function wanted() {
      if (state.q) return { list: matches(state.q), mode: 'found' };
      const at = place(state.section || GROUPS[0].id);
      if (at.former) return { list: at.former, mode: 'former', name: at.name };
      const group = at.group || GROUPS[0].id;
      return { list: SETTINGS.filter(one => one.group === group), mode: state.section ? 'group' : 'start', group };
    }

    /** The parts of one group: rows that follow each other share a card, anything else has its own. */
    function partsOf(list) {
      const alone = one => Boolean(one.slot) && Plaza.alone(slotOf(one)), single = list.filter(alone), last = list.findLast(one => one.slot), parts = [];
      let rows;
      for (const one of list) {
        const row = one.control && one.control !== 'mount';
        if (!row) rows = undefined;
        if (row) { if (!rows) parts.push({ key: 'rows:' + one.id, html: '<div class="card group"></div>', rows: rows = [] }); rows.push(one); }
        else if (!alone(one)) parts.push({ key: 'part:' + one.id, one, html: `<div class="set-part" data-setting="${one.id}"></div>` });
        // The steps without a choice are one line below those that have one.
        if (one === last && single.length) parts.push({ key: 'alone', single, html: '<details class="card set-alone"><summary></summary><div class="pz-list"></div></details>' });
      }
      return parts;
    }

    function drawPart(node, one) {
      const data = known[one.from];
      // Such a part draws itself, and again only for another answer.
      if (one.control === 'mount') { if (node.given !== data) { node.given = data; void one.mount(node, data, ctx, readSettings); } return; }
      const waits = data === undefined || data?.counting, nothing = waits ? '正在统计…' : '暂时数不出来。', late = SOURCES[one.from]?.late;
      const html = one.slot ? Plaza.slotCard(slotOf(one)) : data === undefined || late && data && !data.countedAt ? `<h3 class="set">${th(one.name)}</h3><p class="card set-wait" role="status">${th(nothing)}</p>` : one.html(data, ctx);
      const was = node.querySelector('details')?.open;
      patch(node, html ? [{ key: 'own', html: `<div>${html}</div>` }] : []);
      if (was) node.querySelector('details').open = true;
      const mark = one.usual || one.slot ? usualOf(one) : undefined, changed = mark !== undefined && !same(valueOf(one), mark), head = node.querySelector('.pz-title, legend, h3');
      let button = node.querySelector('.set-back');
      if (changed && head && !button) { head.insertAdjacentHTML('beforeend', back); button = head.lastElementChild; }
      if (button) { button.hidden = !changed; button.title = changed && words(one, mark) ? t('你改过。默认是：{0}', [words(one, mark)]) : t('你改过'); }
    }

    function draw() {
      if (!root?.isConnected || !known.settings) return;
      const { list, mode, group, name } = wanted(), visible = list.filter(there), hits = new Map();
      for (const one of visible) hits.set(one.group, (hits.get(one.group) || 0) + 1);
      root.dataset.at = mode;
      up.hidden = !PHONE.matches || mode === 'start' || mode === 'found';
      const own = GROUPS.find(({ id }) => id === group), title = document.querySelector('h1.page'), heading = PHONE.matches && mode === 'group' ? t(own.name) : t('设置');
      if (title.textContent !== heading) title.textContent = heading;
      for (const link of root.querySelectorAll('.set-nav a')) {
        const { group: id } = link.dataset, on = id === group && mode !== 'found' && mode !== 'former', count = mode === 'found' ? hits.get(id) || 0 : '';
        link.classList.toggle('on', on);
        link.toggleAttribute('data-none', mode === 'found' && !count);
        if (on) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current');
        link.querySelector('small').textContent = count || '';
      }
      const several = mode === 'found' || mode === 'former', items = [];
      if (mode === 'former') items.push({ key: 'former', html: `<header class="set-former"><h2>${th(name)}</h2><p>${th('这些设置现在按“想改什么”分组，这里是原来在一起的那些。')}</p></header>` });
      for (const { id, name: label } of GROUPS.filter(({ id }) => hits.has(id))) {
        const parts = partsOf(visible.filter(one => one.group === id)), slots = parts.find(({ one }) => one?.slot);
        items.push({ key: 'head:' + id, html: several ? `<h2 class="set"><a href="#/settings?section=${id}">${th(label)}</a></h2>` : `<h2 class="set set-own">${th(label)}</h2>` });
        for (const part of parts) {
          if (part === slots && id === 'acting') items.push({ key: 'how', html: `<header class="set-how"><h3 class="set">${th('每一步怎么做')}</h3><p>${th('选一种做法：先在本机样例上试用，再启用，出了问题可以回滚。也能换成你自己写的插件。')}</p></header>` });
          items.push({ ...part, key: `${id}:${part.key}` });
        }
      }
      const gone = mode === 'group' ? formerly(state.section).filter(one => one.group !== group && there(one)) : [];
      if (gone.length) items.push({ key: 'gone', html: `<p class="set-gone">${th('搬走了：')}${gone.map(one => `<a href="${one.href}">${th(one.name)}</a>`).join(t('、'))}</p>` });
      if (!visible.length) items.push({ key: 'none', html: `<div class="wl-none"><p>${th('没有这样的设置。')}</p><button type="button" class="btn" data-f="clear" data-clear>${th('清除搜索')}</button></div>` });
      patch($('.set-body'), items.map(({ key, html }) => ({ key, html })));
      for (const item of items) {
        if (!item.rows && !item.one && !item.single) continue;
        const node = [...$('.set-body').children].find(child => child.dataset.key === item.key);
        if (item.rows) { patch(node, item.rows.map(one => ({ key: one.id, html: rowHtml(one, ic, release) }))); item.rows.forEach((one, index) => tell(node.children[index], one)); }
        else if (item.one) drawPart(node, item.one);
        else {
          node.querySelector('summary').textContent = item.single.length === 1 ? t('还有 1 步只有一种做法') : t('还有 {0} 步只有一种做法', [item.single.length]);
          patch(node.querySelector('.pz-list'), item.single.map(one => ({ key: one.id, html: `<div data-setting="${one.id}">${Plaza.aloneLine(slotOf(one))}</div>` })));
          if (several) node.open = true;
        }
      }
      point();
    }

    /** The one that was looked for elsewhere: in the middle, marked, and ready to be changed. */
    function point() {
      const id = state.setting, node = id && $(`[data-setting="${CSS.escape(id)}"]`);
      if (!node || shown === id) return;
      shown = id;
      const fold = node.closest('details') || node.querySelector('details');
      if (fold) fold.open = true;
      node.scrollIntoView({ block: 'center' });
      node.classList.add('set-found');
      (node.querySelector('#' + CSS.escape(id)) || node.querySelector('summary,button:not([hidden]),input,select'))?.focus({ preventScroll: true });
    }

    /** Asks for what is needed to draw this, draws it, and then asks for what takes long. */
    async function load() {
      const { list } = wanted(), names = new Set(['settings', ...list.flatMap(one => [one.from, one.needs && entry(one.needs).from]).filter(Boolean)]);
      if (names.has('ui')) names.add('looks');
      const quick = [...names].filter(name => !SOURCES[name].late), late = [...names].filter(name => SOURCES[name].late);
      if (quick.every(name => known[name] !== undefined)) draw();
      await Promise.all(quick.map(ask));
      if (!ctx.active()) return;
      ctx.applyTheme(known.settings.theme);
      draw();
      for (const name of late) void ask(name).then(() => { if (ctx.active()) { draw(); follow(name); } });
    }
    /** A count that is still at work is asked for again until it is done; the numbers from before stay in sight. */
    function follow(name) {
      if (!known[name]?.counting || following.has(name)) return;
      following.add(name);
      setTimeout(async () => {
        following.delete(name);
        if (!ctx.active()) return;
        delete asked[name];
        await ask(name);
        if (ctx.active()) { draw(); follow(name); }
      }, AGAIN_MS);
    }
    const refresh = (...names) => { for (const name of names) delete asked[name]; return load(); };

    async function readSettings() {
      saves++;
      delete asked.settings;
      await ask('settings');
      if (ctx.active()) draw();
      return known.settings;
    }

    async function save(one, value) {
      const source = SOURCES[one.from], body = one.write ? one.write(value) : { [one.key]: value };
      try {
        const answer = await api.post(source.save, body), data = source.take ? source.take(answer) : answer;
        saves++;
        heard(one.from, { ...known[one.from], ...body, ...(data && typeof data === 'object' ? data : {}) });
        if (one.id === 'ambient-mouse') known.settings.ambientMouse = { ...known.settings.ambientMouse, enabled: value };
        ctx.toast(one.said?.(value) || t('已保存'));
        if (one.id === 'language') { ctx.languageChanged(value); return true; }
        if (one.id === 'new-version') void refresh('updates');
        // Every time on every page changes with it.
        if (one.id === 'timezone') { location.reload(); return true; }
        draw();
        return true;
      } catch (error) { if (one.id === 'theme') ctx.applyTheme(known.settings.theme); draw(); ctx.failed(error); return false; }
    }

    async function change(event) {
      if (event.target.matches('.set-search input')) return;
      const box = event.target.closest('[data-setting]'), one = box && entry(box.dataset.setting), field = event.target;
      if (field.dataset.ntEvent) { if (!await save(one, [...box.querySelectorAll('[data-nt-event]')].filter(item => item.checked).map(item => item.dataset.ntEvent))) field.checked = !field.checked; return; }
      if (!one || !field.dataset.f) return;
      if (one.control === 'switch') await save(one, field.checked);
      else if (one.control === 'ticks') await save(one, { [field.dataset.part]: field.checked });
      else if (one.control === 'select') await save(one, one.number ? Number(field.value) : field.value);
      else if (one.control === 'number') { if (!field.reportValidity()) return; if (!await save(one, Number(field.value))) field.value = String(valueOf(one)); }
      // A refused list stays in the box, so the owner can correct it instead of typing it again.
      else if (one.control === 'lines' && await save(one, field.value.split('\n').map(line => line.trim()).filter(Boolean))) field.value = (valueOf(one) || []).join('\n');
    }
    async function click(event) {
      const on = selector => event.target.closest(selector), box = on('[data-setting]'), one = box && entry(box.dataset.setting);
      if (on('[data-clear]')) { $('.set-search input').value = ''; look({ q: '' }); $('.set-search input').focus(); }
      else if (on('[data-back]')) {
        if (one.slot) { await api.post('/api/plaza/slots/' + encodeURIComponent(one.slot) + '/reset'); ctx.toast(t('已保存')); await refresh('plaza'); }
        else await save(one, usualOf(one));
      } else if (on('[data-value]') && one && valueOf(one) !== on('[data-value]').dataset.value) {
        if (one.id === 'theme') ctx.applyTheme(on('[data-value]').dataset.value);
        await save(one, on('[data-value]').dataset.value);
      } else if (on('[data-pz]')) {
        const button = on('[data-pz]');
        button.disabled = true;
        try { if (await Plaza.act(ctx, known.plaza, button)) await refresh('plaza', 'cards'); } finally { button.disabled = false; }
      } else if (on('[data-nt]')) await window.WaymarkNotifications.act({ ...ctx, reload: () => refresh('notifications') }, on('[data-nt]'), known.notifications);
    }

    /** Another part of the settings, without leaving the page. */
    function look(next) {
      state = { ...state, setting: '', ...next };
      shown = '';
      const query = new URLSearchParams();
      if (state.section) query.set('section', state.section);
      if (state.q) query.set('q', state.q);
      ctx.place('#/settings' + (query.size ? '?' + query : ''));
      draw();
      load().catch(ctx.failed);
    }

    if (!ctx.paint(`<h1 class="page">${th('设置')}</h1><div class="set-page" data-at="start">
      <a class="icon-btn" id="set-up" href="#/settings" aria-label="${th('全部设置')}" title="${th('全部设置')}" hidden>${ic('back')}</a>
      <label class="search set-search">${ic('search')}<input class="input" type="search" autocomplete="off" spellcheck="false" value="${esc(state.q)}" placeholder="${th('搜索设置')}" aria-label="${th('搜索设置')}"></label>
      <nav class="set-nav" aria-label="${th('设置分类')}">${GROUPS.map(({ id, icon, name, about }) => `<a href="#/settings?section=${id}" data-group="${id}">${ic(icon)}<span><b>${th(name)}</b><i>${th(about)}</i></span><small></small></a>`).join('')}</nav>
      <div class="set-body"><div class="skeleton" data-key="wait"></div></div></div>`)) return;
    root = document.querySelector('.set-page');
    // From a group back to the list of them, where a phone shows one after the other.
    const up = $('#set-up');
    document.querySelector('.pg-top').prepend(up);
    root.addEventListener('change', event => { change(event).catch(ctx.failed); });
    root.addEventListener('click', event => { click(event).catch(ctx.failed); });
    $('.set-search input').addEventListener('input', event => look({ q: event.target.value.trim() }));
    turned = () => { if (ctx.active()) draw(); };
    ctx.list({
      follow(query) {
        if (!root.isConnected) return false;
        state = read(query);
        shown = '';
        $('.set-search input').value = state.q;
        scrollTo(0, 0);
        draw();
        load().catch(ctx.failed);
        return true;
      },
      escape() { if (!state.q) return false; $('.set-search input').value = ''; look({ q: '' }); return true; },
      search() { const box = $('.set-search input'); if (!box.checkVisibility()) return false; box.focus(); box.select(); return true; },
      reload: () => refresh(...Object.keys(asked)),
      /** Something else in the console, or an agent, changed how the interface looks. */
      heard(config) { heard('ui', { ...known.ui, ...config }); draw(); }
    });
    await load();
  };
})();
