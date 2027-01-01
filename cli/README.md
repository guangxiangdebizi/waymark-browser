<!-- mcp-name: io.github.guangxiangdebizi/waymark-browser -->
# waymark-browser

[Waymark](https://github.com/guangxiangdebizi/waymark-browser) is a desktop browser you can share with AI agents. Let an agent fill a form, pause it to make a correction, then check which page and controls it saw. You can also watch public pages on a schedule without an agent.

This package includes the `waymark` command, a Python client, a bridge for Model Context Protocol (MCP) clients and the source for the desktop app.

## Install and try it

You need Python 3.9+ and Node.js 22.13+ with npm. In a Python virtual environment, run

```bash
python -m pip install waymark-browser
waymark setup
waymark start
waymark demo
```

To keep the CLI in its own environment, use `pipx install waymark-browser` in place of the pip command. Setup downloads dependencies and Electron, then builds the app. On later visits, run `waymark start` to open the window.

The demo uses a local test form and a scripted agent. Click **Take over** under the page and edit the draft. Press Enter in the terminal to see the next edit refused with `HUMAN_TAKEOVER`. Type `q` to quit the demo, then click **Hand back**.

If the window doesn't open, run `waymark doctor`. On Windows, if the command launcher is blocked, use `python -m waymark_browser start` with the Python that installed it. On Linux without a display, use `xvfb-run -a waymark start --foreground` and run other commands in another terminal. See the [setup guides](https://github.com/guangxiangdebizi/waymark-browser/blob/main/docs/quickstart/README.md).

**Before signing in**, review **Settings → Saved sign-ins**. By default, Waymark can save successful sign-ins and let agents reuse them on the same site in the same profile without asking. In your own terminal, run `waymark passwords --approval ask` to approve each use, or `waymark passwords --enabled off` to disable saving and reuse. See [saved sign-ins](https://github.com/guangxiangdebizi/waymark-browser/blob/main/docs/protected-login.md).

## Connect an agent

With Waymark running, choose the command for your MCP client.

```bash
# Claude Code
claude mcp add --transport http --scope user waymark "http://127.0.0.1:9510/mcp?profile=extended"

# Codex
codex mcp add waymark --url "http://127.0.0.1:9510/mcp?profile=extended"
```

Restart the client and ask it to open `https://example.com` in Waymark and read the heading. The `extended` [tool profile](https://github.com/guangxiangdebizi/waymark-browser/blob/main/docs/tool-profiles.md) loads a smaller tool list. The agent can find other tools with `discover`.

For a client that uses standard input and output, add this entry to its MCP configuration.

```json
{
  "mcpServers": {
    "waymark": {
      "command": "waymark",
      "args": ["mcp", "--autostart", "--profile", "extended"]
    }
  }
}
```

The control port accepts local programs without a token by default. Tool profiles only change what a client sees. To limit what a client can do, see [access tokens](https://github.com/guangxiangdebizi/waymark-browser/blob/main/docs/access.md).

## Drive a tab from the terminal

Run these in the same terminal. Without a tab number, `snapshot` and `read` use the last tab you used in that terminal.

```bash
waymark open https://example.com
waymark snapshot
waymark read --grep Example
waymark tabs --mine
```

A snapshot gives each control a reference. On a page with a search form, if the field is `e4` and the button is `e7`, use `waymark fill e4=tea` and `waymark click e7`. Take another snapshot after the page changes.

| To do this | Run |
| --- | --- |
| List profiles and inspect sign-in hints from local cookies | `waymark profiles`, `waymark auth --offline` |
| Check the proxy pool and routing rules | `waymark network status`, `waymark network rules get` |
| See running and recent tasks | `waymark tasks` |
| Pause all agents or give back control | `waymark pause`, `waymark resume` |
| See which actions need approval | `waymark confirm` |
| Find an event ID and inspect its page snapshot | `waymark audit --limit 20 --json`, then `waymark trace ID` |
| See what a page watch needs and inspect scheduled runs | `waymark recipes show watch.pages`, `waymark schedules list`, `waymark recipes runs` |
| List tools or get help with a command | `waymark tools`, `waymark read --help` |
| Close the app | `waymark stop` |

## Use the Python SDK

Install with pip in the environment that runs your script. Start Waymark first, then reuse one client for a sequence of calls.

```python
from waymark_browser import WaymarkClient

with WaymarkClient(agent="reader", session="example") as wm:
    tab = wm.call("tabs", {"action": "new", "url": "https://example.com"})
    try:
        page = wm.read(page=tab["id"])
        print(page["text"] if page["outcome"] == "content" else page["outcome"])
    finally:
        wm.call("tabs", {"action": "close", "page": tab["id"]})
```

Use `wm.tools()` to list tools and `wm.call(name, args)` to call one. Leaving the block closes the connection. Close any tabs you opened explicitly, as above. If the connection breaks during a write, check the page before repeating it. For Playwright, see [temporary access to a signed-in profile](https://github.com/guangxiangdebizi/waymark-browser/blob/main/docs/external-programs.md).

## New in 0.46.0

Choose compatibility patches or a verified local kernel for an idle account in Settings > General > Browser mode or with `waymark profiles --configure work --browser-mode compat`. Use `kernel` for a configured local browser or `original` to restore the previous policy. Waymark checks the executable before probing and starting it. This update does not replace your browser or move existing accounts. See the [release notes](https://github.com/guangxiangdebizi/waymark-browser/releases/tag/v0.46.0).

## New in 0.45.0

The browser of an account made from now on has the account's time zone, language and mouse from its start. The desktop app starts when a kept tab belongs to an account that is gone, and a click that opens a window answers without a wait of three seconds. See the [release notes](https://github.com/guangxiangdebizi/waymark-browser/releases/tag/v0.45.0).

## New in 0.44.0

Please upgrade: sites in a tab of the desktop window now ask before they get the camera, the microphone or your location, and their icons no longer come around the proxy of the account. A grant to publish covers what you saw. `waymark tidy` shows what takes up space, `waymark requests` what a site received, and an update of the desktop app keeps its browsers open. See the [release notes](https://github.com/guangxiangdebizi/waymark-browser/releases/tag/v0.44.0).

## New in 0.43.0

Automatic updates install the packages a release needs. `waymark update status` says since when an instance has been waiting, and `waymark doctor` names one that was busy for a week. On macOS and Linux, connected apps are given the full path of `waymark`. See the [release notes](https://github.com/guangxiangdebizi/waymark-browser/releases/tag/v0.43.0).

## New in 0.42.2

On phone profiles, Waymark finishes the audit screenshot before tapping an upload control. After dragging, the next tap no longer lands while the page is still moving. See the [upgrade instructions](https://github.com/guangxiangdebizi/waymark-browser/releases/tag/v0.42.2).

## New in 0.42.1

Please upgrade: web pages are now kept away from the DevTools port of the browsers that Waymark drives, while agents and programs connect as before. `waymark setup` leaves a running Waymark alone, `waymark start` waits for an update under way, and an update that fails half-way brings the old version back. The [release notes](https://github.com/guangxiangdebizi/waymark-browser/releases/tag/v0.42.1) have the rest.

## New in 0.42.0

Drop a script into **Automations**, review its form, then run it once or schedule it. Wait for new files or a previous job, and compare results with earlier runs. The built-in assistant can use the same tools with your chosen model. You do not need a model to use the forms.

Windows users with registered CLI instances can opt in to verified updates between jobs after upgrading both the CLI and app. See [requirements and limits](https://github.com/guangxiangdebizi/waymark-browser/blob/v0.42.0/docs/rollout-routing.md#automatic-updates-between-jobs-windows) and [release notes](https://github.com/guangxiangdebizi/waymark-browser/releases/tag/v0.42.0).

## What's new since 0.10.0

Schedule [checks for price changes, new posts and page edits](https://github.com/guangxiangdebizi/waymark-browser/blob/main/docs/strategies.md), then export the results. Give each account its own proxy route and device settings. Set `safety.mode` to [`review-writes`](https://github.com/guangxiangdebizi/waymark-browser/blob/main/docs/shared-control.md) to review a proposed post or payment before an agent acts. Look up a watch result by its schedule or recipe run ID.

[From 0.10 to 0.40.2](https://github.com/guangxiangdebizi/waymark-browser#from-010-to-0402) · [Changelog](https://github.com/guangxiangdebizi/waymark-browser/blob/main/CHANGELOG.md)

[Waymark Range](https://github.com/guangxiangdebizi/waymark-range) compares what a website can observe in Waymark and ordinary Chrome.

## Upgrade from 0.10.0

You can upgrade directly. Save drafts and quit Waymark. Copy `data/`, custom plugins and configuration changes to a safe place outside the app folder (normally `~/.waymark/app`). Setup keeps `data/` and `config/local.json` but replaces the other configuration files. Keep your backup for rollback. Version 0.10.0 cannot read the new encrypted files.

Use Node.js 22.13+ and your original OS account and Python environment. The pip command updates the CLI. Setup updates the desktop app.

```bash
python -m pip install --upgrade waymark-browser
waymark setup
```

For pipx, use `pipx upgrade waymark-browser` for the first line. If you chose a custom location, use `waymark setup --dir DIR` with the original folder for the second line.

Restore any other custom files you need. Run `waymark start` (or `waymark start --app-dir DIR`), then `waymark doctor`. The first start migrates stored data. Run `waymark secrets` to check the key store and `waymark passwords --list` to review saved sign-ins before reconnecting agents.

Keep the bare `/mcp` address if your script uses the full tool list. Check for unknown arguments, which now return `USAGE`. JavaScript [workflow plugins](https://github.com/guangxiangdebizi/waymark-browser/blob/main/docs/plugins.md#workflow-plugins) need a JSON manifest and a trusted hash.

See [what Waymark stores](https://github.com/guangxiangdebizi/waymark-browser/blob/main/docs/local-data.md) and the [0.40.2 upgrade notes](https://github.com/guangxiangdebizi/waymark-browser/releases/tag/v0.40.2).
