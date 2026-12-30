// One search for everything in the console (#241): Ctrl+K, a name, Enter. What is found and by which words stands with
// each kind of list (WaymarkList.findable) and in the table of settings; a new kind or setting is found without a line
// here. Acts and pages without a list of their own are handed in by console.js.
(function () {
  'use strict';

  const { t, th } = window.WaymarkI18n;
  const { esc } = window.AgentLabels;
  /** So many of a kind; the list itself shows the rest. */
  const EACH = 5;
  /** How long nobody types before the server is asked for older tasks. */
  const PAUSE = 250;
  const KEY = 'waymark.opened';
  const LETTER = /[\p{L}\p{N}]/u;

  const kept = {
    read: () => { try { return JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { return []; } },
    write: list => { try { localStorage.setItem(KEY, JSON.stringify(list)); } catch { /* a private window */ } }
  };
  /** The words of a cell, without the letters that stand in its pictures. */
  function plain(html) {
    const box = document.createElement('template'), said = [];
    box.innerHTML = html;
    box.content.querySelectorAll('.cl-av,.site-av,.nw-cc').forEach(node => node.remove());
    for (const words = document.createTreeWalker(box.content, NodeFilter.SHOW_TEXT); words.nextNode();) if (words.currentNode.data.trim()) said.push(words.currentNode.data.trim());
    return said.join(' ');
  }

  /** Whether `word` stands at the start of a word of `text`. */
  function starts(text, word) {
    for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + 1)) if (!at || !LETTER.test(text[at - 1])) return true;
    return false;
  }
  /** How well a thing fits, 0 best: its exact name, the start of the name, of words in the name, anywhere in it, in what else is known of it. -1: not at all. */
  function rank(item, words, query) {
    if (!words.every(word => item.text.includes(word))) return -1;
    if (item.name === query) return 0;
    if (item.name.startsWith(query)) return 1;
    if (words.every(word => starts(item.name, word))) return 2;
    if (words.every(word => item.name.includes(word))) return 3;
    return words.every(word => starts(item.text, word)) ? 4 : 5;
  }

  /**
   * `acts` [{ id, label, words, icon, run }] and `pages` [{ id, label, href, icon }] are functions, as both change with
   * what is switched on. `context` is what a list gets from the console.
   */
  window.WaymarkSearch = ({ api, ic, context, acts, pages, failed }) => {
    let layer, box, results, before, pressed, sections = [], shown = [], active = '', timer, asked = 0, opening = 0;
    const isOpen = () => Boolean(layer) && !layer.hidden;
    /** What a kind brought, kept from one opening to the next so that the first letter finds something. */
    const known = new Map();

    const entry = (kind, icon, row, { label, text, hint = '', href, run }) => ({ key: `${kind}:${row}`, kind, icon, label, name: label.toLowerCase(), text: `${label} ${text}`.toLowerCase(), hint, href, run });
    function ofList({ icon, more, page, address = row => `#/${kind.route}?open=${encodeURIComponent(row.id)}` }, kind, rows) {
      const second = kind.columns.find(({ slot }) => slot === 'second'), side = kind.columns.find(({ slot }) => slot === 'side');
      const items = (list, href = address) => list.map(row => ({
        ...entry(kind.route, icon, row.id, { label: kind.name(row), text: kind.text(row), href: href(row) }),
        // Only drawn rows say this, so only they are asked.
        get hint() { return [side, second].filter(Boolean).map(({ cell }) => plain(cell(row))).filter(word => word && word !== '–').join(' · '); }
      }));
      return { id: kind.route, title: kind.title, items: items(rows), page, more: more && (async query => items(await more(api, query), page)) };
    }
    function fixed() {
      const { SETTINGS, GROUPS } = window.WaymarkSettingsRegistry;
      return [
        { id: 'settings', title: t('设置'), items: SETTINGS.map(one => entry('settings', 'gear', one.id, { label: t(one.name), text: one.text, hint: t(GROUPS.find(({ id }) => id === one.group).name), href: one.href })) },
        { id: 'acts', title: t('可以做的事'), items: acts().map(({ id, label, words, icon, run }) => entry('acts', icon, id, { label, text: words, run })) },
        { id: 'pages', title: t('控制台页面'), items: pages().map(({ id, label, href, icon, hint }) => entry('pages', icon, id, { label, text: id, hint, href })) }
      ];
    }
    /** Everything there is to be found, the kinds of every day first. */
    const everything = () => { const lists = [...known.values()], [settings, ...others] = fixed(); return [...lists.filter(({ daily }) => daily), settings, ...others, ...lists.filter(({ daily }) => !daily)]; };

    function find(query) {
      const words = query.split(/\s+/).filter(Boolean);
      return everything().map(section => {
        const hits = [];
        for (const item of section.items) { const at = rank(item, words, query); if (at >= 0) hits.push([at, item]); }
        hits.sort(([a], [b]) => a - b);
        return { ...section, best: hits[0]?.[0] ?? 9, items: hits.slice(0, EACH).map(([, item]) => item) };
      }).filter(({ items }) => items.length).sort((a, b) => a.best - b.best);
    }
    /** Nothing typed yet: what was opened last on this computer, and what can be done. */
    function start() {
      const all = new Map(everything().flatMap(({ items }) => items.map(item => [item.key, item])));
      const last = kept.read().flatMap(one => {
        const kind = one.key.split(':')[0], list = known.get(kind);
        // What is gone is not offered; a kind with pages of its own may have more than its list.
        return all.get(one.key) || (list && !list.page ? [] : { ...entry(kind, 'history', '', { label: one.label, text: '', href: one.href }), key: one.key });
      });
      return [{ id: 'last', title: t('最近打开的'), items: last }, fixed().find(({ id }) => id === 'acts')].filter(({ items }) => items.length);
    }

    const optionHtml = item => `<${item.href ? `a href="${esc(item.href)}"` : 'button type="button"'} role="option" class="fd-row" id="fd-${shown.indexOf(item)}" data-key="${esc(item.key)}" tabindex="-1">${ic(item.icon)}<span class="fd-name">${esc(item.label)}</span><span class="fd-hint">${esc(item.hint)}</span></${item.href ? 'a' : 'button'}>`;
    const sectionHtml = ({ id, title, items }) => `<div role="group" class="fd-kind" data-kind="${esc(id)}" aria-label="${esc(title)}"><h3>${esc(title)}</h3>${items.map(optionHtml).join('')}</div>`;
    function draw(more = []) {
      shown = [...sections, ...more].flatMap(({ items }) => items);
      results.innerHTML = [...sections, ...more].map(sectionHtml).join('') || `<p class="fd-none">${th('没有找到。')}</p>`;
      mark(shown.some(({ key }) => key === active) ? active : shown[0]?.key || '');
    }
    function mark(key, scroll) {
      active = key;
      for (const row of results.querySelectorAll('.fd-row')) {
        const on = row.dataset.key === key;
        row.setAttribute('aria-selected', String(on));
        if (on) { box.setAttribute('aria-activedescendant', row.id); if (scroll) row.scrollIntoView({ block: 'nearest' }); }
      }
      if (!key) box.removeAttribute('aria-activedescendant');
    }
    /** `anew`: something was typed. Otherwise only more is known, and the one that is marked stays marked. */
    function look(anew) {
      const query = box.value.trim().toLowerCase();
      if (anew) active = '';
      sections = query ? find(query) : start();
      draw();
      clearTimeout(timer);
      const mine = ++asked, more = [...known.values()].filter(section => section.more);
      if (!query || !more.length) return;
      timer = setTimeout(async () => {
        const have = new Set(sections.flatMap(({ items }) => items.map(({ key }) => key)));
        const older = await Promise.all(more.map(section => section.more(query).then(items => ({ id: section.id + '-more', title: t('更早的：{0}', [section.title]), items: items.filter(({ key }) => !have.has(key)).slice(0, EACH) }), () => ({ items: [] }))));
        // Below everything that is there already, so that nothing moves under a finger.
        if (mine === asked && isOpen()) draw(older.filter(({ items }) => items.length));
      }, PAUSE);
    }

    function load() {
      const mine = ++opening;
      for (const one of window.WaymarkList.findable) one.load(context()).then(({ kind, rows }) => {
        // A slow list from a previous opening must not replace the current results or selection.
        if (mine !== opening || !isOpen()) return;
        known.set(kind.route, { ...ofList(one, kind, rows), daily: one.daily });
        // In the order they are declared in, whoever answered first.
        const order = window.WaymarkList.findable.map(({ route }) => route), sorted = [...known].sort(([a], [b]) => order.indexOf(a) - order.indexOf(b));
        known.clear();
        for (const [route, section] of sorted) known.set(route, section);
        look(false);
      }).catch(error => console.warn('Search: one kind of list is missing', error)); // the others are found all the same
    }

    function build() {
      layer = document.createElement('div');
      layer.className = 'fd';
      layer.hidden = true;
      layer.innerHTML = `<div class="fd-box" role="dialog" aria-modal="true" aria-label="${th('搜索一切')}">
        <div class="fd-top"><label class="search">${ic('search')}<input class="input" type="text" role="combobox" aria-expanded="true" aria-controls="fd-list" aria-autocomplete="list" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="go" placeholder="${th('账号、任务、脚本、设置…')}" aria-label="${th('搜索一切')}"></label><button type="button" class="icon-btn" data-shut aria-label="${th('关闭窗口')}">${ic('x')}</button></div>
        <div class="fd-list" id="fd-list" role="listbox" aria-label="${th('搜索结果')}"></div></div>`;
      document.body.append(layer);
      box = layer.querySelector('input');
      results = layer.querySelector('.fd-list');
      box.addEventListener('input', () => look(true));
      layer.addEventListener('keydown', key);
      layer.addEventListener('pointerdown', event => { pressed = event.target; });
      layer.addEventListener('click', click);
      results.addEventListener('pointermove', event => { const row = event.target.closest('.fd-row'); if (row && row.dataset.key !== active && event.pointerType === 'mouse') mark(row.dataset.key); });
    }
    function key(event) {
      if (event.isComposing) return;
      if (event.key === 'Escape') { event.stopPropagation(); event.preventDefault(); shut(); return; }
      if (event.key === 'Tab') { event.preventDefault(); return; }
      if (event.key === 'Enter') { if (!event.target.closest('[data-shut]')) { event.preventDefault(); go(active); } return; }
      const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
      if (!step || !shown.length) return;
      event.preventDefault();
      mark(shown[(shown.findIndex(item => item.key === active) + step + shown.length) % shown.length].key, true);
    }
    function click(event) {
      const row = event.target.closest('.fd-row');
      // As in a dialog: what was typed may be marked with the mouse and let go outside.
      if ((event.target === layer && pressed === layer) || event.target.closest('[data-shut]')) { shut(); return; }
      // A row opened in a tab of its own leaves the search where it is.
      if (!row || event.ctrlKey || event.metaKey || event.shiftKey) return;
      event.preventDefault();
      go(row.dataset.key);
    }
    function go(key) {
      const item = shown.find(one => one.key === key);
      if (!item) return;
      shut(false);
      if (!item.run) { if (location.hash !== item.href) location.hash = item.href; else dispatchEvent(new HashChangeEvent('hashchange')); saw(item); }
      else Promise.resolve(item.run()).catch(failed);
    }
    function shut(back = true) {
      if (!isOpen()) return;
      layer.hidden = true;
      clearTimeout(timer);
      asked++;
      if (back) before?.focus?.({ preventScroll: true });
    }
    /** The last things opened, on this computer only. Pages are not things. */
    function saw({ key, label, href }) {
      if (!key || key.startsWith('pages:') || !label) return;
      kept.write([{ key, label, href }, ...kept.read().filter(one => one.key !== key)].slice(0, EACH));
    }

    return {
      open() {
        if (!layer) build();
        if (isOpen()) { box.select(); return; }
        before = document.activeElement;
        layer.hidden = false;
        box.value = '';
        look(true);
        results.scrollTop = 0;
        box.focus();
        load();
      },
      /** An item of a list, or a task, was opened wherever that was. */
      saw(route, id, label, href = `#/${route}?open=${encodeURIComponent(id)}`) { saw({ key: `${route}:${id}`, label, href }); }
    };
  };
})();
