# Waymark 文档

按你要做的事查操作步骤、界面截图和对应源码。

[English](README.md) · **简体中文**

- [开始使用](#开始使用) · [接入 AI](#接入-ai) · [管理多个账号](#管理多个账号)
- [定时采集](#定时采集) · [让多个 AI 同时工作](#让多个-ai-同时工作) · [控制与安全](#控制与安全)
- [编写程序](#编写程序) · [在服务器上运行](#在服务器上运行) · [升级与恢复](#升级与恢复) · [参与开发](#参与开发)

## 开始使用

- [安装 Waymark，试着接手再交还一个标签页](quickstart/README.zh-CN.md)
- [跟着截图逛一遍控制台](guide/tour.zh-CN.md)
- [查功能、命令和浏览器内核支持情况](guide/features.zh-CN.md)
- [切换界面语言，补充翻译](localization.md)（英文）
- [在 Mac 上安装，不用先装别的](quickstart/macos.zh-CN.md)
- [了解 Windows 安装包的内容和核验办法](windows-installer.zh-CN.md)

## 接入 AI

- [在 macOS 上接入 Claude Code](quickstart/macos-claude-code.zh-CN.md)
- [在 macOS 上接入 Codex](quickstart/macos-codex.zh-CN.md)
- [在 Windows 上接入 Claude Code](quickstart/windows-claude-code.zh-CN.md)
- [在 Windows 上接入 Codex](quickstart/windows-codex.zh-CN.md)
- [连接 AI 应用](client-setup.zh-CN.md)
- [选择 AI 默认看到的工具，按需调用其余工具](tool-profiles.md)（英文）
- [在控制台查看实时画面、排列窗口](live-view.md)（英文）

## 管理多个账号

- [给不同账号分开保存 Cookie，选择设备和内核](profiles.zh-CN.md)
- [决定什么时候允许复用登录凭据](protected-login.zh-CN.md)
- [检查网站是否仍认得当前登录](auth-status.md)（英文）
- [设置代理、分配或轮换节点](proxy.zh-CN.md)
- [预览访问网站或连接代理节点的线路](network-rules.zh-CN.md)
- [排查代理池启动和连接故障](managed-pool.zh-CN.md)
- [排查代理节点域名解析](adaptive-node-dns.md)（英文）
- [用自己的存储空间跨电脑同步账号](sync.md)（英文）

## 定时采集

- [跟踪价格、帖子、关键词、榜单或网页改动](strategies.zh-CN.md)
- [把自己的脚本变成自动化](mounting.zh-CN.md)
- [填写参数、安排任务、核对结果](recipes.md)（英文）
- [创建、暂停和复查定时任务](scheduled-workflows.zh-CN.md)
- [把重复的步骤保存成脚本](scripts.zh-CN.md)
- [把采集结果和求助消息发到聊天工具](notifications.zh-CN.md)
- [打包和安装自动化、插件与站点配置](plaza.md)（英文）

## 让多个 AI 同时工作

- [共享会话，保护草稿，审核提交操作](shared-control.md)（英文）
- [批量操作账号、定时任务或标签页](several-at-once.zh-CN.md)
- [从操作步骤查回当时的页面，查看用量](provenance.md)（英文）
- [管理后台标签页、缓存和闲置账号](memory.md)（英文）

## 控制与安全

- [用令牌限制本机客户端的权限](access.md)（英文）
- [限制文件和历史记录的访问](security.md)（英文）
- [检查密钥和凭据的保存方式](secret-store.zh-CN.md)
- [查找、保留或清理本机记录](local-data.zh-CN.md)
- [查浏览器发了哪些请求，网站返回了什么](network-record.md)（英文）
- [找到网站或 AI 保存的文件](downloads.md)（英文）

## 编写程序

- [使用 Python SDK 和命令行](../cli/README.md)（英文）
- [使用源码里的 JavaScript SDK](../npm/README.md)（英文）
- [查询哪些操作可以在哪些目标上执行](channels.zh-CN.md)
- [按字段提取网页内容](extract.md)（英文）
- [了解哪些情况下允许运行页面脚本](page-scripts.md)（英文）
- [从其他程序接入已有账号的浏览器](external-programs.md)（英文）
- [登录后把控制权交回原来的聊天工具](host-login.md)（英文）
- [了解浏览器怎样接收输入](input-port.md)（英文）
- [替换功能提供方，编写工作流](plugins.md)（英文）

## 在服务器上运行

- [无桌面环境时运行 Chromium 服务](quickstart/README.zh-CN.md#桌面应用与-chromium-服务)
- [电脑重启后恢复运行](service.zh-CN.md)
- [滚动更新时让会话留在原实例](rollout-routing.md)（英文）

## 升级与恢复

- [从 0.10.0 升级](../README.zh-CN.md#从-0100-升级) · [更新日志](../CHANGELOG.md)
- [备份重要数据，预演恢复过程](backup.md)（英文）
- [核验下载文件，查看发布检查记录](release-verification.md)（英文）

## 参与开发

- [顺着一次点击读代码，找到对应测试](guide/architecture.zh-CN.md)
- [准备开发环境，提交改动建议](../CONTRIBUTING.zh-CN.md)
- [一次改变一项设置，做对照实验](experiments.md)（英文）
- [了解表单测试的结果和局限](benchmark-agentshield.md)（英文）

<details>
<summary><b>早期设计记录</b></summary>

这些文档记录的是当时的取舍。现有功能以新版指南为准。

- [早期技术架构](architecture.zh-CN.md)
- [浏览器技术底座评审](design-review.zh-CN.md)
- [独立桌面应用构想](desktop-app.zh-CN.md)
- [早期需求基线](requirements.zh-CN.md)
- [早期兼容性对照表](neo-compatibility.zh-CN.md)
- [0.9 控制台改动](design/frontend-0.9-CHANGES.zh-CN.md)
- [0.9 控制台后续工作](design/frontend-followups-0.9.zh-CN.md)
- [0.9 评审记录](design/issues-0.9.zh-CN.md)
- [早期标签组、窗口和技能接口](design/neo2-CHANGES.zh-CN.md)

</details>

---

下一页 → [图解控制台](guide/tour.zh-CN.md) · [项目首页](../README.zh-CN.md)
