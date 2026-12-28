# 参与 Waymark Browser

[English](CONTRIBUTING.md) · [路线图](ROADMAP.zh-CN.md)

issue、讨论和 PR 都可以用中文或英文。

## 从哪里开始

- 跑一遍[本地演示](docs/quickstart/README.zh-CN.md#运行本地-demo)，用「试跑回报」告诉我们走到了哪一步。粘贴输出前请去掉个人信息。
- 从[路线图](ROADMAP.zh-CN.md)或带 `good first issue` 标签的 issue 里选一个任务。开始前请留言认领，中途停下也请说一声。
- 想增加能力提供器，可以先读[插件指南](docs/plugins.md)和[示例](examples/plugins/)，说明需要哪些依赖、会接收哪些数据。安装前先检查代码。工作流模块需要清单，并按代码哈希获得授权。

较大的改动请先在 issue 或草稿 PR 里讨论方案。旧代码注释、回归测试名称和测试数据里的部分编号来自另一个开发跟踪系统。引用或关闭 issue 前，请核对公开仓库里的内容。

## 从获取代码到测试

需要 Git、Node.js 22.13 或更新版本以及 Python 3.9 或更新版本。在第一个终端中从源码启动应用。首次运行 `npm ci` 会下载 Electron。

```sh
git clone https://github.com/guangxiangdebizi/waymark-browser
cd waymark-browser
npm ci
npm run app
```

在第二个终端进入同一个目录，激活 Python 虚拟环境，再从当前目录安装 CLI。请使用测试档案和本地演示数据。

```sh
python -m pip install -e ./cli
waymark demo
waymark demo --auto
```

第一次演示时，你可以暂停 Agent，在同一标签页编辑模拟工单。第二次自动检查接管过程。成功时会输出 `demo --auto: OK`。

在仓库根目录构建并运行以下检查。

```sh
npm run build
npm run lint:arch
npm run lint:size
npm test
python -m unittest discover -s cli/tests
```

再运行与改动最相关的端到端测试。完整命令见 [package.json](package.json)。

| 改动范围 | 检查方法 |
|---|---|
| 桌面应用中的 Agent 工具 | `npm run test:electron` 连接 9510 端口上的应用。`npm run test:electron:isolated` 自行启动应用。 |
| CLI 演示或启动 | `npm run test:demo` 启动独立应用。`npm run test:start` 覆盖启动失败和二次启动。 |
| Agent 操作、输入或账号 | `npm run test:agents`、`npm run test:input` 或 `npm run test:accounts` |
| 窗口、控制台或计划 | `npm run test:window`、`npm run test:pages` 或 `npm run test:schedules` |
| 翻译 | `npm run test:i18n` 和[本地化指南](docs/localization.md) |
| 评测 | `npm run test:bench` 会启动浏览器。 |
| Windows 安装包 | `npm run installer` 和[安装包指南](docs/windows-installer.zh-CN.md) |

用 `node scripts/run-e2e.mjs NAME` 单独运行组内用例。新增端到端测试文件时，请把它加入一个组，或在 [release-checks.json](scripts/release-checks.json) 写明需要手动检查的原因。[发布检查测试](tests/contract_release_docs.test.ts)会核对测试文件、工具名、文档中的路径和版本。

设 `WAYMARK_PYTHON` 选择演示使用的解释器。Chrome 装在非常用目录时，用 `WAYMARK_CHROME` 指定路径。Linux 没有显示器时，用 `xvfb-run -a` 跑窗口测试。测试依赖 Electron 标签页时请明确指定引擎，新档案可能使用系统里的 Chrome。

## 用 Waymark Range 做对照

修改[设备身份](docs/profiles.zh-CN.md)、浏览器启动参数或键盘鼠标输入时，可以用 [Waymark Range](https://github.com/guangxiangdebizi/waymark-range) 记录网站能观察到的内容。

1. 按 Range 仓库的说明完成配置。使用没有保存账号的临时档案。尽量保持电脑、浏览器版本和测试页面一致。
2. 先用普通 Chrome 访问，再分别用改动前后的 Waymark 访问。重复相同操作，每次只改一个设置。
3. 对照与改动有关的字段，例如页面读到的语言或输入事件顺序。说明哪些差异符合预期，哪些出乎意料。
4. 在 PR 中简要列出脱敏后的对照结果。请去掉原始记录、IP、设备标识和会话数据。尽量把用例做成可重复的本地测试，参见[设备身份测试](tests/persona_coherence.test.ts)和[输入测试](tests/input_events.test.ts)。

## 提交 PR

- 一个 PR 只做一件事。说明问题，关联已有的公开 issue，列出运行过的检查。界面变化请附脱敏截图。
- 遵守[模块边界](docs/architecture.zh-CN.md#1-模块边界)。浏览器底层操作放在运行时完成。用[界面测试](tests/dashboard.test.ts)检查内容安全策略。
- 新行为要有测试。修复缺陷时，确认测试在修复前会失败。分开检查 Agent 收到的内容和[账本](docs/provenance.md)保存的内容。将网页内容视为不可信。用模拟数据检查存档中的密码、卡号、验证码、cookie 和输入值是否已脱敏。
- 行为变化时更新中英文 README 和相关指南。需要补译的地方请注明。提交保持简短，提交信息用英文。不要提交构建产物、本地设置和个人数据。

## 发布

维护者需要同步更新 `package.json`、`package-lock.json` 中的两个根版本、`npm/package.json` 和 `cli/src/waymark_browser/__init__.py`。在[更新记录](CHANGELOG.md)中写明升级步骤。`vX.Y.Z` 标签必须与版本号一致。PyPI 包、GitHub 压缩包、清单、校验和以及测试记录的检查方法见[发布流程](.github/workflows/release.yml)和[验证指南](docs/release-verification.md)。
