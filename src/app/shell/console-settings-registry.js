// Every setting of the console, once (#239): where it stands, what it is called, what else somebody may type to find
// it, how it is changed and what it is as long as nobody has changed it. The page, its search and the search over
// everything (console-search.js) are drawn from this table; console-settings.js knows how.
//
//   id       its address (#/settings?section=<group>&setting=<id>) and the id of its control
//   was      the section it stood in up to 0.36: ?section=<was> still shows it
//   name, hint  message keys, so the Chinese words are found in every language
//   words    what else it is found by
//   from     whose it is: a line of SOURCES in console-settings.js; `key` is its name there
//   read, write  where that is not enough: the value in what the source says, and what is sent for a new one
//   usual    the value nobody has changed, from what the source says of its defaults; without it there is no mark
//   control  switch, seg, select, number, lines, cards, ticks; or `html(data)` for a card of its own
//   options  [value, message key, icon] or a function of the value that gives [value, words]
//   needs    the switch that has to be on for it; it stands below that one, as one does that is `under` another
//   none     there is nothing to show of it at the moment
(function () {
  'use strict';

  const I = window.WaymarkI18n, { t } = I;
  const { SLOTS, PROVIDERS } = window.WaymarkPlaza;

  const GROUPS = [
    { id: 'general', icon: 'sliders', name: '通用', about: '语言、主题、样式、间距和显示哪些内容' },
    { id: 'asking', icon: 'bell', name: '需要我时', about: '卡住时和危险操作前怎么问你，发到手机或群聊' },
    { id: 'tabs', icon: 'tabs', name: '标签与内存', about: '收拾、闲置、挂起、截图和同时运行的数量' },
    { id: 'acting', icon: 'hand', name: '操作方式', about: '打字、节奏、鼠标、剪贴板和验证码识别' },
    { id: 'signins', icon: 'key', name: '保存的登录', about: '保存、使用，以及用之前问不问你' },
    { id: 'storage', icon: 'history', name: '存储与同步', about: '任务历史、占用空间、留底和多台电脑同步' },
    { id: 'help', icon: 'info', name: '帮助', about: '使用指南、新版本、诊断信息和快捷键' }
  ];

  /** A row of times, with the value of now among them. `none` says what 0 means. */
  const times = (list, none, long) => value => [...new Set([...list, Number(value)])].filter(m => Number.isFinite(m) && m >= 0).sort((a, b) => a - b)
    .map(m => [m, m === 0 ? t(none) : long && m % 60 === 0 ? (m === 60 ? t('1 小时') : t('{0} 小时', [m / 60])) : t('{0} 分钟', [m])]);
  const days = value => [...new Set([1, 3, 7, 14, 30, 90, Number(value)])].filter(day => day > 0).sort((a, b) => a - b).map(day => [day, day === 1 ? t('1 天') : t('{0} 天', [day])]);
  /** The same for what stays until somebody says otherwise. */
  const keptFrom = (...usual) => value => [...new Set([0, ...usual, Number(value)])].filter(day => day >= 0).sort((a, b) => a - b).map(day => [day, day === 0 ? t('一直保留') : day === 1 ? t('1 天') : t('{0} 天', [day])]);
  const kept = keptFrom(30, 90, 180, 365);
  /** Every zone this browser knows, after "as this computer". One that it does not know but that is set stays in the list. */
  const zonesAfter = first => value => [['', t(first)], ...[...new Set([value, 'Asia/Shanghai', 'UTC', ...Intl.supportedValuesOf('timeZone')])].filter(Boolean).map(zone => [zone, zone])];
  const clockNow = zone => zone ? t('现在是 {0}（{1}）', [new Date().toLocaleString(I.locale, { timeZone: zone, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }), zone]) : '';
  const setting = key => ({ from: 'settings', key, usual: usual => usual[key] });
  const look = key => ({ from: 'ui', key, usual: usual => usual[key] });
  /** A setting of those the server keeps together in one place of their own: of the schedules, or of what collects. */
  const within = place => key => ({ from: 'settings', read: data => data[place]?.[key], write: value => ({ [place]: { [key]: value } }), usual: usual => usual[place]?.[key] });
  const ofSchedules = within('schedules'), ofCollecting = within('collecting'), ofAudit = within('audit'), ofAssistant = within('assistant');

  /** Who does a step of the browser (console-plaza.js): found by the names and the words of everybody who could. */
  function step(slot, group) {
    const [name, hint, family = slot] = SLOTS[slot], who = Object.entries(PROVIDERS).filter(([id]) => id.startsWith(family + '.'));
    return { id: 'slot-' + slot.replace('.', '-'), slot, group, was: 'capabilities', name, hint, from: 'plaza', words: ['capability provider plugin package', slot, ...who.flatMap(([id, said]) => [id, ...said, ...said.map(key => t(key))])].join(' ') };
  }

  const SETTINGS = [
    { id: 'language', group: 'general', was: 'appearance', name: '语言', hint: '界面语言，浏览器外壳和这个控制台一起切换。', words: 'language locale english chinese', from: 'settings', key: 'uiLanguage', control: 'select', options: () => I.codes.map(code => [code, I.languages[code]]) },
    { id: 'browser-mode', group: 'general', name: '浏览器模式', words: 'browser engine mode patch compatibility compat pinned kernel chromium profile browser.modeKernel', from: 'settings', control: 'mount',
      none: data => !data.newProfileMode, options: [['original', '原有策略'], ['compat', '兼容补丁模式'], ['kernel', '内核模式']],
      mount: (node, data, ctx, readSettings) => window.WaymarkBrowserMode(node, data, ctx, readSettings) },
    { id: 'timezone', group: 'general', name: '时区', hint: '消息和 Waymark 自己写下的时间都按它。每个人看到的时间也按它，除非那个人另选了。账号自己的时区不受影响。', words: 'time zone timezone clock utc shanghai new york', ...setting('uiTimezone'), usual: () => '', control: 'select', options: zonesAfter('跟随运行 Waymark 的电脑'),
      also: data => clockNow(data.uiTimezone || data.systemTimezone) },
    { id: 'reader-timezone', group: 'general', name: '你看到的时间', hint: '只管这个浏览器：页面上的时间、从这里导出的文件，和在这里新建的定时任务。别人看到的不变。', words: 'time zone timezone clock mine own reader browser person', from: 'settings', read: data => data.readerTimezone ?? '', write: zone => ({ readerTimezone: zone }), usual: () => '', control: 'select', options: zonesAfter('自动'),
      also: () => clockNow(I.zone()) },
    { id: 'theme', group: 'general', was: 'appearance', name: '主题', hint: '跟随系统时，会随操作系统的深浅色切换。', words: 'theme dark light mode colour', ...setting('theme'), control: 'seg', options: [['light', '浅色', 'sun'], ['dark', '深色', 'moon'], ['system', '跟随系统', 'monitor']] },
    { id: 'ui-preset', group: 'general', was: 'appearance', name: '界面样式', hint: '按你同时用多少 AI 来选，随时能换。也可以直接让 AI 帮你调。', words: 'preset style layout simple pro', from: 'ui', key: 'preset', usual: () => 'standard', control: 'cards',
      options: [['simple', '简洁', '只留网页和接管按钮。'], ['standard', '标准', '任务、数据和技能都在手边。'], ['pro', '多任务', '更宽更紧凑，后台标签自动折叠。']], acts: [{ act: 'ui-reset', label: '恢复默认界面' }] },
    { id: 'density', group: 'general', was: 'appearance', name: '间距', hint: '“紧凑”让每一行更矮，一屏多看五分之一。手指点的地方不会变小。', words: 'density compact comfortable rows spacing', ...look('density'), control: 'seg', options: [['comfortable', '宽松'], ['compact', '紧凑']] },
    { id: 'console-width', group: 'general', was: 'appearance', name: '页面宽度', hint: '“自动”按地方大小把卡片排成几栏，要读的字不拉长。列表总是用满整个宽度。', words: 'width wide narrow auto columns console', ...look('consoleWidth'), control: 'seg', options: [['auto', '自动'], ['normal', '收窄'], ['wide', '加宽']] },
    { id: 'toolbar-actions', group: 'general', was: 'appearance', name: '右上角按钮', words: 'toolbar buttons icons', ...look('toolbarActions'), control: 'seg', options: [['collapsed', '收成一个'], ['icons', '只显示图标'], ['labeled', '图标加文字']] },
    { id: 'ui-modules', group: 'general', was: 'appearance', name: '显示哪些内容', words: 'show hide modules pages panel', ...look('modules'), control: 'ticks',
      options: [['assistant', '助手'], ['insights', '数据面板'], ['skills', '技能'], ['agents', '已连接的 AI'], ['networkCard', '侧栏的网络出口'], ['ambientToggle', '侧栏的鼠标游走和筛选'], ['fleetHud', '主页的运行状态'], ['behaviorAdvisor', '主页的界面建议']] },
    { id: 'assistant-models', group: 'general', was: 'ai', name: '助手用的模型', hint: '接上一个模型、换一个，或者换掉密钥。', words: 'assistant model provider api key deepseek openai claude gpt gemini kimi qwen glm ollama', control: 'none', acts: [{ act: 'assistant-models', label: '打开', icon: 'sliders' }] },
    { id: 'guidance', group: 'general', was: 'appearance', name: '页面引导', hint: '自动模式根据本机近期使用天数和次数收起说明。点信息图标可展开。', words: 'guidance help automatic', from: 'ui', key: 'guidance', usual: () => 'auto', control: 'seg', options: [['auto', '自动'], ['always', '始终展开'], ['never', '始终收起']] },
    { id: 'ui-behavior-enabled', group: 'general', was: 'appearance', name: '界面建议', hint: '根据你在这台电脑上点按钮的次数给建议。不记录网址、标题和搜索词，也不上传。', words: 'suggestions statistics privacy usage', from: 'ui', read: data => data.behavior?.enabled !== false, write: enabled => ({ behavior: { enabled } }), usual: () => true, control: 'switch', acts: [{ act: 'ui-clear-behavior', label: '清空统计', icon: 'trash' }] },

    { id: 'notify-when-stuck', group: 'asking', was: 'ai', name: '卡住时叫我', hint: 'AI 需要你登录、输入验证码或确认时，它会停下来等你，并发一条系统通知。关掉后，只在 AI 自己的界面里提示。', words: 'notification notify alert stuck help toast', ...setting('notifyWhenStuck'), control: 'switch', acts: [{ act: 'test-notify', label: '发一条测试通知', icon: 'bell' }] },
    { id: 'safety-mode', group: 'asking', was: 'ai', name: 'AI 做危险操作时', hint: '选了问你，AI 会在那一步停下来，等你在这里、浏览器窗口、手机或命令行里点头；一直没人回答就当作不同意。「演练」只浏览，点击和输入都不真的执行。', words: 'safety confirm approve ask before risky payment post delete guard dry run', from: 'safety', key: 'mode', usual: usual => usual.safety?.mode, control: 'select', col: true,
      options: [['guard', '直接拦下明显危险的'], ['review-writes', '发布、付款、删除前问我'], ['review', '凡是有疑问都问我'], ['dry-run', '演练，不真的执行'], ['off', '关闭']] },
    { id: 'notify-channels', group: 'asking', was: 'ai', name: '发到手机或群聊', hint: '支持飞书、钉钉、企业微信、Slack、Discord、Bark 和通用 Webhook。只发任务名、账号、网站和原因，不发页面内容；采集里打开“有发现就发消息给我”的，会把发现也发过去。', words: 'notification notify phone chat webhook feishu lark dingtalk wecom slack discord bark', from: 'notifications', html: (data, ctx) => window.WaymarkNotifications.channels(data, ctx.ic) },
    { id: 'notify-events', group: 'asking', was: 'ai', name: '什么时候发', words: 'notification notify events when schedule failed', from: 'notifications', none: data => !data.channels?.length, key: 'events', write: events => ({ action: 'events', events }), usual: usual => usual.notifyEvents, html: data => window.WaymarkNotifications.events(data) },

    { id: 'tidy-on-finish', group: 'tabs', was: 'ai', name: '任务结束时自动收拾', hint: '任务结束后，关掉它打开且还留在组里的标签。你拖出组的、自己点开过的标签不会关。', words: 'tidy close tabs finish clean', ...setting('tidyOnFinish'), control: 'switch' },
    { id: 'tidy-on-idle', group: 'tabs', was: 'ai', name: '任务闲置时自动收拾', hint: '任务放着不动一段时间后，关掉它没改动过的标签页。填了内容的页面会留着。', words: 'tidy close tabs idle clean', ...setting('tidyOnIdle'), control: 'switch' },
    { id: 'idle-end-minutes', group: 'tabs', was: 'ai', name: '多久算闲置', hint: '任务多久没动静就算闲置。', words: 'idle timeout minutes', ...setting('idleEndMinutes'), control: 'select', number: true, options: times([0, 5, 15, 30, 60, 120, 240], '关闭') },
    { id: 'suspend-idle', group: 'tabs', was: 'ai', name: '挂起闲置的后台标签', hint: 'AI 打开的后台标签多久没用就放掉内存，用到时自己再打开。你用过的、填了没提交的不会动。', words: 'memory ram suspend sleep discard idle tabs', ...setting('suspendIdleTabsMinutes'), control: 'select', number: true, options: times([0, 10, 30, 60, 240, 1440], '从不', true), link: ['#/tabs', '看看现在的标签'] },
    { id: 'modules-at-once', group: 'tabs', was: 'ai', name: '同时运行的工作流模块', hint: '定时任务里的模块最多几个一起运行。改了马上生效，正在运行的不受影响。可用内存不够时会自动排队。', words: 'memory parallel concurrency modules at once schedules workflow', ...setting('modulesAtOnce'), control: 'number', least: 1 },
    { id: 'pages-at-once', group: 'tabs', was: 'ai', name: '同时读取的网页任务', hint: '读取网页、回访一组网页和运行自动化的定时任务，最多几个一起运行；采集另算。改了马上生效。', words: 'memory parallel concurrency pages at once schedules', ...ofSchedules('pagesAtOnce'), control: 'number', least: 1 },
    { id: 'collect-at-once', group: 'tabs', name: '同时采集的浏览器', hint: '所有采集加起来最多几个浏览器一起读网页，到点的采集也最多这么多个一起跑，其余排队。可用内存不够时会自动少开。', words: 'collect collecting strategies memory parallel concurrency browsers at once', ...ofCollecting('atOnce'), control: 'number', least: 1 },
    { id: 'collect-tries', group: 'tabs', name: '采集一个网页最多换几个出口', hint: '网站不让看就换一个出口再试，试满这个数还不行，结果里会写明没读到。', words: 'collect collecting strategies tries retry exits proxies refused blocked', ...ofCollecting('tries'), control: 'number', least: 1 },
    { id: 'thumbnail-policy', group: 'tabs', was: 'storage', name: '后台标签的截图', hint: '标签很多、切换窗口发卡时，选“需要时才截”。', words: 'memory screenshot thumbnail picture background', ...look('thumbnailPolicy'), control: 'seg', options: [['auto', '自动'], ['on-demand', '需要时才截'], ['always', '每步都截']] },
    { id: 'focus-policy', group: 'tabs', was: 'ai', name: 'AI 打开新标签时', words: 'focus follow new tab foreground switch', ...look('focusPolicy'), control: 'seg', options: [['preserve-user', '我留在原来的页面'], ['follow-agent', '跟着 AI 切过去']] },
    { id: 'own-tabs-only', group: 'tabs', was: 'ai', name: 'AI 只能动自己的标签', hint: '打开后，一个 AI 不能碰别的任务或你自己的标签。关闭时它会被提醒并记录下来，但别的任务还要用的标签，它始终关不掉。', words: 'own tabs only cross task forbid isolation', ...setting('forbidCrossTask'), control: 'switch' },

    { id: 'plaza-requests', group: 'acting', was: 'capabilities', name: 'AI 请你安装', words: 'install request package plugin', from: 'plaza', none: data => !data.requests?.length, html: data => window.WaymarkPlaza.requests(data.requests) },
    { id: 'show-working', group: 'acting', was: 'ai', name: '显示 AI 正在操作的页面', hint: 'AI 正在用的页面四周会亮起任务颜色，右下角有“接管”按钮，随时可以自己来。', words: 'show overlay border take over working', ...setting('showWorking'), control: 'switch' },
    { id: 'lock-input', group: 'acting', was: 'ai', needs: 'show-working', name: 'AI 操作时锁住我的点击和输入', hint: '每个动作进行的一两秒内，挡住你对这个页面的点击和键盘，免得你们互相抢。', words: 'lock input block click keyboard', ...setting('lockInputWhileWorking'), control: 'switch' },
    { id: 'ambient-mouse', group: 'acting', was: 'plugins', name: '自主鼠标游走', hint: 'AI 思考时指针自己活动，做什么由下面的“空闲行为”决定。', words: 'idle mouse movement pointer drift ambient', ...setting('ambientMouseEnabled'), read: data => data.ambientMouse?.enabled ?? data.ambientMouseEnabled, control: 'switch' },
    { id: 'agent-inactive-minutes', group: 'acting', was: 'plugins', under: 'ambient-mouse', name: 'AI 离开后停止空闲行为', hint: '任务结束后立即停止；AI 超过这个时间没有操作标签页，也会停止。', words: 'idle stop agent away minutes', ...setting('agentInactiveMinutes'), control: 'select', number: true, options: times([1, 2, 5, 10, 15, 30, 60]) },
    { id: 'protected-sites', group: 'acting', was: 'plugins', under: 'ambient-mouse', col: true, name: '受保护的网站', hint: '空闲行为不会在这些网站上点击或打开链接。每行一个域名、网址片段或 /正则表达式/。网页终端和远程桌面会自动识别，不需要填在这里。', words: 'protected sites allowlist domain idle', ...setting('protectedSites'), control: 'lines', placeholder: 'jump.example.com', also: data => data.configProtectedSites?.length ? t('配置文件中已设置：{0}', [data.configProtectedSites.join(', ')]) : '' },
    ...Object.keys(SLOTS).filter(slot => slot !== 'sync.storage').map(slot => step(slot, 'acting')),
    { id: 'plaza-cards', group: 'acting', was: 'capabilities', name: '插件卡片', words: 'package cards plugin', from: 'cards', none: cards => !cards.length, control: 'mount', mount: (place, cards, ctx) => { place.replaceChildren(Object.assign(document.createElement('h3'), { className: 'set', textContent: t('插件卡片') }), Object.assign(document.createElement('div'), { className: 'pz-cards' })); place.lastElementChild.append(window.WaymarkSlots.render(cards, { api: ctx.api, t })); } },

    { id: 'signins-save', group: 'signins', was: 'signins', name: '自动保存登录', hint: '你在网页上登录成功后，账号和密码会加密存在这台电脑上，以后 AI 需要时直接用。注册和改密码的页面不会存。', words: 'save password sign-in login remember', from: 'signins', read: data => data.enabled && data.autoSave, write: on => on ? { autoSave: true, enabled: true } : { autoSave: false }, usual: usual => usual.signIns?.autoSave, control: 'switch' },
    { id: 'signins-use', group: 'signins', was: 'signins', name: '让 AI 用保存的登录', hint: 'AI 只知道登没登上，看不到账号和密码。关掉后不再保存也不再使用，已经存的不会删。', words: 'use password sign-in login agent', from: 'signins', key: 'enabled', usual: usual => usual.signIns?.enabled, control: 'switch' },
    { id: 'signins-ask', group: 'signins', was: 'signins', needs: 'signins-use', name: '每次使用前', hint: '选了先问我，AI 会停下来等你点头；没人回答就不登录，别的步骤照常做。', words: 'ask approval confirm password sign-in', from: 'signins', key: 'approval', usual: usual => usual.signIns?.approval, control: 'seg', options: [['auto', '不用问，自动登录'], ['ask', '先问我']] },
    { id: 'signins-sessions', group: 'signins', name: '重启后保持登录', hint: '有些网站的登录只管这一次，浏览器一关就退出。Waymark 会把它加密留在这台电脑上，下次启动接着用。关掉后，已经留的会马上删除。匿名账号从不保留。', words: 'session cookies stay signed in restart keep remember', ...setting('persistSessionCookies'), control: 'switch' },
    { id: 'signins-list', group: 'signins', was: 'signins', name: '已存登录', words: 'saved sign-ins passwords list', from: 'signins', html: data => window.WaymarkSignIns.linkHtml(data) },

    { id: 'history-days', group: 'storage', was: 'storage', name: '“立即清理”清多久以前的', hint: '点“立即清理”时先按这个时间算，删之前会列出有哪些、有多大。任务历史不会自动删除。', words: 'history retention days keep clean up', ...setting('historyDays'), control: 'select', number: true, options: days, said: value => t('已保存：保留 {0} 天', [value]) },
    { id: 'step-days', group: 'storage', name: '操作记录', hint: '每一步操作和当时的页面内容留多久。改动在一天后或下次启动时生效。', words: 'steps ledger audit provenance retention days keep', ...ofAudit('retentionDays'), control: 'select', number: true, options: kept },
    { id: 'screenshot-days', group: 'storage', name: '截图', hint: '网页截图留多久。改动在一天后或下次启动时生效。', words: 'screenshots pictures retention days keep', ...ofAudit('screenshotRetentionDays'), control: 'select', number: true, options: keptFrom(7, 14, 30, 90) },
    { id: 'run-days', group: 'storage', name: '定时任务的运行记录', hint: '每次运行的记录和返回的内容留多久。每个任务最近 50 次、最近一次成功和你审过的一直都在。改动在一天后或下次启动时生效。', words: 'schedule runs records history retention days keep', ...ofSchedules('runDays'), control: 'select', number: true, options: kept },
    { id: 'conversation-days', group: 'storage', name: '助手对话', hint: '这么久没有新消息的对话会被删掉，等你回答的除外。改动在一天后或下次启动时生效。', words: 'assistant conversations chat retention days keep', ...ofAssistant('keepDays'), control: 'select', number: true, options: kept },
    { id: 'result-days', group: 'storage', was: 'storage', name: '定时任务的结果文件', hint: '过大的结果和模块生成的文件保留多久。运行记录和结果开头一直都在，每个任务最近一次的文件也不会删。改动在一天后或下次启动时生效。', words: 'schedule result files retention days keep', ...ofSchedules('resultRetentionDays'), control: 'select', number: true, options: kept },
    { id: 'finished-days', group: 'storage', name: '只跑一次的定时任务', hint: '跑完以后留在列表里多久，之后移到回收站，在那里随时可以还原。', words: 'one-time once finished schedules trash days', ...ofSchedules('finishedDays'), control: 'select', number: true, options: keptFrom(7, 14, 30, 90) },
    { id: 'schedule-health', group: 'storage', name: '定时任务对比最近几次运行', hint: '用同一任务的近期结果判断是否变少、变慢或长期没有更新。填 0 关闭判断，不影响记录和导出。', words: 'schedule health history comparison trend', ...ofSchedules('healthHistoryRuns'), control: 'number', least: 0 },
    { id: 'collect-raw-days', group: 'storage', name: '采集的网站原文', hint: '网站当时返回的内容原样保留多久，从中读出来的数据一直都在。', words: 'collect collecting strategies raw answers retention days keep', ...ofCollecting('keepRawDays'), control: 'select', number: true, options: kept },
    { id: 'space', group: 'storage', was: 'storage', name: '已用空间', words: 'disk space used storage cleanup screenshots recordings', from: 'storage', html: (data, ctx) => window.WaymarkStored.space(data, ctx) },
    { id: 'copies', group: 'storage', name: '旧版本和更新备份', words: 'old versions releases backups updates disk space cleanup tidy', from: 'copies', none: data => !data || data.none, html: data => window.WaymarkStored.copies(data) },
    { id: 'sync', group: 'storage', was: 'storage', name: '多台电脑之间同步', words: 'sync synchronise computers onedrive webdav s3 backup', from: 'sync', control: 'mount', mount: (place, sync, ctx) => window.WaymarkSync.settings(ctx, place, sync) },
    step('sync.storage', 'storage'),
    { id: 'stored', group: 'storage', was: 'storage', name: 'Waymark 替你保存的东西', words: 'backup state upgrade restore kept inventory', from: 'state', html: data => window.WaymarkStored.kept(data) },

    { id: 'guide', group: 'help', was: 'help', name: '使用指南', hint: '一步步教你连接 AI、处理验证、用好任务和技能。', words: 'guide documentation manual readme', link: ['https://github.com/guangxiangdebizi/waymark-browser#readme', '打开指南'], control: 'link' },
    { id: 'newest', group: 'help', name: '最新版本', hint: '每个版本改了什么，写在发布页上。', words: 'update new version release latest upgrade changelog', link: ['https://github.com/guangxiangdebizi/waymark-browser/releases', '打开发布页'], from: 'updates', control: 'none', also: data => data && window.WaymarkUpdates.said(data), acts: [{ act: 'updates-ask', label: '现在看看' }] },
    { id: 'new-version', group: 'help', name: '有新版本时告诉我', hint: '有人打开控制台时，每天最多去发布页问一次。不带这台电脑的任何信息，也不会自己下载或安装。', words: 'update check notify new version release privacy', from: 'settings', read: data => data.updates?.check, write: check => ({ updates: { check } }), control: 'switch', none: data => !data.updates },
    { id: 'automatic-updates', group: 'help', name: '自动更新', words: 'automatic update upgrade schedule', from: 'updates', control: 'none', none: data => !data?.automatic, also: data => window.WaymarkUpdates.automatic(data.automatic) },
    { id: 'diagnostics', group: 'help', was: 'help', name: '诊断信息', release: true, hint: '版本、系统和运行状态，出问题时附在 issue 里。', words: 'diagnostics version bug report', control: 'none', acts: [{ act: 'diagnostics', label: '复制诊断信息', icon: 'copy' }] },
    { id: 'settings-file', group: 'help', was: 'help', name: '设置文件', words: 'settings file path json config', from: 'settings', control: 'none', also: data => data.settingsProvenance?.writeTarget || data.settingsFile || '', path: true },
    { id: 'keys', group: 'help', was: 'help', name: '快捷键', words: 'keyboard shortcuts hotkeys', col: true, control: 'keys',
      options: [['Ctrl+K', '搜索一切'], ['Ctrl+J', '打开或关闭助手'], ['Ctrl+T / Ctrl+W', '新建 / 关闭标签页'], ['Ctrl+L', '定位地址栏'], ['Ctrl+Tab', '切换标签页'], ['Ctrl+Shift+A', '搜索所有标签'], ['Ctrl+Shift+H', '打开控制台'], ['Ctrl+Shift+B', '显示 / 隐藏 AI 面板'], ['F12', '开发者工具']] }
  ];

  /** What each is found by, in the language of the page and in the one the messages are written in. */
  for (const one of SETTINGS) {
    const options = Array.isArray(one.options) ? one.options.flatMap(([, label, more]) => [label, one.control === 'cards' ? more : '']).filter(Boolean) : [];
    one.text = [one.name, one.hint, ...options].filter(Boolean).flatMap(key => [key, t(key)]).concat(one.words || '', one.id).join(' ').toLowerCase();
    one.href = `#/settings?section=${one.group}&setting=${one.id}`;
  }

  /** Pages and sections of before that are no group any more, and what they were called. They show what stood in them. */
  const FORMER = { ai: 'AI 工作时', capabilities: '能力' }, OLD = { ui: 'appearance' };
  const formerly = section => SETTINGS.filter(({ was }) => was === (OLD[section] || section));
  /**
   * What an address of the settings shows: a group, or the settings of a section of before that has been taken apart.
   * One whose settings all went to the same group shows that group.
   */
  function place(section) {
    if (!section) return {};
    if (GROUPS.some(({ id }) => id === section)) return { group: section };
    const before = formerly(section), groups = new Set(before.map(({ group }) => group));
    return groups.size === 1 ? { group: before[0].group } : before.length ? { former: before, name: FORMER[section] } : {};
  }

  window.WaymarkSettingsRegistry = { GROUPS, SETTINGS, place, formerly };
})();
