// The tab strip of the 0.9 shell (DESIGN_0.9 3.2): Chrome-style widths, horizontal scrolling past the minimum width,
// the active tab kept in view, a fixed close button, stable widths while the pointer is in the strip, task groups and
// the "all tabs" popover. renderer.js owns the data; this file only draws and reports what the user does.
(function (root) {
  'use strict';
  const IDEAL = 240;      // a tab's width when there is room
  // AI tasks open many tabs of one site, all with the same favicon, so even the narrowest tab keeps a few characters
  // of its title (96 - 65 px of favicon, gap and close button = 31 px); past that the strip scrolls.
  const MIN = 96;         // never narrower: favicon + a short title + close button
  const NARROW = 88;      // below this the title is hidden (only when the window cannot fit one MIN tab)
  const SCROLL_BTNS = 56; // the ‹ › buttons together, shown only when tabs overflow
  const MIN_FILL = 44;    // drag area kept free at the right of the "+" button
  const UNLOCK_DELAY = 320;
  const TIGHT = 132;      // below this tab width, group chips drop the task name
  const { patch } = root.WaymarkPatch;

  function create({ shell, t, th, esc, icon, clients: C, overlay, toast, store, openConsole }) {
    const $ = selector => document.querySelector(selector);
    const strip = $('#strip'), viewport = $('#tabs-viewport'), box = $('#tabs');
    const leftBtn = $('#tabs-left'), rightBtn = $('#tabs-right'), newBtn = $('#new-tab'), allBtn = $('#all-tabs');
    const S = {
      tabs: [], tasks: new Map(), helps: [], challenges: new Map(), working: new Map(), showWorking: true,
      collapsed: new Set(store.get('collapsedGroups', [])), userExpanded: new Set(), autoCollapsed: new Set(), remote: new Map(),
      autoCollapseThreshold: 0, html: '', accounts: 0,
      width: IDEAL, overflow: false, locked: false, anchor: null, lead: 0, lockWidth: 0, lockContent: 0, unlockTimer: 0,
      lastActive: null, lastCount: 0, dragId: null, hotId: null, pointer: null, popOpen: false
    };

    /* ---------- data helpers ---------- */
    const KIND_BY_LABEL = [[/claude\s*code/i, 'claude-code'], [/codex/i, 'codex'], [/cursor/i, 'cursor'], [/vs\s*code/i, 'vscode'], [/workbuddy/i, 'workbuddy'], [/claude/i, 'claude-desktop'], [/\bcli\b|waymark/i, 'cli']];
    function clientOf(tab) {
      const task = tab.taskId ? S.tasks.get(tab.taskId) : undefined;
      if (task?.client) return task.client;
      if (tab.client) return tab.client;
      if (tab.owner !== 'agent') return null;
      const label = tab.agent || '';
      const kind = (KIND_BY_LABEL.find(([pattern]) => pattern.test(label)) || [null, 'unknown'])[1];
      return { kind, label: label || C.meta(kind).label };
    }
    const groupKey = tab => tab.groupId || null;
    function groupInfo(groupId) {
      const tab = S.tabs.find(item => item.groupId === groupId);
      const task = tab?.taskId ? S.tasks.get(tab.taskId) : undefined;
      const client = (tab && clientOf(tab)) || { kind: 'unknown', label: 'AI' };
      const ended = task ? !['working', 'waiting_human'].includes(task.status) : false;
      // An agent can restyle its own group (tab_groups update): its name and colour win over the defaults.
      const style = task?.group || {};
      const taskLabel = task?.name ? (root.AgentLabels?.taskName ? root.AgentLabels.taskName(task.name) : task.name) : '';
      const name = style.name || taskLabel || tab?.groupName || '';
      const color = HEX.test(style.color || '') ? style.color : C.color(client);
      return { id: groupId, task, client, color, name, ended, label: name ? `${C.label(client)}/${name}` : C.label(client), count: S.tabs.filter(item => item.groupId === groupId).length };
    }
    const HEX = /^#[0-9a-f]{6}$/i;
    /**
     * The collapsed state an agent asked for (tab_groups update collapsed). Only a change is applied, so a later push
     * of the same value (a title update, a task update) never undoes what the person did with the chip.
     */
    function syncRemoteCollapsed() {
      let changed = false;
      for (const id of new Set(S.tabs.map(tab => tab.groupId).filter(Boolean))) {
        const tab = S.tabs.find(item => item.groupId === id);
        const task = tab?.taskId ? S.tasks.get(tab.taskId) : undefined;
        const wanted = typeof task?.group?.collapsed === 'boolean' ? task.group.collapsed : typeof tab.groupCollapsed === 'boolean' ? tab.groupCollapsed : undefined;
        if (wanted === undefined) continue;
        // An agent never pulls the person off the tab they are looking at: the collapse waits until they leave the group.
        if (wanted && S.tabs.some(item => item.active && item.groupId === id)) continue;
        const seen = S.remote.get(id);
        S.remote.set(id, wanted);
        // First sight: only a collapse request is news; "expanded" is the default and must not reopen a group the person closed.
        if (seen === wanted || (seen === undefined && !wanted)) continue;
        if (wanted ? collapseGroup(id) : S.collapsed.delete(id)) changed = true;
      }
      for (const id of [...S.remote.keys()]) if (!S.tabs.some(tab => tab.groupId === id)) S.remote.delete(id);
      if (changed) saveCollapsed();
    }
    function syncAutoCollapse() {
      const limit = S.autoCollapseThreshold;
      if (!limit || S.tabs.length < limit) return;
      let changed = false;
      for (const id of new Set(S.tabs.map(tab => tab.groupId).filter(Boolean))) {
        if (S.collapsed.has(id) || S.userExpanded.has(id)) continue;
        if (S.tabs.some(tab => tab.groupId === id && (tab.active || helpFor(tab)))) continue;
        S.collapsed.add(id);
        S.autoCollapsed.add(id);
        changed = true;
      }
      if (changed) saveCollapsed();
    }
    const scheduleRender = root.WaymarkPace.paced(() => render(false));
    const helpFor = tab => S.helps.find(help => (help.status === 'pending' || help.status === 'claimed') && (help.tabId === tab.id || (help.tabId == null && help.taskId && help.taskId === tab.taskId))) || S.challenges.get(tab.id);
    const isWorking = tab => {
      const work = S.working.get(tab.id);
      return Boolean(work && (work.acting || work.takenOver));
    };

    /* ---------- render ---------- */
    function favHtml(tab, client) {
      const fav = tab.error ? `<span class="glyph err">${icon('alert')}</span>`
        : tab.loading ? '<span class="spinner"></span>'
        : tab.isHome ? '<span class="logo mini">W</span>'
        : tab.favicon ? `<img src="${esc(tab.favicon)}" alt="" draggable="false">`
        : `<span class="glyph">${icon('globe')}</span>`;
      return `<span class="fav">${fav}${client ? `<i class="cdot" style="--c:${C.color(client)}" title="${esc(C.label(client))}"></i>` : ''}</span>`;
    }
    function tabTip(tab, client = clientOf(tab), group = tab.groupId ? groupInfo(tab.groupId) : null, help = helpFor(tab)) {
      const who = client ? (group?.name ? t("{0} 的任务“{1}”", [C.label(client), group.name]) : t("由 {0} 打开", [C.label(client)])) : t("你打开的标签");
      return [tab.title, tab.url, who, tab.profile ? t("账号：{0}", [tab.profileLabel || tab.profile]) : '', tab.error ? t("页面打开失败") : '', help ? t("需要你：{0}", [help.reason]) : ''].filter(Boolean).join('\n');
    }
    function tabHtml(tab) {
      const client = clientOf(tab);
      const group = tab.groupId ? groupInfo(tab.groupId) : null;
      const help = helpFor(tab);
      const classes = ['tab', tab.active && 'active', client && 'agent', tab.error && 'err', group && 'in-group', group?.ended && 'ended', help && 'needs', isWorking(tab) && 'working', tab.id === S.hotId && 'hot', tab.profile && 'in-profile'].filter(Boolean).join(' ');
      const tip = tabTip(tab, client, group, help);
      const color = group ? group.color : client ? C.color(client) : '';
      return `<div class="${classes}" role="tab" aria-selected="${Boolean(tab.active)}" draggable="true" data-id="${tab.id}" title="${esc(tip)}" style="${color ? `--g:${color};` : ''}${tab.profile ? `--profile:${esc(tab.profileColor || '#868e96')}` : ''}">
        ${favHtml(tab, client)}<span class="title">${esc(tab.title)}</span>
        <button class="x" data-close="${tab.id}" tabindex="-1" aria-label="${th("关闭标签页 (Ctrl+W)")}">${icon('close')}</button>${group ? '<i class="gline"></i>' : ''}</div>`;
    }
    function chipHtml(group, collapsed) {
      const status = group.task ? { working: t("进行中"), waiting_human: t("等你处理"), done: t("已完成"), idle: t("闲置结束"), stopped: t("已停止"), failed: t("失败") }[group.task.status] || '' : '';
      const needs = S.tabs.some(tab => tab.groupId === group.id && helpFor(tab));
      const tip = [group.label, status, (Number(group.count) === 1 ? t("1 个标签") : t("{0} 个标签", [group.count])), collapsed ? t("点击展开") : t("点击折叠")].filter(Boolean).join(' · ');
      return `<button class="gchip${collapsed ? ' collapsed' : ''}${group.ended ? ' ended' : ''}${needs ? ' needs' : ''}" data-group="${esc(group.id)}" style="--g:${group.color}" title="${esc(tip)}" aria-expanded="${!collapsed}">
        <span class="gmono" translate="no">${esc(C.meta(group.client.kind).mono)}</span>${group.name ? `<span class="gname">${esc(group.name)}</span>` : ''}${collapsed ? `<span class="gcount">${group.count}</span>` : ''}</button>`;
    }
    function render(always = true) {
      // A tab that becomes active inside a collapsed group opens the group (as Chrome does).
      const active = S.tabs.find(tab => tab.active);
      if (active?.groupId && S.collapsed.has(active.groupId) && active.id !== S.lastActive) { S.collapsed.delete(active.groupId); saveCollapsed(); }
      const html = [`<div class="tabs-spacer" id="tabs-lead" aria-hidden="true" style="width:${S.lead}px"></div>`];
      let previous = null;
      for (const tab of S.tabs) {
        const key = groupKey(tab);
        if (key && key !== previous) html.push(chipHtml(groupInfo(key), S.collapsed.has(key)));
        previous = key;
        if (key && S.collapsed.has(key)) continue;
        html.push(tabHtml(tab));
      }
      html.push('<div class="tabs-spacer" id="tabs-spacer" aria-hidden="true"></div>');
      const next = html.join('');
      if (always || next !== S.html) {
        S.html = next;
        box.innerHTML = next;
        box.querySelectorAll('.fav img').forEach(img => img.addEventListener('error', () => { img.replaceWith(Object.assign(document.createElement('span'), { className: 'glyph', innerHTML: icon('globe') })); }, { once: true }));
        layout();
      }
      renderAllButton();
      if (S.popOpen) renderPop();
    }

    /* ---------- geometry ---------- */
    function available() {
      const style = getComputedStyle(strip);
      const fixed = $('#brand').offsetWidth + newBtn.offsetWidth + 6 + allBtn.offsetWidth + 10 + MIN_FILL;
      return Math.max(MIN, strip.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - fixed);
    }
    const chipsWidth = () => [...box.querySelectorAll('.gchip')].reduce((sum, chip) => sum + chip.offsetWidth + 6, 0);
    function layout() {
      const tabs = box.querySelectorAll('.tab');
      const count = tabs.length;
      const avail = available();
      // Chips show the task name while tabs can keep a readable width; when space runs short they shrink to the
      // client's monogram (the full name stays in the tooltip and the "all tabs" list).
      if (!S.locked) {
        box.classList.remove('tight');
        if (chipsWidth() && (avail - chipsWidth()) / Math.max(1, count) < TIGHT) box.classList.add('tight');
      }
      const chips = chipsWidth();
      const width = S.locked && S.lockWidth ? S.lockWidth : Math.max(MIN, Math.min(IDEAL, Math.floor((avail - chips) / Math.max(1, count))));
      S.width = width;
      box.style.setProperty('--tab-w', width + 'px');
      box.classList.toggle('narrow', width < NARROW);
      const content = chips + count * width + S.lead;
      S.overflow = content > avail + 0.5;
      strip.classList.toggle('overflow', S.overflow);
      viewport.style.width = Math.max(0, S.overflow ? avail - SCROLL_BTNS : content) + 'px';
      // While the pointer is in the strip the content never gets shorter, so the scroll position cannot jump and the
      // next tab's close button lands where the last one was.
      let spacer = 0;
      if (S.locked) { spacer = Math.max(0, S.lockContent - content); S.lockContent = Math.max(S.lockContent, content); }
      $('#tabs-spacer').style.width = spacer + 'px';
      const activeEl = box.querySelector('.tab.active');
      const activeId = activeEl ? Number(activeEl.dataset.id) : null;
      if (activeEl && (activeId !== S.lastActive || (!S.locked && count !== S.lastCount))) reveal(activeEl, S.locked ? 'hidden' : 'partial');
      S.lastActive = activeId;
      S.lastCount = count;
      applyAnchor();
      scrollState();
      markHot();
    }
    /** Scrolls a tab into view: "partial" when any of it is cut off, "hidden" only when none of it shows. */
    function reveal(el, mode = 'partial', smooth = false) {
      if (!S.overflow) { if (!S.locked) viewport.scrollLeft = 0; return; }
      const fade = 28;
      const left = el.offsetLeft, right = left + el.offsetWidth;
      const viewLeft = viewport.scrollLeft, viewRight = viewLeft + viewport.clientWidth;
      if (mode === 'hidden' && right > viewLeft + fade && left < viewRight - fade) return;
      let target = null;
      if (left < viewLeft + fade) target = left - fade;
      else if (right > viewRight - fade) target = right - viewport.clientWidth + fade;
      if (target !== null) viewport.scrollTo({ left: Math.max(0, target), behavior: smooth ? 'smooth' : 'auto' });
    }
    function scrollState() {
      const max = viewport.scrollWidth - viewport.clientWidth;
      const atStart = viewport.scrollLeft <= 1, atEnd = viewport.scrollLeft >= max - 1;
      leftBtn.disabled = !S.overflow || atStart;
      rightBtn.disabled = !S.overflow || atEnd;
      viewport.classList.toggle('fade-l', S.overflow && !atStart);
      viewport.classList.toggle('fade-r', S.overflow && !atEnd);
    }
    // The close button belongs to the tab under the pointer even before the browser re-runs :hover after a re-render.
    function markHot() {
      if (!S.pointer) return;
      const el = document.elementFromPoint(S.pointer.x, S.pointer.y)?.closest('.tab');
      const id = el ? Number(el.dataset.id) : null;
      if (id === S.hotId) { if (el && !el.classList.contains('hot')) el.classList.add('hot'); return; }
      box.querySelectorAll('.tab.hot').forEach(node => node.classList.remove('hot'));
      el?.classList.add('hot');
      S.hotId = id;
    }

    /* ---------- pointer: stable widths ---------- */
    function lock() {
      clearTimeout(S.unlockTimer);
      if (S.locked) return;
      S.locked = true;
      S.lockWidth = S.width;
      S.lockContent = chipsWidth() + box.querySelectorAll('.tab').length * S.width + S.lead;
    }
    function unlock() {
      clearTimeout(S.unlockTimer);
      S.unlockTimer = setTimeout(() => {
        S.locked = false; S.lockWidth = 0; S.lockContent = 0; S.pointer = null; S.hotId = null; S.anchor = null; S.lead = 0; $('#tabs-lead').style.width = '0px';
        box.querySelectorAll('.tab.hot').forEach(node => node.classList.remove('hot'));
        layout();
        const activeEl = box.querySelector('.tab.active');
        if (activeEl) reveal(activeEl, 'partial', true);
      }, UNLOCK_DELAY);
    }
    strip.addEventListener('pointerenter', lock);
    strip.addEventListener('pointerleave', unlock);
    strip.addEventListener('pointermove', event => { S.pointer = { x: event.clientX, y: event.clientY }; if (!S.locked) lock(); markHot(); });

    /* ---------- events ---------- */
    const idOf = el => Number(el.dataset.id);
    /**
     * Closing from the strip: remember where the closed tab was and which tab follows it. After the re-render that tab is
     * moved (by scrolling) onto the same spot, so a group chip that slides in cannot take the place of the next close
     * button. Only while the pointer is in the strip; leaving it re-balances everything.
     */
    function closeFromStrip(id) {
      const el = box.querySelector(`.tab[data-id="${id}"]`);
      if (el) {
        const tabs = [...box.querySelectorAll('.tab')];
        const next = tabs[tabs.indexOf(el) + 1];
        S.anchor = next ? { closed: id, next: idOf(next), left: el.getBoundingClientRect().left } : null;
      }
      lock();
      shell.close(id);
    }
    function applyAnchor() {
      const anchor = S.anchor;
      if (!anchor || !S.locked || S.tabs.some(tab => tab.id === anchor.closed)) return;
      S.anchor = null;
      const el = box.querySelector(`.tab[data-id="${anchor.next}"]`);
      if (!el) return;
      const delta = el.getBoundingClientRect().left - anchor.left;
      if (Math.abs(delta) < 0.5) return;
      const spacer = $('#tabs-spacer');
      const need = viewport.scrollLeft + delta + viewport.clientWidth - (viewport.scrollWidth - spacer.offsetWidth);
      if (need > spacer.offsetWidth) { spacer.style.width = Math.ceil(need) + 'px'; S.lockContent = Math.max(S.lockContent, viewport.scrollWidth); }
      if (delta < 0 && viewport.scrollLeft < -delta) {
        // Something to the left got shorter (a group chip went away) and there is no room to scroll back: pad the start.
        S.lead += -delta - viewport.scrollLeft;
        $('#tabs-lead').style.width = S.lead + 'px';
        viewport.scrollLeft = 0;
        return;
      }
      viewport.scrollLeft += delta;
    }
    box.addEventListener('mousedown', event => {
      const tab = event.target.closest('.tab');
      if (!tab || event.target.closest('.x')) return;
      if (event.button === 1) { event.preventDefault(); closeFromStrip(idOf(tab)); }
      else if (event.button === 0) shell.activate(idOf(tab));
    });
    box.addEventListener('click', event => {
      const close = event.target.closest('[data-close]');
      if (close) { event.stopPropagation(); closeFromStrip(Number(close.dataset.close)); return; }
      const chip = event.target.closest('[data-group]');
      if (chip) toggleGroup(chip.dataset.group);
    });
    box.addEventListener('auxclick', event => { if (event.button === 1) event.preventDefault(); });
    box.addEventListener('contextmenu', event => {
      const tab = event.target.closest('.tab');
      if (tab) { event.preventDefault(); shell.tabMenu(idOf(tab)); }
    });
    box.addEventListener('dragstart', event => {
      const tab = event.target.closest('.tab');
      if (!tab) return;
      S.dragId = idOf(tab);
      tab.classList.add('dragging');
      event.dataTransfer.effectAllowed = 'move';
    });
    box.addEventListener('dragover', event => { if (S.dragId) event.preventDefault(); });
    box.addEventListener('drop', event => {
      event.preventDefault();
      if (!S.dragId) return;
      const chip = event.target.closest('.gchip');
      const target = event.target.closest('.tab');
      let before = null;
      if (chip) before = S.tabs.find(tab => tab.groupId === chip.dataset.group)?.id ?? null;
      else if (target) {
        const rect = target.getBoundingClientRect();
        const id = idOf(target);
        if (event.clientX < rect.left + rect.width / 2) before = id;
        else { const index = S.tabs.findIndex(tab => tab.id === id); before = S.tabs[index + 1]?.id ?? null; }
      }
      if (before !== S.dragId) shell.move(S.dragId, before);
    });
    box.addEventListener('dragend', () => { S.dragId = null; render(); });
    viewport.addEventListener('wheel', event => {
      if (!S.overflow) return;
      event.preventDefault();
      viewport.scrollLeft += Math.abs(event.deltaY) > Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
    }, { passive: false });
    viewport.addEventListener('scroll', () => { scrollState(); markHot(); }, { passive: true });
    leftBtn.addEventListener('click', () => viewport.scrollBy({ left: -Math.max(S.width * 3, viewport.clientWidth * 0.6), behavior: 'smooth' }));
    rightBtn.addEventListener('click', () => viewport.scrollBy({ left: Math.max(S.width * 3, viewport.clientWidth * 0.6), behavior: 'smooth' }));
    strip.addEventListener('dblclick', event => { if (event.target === strip || event.target.closest('.strip-fill') || event.target === box || event.target.id === 'tabs-spacer' || event.target === viewport) shell.newTab(); });
    window.addEventListener('resize', () => { S.locked = false; S.lockWidth = 0; layout(); });

    function toggleGroup(id) {
      if (S.collapsed.has(id)) { S.collapsed.delete(id); S.userExpanded.add(id); }
      else { S.userExpanded.delete(id); if (!collapseGroup(id)) return; }
      saveCollapsed();
      render();
    }
    /** Collapse one group; false when it holds every tab (nothing would stay selected). */
    function collapseGroup(id) {
      if (S.collapsed.has(id)) return false;
      // Collapsing the group of the active tab moves to the nearest tab outside it, so something stays selected.
      const active = S.tabs.find(tab => tab.active);
      if (active?.groupId === id) {
        const index = S.tabs.indexOf(active);
        const next = S.tabs.slice(index).find(tab => tab.groupId !== id) || S.tabs.slice(0, index).reverse().find(tab => tab.groupId !== id);
        if (!next) return false;
        shell.activate(next.id);
      }
      S.collapsed.add(id);
      return true;
    }
    function saveCollapsed() {
      const live = new Set(S.tabs.map(tab => tab.groupId).filter(Boolean));
      for (const id of [...S.collapsed]) if (!live.has(id) && S.tabs.length) S.collapsed.delete(id);
      store.set('collapsedGroups', [...S.collapsed]);
    }

    /* ---------- all tabs ---------- */
    const errorTabs = () => S.tabs.filter(tab => tab.error);
    function renderAllButton() {
      const errors = errorTabs().length;
      allBtn.innerHTML = `<span class="n">${S.tabs.length}</span>${errors ? `<span class="e" title="${th("{0} 个打开失败的标签", [errors])}">${errors}</span>` : ''}${icon('chevron')}`;
      allBtn.title = t("所有标签 (Ctrl+Shift+A)") + (errors ? ' · ' + t("{0} 个打开失败", [errors]) : '');
    }
    const pop = $('#tab-pop');
    let popQuery = '', popAccount = '', popTab = null, popIndex = 0;
    /** What each account with an open tab is called here; two with one label are told apart by their internal name. */
    function accountNames() {
      const labels = new Map(S.tabs.map(tab => [tab.profile || 'default', tab.profile ? tab.profileLabel || tab.profile : t("默认账号")])), all = [...labels.values()];
      return new Map([...labels].map(([name, label]) => [name, name !== label && all.indexOf(label) !== all.lastIndexOf(label) ? `${label} (${name})` : label]));
    }
    async function openPop() {
      if (S.popOpen) { closePop(); return; }
      S.popOpen = true;
      popQuery = popAccount = ''; popTab = null; popIndex = 0;
      allBtn.classList.add('on');
      await overlay(true);
      if (!S.popOpen) return; // closed again while the picture of the page was taken
      // The field stays the same element while the list is open: a new one would lose the word an input method composes.
      pop.innerHTML = `<div class="pop-search">${icon('search')}<input role="combobox" aria-expanded="true" aria-controls="pop-list" aria-autocomplete="list" placeholder="${th("搜索标签")}" aria-label="${th("搜索标签")}" spellcheck="false"><select aria-label="${th("哪个账号")}" hidden></select></div>
        <div class="pop-list" id="pop-list" role="listbox" aria-label="${th("所有标签")}"></div><div class="pop-foot"></div>`;
      pop.hidden = false;
      renderPop(true);
      pop.querySelector('input').focus();
    }
    function closePop() {
      if (!S.popOpen) return;
      S.popOpen = false;
      pop.hidden = true;
      allBtn.classList.remove('on');
      overlay(false);
    }
    function popSections(accounts, named) {
      const words = popQuery.toLowerCase().split(/\s+/).filter(Boolean);
      const match = tab => {
        const profile = tab.profile || 'default', text = `${tab.title} ${tab.url}${named ? ` ${accounts.get(profile)} ${profile}` : ''}`.toLowerCase();
        return (!popAccount || popAccount === profile) && words.every(word => text.includes(word));
      };
      const sections = [];
      const groups = [...new Set(S.tabs.map(tab => tab.groupId).filter(Boolean))];
      for (const id of groups) {
        const tabs = S.tabs.filter(tab => tab.groupId === id && match(tab));
        if (tabs.length) sections.push({ group: groupInfo(id), tabs });
      }
      const loose = S.tabs.filter(tab => !tab.groupId && match(tab));
      if (loose.length) sections.push({ group: null, tabs: loose });
      return sections;
    }
    /** Drawn while somebody types, scrolls or chooses in it and agents open and close tabs: only what is different (patch.js). */
    function renderPop(chosen = false) {
      if (!S.popOpen || pop.hidden) return;
      const accounts = accountNames(), named = S.accounts > 1 || S.tabs.some(tab => tab.profile), field = pop.querySelector('input'), choice = pop.querySelector('select');
      const choices = [['', t("所有账号")], ...[...accounts].sort(([a], [b]) => (b === 'default') - (a === 'default'))].map(([name, label]) => `<option value="${esc(name)}">${esc(label)}</option>`).join('');
      if (!accounts.has(popAccount)) popAccount = '';
      if (choice.drawn !== choices) choice.innerHTML = choice.drawn = choices;
      choice.hidden = accounts.size < 2;
      choice.value = popAccount;
      const sections = popSections(accounts, named), errors = errorTabs().length;
      const head = ({ group }) => group
        ? `<div class="ph" style="--g:${group.color}"><i class="sw"></i><b>${esc(group.label)}</b><span class="muted">${esc(group.task ? { working: t("进行中"), waiting_human: t("等你处理"), done: t("已完成"), idle: t("闲置结束"), stopped: t("已停止"), failed: t("失败") }[group.task.status] || '' : '')}</span><button class="link" data-pop-close-group="${esc(group.id)}">${th("关闭这组 {0} 个", [S.tabs.filter(tab => tab.groupId === group.id).length])}</button></div>`
        : `<div class="ph"><i class="sw plain"></i><b>${S.tabs.some(tab => !tab.groupId && tab.owner === 'agent') ? th("其他标签") : th("你打开的标签")}</b></div>`;
      const row = tab => `<div class="pi${tab.active ? ' active' : ''}${tab.error ? ' err' : ''}" id="pop-tab-${tab.id}" data-pop-tab="${tab.id}" role="option" title="${esc(tabTip(tab))}">${favHtml(tab, clientOf(tab))}
        <span class="pt"><b>${esc(tab.title)}</b><small>${esc(tab.error ? t("打开失败") + ' · ' : '')}${esc(C.host(tab.url) || tab.url)}</small></span>${named ? `<span class="pa ellipsis"${tab.profile ? ` style="--c:${esc(tab.profileColor || '#868e96')}"` : ''}>${esc(accounts.get(tab.profile || 'default'))}</span>` : ''}
        <button class="x" data-pop-close="${tab.id}" aria-label="${th("关闭标签页 (Ctrl+W)")}">${icon('close')}</button></div>`;
      const inside = pop.contains(document.activeElement);
      patch(pop.querySelector('.pop-list'), sections.length ? sections.flatMap(section => [{ key: 'group:' + (section.group?.id ?? ''), html: head(section) }, ...section.tabs.map(tab => ({ key: tab.id, html: row(tab) }))]) : [{ key: 'none', html: `<div class="pop-empty">${th("没有匹配的标签")}</div>` }]);
      patch(pop.querySelector('.pop-foot'), [{ key: 'all', html: `<span class="muted">${th("共 {0} 个标签", [S.tabs.length])}</span>` },
        errors ? { key: 'errors', html: `<button class="btn ghost danger" data-pop-close-errors>${icon('trash')}${th("关闭 {0} 个打开失败的标签", [errors])}</button>` } : { key: 'manage', html: `<button class="btn ghost" data-pop-manage>${icon('console')}${th("状态与整理")}</button>` }]);
      if (inside && !pop.contains(document.activeElement)) field.focus({ preventScroll: true }); // on a button of a tab that is gone
      // What was chosen stays chosen, wherever it stands now; when it is gone, what took its place is.
      const all = [...pop.querySelectorAll('.pi')], at = all.findIndex(node => Number(node.dataset.popTab) === popTab);
      popIndex = at >= 0 ? at : Math.max(0, Math.min(popIndex, all.length - 1));
      popTab = all[popIndex] ? Number(all[popIndex].dataset.popTab) : null;
      all.forEach((node, index) => { node.classList.toggle('sel', index === popIndex); node.setAttribute('aria-selected', String(index === popIndex)); });
      field.setAttribute('aria-activedescendant', all[popIndex]?.id ?? '');
      if (chosen) all[popIndex]?.scrollIntoView({ block: 'nearest' });
    }
    allBtn.addEventListener('click', openPop);
    // A press on a row or a heading leaves the keyboard with the field.
    pop.addEventListener('mousedown', event => { if (!event.target.closest('input,select,button')) event.preventDefault(); });
    pop.addEventListener('input', event => {
      if (event.target.localName === 'select') popAccount = event.target.value; else popQuery = event.target.value;
      popTab = null; popIndex = 0;
      renderPop(true);
    });
    pop.addEventListener('keydown', event => {
      // The arrows and Enter of an input method choose its words, those on a button or the account belong to that.
      if (event.isComposing || event.target.tagName !== 'INPUT') return;
      const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
      if (step) { popIndex = Math.max(0, popIndex + step); popTab = Number(pop.querySelectorAll('.pi')[popIndex]?.dataset.popTab ?? popTab); renderPop(true); event.preventDefault(); }
      else if (event.key === 'Enter' && popTab !== null) { shell.activate(popTab); closePop(); }
    });
    pop.addEventListener('click', event => {
      const closeOne = event.target.closest('[data-pop-close]');
      if (closeOne) { shell.close(Number(closeOne.dataset.popClose)); return; }
      const group = event.target.closest('[data-pop-close-group]');
      if (group) { closeMany(S.tabs.filter(tab => tab.groupId === group.dataset.popCloseGroup).map(tab => tab.id)); return; }
      if (event.target.closest('[data-pop-manage]')) { closePop(); openConsole('tabs'); return; }
      if (event.target.closest('[data-pop-close-errors]')) { closeMany(errorTabs().map(tab => tab.id)); return; }
      const row = event.target.closest('[data-pop-tab]');
      if (row) { shell.activate(Number(row.dataset.popTab)); closePop(); }
    });
    function closeMany(ids) {
      if (!ids.length) return;
      if (shell.closeTabs) shell.closeTabs(ids); else ids.forEach(id => shell.close(id));
      toast(t("已关闭 {0} 个标签", [ids.length]));
    }

    render(); // empty: the window may change its size, and the pointer leave the strip, before the first tabs come
    return {
      setTabs(tabs) {
        const shown = list => list.find(tab => tab.active)?.id;
        // The person switched tabs (agents never do): drawn at once, as is the first list.
        const switched = shown(tabs) !== shown(S.tabs);
        S.tabs = tabs;
        syncRemoteCollapsed();
        syncAutoCollapse();
        if (switched) scheduleRender.now(); else scheduleRender();
      },
      setMeta({ tasks, helps, challenges, working, showWorking, autoCollapseThreshold, accounts } = {}) {
        if (tasks) { S.tasks = tasks; syncRemoteCollapsed(); }
        if (helps) S.helps = helps;
        if (challenges) S.challenges = new Map(challenges.filter(job => job.tabId != null && ['human_required', 'human_takeover'].includes(job.status)).map(job => [job.tabId, { reason: job.detail }]));
        if (working) S.working = working;
        if (showWorking !== undefined) S.showWorking = showWorking;
        if (accounts !== undefined) S.accounts = accounts;
        if (typeof autoCollapseThreshold === 'number' && autoCollapseThreshold !== S.autoCollapseThreshold) {
          S.autoCollapseThreshold = autoCollapseThreshold;
          if (autoCollapseThreshold === 0) {
            for (const id of S.autoCollapsed) S.collapsed.delete(id);
            S.autoCollapsed.clear();
            saveCollapsed();
          } else {
            syncAutoCollapse();
          }
        }
        scheduleRender();
      },
      flushRender: () => scheduleRender.now(),
      clientOf, groupInfo, helpFor, openPop, closePop, isPopOpen: () => S.popOpen,
      relayout: layout,
      /** For tests and acceptance scripts. */
      debug: () => ({ width: S.width, overflow: S.overflow, locked: S.locked, scrollLeft: viewport.scrollLeft, scrollWidth: viewport.scrollWidth, clientWidth: viewport.clientWidth })
    };
  }
  root.WaymarkTabStrip = { create, IDEAL, MIN };
})(window);
