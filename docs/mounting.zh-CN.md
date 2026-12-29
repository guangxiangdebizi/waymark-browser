# 挂载脚本：一步把一个文件变成自动化

电脑上随便哪个位置的脚本，都可以变成一个自动化：它要填的东西变成表单，点一下就运行，也可以到点自己跑；每次运行都有记录，留着过程、表格、文件和一句结论。脚本本身不需要为 Waymark 做任何改动。

支持 Python、JavaScript、PowerShell、Shell 和批处理文件，也支持 `.exe` 程序。它们在这台电脑上运行，和你自己启动时一样，用的是你的权限。

## 三种添加方法

**在页面上。** 打开“自动化”，点“添加脚本…”，或者直接把文件拖到页面上。那个框里可以放：文件的完整路径、你平时启动它的整行命令、crontab 里的一行，或者脚本的内容。Waymark 先读一遍，给出表单，这时不会运行脚本。点“保存并试跑”，它马上运行，你能看到它说的每一句话。

**用命令行。**

```console
$ waymark recipes add D:\kit\stock.py --run
$ waymark recipes add "python D:\kit\run.py trends --day 3" --when "每天 08:30"
$ waymark recipes add stock.py --check          # 只说读到了什么，不添加
```

**让 AI 来加。** AI 用 MCP 工具 `automations`：`check` 读脚本，`add` 提出添加。你在管理页面里允许一次，在那之前什么都不会运行。AI 用路径提出的脚本，只按你允许时的样子运行；文件之后有改动，运行就会停下并说明原因，等你再看一遍。

## 能认出什么

| 脚本 | 读到的内容 |
|---|---|
| Python | `argparse`、`click`、`typer` 的参数，包括类型、选项、默认值和说明；`sys.argv[1]` 这类写法；文件开头的说明；当前 Python 缺少的包 |
| PowerShell | `param()` 里的参数、`ValidateSet`、`Mandatory`，以及注释里的帮助 |
| JavaScript | Node 的 `parseArgs`、`commander`、`yargs`、`process.argv[2]` |
| Shell 和批处理 | 用了几个参数（`$1`、`%2`） |

Python 和 PowerShell 的脚本由它们自己的解析器读，里面的代码不会执行。粘贴整行命令时，命令里的参数会直接填进表单。

没有人守着时会出什么问题，也会提前告诉你：缺哪个包，附上安装命令；脚本会停下来等人输入；脚本自己一直循环，这种情况交给定时更合适；脚本里有写错的地方。如果平常用的 Python 缺包，而这台电脑上另一个 Python 都有，就会改用那一个，表单里会写明。

### 用哪个 Python

先用项目自己的环境：脚本旁边或往上三层以内（不超出所在仓库）的 `.venv`、`venv`、`env`。脚本里写了[内联依赖](https://peps.python.org/pep-0723/)，并且装了 `uv`，就用 `uv`。都没有就用搜索路径里的第一个 `python`。也可以在表单里指定。

### 在脚本里直接写明

文件开头的注释优先于自动识别的结果：

```python
# waymark name: 每天查库存
# waymark about: 看三家店的库存，快没了就告诉我。
# waymark input shop (url, required): 店铺网址
# waymark input days (number, --days) = 7: 往前看几天
# waymark input mode (fast|slow) = fast
# waymark when: 每天 08:30
# waymark limit: 20 分钟
```

除了 `#`，也可以用 `//`、`REM`、`::`、`--`。写了 `--days` 这样的标志，就作为命令行参数传入；没写就从环境变量里读，这里是 `WAYMARK_INPUT_SHOP`。类型可以写 `text`、`number`、`integer`、`yes/no`、`list`、`url`、`file`、`secret`、`multiline`，也可以写中文：文字、数字、整数、是否、列表、网址、文件、密码、多行、必填。几个选项之间用 `|` 隔开。

## 脚本能拿到什么

| 变量 | 内容 |
|---|---|
| `WAYMARK_INPUT_<名字>` | 一项输入；列表是每行一个 |
| `WAYMARK_INPUTS` | 一个 JSON 文件，包含全部输入，密码除外 |
| `WAYMARK_FOLDER` | 这次运行的文件夹，放进去的文件会跟着这次运行保存，可以下载 |
| `WAYMARK_BEFORE` | 由另一个自动化触发时，前一次运行的结果，是一个 JSON 文件 |
| `WAYMARK_URL`、`WAYMARK_TOKEN` | 怎么找到这个 Waymark。`waymark` 命令和它的 Python 客户端会自己读取，所以脚本不用任何设置就能打开网页、读取和操作。只有开启了访问令牌时才有 `WAYMARK_TOKEN`，运行结束就失效 |
| `WAYMARK_PROFILE`、`WAYMARK_JOB` | 这次运行用的账号，以及它的编号 |

输入输出都是 UTF-8。运行时没有人能打字：脚本要是停下来等输入，会报错结束，并说明原因。

按路径添加的脚本，从它自己所在的文件夹启动。内容存在 Waymark 里的脚本，从这次运行的文件夹启动，它写出的文件都会跟着这次运行保存。

## 脚本可以说什么

什么都不说也行：退出码是 0 就算成功，最后打印的一行就是结论。想说得更多，就在标准输出里打印 JSON：

```python
print(json.dumps({"progress": [3, 10], "now": "第三家店"}))            # 运行中
print(json.dumps({"summary": "3 件快没了", "rows": [...]}))            # 最后一行
```

| 结果里的字段 | 含义 |
|---|---|
| `summary` | 一句结论 |
| `rows` | 一张表：由对象组成的列表 |
| `blocks` | 带标题的表格、文字、数字、链接和文件，写法和[工作流模块](scheduled-workflows.zh-CN.md)一样 |
| `found` | 值得告诉你的事：文字列表，或者 `{text, value, url}` 的列表 |
| `ok: false`、`error` | 程序结束了，但事情没做成 |
| `next` | 在这个时间之前不会有新东西 |
| `more` | 还有没做完的部分 |
| `done` | 事情彻底做完了，定时任务会自己关掉 |

一段分成好几行打印的 JSON 也能认出来。其他打印内容都算运行过程，每一行前面带时间。

## 让它自己跑

在卡片上点“让它自己定时跑…”，或者用 `waymark recipes schedule`、`automations {"action": "schedule"}`。定时、历史和导出与其他自动化完全一样（[recipes.md](recipes.md)，英文）。

- 不另外设置的话，一次最多跑 60 分钟。到时间会结束，记为没跑完，之前说过的话都留着。
- 同一个脚本的两个定时任务不会同时运行。能同时跑几个脚本，由 `ecosystem.modulesAtOnce` 决定。
- 停止一次运行时，脚本启动的其他程序也会一起结束。Waymark 退出时也是这样。
- 会发布、删除或付款的脚本，可以在“更多设置”里标出来。之后每次运行或每个定时任务都要先得到你的允许，和[其他自动化](recipes.md#effects-and-grants)一样。

## 修改和移除

按路径添加的脚本会跟着原文件走：改了文件，下次运行就是新的。每次运行都记下当时文件的 SHA-256，以后能看出什么时候改过。粘贴进来的脚本在表单里改。改过之后定时任务照常运行；只有当它要做的事比原来更进一步（例如从草稿变成发布），才会再问你一次。

“移除”会拿走这个自动化和它的定时任务，并且可以撤销。你的脚本文件不会被删除。粘贴进来的内容会在 `recipes/removed` 里保留 30 天。

## 写进自动化包

程序也是自动化里的一种步骤：`{"kind": "program", "run": "job.py", "with": "python", "args": ["--fast", {"input": "day", "flag": "--day"}]}`。它必须独占一个阶段，这个阶段至少是 `draft`，因为没人能预先知道程序会做什么。后面的阶段能在 `WAYMARK_BEFORE` 里拿到它的结果，所以一个自动化可以分三步抓取、清洗、发送，也可以先读网页，再把数据交给脚本。别人提供的包只能运行自己带来的文件，而且要你先信任它的哈希值（[plaza.md](plaza.md)，英文）。

## 需要知道的限制

- 密码不会写进过程、结果和记录。但是如果脚本把密码作为命令行参数接收，同一用户的其他程序能在命令行里看到它；改从 `WAYMARK_INPUT_…` 读取就没有这个问题。
- 批处理文件的参数里不能有 `& | < > ^ % ! "`，因为 Windows 会把后面的内容当成命令执行。遇到这种情况会拒绝运行；脚本可以改从环境变量读取。
- 运行过程最多保留前 64 MB。
