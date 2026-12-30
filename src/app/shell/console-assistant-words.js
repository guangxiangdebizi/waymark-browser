// What the assistant did, in the words of this console (docs/assistant.md). The server says which tool was called, with
// what action and about what; a line of STEPS makes a sentence of it. What is being done, and what came to nothing, is said
// by the kind of step. What is asked before a step is made the same way (WILL). tests/assistant_words.test.ts asks for a line for every tool there is.
(function () {
  'use strict';

  const { t } = window.WaymarkI18n;

  /** `now`: it is at it. `failed`: it did not happen. Each without the name of the thing, and with it. */
  const KINDS = {
    open: { of: 'site', now: ['正在打开网页…', '正在打开 {0}…'], failed: ['网页没有打开', '{0} 没有打开'] },
    look: { of: 'site', now: ['正在看网页…', '正在看 {0}…'], failed: ['没读到网页', '没读到 {0}'] },
    act: { of: 'site', now: ['正在操作网页…', '正在操作 {0}…'], failed: ['网页上的这一步没做成', '{0} 上的这一步没做成'] },
    run: { of: 'name', now: ['正在运行…', '正在运行“{0}”…'], failed: ['没跑成', '“{0}”没跑成'] },
    make: { of: 'name', now: ['正在处理…', '正在处理“{0}”…'], failed: ['没改成', '“{0}”没改成'] },
    find: { of: 'name', now: ['正在查…'], failed: ['没查到'] },
    wait: { of: 'name', now: ['正在等…'], failed: ['没等到'] }
  };

  /** tool or tool.action: [icon, kind, without the name, with it, what the name is of]. A tool's own line stands for every action without one. */
  const STEPS = {
    navigate: ['nav', 'open', '打开了一个网页', '打开了 {0}', 'site'], 'navigate.back': ['back', 'open', '退回了上一页'], 'navigate.forward': ['nav', 'open', '前进了一页'], 'navigate.reload': ['reload', 'open', '刷新了网页'],
    read: ['read', 'look', '读了网页', '读了 {0}', 'site'], snapshot: ['snapshot', 'look', '看了网页', '看了 {0}', 'site'], screenshot: ['snapshot', 'look', '截了一张图', '给 {0} 截了一张图', 'site'],
    grep: ['search', 'look', '在网页里找了内容', '在 {0} 里找了内容', 'site'], diff: ['read', 'look', '比较了网页前后的变化'], evaluate: ['steps', 'act', '在网页里算了一下', '在 {0} 里算了一下', 'site'],
    act: ['click', 'act', '操作了网页', '操作了 {0}', 'site'], 'act.click': ['click', 'act', '点了一下', '点了“{0}”'], 'act.fill': ['fill', 'act', '填了输入框', '填了“{0}”'], 'act.type': ['key', 'act', '输入了文字', '在“{0}”里输入了文字'],
    'act.press': ['key', 'act', '按了一个键', '按了 {0}'], 'act.scroll': ['scroll', 'look', '翻了翻网页'], 'act.hover': ['hover', 'act', '把鼠标移过去看了看'], 'act.select': ['fill', 'act', '选了一项', '选了“{0}”'],
    'act.drag': ['click', 'act', '拖动了一处'], 'act.paste': ['clip', 'act', '粘贴了内容'], 'act.copy': ['clip', 'look', '复制了内容'], 'act.guide': ['tag', 'act', '在网页上给你标出了一处'],
    wait: ['wait', 'wait', '等了一会儿'], batch: ['steps', 'act', '在网页上连着做了几步', '在网页上连着做了 {0} 步', 'count'], upload: ['clip', 'act', '选了要上传的文件', '选了要上传的 {0}', 'file'],
    download: ['download', 'open', '下载了一个文件', '下载了 {0}', 'file'], 'download.list': ['folder', 'find', '看了下载的文件'], 'download.get': ['folder', 'find', '看了一个下载的文件', '看了下载的 {0}', 'file'],
    'download.delete': ['trash', 'make', '删掉了一个下载的文件', '删掉了下载的 {0}', 'file'], 'download.table': ['download', 'make', '存成了一个表格', '存成了表格 {0}', 'file'], pdf: ['download', 'look', '把网页存成了 PDF'],
    tabs: ['tab', 'find', '看了打开着哪些标签'], 'tabs.new': ['tab', 'open', '新开了一个标签', '在新标签里打开了 {0}', 'site'], 'tabs.open': ['tab', 'open', '新开了一个标签', '在新标签里打开了 {0}', 'site'],
    'tabs.close': ['tab', 'act', '关掉了一个标签', '关掉了 {0} 的标签', 'site'], 'tabs.active': ['tab', 'act', '切到了另一个标签', '切到了 {0} 的标签', 'site'], 'tabs.activate': ['tab', 'act', '切到了另一个标签', '切到了 {0} 的标签', 'site'],
    'tabs.claim': ['tag', 'act', '占住了要改的内容', '占住了“{0}”'], 'tabs.release': ['tag', 'act', '放开了占着的内容', '放开了“{0}”'], tab_groups: ['tab', 'make', '整理了标签组'], windows: ['tab', 'make', '整理了窗口'],
    history: ['history', 'find', '查了浏览记录'],
    profiles: ['globe', 'find', '看了有哪些账号'], 'profiles.health': ['globe', 'find', '看了账号的状态'], 'profiles.create': ['globe', 'make', '新建了一个账号', '新建了账号“{0}”'], 'profiles.duplicate': ['globe', 'make', '复制了一个账号', '复制了账号“{0}”'],
    'profiles.configure': ['globe', 'make', '改了账号的设置', '改了账号“{0}”的设置'], 'profiles.delete': ['trash', 'make', '把一个账号移到了回收站', '把账号“{0}”移到了回收站'], 'profiles.restore': ['globe', 'make', '还原了一个账号', '还原了账号“{0}”'],
    'profiles.memory': ['bookmark', 'find', '看了账号的备忘', '看了账号“{0}”的备忘'], 'profiles.remember': ['bookmark', 'make', '记下了账号的备忘', '记下了账号“{0}”的备忘'],
    network: ['globe', 'make', '改了代理'], 'network.status': ['globe', 'find', '看了代理的情况'], 'network.nodes': ['globe', 'find', '看了有哪些代理节点'], 'network.test': ['globe', 'find', '测了代理节点的速度'],
    auth_status: ['key', 'find', '查了账号还登录着没有', '查了 {0} 还登录着没有', 'site'], cookies: ['key', 'make', '搬了登录状态'], 'cookies.sources': ['key', 'find', '看了别的浏览器里有哪些登录'],
    schedules: ['calendar', 'find', '看了有哪些定时任务'], 'schedules.create': ['calendar', 'make', '新建了一个定时任务', '新建了定时任务“{0}”'], 'schedules.edit': ['calendar', 'make', '改了定时任务', '修改了定时任务“{0}”'],
    'schedules.enable': ['calendar', 'make', '开了一个定时任务', '恢复了定时任务“{0}”'], 'schedules.disable': ['pause', 'make', '暂停了一个定时任务', '暂停了定时任务“{0}”'], 'schedules.run': ['play', 'run', '运行了一个定时任务', '运行了定时任务“{0}”'],
    'schedules.remove': ['trash', 'make', '把一个定时任务移到了回收站', '把定时任务“{0}”移到了回收站'], 'schedules.restore': ['calendar', 'make', '还原了一个定时任务', '从回收站还原了定时任务“{0}”'],
    'schedules.runs': ['history', 'find', '看了定时任务的运行记录', '看了“{0}”的运行记录'], 'schedules.run_result': ['read', 'find', '看了一次运行的结果', '看了“{0}”的结果'], 'schedules.pace': ['wait', 'find', '查了这些网站多久能再看一次'],
    'schedules.collected': ['read', 'find', '翻了以前采集到的内容'], 'schedules.pool': ['calendar', 'make', '改了一组要跟踪的网页'], 'schedules.track': ['calendar', 'make', '改了一组要跟踪的网页'], 'schedules.review': ['check', 'make', '记下了对一次结果的评价'],
    automations: ['play', 'find', '看了有哪些自动化'], 'automations.show': ['play', 'find', '看了一个自动化', '看了自动化“{0}”'], 'automations.check': ['check', 'make', '检查了脚本', '检查了脚本“{0}”'], 'automations.add': ['steps', 'make', '写好了一个脚本', '写好了脚本“{0}”'],
    'automations.run': ['play', 'run', '运行了一个自动化', '运行了“{0}”'], 'automations.result': ['read', 'find', '看了一次运行的结果', '看了“{0}”的结果'], 'automations.log': ['read', 'find', '看了运行的过程', '看了“{0}”的运行过程'],
    'automations.stop': ['stop', 'make', '停下了一个自动化', '停下了“{0}”'], 'automations.schedule': ['calendar', 'make', '给一个自动化定了时间', '给“{0}”定了时间'],
    scripts: ['steps', 'find', '看了存着的操作步骤'], 'scripts.save': ['steps', 'make', '存下了操作步骤', '存下了操作步骤“{0}”'], 'scripts.delete': ['trash', 'make', '删掉了存着的操作步骤', '删掉了操作步骤“{0}”'], 'scripts.synthesize': ['steps', 'make', '从做过的事里整理出了步骤'],
    'scripts.validate': ['check', 'make', '检查了操作步骤'], 'scripts.run': ['play', 'run', '照存好的步骤做了一遍', '照“{0}”的步骤做了一遍'],
    plugins: ['grid', 'find', '看了有哪些插件'], 'plugins.plaza_search': ['search', 'find', '找了现成的自动化'], 'plugins.plaza_propose': ['download', 'make', '请你安装一个插件', '请你安装“{0}”'], 'plugins.run': ['play', 'run', '运行了一个模块', '运行了“{0}”'], capabilities: ['grid', 'find', '看了有哪些插件'],
    skills: ['bookmark', 'find', '查了存着的技能'], 'skills.get': ['bookmark', 'find', '看了一个技能', '看了技能“{0}”'], 'skills.save': ['bookmark', 'make', '存下了一个技能', '存下了技能“{0}”'], 'skills.mark_run': ['bookmark', 'make', '用了一个技能', '用了技能“{0}”'],
    list_skills: ['bookmark', 'find', '查了存着的技能'], save_skill: ['bookmark', 'make', '存下了一个技能', '存下了技能“{0}”'], mark_skill_run: ['bookmark', 'make', '用了一个技能', '用了技能“{0}”'],
    challenge: ['shield', 'act', '处理了人机验证'], request_human_help: ['hand', 'make', '请你来帮忙'], await_human_help: ['hand', 'wait', '等你处理好了'],
    name_session: ['tag', 'make', '给这件事起了名字', '把这件事叫做“{0}”'], whoami: ['info', 'find', '看了自己在做哪件事'], report_usage: ['gauge', 'make', '记下了用量'], stats: ['gauge', 'find', '看了使用统计'],
    audit: ['history', 'find', '翻了操作记录'], traces: ['history', 'find', '翻了操作记录'], discover: ['search', 'find', '找了合用的工具'],
    instance: ['folder', 'find', '看了 Waymark 存着哪些东西'], 'instance.health': ['info', 'find', '看了 Waymark 是不是正常'], 'instance.status': ['info', 'find', '看了 Waymark 现在在忙什么'],
    'instance.space': ['folder', 'find', '看了占用的空间'], 'instance.settings': ['sliders', 'find', '看了有哪些设置'], 'instance.change': ['sliders', 'make', '改了 Waymark 的设置'],
    ui_config: ['sliders', 'find', '看了界面设置'], 'ui_config.update': ['sliders', 'make', '改了界面设置'], 'ui_config.reset': ['sliders', 'make', '改了界面设置']
  };
  /** Steps that bring rows, whose number is what one wants to know of them. */
  const ROWS = new Set(['read', 'evaluate', 'automations.run', 'automations.result', 'schedules.run', 'schedules.run_result', 'schedules.collected', 'plugins.run', 'scripts.run', 'download.table']);
  const nameOf = ({ tool, action, input }) => { const with_ = `${tool}.${action ?? input?.kind ?? input?.action}`; return Object.hasOwn(STEPS, with_) ? with_ : tool; };

  /** One call as { icon, text }. */
  function step(part) {
    const { tool, state, about = {} } = part, name = nameOf(part), [icon, kind, bare, named, of = 'name'] = Object.hasOwn(STEPS, name) ? STEPS[name] : ['steps', 'make', '用了 {0}', '用了 {0}', 'tool'];
    if (state === 'refused') return { icon, text: t('你没有同意，这一步没有做') };
    if (state === 'stopped') return { icon, text: t('这一步做到一半停下了') };
    if (state === 'running' || state === 'failed') {
      const [plain, with_] = KINDS[kind][state === 'running' ? 'now' : 'failed'], thing = about[KINDS[kind].of];
      return { icon, text: thing && with_ ? t(with_, [thing]) : t(plain) };
    }
    const thing = of === 'tool' ? tool : about[of], said = named && thing !== undefined && thing !== '' ? t(named, [thing]) : t(bare);
    return { icon, text: ROWS.has(name) && Number.isFinite(about.count) ? t('{0}：{1} 行', [said, about.count]) : said };
  }
  /**
   * What somebody is asked to allow: the step as it will be done, [without the name, with it, what the name is of]. One
   * that has no line of its own is asked by its kind.
   */
  const WILL = {
    'navigate.back': ['退回上一页'], 'navigate.forward': ['前进一页'], 'navigate.reload': ['刷新网页'], download: ['下载一个文件', '从 {0} 下载一个文件', 'site'], 'download.delete': ['删掉一个下载的文件'], 'download.table': ['把内容存成表格文件'],
    screenshot: ['给网页截一张图', '给 {0} 截一张图', 'site'], pdf: ['把网页存成 PDF'], batch: ['在网页上连着做几步', '在 {0} 上连着做几步', 'site'], upload: ['把文件交给网页', '把文件交给 {0}', 'site'],
    'act.click': ['点一下网页', '点“{0}”'], 'act.fill': ['填写一个输入框', '填写“{0}”'], 'act.type': ['输入文字', '在“{0}”里输入文字'], 'act.press': ['按一个键', '按 {0}', 'key'], 'act.scroll': ['翻一翻网页'], 'act.hover': ['把鼠标移过去看看'],
    'act.select': ['选一项', '在“{0}”里选一项'], 'act.drag': ['拖动一处'], 'act.paste': ['粘贴内容', '粘贴到“{0}”'], 'act.copy': ['复制网页上的内容'], 'act.guide': ['在网页上给你标出一处'],
    tabs: ['看打开着哪些标签'], 'tabs.close': ['关掉一个标签', '关掉 {0} 的标签', 'site'], 'tabs.active': ['切到另一个标签', '切到 {0} 的标签', 'site'], 'tabs.activate': ['切到另一个标签', '切到 {0} 的标签', 'site'],
    tab_groups: ['整理标签组'], windows: ['整理窗口'], history: ['看浏览记录'],
    profiles: ['看有哪些账号'], 'profiles.create': ['新建一个账号', '新建账号“{0}”', 'profile'], 'profiles.duplicate': ['复制一个账号', '复制账号“{0}”', 'profile'], 'profiles.configure': ['改账号的设置', '改账号“{0}”的设置', 'profile'],
    'profiles.delete': ['把一个账号移到回收站', '把账号“{0}”移到回收站', 'profile'], 'profiles.restore': ['还原一个账号', '还原账号“{0}”', 'profile'], 'profiles.remember': ['记下账号的备忘', '记下账号“{0}”的备忘', 'profile'],
    network: ['改代理的设置'], 'network.status': ['看代理的情况'], 'network.nodes': ['看代理的情况'], 'network.test': ['看代理的情况'], auth_status: ['查账号还登录着没有'],
    schedules: ['看有哪些定时任务'], 'schedules.create': ['新建一个定时任务', '新建定时任务“{0}”'], 'schedules.edit': ['修改一个定时任务', '修改定时任务“{0}”'], 'schedules.enable': ['恢复一个定时任务', '恢复定时任务“{0}”'], 'schedules.disable': ['暂停一个定时任务', '暂停定时任务“{0}”'],
    'schedules.run': ['现在运行一个定时任务', '现在运行定时任务“{0}”'], 'schedules.remove': ['把一个定时任务移到回收站', '把定时任务“{0}”移到回收站'], 'schedules.restore': ['还原一个定时任务', '还原定时任务“{0}”'],
    'schedules.runs': ['看定时任务的运行记录', '看“{0}”的运行记录'], 'schedules.run_result': ['看定时任务的运行记录', '看“{0}”的运行记录'], 'schedules.pool': ['改一组要跟踪的网页'], 'schedules.track': ['改一组要跟踪的网页'],
    'automations.check': ['检查一个脚本', '检查脚本“{0}”'], 'automations.add': ['把一个脚本加到自动化', '把脚本“{0}”加到自动化'], 'automations.stop': ['停下一个自动化', '停下“{0}”'], 'automations.schedule': ['让一个自动化到点自己运行', '让“{0}”到点自己运行'],
    'automations.result': ['看定时任务的运行记录', '看“{0}”的运行记录'], 'automations.log': ['看定时任务的运行记录', '看“{0}”的运行记录'],
    'scripts.save': ['存下操作步骤', '存下操作步骤“{0}”'], 'scripts.delete': ['删掉存着的操作步骤', '删掉操作步骤“{0}”'], 'scripts.run': ['照存好的步骤做一遍', '照“{0}”的步骤做一遍'], 'plugins.plaza_propose': ['请你安装一个插件', '请你安装“{0}”'],
    'skills.save': ['存下一个技能', '存下技能“{0}”'], save_skill: ['存下一个技能', '存下技能“{0}”'], challenge: ['处理人机验证'], request_human_help: ['请你来帮忙'], await_human_help: ['等你处理好'], name_session: ['给这件事起个名字', '把这件事叫做“{0}”'],
    'instance.change': ['改 Waymark 的设置'], 'ui_config.update': ['改界面设置'], 'ui_config.reset': ['改界面设置']
  };
  const SEES = '看到的内容会发给你接的那家模型。';
  /** By kind: the same three as in WILL, and what somebody gives away with a yes. */
  const BY_KIND = {
    open: [['打开一个网页', '打开 {0}', 'site']], look: [['看网页上的内容', '看 {0} 上的内容', 'site'], SEES], find: [['看 Waymark 里存着的东西'], SEES], wait: [['等网页变化', '等 {0} 上的变化', 'site'], SEES],
    act: [['在网页上操作', '在 {0} 上操作', 'site'], '它会用你在这个网站上的登录来做，做了不一定能撤回。'], run: [['运行一个自动化', '运行“{0}”'], '它会照写好的步骤自己做完，用的是你的账号和这台电脑。'], make: [['改动 Waymark 里存着的东西', '改动“{0}”']]
  };
  /** What one has to know to judge a step, in words. A field without one is shown by the name the tool has for it. */
  const FIELDS = {
    url: '网址', page: '页面', target: '目标', selector: '目标', find: '目标', ref: '目标', text: '内容', value: '内容', fields: '内容', promptText: '内容', query: '要找的内容', pattern: '要找的内容', files: '文件', file: '文件', path: '文件', reason: '原因', when: '什么时候跑',
    program: '程序', args: '参数', effect: '权限范围', replaces: '替换', action: '操作', name: '名称', label: '名称', title: '名称', profile: '账号', inputs: '输入参数', id: '编号', run: '编号', settings: '设置', steps: '步骤', proxy: '代理', languages: '语言', timezone: '时区', onDialog: '网页弹窗时'
  };
  /** How a step goes about it, and not what it does. It stands with the whole call. */
  const HOW = new Set(['action', 'kind', 'deadlineAt', 'deadlineMs', 'readinessMs', 'readyWhen', 'timeout', 'timeoutMs', 'budgetMs', 'ifSnapshot', 'ifNoneMatch', 'maxChars', 'maxItems', 'maxElements', 'maxBytes', 'maxWidth', 'limit', 'offset', 'detail', 'scope', 'rest', 'layout',
    'format', 'as', 'inline', 'keepOnError', 'reuseTab', 'newTab', 'dryRun', 'stopOnFailure', 'caret', 'speed', 'typing', 'position', 'at', 'nth', 'exact', 'frame', 'expect', 'changes', 'context', 'caseSensitive', 'regex', 'role']);
  const EFFECT = { read: '只读', draft: '草稿', publish: '发布', pay: '付款', delete: '删除' };
  const isNode = value => typeof value === 'object' && value !== null && !Array.isArray(value);
  /** The elements a call names, by their number: the server says what each is called (src/http/assistantTargets.ts). */
  const controlsIn = target => new Map([...String(target ?? '').matchAll(/(\S+) = \S+ "(.*?)"(?=, \S+ = |$)/g)].map(([, ref, name]) => [ref, name]));
  /** `controls`: of the steps of a call. */
  function wordOf(name, value, controls) {
    if (name === 'effect' && Object.hasOwn(EFFECT, value)) return t(EFFECT[value]);
    if (name === 'onDialog') return t(value === 'accept' ? '点确定' : '点取消');
    if (name === 'steps' && Array.isArray(value)) return value.map((step, at) => `${at + 1}. ${isNode(step) ? stepWords(step, controls) : wordOf('', step)}`).join('\n');
    if (Array.isArray(value)) return value.every(one => !isNode(one) && !Array.isArray(one)) ? value.join('\n') : JSON.stringify(value);
    if (isNode(value)) return Object.entries(value).filter(([, one]) => one !== null && one !== undefined && one !== '').map(([key, one]) => `${Object.hasOwn(FIELDS, key) ? t(FIELDS[key]) : key}: ${wordOf(key, one)}`).join('\n');
    return typeof value === 'string' && value.trim() ? value : JSON.stringify(value);
  }
  const stepWords = (step, controls) => { const name = controls?.get(step.ref), { title, rows } = will({ tool: Object.hasOwn(STEPS, `act.${step.kind}`) ? 'act' : step.kind, action: null, about: name ? { name } : {}, input: step }); return [title, ...rows.map(([, value]) => value)].join(' · '); };
  /** [label, value] of each field that says what a step does. */
  const rowsOf = (input, told = new Set()) => Object.entries(input).filter(([name, value]) => !HOW.has(name) && !told.has(name) && value !== null && value !== undefined && value !== '' && !(Array.isArray(value) && !value.length))
    .map(([name, value]) => [Object.hasOwn(FIELDS, name) ? t(FIELDS[name]) : name, wordOf(name, value, controlsIn(input.target))]);
  const hostOf = url => { try { return new URL(url).hostname.replace(/^www\./, '') || undefined; } catch { return undefined; } };

  /** A step that is not done yet, as { title, why, rows }: what will be done, why Waymark asks, and what one needs to judge it. */
  function will({ tool, action, about = {}, input = {} }) {
    // What a press is aimed at may be told by its text; of a field that is what goes into it.
    const aim = tool === 'act' ? [input.name, input.target, input.find, ['click', 'hover'].includes(input.kind) && input.text, input.selector].find(one => typeof one === 'string' && one) : input.name;
    const known = { name: aim, site: hostOf(input.url), profile: input.profile, key: input.key, ...about }, name = nameOf({ tool, action, input }), [kind, why] = BY_KIND[STEPS[name]?.[1]] ?? [['用 {0}', '用 {0}', 'tool']];
    const [bare, named, of = 'name'] = WILL[name] ?? kind, thing = of === 'tool' ? tool : known[of];
    // What the title says is not said again, and the number of an element or a schedule says nothing beside its name.
    const told = new Set([...tool === 'batch' ? ['target'] : [], ...!(named && thing) ? [] : of === 'name' ? ['id', 'ref', 'target', 'name', 'find', 'selector', ...aim === input.text ? ['text'] : []] : [of]]);
    return { title: named && thing ? t(named, [thing]) : t(bare), why: why ? t(why) : '', rows: rowsOf(input, told) };
  }

  /** Of a refusal: where in this console a person finds what an AI may not set (src/core/agentSettings.ts). */
  const PERSONS = /#\/[\w-]{1,40}(?:\?[\w.%=&-]{1,200})?/;

  /** Where a step leads: { href } or { act, id } for what this page does itself. The most telling thing of it comes first. */
  function leads({ about = {}, error }) {
    const at = encodeURIComponent, [page] = PERSONS.exec(error?.message ?? '') ?? [];
    if (page) return { href: page, label: page.startsWith('#/settings') ? t('去设置里改') : t('去看看') };
    if (about.schedule) return { href: `#/schedules?open=${at(about.schedule)}`, label: t('看这个定时任务') };
    if (about.run) return { act: 'run', id: about.run, label: t('看结果') };
    if (about.recipe) return { href: `#/automations?open=${at(about.recipe)}`, label: t('看自动化') };
    if (about.page) return { act: 'page', id: about.page, label: t('看画面') };
    if (about.profile) return { href: `#/network?open=${at(about.profile)}`, label: t('看这个账号') };
    return undefined;
  }

  /** Why an answer could not be finished, or a connection does not work. {0} is the provider. */
  const TROUBLE = {
    NO_CONNECTION: '还没有接上模型。', CONNECTION_GONE: '这个对话用的连接已经移除了。选另一个模型，就接着往下做。', KEY_REFUSED: '{0} 不认这个密钥。可能复制时少了几位，也可能它已经停用了。', NO_CREDIT: '{0} 那边余额不足，所以没有回答。',
    TOO_FAST: '{0} 嫌请求太密，要等一会儿。', MODEL_GONE: '{0} 那边没有这个模型，或者这个密钥不能用它。', NO_TOOLS: '这个模型只会聊天，不会操作 Waymark。换一个就好。',
    TOO_LONG: '这个对话太长，模型装不下了。', TOO_SMALL: '这个模型一次能读的内容太少，装不下 Waymark 的工具。换一个大的；本机的模型，把上下文长度调到 32000 以上，再加载一次。', NOT_REACHED: '连不上 {0}。检查一下网络和地址；如果是这台电脑上的模型，先把它启动。', PROVIDER_DOWN: '{0} 那边出了问题，不是你的设置不对。过一会儿再试。',
    ANSWER_BROKEN: '{0} 的回答没有传完。', DECLINED: '{0} 不愿意回答这个。换个说法，或者开一个新对话。', WENT_ROUND: '它一直在重复同一步，所以停下了。', RESTARTED: 'Waymark 中途重启过。做完的都还在。',
    WRONG_ADDRESS: '这个地址有回应，但那里没有模型。去服务商的说明里找“Base URL”，换成它。', NOT_SERVED_HERE: '{0} 不给你所在的地区提供服务。换一家就好。', NOT_TAKEN: '{0} 没有接受这次请求。'
  };
  const trouble = (reason, who, message = '') => Object.hasOwn(TROUBLE, reason) ? t(TROUBLE[reason], [who || t('服务商')]) : message || t('回答没有完成。');
  /** What this Waymark itself did not do, and what a person does then (AssistantError in src/assistant/connections.ts). */
  const REFUSED = {
    ADDRESS: '这不像一个地址。它通常以 https:// 开头，例如 https://api.example.com/v1。', ADDRESS_NOT_SAFE: '地址要以 https:// 开头，里面不带账号、密码和问号。只有这台电脑上的模型可以用 http://。',
    KEY_AGAIN: '换了地址，要把密钥再填一次。原来的密钥不会发到别的地方。', KEY_SHORT: '这个密钥不完整，或者里面混进了空格和别的文字。回到服务商的页面，点复制按钮再粘贴。', KEY_MISSING: '还差密钥。',
    EXPIRED: '刚才粘贴的内容过期了，再粘贴一次。', WHOSE_KEY: '先选这个密钥是哪家的。', HEADERS: '这段配置里有不能用的请求头。去掉它们再粘贴一次。', KEY_IN_NAME: '名字、模型和地址里不能有密钥。',
    IN_USE: '有一个对话正在用这个连接。先停下它，再改。', MODEL_MISSING: '还差模型的名字。服务商的说明里有，要写得一字不差。', BUSY: '它还在做事。先停下它，再换模型。', QUESTION_OPEN: '它在等你决定上面的问题。先选一个，再接着说。',
    SECRET_IN_MESSAGE: '里面好像有密码或密钥，发出去模型和它的服务商都会看到。登录在网页的标签里做，模型的密钥在“接一个模型”里填。'
  };
  const refused = ({ reason, message }) => Object.hasOwn(REFUSED, reason ?? '') ? t(REFUSED[reason]) : message;
  /** While it waits by itself, and nobody has to do anything. */
  const pause = (reason, who) => t(reason === 'TOO_FAST' ? '{0} 嫌请求太密，等一下会自己再试' : '{0} 没有回答，等一下会自己再试', [who || t('服务商')]);
  /** What helps, as the word on a button. */
  const HELPS = { again: '再试一次', model: '换一个模型', edit: '改一改连接', new: '开一个新对话', 'set-up': '接一个模型' };
  const OPENS = { keys: '去 {0} 看密钥', credit: '去 {0} 充值' };
  const help = ({ do: act, what }, who, reason) => act === 'again' && reason === 'RESTARTED' ? t('接着做') : act === 'open' ? t(OPENS[what] || '打开 {0}', [who || t('服务商')]) : t(HELPS[act] || '再试一次');

  const NOTES = { stopped: '已停下，做完的都还在', 'summed-up': '前面的内容压缩成了摘要，好让模型记得住', 'model-changed': '换成了 {0}', resumed: '接着往下做', 'allowed-elsewhere': '已经在别处决定了' };
  const note = ({ code, values = {} }) => t(NOTES[code] || code, [values.to ?? values.name ?? values.model ?? '']);

  /** What the person looks at, for the line above the field and below their words. */
  const PLACES = { account: '账号“{0}”', tab: '标签“{0}”', task: '任务“{0}”', schedule: '定时任务“{0}”', automation: '自动化“{0}”', run: '运行记录“{0}”' };
  const PLACE_ICON = { account: 'globe', tab: 'tabs', task: 'steps', schedule: 'calendar', automation: 'play', run: 'history' };
  const place = ({ kind, title } = {}) => title && Object.hasOwn(PLACES, kind) ? { icon: PLACE_ICON[kind], text: t(PLACES[kind], [title]) } : undefined;

  window.WaymarkAssistantWords = { STEPS, KINDS, FIELDS, step, will, wordOf, leads, trouble, refused, pause, help, note, place };
})();
