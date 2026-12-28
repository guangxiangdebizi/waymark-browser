# Waymark 0.9 前端交付说明

[English](frontend-0.9-CHANGES.md)

> **2026-12-27 · 0.40.2** — 本文记录 0.9 交付包和当时的假设。现有界面支持九种语言，分别加载语言文件。`/insights` 现重定向到 `/home#/insights`。`nextBefore` 可能含任务 ID，需原样传回。测试通知请用 `POST /api/notifications/test` 并指定 `channel`。

范围：DESIGN_0.9 第 3 节（控制台 SPA、浏览器外壳）以及 1.3/1.4 的接管条、描边和胶囊。基线是 0.8.0 的前端源码。zip 内按仓库相对路径放置，直接覆盖到仓库根目录即可。

## 1. 怎么预览和验收

| 方式 | 说明 |
|---|---|
| `preview/preview.html` | 控制台静态预览：所有脚本和 mock 数据都已内联，双击即可打开。路由有 `#/`、`#/history`、`#/history/f4n6b0yt`（失败任务）、`#/history/t7k2m9qa`（进行中）、`#/skills`、`#/agents`、`#/settings`。语言用 `?lang=en`；深浅色跟随系统，或在设置页切换。 |
| `preview/preview-shell.html` | 外壳静态预览，`agentShell` 由 mock-bridge 模拟。参数：`?tabs=10` 或 `?tabs=40`（标签数），`&active=8`（激活第几个），`&panel=0`（关闭侧边面板），`&lang=en`。页面区域是一张画出来的假网页，用来展示 insets、描边和接管条的效果。 |
| `http://127.0.0.1:<port>/home?mock=1` | 接上真实 server 后的纯前端预览，读 `src/web/mock/*.json`。只有在 `src/web/mock` 存在时才提供（开发环境）。 |
| `npx tsx scripts/build-preview.ts [outDir]` | 重新生成上面两个 preview 文件，默认输出到 `dist/preview/`。 |
| `python3 tests/preview/strip_acceptance.py dist/preview/preview-shell.html` | 标签条验收脚本，对应 DESIGN 第 5 节第 1 条，在 1440px 和 900px 两种宽度下各跑一遍。我这边结果是 23/23 通过。 |
| `screenshots/*.png` | 我用 headless Chrome 截的图，覆盖控制台各页（浅色/深色/英文/900px）和外壳的 10 标签、40 标签、接管条、所有标签弹层、900px 深色。 |

## 2. 文件清单

| 路径 | 状态 | 内容 |
|---|---|---|
| `src/web/console.ts` | 新增 | `consoleHtml(language, options)`：输出控制台的 HTML 框架和全部 CSS（浅色、深色、跟随系统三套变量，`html[data-theme]` 可强制指定；窄于 860px 时左侧导航变为顶栏）。页面里的内容由 console.js 渲染。 |
| `src/web/consoleRoutes.ts` | 新增 | `mountConsole(app, config)`：注册 `GET /home`（控制台，同时是新标签页）、`/assets/console.js`、`/assets/clients.js`、`/assets/mock/:name`（仅开发环境）。另外把 `/agents`、`/audit` 重定向到 `/home#/history`，`/insights` 重定向到 `/home#/`。带 `?classic=1` 时仍打开 0.8 的旧页面，保留一个版本。 |
| `src/web/consoleApi.ts` | 新增 | 前端理解的第 2 节 API 类型，只有类型声明，供后端对照。标「frontend assumption」的字段见第 4 节。 |
| `src/web/mock/*.json` | 新增 | 9 个 mock 文件：summary、tasks、task-details、human-help、clients、skills、storage、settings、status，形状和第 2 节一致。时间以 `2026-12-08T02:30:00Z` 为「现在」，mock 适配层加载时会平移到当前时间。 |
| `src/app/shell/console.js` | 新增 | 控制台 SPA：hash 路由、六个页面、对话框/菜单/toast、SSE 实时更新（失败时退化为 5 秒轮询），以及 `?mock=1` 的 mock 后端。 |
| `src/app/shell/clients.js` | 新增 | 各 client 的固定颜色、字母头像（不使用厂商 logo）和站点首字母头像。外壳和控制台共用。 |
| `src/app/shell/tabstrip.js` | 新增 | 标签条：Chrome 式宽度规则、横向滚动、激活标签滚入可见区、关闭按钮固定、鼠标在条内时锁定宽度、关闭后把下一个标签对齐到原位置、标签组胶囊（折叠/展开、结束变灰、求助闪烁）、client 色点、所有标签弹层、拖拽排序、中键关闭、双击空白新建。 |
| `src/app/shell/renderer.js` | 重写 | 工具栏（AI 状态胶囊、控制台按钮、⋯ 溢出菜单）、页面区（接管条、描边、「正在操作 · 接管」胶囊）、侧边面板（需要你处理、当前标签的任务卡和活动时间线）、弹层 overlay，以及数据加载与订阅。 |
| `src/app/shell/index.html` | 重写 | 新的标签条结构（‹ › 按钮、viewport、所有标签按钮）、工具栏、`#pagezone`、精简后的面板。去掉了管理中心和数据面板两个按钮，面板里的设置也移到了控制台。 |
| `src/app/shell/shell.css` | 重写 | 新增标签条、组胶囊、页面区、弹层和面板的样式，以及深色模式（同样支持 `data-theme`）和窄窗口断点（980px 时按钮收进 ⋯，760px 时胶囊只留圆点）。 |
| `src/app/shell/mock-bridge.js` | 新增 | 假的 `agentShell`，只给 preview 和测试用。index.html 不引用它，打包时可以从 dist 里排除。 |
| `src/app/shell/i18n/` | 修改 | 末尾追加 276 行 0.9 文案，目前只有中文和英文，其余 6 种语言回落到英文。 |
| `src/app/shell/i18n.cjs` | 修改 1 行 | file: 页面没有 `?lang=` 参数时，改用 `<html lang>`。这样 preview 默认是中文；外壳仍由 electron-main 传入 lang，行为不变。 |
| `src/app/preload.cts` | 修改 | 新增 IPC，见第 5 节。 |
| `src/server.ts` | 修改 2 处 | `import { mountConsole }`，并把原来的 `app.get('/home', …homeHtml…)` 换成 `mountConsole(app, config)`。其余未改动。 |
| `scripts/build-preview.ts` | 新增 | 生成两个 preview 文件。 |
| `tests/preview/strip_acceptance.py` | 新增 | 标签条验收脚本（Python playwright）。 |

不再使用的文件（我没有删除，由你决定）：`src/web/home.ts`、`src/app/shell/home.js`，`/home` 已改由控制台提供。`agents/insights/dashboard` 页面只在 `?classic=1` 下还能打开。

构建提醒：`scripts/copy-app-assets.mjs` 需要把 shell 目录下新增的 `console.js`、`clients.js`、`tabstrip.js` 复制到 dist。如果它是整目录复制，就不用改。

## 3. 交互要点（实现方式）

**标签条（U1–U3）**
- 宽度：可用宽度 = 标签条宽度减去品牌、＋、所有标签按钮和 44px 拖拽区。标签宽度 = clamp((可用 − 组胶囊) / 标签数, 72, 240)。算下来低于 72px 时进入滚动模式，出现 ‹ › 按钮和两端渐隐，滚轮的纵向滚动会转成横滚。标签宽度低于 104px 时隐藏标题。如果标签宽度会低于 132px，组胶囊只显示 client 字母，任务名放在 tooltip 和所有标签列表里。
- 关闭按钮：绝对定位在标签右侧 8px，图标固定在左侧 10px。非激活且未悬停的标签上它是 `opacity:0`，位置和点击区都保留。
- 连续关闭：鼠标进入标签条后锁定宽度，内容只会变长不会变短（末尾补占位），离开 320ms 后再重新均分。每次关闭会记下被关标签的位置和下一个标签；重新渲染后，如果下一个标签因为组胶囊出现或消失而移位，就滚动或在开头补位，把它对回原位置。因此即使跨过组边界，关闭按钮也始终在鼠标下面。验收脚本在 50 个标签、1440px 和 900px 下各连点 10 次，以及 12 个标签、不滚动的情况，都没有误关或误激活。
- 激活标签：激活变化或标签增删后，如果它被遮挡就滚到可见区。锁定期间只在它完全看不见时才滚，避免把鼠标下的标签挪走。激活一个已折叠组里的标签时，会自动展开该组。
- 所有标签（Ctrl+Shift+A）：可以搜索、用上下键和回车选择，按任务分组，支持「关闭这组 N 个」和「关闭 N 个打开失败的标签」。
- AI 标签：标题照常显示，图标右下角有一个 8px 的 client 色点，AI 正在操作时色点会跳动。组内标签底部有 2px 组色线；任务结束后整组变灰；有待处理求助的标签和组胶囊会闪烁。

**页面区（1.3 / 1.4）**：页面是盖在外壳上面的 WebContentsView，外壳 HTML 无法画到网页上。所以外壳通过 `setPageInsets` 请主进程把页面往里缩，再在留出的边上作画：
- 当前标签有待处理求助时，顶部 44px 显示接管条：「<任务名> 需要你：<reason>」[我来处理] [完成] [取消]。
- 当前标签属于进行中或等待中的任务，且「显示 AI 正在操作」开着时，四周显示 2px 组色描边，AI 正在动作时描边会跳动；底部 28px 显示靠右的胶囊「<client> 正在操作 · <步骤> [接管]」。接管后胶囊变为「你已接管 … [交还]」；锁定输入时胶囊上带锁图标。
- 描边是否显示取决于任务是否进行中，而不是单个动作，这样页面只在任务开始和结束时各改变一次尺寸，不会每个动作都抖动。

**弹层**：所有标签和 ⋯ 菜单需要盖在页面上，靠 `overlay(true)` 实现：主进程先截一帧页面返回，再隐藏页面视图；外壳用这张图变暗作为背景，弹层关闭后再恢复页面。

**控制台**：主页的「需要你处理」只在有待处理项时显示，左侧导航的主页上有红色数字。「正在进行」的卡片会实时更新步骤和已用时长，进入页面时用 `/api/summary`，之后由 SSE 增量更新。停止任务会弹出确认，可勾选同时关闭标签。第一次使用、没有任何任务时，主页显示三步连接引导。窗口窄于 860px 时导航变为顶栏。

## 4. 依赖的 HTTP API

都是第 2 节已经定义的接口。「⚠ 前端假设」是文档没有写明、需要后端确认或补上的部分，前端都做了兼容（404 或字段缺失时降级）。

| 接口 | 用在哪里 | 前端读写的字段 / 备注 |
|---|---|---|
| GET `/api/summary` | 主页 | `working, savedSeconds, happeningNow[Task], needsLook[HumanHelp], recent[Task], connected[{kind,label}], degraded?`。⚠ `needsLook` 我按 HumanHelp 列表处理（主页的卡片需要 id 才能完成或取消）。 |
| GET `/api/tasks?q=&client=&needsLook=true&before=&limit=` | 历史 | 返回 `{ tasks, nextBefore }`。⚠ 分页用 `nextBefore` 游标（取当前页最后一条的 startedAt）。 |
| GET `/api/tasks?status=working,waiting_human&limit=50` | 外壳（组名、AI 胶囊） | ⚠ `status` 支持逗号分隔多个值。 |
| GET `/api/tasks/:id` | 详情页、外壳面板时间线、外壳给已结束任务的组取名 | `{ task, steps[], tabs[] }`，steps 按新到旧排列。⚠ `step.text` 是一句人话，`step.screenshot` 是截图名。 |
| POST `/api/tasks/:id/stop` `{closeTabs}` | 主页、详情、外壳面板 | |
| POST `/api/tasks/:id/watch` | 主页、详情、「去处理」 | |
| ⚠ POST `/api/tasks/:id/skill` | 「存成技能」 | 返回 Skill。返回 404 时前端弹窗，教用户把一句话发给 AI 去存（1.6 第二阶段）。 |
| GET `/api/human-help`、POST `/api/human-help/:id/resolve`、`/cancel` | 主页、外壳接管条、面板 | HumanHelp 字段：`id, taskId, taskName, client, kind, reason, pageId?, origin?, status, createdAt`。⚠ 外壳另外需要 `tabId`（外壳标签 id），见第 5 节。 |
| ⚠ POST `/api/human-help/:id/claim` | 「我来处理」 | 可选。前端会调用但忽略失败，真正起作用的是激活那个标签。 |
| ⚠ POST `/api/human-help` `{kind:'other', reason, test:true}` | 设置页「发一条测试通知」 | 后端发通知后应立即自动结束这条请求。 |
| GET `/api/clients` | 已连接的 AI、导航底部头像 | ⚠ 返回 `{ mcp, clients:[{kind,label,installed,connected,lastSeen?,setupCommand?,configPath?}] }`。 |
| POST `/api/clients/:kind/connect` | 一键连接 | ⚠ 返回 `{ ok, message? }`，message 会显示给用户，例如「已写入 ~/.claude.json，原文件已备份」。 |
| ⚠ GET `/api/skills`、GET `/api/skills/:name` | 技能页 | 返回 `[{name, description, sites, runs, lastRunAt?, createdAt, fromTask?, markdown?}]`。返回 404 时显示「0.9.x 开放」的空状态。 |
| GET `/api/storage`、POST `/api/storage/cleanup` `{olderThanDays}` | 设置页 | ⚠ cleanup 返回 `{ freedBytes? }`。 |
| GET/POST `/api/settings` | 设置页、外壳 | 新键：`notifyWhenStuck, tidyOnFinish, lockInputWhileWorking, forbidCrossTask, historyDays, theme`。⚠ 另加 `showWorking`（显示 AI 正在操作，锁输入只在它打开时生效）和只读的 `profiles[{name,label,color,proxy}]`。0.8 的 `uiLanguage, ambientMouseEnabled, slots` 照旧使用。POST 只发送改动的键。 |
| GET `/api/status` | 外壳（在线、暂停、degraded）、诊断信息 | ⚠ 另读 `degraded`、`version`。 |
| GET `/api/events` (SSE) | 控制台直接订阅，外壳经主进程转发 | 事件名：`task`(Task)、`task-removed`({id})、`help`(HumanHelp)、`status`({paused,degraded,busy})、`summary`({})。也接受不带事件名、内容为 `{type,data}` 的 message。连不上时退化为轮询。 |
| GET `/api/audit/events`、`/api/audit/screens/:name` | 外壳面板（用户自己的标签）、截图 | 和 0.8 相同。 |

## 5. 外壳 IPC（preload.cts）与主进程对接

新增的方法（名字可以再对齐，改 preload 这一处即可）：

| preload 方法 | IPC 通道 | 语义 |
|---|---|---|
| `closeTabs(ids)` | `tabs:closeMany` | 以用户身份批量关闭，用于关闭错误页和整组。没有这个方法时前端逐个调用 `close`。 |
| `openConsole(route?)` | `console:open` | 切到已有的 `/home` 标签，没有就新开一个，并跳到 `#/<route>`。没有这个方法时前端会新开一个标签。 |
| `setPageInsets({top,right,bottom,left})` | `page:insets` | 页面视图四周的留白（px），见下方代码。 |
| `overlay(open)` | `page:overlay` | `true`：截一帧当前页面，返回 dataURL，然后隐藏页面视图；`false`：恢复页面。 |
| `takeover(tabId, on)` | `task:takeover` | 人接管这个标签（human_takeover，冻结该任务在这个标签上的写操作），或交还给 AI。 |
| `onWork(cb)` | `shell:work` | 推送 `[{ tabId, taskId, acting, locked, takenOver, step? }]`：AI 动作开始、结束或接管状态变化时，发送完整列表。 |
| `onHumanHelp(cb)` | `shell:human-help` | 推送当前未结束的求助 `[HumanHelp & { tabId }]`。 |
| `onApiEvent(cb)` | `api:event` | 主进程转发 `/api/events`：`{type, data}`；断开时发 `{type:'disconnected'}`。 |
| `onCommand` | `shell:command` | 新增命令 `all-tabs`、`open-console`、`focus-help:<id>`。 |

**主进程需要在 `summary()` 的标签数据里加的字段**：`taskId?`、`groupId?`、`client?: {kind,label}`、`error?: 'NAVIGATION_FAILED' | null`、`pageId?`（runtime 的 page id，面板用来按页过滤审计事件）。`owner` 和 `agent` 保留，没有 `client` 时前端会从 `agent` 文字猜出 kind。同一组的标签需要相邻排列（新标签插在组的末尾），前端在每段连续标签的开头画组胶囊。

**参考实现**（electron-main.ts 我没有改，以下按 0.8 的结构写）：

```ts
let insets = { top: 0, right: 0, bottom: 0, left: 0 };
// layout()：留白只作用于当前激活的标签，后台标签保持 pageSize()，自动化看到的尺寸不受影响。
function layout(): void {
  /* …0.8 原有的 contentSize 计算… */
  const { width, height } = pageSize();
  for (const [id, { view }] of tabs) {
    const i = id === activeId ? insets : { top: 0, right: 0, bottom: 0, left: 0 };
    view.setBounds({ x: i.left, y: TOP + i.top, width: width - i.left - i.right, height: height - i.top - i.bottom });
  }
}
ipcMain.handle('page:insets', (_e, next: typeof insets) => { insets = { ...insets, ...next }; layout(); });
ipcMain.handle('page:overlay', async (_e, open: boolean) => {
  const view = tabs.get(activeId)?.view;
  if (!view) return null;
  if (!open) { view.setVisible(true); return null; }
  const still = (await view.webContents.capturePage()).toDataURL();
  view.setVisible(false);
  return still;
});
ipcMain.handle('tabs:closeMany', (_e, ids: number[]) => ids.forEach(id => closeByUser(id)));
ipcMain.handle('console:open', (_e, route: string) => {
  const hash = '#/' + (route || '');
  const found = [...tabs].find(([, s]) => s.view.webContents.getURL().startsWith(HOME_URL));
  if (found) { activate(found[0]); if (route) void found[1].view.webContents.loadURL(HOME_URL + hash); }
  else createTab(randomUUID(), HOME_URL + hash, 'user');
});
ipcMain.handle('task:takeover', (_e, tabId: number, on: boolean) => taskStore.setTakeover(tabId, on)); // 后端实现，随后推送 shell:work
// 推送：AI 动作开始或结束（runtime busy 钩子）、接管变化时
shell.webContents.send('shell:work', [...working.values()]);
// 求助创建或变化时：推送列表并发系统通知，点击通知把窗口和标签拉到前台
shell.webContents.send('shell:human-help', openHelps.map(h => ({ ...h, tabId: shellIdOfPage(h.pageId) })));
new Notification({ title: t('{0} 需要你：', [h.taskName]), body: h.reason })
  .on('click', () => { shell.show(); shell.focus(); activate(tabId); shellCommand('focus-help:' + h.id); }).show();
// /api/events 转发（同进程时直接订阅 TaskStore 的事件即可，不必走 HTTP）
shell.webContents.send('api:event', { type, data });
// 快捷键（shortcut() 里）
if (ctrl && input.shift && key === 'a') { shellCommand('all-tabs'); return true; }
if (ctrl && input.shift && key === 'h') { /* 同 console:open */ return true; }
// 主题：设置里的 theme 改变时
nativeTheme.themeSource = theme === 'system' ? 'system' : theme;
```

锁住输入（1.4）由主进程负责：在激活标签的 `before-input-event` 里，当 `acting && lockInputWhileWorking && showWorking && !takenOver` 时调用 `event.preventDefault()`。外壳只负责在胶囊上显示锁图标。

## 6. 已知限制与后续

- 除中文、英文外的 6 种语言目前回落到英文，新增的行在 translations.cjs 末尾（标注 `0.9 console and shell`），可以批量补译。
- 技能（1.6）的前端页面已经完成，依赖 `/api/skills` 和 `POST /api/tasks/:id/skill`。后端未提供时，会显示空状态，并引导用户让 AI 去存。
- 描边和胶囊会改变当前页面的可见尺寸：任务开始时一次，结束时一次。如果 agent 在任务中途依赖截图坐标，需要知道这一点。也可以考虑在任务第一个动作之前就设置好留白。
- 10 个标签里有 5 个任务组的极端情况下（例如 1280px 宽），标签宽约 90px，标题会被隐藏。常见的 1–2 个组时不会出现。
- `preview-shell.html` 里的网页是画出来的假页面，弹层背景用的也是这张图；真机上是主进程的 capturePage。
