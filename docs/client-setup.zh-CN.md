# 连接 AI 应用

[English · 各应用配置文件与官方文档](client-setup.md) · [快速开始](quickstart/README.md)

打开控制台的「已连接的 AI」，按应用名搜索。手机上操作时，一键连接改的是运行 Waymark 的电脑。本机地址只能供同一台电脑上的应用直接使用。

1. **一键连接**会写入检测到的应用配置，完成后重新读取。原文件存在时会先备份。若已登记到其他实例，先核对地址再确认切换。遇到停用或无法识别的配置，请在对应应用中先处理。
2. **已配置**表示发现了配置项。在目标应用中按需重新加载、确认并启用服务。点「验证连接」可刷新状态、复制只读测试语句。让 AI 列出标签页后刷新，查看最近活动。「正在使用 Waymark」表示有活动任务。只上报通用 MCP 名称的应用可能无法按品牌归类，可到「AI 任务」核对。
3. **应用内导入**会生成对应配置。打开安装链接后仍需本人确认。若系统没有唤起应用，请改用复制配置。已有配置文件只合并 Waymark 这一项，保留其他服务。

| 应用 | 接入方式 |
| --- | --- |
| 千问办公 | 点「复制配置」，打开千问办公的「扩展 → 连接器 → 添加 → 粘贴 JSON 配置」，导入后在「已安装」里启用。千问办公与 Qwen Code 是两个不同入口。 |
| Cherry Studio、TRAE 国内版 | 本机浏览器可打开安装确认，或复制配置后手动导入。启用后给所用助手选择 Waymark。 |
| Cline、CodeBuddy | 在应用的 MCP 设置中添加。Cline 使用流式 HTTP，CodeBuddy 使用本机命令行桥接。 |
| Claude Code、Claude Desktop、Codex、Cursor、VS Code、WorkBuddy | 支持用户级配置。VS Code 也有应用内安装链接。 |
| Qwen Code、Gemini CLI、Kiro、Kimi Code CLI、Qoder CLI、GitHub Copilot CLI | 支持各自的用户级配置。项目级配置、信任范围、组织策略仍可能影响工具是否可用。 |
| Antigravity、Windsurf、Zed、OpenCode、LM Studio | Windsurf 对应稳定版编辑器的配置发现目录，需启用对应来源。Cascade 插件和 Next 版本可能使用其他目录。OpenCode 优先使用已有的 JSONC。LM Studio 也提供安装链接。 |

需要令牌时，使用自动生成的本地桥接配置。目标应用须能在同一台电脑执行 `waymark`。安装链接不携带命令或令牌。若更换 Waymark 实例或端口，先运行 `waymark doctor` 检查，再按[客户端修复指南](rollout-routing.md#clients-registered-at-an-address)操作。
