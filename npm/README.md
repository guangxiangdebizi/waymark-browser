# waymark-browser (npm)

Install and start [Waymark](https://github.com/guangxiangdebizi/waymark-browser), the open-source desktop browser that AI agents (Claude Code, Codex, WorkBuddy and any MCP client) and people share:

```bash
npx waymark-browser
```

The first run creates a private Python environment in `~/.waymark/venv`, installs the `waymark-browser` CLI of the same version from PyPI (local ddddocr CAPTCHA solving included), sets up the desktop app and starts it. Later runs just start it; after an upgrade it updates the app first.

Everything is on out of the box: ddddocr for text, slider and click CAPTCHAs, human-like pointer paths and typing, autonomous pointer drift while the agent thinks, a screenshot after each step in the action ledger, and page scripts for `evaluate`. Pointer drift has a switch in Settings; the others are turned off in `config/local.json` (see the main README).

Any CLI command works through npx too:

```bash
npx waymark-browser doctor     # check Python, Node.js, ddddocr and the app
npx waymark-browser stop
npx waymark-browser mcp        # stdio MCP bridge for clients without HTTP transport
```

Needs Node.js 22+ and Python 3.9+ (on Windows a missing Python is installed for the current user with winget). If PyPI is unreachable it retries through a mirror.

## 中文

```bash
npx waymark-browser
```

第一次运行会在 `~/.waymark/venv` 建一个独立的 Python 环境，从 PyPI 装同版本的 `waymark-browser` 命令行（自带本地 ddddocr 验证码识别），装好桌面浏览器并启动；以后再运行就直接启动，升级后会先更新浏览器。

所有功能默认开启：ddddocr 识别文字/滑块/点选验证码、拟人鼠标轨迹与打字、AI 思考时鼠标自主游走、每步操作截图存进溯源记录、`evaluate` 页面脚本。鼠标游走可在「设置」里关；其余在 `config/local.json` 里关（见主仓库 README）。

需要 Node.js 22+ 和 Python 3.9+（Windows 上没有 Python 会用 winget 为当前用户自动安装）。连不上 PyPI 时会自动改用国内镜像。
