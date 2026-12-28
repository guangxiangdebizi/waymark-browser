# 路线图

[English](ROADMAP.md) · [参与贡献](CONTRIBUTING.zh-CN.md) · [需要帮助](https://github.com/guangxiangdebizi/waymark-browser/labels/help%20wanted)

下面是可以参与的工作。开始前先找一下有没有正在处理的 issue。如果没有，可以先提交功能建议，说明你打算怎么做。

## 0.40.2 已支持的功能

- 用 `expect` 检查操作结果，按角色和名称定位控件，或用 `batch` 连续执行多个步骤。给 `snapshot` 传 `since` 查看变化，给 `read` 传 `ifNoneMatch` 跳过未变化的文本。参见[测试示例](tests/incremental_and_scripts.test.ts)。
- 重启后恢复工作区，按需加载页面。[工作区测试](tests/workspace_slider_pointer.test.ts)还覆盖了嵌套框架中的滑块和 Agent 指针。
- 把重复操作做成[脚本](docs/scripts.zh-CN.md)或[配方](docs/recipes.md)，按计划执行。
- 比较[页面的不同表示方式](benchmarks/representation/README.md)，或运行[消融实验](benchmarks/ablation/README.md)。早期的[字符数估算](benchmarks/tokens/README.md)只反映工具回复的长度。

从 0.10.0 升级时，请查看[更新记录](CHANGELOG.md)。

## 适合初次参与的任务

### 补充 Linux 上手指南

[上手指南](docs/quickstart/README.zh-CN.md)目前覆盖 Windows 和 macOS。可以在 Ubuntu 桌面上从头安装，选 Codex 或 Claude Code 跑一遍本地演示。记录命令、版本、需要补装的软件包以及在哪一步用到。把指南加入索引，写清楚实际验证过的步骤。

### 在 Mac 上检查桌面交互

用你的编程助手照着 [macOS 指南](docs/quickstart/macos-codex.zh-CN.md)操作。在演示中暂停 Agent，编辑同一张工单，再到管理中心找到原始步骤。检查窗口按钮、快捷键和编辑菜单。报告 macOS 版本、芯片和各项结果。截图请先去掉个人信息。

### 验证 `auth_status` 的登录判断

部分[站点包](src/core/plaza/packs/)的登录检查还标着 `verified: false`。选一个你使用的网站，按[验证步骤](docs/auth-status.md)，分别用已登录和未登录的两个档案检查。两边都正确后再更新站点包。如果改了匹配规则，请给[探测测试](tests/auth_probe.test.ts)增加模拟用例。账号信息和原始响应只保留在本机。

### 翻译一篇上手指南

[界面](docs/localization.md)已支持繁体中文。[上手指南](docs/quickstart/README.zh-CN.md)目前有英文和简体中文。可以选一条安装路径译成你熟悉的语言。保留命令和报错原文，请另一位读者按步骤试一遍，再把译文加入索引。

## 浏览器与插件

### 用 Waymark Range 检查改动

[Waymark Range](https://github.com/guangxiangdebizi/waymark-range) 记录网站能看到的浏览器信息。修改设备身份、启动参数或输入插件时，按[对照步骤](CONTRIBUTING.zh-CN.md#用-waymark-range-做对照)比较普通 Chrome 和 Waymark。将观察到的差异做成本地回归测试。可参考[设备身份测试](tests/persona_coherence.test.ts)或[输入测试](tests/input_events.test.ts)。

### 增加插件示例

参照[插件协议](docs/plugins.md)和[示例](examples/plugins/)，增加一个键盘输入提供器或另一种 OCR 引擎。附上配置示例和使用模拟输入的测试，说明依赖、许可证、插件接收哪些数据，以及插件不可用时会发生什么。
