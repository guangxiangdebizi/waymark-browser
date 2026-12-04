# 参与 Waymark Browser

[English](CONTRIBUTING.md) · [路线图](ROADMAP.zh-CN.md)

感谢你一起来做 Waymark Browser。issue、讨论和 PR 用中文或英文都可以。

## 三种参与方式

1. **用一用，告诉我们卡在哪。** 跑一遍[本地 Demo](docs/quickstart/README.zh-CN.md#运行本地-demo)，不论跑通没有，都开一个「试跑回报」issue。最有用的是最后几行输出。
2. **写一个插件。** 鼠标轨迹、打字节奏、操作节奏、空闲行为、验证码识别、剪贴板都是能力插槽。插件是一个 JS 模块或任意语言的进程，只负责算出一个结果（一条轨迹、一个延迟、一段文字）；由 Waymark 执行，并在账本里记下是哪个实现做的。不需要读懂浏览器的其他部分。从 [docs/plugins.md](docs/plugins.md) 和 `examples/plugins/` 开始；想先听意见，可以开一个「插件提案」。
3. **认领路线图里的一项。** [ROADMAP.zh-CN.md](ROADMAP.zh-CN.md) 里每一项都写了要解决什么、代码到哪一步、从哪些文件下手、怎样算完成。带 `good first issue` 标签的是拆好的小任务。

## 认领 issue

- 在 issue 下留言认领，避免两个人做重。中途不做了也说一声，它会回到待认领状态。
- 比修 bug 大的改动，写代码之前先在 issue 里说说思路；开 draft PR 也行。
- 一个 PR 只做一件事，并关联它要关闭的 issue。

## 开发环境

```bash
npm ci
npm run build && npm test        # TypeScript 构建 + 单元测试
npm run app                      # 启动桌面应用（MCP 在 127.0.0.1:9510）
npm run test:electron            # 端到端测试，需要应用在运行
npm run test:idle                # 空闲行为与复原，无头 Chrome
cd cli && python -m unittest discover -s tests
npm run test:demo                # 在随机端口、独立数据目录下，对真实应用跑 waymark demo --auto
```

应用运行时，`waymark demo`（先 `pip install -e ./cli`）是同时看到 Agent、暂停和账本三条链路最快的方式。

Linux 无显示环境下用 `xvfb-run -a` 启动应用；Electron 沙箱不可用时设置 `WAYMARK_ELECTRON_ARGS="--no-sandbox"`。

无头 Chrome 测试使用 `browser.executablePath: "auto"`：优先用 `WAYMARK_CHROME` 指定的 Chrome，否则在常见安装位置里找（Chrome、Chromium、Edge）。Chrome 装在别处时，设置 `WAYMARK_CHROME=/path/to/chrome`。

## 原则

- 底层的活留在浏览器里，不交给模型。新功能应该让 Agent 输出得更少，而不是更多。
- 新的行为模型和求解器放在能力插槽后面（`src/capabilities/`），先读 [docs/plugins.md](docs/plugins.md)。
- 不记录任何秘密。填写内容、密码、OCR 答案和 cookie 不得进入账本，也不得出现在工具结果里。
- 来自页面的数据只能放在「不可信内容」信封里返回给 Agent。
- 每个改动都要新增或扩展测试。改动 shell 界面时 `tests/dashboard.test.ts` 要保持通过；它禁止内联事件处理器，shell 的 CSP 会拦截它们。

## Pull Request

- 写清改了什么、为什么，以及怎么测的（命令和输出）。界面改动附截图。
- 测试：`npm run build && npm test` 和 CLI 测试每次都跑；再跑和你的改动最相关的端到端测试（`package.json` 里有列表）。
- 新行为要有测试；修 bug 要有一个修复前会失败的测试。
- 行为变化时，文档和 README 在同一个 PR 里更新。README 有中英两版；只写了一种语言的话请注明，会有人补上另一种。
- 提交小而清楚，提交信息用英文。不要提交生成文件（`dist/`、`node_modules/`）和个人配置。
