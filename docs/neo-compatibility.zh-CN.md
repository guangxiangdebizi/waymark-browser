# 从 BrowserOS neo 迁移到 Waymark

[English](neo-compatibility.md)

先在测试页面上运行一项任务，确认工具、参数和返回值，再修改客户端的 MCP 配置。Waymark 默认地址是
`http://127.0.0.1:9510/mcp`。如果你用的是另一个端口，请使用 `waymark start` 打印的地址。

## 按任务选择工具

| 原来的任务 | Waymark 0.40.2 中的做法 |
|---|---|
| 标记任务、管理标签页 | 用 `name_session` 命名会话。用 `tabs` 打开或列出标签页，后续操作传回对应的页面 ID。另有 `tab_groups`、`windows` 和 `history`。 |
| 找到控件并操作 | `snapshot` 返回控件和引用。用 `act` 操作，用 `expect` 检查结果。页面变化后重新获取引用。连续步骤可用 `batch`。 |
| 阅读或查找内容 | 用 `read` 读文本或 Markdown，用 `grep` 搜索。提取重复字段见[结构化读取](extract.md)。 |
| 等待人工处理 | `request_human_help` 发起请求，`await_human_help` 等待结果。网站验证可用 `challenge`。 |
| 截图、导出、传文件 | 分别用 `screenshot`、`pdf`、`upload`、`download`。参阅[下载规则](downloads.md)。 |
| 运行旧的 `run` 脚本 | Waymark 的 MCP 工具没有同名脚本运行环境。把操作拆成上述工具调用，或用[外部程序](external-programs.md)连接。`evaluate` 运行页面脚本，受[脚本设置](page-scripts.md)限制。 |
| 查看执行记录 | 用 `audit` 查看动作账本，参阅[操作依据](provenance.md)。 |

如果客户端只列出部分工具，请查看[工具列表设置](tool-profiles.md)。使用默认地址时提供 `full` 列表。

