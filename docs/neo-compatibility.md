# Moving from BrowserOS neo to Waymark

[简体中文](neo-compatibility.zh-CN.md)

Run one task on a test page first. Check the tools, arguments and results before changing your client's MCP settings. The desktop app listens at `http://127.0.0.1:9510/mcp` by default. For another port, use the address printed by `waymark start`.

## Choose tools by task

| Your previous task | How to do it in Waymark 0.40.2 |
|---|---|
| Label a task and manage tabs | Give the session a name with `name_session`. Open or list tabs with `tabs`. Pass the corresponding page ID back on later calls. You can also use `tab_groups`, `windows` and `history`. |
| Find and operate a control | `snapshot` returns controls and their references. Use `act` to interact and `expect` to check the result. Get fresh references when the page changes. Use `batch` for consecutive steps. |
| Read or find content | Use `read` for text or Markdown and `grep` to search. See [structured reads](extract.md) to extract repeated fields. |
| Wait for a person | Call `request_human_help` to ask and `await_human_help` to wait for a response. Use `challenge` for site verification. |
| Capture a screenshot, export or transfer files | Use `screenshot`, `pdf`, `upload` and `download` respectively. See [download rules](downloads.md). |
| Run an old `run` script | Waymark has no MCP script runtime called `run`. Break the steps into the calls above or connect an [external program](external-programs.md). `evaluate` runs page scripts subject to [script settings](page-scripts.md). |
| Review a run | Use `audit` to inspect the ledger. See [the evidence behind an action](provenance.md). |

If your client lists only some tools, check its [tool profile](tool-profiles.md). The default address provides the `full` list.
