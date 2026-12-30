// The assistant (docs/assistant.md): a conversation beside whatever page is open, whose AI works this Waymark by its own
// tools. All of it is on the server (/api/assistant); this file holds the place at the right, follows the conversation
// that is on screen, and sends what the person writes or decides. Closing it stops nothing. What a part looks like stands
// in console-assistant-parts.js, connecting a model in console-assistant-setup.js.
(function () {
  'use strict';

  const { t, th } = window.WaymarkI18n;
  const { esc } = window.AgentLabels;
  const { ago } = window.WaymarkList;
  const { patch } = window.WaymarkPatch;
  const Parts = window.WaymarkAssistantParts, words = window.WaymarkAssistantWords;
  const ROOT = '/api/assistant', enc = encodeURIComponent;
  const WIDTH = { usual: 420, least: 340, most: 760 };
  /** The server answers after so many seconds at the latest, and is asked again. */
  const WAIT_S = 25;
  /** A conversation from so long ago is not gone on with by itself: the panel opens with a new one. */
  const STALE_MS = 60 * 60_000;
  /** So many conversations, and nobody needs an example or to be told what this is. */
  const LEARNT = 3;
  /** So long a question that has just come takes no answer: a press that began before was not meant for it (console-confirm.js). */
  const READ_MS = 600;
  /** Steps of these tools change what a page beside the conversation shows. */
  const CHANGES = { schedules: 'schedules', automations: 'automations', plugins: 'automations', profiles: 'network', network: 'network', tabs: 'tabs', navigate: 'tabs', download: 'downloads', ui_config: '' };

  const store = area => ({
    get: name => { try { return area().getItem('waymark.assistant.' + name) || ''; } catch { return ''; } },
    set: (name, value) => { try { if (value) area().setItem('waymark.assistant.' + name, value); else area().removeItem('waymark.assistant.' + name); } catch { /* a private window */ } }
  });
  /** Of this browser, and of this tab: which conversation is open here and what is half written. */
  const kept = store(() => localStorage), here = store(() => sessionStorage);

  const dock = window.WaymarkDock, { px } = window.WaymarkRoom;
  /** Where the dock is the whole screen (src/web/dockCss.ts). */
  const PHONE = matchMedia(`(max-width: ${px('at-sheet') - 1}px)`), FINGER = matchMedia('(pointer: coarse)');

  window.WaymarkAssistant = ctx => {
    const { api, ic, toast, copy, dialog, openMenu, lightbox, showPage, showRun, page, changed } = ctx;
    const failed = error => ctx.failed({ message: words.refused(error) });
    /** GET /api/assistant. `null`: this Waymark has no assistant. */
    let all;
    let root, view = 'talk', before, marked = false;
    let talk = blank(), sending = false, offline = 0, refusal = '', leftOut = '', waits = '', list = { items: [], q: '', next: '' };
    const opened = new Set(), wholes = new Map(), pendings = new Map(), busy = new Set(), gone = new Set(), young = new Set(), made = new Map(), plans = { read: 0, items: [] }, spoken = new Set(), runs = new Map();
    let bell = () => undefined, following = 0, under_way = false, asked = '';
    function blank() { return { id: '', conversation: null, parts: new Map(), seq: 0, epoch: '', earlier: false, known: false, stale: true }; }

    const $ = selector => root?.querySelector(selector);
    // The dock is shared. Opening another panel must not start polling an unbuilt assistant.
    const isOpen = () => Boolean(root?.isConnected && !dock.root.hidden);
    // A draft may contain a pasted provider credential. Never persist its contents in web storage.
    const drafts = new Map();
    const seen = () => isOpen() && document.visibilityState === 'visible';
    const parts = () => [...talk.parts.values()];
    const at = (path = '') => `${ROOT}/conversations/${enc(talk.id)}${path}`;
    const live = state => state === 'working' || state === 'waiting';
    const working = () => talk.conversation?.state === 'working';
    const able = () => Boolean(all?.current);
    /** Whose trouble it is: the server names the provider by its id, and an address of one's own has none. */
    const whoOf = provider => (all.providers.find(({ id }) => id === provider) ?? all.connections.find(({ id }) => id === talk.conversation?.connection))?.name ?? '';
    /** What console-assistant-parts.js wants to know beside the parts. */
    const beside = { ic, opened, wholes, pendings, busy, gone, young, made, whoOf, pageNamed: ctx.pageNamed, get working() { return working(); }, get pause() { return working() ? talk.conversation.pause : undefined; } };
    /** There may be something newer than what is here: ask now, and not when the server or the clock says so. */
    const wake = () => { talk.stale = true; bell(); };

    // ---------------------------------------------------------------------------------------------- what the server knows
    async function look() {
      try {
        const answer = await api.get(ROOT);
        all = Array.isArray(answer?.connections) ? answer : null;
      } catch (error) { if (error.status === 404 || error.status === 403) all = null; else if (all === undefined) setTimeout(look, 5000); }
      setup.heard(all ?? { providers: [], connections: [] });
      changed();
      return all;
    }
    const setup = window.WaymarkAssistantSetup({ api, ic, toast, failed, openMenu, drawn: next => { paint(); if (next) onward(); }, reload: look, chosen, mended });
    setup.show = to => { view = to; paint(); };
    /** A model works, or another one was chosen: this conversation goes on with it, and what waited for it starts. */
    function chosen(connection, model) {
      view = 'talk';
      if (waits) { const text = waits; waits = ''; paint(); void begin(text); return; }
      if (talk.id) goOn({ connection: connection.id, model: model ?? connection.model }).catch(failed);
      paint();
      focus();
    }
    /** Whoever mends what stood in the way wants the answer it stood in the way of, and has nothing more to press. */
    async function goOn(change) {
      const last = parts().at(-1), waiting = talk.conversation?.state === 'trouble' && last?.kind === 'trouble' && last.helps?.some(help => ['model', 'edit', 'set-up'].includes(help.do));
      if (change) await api.patch(at(), change);
      if (waiting) await api.post(at('/again'), {});
      wake();
    }
    /** A connection was changed and works. `before`: as it was. */
    function mended(connection, before) {
      if (!talk.id || talk.conversation?.connection !== connection.id || talk.conversation.state !== 'trouble') return false;
      view = 'talk';
      goOn(connection.model !== before.model && talk.conversation.model === before.model ? { connection: connection.id, model: connection.model } : undefined).catch(failed);
      paint();
      focus();
      return true;
    }

    const pause = ms => new Promise(resolve => { const timer = setTimeout(resolve, ms); bell = () => { clearTimeout(timer); resolve(); }; });
    /** Asks for what is newer than what is here, for as long as this conversation is on screen. */
    async function follow() {
      const mine = ++following, own = talk;
      while (mine === following && own.id) {
        const going = own.known && live(own.conversation.state);
        // While nothing happens there is nothing to wait for: the stream of events says when that changes. It may be cut.
        if (!seen() || !going && !own.stale) { await pause(ctx.streaming() || !seen() ? 60_000 : 5000); own.stale = true; continue; }
        const stop = new AbortController();
        bell = () => stop.abort();
        own.stale = false;
        under_way = true;
        try {
          const answer = await api.get(`${at()}?after=${own.seq}${going ? `&wait=${WAIT_S}` : ''}`, { signal: stop.signal });
          if (mine !== following) return;
          offline = 0;
          // Waymark ended without a goodbye and counts from an earlier number: what is here is no beginning for what comes.
          if (own.epoch && answer.epoch !== own.epoch) { Object.assign(own, blank(), { id: own.id, conversation: own.conversation }); for (const cache of [wholes, made]) cache.clear(); continue; }
          own.epoch = answer.epoch;
          take(answer);
        } catch (error) {
          if (mine !== following) return;
          if (error.name === 'AbortError') continue;
          if (error.status === 404) { toast(t('这个对话已经不在了。')); show(''); return; }
          offline++;
          paint();
          await pause(Math.min(15_000, 500 * 2 ** offline));
          own.stale = true;
        } finally { under_way = false; }
      }
    }
    function take({ conversation, parts: fresh = [], seq, earlier }) {
      const first = !talk.known, was = talk.conversation?.state;
      talk.conversation = conversation;
      talk.seq = Math.max(talk.seq, seq ?? 0);
      if (earlier !== undefined) talk.earlier = earlier;
      talk.known = true;
      for (const part of fresh) {
        const old = talk.parts.get(part.id);
        talk.parts.set(part.id, part);
        if (!first && part.kind === 'asks' && part.what === 'script' && part.state !== old?.state) ctx.touched('automations');
        if (!first && part.kind === 'did' && part.state !== 'running' && old?.state !== part.state) touched(part);
        if (part.kind !== 'asks' || part.state !== 'open') continue;
        if (!old) { young.add(part.id); setTimeout(() => { young.delete(part.id); paint(); }, READ_MS); }
        if (part.what === 'confirm' && !pendings.has(part.request)) void gate();
      }
      if (first || fresh.length || was !== conversation.state) { paint(); if (!first) speak(fresh); }
      if (first) for (const part of fresh) spoken.add(part.id + part.state);
      const row = all?.conversations?.find(({ id }) => id === conversation.id);
      if (row && (row.state !== conversation.state || row.title !== conversation.title || row.unread)) { Object.assign(row, { state: conversation.state, title: conversation.title, unread: false }); changed(); }
    }
    /** What was done here is seen at once on the page beside it, and on the cards of it in the conversation. */
    function touched({ tool }) {
      if (!Object.hasOwn(CHANGES, tool)) return;
      afresh();
      ctx.touched(CHANGES[tool]);
    }
    /** The questions of the safety gate, with their reasons and the text that would go. */
    async function gate() {
      try { for (const item of (await api.get('/api/safety/pending')).pending ?? []) if (!pendings.has(item.requestId)) pendings.set(item.requestId, { ...item, proposed: item.draftPreview?.[0]?.text }); } catch { return; }
      paint();
    }

    // ---------------------------------------------------------------------------------------------- the frame
    function build() {
      dock.root.setAttribute('aria-label', t('助手'));
      root = Object.assign(document.createElement('div'), { className: 'as' });
      root.innerHTML = `<div class="as-grip" role="separator" aria-orientation="vertical" tabindex="0" aria-label="${th('助手的宽度')}" aria-valuemin="${WIDTH.least}" aria-valuemax="${WIDTH.most}"></div>
        <header class="as-head"></header><div class="as-body"><div class="as-log"></div></div><div class="as-body as-page" hidden></div>
        <div class="as-foot"><button type="button" class="as-down" data-as="down" hidden>${ic('fold')}${th('到最新')}</button><p class="as-alert" role="alert" hidden></p><div class="as-place"></div>
          <form class="as-write"><textarea rows="1" enterkeyhint="send" aria-label="${th('写给助手')}"></textarea><div class="as-under"></div></form></div><div class="sr" role="status" aria-live="polite"></div>`;
      dock.root.append(root);
      root.addEventListener('click', event => { press(event).catch(failed); });
      root.addEventListener('change', event => { const box = event.target.closest('[data-as=switch],[data-as=pick]'); if (box) Promise.resolve((ACTS[box.dataset.as] ?? setup.acts[box.dataset.as])(box)).catch(failed); });
      root.addEventListener('toggle', event => { const { part } = event.target.dataset ?? {}; if (part && event.target.open !== opened.has(part)) { if (event.target.open) opened.add(part); else opened.delete(part); paint(); } }, true);
      root.addEventListener('paste', event => setup.paste(event));
      root.addEventListener('input', event => { const { target } = event; if (target === $('.as-write textarea')) { grow(); refusal = ''; under(); } else if (target.dataset.as === 'list-search') void search(target.value); else if (target.id === 'cf-text') draftOf(target).text = target.value; else setup.input(target, event); });
      root.addEventListener('keydown', key);
      $('.as-write').addEventListener('submit', event => { event.preventDefault(); void send(); });
      $('.as-body').addEventListener('scroll', () => { if (view === 'talk') $('.as-down').hidden = stuck = atEnd(); }, { passive: true });
      // The keyboard of a phone and a width that is drawn change the room for what is read; the end of it stays in sight.
      const followEnd = new ResizeObserver(() => { if (stuck && view === 'talk') end(); });
      followEnd.observe($('.as-body'));
      followEnd.observe($('.as-log'));
      grip();
      addEventListener('resize', () => { if (isOpen()) fit(); });
    }
    /** As wide as somebody has drawn it, and narrower where only that leaves the page the room it needs. */
    function fit() {
      const want = Math.min(WIDTH.most, Math.max(WIDTH.least, Number(kept.get('width')) || WIDTH.usual));
      dock.open(want);
      if (dock.over) {
        dock.open(WIDTH.least);
        dock.open(dock.over ? want : Math.min(want, document.documentElement.clientWidth - px('nav') - px('at-hand')));
      }
      label();
    }
    /** On a phone it is the whole screen, and nothing behind it can be reached. */
    function label() {
      const whole = isOpen() && PHONE.matches;
      $('.as-grip').setAttribute('aria-valuenow', Math.round(dock.root.offsetWidth));
      if (whole) for (const [name, value] of [['role', 'dialog'], ['aria-modal', 'true'], ['aria-label', t('助手')]]) root.setAttribute(name, value);
      else for (const name of ['role', 'aria-modal', 'aria-label']) root.removeAttribute(name);
      for (const node of document.querySelectorAll('#nav,#main')) node.inert = whole;
    }
    /** Its width is drawn with the mouse, or with the arrow keys. */
    function grip() {
      const bar = $('.as-grip'), set = to => { kept.set('width', String(Math.round(Math.min(WIDTH.most, Math.max(WIDTH.least, to))))); fit(); };
      bar.addEventListener('pointerdown', event => {
        event.preventDefault();
        bar.setPointerCapture(event.pointerId);
        const { right, left } = dock.root.getBoundingClientRect(), off = event.clientX - left, move = ({ clientX }) => set(right - clientX + off), stop = () => { bar.removeEventListener('pointermove', move); document.documentElement.classList.remove('as-drawing'); };
        document.documentElement.classList.add('as-drawing');
        bar.addEventListener('pointermove', move);
        bar.addEventListener('lostpointercapture', stop, { once: true });
      });
      bar.addEventListener('dblclick', () => set(WIDTH.usual));
      bar.addEventListener('keydown', event => { const step = { ArrowLeft: 24, ArrowRight: -24 }[event.key]; if (step) { event.preventDefault(); set(dock.root.offsetWidth + step); } });
    }

    /** Whether the newest is in sight, and is to stay so while it grows. */
    let stuck = true;
    const body = () => $('.as-body'), atEnd = () => { const box = body(); return box.scrollHeight - box.scrollTop - box.clientHeight < 48; };
    const end = () => { const box = body(); stuck = true; box.scrollTop = box.scrollHeight; };
    function grow() { const field = $('.as-write textarea'); field.style.height = 'auto'; field.style.height = field.scrollHeight + 'px'; }

    const TITLES = { list: () => t('对话'), models: () => t('换一个模型'), connections: () => t('接上的模型') };
    function headItems() {
      const icon = (name, icon, label, more = '') => ({ key: name, html: `<button type="button" class="icon-btn" data-as="${name}" data-f="${name}"${more} title="${esc(label)}" aria-label="${esc(label)}">${ic(icon)}</button>` });
      const back = view !== 'talk' && (view !== 'connect' || able()), one = view === 'talk' && talk.id, title = view === 'talk' ? talk.conversation?.title || t('助手') : TITLES[view]?.() || t('助手');
      return [back ? icon('back', 'back', t('返回')) : all.conversations?.length && icon('list', 'steps', t('对话')), { key: 'title', html: `<h2${one ? ' translate="no"' : ''}>${esc(title)}</h2>` },
        one && icon('new', 'plus', t('新对话')), one && icon('more', 'more', t('更多操作'), ' aria-haspopup="menu"'), icon('close', 'x', t('关闭助手'))].filter(Boolean);
    }

    function paint() {
      if (!isOpen() || !all) return;
      if (view === 'talk' && !talk.id && !able()) view = 'connect';
      const talking = view === 'talk';
      patch($('.as-head'), headItems());
      body().hidden = !talking;
      $('.as-page').hidden = talking;
      if (!talking) patch($('.as-page'), view === 'list' ? listItems() : setup.items(view, { all, first: !all.connections.length, waits }));
      else {
        // What was typed there, a key perhaps, does not stay behind.
        $('.as-page').replaceChildren();
        const button = (key, label) => ({ key, html: `<p class="as-day"><button type="button" class="btn sm" data-as="${key}" data-f="${key}">${esc(label)}</button></p>` });
        patch($('.as-log'), !talk.id ? [{ key: 'start', html: startHtml() }] : [...(talk.earlier ? [button('earlier', t('更早的'))] : []), ...Parts.blocks(parts(), beside), ...(offline ? [{ key: 'offline', html: `<p class="as-note">${th('连不上 Waymark，正在再试…')}</p>` }] : [])]);
        for (const node of root.querySelectorAll('[data-thing]:not([data-read])')) void mount(node);
      }
      foot();
      tick();
      if (stuck && talking) end();
      $('.as-down').hidden = !talking || stuck;
      asks();
    }
    /** What is asked in this conversation need not be asked beside it as well (console-confirm.js). */
    function asks() {
      const now = isOpen() && view === 'talk' ? parts().filter(part => part.kind === 'asks' && part.state === 'open' && part.request).map(({ request }) => request).join() : '';
      if (now !== asked) { asked = now; ctx.asking(); }
    }
    function foot() {
      const place = placeHere(), said = place && leftOut !== page().route ? words.place(place) : undefined;
      $('.as-foot').hidden = view !== 'talk';
      patch($('.as-place'), said ? [{ key: 'place', html: `<span class="as-chip" title="${th('说“这个”，指的就是它')}">${ic(said.icon)}<span translate="no">${esc(said.text)}</span><button type="button" data-as="leave-out" data-f="leave-out" aria-label="${th('不要带上它')}">${ic('x')}</button></span>` }] : []);
      const alert = $('.as-alert');
      alert.hidden = !refusal; alert.textContent = refusal;
      $('.as-write textarea').placeholder = working() ? t('它在做事，你可以接着说') : talk.id ? t('接着说…') : t('说说你想做什么');
      under();
    }
    function under() {
      const text = $('.as-write textarea').value.trim(), run = working(), model = talk.conversation?.model ?? all.current?.model ?? '';
      patch($('.as-under'), [{ key: 'model', html: `<button type="button" class="as-model" data-as="model-menu" data-f="model" aria-haspopup="menu" aria-label="${th('模型')}: ${esc(model)}"><span translate="no">${esc(model || t('接一个模型'))}</span>${ic('fold')}</button>` },
        ...(run ? [{ key: 'stop', html: `<button type="button" class="btn sm" data-as="stop" data-f="stop">${ic('stop')}${th('停止')}</button>` }] : []),
        { key: 'send', html: `<button type="submit" class="btn primary as-send" data-f="send" aria-label="${th('发送')}" title="${th('发送')}"${!text || sending ? ' disabled' : ''}>${ic('up')}</button>` }]);
    }
    const placeHere = () => { const now = page(); return now.id ? now : undefined; };
    /** Counting down what has a time, and up what runs. */
    function tick() {
      if (!isOpen()) return;
      // A step of a second or two needs no clock.
      for (const node of root.querySelectorAll('[data-since]')) node.textContent = Date.now() - Date.parse(node.dataset.since) < 3000 ? '' : ctx.elapsed(node.dataset.since);
      for (const node of root.querySelectorAll('[data-until]')) { const left = Math.max(0, Math.ceil((Date.parse(node.dataset.until) - Date.now()) / 1000)); node.textContent = node.classList.contains('cf-time') ? t('{0} 秒后自动拒绝', [left]) : left ? t('还有 {0} 秒', [left]) : ''; }
    }
    setInterval(tick, 1000);
    function speak(fresh) {
      for (const part of fresh) {
        const said = Parts.spoken(part, beside), key = part.id + part.state;
        if (said && !spoken.has(key)) { spoken.add(key); $('[role=status].sr').textContent = said.slice(0, 1200); }
      }
    }

    // ---------------------------------------------------------------------------------------------- before the first word
    /** Sentences that fit what this Waymark has, the most useful one first. `fits` looks at the facts of GET /api/assistant. */
    const EXAMPLES = [
      [({ failing }) => failing > 0, () => t('昨天没跑成的定时任务，帮我看看是为什么，能修就修好')],
      [() => true, () => t('每天早上 8 点看看几家竞品的价格，变了就告诉我')],
      [({ accounts }) => accounts > 1, () => t('看看哪些账号已经掉登录了')],
      [() => true, () => t('看看微博、抖音和 B 站热榜上今天有什么，整理成一张表')],
      [({ schedules }) => schedules > 0, () => t('我的定时任务最近跑得怎么样，有什么要我注意的？')],
      [() => true, () => t('打开一个网页，把上面的表格存成 Excel')]
    ];
    const examples = () => EXAMPLES.filter(([fits]) => fits(all.facts ?? {})).slice(0, 3).map(([, text]) => text());
    const row = (name, data, text, more = '') => `<button type="button" class="as-start-row" data-as="${name}" data-f="${esc(name + data)}"${data}><span>${esc(text)}</span>${more}${ic('arrow')}</button>`;
    function sinceHtml({ since } = {}) {
      if (!since?.runs) return '';
      return `<p class="as-since">${ic('calendar')}<span>${esc(since.failed ? t('你不在的时候：定时任务跑了 {0} 次，{1} 次没成', [since.runs, since.failed]) : t('你不在的时候：定时任务跑了 {0} 次，都成了', [since.runs]))}</span> <a href="#/schedules${since.failed ? '?show=failed' : ''}">${th('去看看')}</a></p>`;
    }
    function startHtml() {
      const last = all.conversations ?? [], learnt = last.length >= LEARNT;
      return `<div class="as-start">${sinceHtml(all.facts)}${learnt ? '' : `<p>${th('说一句你想要的就行。它会自己打开网页、读内容、写脚本、设定时；要发布、付款、删除或运行新脚本时，先停下来问你。')}</p>`}
        ${learnt ? `<h3>${th('最近的对话')}</h3><div class="as-start-rows">${last.slice(0, 4).map(one => row('open', ` data-id="${esc(one.id)}"`, one.title, stateHtml(one))).join('')}</div>`
          : `<h3>${th('比如')}</h3><div class="as-start-rows">${examples().map(text => row('example', '', text)).join('')}</div>`}</div>`;
    }

    // ---------------------------------------------------------------------------------------------- the conversations there are
    const STATE = { working: ['working', () => t('进行中')], waiting: ['waiting_human', () => t('等你处理')], trouble: ['failed', () => t('没做完')] };
    const stateHtml = ({ state, updatedAt, unread }) => STATE[state] ? `<small class="wl-st ${STATE[state][0]}">${esc(STATE[state][1]())}</small>` : `<small>${unread ? `<i class="dot ok" title="${th('有新的')}"></i> ` : ''}${esc(ago(updatedAt))}</small>`;
    function listItems() {
      const { items, q, next } = list;
      return [{ key: 'list-search', html: `<label class="search">${ic('search')}<input class="input" type="search" data-as="list-search" data-f="list-search" autocomplete="off" spellcheck="false" placeholder="${th('搜标题和说过的话')}" aria-label="${th('搜标题和说过的话')}"></label>` },
        { key: 'rows', html: `<ul class="as-list">${items.map(one => `<li${one.id === talk.id ? ' class="on"' : ''}><button type="button" class="as-one" data-as="open" data-f="${esc(one.id)}" data-id="${esc(one.id)}"><span translate="no">${esc(one.title)}</span>${stateHtml(one)}</button><button type="button" class="icon-btn" data-as="one-menu" data-f="${esc('menu:' + one.id)}" data-id="${esc(one.id)}" aria-haspopup="menu" aria-label="${th('更多操作：{0}', [one.title])}">${ic('more')}</button></li>`).join('')}</ul>` },
        ...(items.length ? [] : [{ key: 'none', html: `<p class="muted">${q ? th('没有找到。') : th('还没有对话。')}</p>` }]), ...(next ? [{ key: 'older', html: `<div class="as-acts"><button type="button" class="btn sm" data-as="older" data-f="older">${th('更早的')}</button></div>` }] : [])];
    }
    /** The next letter ends the search for the ones before, here and in Waymark. */
    let searching;
    async function read({ more = false } = {}) {
      searching?.abort();
      const mine = searching = new AbortController(), { conversations = [], nextBefore = '' } = await api.get(`${ROOT}/conversations?${new URLSearchParams({ ...(list.q ? { q: list.q } : {}), ...(more ? { before: list.next } : {}) })}`, { signal: mine.signal }).catch(error => { if (mine !== searching) return {}; throw error; });
      if (mine !== searching) return;
      list = { ...list, items: more ? [...list.items, ...conversations] : conversations, next: nextBefore };
      if (!list.q && !more) all.conversations = conversations;
      paint();
    }
    async function search(q) { list.q = q; clearTimeout(search.timer); search.timer = setTimeout(() => read().catch(failed), q ? 200 : 0); }
    async function remove(id) {
      await api.del(`${ROOT}/conversations/${enc(id)}`);
      if (talk.id === id) show('');
      await Promise.all([look(), view === 'list' ? read() : undefined]);
      paint();
      toast(t('已删除对话'), { label: t('撤销'), run: () => { api.post(`${ROOT}/conversations/${enc(id)}/restore`, {}).then(async () => { await look(); if (view === 'list') await read(); else show(id); }).catch(failed); } });
    }
    async function rename(id, title) {
      const { value, box } = await dialog({ title: t('给对话改个名字'), body: `<label class="rc-field"><span>${th('名字')}</span><input class="input" id="as-title" maxlength="120" value="${esc(title)}"></label>`, actions: [{ label: t('取消') }, { label: t('保存'), value: true, primary: true }] });
      const next = box?.querySelector('#as-title').value.trim();
      if (!value || !next || next === title) return;
      await api.patch(`${ROOT}/conversations/${enc(id)}`, { title: next });
      if (talk.id === id && talk.conversation) talk.conversation.title = next;
      await look();
      if (view === 'list') await read(); else paint();
    }
    const menuOf = (id, title) => [{ label: t('改名字'), icon: 'edit', run: () => rename(id, title).catch(failed) },
      { label: t('存成文件'), icon: 'download', run: () => { location.href = `${ROOT}/conversations/${enc(id)}/export?format=md`; } }, { label: t('删除'), icon: 'trash', danger: true, run: () => remove(id).catch(failed) }];

    // ---------------------------------------------------------------------------------------------- one conversation
    /** Shows a conversation, or with none the beginning of a new one. */
    function show(id, { quiet = false, conversation = null } = {}) {
      following++;
      bell();
      const draft = $('.as-write textarea').value;
      if (draft) drafts.set(talk.id, draft); else drafts.delete(talk.id);
      talk = { ...blank(), id, conversation };
      for (const kept of [opened, wholes, made, young]) kept.clear();
      offline = 0; refusal = '';
      view = 'talk';
      here.set('id', id);
      const field = $('.as-write textarea');
      field.value = drafts.get(id) ?? '';
      grow();
      $('.as-log').replaceChildren();
      paint();
      if (id) void follow();
      if (!quiet) focus();
    }
    /** What the server has no room for in one answer: the parts before the first one that is here. */
    async function earlier() {
      const box = body(), high = box.scrollHeight, top = box.scrollTop, [first] = talk.parts.keys(), { id } = talk;
      const { parts: older = [], earlier: more = false } = await api.get(`${at()}?until=${enc(first)}`);
      if (id !== talk.id) return;
      talk.parts = new Map([...older.map(part => [part.id, part]), ...talk.parts]);
      talk.earlier = more;
      paint();
      // What was read stays where it was under the eye.
      box.scrollTop = top + box.scrollHeight - high;
    }

    /** With what the person looks at, so that "this schedule" is the one they mean. */
    const context = () => { const { route, kind, id, title } = page(); return leftOut === route ? { route: route.split('?')[0], kind } : { route, kind, ...(id ? { id: String(id), title } : {}) }; };
    async function begin(text) {
      if (sending) return;
      sending = true;
      under();
      try {
        const { conversation } = await api.post(`${ROOT}/conversations`, { text, place: context() });
        $('.as-write textarea').value = '';
        show(conversation.id, { quiet: true, conversation });
        void look();
      } catch (error) { refused(error, text); } finally { sending = false; under(); }
    }
    function refused(error, text) {
      if (error.reason === 'NO_CONNECTION' || error.code === 'NO_CONNECTION') { waits = text; view = 'connect'; paint(); return; }
      const field = $('.as-write textarea');
      if (!field.value) { field.value = text; grow(); }
      refusal = t('没有发出去：{0}', [words.refused(error)]);
      paint();
    }
    /** What looks like a key is not for the model: it is for connecting one. The server looks once more before anything is asked. */
    const KEYLIKE = /\b(?:sk|ak|rk|pk|gsk|xai|AIza)[-_A-Za-z0-9]{18,}\b|(?:api[_-]?key|auth[_-]?token|authorization)["']?\s*[:=]/i;
    async function isKey(text) {
      if (!KEYLIKE.test(text)) return false;
      const found = await api.post(`${ROOT}/connections/recognise`, { text }).catch(() => null);
      if (found && !found.found?.some(({ keyEnd }) => keyEnd) && !found.asks) return false;
      const { value } = await dialog({ title: t('这里面好像有一个密钥'), body: `<p>${th('发出去的话，模型和它的服务商都会看到它。要用它来接一个模型吗？')}</p>`, actions: [{ label: t('取消') }, { label: t('用它接模型'), value: 'connect', primary: true }] });
      if (value === 'connect') { const field = $('.as-write textarea'); field.value = ''; drafts.delete(talk.id); setup.reset(); view = 'connect'; paint(); setup.take({ value: text }); }
      return true;
    }
    async function send() {
      const field = $('.as-write textarea'), text = field.value.trim();
      if (!text || sending) return;
      refusal = '';
      if (await isKey(text)) return;
      if (!able()) { waits = text; field.value = ''; view = 'connect'; paint(); return; }
      if (!talk.id) { await begin(text); return; }
      sending = true;
      under();
      try {
        await api.post(at('/messages'), { text, place: context() });
        // Only now: what could not be sent stays in the field.
        if (field.value.trim() === text) { field.value = ''; drafts.delete(talk.id); grow(); }
        wake();
        end();
      } catch (error) { refused(error, text); } finally { sending = false; under(); }
    }
    /** The text of a question that would go out, as the person has changed it. It is kept with the question and outlasts a drawing. */
    const draftOf = box => pendings.get(talk.parts.get(box.closest('[data-part]').dataset.part).request).draftPreview[0];
    async function answer(el, decision, always) {
      const { part } = el.dataset, { proposed, draftPreview } = pendings.get(talk.parts.get(part).request) ?? {}, text = draftPreview?.[0]?.text;
      busy.add(part);
      paint();
      try { await api.post(at('/answer'), { part, decision, ...(always ? { always: true } : {}), ...(decision === 'allow' && text !== proposed ? { values: { text } } : {}) }); }
      catch (error) { if (error.status === 404 || error.status === 409) toast(t('这个确认已经结束了')); else failed(error); }
      busy.delete(part);
      wake();
      paint();
      // The buttons go with the question; whoever pressed them with the keyboard goes on writing.
      focus();
    }

    // ---------------------------------------------------------------------------------------------- things with a state of their own
    async function planList() { if (Date.now() - plans.read > 1500) { plans.read = Date.now(); plans.asked = api.get('/api/schedules').then(({ items }) => { plans.items = items ?? []; }, () => undefined); } await plans.asked; return plans.items; }
    async function mount(node) {
      const { thing, id } = node.dataset, fill = (...cards) => { patch(node, cards.filter(Boolean).map((html, index) => ({ key: index, html }))); if (stuck && view === 'talk') end(); };
      const later = busy => { if (busy) setTimeout(() => { if (node.isConnected && seen()) void mount(node); }, 1500); };
      const runOf = run => api.get(`/api/recipes/runs/${enc(run)}`).catch(() => null);
      node.dataset.read = '1';
      try {
        if (thing === 'schedule') { const plan = (await planList()).find(item => item.id === id); fill(Parts.scheduleHtml(plan, ic)); later(plan?.last?.status === 'running'); }
        else if (thing === 'run') { const run = await runOf(id); fill(Parts.runHtml(run, '', ic)); later(run?.status === 'running'); }
        else {
          const recipe = api.get(`/api/recipes/${enc(id)}`).catch(error => { if (error.status === 400 || error.status === 404) return null; throw error; });
          // With the run that was started here.
          const [found, items, run] = await Promise.all([recipe, planList(), runs.has(id) ? runOf(runs.get(id)) : undefined]);
          fill(Parts.automationHtml(found && window.WaymarkRecipeForm.inWords(found), items, ic), run && Parts.runHtml(run, '', ic));
          later(run?.status === 'running');
        }
      } catch { fill(Parts.goneHtml(t('暂时读不到它。'))); }
    }

    // ---------------------------------------------------------------------------------------------- what is pressed
    const callOf = el => talk.parts.get(el.closest('[data-part]').dataset.part);
    async function wholeOf(part) { if (part.whole !== false) return part; if (!wholes.has(part.id)) wholes.set(part.id, await api.get(at(`/parts/${enc(part.id)}`))); return { ...part, ...wholes.get(part.id) }; }
    const ACTS = {
      close: () => shut(), back: () => { setup.reset(); waits = ''; view = 'talk'; paint(); focus(); }, 'add-connection': () => { setup.reset(); view = 'connect'; paint(); void setup.look(); },
      new: () => show(''), open: el => show(el.dataset.id),
      list: () => { view = 'list'; list = { items: all.conversations ?? [], q: '', next: '' }; paint(); if (!FINGER.matches) $('[data-as=list-search]').focus(); return read(); }, older: () => read({ more: true }),
      more: el => { const { id, title, usage = {}, room } = talk.conversation; openMenu(el, menuOf(id, title), usageText(usage, room)); },
      'one-menu': el => { const one = list.items.find(({ id }) => id === el.dataset.id); openMenu(el, menuOf(one.id, one.title)); },
      example: el => begin(el.textContent.trim()), down: () => end(), earlier,
      async stop(el) { el.disabled = true; await api.post(at('/stop'), {}); wake(); },
      allow: el => answer(el, 'allow'), refuse: el => answer(el, 'refuse'), always: el => answer(el, 'allow', true),
      help: el => HELP[el.dataset.do]?.(), 'leave-out': () => { leftOut = page().route; foot(); focus(); },
      fold: el => { if (!opened.delete(el.dataset.id)) opened.add(el.dataset.id); paint(); },
      'model-menu': el => { const { usage = {}, room } = talk.conversation ?? {}; openMenu(el, modelItems(), usageText(usage, room), { left: true }); },
      page: el => showPage(Number(el.dataset.id)), go: el => { gone.add(el.dataset.part); paint(); return showPage(Number(el.dataset.id)); }, run: el => showRun(el.dataset.id), picture: el => lightbox(el.dataset.src),
      export: el => window.WaymarkExport(ctx, el, el.dataset.href),
      whole: async el => { await wholeOf(callOf(el)); paint(); },
      'copy-code': el => copy(el.closest('.as-code').querySelector('code').textContent), 'copy-table': el => copy([...el.closest('.as-table').querySelectorAll('tr')].map(line => [...line.cells].map(cell => cell.innerText.replace(/\s+/g, ' ').trim()).join('\t')).join('\n'), t('已复制，可以直接粘贴到 Excel')),
      'copy-mcp': async el => { const { tool, input } = await wholeOf(callOf(el)); await copy(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: input ?? {} } }, null, 2)); },
      'copy-curl': async el => { const { tool, input } = await wholeOf(callOf(el)); await copy(curlOf(tool, input)); },
      async mount(el) { if (await window.WaymarkMounted.addText(ctx.listContext(), { file: el.dataset.name || `${t('助手的脚本')}.${el.dataset.ending}`, content: el.closest('.as-code').querySelector('code').textContent })) ctx.touched('automations'); },
      async switch(el) { try { await api.post(`/api/schedules/${enc(el.dataset.id)}/enabled`, { enabled: el.checked }); toast(el.checked ? t('已恢复') : t('已暂停')); } catch (error) { el.checked = !el.checked; throw error; } plans.read = 0; ctx.touched('schedules'); await mount(el.closest('[data-thing]')); },
      async 'run-plan'(el) { el.disabled = true; await api.post(`/api/schedules/${enc(el.dataset.id)}/run`, {}); plans.read = 0; ctx.touched('schedules'); await mount(el.closest('[data-thing]')); },
      async 'run-automation'(el) { await about(el, 'run'); }, async 'plan-automation'(el) { await about(el, 'schedule'); },
      async 'edit-automation'(el) { if (await window.WaymarkMounted.edit(ctx.listContext(), el.dataset.id)) await again(el); }
    };
    const again = el => { plans.read = 0; ctx.touched('automations'); return mount(el.closest('[data-thing]')); };
    /** The form of an automation, as on its page; without anything to fill in it runs at once. */
    async function about(el, mode) {
      const recipe = window.WaymarkRecipeForm.inWords(await api.get(`/api/recipes/${enc(el.dataset.id)}`)), form = window.WaymarkRecipeForm;
      const made = mode === 'run' && !Object.keys(recipe.inputs.properties).length && !form.needsGrant(recipe.effects) ? (await api.post(`/api/recipes/${enc(recipe.id)}/run`, {})).run : await form.ask(ctx.listContext(), recipe, { mode, profiles: [] });
      if (typeof made === 'string') { runs.set(recipe.id, made); toast(t('开始运行了')); }
      if (made) await again(el);
    }
    /** For a shell; on Windows the one of Git. */
    function curlOf(tool, input) {
      const quoted = text => `'${text.replaceAll("'", `'\\''`)}'`;
      return `curl -s ${ctx.mcp()} -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d ${quoted(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: input ?? {} } }))}`;
    }
    const HELP = {
      again: async () => { try { await api.post(at('/again'), {}); } catch (error) { if (error.status !== 409) throw error; /* another window was first */ } wake(); }, model: () => ACTS['model-menu']($('.as-model')), new: () => anew(),
      edit: () => { setup.edit(talk.conversation?.connection ?? all.current?.connection); view = 'connections'; paint(); }, 'set-up': () => ACTS['add-connection']()
    };
    /** Too long, or refused: a new one that begins with what was wanted here. */
    const anew = () => { const first = parts().find(part => part.kind === 'said' && part.by === 'person'); show(''); const field = $('.as-write textarea'); if (!field.value && first) { field.value = first.text; grow(); under(); } focus(); };
    const number = value => value.toLocaleString(window.WaymarkI18n.locale);
    const usageText = ({ input = 0, output = 0, calls = 0, cost }, room) => calls ? [t('这个对话问了模型 {0} 次，读了 {1} token，写了 {2} token', [number(calls), number(input), number(output)]), cost && cost.amount !== undefined ? `${cost.currency ?? ''} ${cost.amount}`.trim() : '', room > 0.6 ? t('模型的记性用了 {0}%', [Math.round(room * 100)]) : ''].filter(Boolean).join(' · ') : '';
    function modelItems() {
      const current = talk.conversation?.connection ?? all.current?.connection;
      return [...all.connections.map(one => ({ label: `${one.name} · ${one.id === current ? talk.conversation?.model ?? all.current?.model ?? one.model : one.model}`, icon: one.id === current ? 'check' : null, current: one.id === current, run: () => { if (one.id !== current) setup.acts.use({ dataset: { id: one.id } }).catch(failed); } })),
        ...(current && all.connections.length ? [{ label: t('换一个模型…'), icon: 'sliders', run: () => setup.pick(current) }] : []), { label: t('再接一个模型…'), icon: 'plus', run: ACTS['add-connection'] },
        ...(all.connections.length ? [{ label: t('管理接上的模型…'), icon: 'gear', run: () => { setup.reset(); view = 'connections'; paint(); } }] : [])];
    }
    async function press(event) {
      const el = event.target.closest('[data-as]');
      if (!el || el.disabled || el.closest('[aria-disabled=true]') || el.matches('input,textarea,select')) return;
      const name = el.dataset.as;
      if (Object.hasOwn(ACTS, name)) await ACTS[name](el); else await setup.acts[name]?.(el, $('.as-page'));
    }
    // The whole screen is its own on a phone, also when nothing in it has the focus.
    document.addEventListener('keydown', event => { if (event.key === 'Escape' && document.activeElement === document.body && root?.getAttribute('aria-modal') && !root.closest('[inert]') && !document.querySelector('.menu')) key(event); });
    function key(event) {
      // A menu or a dialog has the focus while it is open, so this is meant for the panel.
      if (event.key === 'Escape' && !event.isComposing) {
        event.stopPropagation();
        if (view !== 'talk' && able()) ACTS.back(); else if (dock.over) shut();
        return;
      }
      // An input method takes Enter for itself while it puts a word together.
      if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
      if (event.target === $('.as-write textarea')) { event.preventDefault(); void send(); }
      else if (event.target.dataset.as === 'paste') { event.preventDefault(); setup.take(event.target); }
      else if (event.target.matches('[data-field]')) { event.preventDefault(); $('.as-page').querySelector('[data-as=connect],[data-as=save-connection]')?.click(); }
    }

    // ---------------------------------------------------------------------------------------------- open and shut
    /** After something was read or tried the keyboard is at what comes next: a field that is still empty, or the button. */
    function onward() {
      const page = $('.as-page'), next = [...page.querySelectorAll('[data-field]')].find(field => !field.value && !field.closest('details')) ?? page.querySelector('.btn.primary:not([aria-disabled]),.as-choices .btn') ?? page.querySelector('textarea');
      if (next && !(FINGER.matches && next.matches('input,textarea'))) next.focus();
    }
    function focus() { if (!FINGER.matches || waits) ($('.as-foot').hidden ? $('.as-page textarea,.as-page input') : $('.as-write textarea'))?.focus({ preventScroll: true }); }
    /** `text`: what to begin with. `id`: a conversation. `to`: another view of the panel, as the connections. */
    async function open({ text = '', id = '', to = '', restored = false } = {}) {
      if (!root) build();
      const was = isOpen();
      if (!was) before = document.activeElement;
      if (PHONE.matches && !history.state?.assistant) history.pushState({ assistant: true }, '');
      marked = Boolean(history.state?.assistant);
      fit();
      here.set('open', '1');
      ctx.opened(true);
      if (all === undefined) await look();
      if (!all) { shut(); return; }
      if (text) {
        if (await isKey(text)) return;
        if (able()) { view = 'talk'; show('', { quiet: true }); await begin(text); } else { waits = text; view = 'connect'; paint(); void setup.look(); focus(); }
        return;
      }
      if (id || to && able()) { if (id) show(id); else { setup.reset(); view = to; paint(); } return; }
      if (!was) {
        // The conversation of this tab, or the one that is still going on wherever it was begun.
        const last = here.get('id'), lately = all.conversations?.find(({ id, state, updatedAt }) => id === last || !last && (live(state) || Date.now() - Date.parse(updatedAt) < STALE_MS));
        if (talk.id && talk.id === last) { talk.stale = true; paint(); afresh(); void follow(); }
        else if (lately || restored && last) show(lately?.id ?? last, { quiet: true });
        else { paint(); if (view === 'connect') void setup.look(); }
      }
      if (!restored) focus();
    }
    /**
     * On a phone it is a screen like any other: the button that goes back leaves it, and comes back to it from a page that
     * was opened out of it.
     */
    addEventListener('popstate', () => { if (!history.state?.assistant) { if (marked) hide(); } else if (!isOpen()) void open({ restored: true }); });
    function shut() { const back = isOpen() && history.state?.assistant; hide(); if (back) history.back(); }
    function hide() {
      marked = false;
      if (!isOpen()) return;
      following++;
      bell();
      dock.close();
      label();
      here.set('open', '');
      ctx.opened(false);
      asks();
      if (before?.isConnected) before.focus({ preventScroll: true });
    }
    /** What has a state of its own may have changed while nobody looked. */
    const afresh = () => { plans.read = 0; for (const node of root.querySelectorAll('[data-thing]')) void mount(node); };
    document.addEventListener('visibilitychange', () => { if (seen()) { wake(); afresh(); } });
    /** Something changed in a conversation that is not on screen: the button and the list say so. */
    const soon = window.WaymarkPace(500, look);

    return {
      look, open, shut,
      get there() { return Boolean(all); },
      /** Ctrl+J: opens it, goes into it, and from inside away again. */
      toggle() { if (isOpen() && root.contains(document.activeElement)) shut(); else if (isOpen()) focus(); else void open(); },
      /** As it was before the page was loaded again. */
      async resume() { if (await look() && here.get('open')) await open({ restored: true }); },
      isOpen,
      /** Whether this question of the safety gate is asked in the conversation on screen, and need not be asked beside it. */
      asks: request => isOpen() && view === 'talk' && parts().some(part => part.kind === 'asks' && part.state === 'open' && part.request === request),
      /** What waits for the person, and whether something goes on: for the button in the menu. */
      get waiting() { return (all?.conversations ?? []).filter(({ state }) => state === 'waiting').length; },
      get working() { return (all?.conversations ?? []).some(({ state }) => state === 'working'); },
      get unread() { return (all?.conversations ?? []).some(({ unread, state }) => unread && !live(state)); },
      get examples() { return all ? examples() : []; },
      get first() { return Boolean(all) && !all.connections.length; },
      /** An event of the stream, or the stream is back. */
      heard(event) {
        // Whoever is waiting for the answer already hears of it there.
        if (!event?.id || event.id === talk.id && event.seq > talk.seq && !under_way) wake();
        const one = all?.conversations?.find(({ id }) => id === event?.id);
        if (!isOpen() && event?.state !== one?.state && (one?.state === 'waiting' || event?.state === 'waiting')) ctx.touched('automations');
        if (all !== undefined && (!one || one.state !== event.state)) soon();
      },
      /** The person went somewhere else in the console. */
      moved() { if (isOpen() && all && view === 'talk') foot(); }
    };
  };
})();
