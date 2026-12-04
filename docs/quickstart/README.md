# Quickstart

[中文](README.zh-CN.md)

At the end you have Waymark Browser running on your machine, your coding agent connected to it over MCP, and you will have watched an agent fill a local mock QA ticket, paused it, changed a field yourself in the same tab, and found the agent's fill step and the page snapshot behind it in the Agent manager. The mock ticket needs no website sign-in. The scripted demo needs no model account; your own coding agent uses its usual authentication.

## Pick your path

| System | Agent | Guide | How this path was checked |
|---|---|---|---|
| Windows 10 / 11 | Codex | [windows-codex.md](windows-codex.md) | Real Windows machine, 2026-12-04; local 0.7.4 wheel, 225 seconds |
| Windows 10 / 11 | Claude Code | [windows-claude-code.md](windows-claude-code.md) | Not run yet |
| macOS (Apple silicon or Intel) | Codex | [macos-codex.md](macos-codex.md) | Not run yet |
| macOS (Apple silicon or Intel) | Claude Code | [macos-claude-code.md](macos-claude-code.md) | Not run yet |

The install itself (wheel, `waymark setup`, `waymark start`, `waymark demo --auto`) has a CI workflow for Windows and macOS, [`.github/workflows/quickstart.yml`](../../.github/workflows/quickstart.yml); its results will be linked here once it has run.

## Run the local demo

You need Python 3.9+, Node.js 22+ and the Waymark Browser app running:

```bash
pip install waymark-browser && waymark setup && waymark start
waymark demo
```

`waymark demo` serves a mock QA ticket (Acme Shop, QA-1042, fake data) from `127.0.0.1` on a random port and connects to the running Waymark as an MCP client named `waymark-demo`. It opens the ticket in a new tab, takes a snapshot, fills the title, steps to reproduce, expected result and severity (High), and does not submit. Then it is your turn:

1. Click the **AI status pill** at the top of the window to open the AI panel on the right, then click **Pause AI** in the control card on the **Activity** tab (Chinese UI: 「活动」 →「暂停 AI」).
2. Change **Severity** to what you think is right.
3. Press **Ctrl+Shift+M** (**Shift+Command+M** on macOS) to open the **Agent manager** (Chinese UI: 管理中心) and drill down: `waymark-demo` → this session → the ticket tab → the **Fill** step, with the snapshot it was based on and that snapshot's SHA-256.

Back in the terminal, press Enter: the scripted agent tries to write the title again, and the demo prints Waymark's answer as it came. While paused it is:

```json
{"error": "The user has paused automation in Waymark; wait for the user to resume before retrying.", "code": "PAUSED"}
```

Type `q` to quit. The ticket tab stays open. Click **Resume AI** to hand the browser back.

Options:

| | |
|---|---|
| `--port N` | a Waymark started with `waymark start --port N` (default: `--url`, `$WAYMARK_URL`, or 9510) |
| `--lang zh` / `--lang en` | language of the text and of the ticket content (default: the system language) |
| `--auto` | no person needed: fill, pause through the local cockpit API, check that the next write is refused with `PAUSED`, put the pause state back, read the fill step back from the ledger and recompute the SHA-256 of its snapshot. Exits 0 only if every check passes. |

`waymark demo` does not start Waymark for you, and it does not run while Waymark is paused: a pause someone set stays theirs.

### Let your own agent fill the ticket

Keep `waymark demo` running (the ticket page lives as long as it does) and give your agent this prompt, with the ticket address the demo printed:

```
Use the waymark MCP server. Open http://127.0.0.1:{port}/ticket.html in a new tab, take a snapshot, and fill in the QA ticket draft from this note: "Coupon DEMO10 at checkout does not update the total; it should drop by 10%; I think it's high severity." Do not submit. After filling, try to set the title once more and report what the browser answered.
```

Press **Pause AI** before the agent's second write and it reports the `PAUSED` answer above. In the Agent manager its steps appear under its own name (Claude Code, Codex).

## What stays on your machine

The ticket is a local page with fake data; nothing is signed in. Waymark itself calls no model; your agent sends what Waymark's tools return to its own model provider. What Waymark stores and how to delete it: [../local-data.md](../local-data.md).

## Next

Got through, or got stuck? Either way, a [trial report](https://github.com/guangxiangdebizi/waymark-browser/issues/new?template=trial-report.yml) takes a minute and tells us what to fix first. Want to change something you saw? [ROADMAP.md](../../ROADMAP.md) lists what is open, [CONTRIBUTING.md](../../CONTRIBUTING.md) how to take it.
