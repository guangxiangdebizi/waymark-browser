# 图解控制台

从主页的求助消息出发，找到任务、账号和定时采集结果，再决定哪些操作需要你确认。

[English](tour.md) · **简体中文** · [文档目录](../README.zh-CN.md)

- [主页与任务](#主页与任务) · [定时任务与自动化](#定时任务与自动化) · [账号与网络](#账号与网络)
- [AI 与结果](#ai-与结果) · [设置与确认](#设置与确认) · [深色与窄屏](#深色与窄屏)

启动 Waymark，打开控制台的「主页」。截图使用 0.40.2 和 0.41.0 的演示数据，各图来自不同场景。文中的 `ID` 请换成对应的编号。HTTP 接口需要相应的[本机访问权限](../access.md)。

## 主页与任务

### 主页

<img src="../images/v040/zh/home.png" width="940" alt="主页上有两条求助，下面是正在进行和即将开始的任务">

先看「需要你处理」。图中一个网站要求重新登录，另一个弹出了滑块验证。点「我来处理」接手页面，处理好再点「完成」。只想看看进度就点「查看」。

**相关操作**　`waymark status` 和 `waymark tasks`。

<details>
<summary><b>运行记录</b></summary>

<img src="../images/v040/zh/history.png" width="940" alt="可以按状态、客户端和网站查找任务">

点「失败」筛选出错的任务，也可以按 AI 查找。同一个名字可能用了多次，点进去之前先核对网站和开始时间。

**相关操作**　`waymark tasks`。

</details>

<details>
<summary><b>单个任务</b></summary>

<img src="../images/v040/zh/task.png" width="940" alt="每周价格报告的任务详情，能看到当时的标签页和操作时间线">

先看哪个客户端在操作、用了哪些页面、有几步失败。点「复制任务 ID」就能在终端查同一次任务。「停止任务」无法撤销已发给网站的操作。

**相关操作**　`waymark task ID` 查任务。查某一条记录时，用 `waymark trace ID` 并换成对应的事件编号。

</details>

<details>
<summary><b>标签</b></summary>

<img src="../images/v040/zh/tabs.png" width="940" alt="已加载、已挂起、待加载的页面，以及对应的任务和账号">

按标题或任务查找。点「查看并整理」之前，先核对账号和上次使用时间。再次打开已挂起的标签页就会重新加载。

**相关操作**　`waymark tabs` 或 MCP 工具 `tabs`。

</details>

<details>
<summary><b>下载</b></summary>

<img src="../images/v040/zh/downloads.png" width="940" alt="按日期排列的文件，可区分正在接收、已保存、没收完和已隔离">

用文件名、网站或任务查找，确认文件是否收完。没核实来源之前，保留被隔离的程序，不要打开。

**相关操作**　`waymark downloads` 或 MCP 工具 `download`。

</details>

## 定时任务与自动化

### 定时任务

<img src="../images/v040/zh/schedules.png" width="940" alt="定时任务的上次结果、下次运行时间和安排">

先看上次的结论，再看下次什么时候跑。点进计划查详细结果。保持 Waymark 运行，或设置[重启后自动启动](../service.zh-CN.md)。

**相关操作**　`waymark schedules list` 或 MCP 工具 `schedules`。

<details>
<summary><b>新建定时任务</b></summary>

<img src="../images/v040/zh/schedule-new.png" width="940" alt="按日历读取网页的表单，可选账号、时间和时区">

点「新建定时任务」，选运行内容，填起始网址。核对「使用哪个账号」，这决定了登录状态、代理和内核。保存前再看一眼时区。

**相关操作**　`waymark schedules create --help` 查看怎样传入计划文件。

</details>

<details>
<summary><b>自动化</b></summary>

<img src="../images/v040/zh/automations.png" width="940" alt="五种现成的采集策略、技能入口和其他自动化">

先确定公开来源允许采集。点卡片上的「填一下就用…」打开表单。关心商品就选「盯价格」，想跟踪公告就选「盯网页改动」。点自动化的名字，就能看到它什么时候跑、上次的结果和每一次运行。

**相关操作**　`waymark recipes list`。

</details>

<details>
<summary><b>只盯网页的一段</b></summary>

<img src="../images/v040/zh/strategy.png" width="940" alt="盯网页改动的表单，包含链接、小标题、消息提醒和检查频率">

链接一行一个。把网页上的小标题原样粘过来，留空就看整页。选好多久看一次。图里虽然勾选了发消息，还得设置接收渠道才能收到。点「开始盯」保存第一次读到的内容。

**相关操作**　`waymark recipes show watch.pages` 和 `waymark recipes schedule --help`。

</details>

## 账号与网络

### 账号

<img src="../images/v040/zh/accounts.png" width="940" alt="按组查看各账号的出口和打开的标签数">

同一网站要用不同身份登录，点「新建账号」分别配置。筛选「要你处理」，找到登录被拒绝的账号。

**相关操作**　`waymark profiles` 或 MCP 工具 `profiles`。

<details>
<summary><b>单个账号</b></summary>

<img src="../images/v040/zh/account.png" width="940" alt="右侧显示法国店的浏览器引擎、线路、定时任务、已存登录和最近操作">

点「换出口」前，先看用的是什么内核，还有哪些任务在跑。「打开」会使用这份配置。点定时任务的名字可以查看哪些工作依赖这个账号。

**相关操作**　`waymark profiles` 列出账号，`waymark profiles --help` 查可用设置。

</details>

<details>
<summary><b>代理</b></summary>

<img src="../images/v040/zh/network.png" width="940" alt="代理池里的节点延迟、地区、协议和正在使用的账号">

添加或更新自己信任的订阅。点「测速」看延迟。重新分配节点前先查「在用的账号」。

**相关操作**　`waymark network nodes` 和 `waymark network test`。

</details>

<details>
<summary><b>网络规则</b></summary>

<img src="../images/v040/zh/rules.png" width="940" alt="按优先顺序排列的规则，下面可以按网址、账号和用途试算线路">

从上往下按第一条启用且匹配的规则走。在「试一个网址」里选账号和用途，点「看看怎么走」。试算不会真的访问网站。普通直连和跟随系统的账号不走代理池规则。

**相关操作**　`waymark network rules get` 和 `waymark network rules explain --target https://example.com --profile default --purpose browser`。

</details>

<details>
<summary><b>已存登录</b></summary>

<img src="../images/v040/zh/sign-ins.png" width="940" alt="按网站列出打码的登录名、所属账号、状态和上次使用时间">

按网站找到已暂停或被拒绝的登录，核对归属。要改变 AI 使用登录凭据的方式，点右上角「设置」。

**相关操作**　在自己的终端里运行 `waymark passwords --list`。

</details>

## AI 与结果

### 已连接的 AI

<img src="../images/v040/zh/agents.png" width="940" alt="本机 MCP 地址、搜索框，以及按正在使用、已配置、可以连接分组的 AI 应用">

按名字找到你的 AI 应用。点「一键连接」会写好它的配置，并留一份备份。「应用内导入」里的应用，复制配置后到应用里添加。重启应用，再点「验证连接」，看它是不是真的在用 Waymark。每个应用怎么接，见[接入说明](../client-setup.zh-CN.md)。要用**自己电脑上**显示的地址，启用令牌后需要重新连接。

**相关操作**　`waymark clients` 检查已登记的客户端。

<details>
<summary><b>数据面板</b></summary>

<img src="../images/v040/zh/insights.png" width="940" alt="上方是成功率和估算用量，下方是每天各 AI 的步骤和最近的失败">

先选时间段。点图表下方的某个 AI，就只看它做的事。点开一条最近失败，可以看到那一步。看过失败再决定是否导出。节省的时间和 token 都是估算值，AI 上报的实际用量单独列出。

**相关操作**　`waymark dashboard` 打开面板，`waymark stats` 查看汇总。

</details>

<details>
<summary><b>搜索一切</b></summary>

<img src="../images/v040/zh/search.png" width="940" alt="搜索「报告」，结果包括标签、运行记录、定时任务和下载文件">

点「主页」上方的「搜索一切」跨页面查找。要看某次操作就选运行记录，要看周期安排就选定时任务。主页右上角还有一个单独的网址框。

**相关操作**　控制台可以跨栏目搜索。`waymark sessions --query report` 只搜会话记录。

</details>

## 设置与确认

### 通用

<img src="../images/v040/zh/settings.png" width="940" alt="语言、时区、主题、界面样式和间距">

直接搜设置项，或按分区查找。可以改变间距和布局。显示时区也用于新建的定时任务，账号向网站报告的时区保持不变。

**相关操作**　`waymark ui` 查看界面偏好，`GET /api/settings` 查看设置。

<details>
<summary><b>需要我时</b></summary>

<img src="../images/v040/zh/settings-asking.png" width="940" alt="卡住时的通知、风险操作的询问方式和消息渠道">

选择什么情况下 AI 需要停下来等你。图里选的是发布、付款、删除前询问，默认模式为 guard。依赖通知前，先发一条测试消息。

**相关操作**　`GET /api/safety` 查看安全设置，`waymark confirm` 查看待确认的操作。

</details>

<details>
<summary><b>确认一次发布</b></summary>

<img src="../images/v040/zh/approval.png" width="940" alt="准备点击 Publish 的请求，带可编辑的正文、倒计时和三种选择">

核对网站、任务和将要发出去的文字。需要时直接改稿，再选「允许这一次」「拒绝」或「拒绝，我自己来」。超时按拒绝处理。

**相关操作**　`waymark confirm` 列出请求，具体处理办法见[审批命令](../shared-control.md)。

</details>

<details>
<summary><b>操作方式</b></summary>

<img src="../images/v040/zh/settings-acting.png" width="940" alt="页面高亮、输入保护、自主鼠标游走和受保护的网站">

选择是否突出 AI 正在操作的页面，以及操作时是否暂缓你的输入。把不希望发生空闲操作的网站加入保护列表。

**相关操作**　`GET /api/settings` 查活动设置，`waymark plugin slots` 查插件。

</details>

<details>
<summary><b>保存的登录</b></summary>

<img src="../images/v040/zh/settings-signins.png" width="940" alt="自动保存、允许 AI 使用、用前询问和重启后保持登录">

想每次都确认，就选「先问我」。只关自动保存会保留已有的登录凭据。要结束当前会话，还要去网站上退出登录。

**相关操作**　`waymark passwords --approval ask` 或 `waymark passwords --enabled off`。

</details>

<details>
<summary><b>存储与同步</b></summary>

<img src="../images/v040/zh/settings-storage.png" width="940" alt="记录保留期限、已用空间、清理和从另一台电脑导入账号">

分开设置任务历史、定时任务结果文件和网站原文的保留时间。清理前先检查占用空间。转移账号前[备份](../backup.md)重要数据。

**相关操作**　`waymark sync` 查同步状态，`waymark prune --help` 查历史清理选项。

</details>

## 深色与窄屏

<details>
<summary><b>深色主题</b></summary>

<img src="../images/v040/zh/dark.png" width="940" alt="深色主页里的任务和求助提醒">

在「设置 → 通用 → 主题」里选「深色」或「跟随系统」。接手任务依然点「我来处理」。

**相关操作**　`GET /api/settings` 查主题，`waymark tasks` 列出任务。

</details>

### 手机布局

<img src="../images/v040/zh/phone.png" width="350" alt="窄屏主页上方是求助和正在进行的工作，下方是导航栏">

在底部切换页面，其他入口收在「更多」里。点「查看」跟进一个任务。

**相关操作**　`waymark tasks`。

<details>
<summary><b>在窄屏上确认</b></summary>

<img src="../images/v040/zh/phone-approval.png" width="350" alt="底部弹出的发布确认卡，带正文和倒计时">

先读完整段草稿再决定。同一个请求可能同时出现在多个界面，以最先收到的答复为准。窄屏布局本身不会给远端手机开放本机控制端口。

**相关操作**　`waymark confirm` 或 `GET /api/safety/pending`。

</details>

---

下一页 → [功能速查](features.zh-CN.md) · [架构导读](architecture.zh-CN.md)
