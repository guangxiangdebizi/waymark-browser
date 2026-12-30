# Ask Waymark

[简体中文](assistant.zh-CN.md)

Choose **Assistant** in the console or press **Ctrl+J** (**Command+J** on Mac). On a phone, it fills the screen. On a wider display, drag the divider or focus it and use the arrow keys. Double-click the divider to restore its usual width.

## Connect your model

1. Paste the provider's key, settings, environment lines or curl command in **Connect a model first**. Use text, not an image. Waymark reads it on the computer running Waymark. It does not execute the command or send the paste to the provider.
2. Check the **host**, model and key ending. If several providers match, choose the one that issued the key. Open **Details** to edit the address or enter the exact model name. Remote addresses require HTTPS. Only a loopback address can use HTTP.
3. Select **Connect**. This sends a test request to the provider. The provider may charge for tests and conversations. If you started from Home with a request, that request starts once the connection works.

Waymark reaches a provider the way your other programs do. It follows the system proxy and trusts the certificates of the system. It does not follow a redirect with your key.

For a local model, start Ollama or LM Studio on the Waymark computer, load a model, then select it in the panel. A chat-only model cannot call tools. Choose a model with tool support to perform tasks.

## Try a task

Open a schedule and ask: “When does this run next?” The chip above the message shows what “this” refers to. Remove it to leave out the selection. To try a new automation, give the assistant the actual page addresses and ask: “Check these prices every morning at 8 and tell me what changed.”

The assistant uses Waymark's MCP server. Review requests to access page contents or change something. Check the target, time, parameters and any proposed script before approving. For a page, the card names the control and the site, and your answer holds for that page only: if the tab has gone to another site since, nothing is done. **Everything this step was given** opens the exact call. If the card shows the text that will be sent, you can change it there, and your version is the one that goes. A [mounted script](mounting.md) may run with your computer account's permissions. Decline if the scope is wrong. A reply from the model is not a receipt: check **Automations** and **Schedules** for the saved work and its next run.

Closing the panel does not stop a running conversation. Use **Stop** to interrupt it; finished actions are not undone. Reopen **Chats** to search titles and messages. Use the chat menu to rename, export or delete a conversation. Use **Undo** immediately to restore a deletion.

## Data and costs

- Connection secrets are sealed in `secrets/assistant.enc` in Waymark's data folder. A temporary paste expires after ten minutes. To change to a different origin, supply its key again. Never paste a secret into a chat or use one as a name or URL.
- Conversation records in `assistant/` are separate from the sealed connection file. Treat the data folder and exports as private. A remote model receives messages, selected context and tool results, which can include page text. A local endpoint can also forward data if configured to do so.
- The model menu shows usage. Stop an active turn before switching its model. For long tasks, Waymark asks before continuing past its step budget. Operators can set positive integers in the Waymark process environment: `WAYMARK_ASSISTANT_STEPS` (default 25), `WAYMARK_ASSISTANT_CONTEXT_TOKENS` (64,000 fallback for unknown context windows), and `WAYMARK_ASSISTANT_RESULT_CHARS` (24,000 for a tool result). These are not a currency limit.
