// Connecting a model to the assistant (docs/assistant.md): what the provider sent is pasted as it is, the server says what
// it is (POST /api/assistant/connections/recognise, on this computer), what is missing is asked for, and one press tries
// it and keeps it. Also the list of connections and the choice of a model. The page never has a key again after that.
// Each view is a list of items for patch.js; a field is an item of its own, so what is typed in it outlasts the others.
(function () {
  'use strict';

  const { t, th } = window.WaymarkI18n;
  const { esc } = window.AgentLabels;
  const C = window.WaymarkClients;
  const words = window.WaymarkAssistantWords;
  const ROOT = '/api/assistant/connections';
  /** Providers at first sight; the others are a press away. */
  const FEW = 5;
  /** So many letters at once are not typed: the keyboard of a phone puts in what was copied without calling it a paste. */
  const PASTED = 8;
  const item = (key, html) => ({ key, html });

  /** `drawn(next)` draws the panel anew, with the focus on what comes next; `chosen` hears of a connection that works now, `mended` of one that was changed. */
  window.WaymarkAssistantSetup = ({ api, ic, toast, failed, openMenu, drawn, chosen, mended, reload }) => {
    const blank = () => ({ said: '', found: [], waiting: [], pick: 0, ticket: '', asks: null, provider: '', busy: '', trouble: null, dumb: null, editing: null });
    let now = blank(), local = [], looked = 0, asked = 0, all = { providers: [], connections: [] };
    /** What a provider said of its models, by connection. The catalog has none: they change every few weeks. */
    const lists = new Map();

    const providerOf = id => all.providers.find(one => one.id === id);
    const sign = ({ name }) => `<span class="site-av as-sign" style="--c:${C.siteColor(name)}" aria-hidden="true" translate="no">${esc(String(name)[0] ?? '')}</span>`;
    const field = (name, label, { value = '', type = 'text', hint = '', placeholder = '' } = {}) => `<label class="rc-field"><span>${esc(label)}</span><input class="input" data-field="${name}" data-f="${name}" type="${type}" value="${esc(value)}" placeholder="${esc(placeholder)}" autocomplete="off" autocapitalize="off" spellcheck="false">${hint ? `<small class="muted">${esc(hint)}</small>` : ''}</label>`;
    /** What is under way keeps the focus: a button that is `disabled` loses it. */
    const button = (name, label, { cls = '', data = '', busy = false, of = '' } = {}) => `<button type="button" class="btn ${cls}" data-as="${name}" data-f="${esc(name + of)}"${data}${busy ? ' aria-disabled="true"' : ''}>${esc(label)}</button>`;
    const acts = (...buttons) => item('acts', `<div class="as-acts">${buttons.filter(Boolean).join('')}</div>`);

    // ---------------------------------------------------------------------------------------------- what was recognised
    const hostOf = url => { try { return new URL(url).host; } catch { return ''; } };
    const nameOf = one => one.name || providerOf(one.provider)?.name || hostOf(one.baseUrl);
    const sentence = one => [nameOf(one) || t('没写是哪家的'), hostOf(one.baseUrl), one.model && t('模型 {0}', [one.model]), one.keyEnd && t('密钥结尾是 {0}', [one.keyEnd])].filter(Boolean).join(t('，'));
    const MASKED = () => t('刚才复制到的是网页上遮住一半的密钥。回到那个页面，点密钥旁边的复制按钮，再粘贴一次。');
    const FIELDS = {
      key: one => field('key', t('密钥'), { type: 'password', hint: one.masked ? MASKED() : one.keyName ? t('刚才粘贴的内容只写了密钥放在 {0} 里，没有密钥本身。', [one.keyName]) : t('服务商也叫它 API Key。') }),
      baseUrl: one => field('baseUrl', t('地址'), { value: one.baseUrl ?? '', placeholder: 'https://…/v1', hint: t('服务商也叫它 Base URL 或接口地址。') }),
      model: one => field('model', t('模型的名字'), { value: one.model ?? '', hint: t('不知道就空着，会先用它最常用的那个。') })
    };
    function foundItems() {
      const one = now.found[now.pick], { reason } = now.trouble ?? {}, wanted = new Set(one.missing);
      // What the provider complains of can be mended where the complaint stands.
      if (['WRONG_ADDRESS', 'ADDRESS', 'ADDRESS_NOT_SAFE'].includes(reason) || reason === 'NOT_REACHED' && !providerOf(one.provider)) wanted.add('baseUrl');
      if (['MODEL_GONE', 'NO_TOOLS', 'MODEL_MISSING'].includes(reason)) wanted.add('model');
      if (reason === 'KEY_MISSING') wanted.add('key');
      // A key that was refused is most often one that was not copied whole.
      const again = reason === 'KEY_REFUSED', busy = now.busy === 'test';
      return [
        now.found.length > 1 ? item('several', `<fieldset class="rc-group"><legend>${th('里面有几个，用哪个？')}</legend>${now.found.map((each, index) => `<label class="rc-check"><input type="radio" name="as-pick" data-as="pick" data-f="pick${index}" value="${index}"${index === now.pick ? ' checked' : ''}> ${esc(sentence(each))}</label>`).join('')}</fieldset>`)
          : item('found', `<p class="as-found${now.trouble ? ' plain' : ''}">${ic(now.trouble ? 'key' : 'check')}<b translate="no">${esc(sentence(one))}</b></p>`),
        ...Object.keys(FIELDS).filter(name => wanted.has(name)).map(name => item(`${name}:${now.pick}`, FIELDS[name](one))),
        item(`more:${now.pick}`, `<details class="rc-more"><summary>${th('细节')}</summary>${['baseUrl', 'model'].filter(name => !wanted.has(name)).map(name => FIELDS[name](one)).join('')}${field('name', t('给它起个名字'), { value: nameOf(one) })}</details>`),
        ...troubleItems(nameOf(one)),
        acts(!again && button('paste-again', t('换一个'), { cls: 'ghost' }), reason === 'NOT_REACHED' && button('keep', t('先存着')),
          button('connect', busy ? t('正在试一句话…') : now.trouble ? t('再试一次') : t('接上'), { cls: again ? '' : 'primary', busy }), again && button('paste-again', t('重新粘贴密钥'), { cls: 'primary' }))
      ];
    }
    function troubleItems(who) {
      if (!now.trouble) return [];
      const { reason, message, refused: why, helps = [] } = now.trouble, open = helps.find(help => help.do === 'open');
      return [item('trouble', `<div class="as-trouble" role="alert"><p>${esc(why ?? words.trouble(reason, who, message))}</p>${message ? `<small translate="no">${esc(message)}</small>` : ''}${open && /^https:\/\//.test(open.href) ? `<div class="as-acts"><a class="btn sm" href="${esc(open.href)}" target="_blank" rel="noopener noreferrer">${esc(words.help(open, who))}</a></div>` : ''}</div>`)];
    }

    // ---------------------------------------------------------------------------------------------- the first page
    const pasteItems = () => [
      item('paste', `<div class="rc-source as-paste"><textarea class="input" data-as="paste" data-f="paste" rows="4" enterkeyhint="go" spellcheck="false" autocapitalize="off" aria-label="${th('服务商给你的东西')}" placeholder="${th('把服务商给你的东西粘贴到这里：密钥、地址、配置、命令，或者截图里的文字')}"></textarea></div>`),
      item('said', `<p class="as-said-of ${now.busy ? 'rc-now' : now.said ? 'pz-fail' : 'muted'}" role="status">${esc(now.busy ? t('正在认…') : now.said || (now.provider ? t('在 {0} 新建一个密钥，复制回来粘贴到上面。', [providerOf(now.provider)?.name]) : t('只在这台电脑上认，不会发出去。')))}</p>`)
    ];
    function askItems() {
      const [{ keyEnd } = {}] = now.waiting, choice = ({ provider, name }) => button('provider', name, { data: ` data-id="${esc(provider)}"`, of: provider }), { between } = now.asks;
      return [item('asks', `<fieldset class="rc-group"><legend>${esc(keyEnd ? t('这个结尾是 {0} 的密钥，是哪家的？', [keyEnd]) : t('这个密钥是哪家的？'))}</legend><div class="as-choices">${between.slice(0, FEW + 1).map(choice).join('')}</div>
          ${between.length > FEW + 1 ? `<details class="rc-more"><summary>${esc(t('还有 {0} 家', [between.length - FEW - 1]))}</summary><div class="as-choices">${between.slice(FEW + 1).map(choice).join('')}</div></details>` : ''}</fieldset>`),
        acts(button('paste-again', t('重新粘贴密钥'), { cls: 'ghost' }), button('provider', t('都不是'), { data: ' data-id=""' }))];
    }
    const localItems = () => local.map(({ provider, name, models = [] }) => item('local:' + provider, `<div class="as-local"><span class="txt"><b>${esc(t('这台电脑上有 {0}', [name]))}</b><small>${models.length ? th('不要密钥，说的话也不离开这台电脑。') : th('它还没有下载模型。')}</small></span>${models.length ? `<select class="select" data-local="${esc(provider)}" aria-label="${th('模型')}">${models.map(({ id }) => `<option>${esc(id)}</option>`).join('')}</select>${button('local', t('用它'), { data: ` data-id="${esc(provider)}"` })}` : ''}</div>`));
    const providerHtml = one => `<li>${sign(one)}<b translate="no">${esc(one.name)}</b><a class="btn sm" href="${esc(one.keyPage)}" target="_blank" rel="noopener noreferrer" data-as="key-page" data-id="${esc(one.id)}">${th('去拿密钥')} ${ic('external')}</a></li>`;
    function providerItems() {
      const listed = all.providers.filter(one => one.key !== false && /^https:\/\//.test(one.keyPage ?? ''));
      if (!listed.length) return [];
      return [item('none-yet', `<h3>${th('还没有密钥？')}</h3>`), item('how', `<p class="muted">${th('挑一家，注册后新建一个密钥，复制回来粘贴到上面。用多少付多少，都由它们收。')}</p>`),
        item('providers', `<ul class="as-providers">${listed.slice(0, FEW).map(providerHtml).join('')}</ul>`),
        ...(listed.length > FEW ? [item('others', `<details class="rc-more"><summary>${esc(t('还有 {0} 家', [listed.length - FEW]))}</summary><ul class="as-providers">${listed.slice(FEW).map(providerHtml).join('')}</ul></details>`)] : [])];
    }
    /** `first`: nothing is connected yet. `waits`: what the person wrote and what goes on as soon as there is a model. */
    const connectItems = ({ first, waits }) => [
      ...(waits ? [item('waits', `<article class="as-mine"><p translate="no">${esc(waits)}</p></article>`), item('then', `<p class="muted">${th('接上模型就开始做。')}</p>`)] : []),
      item('title', `<h3>${first ? th('先接上一个模型') : th('再接一个模型')}</h3>`),
      ...(first ? [item('intro', `<p>${th('助手自己不会想，要借一个模型来想：DeepSeek、通义、Kimi、Claude、GPT 都行。接上以后，说一句话它就替你做。')}</p>`)] : []),
      ...(now.found.length ? foundItems() : now.asks ? askItems() : [...pasteItems(), ...localItems(), ...providerItems()]),
      item('private', `<p class="as-private">${ic('shield')}<span>${th('密钥加密存在这台电脑上，以后不再显示。你说的话和它读到的网页，会发给你选的这家服务商。')}</span></p>`)
    ];

    // ---------------------------------------------------------------------------------------------- the connections and their models
    const modelsItem = (models, connection, current) => item('models', `<div class="as-models" role="listbox" aria-label="${th('模型')}">${models.map(({ id, tools, context }) => `<button type="button" role="option" class="fd-row" data-as="model" data-f="${esc('model:' + id)}" data-id="${esc(connection)}" data-model="${esc(id)}" aria-selected="${id === current}"><span class="fd-name" translate="no">${esc(id)}</span><span class="fd-hint">${tools === false ? th('只会聊天') : context ? esc(t('能记 {0} 千字', [Math.round(context / 1000)])) : ''}</span></button>`).join('')}</div>`);
    /** Connected, and it can only talk: said at once, and not when the first thing is to be done. */
    function dumbItems() {
      const { model, models, connection } = now.dumb;
      return [item('title', `<h3>${th('接上了，但这个模型只会聊天')}</h3>`), item('intro', `<p>${esc(t('{0} 不会使用工具，所以不能打开网页，也不能替你设定时。换一个：', [model]))}</p>`), ...(models.length ? [modelsItem(models, connection)] : []),
        acts(!models.length && button('other-model', t('换一个模型…'), { cls: 'primary', data: ` data-id="${esc(connection)}"` }), button('talk-only', t('就用它聊天'), { cls: 'ghost' }))];
    }
    let picking = { id: '', q: '', busy: false };
    function pickItems() {
      const one = all.connections.find(({ id }) => id === picking.id);
      if (!one) return [];
      const current = all.current?.connection === one.id ? all.current.model : one.model, listed = lists.get(one.id) ?? [], models = !current || listed.some(({ id }) => id === current) ? listed : [{ id: current }, ...listed], q = picking.q.toLowerCase(), found = models.filter(({ id }) => id.toLowerCase().includes(q));
      return [item('title', `<h3>${esc(t('{0} 的模型', [one.name]))}</h3>`),
        item('search', `<label class="search">${ic('search')}<input class="input" type="search" data-as="model-search" data-f="model-search" autocomplete="off" spellcheck="false" placeholder="${th('找一个，或者写它的名字')}" aria-label="${th('找一个，或者写它的名字')}"></label>`),
        modelsItem(found, one.id, current),
        ...(picking.busy ? [item('asking', `<p class="muted" role="status">${th('正在问它有哪些模型…')}</p>`)] : []),
        ...(picking.q && !found.some(({ id }) => id === picking.q) ? [acts(button('model', t('用“{0}”', [picking.q]), { data: ` data-id="${esc(one.id)}" data-model="${esc(picking.q)}"` }))] : []), ...troubleItems(one.name)];
    }
    function connectionItems() {
      const one = now.editing && all.connections.find(({ id }) => id === now.editing), busy = now.busy === 'test';
      if (one) return [item('title', `<h3 translate="no">${esc(one.name)}</h3>`), item('name', field('name', t('名字'), { value: one.name })), item('baseUrl', field('baseUrl', t('地址'), { value: one.baseUrl })), item('model', field('model', t('模型的名字'), { value: one.model })),
        item('key', field('key', t('换一个密钥'), { type: 'password', placeholder: one.keyEnd ? t('现在这个的结尾是 {0}，不换就空着', [one.keyEnd]) : '' })),
        ...troubleItems(one.name), acts(button('edit-back', t('取消')), button('save-connection', busy ? t('正在试一句话…') : t('保存并试一下'), { cls: 'primary', busy }))];
      return [item('connections', `<ul class="as-connections">${all.connections.map(each => `<li>${sign(each)}<span class="txt"><b translate="no">${esc(each.name)}</b><small translate="no">${esc([each.model, each.keyEnd && `…${each.keyEnd}`].filter(Boolean).join(' · '))}</small></span>${all.current?.connection === each.id ? `<span class="pz-badge on">${th('正在用')}</span>` : button('use', t('用它'), { cls: 'sm', data: ` data-id="${esc(each.id)}"`, of: each.id })}
        <button type="button" class="icon-btn" data-as="connection-menu" data-f="${esc('menu:' + each.id)}" data-id="${esc(each.id)}" aria-haspopup="menu" aria-label="${th('更多操作：{0}', [each.name])}">${ic('more')}</button></li>`).join('')}</ul>`), acts(button('add-connection', t('再接一个模型')))];
    }

    // ---------------------------------------------------------------------------------------------- what happens
    const typed = page => Object.fromEntries([...page.querySelectorAll('[data-field]')].map(input => [input.dataset.field, input.value.trim()]).filter(([, value]) => value));
    async function recognise(text) {
      if (!text.trim()) return;
      const mine = ++asked, { provider } = now;
      now = { ...blank(), provider, busy: 'read' };
      drawn();
      try {
        const { ticket, found = [], asks } = await api.post(ROOT + '/recognise', { text });
        if (mine !== asked) return;
        // Whose key it is cannot always be told. Somebody who was just sent to a provider for one brings the key of that one.
        const [one] = found, lost = found.length === 1 && !one.baseUrl && one.provider === 'other', between = asks?.about === 'provider' ? asks.between : lost ? all.providers.filter(({ key }) => key !== false).map(({ id, name }) => ({ provider: id, name })) : [];
        now = { ...now, busy: '', ticket, waiting: found };
        if (lost && one.masked) now.said = MASKED();
        else if (between.length && between.some(each => each.provider === provider)) settle(provider);
        else if (between.length) now.asks = { between };
        else if (found.length) now.found = found;
        else now.said = t('这里面没认出密钥，也没认出地址。密钥通常是一长串字母和数字，很多以 sk- 开头。');
      } catch (error) { if (mine !== asked) return; now = { ...now, busy: '', said: error.message }; }
      drawn(true);
    }
    /** The one thing that could not be told is said: whose key it is. */
    function settle(id) {
      const own = providerOf(id), [one] = now.waiting, { missing = [] } = one;
      now = { ...now, asks: null, found: [{ ...one, provider: own?.id ?? '', name: own?.name ?? '', baseUrl: own?.baseUrl ?? one.baseUrl, missing: own ? missing.filter(what => what !== 'baseUrl') : [...new Set([...missing, 'baseUrl'])] }] };
    }
    /** Tries it and keeps it. What the test says stands where the person is. */
    async function connect(page, { untested = false } = {}) {
      const one = now.found[now.pick], given = Object.fromEntries(Object.entries(typed(page)).filter(([name, value]) => value !== (name === 'name' ? nameOf(one) : one[name] ?? '')));
      now = { ...now, busy: 'test', trouble: null };
      drawn();
      try { await kept(await api.post(ROOT, { ticket: now.ticket, pick: one.pick ?? now.pick, ...(one.provider && one.provider !== 'other' ? { provider: one.provider } : {}), ...given, ...(untested ? { untested: true } : {}) })); }
      catch (error) { refused(error); }
    }
    async function kept({ connection, test }) {
      if (test?.models?.length) lists.set(connection.id, test.models);
      await reload();
      if (test?.tools === false) { now = { ...blank(), dumb: { connection: connection.id, model: test.model ?? connection.model, models: (test.models ?? []).filter(({ tools }) => tools !== false) } }; drawn(true); return; }
      now = blank();
      toast(t('接上了：{0}', [connection.name]));
      chosen(connection);
    }
    function refused(error) {
      const test = error.data?.test;
      if (error.reason === 'EXPIRED') { now = { ...blank(), provider: now.provider, said: words.refused(error) }; drawn(true); return; }
      now = { ...now, busy: '', trouble: test ? { reason: test.reason, message: test.message, helps: test.helps } : { reason: error.reason ?? '', refused: words.refused(error) } };
      drawn(true);
    }

    const ACTS = {
      'paste-again': () => { now = { ...blank(), provider: now.provider }; drawn(true); },
      provider: el => { settle(el.dataset.id); drawn(true); },
      pick: el => { now.pick = Number(el.value); now.trouble = null; drawn(); },
      connect: (el, page) => connect(page), keep: (el, page) => connect(page, { untested: true }),
      'key-page': el => { now = { ...now, provider: el.dataset.id, said: '' }; setTimeout(drawn); },
      async local(el, page) {
        const one = local.find(({ provider }) => provider === el.dataset.id), model = page.querySelector(`[data-local="${CSS.escape(one.provider)}"]`).value;
        el.setAttribute('aria-disabled', 'true');
        try { await kept(await api.post(ROOT, { provider: one.provider, baseUrl: one.baseUrl, model })); } catch (error) { el.removeAttribute('aria-disabled'); const { test } = error.data ?? {}; failed(test ? { message: words.trouble(test.reason, one.name, test.message) } : error); }
      },
      'talk-only': () => { const { connection } = now.dumb; now = blank(); chosen(all.connections.find(({ id }) => id === connection)); }, 'other-model': el => pick(el.dataset.id),
      async model(el) { await api.post('/api/assistant/current', { connection: el.dataset.id, model: el.dataset.model }); await reload(); now = blank(); toast(t('换成了 {0}', [el.dataset.model])); chosen(all.connections.find(({ id }) => id === el.dataset.id), el.dataset.model); },
      async use(el) { const one = all.connections.find(({ id }) => id === el.dataset.id); await api.post('/api/assistant/current', { connection: one.id, model: one.model }); await reload(); toast(t('换成了 {0}', [one.name])); chosen(one, one.model); },
      'edit-back': () => { now = blank(); drawn(true); },
      async 'save-connection'(el, page) {
        const id = now.editing, given = typed(page), before = all.connections.find(one => one.id === id);
        now = { ...now, busy: 'test', trouble: null }; drawn();
        try {
          const { test, connection } = await api.post(ROOT, { ...given, id });
          lists.set(id, test.models);
          await reload();
          now = blank(); toast(t('已保存'));
          if (!mended(connection, before)) drawn(true);
        } catch (error) { refused(error); }
      },
      'connection-menu'(el) {
        const one = all.connections.find(({ id }) => id === el.dataset.id);
        openMenu(el, [{ label: t('换一个模型'), icon: 'sliders', run: () => pick(one.id) }, { label: t('修改…'), icon: 'edit', run: () => { now = { ...blank(), editing: one.id }; drawn(true); } },
          { label: t('移除'), icon: 'trash', danger: true, run: () => remove(one).catch(failed) }]);
      }
    };
    async function remove(one) {
      await api.del(`${ROOT}/${encodeURIComponent(one.id)}`);
      await reload(); drawn();
      toast(t('已移除“{0}”', [one.name]), { label: t('撤销'), run: async () => { try { await api.post(`${ROOT}/${encodeURIComponent(one.id)}/restore`, {}); await reload(); drawn(); } catch (error) { failed(error); } } });
    }
    let show;
    /** The models of a connection. Which there are the provider is asked, once for as long as this page is open. */
    async function pick(id) {
      const mine = picking = { id, q: '', busy: !lists.has(id) };
      now = blank();
      show('models');
      if (!mine.busy) return;
      let trouble = null;
      try { const { models } = await api.post(ROOT + '/test', { id, listOnly: true }); lists.set(id, models); } catch (error) { trouble = { reason: error.reason, message: error.message }; }
      if (mine !== picking) return;
      mine.busy = false; now.trouble = trouble;
      drawn();
    }
    function take(area) { const text = area.value; area.value = ''; void recognise(text); }

    return {
      /** `view`: connect, models or connections. */
      items(view, state) { all = state.all; return view === 'models' ? pickItems() : view === 'connections' ? connectionItems() : now.dumb ? dumbItems() : connectItems(state); },
      heard(state) { all = state; },
      /** How the panel is told to show another view. */
      set show(to) { show = to; },
      pick, reset() { asked++; now = blank(); },
      edit(id) { now = { ...blank(), editing: id }; },
      acts: ACTS, take,
      input(el, { data, inputType }) {
        if (el.dataset.as === 'model-search') { picking.q = el.value.trim(); drawn(); }
        else if (el.dataset.as === 'paste' && (/^insertFrom(?:Paste|Drop)/.test(inputType) || data?.length >= PASTED)) take(el);
      },
      paste(event) {
        const { clipboardData } = event;
        if (event.target.dataset.as !== 'paste' || clipboardData.getData('text/plain') || ![...clipboardData.items].some(({ type }) => type.startsWith('image/'))) return;
        event.preventDefault();
        now.said = t('图片认不了。先把图里的文字提取出来：微信、手机相册里长按图片就有。');
        drawn();
      },
      /** Models that run on this computer are found without being asked for. */
      async look() { if (Date.now() - looked < 5000) return; looked = Date.now(); try { local = (await api.get('/api/assistant/local')).found ?? []; } catch { return; } if (local.length) drawn(); }
    };
  };
})();
