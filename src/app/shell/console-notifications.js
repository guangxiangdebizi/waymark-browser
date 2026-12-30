// "Reach me elsewhere" in the settings: the chats and phones Waymark sends a message to when it needs somebody (#111).
(function () {
  'use strict';

  const { t, th } = window.WaymarkI18n;
  const { esc } = window.AgentLabels;
  const EVENTS = {
    human_help: [() => t('AI 停下来等我'), () => t('登录、人机验证或确认，附上接管链接')],
    schedule_failed: [() => t('定时任务没有成功'), () => t('同一个任务连续失败只说一次')],
    circuit_open: [() => t('网络出口或自动化被暂停'), () => t('代理断了，或网站开始拦截')],
    interrupted: [() => t('Waymark 中断过'), () => t('电脑重启或意外退出后，说明停了多久、漏了哪些定时任务')],
    schedule_done: [() => t('定时任务完成'), () => t('每次成功都说一声')]
  };
  const TYPES = { feishu: () => t('飞书 / Lark'), dingtalk: () => t('钉钉'), wecom: () => t('企业微信'), generic: () => t('通用 Webhook') };
  /** A name in the language of the person where there is one; the rest are brands. */
  const typeName = item => TYPES[item.type]?.() || item.label;
  const failureOf = last => last?.code === 'PRIVATE_ADDRESS' ? t('这个地址指向这台电脑或内网。移除后重新添加，并勾上“这是我自己电脑或内网里的服务器”。') : last?.error || last?.code || '?';
  const reasonOf = error => error.code === 'SECRET_STORE_UNAVAILABLE' ? t('这台电脑的加密存储现在不能用，所以没有保存。先在这台电脑上登录系统，再重启 Waymark；没有人登录的电脑，可以把 WAYMARK_KEY_BACKEND 设成 file。') : error.message;

  function lastHtml({ last }) {
    if (!last) return `<span>${th('还没发过')}</span>`;
    const at = window.WaymarkI18n.at(last.at);
    return last.ok ? `<span class="ok">${esc(t('上次发送成功 · {0}', [at]))}</span>` : `<span class="bad">${esc(t('上次没有发出去：{0}', [failureOf(last)]))}</span>`;
  }

  function channelHtml(channel, ic) {
    return `<div class="nt-row" data-channel="${esc(channel.name)}"><div class="nt-who"><b>${esc(channel.name)}</b><span translate="no">${esc([typeName(channel), channel.server].join(' · '))}</span>${lastHtml(channel)}</div>
      <button class="btn sm" data-nt="test">${th('测试')}</button><button class="icon-btn" data-nt="remove" aria-label="${esc(t('移除 {0}', [channel.name]))}">${ic('trash')}</button></div>`;
  }

  /** The chats and phones there are. */
  const channels = (state, ic) => `<h3 class="set">${th('发到手机或群聊')}</h3><div class="card group" id="notify-channels">
      <div class="setting"><div class="txt"><b>${th('人不在电脑前也能知道')}</b><p>${th('支持飞书、钉钉、企业微信、Slack、Discord、Bark 和通用 Webhook。只发任务名、账号、网站和原因，不发页面内容；采集里打开“有发现就发消息给我”的，会把发现也发过去。')}</p></div>
        <button class="btn${state.channels.length ? '' : ' primary'}" data-nt="add"${state.channels.length >= state.limit ? ' disabled' : ''}>${ic('plus')}${th('添加')}</button></div>
      ${state.channels.map(channel => channelHtml(channel, ic)).join('')}</div>`;
  /** What they are told. */
  const events = state => `<div class="card group"><fieldset class="nt-events"><legend>${th('什么时候发')}</legend>${state.allEvents.map(event => {
    const [name, hint] = EVENTS[event] || [() => event, () => ''];
    return `<label><input type="checkbox" data-nt-event="${esc(event)}"${state.events.includes(event) ? ' checked' : ''}><span><b>${esc(name())}</b><small>${esc(hint())}</small></span></label>`;
  }).join('')}</fieldset></div>`;

  function askChannel(ctx, state) {
    const done = ctx.dialog({ title: t('发到手机或群聊'), body: `<form class="nw-form" id="nt-add" autocomplete="off"><p>${th('在群里添加“自定义机器人”，把它给的 Webhook 地址粘贴到这里。Bark 粘贴 App 里的推送地址。地址会加密保存在这台电脑上。')}</p>
      <input class="input" id="nt-url" inputmode="url" spellcheck="false" autocapitalize="off" aria-label="${th('Webhook 地址')}" placeholder="https://…">
      <p class="nt-kind" id="nt-kind" aria-live="polite"></p>
      <div id="nt-own" hidden><div class="prof-field"><label for="nt-type">${th('消息格式')}</label><select id="nt-type">${state.types.map(type => `<option value="${esc(type.id)}"${type.id === 'generic' ? ' selected' : ''}>${esc(typeName({ type: type.id, label: type.label }))}</option>`).join('')}</select></div>
        <label class="nt-check"><input type="checkbox" id="nt-private"><span>${th('这是我自己电脑或内网里的服务器')}</span></label></div>
      <div class="prof-field" id="nt-sign" hidden><label for="nt-secret">${th('签名密钥（机器人开了“加签”才填）')}</label><input class="input" id="nt-secret" type="password" autocomplete="off"></div>
      <div class="prof-field"><label for="nt-name">${th('名称（可不填）')}</label><input class="input" id="nt-name" maxlength="40" placeholder="${th('例如：运营群')}"></div>
      <p class="nw-err" id="nt-err" role="alert" hidden></p></form>`, actions: [{ label: t('取消'), value: undefined }, { label: t('添加并发一条测试'), submit: 'nt-add', primary: true }] });
    const form = document.querySelector('#layer #nt-add'), field = id => form.querySelector('#nt-' + id);
    field('url').focus();
    const signs = () => { field('sign').hidden = !state.types.find(item => item.id === field('type').value)?.signs; };
    field('type').addEventListener('change', signs);
    field('url').addEventListener('input', () => {
      let host = '';
      try { host = new URL(field('url').value.trim()).hostname; } catch { /* still typing */ }
      const type = state.types.find(item => item.hosts.includes(host));
      field('kind').textContent = type ? t('识别为：{0}', [typeName({ type: type.id, label: type.label })]) : '';
      // A server nobody knows speaks the format its owner says, and may be one of the own network.
      const own = Boolean(host && !type);
      if (field('own').hidden !== !own || type) field('type').value = type?.id || 'generic';
      field('own').hidden = !own;
      if (host) signs(); else field('sign').hidden = true;
    });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const url = field('url').value.trim(), secret = field('sign').hidden ? '' : field('secret').value.trim(), name = field('name').value.trim();
      if (!url) return;
      if (/^http:/i.test(url) && !field('own').hidden && !field('private').checked) { field('err').textContent = t('地址要以 https 开头。如果是自己电脑或内网里的服务器，请勾上上面那一项。'); field('err').hidden = false; return; }
      form.classList.add('nw-busy');
      try {
        const known = new Set(state.channels.map(channel => channel.name));
        const next = await ctx.api.post('/api/notifications', { action: 'add', url, ...(field('own').hidden ? {} : { type: field('type').value, ...(field('private').checked ? { allowPrivateHosts: true } : {}) }), ...(secret ? { secret } : {}), ...(name ? { name } : {}) });
        ctx.closeLayer(next.channels.find(channel => !known.has(channel.name))?.name);
      } catch (error) { form.classList.remove('nw-busy'); field('err').textContent = reasonOf(error); field('err').hidden = false; }
    });
    return done.then(({ value }) => value);
  }

  async function test(ctx, name) {
    const { channels: [result] } = await ctx.api.post('/api/notifications/test', { channel: name });
    ctx.toast(result?.ok ? t('测试消息已发到 {0}', [name]) : t('{0} 没有收到：{1}', [name, failureOf(result)]));
  }

  /** What a press on one of the buttons does. `ctx.reload` asks again and paints. */
  async function act(ctx, button, state) {
    const name = button.closest('[data-channel]')?.dataset.channel;
    button.disabled = true;
    try {
      if (button.dataset.nt === 'add') {
        const added = await askChannel(ctx, state);
        if (!added) return;
        await ctx.reload();
        await test(ctx, added);
      } else if (button.dataset.nt === 'test') await test(ctx, name);
      else {
        const { value } = await ctx.dialog({ title: t('移除 {0}？', [name]), body: `<p>${th('以后不再往这里发消息。要再用时，重新粘贴地址就行。')}</p>`, actions: [{ label: t('取消'), value: false }, { label: t('移除'), value: true, danger: true }] });
        if (value !== true) return;
        await ctx.api.post('/api/notifications', { action: 'remove', name });
      }
      await ctx.reload();
    } catch (error) { ctx.failed(error); } finally { button.disabled = false; }
  }

  window.WaymarkNotifications = { channels, events, act };
})();
