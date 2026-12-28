# Connect an AI application

[简体中文](client-setup.zh-CN.md) · [Quickstart](quickstart/README.md)

Open **Connected agents** in the Waymark console. Search for the application by name. The console operates on the computer running Waymark, including when you read it on your phone. A loopback address on another computer points to that other computer.

- **Connect** adds a Waymark entry to a detected application's user settings. The console reads the configuration back and shows the file and any backup. Moving an entry from another instance requires confirmation. Disabled or unreadable entries need attention in the client.
- **Configured** means Waymark found an entry. Restart or reload the application as needed and approve the server in the client. **Check connection** refreshes the local evidence and offers a read-only test prompt. Ask the AI to list tabs, then refresh. **Using Waymark** means there is an active task. Some applications identify themselves with a generic MCP name. If no recent activity appears, check **Tasks** for the request.
- **Import in app** prepares a configuration. Finish the import and enable the tools in the target app. An install link only opens an approval flow. If the application or browser does not handle it, copy the JSON.

The following paths are user-level defaults. A workspace override can take precedence. Waymark preserves other entries and backs up existing files before editing. See [registration checks and repair](rollout-routing.md#clients-registered-at-an-address) for command-line diagnostics.

| Application | Configuration |
| --- | --- |
| Claude Code, Claude Desktop, Codex, Cursor, WorkBuddy, VS Code | Existing user settings. The menu shows the exact file for this host. [VS Code](https://code.visualstudio.com/api/extension-guides/ai/mcp) also accepts an install link. |
| [Qwen Code](https://qwenlm.github.io/qwen-code-docs/en/users/features/mcp/), [Gemini CLI](https://geminicli.com/docs/tools/mcp-server/) | `~/.qwen/settings.json`, `~/.gemini/settings.json` with `httpUrl` for Streamable HTTP |
| [Kiro](https://kiro.dev/docs/mcp/configuration/), [Kimi Code CLI](https://moonshotai.github.io/kimi-cli/en/customization/mcp), [Qoder CLI](https://docs.qoder.com/cli/mcp-reference) | `~/.kiro/settings/mcp.json`, `~/.kimi/mcp.json`, `~/.qoder/settings.json` |
| [Antigravity](https://antigravity.google/docs/mcp/), [Windsurf editor](https://docs.devin.ai/windsurf/plugins/cascade/mcp) | `~/.gemini/config/mcp_config.json`, `~/.codeium/windsurf/mcp_config.json`. For Windsurf enable the editor's MCP discovery source. Cascade's separate Devin configuration and Next builds are outside this target. |
| [GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers) | `~/.copilot/mcp-config.json` or the directory named by `COPILOT_HOME` |
| [Zed](https://zed.dev/docs/ai/mcp), [OpenCode](https://opencode.ai/docs/mcp-servers) | `~/.config/zed/settings.json` under `context_servers` (Windows uses `%APPDATA%/Zed`), `~/.config/opencode/opencode.json` under `mcp`. Prefer an existing `opencode.jsonc`. The config root honors `XDG_CONFIG_HOME`. |
| [LM Studio](https://lmstudio.ai/docs/app/mcp/deeplink) | `~/.lmstudio/mcp.json` or the install link |

## Import from the console

- [QwenWork](https://docs.qwenwork.cn/features/connectors) uses **Extensions → Connectors → Add → Paste JSON**. Import the configuration, then enable Waymark in Installed. Qwen Code is a separate app.
- [Cherry Studio](https://github.com/CherryHQ/cherry-studio/blob/v2.2.12/src/main/services/protocol/handlers/mcpInstall.ts) and [TRAE China](https://docs.trae.cn/ide_mcp-server-install-links) have installation links for HTTP. Review the entry, enable it and select it for the assistant.
- [Cline](https://docs.cline.bot/mcp/mcp-overview) accepts the Streamable HTTP entry in MCP settings. [CodeBuddy](https://www.codebuddy.ai/docs/zh/ide/User-guide/MCP) uses the local stdio bridge here.

With token access enabled, use the generated local bridge configuration. The application must be able to run `waymark` on the same host. No command or access token is sent in an install link. Import only the Waymark entry into existing settings. A link may require opening the console in a desktop browser on the same computer.
