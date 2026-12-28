// Capability plaza (#126): which provider does each step of the browser. A person installs, tries, activates, updates
// and rolls back providers; a provider that sends data off this computer says so before it is installed and is never
// made active by itself. The settings draw it (#239, console-settings.js): a card for each step with a choice where that
// step belongs, one line for all the others. Data: GET /api/plaza (src/web/plazaRoutes.ts).
(function () {
  'use strict';

  const { t, th } = window.WaymarkI18n;
  const { esc } = window.AgentLabels;

  /** [name, what it is about, how the ids of its providers begin where not with its own], the words as message keys. */
  const SLOTS = {
    pointer: ['鼠标轨迹', '点击 / 悬停 / 游走', 'action.pointer'], scroll: ['滚动', '滚多快、分几段', 'action.scroll'], keyboard: ['键盘输入', '打字节奏与纠错', 'action.keyboard'],
    pacing: ['操作节奏', 'AI 回得太快时补上人的反应时间', 'action.pacing'], idle: ['空闲行为', 'AI 思考时指针做什么'],
    clipboard: ['剪贴板', 'AI 复制粘贴走哪里', 'action.clipboard'], ocr: ['验证码识别', '本地优先，失败才交给 AI', 'challenge.ocr'],
    'discriminator.content': ['内容判别', 'AI 要输入的文字先过一遍'], 'discriminator.risk': ['风险判别', '看出限流、验证和封禁，停下写操作'],
    'policy.browser': ['浏览策略', '把目标拆成浏览步骤'], 'policy.safety': ['安全策略', '哪些操作要先问你'], 'policy.input': ['输入规则', '哪个网站用哪种输入方式'],
    'session.cadence': ['会话节奏', '什么时候休息、换节奏'], notifier: ['通知', '提醒发到哪里'], 'sync.storage': ['同步存储', '几台电脑共用的账号放在哪里']
  };

  /**
   * What ships with Waymark in the words of the person: [name, what it does, where its data goes]. The manifests of the
   * providers speak English; tests/i18n.test.ts refuses one that has no line here.
   */
  const PROVIDERS = {
    'action.pointer.bezier': ['内置贝塞尔轨迹', '沿弧线移动，快慢有变化'], 'action.pointer.minimum-jerk': ['最小抖动轨迹', '按人伸手的规律移动，会稍微过头再回来'],
    'action.pointer.windmouse': ['WindMouse 轨迹（Python）', '由一个 Python 进程画出轨迹，需要 Python 3'],
    'action.scroll.incremental': ['分段滚动', '一次滚一小段，不会滚过头'],
    'action.keyboard.human': ['拟人打字（默认）', '按人的速度一个个打，偶尔打错再改'], 'action.keyboard.burst': ['混合快打', '长文字成段输入，中间有停顿'],
    'action.keyboard.fast': ['快速输入', '每个键隔 8 毫秒，适合自己的网站'],
    'action.pacing.human': ['拟人节奏（默认）', 'AI 回得太快时，等够人反应的时间再动'], 'action.pacing.off': ['立即执行', '不等，想好就动手'],
    'action.pacing.fixed': ['固定反应时间', '看到页面后至少过 400 毫秒才动手'],
    'idle.adaptive': ['自适应（默认）', '看新内容，读一读，偶尔滚动'], 'idle.drift': ['只悬停不点击', '指针只在空白处慢慢移动'], 'idle.reader': ['逐行阅读', 'AI 思考时一行行跟着文字走，从不点击'],
    'action.clipboard.virtual': ['隔离（默认）', '只给 AI 用，不碰你电脑的剪贴板'], 'action.clipboard.system': ['系统全局', '和你共用电脑的剪贴板，只支持 Windows'],
    'challenge.ocr.ddddocr': ['本地 ddddocr', '在这台电脑上识别，图片不外传'],
    'discriminator.content.heuristic': ['内置规则', '检查空话、套话和跑题'],
    'discriminator.content.local-llm': ['用语言模型检查内容', '输入前让一个对话模型给文字打分', '把要输入的文字发给 WAYMARK_LOCAL_LLM_URL 指向的对话模型（默认 http://127.0.0.1:11434）。指向别的电脑时，文字会离开这台电脑。'],
    'discriminator.risk.heuristic': ['内置规则', '分清短信验证码、人机验证、限流和封禁'],
    'discriminator.risk.local-rules': ['风险规则', '用本机规则从网页看出限流、验证和封禁'],
    'policy.browser.declarative': ['按规则拆步骤', '常见操作直接做，拿不准才问模型'], 'policy.safety.structured': ['分级确认', '按后果分四级，收不回的最严'],
    'policy.input.structural': ['看网页决定', '本机网页快速操作，其他网站像人一样，登录和付款更慢'],
    'session.cadence.adaptive': ['自适应', '读多久看字数，遇到验证就放慢'], 'notifier.webhook': ['消息机器人', '需要你时发到飞书、钉钉、Slack 等；没设渠道就不发'],
    'sync.storage.folder': ['共用文件夹', '加密后放进一个几台电脑都看得到的文件夹：OneDrive、Syncthing、网络共享或 U 盘'],
    'sync.storage.webdav': ['WebDAV', '加密后放进 WebDAV 空间，例如 Nextcloud 或 NAS'], 'sync.storage.s3': ['S3', '加密后放进 S3 存储桶：Amazon S3、Cloudflare R2 或 MinIO']
  };
  const said = (id, part) => PROVIDERS[id]?.[part] && t(PROVIDERS[id][part]);
  /** A package that ships with Waymark speaks the person's language; one from somebody's folder says what its author wrote. */
  const ofPackage = (pkg, part, written) => (pkg.source !== 'folder' && said(pkg.provider, part)) || written;

  function permissionText(permission) {
    if (permission.startsWith('origin:')) return t('打开 {0}', [permission.slice(7)]);
    if (permission.startsWith('slot:')) return t('负责“{0}”', [SLOTS[permission.slice(5)] ? t(SLOTS[permission.slice(5)][0]) : permission.slice(5)]);
    return { read: t('读取网页'), write: t('在网页上操作（点击、填写、提交）'), upload: t('上传文件'), code: t('在 Waymark 里运行代码'), 'egress:remote': t('把数据发到这台电脑以外') }[permission] ?? permission;
  }
  const runtimeName = value => ({ node: 'Node.js', python: 'Python', 'external-process': t('外部进程') }[value] ?? value);
  const badge = (text, cls = '') => `<span class="pz-badge ${cls}">${esc(text)}</span>`;

  function packageRow(pkg, slot) {
    const installed = pkg.installed;
    const remote = pkg.dataEgress === 'remote';
    const state = pkg.active ? badge(t('正在使用'), 'on') : installed ? badge(t('已安装 v{0}', [installed.version])) : '';
    const buttons = !installed
      ? `<button class="btn sm primary" data-pz="install" data-id="${esc(pkg.id)}">${th('安装…')}</button>`
      : [`<button class="btn sm" data-pz="try" data-id="${esc(pkg.id)}">${th('试用')}</button>`,
        pkg.active ? '' : `<button class="btn sm primary" data-pz="activate" data-id="${esc(pkg.id)}">${th('启用')}</button>`,
        pkg.update ? `<button class="btn sm" data-pz="update" data-id="${esc(pkg.id)}">${th('更新到 v{0}…', [pkg.version])}</button>` : '',
        installed.previous ? `<button class="btn sm" data-pz="rollback" data-id="${esc(pkg.id)}">${th('回滚到 v{0}', [installed.previous])}</button>` : '',
        `<button class="btn sm ghost" data-pz="remove" data-id="${esc(pkg.id)}">${th('移除')}</button>`].join('');
    const failure = pkg.failures?.at(-1);
    return `<div class="pz-row" data-slot="${esc(slot)}">
      <div class="pz-main"><b>${esc(ofPackage(pkg, 0, pkg.name))} <small class="muted">v${esc(pkg.version)}</small></b>${state}
        <p>${esc(ofPackage(pkg, 1, pkg.description))}</p>
        <div class="pz-badges">${badge(runtimeName(pkg.runtime))}${remote ? badge(t('会发到别处'), 'warn') : badge(t('只在本机'), 'ok')}${pkg.source === 'folder' ? badge(t('本地文件夹')) : badge(t('内置示例'))}</div>
        ${remote ? `<p class="pz-egress" role="note">${esc(ofPackage(pkg, 2, pkg.egressNote) || t('它会把数据发到这台电脑以外。'))} ${th('装好后不会自动启用。')}</p>` : ''}
        ${failure ? `<p class="pz-fail" role="alert">${th('上次出错（{0}）：{1}', [failure.method, failure.message])}</p>` : ''}
        <p class="pz-try" data-try="${esc(pkg.id)}" role="status" hidden></p></div>
      <div class="pz-acts">${buttons}</div></div>`;
  }

  const nameOf = (id, data) => said(id, 0) ?? data.packages.find(pkg => pkg.provider === id)?.name ?? id;

  /** The card of one step: what does it now, and everything that could. */
  function slotCard(data) {
    const { slot } = data, [title, hint] = SLOTS[slot] ?? [slot, ''], plaza = new Set(data.packages.map(pkg => pkg.provider));
    const fallback = data.fallback ? `<p class="pz-fail" role="alert">${th('“{0}”出错了，这一步改用了内置提供器：{1}', [data.fallback.package, data.fallback.last.message])}</p>` : '';
    const own = data.providers.filter(provider => !plaza.has(provider.id)).map(provider => `<div class="pz-row"><div class="pz-main"><b title="${esc(provider.id)}">${esc(nameOf(provider.id, data))} <small class="muted">v${esc(provider.version)}</small></b>${provider.id === data.active ? badge(t('正在使用'), 'on') : ''}
        <p>${esc(said(provider.id, 1) ?? provider.description)}</p></div>
      <div class="pz-acts">${provider.id === data.active ? '' : `<button class="btn sm" data-pz="use" data-slot="${esc(slot)}" data-provider="${esc(provider.id)}">${th('启用')}</button>`}</div></div>`).join('');
    return `<details class="card pz-slot">
      <summary class="pz-head"><span class="pz-title"><b>${th(title)}</b><small class="muted">${th(hint)}</small></span><span class="pz-current">${th('正在使用：{0}', [nameOf(data.active, data)])}</span></summary>
      ${data.userOwned ? `<p class="muted pz-owned">${th('这一项只能由你在这里修改，AI 改不了。')}</p>` : ''}
      ${fallback}<div class="pz-list">${own}${data.packages.map(pkg => packageRow(pkg, slot)).join('')}</div></details>`;
  }

  /** A step with one way of doing it is nothing to choose: a line says what does it. */
  const alone = data => data.providers.length + data.packages.length === 1 && data.providers.length === 1 && !data.fallback;
  function aloneLine(data) {
    const [provider] = data.providers, [title, hint] = SLOTS[data.slot] ?? [data.slot, ''];
    return `<div class="pz-row"><div class="pz-main"><b>${th(title)}</b><p>${esc(said(provider.id, 1) ?? provider.description)}</p></div><span class="pz-current" title="${esc(provider.id)} · ${th(hint)}">${esc(nameOf(provider.id, data))}</span></div>`;
  }

  function pendingHtml(requests) {
    if (!requests.length) return '';
    return `<section class="card pz-requests"><h3>${th('AI 请你安装')}</h3>${requests.map(request => `<div class="pz-row">
      <div class="pz-main"><b>${esc(request.packageId)} <small class="muted">v${esc(request.version)}</small></b>
        <p>${th('{0} 提出，需要：', [request.requestedBy])}</p><ul class="pz-perms">${request.permissions.map(item => `<li>${esc(permissionText(item))}</li>`).join('')}</ul></div>
      <div class="pz-acts"><button class="btn sm primary" data-pz="approve" data-id="${esc(request.id)}">${th('批准并安装')}</button><button class="btn sm ghost" data-pz="decline" data-id="${esc(request.id)}">${th('拒绝')}</button></div></div>`).join('')}</section>`;
  }

  function installBody(pkg) {
    const { capability } = pkg.manifest, ships = { source: pkg.source?.kind, provider: capability?.provider };
    return `<p>${esc(ofPackage(ships, 1, pkg.manifest.description))}</p><p><b>${th('它会获得：')}</b></p><ul class="pz-perms">${pkg.permissions.map(item => `<li>${esc(permissionText(item))}</li>`).join('')}</ul>
      ${pkg.permissions.includes('code') ? `<p class="muted">${th('它会在 Waymark 里运行代码。只信任这份代码：哈希 {0}。代码一改就会停用，等你再次确认。', [pkg.hash.slice(0, 16)])}</p>` : ''}
      ${capability?.dataEgress === 'remote' ? `<p class="pz-egress">${esc(ofPackage(ships, 2, capability.egressNote) || t('它会把数据发到这台电脑以外。'))} ${th('装好后不会自动启用。')}</p>` : ''}`;
  }

  function diffBody(diff) {
    const list = items => `<ul class="pz-perms">${items.map(item => `<li>${esc(item)}</li>`).join('')}</ul>`;
    return `<p>${th('从 v{0} 到 v{1}', [diff.from, diff.to])}</p>
      ${diff.addedPermissions.length ? `<p><b>${th('新要的权限：')}</b></p>${list(diff.addedPermissions.map(permissionText))}` : ''}
      ${diff.removedPermissions.length ? `<p><b>${th('不再需要的权限：')}</b></p>${list(diff.removedPermissions.map(permissionText))}` : ''}
      ${diff.changed.length ? `<p><b>${th('改动的设置：')}</b></p>${list(diff.changed)}` : ''}
      ${diff.files.length ? `<p><b>${th('改动的文件：')}</b></p>${list(diff.files)}` : ''}
      ${diff.codeChanged ? `<p class="muted">${th('代码变了：更新就是信任新的代码，哈希 {0}。', [diff.hash.to.slice(0, 16)])}</p>` : ''}`;
  }

  /** What a press on `button` does. Tells whether the page has to ask again. */
  async function act(ctx, data, button) {
    const { api, dialog, toast } = ctx, { pz: action, id } = button.dataset, path = '/api/plaza/packages/' + encodeURIComponent(id || '');
    const offered = data.packages.find(item => item.manifest.id === id), slotOf = offered && data.slots.find(item => item.packages.some(pkg => pkg.id === id));
    const name = offered && (slotOf ? ofPackage(slotOf.packages.find(pkg => pkg.id === id), 0, offered.manifest.name) : offered.manifest.name) || id;
    if (action === 'install' || action === 'update') {
      const body = action === 'install' ? installBody(offered) : diffBody(await api.get(path + '/diff'));
      const { value } = await dialog({ title: action === 'install' ? t('安装“{0}”？', [name]) : t('更新“{0}”？', [name]), body, wide: true,
        actions: [{ label: t('取消') }, { label: action === 'install' ? t('安装') : t('更新'), primary: true, value: true }] });
      if (!value) return false;
      await api.post(path + '/' + action, { grant: offered.permissions, ...(offered.permissions.includes('code') ? { trust: offered.hash } : {}) });
      toast(action === 'install' ? t('已安装，先试用再启用') : t('已更新'));
    } else if (action === 'try') {
      const result = await api.post(path + '/try'), line = document.querySelector(`[data-try="${CSS.escape(id)}"]`);
      if (line) { line.hidden = false; line.className = 'pz-try ' + (result.ok ? 'ok' : 'bad'); line.textContent = result.ok ? t('试用通过：{0}（{1} 毫秒）', [result.summary, result.ms]) : t('试用没通过：{0}', [result.error]); }
      return false;
    } else if (action === 'activate') { await api.post(path + '/activate'); toast(t('已启用，不用重启')); }
    else if (action === 'rollback') { const entry = await api.post(path + '/rollback'); toast(t('已回滚到 v{0}', [entry.version])); }
    else if (action === 'remove') {
      const { value } = await dialog({ title: t('移除“{0}”？', [name]), body: `<p>${th('如果它正在使用，这一步会先换回内置提供器。')}</p>`, actions: [{ label: t('取消') }, { label: t('移除'), danger: true, value: true }] });
      if (!value) return false;
      if (slotOf && slotOf.active === offered.manifest.capability.provider) await api.post('/api/plaza/slots/' + encodeURIComponent(slotOf.slot) + '/reset');
      await api.del(path);
    } else if (action === 'use') { await api.post('/api/settings', { slots: { [button.dataset.slot]: button.dataset.provider } }); toast(t('已启用，不用重启')); }
    else if (action === 'reset') { await api.post('/api/plaza/slots/' + encodeURIComponent(button.dataset.slot) + '/reset'); toast(t('已保存')); }
    else if (action === 'approve') { await api.post('/api/plaza/requests/' + encodeURIComponent(id) + '/approve'); toast(t('已安装，先试用再启用')); }
    else if (action === 'decline') await api.post('/api/plaza/requests/' + encodeURIComponent(id) + '/decline');
    return true;
  }

  window.WaymarkPlaza = { SLOTS, PROVIDERS, alone, slotCard, aloneLine, requests: pendingHtml, act };
})();
