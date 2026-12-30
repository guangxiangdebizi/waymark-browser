# 在 Mac 上安装 Waymark

[English](macos.md) · [全部路径](README.zh-CN.md)

不用先装 Python、Node.js、Homebrew 或 Xcode，也不用管理员密码。粘贴一行命令，装好后从「应用程序」里点图标打开。

需要 macOS 13 或更新版本、约 2.5 GB 空间和网络。Intel 芯片和苹果芯片都可以用。

## 1. 粘贴一行命令

按 **Command+空格**，输入“终端”，按回车打开。把下面这行粘贴进去，再按回车：

```bash
curl -fsSL https://raw.githubusercontent.com/guangxiangdebizi/waymark-browser/main/installer/install-macos.sh | bash
```

窗口里会依次显示 `[1/5]` 到 `[5/5]`。最久的是第 4 步，中间停一两分钟是正常的。看到“装好了”就完成了，Waymark 会自己打开。

<img src="../images/macos/zh/installed.png" width="700" alt="终端最后三行：Waymark 装好了、给 AI 应用用的地址、正在打开">

打不开 GitHub 时，先在别处下载 [install-macos.sh](../../installer/install-macos.sh)。在终端里输入 `bash` 和一个空格，把文件拖进窗口，再按回车。不要双击这个文件。

## 2. 打开 Waymark

<img src="../images/macos/zh/home.png" width="860" alt="Waymark 的主页：① 地址栏，② 左边菜单">

以后从「应用程序」里点 **Waymark**。已经开着时，再点一次会把窗口叫到前面。

<img src="../images/macos/zh/applications.png" width="760" alt="访达里的应用程序文件夹：① 应用程序，② Waymark 图标">

想把它留在程序坞，就从「应用程序」里把图标拖过去；也可以在 Waymark 开着时，按住 Control 点它在程序坞里的图标，选「选项」→「在程序坞中保留」。左上角菜单栏显示的名字是 “Waymark”。0.43 和更早的版本显示 “Electron”，那是 Waymark 使用的外壳。

关掉窗口或按 **Command+Q** 就退出了 Waymark，定时任务也会停。

## 3. 看一遍怎么接管

打开一个新的终端窗口，运行：

```bash
waymark demo
```

脚本会在本机填一张模拟工单，不提交，也不用登录。按[本地 Demo 的说明](README.zh-CN.md#运行本地-demo)点「接管」，改一个字段，再看它的下一次写入被拒绝。

## 4. 接上你的 AI

在 Waymark 左边点「连接 AI」（接上以后叫「已连接的 AI」），搜索你用的应用，点一键连接或复制配置，再按[连接 AI 应用](../client-setup.zh-CN.md)核对。**装 Waymark 时就开着的 AI 应用，要完全退出再打开**，否则它找不到 `waymark` 命令。命令行工具看这两篇：

- [Claude Code](macos-claude-code.zh-CN.md)
- [Codex](macos-codex.zh-CN.md)

地址默认是 `http://127.0.0.1:9510/mcp`。如果 9510 被别的程序占用，安装时会换一个，并在最后几行写出来。

## 更新和卸载

**更新**：先保存工作，按 Command+Q 退出 Waymark，再运行一次第 1 步的命令。登录、设置和定时任务都会保留。

**卸载**：退出 Waymark，把「应用程序」里的 Waymark 拖到废纸篓，再删除 `~/.local/bin/waymark` 和 `~/.waymark` 文件夹，以及 `~/.zprofile` 里注明 “Written by Waymark” 的那两行。**`~/.waymark` 里有你的登录、设置和操作记录**，还要用就先[备份](../backup.md)。

## 装了什么，放在哪

| 位置 | 内容 |
|---|---|
| `~/.waymark/app` | Waymark 本体，以及登录、设置和记录（[清单](../local-data.zh-CN.md)） |
| `~/.waymark/tools` | 只给 Waymark 用的 Node.js、Python 和 uv，不影响你自己装的 |
| 「应用程序」里的 `Waymark.app` | 正在运行的程序本身，带图标。没有权限写入「应用程序」时，放在你个人文件夹的 `Applications` 里 |
| `~/.local/bin/waymark` | 命令行。你原来就有这个命令时会保留你的 |
| `~/.zprofile` 里的一行 | 把 `~/.local/bin` 加进 PATH，让新的终端窗口和 WorkBuddy 这类 AI 应用找得到 `waymark`。已经在 PATH 里就不加 |

脚本会比较官方下载源和国内镜像的速度，用快的那个，失败时换另一个。它启动的 Node.js 和 uv 都按脚本里写明的 SHA-256 核对过。先看再运行：[installer/install-macos.sh](../../installer/install-macos.sh)。

| 参数 | |
|---|---|
| `--version 0.42.1` | 装指定版本。默认装能下载到的最新版。国内镜像有时晚几小时才有新版，这时会先装上一版，过后再运行一次就会更新 |
| `--port 9520` | 指定端口 |
| `--source china` | 固定用国内镜像；`global` 固定用官方源 |
| `--apps ~/Applications` | 图标放在哪个文件夹 |
| `--no-open` | 装完不打开 |
| `--no-path` | 不改 `~/.zprofile` |
| `--wheel 文件` | 安装这台 Mac 上的 `waymark_browser` wheel 文件，不用已发布的版本 |

用一行命令安装时，参数写在最后：`… | bash -s -- --source china`。

## 遇到问题

**窗口里出现“已停止”。** 后面写着原因。网络断开是最常见的，再运行一次就会接着装。

**Waymark 正开着。** 更新时会这样提示。按 Command+Q 退出，再回到终端按回车。

**双击脚本后提示“无法验证开发者”。** 点「完成」，不要移到废纸篓。按第 1 步的办法，在终端里用 `bash` 运行。

**要求输入“登录”钥匙串的密码。** Waymark 用钥匙串里的一把密钥加密保存的登录。更新后 macOS 可能会再问一次，输入这台 Mac 的开机密码，点「始终允许」。

**提示没能把 Waymark.app 放进去（Could not put … there）。** macOS 有时不让终端改动「应用程序」里的程序。打开「系统设置」→「隐私与安全性」→「App 管理」，允许「终端」，再运行一次。也可以把图标放在自己的文件夹：`--apps ~/Applications`。

**误删或移走了 Waymark.app。** 这时 `waymark start` 会提示它不见了。放回原处，或重新运行第 1 步；登录和记录都在 `~/.waymark` 里。

**点了图标没有反应。** 等半分钟。启动失败时会弹出原因，也可以运行 `waymark doctor`，或查看 `~/.waymark/logs/app.log`。

## 这条路径怎么验证的

| 机器 | 系统 | 验证了什么 | 结果 |
|---|---|---|---|
| Mac mini（Intel），真机，国内公司网络 | macOS 15.7.7 | 从零安装 0.42.1、点图标打开、演示、升级到 0.42.2 | 通过。安装 185 秒。升级 190 秒，账号、任务和记录都在 |
| 同一台 Mac mini | macOS 15.7.7 | 0.43.0 之后的版本（系统里显示为 Waymark）：从零安装、从 0.42.2 升级、原地更新 | 通过。加密保存的登录在升级后还在 |
| GitHub 的机器（苹果芯片），移走开发工具 | macOS 15.8.3 | 从桌面打开终端安装、打开、演示、关闭再打开、原地更新 | 通过 |
| GitHub 的机器（Intel），移走开发工具 | macOS 15.8.3 和 26.7.3 | 同上，中文和英文界面 | 通过 |

日期是 2026-12-30。脚本每次改动都会在 GitHub 的机器上[重跑这些步骤](../../.github/workflows/macos-install.yml)。还没有在个人的苹果芯片 Mac 上长期用过。接 AI 只验证到这一步：Claude Code 官方版显示已连接，Codex 登记成功，WorkBuddy 的一键连接配置按它的方式启动后能列出工具。从程序坞打开的应用，用 WorkBuddy 和 Claude Desktop 的配置都能找到 Waymark。没有在这些应用里让 AI 做完一件事。

macOS 单元测试里还有几项偶尔不过，[都公开列着](https://github.com/guangxiangdebizi/waymark-browser/issues/40)。
