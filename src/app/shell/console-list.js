// One list for whatever the console lists (#232): accounts, schedules, tabs, proxy nodes. A kind of thing is an entry of
// data and small functions; searching, filtering, sorting, grouping, the pane beside the list, the keyboard and keeping
// the place while things change are here, once.
//
// kind: { route, title, noun, columns, text(row), filters, groups, sort, act(row), detail(row), opened(row, body), head, notes(rows), empty }
//   columns  [{ id, label, width, min, p, slot, cell(row), sort(row), num }]: `p` is how soon a column goes when it gets
//            narrow (0 never), `slot` its place in the two-line row of a phone: name, second or side
//   filters  [{ id, label, test(row), alarm, apart }]: `apart` takes its rows out of every other view, as a bin does
//   groups   [{ id, label, by, of(row), rest, restFirst, late(rows) }]: `by` says it in the menu, `rest` names the rows
//            without a group; a single group has no heading. `asFound` keeps them in the order of the rows, as days are.
//            One that is `late` comes last and is one line until somebody opens it.
//   partial, tail, sought  for a kind whose rows are not all here: counts get a plus, `tail` comes below the last row,
//            and sought({ q, show }) hears what is looked for.
//   The column of the same id goes while its group is the heading
//   act      { id, label, icon, disabled }: the one thing a row offers without being opened; with `near` also on a
//            phone, for acts that a thumb in the wrong place does not regret
//   bulk     what can be done to several rows at once: see console-bulk.js
//   detail   [{ key, html }]: the parts of the pane; a part whose html stays the same is left alone
(function () {
  'use strict';

  const { t, th, locale } = window.WaymarkI18n;
  const { esc } = window.AgentLabels;
  /** Rows drawn at first and with every "show more": some screens of them, and still quick to draw. */
  const STEP = 60;
  /** So few things are seen at a glance; a search box above them would only be in the way. */
  const GLANCE = 4;
  /** Below this width of the list a row has two lines. */
  const NARROW = 620;
  /** Below this one the filters get a line of their own, and sorting and grouping share a menu. So they do where they
   *  would not fit beside the narrowest search box, the grouping and the count (BESIDE) in this language. */
  const TIGHT = 900, BESIDE = 400;
  const GAP = 14;

  const SPANS = [['day', 86_400_000], ['hour', 3_600_000], ['minute', 60_000]];
  const relative = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'short' });
  /** How long ago, or until when, in one short word: "5 hr. ago". */
  function ago(iso, now = Date.now()) {
    const ms = Date.parse(iso) - now, [unit, size] = SPANS.find(([, span]) => Math.abs(ms) >= span) || SPANS[2];
    return Number.isFinite(ms) ? relative.format(Math.trunc(ms / size), unit) : '';
  }
  /** The time alone where it is today's, for a column of times. */
  function clock(iso, zone) {
    const timeZone = zone || window.WaymarkI18n.zone(), day = value => new Date(value).toLocaleDateString('en-CA', { timeZone });
    return new Date(iso).toLocaleString(locale, { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23', ...(day(iso) === day(Date.now()) ? {} : { month: 'short', day: 'numeric' }) });
  }

  const nodeOf = html => {
    const box = document.createElement('template');
    box.innerHTML = html.trim();
    return box.content.firstElementChild;
  };

  /**
   * Brings the children of `host` to `items` ({ key, html }) and touches only what differs. Where the person is, in a
   * search box, on a button, in the middle of the page, is theirs: an event elsewhere must not move it.
   */
  function patch(host, items) {
    const active = document.activeElement, inside = active && active !== host && host.contains(active);
    const child = inside ? [...host.children].find(node => node.contains(active)) : undefined;
    const at = child && { key: child.dataset.key, f: active.dataset.f, index: [...host.children].indexOf(child) };
    const have = new Map([...host.children].map(node => [node.dataset.key, node]));
    let next = host.firstElementChild;
    for (const { key, html } of items) {
      let node = have.get(key);
      have.delete(key);
      if (!node || node.drawn !== html) {
        const fresh = nodeOf(html);
        fresh.dataset.key = key;
        fresh.drawn = html;
        if (node) { if (next === node) next = fresh; node.replaceWith(fresh); }
        node = fresh;
      }
      if (node === next) next = next.nextElementSibling;
      else host.insertBefore(node, next);
    }
    for (const node of have.values()) node.remove();
    if (!at || !at.f || document.activeElement === active) return;
    // The same control of the same row; if the row is gone, of the one that took its place.
    const row = [...host.children].find(node => node.dataset.key === at.key) || host.children[Math.min(at.index, host.children.length - 1)];
    (row?.dataset.f === at.f ? row : row?.querySelector(`[data-f="${CSS.escape(at.f)}"]`))?.focus({ preventScroll: true });
  }

  const kept = {
    get: name => { try { return JSON.parse(localStorage.getItem('waymark.list.' + name) || '[]'); } catch { return []; } },
    set: (name, value) => { try { localStorage.setItem('waymark.list.' + name, JSON.stringify(value)); } catch { /* a private window */ } }
  };

  function create(ctx, kind) {
    const { ic } = ctx;
    /** The headings somebody has pressed: such a group is not as it is by itself, which is open unless it is `late`. */
    const folded = new Set(kept.get('folded.' + kind.route));
    let rows, limit = STEP, narrow = false, locked = false, pushed = false, stamp, root, watcher;
    let state = read(ctx.query);
    const bulk = kind.bulk && window.WaymarkBulk.create(ctx, kind, { root: () => root, rows: () => side(), rowOf: id => rowOf(id), found: () => chosen(), drawn: () => [...root?.querySelectorAll('.wl-table [data-row]') || []].map(node => node.dataset.row), narrow: () => narrow, open: () => Boolean(state.open), draw: () => { draw(); measure(); } });

    /** What is searched, filtered and open is in the address: a notification can point at it, and Back undoes it. */
    function read(query) {
      return { q: query.get('q') || '', show: query.get('show') || 'all', group: query.get('group') ?? (kind.group || ''), sort: query.get('sort') || kind.sort || '', open: query.get('open') || '' };
    }
    function address() {
      const query = new URLSearchParams();
      if (state.q) query.set('q', state.q);
      if (state.show !== 'all') query.set('show', state.show);
      if (state.group !== (kind.group || '')) query.set('group', state.group);
      if (state.sort !== (kind.sort || '')) query.set('sort', state.sort);
      if (state.open) query.set('open', state.open);
      return `#/${kind.route}${query.size ? '?' + query : ''}`;
    }
    const $ = selector => root?.querySelector(selector);
    const rowOf = id => rows?.find(row => String(row.id) === String(id));

    const aside = row => kind.filters.some(({ apart, test }) => apart && test(row));
    /** What is in this part of the list whatever is searched or filtered: the bin, or all but the bin. */
    const side = () => { const bin = kind.filters.find(({ id, apart }) => apart && id === state.show); return (rows || []).filter(row => bin ? bin.test(row) : !aside(row)); };
    function chosen() {
      const words = state.q.toLowerCase().split(/\s+/).filter(Boolean), filter = kind.filters.find(({ id }) => id === state.show);
      const found = rows.filter(row => (filter ? filter.test(row) : !aside(row)) && (filter?.apart || !aside(row)) && (!words.length || words.every(word => kind.text(row).toLowerCase().includes(word))));
      const down = state.sort.startsWith('-'), by = kind.columns.find(({ id }) => id === state.sort.replace('-', ''))?.sort;
      if (!by) return found;
      // Rows without a value, a paused schedule's next run, come last whichever way it is sorted.
      const empty = value => value === undefined || value === null || value === '';
      return found.map(row => [by(row), row]).sort(([a], [b]) => empty(a) || empty(b) ? empty(a) - empty(b) : (typeof a === 'string' ? a.localeCompare(b, undefined, { numeric: true }) : a - b) * (down ? -1 : 1)).map(([, row]) => row);
    }

    let headed = false, grouped;
    const columns = () => kind.columns.filter(({ id }) => !headed || id !== state.group);
    /** The columns there is room for, by what they matter: those of one importance come and go together. */
    function fit(width) {
      let left = width - 26 + GAP - (kind.act ? 34 + GAP : 0) - (bulk?.column() ? 18 + GAP : 0), most = 0;
      for (const level of [...new Set(columns().map(({ p }) => p))].sort((a, b) => a - b)) {
        for (const column of columns()) if (column.p === level) left -= column.min + GAP;
        if (left < 0) break;
        most = level;
      }
      return most;
    }
    function measure() {
      const table = $('.wl-table');
      if (!table) return;
      const width = $('.wl-main').clientWidth, was = narrow;
      narrow = width < NARROW;
      // The boxes for choosing come and go with the room.
      if (bulk && was !== narrow) requestAnimationFrame(draw);
      const most = fit(width);
      root.toggleAttribute('data-narrow', narrow);
      const chips = [...$('.wl-chips').children].reduce((sum, chip) => sum + chip.offsetWidth + 6, 0);
      root.toggleAttribute('data-tight', width < TIGHT || chips > width - BESIDE);
      const lay = upTo => { table.dataset.fit = upTo; table.style.setProperty('--wl-cols', (bulk?.column() ? '30px ' : '') + columns().filter(column => column.p <= upTo).map(column => column.width).join(' ') + (kind.act ? ' 44px' : '')); };
      lay(most);
      // A column is as wide as its longest word, which in this language can be more than its least width.
      for (let less = most - 1; less >= 0 && !narrow && table.scrollWidth > table.clientWidth + 1; less--) lay(less);
    }

    const direction = id => state.sort === id ? 'ascending' : state.sort === '-' + id ? 'descending' : '';
    function headHtml() {
      const cells = columns().map(column => {
        const sorted = direction(column.id), mark = sorted ? `<i aria-hidden="true">${sorted === 'ascending' ? '↑' : '↓'}</i>` : '';
        return `<div class="wl-c${column.num ? ' num' : ''}" role="columnheader" data-p="${column.p}"${sorted ? ` aria-sort="${sorted}"` : ''}>${column.sort ? `<button data-f="sort-${column.id}" data-sort="${column.id}">${esc(column.label)}${mark}</button>` : esc(column.label)}</div>`;
      }).join('');
      return `<div class="wl-r wl-h" role="row">${bulk?.head() || ''}${cells}${kind.act ? `<div class="wl-c" role="columnheader"><span class="sr">${th('操作')}</span></div>` : ''}</div>`;
    }
    function rowHtml(row) {
      const act = kind.act?.(row), open = String(row.id) === state.open;
      const cells = columns().map(column => {
        const inner = column.cell(row);
        return column.slot === 'name'
          ? `<div class="wl-c wl-name" role="cell" data-p="0" data-slot="name"><a href="#/${kind.route}?open=${encodeURIComponent(row.id)}" data-f="open" data-open="${esc(row.id)}"${open ? ' aria-current="true"' : ''}>${inner}</a></div>`
          : `<div class="wl-c${column.num ? ' num' : ''}" role="cell" data-p="${column.p}"${column.slot ? ` data-slot="${column.slot}"` : ''} title="${esc(nodeOf(`<i>${inner}</i>`).textContent.trim())}">${inner}</div>`;
      }).join('');
      return `<div class="wl-r${open ? ' on' : ''}" role="row" data-row="${esc(row.id)}">${bulk?.cell(row) || ''}${cells}${kind.act ? `<div class="wl-c wl-act" role="cell"${kind.near ? ' data-slot="act"' : ''}>${act ? `<button class="icon-btn" data-f="act" data-act-of="${esc(row.id)}" title="${esc(act.label)}" aria-label="${esc(act.label)}"${act.disabled ? ' disabled' : ''}>${ic(act.icon)}</button>` : ''}</div>` : ''}</div>`;
    }
    function bodyItems(found) {
      const group = kind.groups?.find(({ id }) => id === state.group), items = [];
      let left = limit;
      const add = list => { for (const row of list.slice(0, left)) items.push({ key: 'row:' + row.id, html: rowHtml(row) }); left -= Math.min(left, list.length); };
      const groups = new Map();
      if (group) for (const row of found) { const name = group.of(row) || ''; groups.set(name, [...groups.get(name) || [], row]); }
      const heads = groups.size > 1;
      if (heads !== headed || group?.id !== grouped) { headed = heads; grouped = group?.id; measure(); }
      if (!heads) add(found);
      else {
        const last = group.restFirst ? -1 : 1, late = own => Boolean(group.late?.(own)), others = [...groups.values()].filter(own => !late(own)).length;
        for (const [name, own] of [...groups].sort(([a, x], [b, y]) => late(x) - late(y) || (group.asFound ? 0 : ((a === '') - (b === '')) * last || a.localeCompare(b, undefined, { numeric: true })))) {
          // Rows without a group need no heading to be told apart from what is late.
          if (!name && others === 1 && !late(own)) { add(own); continue; }
          const shut = folded.has(name) !== late(own);
          items.push({ key: 'group:' + name, html: `<div class="wl-g" role="row"><button role="cell" data-f="fold" data-fold="${esc(name)}" aria-expanded="${!shut}">${ic('fold')}<span class="ellipsis">${esc(name || group.rest || t('其他'))}</span><small>${own.length}</small></button></div>` });
          if (!shut) add(own);
        }
        if (!left) return { items, rest: found.length - limit };
        return { items, rest: 0 };
      }
      return { items, rest: found.length - limit };
    }

    function drawBar(found) {
      const bar = $('.wl-bar'), narrowed = state.q || state.show !== 'all';
      const own = rows.filter(row => !aside(row)).length;
      bar.hidden = rows.length <= GLANCE && !narrowed && own === rows.length;
      const counted = [{ id: 'all', label: t('全部'), count: own }, ...kind.filters.map(filter => ({ ...filter, count: rows.filter(filter.test).length }))];
      patch($('.wl-chips'), counted.filter(({ id, count }) => id === 'all' || count || state.show === id)
        .map(({ id, label, count, alarm }) => ({ key: id, html: `<button class="wl-chip${alarm ? ' alarm' : ''}" data-f="chip" data-show="${esc(id)}" aria-pressed="${state.show === id}">${esc(label)} <b>${count}${kind.partial?.() ? '+' : ''}</b></button>` })));
      const box = $('.wl-search input');
      if (box !== document.activeElement && box.value !== state.q) box.value = state.q;
      const select = $('.wl-group');
      if (select && select !== document.activeElement) select.value = state.group;
      const total = $('.wl-total');
      const whole = found.length === own || kind.filters.find(({ id }) => id === state.show)?.apart;
      total.textContent = (whole ? String(found.length) : `${found.length} / ${own}`) + (kind.partial?.() ? '+' : '');
      total.setAttribute('aria-label', t('显示 {0} 个，共 {1} 个', [found.length, own]));
    }

    function draw() {
      if (!root?.isConnected || !rows) return;
      const found = chosen(), { items, rest } = bodyItems(found);
      root.toggleAttribute('data-none', !rows.length);
      patch($('.wl-notes'), (kind.notes?.(rows) || []).filter(Boolean));
      drawBar(found);
      // What is only in the bin does not make a list: it is empty, and nothing was filtered away.
      const none = !rows.length || (!found.length && !state.q && state.show === 'all') ? `<div class="wl-none card">${kind.empty}</div>`
        : !found.length ? `<div class="wl-none"><p>${th('没有符合条件的。')}</p><button class="btn" data-f="clear" data-clear>${th('清除筛选')}</button></div>` : '';
      patch($('.wl-table'), [...(rows.length > 1 ? [{ key: 'head', html: headHtml() }] : []), ...items]);
      patch($('.wl-after'), [...(none ? [{ key: 'none', html: none }] : []),
        ...(rest > 0 ? [{ key: 'more', html: `<button class="wl-more" data-f="more" data-more>${esc(t('再显示 {0} 个', [Math.min(STEP, rest)]))} <small>${esc(t('还有 {0} 个', [rest]))}</small></button>` }] : kind.tail?.() || [])]);
      bulk?.draw();
      drawPane();
    }

    function drawPane() {
      const pane = $('.wl-pane'), row = state.open && rowOf(state.open);
      if (locked) return;
      if (state.open && !row) { state.open = ''; ctx.place(address()); }
      pane.hidden = !row;
      root.toggleAttribute('data-open', Boolean(row));
      if (!row) { stamp = undefined; pane.replaceChildren(); measure(); return; }
      if (pane.dataset.of !== String(row.id) || !pane.firstElementChild) {
        pane.dataset.of = row.id;
        pane.innerHTML = `<header class="wl-pane-head"><h2></h2><button class="icon-btn" data-shut aria-label="${th('关闭详情')}">${ic('x')}</button></header><div class="wl-pane-body"></div>`;
        pane.scrollTop = 0;
        stamp = undefined;
        measure();
      }
      const title = pane.querySelector('h2'), name = kind.name(row);
      if (title.textContent !== name) { title.textContent = name; pane.setAttribute('aria-label', name); }
      patch(pane.querySelector('.wl-pane-body'), kind.detail(row).filter(Boolean));
      const now = kind.stamp?.(row) ?? '';
      if (stamp !== now) { stamp = now; kind.opened?.(row, pane.querySelector('.wl-pane-body')); }
    }

    function open(id) {
      if (locked) return;
      const was = state.open;
      state.open = String(id);
      // One step back closes the pane, however many rows were looked at.
      if (!was) pushed = true;
      ctx.place(address(), !was);
      draw();
      // Over the list, the pane is where the person is now. Beside it, they go on in the list.
      if (getComputedStyle($('.wl-pane')).position === 'fixed') $('.wl-pane [data-shut]')?.focus({ preventScroll: true });
    }
    function shut() {
      const id = state.open;
      if (!id || locked) return;
      if (pushed) { pushed = false; history.back(); } else { state.open = ''; ctx.place(address()); draw(); }
      requestAnimationFrame(() => { const link = $(`[data-open="${CSS.escape(id)}"]`); if (document.activeElement === document.body || $('.wl-pane').contains(document.activeElement)) link?.focus({ preventScroll: true }); });
    }
    function change(patchOf) { Object.assign(state, patchOf); limit = STEP; ctx.place(address()); draw(); if ('q' in patchOf || 'show' in patchOf) kind.sought?.(state); }

    function arrange(anchor) {
      const sorts = kind.columns.filter(column => column.sort).map(column => ({ label: t('按{0}排', [column.label]), icon: direction(column.id) ? 'check' : null, run: () => change({ sort: direction(column.id) === 'ascending' ? '-' + column.id : column.id }) }));
      const groups = (kind.groups || []).length ? [{ id: '', label: t('不分组') }, ...kind.groups].map(({ id, label, by }) => ({ label: by || (id ? t('按{0}分组', [label]) : label), icon: state.group === id ? 'check' : null, run: () => change({ group: id }) })) : [];
      ctx.openMenu(anchor, [...sorts, ...groups]);
    }

    async function click(event) {
      const on = selector => event.target.closest(selector);
      const button = on('button');
      const chose = bulk?.press(event);
      if (chose) { await chose(); return; }
      if (on('[data-show]')) change({ show: on('[data-show]').dataset.show });
      else if (on('[data-sort]')) change({ sort: direction(button.dataset.sort) === 'ascending' ? '-' + button.dataset.sort : button.dataset.sort });
      else if (on('[data-fold]')) { const name = button.dataset.fold; if (!folded.delete(name)) folded.add(name); kept.set('folded.' + kind.route, [...folded]); draw(); }
      else if (on('[data-more]')) { limit += STEP; draw(); }
      else if (on('[data-clear]')) { $('.wl-search input').value = ''; change({ q: '', show: 'all' }); }
      else if (on('[data-shut]')) shut();
      else if (on('[data-arrange]')) arrange(button);
      else if (on('[data-act-of]')) { event.preventDefault(); await kind.run(kind.act(rowOf(button.dataset.actOf)).id, rowOf(button.dataset.actOf), button); }
      else if (on('.wl-table [data-row]') && !button) {
        // A link opened in a tab of its own, or a word being marked to copy it, is not a press on the row.
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.button || String(getSelection())) return;
        event.preventDefault();
        open(on('[data-row]').dataset.row);
      } else if (button?.dataset.do) { event.preventDefault(); await kind.run(button.dataset.do, rowOf(button.closest('[data-row]')?.dataset.row ?? state.open), button); }
    }
    function key(event) {
      // Type, Enter: the first of what is listed.
      if (event.key === 'Enter' && !event.isComposing && event.target.matches?.('.wl-search input')) { const [first] = chosen(); if (first && state.q) { event.preventDefault(); $('.wl-table [data-open]')?.focus({ preventScroll: true }); open($('.wl-table [data-open]')?.dataset.open ?? first.id); } return; }
      const link = event.target.closest?.('.wl-table [data-open]');
      if (link && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        const links = [...root.querySelectorAll('.wl-table [data-open]')], to = links[links.indexOf(link) + (event.key === 'ArrowDown' ? 1 : -1)];
        event.preventDefault();
        to?.focus();
      }
    }

    return {
      /** Draws the frame. The rows come with update(). */
      show() {
        const tools = kind.groups?.length ? `<select class="select wl-group" aria-label="${th('分组')}"><option value="">${th('不分组')}</option>${kind.groups.map(({ id, label, by }) => `<option value="${esc(id)}">${esc(by || t('按{0}分组', [label]))}</option>`).join('')}</select>` : '';
        if (!ctx.paint(`<section class="wl ${kind.className || ''}"${kind.near ? ' data-near' : ''} data-list="${esc(kind.route)}">
          <header class="wl-top"><h1 class="page">${esc(kind.title)}</h1><div class="wl-top-acts">${kind.head || ''}</div></header>
          ${kind.lede ? `<p class="lede">${esc(kind.lede)}</p>` : ''}<div class="wl-alert" role="alert" hidden></div><div class="wl-notes"></div>${bulk ? '<div class="wl-results"></div>' : ''}
          <div class="wl-body"><div class="wl-main">
            <div class="wl-bar" hidden><label class="search wl-search">${ic('search')}<input class="input" type="search" autocomplete="off" spellcheck="false" data-f="search" value="${esc(state.q)}" placeholder="${esc(kind.search)}" aria-label="${esc(kind.search)}"></label>
              <div class="wl-chips" role="group" aria-label="${th('筛选')}"></div>${tools}
              ${bulk ? `<button class="btn wl-choose" data-choose hidden>${th('选择')}</button>` : ''}
              <button class="btn wl-arrange${bulk ? ' slim' : ''}" data-arrange aria-haspopup="menu" aria-label="${th('排序')}" title="${th('排序')}">${ic('sliders')}<span>${th('排序')}</span></button><span class="wl-total" role="status"></span></div>
            ${bulk ? `<div class="wl-picked" role="group" aria-label="${th('选中的')}" hidden></div>` : ''}<div class="wl-table" role="table" aria-label="${esc(kind.title)}"></div><div class="wl-after"><div class="skeleton" data-key="wait"></div></div></div>
            <aside class="wl-pane" hidden></aside></div></section>`)) return;
        root = document.querySelector('.wl');
        root.addEventListener('click', event => { click(event).catch(error => this.fail(error)); });
        root.addEventListener('keydown', key);
        $('.wl-search input').addEventListener('input', event => change({ q: event.target.value }));
        $('.wl-group')?.addEventListener('change', event => change({ group: event.target.value }));
        measure();
        watcher?.disconnect();
        watcher = new ResizeObserver(measure);
        watcher.observe($('.wl-main'));
        void bulk?.resume();
      },
      update(next) { rows = next; this.fail(); draw(); measure(); },
      row: rowOf,
      name: row => kind.name(row),
      open,
      get rows() { return rows; },
      /** The rows that fit the search and the filter, those not drawn yet included. */
      get found() { return rows ? chosen() : []; },
      /** Whether the pane is the person's own at the moment: a form in it is not drawn over, closed or left by an event. */
      get editing() { return locked; },
      /** A form in the pane, for a new thing or the open one. Returns its place; done() gives the pane back. */
      edit(title, id) {
        locked = false;
        if (id === undefined) { state.open = ''; pushed = false; ctx.place(address()); }
        locked = true;
        const pane = $('.wl-pane');
        pane.hidden = false;
        root.setAttribute('data-open', '');
        root.setAttribute('data-editing', '');
        pane.dataset.of = '';
        pane.setAttribute('aria-label', title);
        pane.innerHTML = `<header class="wl-pane-head"><h2>${esc(title)}</h2></header><div class="wl-pane-body"></div>`;
        pane.scrollTop = 0;
        measure();
        return pane.querySelector('.wl-pane-body');
      },
      done() { locked = false; root?.removeAttribute('data-editing'); $('.wl-pane')?.replaceChildren(); draw(); },
      /** Says what went wrong without taking the page away. Without an error, takes it back. */
      fail(error) {
        const line = $('.wl-alert');
        if (!line) return;
        line.hidden = !error;
        line.textContent = error?.message ?? (error ? String(error) : '');
        if (error) line.scrollIntoView({ block: 'nearest' });
      },
      /** The address changed under the page: Back, or a link to the same list. */
      follow(query, back) {
        if (!root?.isConnected) return false;
        if (locked) return true;
        // Back from the pane closes it, and nothing else: what was searched meanwhile stays.
        if (pushed && back) { pushed = false; state.open = ''; ctx.place(address()); }
        else { pushed = false; limit = STEP; state = read(query); }
        $('.wl-search input').value = state.q;
        draw();
        return true;
      },
      escape() { if (bulk?.escape()) return true; if (!state.open || locked) return false; shut(); return true; },
      search() { const box = $('.wl-search input'); if (!box || $('.wl-bar').hidden) return false; box.focus(); box.select(); return true; }
    };
  }

  /**
   * Kinds whose rows are found from anywhere (console-search.js), in the order they are shown: { route, icon, daily,
   * load(ctx) gives { kind, rows } }. `kind` is the entry of the list, so the words a thing is found by stand once;
   * `more(api, query)` finds rows the list does not have, `page(row)` is the address of one of those.
   */
  const findable = [];

  window.WaymarkList = { create, patch, ago, clock, findable };
})();
