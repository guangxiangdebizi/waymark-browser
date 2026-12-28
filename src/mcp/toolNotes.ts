/**
 * What each tool is for and what it gives back, in a line each, for a model that does not have it in its list (#184).
 * `discover` shows these lines and searches them together with `words`: what a person or a model may call the thing, in
 * English and Chinese, the usual word of each language first. tests/mcp_tool_budget.test.ts fails while a registered tool has no entry.
 */
export interface ToolNote { purpose: string; returns: string; words: string }

export const TOOL_NOTES: Readonly<Record<string, ToolNote>> = {
  tabs: { purpose: 'List, open, show and close tabs; claim a draft or basket for this task.', returns: 'Tabs under mine, otherAgents and user, or the tab that was opened, shown or closed.', words: 'tab open close switch reconnect claim release hold lock 标签页 标签 打开 新建 关闭 切换 列出 占用 释放' },
  navigate: { purpose: 'Open an address in a tab, go back, forward or reload.', returns: 'The tab with url and title, and partial, slowResources or a download where that happened.', words: 'goto url address visit website back forward reload refresh 网址 打开网页 访问 导航 跳转 后退 前进 刷新' },
  snapshot: { purpose: 'See the interactive elements of a page, with refs to act on.', returns: 'Lines with ref, role, label and state, and a snapshot id.', words: 'accessibility elements buttons links refs structure 快照 元素 按钮 链接 页面结构 控件' },
  read: { purpose: 'Read the text or HTML of a page, all of a long list or document too, or values from each item of a list.', returns: 'Text with a typed outcome and nextOffset where there is more; with fields, items with their sources.', words: 'list table fields values virtual infinite scroll feed spreadsheet whole 列表 表格 字段 长列表 滚动加载 虚拟列表 全文 text content article html markdown extract scrape 读取 正文 内容 文章 提取 抓取 网页文字' },
  act: { purpose: 'Click, type, fill, scroll, drag and other actions on a page, or a visual guide on it.', returns: 'What was done and what changed on the page.', words: 'click button type fill press key scroll hover paste copy select drag slider annotate 点击 按钮 输入 填写 表单 按键 滚动 悬停 粘贴 选择 拖动 滑块 标注' },
  batch: { purpose: 'Several page actions in one call.', returns: 'The result of each step, and where it stopped.', words: 'sequence steps macro multiple 批量 多步 连续操作 一次执行' },
  wait: { purpose: 'Wait for a time, a text, an element, an address or a challenge to pass.', returns: 'matched, waitedMs, url and title.', words: 'sleep delay until appear pause 等待 延时 出现 消失' },
  screenshot: { purpose: 'Take a picture of a tab.', returns: 'The path, width and height of the picture, and the picture itself with inline.', words: 'image picture capture png jpeg 截图 截屏 图片 画面' },
  upload: { purpose: 'Put files into a file input or an open file chooser.', returns: 'The files that were selected and where.', words: 'file attach chooser input 上传 文件 附件 选择文件' },
  download: { purpose: 'Download a file with the cookies of a tab, or save collected rows as a spreadsheet; list, read, delete.', returns: 'id, name, bytes, sha256, contentType, scan and executable; list and get return what was saved.', words: 'save file fetch attachment export table rows spreadsheet excel xlsx csv 下载 保存 文件 表格 电子表格 导出表格' },
  grep: { purpose: 'Search the text or the elements of a tab.', returns: 'Numbered lines that match, and the total.', words: 'search find text regex pattern 搜索 查找 页面搜索 正则' },
  request_human_help: { purpose: 'Ask the person at the Waymark window for help.', returns: 'The request with its id and status.', words: 'person operator login captcha approval takeover 人工 求助 帮助 接管 请人 审批' },
  await_human_help: { purpose: 'Wait for the answer to a help request, or cancel it.', returns: 'The request with its status, and whether the account must be checked.', words: 'person operator resolved cancel 人工 等待 求助 结果 取消' },
  discover: { purpose: 'Find tools that this connection does not list, read their fields and call them.', returns: 'Matching tools, one tool with its fields, or the result of the tool that was called.', words: 'tools search help capability more 工具 发现 查找工具 更多功能 能力' },

  auth_status: { purpose: 'Is this browser signed in to these sites?', returns: 'For each site: state, confidence, method, evidence and when the session ends.', words: 'login signed in logged session account 登录 登录状态 已登录 账号 会话 登陆' },
  cookies: { purpose: 'Export or import cookies, or take over the sign-ins of another browser on this computer.', returns: 'The cookies, how many were added or skipped, or the browsers they can come from.', words: 'cookie login session export import transfer chrome edge 导出 导入 迁移 登录 账号 会话 登陆' },
  challenge: { purpose: 'See and advance CAPTCHA and other challenge jobs.', returns: 'The jobs, or one job with its state and next step.', words: 'captcha verification robot recaptcha turnstile ocr 验证码 人机验证 挑战 滑块验证 识别' },
  evaluate: { purpose: 'Run a JavaScript expression in a page.', returns: 'The result as JSON.', words: 'javascript js script execute code dom console 执行脚本 代码 页面脚本' },
  pdf: { purpose: 'Print the current tab to a PDF.', returns: 'The path of the file on the server and its size.', words: 'print document paper export a4 打印 导出 文档' },
  windows: { purpose: 'Arrange browser windows, list desktop windows or open and close task windows.', returns: 'Windows and placement results.', words: 'window arrange grid columns cascade desktop screen separate local html preview 窗口 平铺 排列 层叠 新窗口 桌面 本地文件 预览' },
  tab_groups: { purpose: 'List task groups, name and color your own, move your tabs in or out.', returns: 'The groups with their tab ids.', words: 'group color organize collapse 分组 标签组 颜色 整理' },
  scripts: { purpose: 'Turn repeated work into a script with named inputs, prove it on a new tab, and run it.', returns: 'The script and its state, or how the run went; when a page has changed, the steps left to do.', words: 'replay macro automation record repeat workflow template parameters inputs learn 脚本 回放 录制 重复 自动化 宏' },
  skills: { purpose: 'Save how a task was done, and read saved skills.', returns: 'The skills with sites and run counts, or one SKILL.md.', words: 'skill playbook recipe reuse knowledge 技能 经验 复用 保存做法' },
  whoami: { purpose: 'Who Waymark takes this connection for, with its task and group.', returns: 'Client, task id, group id, isolation, state of the browser and build version.', words: 'identity session version isolation agent 身份 会话 版本 我是谁 任务' },
  name_session: { purpose: 'Name this task and label your window or worker.', returns: 'The name and how the agent was identified.', words: 'rename label title task session 命名 任务名 标记 会话名' },
  diff: { purpose: 'Compare a tab with its last capture. Deprecated: snapshot with since:"last" does the same.', returns: 'Added, removed and changed snapshot lines, or the whole snapshot the first time.', words: 'compare changes delta 对比 比较 变化 差异' },

  profiles: { purpose: 'Browser profiles: list, configure (proxy, location, device, engine), health, retire, delete.', returns: 'The profiles with proxy, engine and device, their health, or what was changed.', words: 'account identity persona fingerprint device proxy cookie jar multiple 账号 多账号 档案 配置文件 身份 指纹 设备 代理' },
  network: { purpose: 'The proxy pool: subscriptions, nodes, and which profile leaves through which.', returns: 'Feeds, nodes with delays, and the exit of each profile.', words: 'proxy node ip exit vpn subscription region country rotate 代理 节点 出口 订阅 地区 换IP 网络 线路' },
  schedules: { purpose: 'Recurring visits, workflow modules, and ready-made strategies that watch lists, accounts, words, prices and pages.', returns: 'Plans with their revision, their runs, the result of a run, and what was collected.', words: 'cron timer recurring schedule periodic monitor daily export excel csv collect scrape strategy trending hot list creator account price change 定时 计划 任务计划 周期 每天 监控 自动运行 导出 采集 策略 热榜 热搜 账号 达人 价格 改动' },
  instance: { purpose: 'What this Waymark keeps on disk, past upgrades, and its health.', returns: 'Everything stored with place and count, or the state of browser, tabs and processes.', words: 'storage disk upgrade health status memory process data 存储 升级 健康 状态 内存 数据 进程' },
  audit: { purpose: 'Read the ledger of actions, and what sites received, answered or refused (network record, HAR).', returns: 'Ledger entries, requests, a report on a site, or one field of a kept answer.', words: 'log ledger trace record provenance event request response network traffic api json capture error har fingerprint 审计 日志 溯源 操作记录 账本 网络请求 响应 接口 抓包 错误 指纹 采集' },
  history: { purpose: 'Search the pages this task visited, closed tabs included.', returns: 'Visits with time, title and address, newest first.', words: 'visited pages browsing past earlier 历史 浏览记录 访问记录 看过' },
  stats: { purpose: 'Totals of work done, success rates and estimated tokens.', returns: 'Metrics by agent and tool, failures and suggestions.', words: 'statistics insights metrics usage summary report 统计 用量 成功率 报告 汇总' },
  report_usage: { purpose: 'Tell Waymark the model tokens this session spent.', returns: 'ok.', words: 'token cost spend billing 令牌用量 费用 上报 花费' },
  traces: { purpose: 'Summarize or export training trajectories from the ledger, redacted.', returns: 'Counts, or the file that was written.', words: 'training dataset sft dpo trajectory export 训练数据 轨迹 导出' },
  capabilities: { purpose: 'List the local providers behind Waymark, with versions and what leaves the computer.', returns: 'Providers with version and data egress.', words: 'provider version privacy egress ocr clipboard 能力 提供者 版本 隐私 数据外发' },
  plugins: { purpose: 'Workflow plugins, capability slots and circuit breakers of profiles.', returns: 'Plugins, slots or breakers, or what was changed.', words: 'extension workflow slot module breaker install 插件 扩展 工作流 插槽 熔断' },
  ui_config: { purpose: 'See or change the layout of Waymark\'s own window.', returns: 'The configuration, the options there are, or suggestions.', words: 'interface layout toolbar preset theme settings appearance 界面 布局 工具栏 设置 外观' },

  save_skill: { purpose: 'Old name of skills with action "save".', returns: 'The new SKILL.md and its metadata.', words: '' },
  list_skills: { purpose: 'Old name of skills with action "list" or "get".', returns: 'The skills, or one SKILL.md.', words: '' },
  mark_skill_run: { purpose: 'Old name of skills with action "mark_run".', returns: 'The metadata of the skill.', words: '' }
};
