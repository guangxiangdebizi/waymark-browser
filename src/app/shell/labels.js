// Shared by the Electron shell (file://) and the local cockpit pages served at /assets/labels.js.
(function (root) {
  const I = root.WaymarkI18n;
  const t = I.t;
  const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));

  const ICONS = {
    globe: '<circle cx="8" cy="8" r="5.5"/><path d="M2.5 8h11M8 2.5c1.6 1.6 2.3 3.4 2.3 5.5S9.6 11.9 8 13.5C6.4 11.9 5.7 10.1 5.7 8S6.4 4.1 8 2.5"/>',
    close: '<path d="m4 4 8 8M12 4l-8 8"/>',
    click: '<path d="M5 2.5v8.5l2.2-2 1.6 3.6 1.6-.7-1.6-3.5H12z"/>',
    fill: '<path d="M10.5 3 13 5.5 6 12.5H3.5V10z"/>',
    nav: '<path d="M3 8h9M8.5 4.5 12 8l-3.5 3.5"/>',
    back: '<path d="M13 8H4M7.5 4.5 4 8l3.5 3.5"/>',
    reload: '<path d="M13 8a5 5 0 1 1-1.5-3.55M13 2.5v3h-3"/>',
    snapshot: '<path d="M2.5 5.5v-2a1 1 0 0 1 1-1h2M10.5 2.5h2a1 1 0 0 1 1 1v2M13.5 10.5v2a1 1 0 0 1-1 1h-2M5.5 13.5h-2a1 1 0 0 1-1-1v-2"/><path d="M5.5 6.5h5M5.5 9.5h3"/>',
    read: '<path d="M4 2.5h5l3 3v8H4z"/><path d="M9 2.5v3h3M6 8.5h4M6 11h4"/>',
    tab: '<rect x="2.5" y="4" width="11" height="9" rx="1.5"/><path d="M2.5 7h11M6 4v3"/>',
    wait: '<circle cx="8" cy="8" r="5.5"/><path d="M8 5v3l2 1.5"/>',
    shield: '<path d="M8 2.5 3.5 4v4c0 2.8 2 4.6 4.5 5.5 2.5-.9 4.5-2.7 4.5-5.5V4z"/>',
    gear: '<circle cx="8" cy="8" r="2"/><path d="M8 2.5v1.5M8 12v1.5M2.5 8H4M12 8h1.5M4.1 4.1l1.1 1.1M10.8 10.8l1.1 1.1M4.1 11.9l1.1-1.1M10.8 5.2l1.1-1.1"/>',
    tag: '<path d="M2.5 8.5V3.5a1 1 0 0 1 1-1h5l5 5-6 6z"/><circle cx="5.5" cy="5.5" r=".8"/>',
    mouse: '<rect x="4.5" y="2.5" width="7" height="11" rx="3.5"/><path d="M8 5v2"/>',
    scroll: '<path d="M8 2.5v11M5 5.5l3-3 3 3M5 10.5l3 3 3-3"/>',
    key: '<rect x="2" y="4.5" width="12" height="7" rx="1.5"/><path d="M4.5 7h1M7.5 7h1M10.5 7h1M5 9.5h6"/>',
    clip: '<rect x="4" y="3.5" width="8" height="10" rx="1.5"/><path d="M6 3.5V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v.5"/>',
    power: '<path d="M8 2.5V8M5 4.2a5 5 0 1 0 6 0"/>',
    hover: '<circle cx="8" cy="8" r="2"/><circle cx="8" cy="8" r="5.5"/>'
  };
  const icon = name => `<svg viewBox="0 0 16 16">${ICONS[name] || ICONS.globe}</svg>`;

  const CHALLENGE_LABEL = {
    detected: t("已发现"), ocr_running: t("本地 OCR 识别中"), ai_recovery_required: t("等待 AI 处理"), human_required: t("需要你接管"),
    human_takeover: t("你正在处理"), resolved_unverified: t("已通过（待确认结果）"), failed: t("失败"), cancelled: t("已取消")
  };
  const CHALLENGE_TONE = { detected: 'info', ocr_running: 'info', ai_recovery_required: 'warn', human_required: 'warn', human_takeover: 'info', resolved_unverified: 'ok', failed: 'bad', cancelled: '' };
  const CHALLENGE_DETAIL = {
    'Generic text/image challenge detected': t("检测到文字图片验证码"),
    'Slider challenge detected': t("检测到滑块验证"),
    'Ordered-click challenge detected': t("检测到按顺序点选验证"),
    'Local ddddocr slider attempt started': t("本地 ddddocr 正在处理滑块"),
    'Local ddddocr ordered-click attempt started': t("本地 ddddocr 正在处理点选"),
    'Challenge disappeared after OCR slider drag; verify the business result': t("滑块拖动后验证消失，请确认业务结果"),
    'Challenge disappeared after OCR ordered clicks; verify the business result': t("按顺序点选后验证消失，请确认业务结果"),
    'Challenge remains after the local slider attempt': t("滑块尝试后验证仍在，转交 AI"),
    'Challenge remains after the local ordered-click attempt': t("点选尝试后验证仍在，转交 AI"),
    'Automatic solving disabled': t("未开启自动处理，转交 AI"),
    'Local attempt budget used up': t("本地尝试次数已用完，转交 AI"),
    'Interactive or unrecognized challenge signal detected': t("检测到交互式或无法识别的验证"),
    'Local ddddocr attempt started': t("本地 ddddocr 正在识别"),
    'OCR returned an empty answer': t("OCR 没有识别出内容，转交 AI"),
    'Challenge elements changed before OCR': t("识别前验证码元素发生变化，转交 AI"),
    'OCR answer filled; automatic submit disabled': t("OCR 已填入答案（未开启自动提交）"),
    'Challenge disappeared after OCR; verify the business result': t("OCR 提交后验证码消失，请确认业务结果"),
    'Challenge remains after the single OCR attempt': t("OCR 尝试后验证码仍在，转交 AI"),
    'Challenge type requires AI recovery': t("这类验证需要 AI 处理"),
    'AI recovery attempt failed': t("AI 这次没处理成功，还会再试"),
    'AI recovery budget exhausted': t("AI 尝试次数已用完，需要你来处理"),
    'AI reported challenge resolved; business result still requires verification': t("AI 报告已通过，业务结果仍需确认"),
    'Automation paused for human takeover': t("已暂停这个页面的自动化，等你处理"),
    'Human completed challenge; verify the business result before continuing': t("你已完成验证，继续前请确认业务结果"),
    'Origin changed during takeover; checkpoint invalidated': t("接管期间站点发生变化，断点已失效"),
    'Updated from local audit cockpit': t("在本地面板中更新"),
    'Cancelled': t("已取消")
  };
  const challengeDetail = text => CHALLENGE_DETAIL[text]
    || String(text ?? '').replace(/^OCR unavailable or failed: /, t("本地 OCR 不可用或识别失败：")).replace(/^Local [\w-]+ attempt failed: /, t("本地处理失败："));
  const KIND_LABEL = { text_image: t("文字图片验证码"), slider: t("滑块验证"), click_sequence: t("按顺序点选验证"), interactive: t("交互式验证"), unknown: t("未知类型验证") };
  const STATUS_LABEL = { success: t("成功"), failure: t("失败"), started: t("进行中"), info: t("记录") };
  const ACT_ACTIONS = ['click', 'hover', 'fill', 'select', 'type', 'paste', 'copy', 'press', 'scroll', 'navigate', 'tabs.new', 'tabs.close', 'snapshot', 'read'];

  function host(url) {
    try { const parsed = new URL(url); return parsed.protocol.startsWith('http') ? parsed.host + (parsed.pathname.length > 1 ? parsed.pathname : '') : url; }
    catch { return url || ''; }
  }
  function formatSize(value) {
    if (!value) return t("0 字符");
    return value > 1e6 ? (value / 1e6).toFixed(1) + ' MB' : value > 1e3 ? (value / 1e3).toFixed(1) + t(" K 字符") : value + t(" 字符");
  }

  // ctx: { home?: string, api?: string } lets local pages be named instead of shown as 127.0.0.1 URLs.
  function place(event, ctx = {}) {
    const url = event.after?.url || event.before?.url || '';
    if (!url || url.startsWith('about:blank')) return '';
    if (ctx.home && url.startsWith(ctx.home)) return t("新标签页");
    if (ctx.api && url.startsWith(ctx.api)) return t("Waymark 本地页");
    const title = event.after?.title || event.before?.title;
    return (title ? title + ' · ' : '') + host(url);
  }

  /**
   * Who set a run of a schedule off, or stopped it (src/schedules/starter.ts): [in a word, as a sentence]. A record from
   * before 0.37 says only whether it was by hand.
   */
  function starter(by) {
    const name = by?.name, whole = { console: t("你在控制台启动"), cli: t("你在命令行启动") };
    return ({
      clock: () => [t("到点"), t("到点自动运行")], 'catch-up': () => [t("补跑"), t("错过了时间，之后补跑")],
      after: () => [t("接着"), t("“{0}”结束后自动运行", [name || t("另一个定时任务")])], files: () => [t("新文件"), t("来了 {0} 个文件，自动运行：{1}", [by.count ?? 1, name || ''])],
      person: () => [t("你"), whole[by.via] || t("你启动的")], agent: () => [name || 'AI', t("{0} 启动", [name || 'AI'])],
      trigger: () => [name || t("程序"), name ? t("用“{0}”的令牌启动", [name]) : by.via === 'cli' ? t("由命令行程序启动") : t("由这台电脑上的程序启动")]
    }[by?.by] || (() => ['', '']))();
  }
  const stopper = by => by?.by === 'person' ? t("你停的") : by ? t("{0} 停的", [starter(by)[0]]) : '';

  function describe(event, ctx = {}) {
    const target = event.target || {};
    const detail = event.detail || {};
    const ref = target.ref ? t(" · 元素 {0}", [target.ref]) : '';
    switch (event.action) {
      case 'navigate': {
        const map = { back: ['back', t("后退")], forward: ['nav', t("前进")], reload: ['reload', t("刷新页面")] };
        if (map[target.action]) return { icon: map[target.action][0], what: map[target.action][1] };
        return { icon: 'nav', what: t("打开 ") + (ctx.home && String(target.url || '').startsWith(ctx.home) ? t("新标签页") : host(target.url)) };
      }
      case 'click': return { icon: 'click', what: t("点击") + ref };
      case 'hover': return { icon: 'hover', what: t("悬停") + ref };
      case 'fill': return { icon: 'fill', what: t("填写 {0} 个输入框", [target.fields?.length ?? '']) };
      case 'select': return { icon: 'fill', what: t("选择下拉选项") + ref };
      case 'type': return { icon: 'key', what: t("输入 {0} 个字符", [target.valueLength ?? '']) + ref };
      case 'paste': return { icon: 'clip', what: t("粘贴 {0} 个字符", [target.valueLength ?? '']) + ref };
      case 'copy': return { icon: 'clip', what: t("复制内容") + ref };
      case 'press': return { icon: 'key', what: t("按键 ") + (target.key || '') };
      case 'scroll': return { icon: 'scroll', what: t("滚动") + ({ up: t("向上"), down: t("向下"), left: t("向左"), right: t("向右") }[target.direction] || t("向下")) };
      case 'snapshot': return { icon: 'snapshot', what: t("页面快照 · {0} 个可交互元素", [target.refCount ?? 0]) };
      case 'read': return { icon: 'read', what: t("读取页面{0} · {1}", [detail.format === 'html' ? ' HTML' : t("文字"), formatSize(detail.sourceLength ?? detail.textLength)]) };
      case 'wait': return { icon: 'wait', what: t("等待{0}{1}", [target.for === 'time' ? t(" {0} 毫秒", [target.value]) : `“${String(target.value ?? '').slice(0, 30)}”`, detail.matched === false ? t("（超时）") : '']) };
      case 'tabs.new': return { icon: 'tab', what: t("新建标签页") };
      case 'tabs.close': return { icon: 'tab', what: t("关闭标签页") };
      case 'tabs.active': return { icon: 'tab', what: t("切换标签页") };
      case 'tabs.list': return { icon: 'tab', what: t("查看标签页列表 · {0} 个", [detail.count ?? 0]) };
      case 'mouse.ambient': return { icon: 'mouse', what: t("鼠标游走（未点击）") };
      case 'idle.click': return { icon: 'mouse', what: t("思考间隙点了一下空白处") };
      case 'idle.scroll': return { icon: 'scroll', what: t("思考间隙滚动页面，已复原") };
      case 'idle.visit': return { icon: 'nav', what: t("思考间隙打开 {0} 后返回", [host(detail.visited)]) + (detail.restored && detail.restored !== 'intact' ? t("（页面已重新加载）") : '') };
      case 'session.named': return { icon: 'tag', what: t("开始会话 “") + (detail.name || event.session) + '”' };
      case 'settings.clipboard': return { icon: 'gear', what: t("剪贴板切换为") + ({ 'action.clipboard.virtual': t("隔离模式"), 'action.clipboard.system': t("系统全局") }[detail.provider] || ' ' + detail.provider) };
      case 'settings.pointer': return { icon: 'gear', what: t("鼠标轨迹模型切换为 ") + detail.provider };
      case 'settings.keyboard': return { icon: 'gear', what: t("键盘输入切换为 ") + detail.provider };
      case 'settings.ocr': return { icon: 'gear', what: t("验证码识别切换为 ") + detail.provider };
      case 'settings.pacing': return { icon: 'gear', what: t("操作节奏切换为 ") + detail.provider };
      case 'settings.idle': return { icon: 'gear', what: t("空闲行为切换为 ") + detail.provider };
      case 'settings.ambientMouse': return { icon: 'gear', what: t("自主鼠标游走") + ' · ' + (detail.enabled ? t("开启") : t("关闭")) };
      case 'settings.idle_gating': return { icon: 'gear', what: t("更新了空闲行为的保护设置") };
      case 'idle.skip': return { icon: 'mouse', what: detail.reason === 'live console' ? t("识别到在线控制台，已停止空闲行为") : t("跳过了一次空闲行为") };
      case 'page.dialog': return { icon: 'tab', what: t(detail.repeated ? "网页反复弹出对话框" : { alert: "网页弹出提示", confirm: "网页请求确认", prompt: "网页请求输入", beforeunload: "离开网页前的确认" }[detail.type] || "网页弹出提示")
        + (detail.message ? ` “${detail.message}”` : '') + (detail.repeated ? ` × ${detail.repeated}` : ` · ${t({ accepted: "已接受", dismissed: "已拒绝", closed: "已自行关闭" }[detail.answer] || "已拒绝")}`) };
      case 'site.permission': return { icon: 'shield', what: t("网站想使用这台电脑的功能") + ` · ${host(detail.site)} · ${detail.by === 'nobody' ? t("没人能回答，当作不同意") : detail.allowed ? t("已允许") : t("未允许")}` };
      case 'settings.instance': return { icon: 'gear', what: detail.name ? t('把 {0} 端口的 Waymark 叫做“{1}”', [detail.port, detail.name]) : t('去掉了 {0} 端口的 Waymark 的名字', [detail.port]) };
      case 'settings.control': return { icon: 'gear', what: detail.paused ? t("用户暂停了 AI") : t("用户恢复了 AI") };
      case 'safety.confirm': return { icon: 'shield', what: t("你回答了 AI 的确认请求") + ' · ' + ({ allow: t("允许"), deny: t("拒绝"), 'deny-takeover': t("已拒绝并接管"), timeout: t("没人回答，当作不同意"), cancelled: t("已取消") }[detail.decision] || detail.decision) };
      case 'tasks.claim': return { icon: 'tag', what: detail.object ? t("占用了 ") + detail.object : t("你改了一项占用") };
      case 'tasks.conflict': return { icon: 'shield', what: t("发现别的任务也在用，先停下没有提交") };
      case 'safety.site_risk': return { icon: 'shield', what: t("网站好像在限制访问，已记录") };
      case 'control.changed': return { icon: 'gear', what: t("你接手过，AI 停下了接手前的旧操作") };
      case 'settings.ui_config': return { icon: 'gear', what: t("更新了界面模式与适配配置") };
      case 'settings.ui_behavior_cleared': return { icon: 'gear', what: t("清空了本机界面习惯统计") };
      case 'system/lifecycle': return { icon: 'power', what: t("系统生命周期状态切换") + (detail.state ? ` · ${detail.state}` : '') };
      case 'system/stalled': return { icon: 'power', what: t(detail.cause === 'memory' ? "这台电脑内存不足，Waymark 停顿了 {0} 秒" : "这台电脑太忙，Waymark 停顿了 {0} 秒", [Math.round((detail.lostMs || 0) / 1000)]) };
      case 'audit.retention': return { icon: 'gear', what: t(detail.folder === 'screens' ? "已删除 {0} 张最旧的截图（{1}）" : detail.folder === 'schedules' ? "已删除 {0} 次旧定时运行的结果文件（{1}）" : detail.folder === 'schedule-runs' ? "已删除 {0} 次旧定时运行的记录（{1}）" : "已删除 {0} 份最旧的页面快照（{1}）", [detail.removed || 0, detail.setting || '']) };
      case 'storage.copies': return { icon: 'gear', what: t("清理了 {0} 个旧版本和更新备份", [detail.removed || 0]) };
      case 'cdp.external.lease': return { icon: 'power', what: t("外部程序开始驱动这个配置") };
      case 'cdp.external.navigate': return { icon: 'nav', what: t("外部程序打开了页面") + (detail.url ? ' · ' + host(detail.url) : '') };
      case 'cdp.external.input': return { icon: 'click', what: t("外部程序操作了页面") };
      case 'cdp.external.script': return { icon: 'globe', what: t("外部程序执行了脚本") };
      case 'cdp.external.upload': return { icon: 'clip', what: t("外部程序选择了文件") };
      case 'cdp.external.cookies': return { icon: 'globe', what: t("外部程序读写了 Cookie") };
      case 'cdp.external.command': return { icon: 'globe', what: t("外部程序发送了浏览器指令") };
      case 'cdp.external.end': return { icon: 'power', what: t("外部程序已结束") };
      case 'signin.use': return { icon: 'key', what: ({ signed_in: t("用保存的登录进入了 {0}", [detail.site]), refused: t("{0} 没接受保存的登录", [detail.site]), needs_code: t("{0} 还要验证码，等你来填", [detail.site]), not_sent: t("{0} 的页面还没有提交登录，它要先做别的事（比如勾选同意）", [detail.site]) }[detail.outcome] || t("在 {0} 填了保存的登录，结果不明", [detail.site])) };
      case 'signin.save': return { icon: 'key', what: t("保存了 {0} 的登录", [detail.site]) };
      case 'signin.edit': case 'signin.settings': return { icon: 'key', what: t("你改了保存的登录") };
      case 'schedule.run': return { icon: 'globe', what: t("定时任务“{0}”开始运行", [detail.name]) + ' · ' + starter(detail.startedBy)[1] };
      case 'schedule.stop': return { icon: 'globe', what: t("停止了定时任务“{0}”", [detail.name]) + ' · ' + stopper(detail.stoppedBy) };
      case 'schedule.save': return { icon: 'gear', what: detail.created ? t("新建了定时任务“{0}”", [detail.name]) : t("修改了定时任务“{0}”", [detail.name]) };
      case 'schedule.pause': return { icon: 'gear', what: t("暂停了定时任务“{0}”", [detail.name]) };
      case 'schedule.resume': return { icon: 'gear', what: t("恢复了定时任务“{0}”", [detail.name]) };
      case 'schedule.trash': return { icon: 'gear', what: t("把定时任务“{0}”移到了回收站", [detail.name]) };
      case 'schedule.restore': return { icon: 'gear', what: t("从回收站还原了定时任务“{0}”", [detail.name]) };
      case 'schedule.purge': return { icon: 'gear', what: t("彻底删除了定时任务“{0}”", [detail.name]) };
      case 'browser.launch': return { icon: 'power', what: t("浏览器启动") };
      default:
        if (event.action.startsWith('challenge.')) {
          const step = event.action.slice(10);
          const steps = { detected: t("发现验证码"), input: t("已整理验证画面给 ddddocr"), ocr_filled: t("OCR 已填入答案"), automation_blocked: t("验证未完成，拦下了 AI 操作"), detection_deferred: t("页面跳转中，稍后再检测") };
          return { icon: 'shield', what: t("验证挑战 · ") + (CHALLENGE_LABEL[step] || steps[step] || step) };
        }
        return { icon: 'globe', what: event.action };
    }
  }

  const relative = new Intl.RelativeTimeFormat(I.locale, { numeric: 'always' });
  /** How long ago; from an hour on the time, with its day unless that is today's or stands above (`underDay`). */
  function when(ts, underDay) {
    const time = Date.parse(ts);
    const diff = (Date.now() - time) / 1000;
    if (diff < 10) return t("刚刚");
    if (diff < 60) return relative.format(-Math.floor(diff), 'second');
    if (diff < 3600) return relative.format(-Math.floor(diff / 60), 'minute');
    return I.at(time, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', ...(underDay || I.day(time) === I.day(Date.now()) ? {} : { month: 'short', day: 'numeric' }) });
  }
  function dayLabel(ts) {
    const day = I.day(ts), today = I.day(Date.now());
    if (day === today) return t("今天");
    if (day === new Date(Date.parse(today) - 864e5).toISOString().slice(0, 10)) return t("昨天");
    return I.at(ts, { month: 'long', day: 'numeric', weekday: 'short' });
  }

  // Drops "started" rows that already have a matching completion, so each action shows once. Input is newest first.
  function collapseStarted(events) {
    const completed = new Map();
    const result = [];
    for (const event of events) {
      const key = `${event.pageId ?? ''}|${event.action}`;
      if (event.status === 'success' || event.status === 'failure') completed.set(key, (completed.get(key) || 0) + 1);
      if (event.status === 'started') {
        if (completed.get(key)) { completed.set(key, completed.get(key) - 1); continue; }
        if (Date.now() - Date.parse(event.timestamp) > 120000) continue;
      }
      result.push(event);
    }
    return result;
  }

  // Task steps (/api/tasks/:id steps[].text, src/tasks/api.ts) and a task's current step (src/mcp/server.ts) arrive as
  // English: a fixed verb, then optionally ": " or " " and the page title. Shown in the UI language; unknown text as is.
  const STEP_VERBS = {
    'Connected the AI client': t("连接了 AI 客户端"), 'Named the task': t("给任务命名"), 'Opened a tab': t("新建标签页"),
    'Closed a tab': t("关闭标签页"), 'Switched tabs': t("切换标签页"), 'Accessed a tab owned by another task': t("动了其他任务的标签"),
    'Claimed an object': t("占用了 ").trim(), 'Stopped because another task uses this too': t("发现别的任务也在用，先停下没有提交"),
    'Asked for your yes': t("你回答了 AI 的确认请求"), 'Noticed that the site limits access': t("网站好像在限制访问，已记录"),
    'Stopped an old call: a person had taken control since it began': t("你接手过，AI 停下了接手前的旧操作"),
    'Opened the page': t("打开页面"), 'Read the page': t("读取页面"), 'Inspected the page': t("查看页面"), 'Captured a screenshot': t("截图"),
    Clicked: t("点击"), 'Filled a field': t("填写输入框"), 'Typed into a field': t("输入文字"), 'Selected an option': t("选择下拉选项"),
    'Pressed a key': t("按键"), Scrolled: t("滚动"), Hovered: t("悬停"), Dragged: t("拖动"),
    'Requested human help': t("请你帮忙"), 'Waited for human help': t("等你处理"),
    // 0.9 tools (src/tasks/stepLabels.ts)
    'Searched the page': t("搜索页面"), 'Selected files for upload': t("选择上传文件"), 'Compared page snapshots': t("比较页面快照"),
    'Managed tab groups': t("管理标签组"), 'Saved a skill': t("保存技能"), 'Looked up skills': t("查阅技能"),
    'Recorded a skill run': t("记录技能使用"), 'Saved the page as PDF': t("页面存为 PDF"), 'Managed browser windows': t("管理浏览器窗口"),
    'Searched browsing history': t("搜索浏览记录"),
    'Started a schedule': t("启动定时任务"), 'Stopped a schedule': t("停止定时任务"), 'Changed a schedule': t("修改定时任务"), 'Paused a schedule': t("暂停定时任务"), 'Resumed a schedule': t("恢复定时任务"),
    'Moved a schedule to the trash': t("把定时任务移到回收站"), 'Restored a schedule': t("从回收站还原定时任务"), 'Deleted a schedule for good': t("彻底删除定时任务"),
    // Other programs over a DevTools lease (src/tasks/stepLabels.ts)
    'An external program took over the profile': t("外部程序开始驱动这个配置"), 'An external program opened a page': t("外部程序打开了页面"),
    'An external program used the page': t("外部程序操作了页面"), 'An external program ran scripts': t("外部程序执行了脚本"),
    'An external program chose files': t("外部程序选择了文件"), 'An external program used cookies': t("外部程序读写了 Cookie"),
    'An external program sent a browser command': t("外部程序发送了浏览器指令"), 'The external program is done': t("外部程序已结束"),
    // MCP calls no browser event covers keep the tool's name
    'Ran page script': t("执行页面脚本"),
    'Checked profile': t("检查环境配置"),
    'Managed cookies': t("管理 Cookie"),
    'Downloaded file': t("下载文件"),
    'Checked challenge': t("处理页面验证"),
    'Waited on page': t("等待页面就绪"),
    'Ran micro-action batch': t("运行微动作批处理"),
    'Managed browser profiles': t("管理配置与设备指纹"),
    tabs: t("管理标签页"), act: t("操作页面")
  };
  const NOW_VERBS = {
    'Opening a tab': t("新建标签页"), 'Managing tabs': t("管理标签页"), 'Operating on the page': t("操作页面"), 'Operating on': t("操作"),
    Inspecting: t("查看页面"), Reading: t("读取页面"), Navigating: t("打开页面"), Opening: t("打开")
  };
  const NOW_PREFIXES = Object.keys(NOW_VERBS).sort((a, b) => b.length - a.length);
  function stepText(text) {
    const value = String(text ?? '');
    if (!value || I.locale === 'en') return value;
    const colon = value.indexOf(': ');
    const head = colon > 0 ? value.slice(0, colon) : value;
    if (STEP_VERBS[head]) return colon > 0 ? STEP_VERBS[head] + ' · ' + value.slice(colon + 2) : STEP_VERBS[head];
    const failed = /^([\w.]+) failed$/.exec(value);
    if (failed) return t("{0} 失败", [failed[1]]);
    for (const prefix of NOW_PREFIXES) {
      if (value === prefix) return NOW_VERBS[prefix];
      if (value.startsWith(prefix + ' ')) return NOW_VERBS[prefix] + ' · ' + value.slice(prefix.length + 1);
    }
    return value;
  }

  function taskName(name) {
    if (!name) return '';
    if (name === 'External program (DevTools)') return t("外部程序（DevTools）");
    if (name === 'Browsing') return t("浏览网页");
    if (name.startsWith('Browsing ')) return t("浏览 {0}", [name.slice(9)]);
    return name;
  }

  /** What an account is called, everywhere: as somebody named it, and the one that is there from the beginning by its own word. */
  function account(name, known = []) {
    const own = known.find(one => one.name === (name || 'default'));
    return !name || name === 'default' || own?.isDefault ? t('默认账号') : own?.label || name;
  }

  root.AgentLabels = { esc, icon, host, account, starter, stopper, place, describe, stepText, taskName, when, dayLabel, collapseStarted, formatSize, challengeDetail, CHALLENGE_LABEL, CHALLENGE_TONE, KIND_LABEL, STATUS_LABEL, ACT_ACTIONS };
})(typeof window !== 'undefined' ? window : globalThis);
