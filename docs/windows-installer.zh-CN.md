# Windows 安装包

[English](windows-installer.md)

`Waymark-Setup-<版本>.exe` 一个文件就是全部：不用装 Node、Python，也不要管理员权限。双击后给当前用户装好，在桌面和开始菜单放上图标，然后自动打开，界面用系统的语言。安装程序本身也支持界面的九种语言。

| | |
|---|---|
| 程序 | `%LOCALAPPDATA%\Programs\Waymark\app-<版本>` |
| 设置和数据 | `%LOCALAPPDATA%\Waymark`：第一次启动时生成的 `config.json`，以及 `data`（[里面有什么](local-data.zh-CN.md)） |
| 地址 | 从 9510 起第一个空闲端口，写进 `config.json`，以后不变 |
| 识别文字验证码 | 需要另装带 `ddddocr` 的 Python，安装包里没有；其他功能不受影响 |

**装新版本**也是双击，可以直接装在正在运行的旧版上。先把新版复制好，旧版照常运行；然后请旧版关闭，图标指向新版，新版自动打开。登录、设置、计划任务和端口都保留。在这之前中断安装，旧版原样不动。旧版本不会覆盖更新的版本。

切换前，安装程序先向旧版查询尚未完成的工作。从 0.44 起，Chrome、Edge 和 Chromium 不关，新版直接接管，标签页、已输入的文字和会话都在。Waymark 自带引擎的标签页会关掉，回来后用到时才加载。如果有工作会被中断，可等它完成后重试、明确要求中断，或取消升级。旧版不支持查询时须确认后才会关闭。静默安装遇到这些情况会返回 4。使用 `/NORUN` 时不交接浏览器。安装程序不联网查询新版；有新版本时，[控制台会告诉你](local-data.zh-CN.md#查询新版本)。

安装命令行工具并首次启动桌面版后，可用 `waymark service install --port N` 设置登录时自启动，用 `waymark service status` 查看。服务按安装名称查找当前版本，升级后不必重新登记。

**卸载**用 Windows 的“已安装的应用”。登录、设置和记录会保留，除非你在那里勾选删除。

安装包没有签名，所以 SmartScreen 会警告（点“更多信息”，再点“仍要运行”）；新装的 Windows 11 如果开着智能应用控制，会直接拦下，没有继续的办法。

## 点击文件资源管理器却打开了 Waymark

旧版可能把没有文件路径的 Windows 系统快捷方式误认成 Waymark 的快捷方式。先升级受影响的安装版。用受影响的 Windows 账号登录，在修复版源码目录打开 PowerShell，运行 `./scripts/repair_explorer_shortcuts.ps1`。默认只检查，不改文件。

如果显示 `Would repair`，核对路径后运行 `./scripts/repair_explorer_shortcuts.ps1 -Repair`。脚本会先在 `%LOCALAPPDATA%` 备份并校验原件，再用本机默认用户配置中的资源管理器快捷方式恢复。它不会重置任务栏、添加缺失的固定项或重启资源管理器。显示 `Skipped` 表示与已知误改特征不符，脚本会保留原件。

## 怎么做安装包

```bash
npm ci && npm run build
npm run installer                              # 用当前代码
npm run installer -- <发布目录> --out X         # 用已经构建好的发布目录
```

生成 `dist-installer/Waymark-Setup-<版本>.exe`，旁边的 `Waymark-Setup-<版本>.files.txt` 列出其中每个文件的 SHA-256 和路径。从源码目录打包时只放入 git 管理的文件，你自己试用的配置不会带进去。NSIS 编译器由 electron-builder 下载一次并校验；`ELECTRON_BUILDER_NSIS_DIR` 可以指定已有的。大约 120 MB，打包要几分钟；`--quick` 打包更快、体积更大，用于测试。

`--packs <文件夹>` 把你自己的[站点包](plaza.md#site-packs)一起打进去，每个站点一个 JSON 文件：适合只有自己人在用、或者有特殊规矩要遵守的网站。程序从自己旁边的 `site-packs/` 读它们，和随 Waymark 自带的一样对待。以后装上不带站点包的新版本，或者自动更新换了版本，它们会跟着过去。

不带开发用的依赖、source map、类型定义和文档。可执行文件带 Waymark 的名称、版本和图标，所以 Windows 显示的是 “Waymark”，不再是 “Electron”。

| 安装程序的参数 | |
|---|---|
| `/S` | 不显示窗口 |
| `/NORUN` | 装完不打开 Waymark |
| `/D=<目录>` | 程序装到哪里；放在最后，不加引号 |
| `/DATA=<目录>` | 设置和数据放在哪里 |
| `/NAME=<名称>` | 在旁边另装一份，有自己的目录、图标和“已安装的应用”条目 |
| `/DOWNGRADE` | 已有更新的版本时仍然安装；它可能拒绝读取新格式的数据 |

卸载程序支持 `/S`，加 `/DELETEDATA` 会同时删除设置和数据。退出代码写在 `installer/waymark.nsi` 开头。

`npm run test:installer` 用独立的名称实际安装、升级、中断和卸载一遍（`WAYMARK_INSTALLER` 指定安装包，`WAYMARK_INSTALLER_NEXT` 指定更新版本的安装包）。

## 为什么这样做

- **每个版本一个目录。** 只要还有程序在目录里运行，Windows 就不放开它，原地替换可能只换了一半。旧版本在没有占用后由安装程序或下一次启动删除。
- **文件仍叫 `electron.exe`**，位置和所有发布目录一致，升级脚本、防火墙规则和进程检查都按这个位置找它；改变的只是 Windows 显示的内容。
- **图标由应用自己维护**（`src/app/windowsShortcuts.ts`）。否则固定在任务栏的图标会指向已经删除的旧版本目录。另外，第一次弹通知前，Electron 如果找不到合它要求的开始菜单图标就会自己建一个，点开只有一个空窗口。
- **Windows 防火墙**按程序路径记规则。升级后如果有网页用到 WebRTC，可能会再问一次。加规则需要管理员权限，这个安装包不要求（[防火墙规则](rollout-routing.md#windows-firewall-and-new-releases)）。
- **文件散放，不打成归档。** Windows Defender 在每个新文件第一次被打开时检查它。第一次逐个加载约 3000 个文件用了 13 到 41 秒，之后只要 0.8 秒。打成归档只要 0.7 秒，但凡是由别的程序从磁盘读取的都得留在外面：Python 辅助脚本、剪贴板程序、插件。所以安装程序会把所有文件先打开一遍，一次 32 个，用 4 到 6 秒，这时安装窗口还显示着进度。
