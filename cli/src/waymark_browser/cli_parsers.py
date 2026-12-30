"""Argument parser builder for Waymark CLI."""
from __future__ import annotations

import argparse

from . import __version__, neo_tools, trace_commands
from .cli_format import TABLE_FORMATS, check_ref, examples
from .commands.backup_cmd import add_backup_parsers
from .service import add_service_parser
from .commands.claims_cmd import add_claims_parser
from .commands.clients_cmd import add_clients_parser
from .commands.confirm_cmd import add_confirm_parser
from .commands.run_cmd import add_run_parser
from .commands.recipes_cmd import add_recipes_parser
from .commands.experiment_cmd import add_experiment_parser
from .commands.requests_cmd import add_requests_parser
from .commands.sync_cmd import add_sync_parser
from .commands.tokens_cmd import add_tokens_parser
from .ext_commands import add_ext_parsers


def word_count(text: str) -> int | str:
    if text.lower() == "all" or text.isdigit():
        return text.lower() if text.lower() == "all" else int(text)
    raise argparse.ArgumentTypeError(f"{text!r} is not a number of words, nor \"all\"")


def build_parser(page_arg) -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="waymark", description="Drive Waymark, the open-source browser for AI agents, from the terminal.",
                                     formatter_class=argparse.RawDescriptionHelpFormatter, epilog=examples(
                                         "waymark open https://example.com        # prints the new tab's id, e.g. 3",
                                         "waymark snapshot 3                      # elements with refs: [ref=e4] text \"Name\" empty",
                                         "waymark fill 3 e4=Tom e5=tom@example.com",
                                         "waymark click 3 e7",
                                         "waymark read 3 --grep price             # only the lines that mention price",
                                         "waymark read --grep price               # PAGE left out: the tab you used last",
                                         "waymark tabs --mine                     # the tabs you opened",
                                         "waymark call wait page=3 ms=2000        # any tool; key=value works in PowerShell too",
                                         "waymark --session daily open ...        # a script or a second agent gives its commands one name (or WAYMARK_SESSION=daily)",
                                         "Run `waymark COMMAND --help` for each command's own examples."))
    parser.add_argument("--url", help="Waymark base URL (default $WAYMARK_URL or http://127.0.0.1:9510)")
    parser.add_argument("--json", action="store_true", help="print raw JSON")
    parser.add_argument("--agent", help="who is driving (default $WAYMARK_AGENT, else detected from the agent's environment, else 'human' in a terminal)")
    parser.add_argument("--session", help="session id to group commands under: what one session opens, only that session closes (default $WAYMARK_SESSION, the agent's own session id, or this terminal)")
    parser.add_argument("--job", help="name of the job this call belongs to: every connection that gives the same name is one task (default $WAYMARK_JOB)")
    parser.add_argument("--window", help="label for your window or worker, e.g. 'codex #2' (default $WAYMARK_WINDOW)")
    parser.add_argument("--ascii", action="store_true", help="ASCII-only output: JSON with \\uXXXX escapes (also $WAYMARK_ASCII=1; automatic when the console cannot show Unicode)")
    parser.add_argument("--version", action="version", version=f"waymark-browser {__version__}")
    sub = parser.add_subparsers(dest="command", metavar="COMMAND")
    # Accept --json/--url after the subcommand too (`waymark audit --json`); SUPPRESS keeps the global value otherwise.
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--json", action="store_true", default=argparse.SUPPRESS, help="print raw JSON")
    common.add_argument("--url", default=argparse.SUPPRESS, help="Waymark base URL")
    common.add_argument("--agent", default=argparse.SUPPRESS, help="who is driving: claude-code, codex, workbuddy, human... (default $WAYMARK_AGENT or auto-detected)")
    common.add_argument("--session", default=argparse.SUPPRESS, help="your session id, kept across commands (default $WAYMARK_SESSION or the agent's own)")
    common.add_argument("--job", default=argparse.SUPPRESS, help="name of the job this call belongs to (default $WAYMARK_JOB)")
    common.add_argument("--window", default=argparse.SUPPRESS, help="label of your window or worker (default $WAYMARK_WINDOW)")
    common.add_argument("--ascii", action="store_true", default=argparse.SUPPRESS, help="ASCII-only output (JSON escapes)")
    original_add_parser = sub.add_parser
    sub.add_parser = lambda *a, **k: original_add_parser(*a, parents=[common], formatter_class=argparse.RawDescriptionHelpFormatter, **k)  # type: ignore[method-assign]

    p = sub.add_parser("setup", help="install and build the Waymark desktop app")
    p.add_argument("--dir", help="install directory (default ~/.waymark/app)")
    p.add_argument("--ref", help="download this release (vX.Y.Z) and check it against its published checksums; other refs need --allow-unverified")
    p.add_argument("--archive", metavar="FILE", help="install from a local release .zip or source .tar.gz (git archive --format=tar.gz --prefix=waymark-browser/ HEAD)")
    p.add_argument("--allow-unverified", action="store_true", help="install the source of --ref (a branch, a commit, an old tag) although nothing published vouches for it")
    p.add_argument("--allow-downgrade", action="store_true", help="replace the installed app with an older version")
    p.add_argument("--no-build", action="store_true", help="only install the app source")
    p.add_argument("--applications", metavar="DIR", help="macOS: put Waymark.app into this folder, e.g. /Applications; later setups keep it up to date")
    p.add_argument("--port", type=int, help="macOS: the port that Waymark.app starts at")

    p = sub.add_parser("start", help="start the desktop app")
    source = p.add_mutually_exclusive_group()
    source.add_argument("--new", action="store_true", help="register a project instance on --port")
    source.add_argument("--adopt", metavar="CONFIG", help="register a stopped instance with this config")
    p.add_argument("--headless", action="store_true", help="use the server without a window")
    p.add_argument("--data", metavar="DIR", help="where the project keeps its data")
    p.add_argument("--name", help="name in the instance list")
    p.add_argument("--app-dir")
    p.add_argument("--port", type=int)
    p.add_argument("--foreground", action="store_true", help="stay attached (Ctrl+C to quit)")
    p.add_argument("--timeout", type=float, default=120)
    p.add_argument("--as-process", type=int, help=argparse.SUPPRESS)  # these two: Waymark.app was opened (mac_app.py)
    p.add_argument("--program", help=argparse.SUPPRESS)
    p = sub.add_parser("forget", help="unregister a stopped instance and keep its data")
    p.add_argument("--port", type=int, required=True)
    p = sub.add_parser("stop", help="stop a task, or stop the app when no task ID is given")
    p.add_argument("id", nargs="?")
    p.add_argument("--close-tabs", action=argparse.BooleanOptionalAction, default=None)
    p.add_argument("--port", type=int, help="close the Waymark on this port, however it was started")
    p.add_argument("--force", action="store_true", help="with --port: also while work is in progress there")
    p = sub.add_parser("doctor", help="check Node.js, the app install, local engines and live fingerprint stealth", epilog=examples(
        "waymark doctor                                              # the CLI's own target (--url, $WAYMARK_URL or 9510)",
        "waymark doctor --mcp-endpoint http://127.0.0.1:9510/mcp     # also: does the MCP client registered there reach the same instance?",
        "waymark doctor fingerprint --profile default --json         # run live browser fingerprint & stealth probe (#98)"))
    p.add_argument("--app-dir")
    p.add_argument("--mcp-endpoint", metavar="URL", help="the local URL an MCP client is registered with (e.g. from `claude mcp get waymark`); "
                   "compared with the CLI's target by build and process, read only")
    doc_sub = p.add_subparsers(dest="doctor_cmd")
    fp = doc_sub.add_parser("fingerprint", parents=[common], formatter_class=argparse.RawDescriptionHelpFormatter,
                            help="run live browser fingerprint & stealth probe against an offline loopback fixture")
    fp.add_argument("--profile", metavar="NAME", help="profile to probe (default when omitted)")
    fp.add_argument("--compare-profile", metavar="NAME", help="optional second profile to verify cookie/localStorage isolation")

    p = sub.add_parser("demo", help="local demo: a scripted agent fills a mock QA ticket, you pause it and take over", epilog=examples(
        "waymark demo                 # needs a running Waymark (waymark start); fake data on a local page",
        "waymark demo --port 9590     # a Waymark started with --port 9590",
        "waymark demo --lang en       # English text (default: the system language)",
        "waymark demo --auto          # unattended check for CI: fill, pause, refused write, resume, ledger + snapshot SHA-256"))
    p.add_argument("--port", type=int, help="port of the running Waymark (default: --url, $WAYMARK_URL or 9510)")
    p.add_argument("--auto", action="store_true", help="run the hand-over without a person and exit 0 only if every check passes")
    p.add_argument("--lang", choices=["zh", "en"], help="language of the demo text and ticket content")

    p = sub.add_parser("verify", help="one-minute self-check: doctor, profile isolation, security posture, takeover replay", epilog=examples(
        "waymark verify --offline --report-dir ./verify   # only the local Waymark and its own pages; writes verify-report.json and .md",
        "waymark verify --profiles work,shop               # the two profiles the isolation probe compares",
        "waymark verify --fingerprint                      # also every check of `waymark doctor fingerprint`"))
    p.add_argument("--offline", action="store_true", help="refuse a target that is not on this computer; no check needs a network")
    p.add_argument("--report-dir", metavar="DIR", help="where to write verify-report.json and verify-report.md (default: the current folder)")
    p.add_argument("--profiles", metavar="A,B", help="two profiles for the isolation probe (default: the first two Waymark lists)")
    p.add_argument("--fingerprint", action="store_true", help="add the checks of `waymark doctor fingerprint`")
    p.add_argument("--app-dir")

    sub.add_parser("status", help="show automation state, tabs and pending challenges")
    p = sub.add_parser("install-skills", help="teach Claude Code, Codex, Cursor and Antigravity the cheap way to use Waymark: copies one skill to those found here", epilog=examples(
        "waymark install-skills                    # the agents found on this computer",
        "waymark install-skills --renew            # after an update: the copies made before, nothing new (upgrade_windows.py does it)",
        "waymark install-skills --client codex     # only this one"))
    p.add_argument("--home", metavar="DIR", help="another home folder than your own")
    p.add_argument("--client", action="append", metavar="ID", help="claude-code, codex, cursor or antigravity (repeatable)")
    p.add_argument("--force", action="store_true", help="also replace a copy that was edited; the old one is kept as SKILL.md.bak")
    p.add_argument("--words", metavar="N", type=word_count, help="how many words the main file may have; the other sections go into a file beside it that an agent opens when it needs one. \"all\" is no limit, which is how it starts. An update keeps what you choose")
    p.add_argument("--renew", action="store_true", help="only bring the copies made before, and not edited since, to this version")
    sub.add_parser("rollout", help="inspect local rollout ports and pin counts for this session without claiming a route")
    sub.add_parser("pause", help="pause all agent automation (the user takes the browser)")
    sub.add_parser("resume", help="let agents drive the browser again")
    add_run_parser(sub)
    add_recipes_parser(sub)
    p = sub.add_parser("schedules", help="manage recurring site workflows on this instance")
    actions = p.add_subparsers(dest="operation", required=True)
    actions.add_parser("list")
    when = actions.add_parser("when", help="what Waymark makes of a sentence about the time, and the next three times; nothing is saved", epilog=examples(
        'waymark schedules when "every weekday at 8:30"',
        'waymark schedules when "tomorrow at 9" --timezone Europe/Berlin',
        "waymark schedules when 'after \"Fetch prices\" succeeds'       # or: whenever \"Fetch prices\" ends",
        'waymark schedules when "when a new csv arrives in ~/Downloads"',
        'waymark schedules when "每 15 分钟"'))
    when.add_argument("text", metavar="WORDS")
    when.add_argument("--timezone", help="whose clock (default: the time zone Waymark is set to)")
    when.add_argument("--for", dest="id", metavar="ID", help="as a new time for this schedule")
    pace = actions.add_parser("pace", help="which of these sites may be visited next, and when")
    pace.add_argument("sites", nargs="*", metavar="SITE", help="example.com or an address (default: the sites of the last day)")
    pace.add_argument("--profile", metavar="NAME", help="the profile that would go there (default when omitted)")
    actions.add_parser("tracks", help="list registered cohort comparisons")
    pool = actions.add_parser("pool", help="validate an aligned sampling group; preview unless --enable")
    pool.add_argument("--file", required=True, help="pool JSON or - for stdin")
    pool.add_argument("--enable", action="store_true", help="create and enable all plans and pin the comparison")
    track = actions.add_parser("track", help="pin a cohort and a forward comparison rule")
    track.add_argument("--cohort", required=True)
    track.add_argument("--metric", required=True)
    track.add_argument("--take", required=True, type=int)
    results = actions.add_parser("results", help="read a predeclared three-slot comparison")
    results.add_argument("id")
    results.add_argument("--round", type=int, default=1)
    replay = actions.add_parser("replay", help="compare ways to choose the next page of a list on recorded or made-up entries; no browser, no network")
    replay.add_argument("--file", help="fixture JSON (default: examples/adaptive-replay.json of the app)")
    replay.add_argument("--visits", type=float, metavar="N", help="visits a day, in place of the fixture's")
    replay.add_argument("--app-dir")
    replay.add_argument("--json", action="store_true", default=argparse.SUPPRESS, help="print raw JSON")
    install = actions.add_parser("install", help="let the operating system start this schedule when it is due; Waymark need not stay open")
    install.add_argument("id", metavar="SCHEDULE", help="id or name")
    install.add_argument("--until", metavar="TIME", help="time box of each run, e.g. 50m")
    install.add_argument("--data", metavar="DIR", help="the data folder the schedule is in, when it is not the usual one")
    install.add_argument("--app-dir")
    actions.add_parser("installed", help="the entries `install` made in Task Scheduler, launchd or systemd")
    uninstall = actions.add_parser("uninstall", help="remove the entry of a schedule, or --all of them; the schedules stay")
    uninstall.add_argument("id", nargs="?", metavar="SCHEDULE")
    uninstall.add_argument("--all", action="store_true")
    for op in ("create", "edit", "run", "stop", "enable", "disable", "runs", "review", "remove", "restore", "purge"):
        action = actions.add_parser(op, help={"remove": "move a schedule to the trash; its runs stay", "restore": "take a schedule out of the trash", "purge": "delete a schedule in the trash for good, with its runs and their files"}.get(op))
        if op != "create":
            action.add_argument("id")
        if op in ("create", "edit"):
            action.add_argument("--file", required=op == "create", help="plan JSON or - for stdin")
            action.add_argument("--when", metavar="WORDS", help="when it runs, in words, instead of the times in the file: \"every day 08:30\", \"tomorrow at 9\", 'after \"Fetch prices\"'. Try yours with `schedules when`" + ("" if op == "create" else ". Without --file everything else stays"))
        if op == "edit":
            action.add_argument("--revision", help="revision from schedules list; needed with --file")
        if op == "runs":
            action.add_argument("--run", help="read one run with all that its module returned")
            action.add_argument("--format", choices=TABLE_FORMATS, help="save the runs, or the rows they returned, as a file in Waymark's downloads folder")
        if op == "review":
            action.add_argument("run_id")
            action.add_argument("decision", choices=["adopt", "reject"])
        if op == "remove":
            action.add_argument("--confirm", action="store_true", help=argparse.SUPPRESS)  # asked for while this was final
        if op == "purge":
            action.add_argument("--confirm", required=True, action="store_true", help="yes, this cannot be undone")
    p = sub.add_parser("tasks", help="list browser tasks")
    p.add_argument("--status")
    p.add_argument("--client")
    p.add_argument("--q")
    p.add_argument("--before")
    p.add_argument("--limit", type=int)
    p.add_argument("--needs-look", action="store_true")
    p = sub.add_parser("task", help="show one task and its audit timeline")
    p.add_argument("id")
    p = sub.add_parser("help-request", help="ask for human help, or check/cancel a previous request with --id")
    p.add_argument("reason", nargs="?")
    p.add_argument("--kind", choices=["login", "captcha", "approval", "other"], default="other")
    p.add_argument("--page", type=int)
    p.add_argument("--id")
    p.add_argument("--timeout", type=int)
    p.add_argument("--cancel", action="store_true", help="cancel the pending help request named by --id")
    p = sub.add_parser("tabs", help="list tabs (also: tabs close PAGE, tabs activate PAGE)", epilog=examples(
        "waymark tabs                 # all tabs; [opened by ...] shows who opened each, (yours) marks your own",
        "waymark tabs --mine          # only tabs you (this agent and session) opened",
        "waymark tabs close 5         # same as: waymark close 5"))
    p.add_argument("action", nargs="?", default="list", choices=["list", "close", "activate"])
    p.add_argument("page", nargs="?", type=page_arg)
    p.add_argument("--mine", action="store_true", help="only the tabs this agent and session opened")
    p.add_argument("--errors", action="store_true", help="close tabs that failed navigation")
    p.add_argument("--task", choices=["mine"], help="restrict batch close to your task")
    p.add_argument("--idle-minutes", type=float)
    p.add_argument("--except-page", type=int)
    p.add_argument("--profile", metavar="NAME", help="only the tabs of this profile (see: waymark profiles)")
    p = sub.add_parser("open", help="open a URL in a new tab", epilog=examples(
        "waymark open https://www.xiaohongshu.com --profile xhs-a   # in profile xhs-a: its own cookies, storage and proxy"))
    p.add_argument("target", metavar="url")
    p.add_argument("--profile", metavar="NAME", help="open the tab in this profile (default when left out); see: waymark profiles")
    p.add_argument("--group-id", help="rejoin an existing task group")
    p.add_argument("--keep-on-error", action="store_true", help="keep the tab when the address does not load")
    p = sub.add_parser("goto", help="navigate a tab (PAGE left out: your current tab, or a new one)")
    p.add_argument("page", nargs="?", type=page_arg)
    p.add_argument("target", metavar="url")
    p.add_argument("--profile", metavar="NAME", help="as this profile: your current tab if it is in it, else a new tab of it")
    p.add_argument("--reuse-tab", action="store_true", help="reuse an idle tab in that profile before opening a new one (#20)")
    p.add_argument("--ready-when", metavar="SELECTOR", help="CSS selector for bounded post-commit readiness (#17)")
    p.add_argument("--keep-on-error", action="store_true", help="keep a tab opened for the address when it does not load")
    add_ext_parsers(sub, page_arg)
    for name in ("back", "forward", "reload", "close"):
        p = sub.add_parser(name, help=f"{name} a tab" + (" (same as: tabs close PAGE)" if name == "close" else ""))
        p.add_argument("page", nargs=None if name == "close" else "?", type=page_arg)
    p = sub.add_parser("snapshot", help="list interactive elements with refs"); p.add_argument("page", nargs="?", type=page_arg); p.add_argument("--since", help="return only changes since snapshot ID or 'last'")
    p = sub.add_parser("read", help="read page text (or rendered HTML), in parts or filtered", epilog=examples(
        "waymark read 3                          # from the start, up to the read limit",
        "waymark read 3 --offset 30000           # the next part (a truncated read prints the offset to use)",
        "waymark read 3 --grep 'refund'          # matching lines only, as LINE: text",
        "waymark read 3 --grep-re 'total:\\s*\\d+'  # a regular expression, the same in every shell",
        "waymark read 3 --whole                  # all of a list, document or feed that holds only what is in view",
        "waymark read 3 --whole --scrolls 20     # a feed without an end: stop after 20 scrolls",
        "waymark read 3 --as products            # the values an agent saved under this name for the site",
        "waymark read --grep refund              # PAGE left out: the tab you used last",
        "waymark read --open https://example.com/post/1 --profile crawl  # open it, then read with a typed outcome"))
    p.add_argument("page", nargs="?", type=page_arg); p.add_argument("--html", action="store_true"); p.add_argument("--limit", type=int, help="characters to return"); p.add_argument("--offset", type=int, help="start this many characters in"); p.add_argument("--grep", metavar="PATTERN", help="only lines containing PATTERN as it is written (case-insensitive), or /regex/flags"); p.add_argument("--grep-re", dest="grep_re", metavar="REGEX", help="only lines that match this regular expression (case-insensitive)"); p.add_argument("--if-none-match", dest="if_none_match", help="short hash or 'last' to skip unchanged body")
    p.add_argument("-o", "--out", dest="output", help="write all of it here, whatever its length: a file name, a folder, or - for stdout"); p.add_argument("--force", action="store_true", help="overwrite an existing file with --out")
    p.add_argument("--whole", nargs="?", const=True, metavar="REF|SELECTOR", help="go through what scrolls on the page to its end and put it back; name it by a ref or selector when it is not the main part"); p.add_argument("--scrolls", type=int, metavar="N", help="with --whole: stop after N scrolls"); p.add_argument("--timeout-ms", dest="timeout_ms", type=int, metavar="MS", help="with --whole: stop after this time (default 90000)"); p.add_argument("--as", dest="extraction", metavar="NAME", help="read the values saved under this name for the site, as JSON")
    # --url is the Waymark base URL on every command, so the address to read is --open.
    p.add_argument("--open", dest="open_url", metavar="URL", help="open this address first (a navigation failure is reported as outcome network)"); p.add_argument("--profile", metavar="NAME", help="with --open: open it as this profile"); p.add_argument("--reuse-tab", action="store_true", help="with --open: reuse an idle tab in that profile (#20)"); p.add_argument("--ready-when", metavar="SELECTOR", help="with --open: CSS selector for post-commit readiness (#17)"); p.add_argument("--requested-url", dest="requested_url", metavar="URL", help="the item you meant, when the tab was opened elsewhere (for identity_mismatch)"); p.add_argument("--keep-on-error", action="store_true", help="with --open: keep a tab opened for the address when it does not load")
    p = sub.add_parser("click", help="click an element ref or target (--selector / --text)")
    p.add_argument("page", nargs="?", type=page_arg)
    p.add_argument("ref", nargs="?")
    p.add_argument("--selector"); p.add_argument("--text"); p.add_argument("--frame", type=int); p.add_argument("--nth", type=int)
    p.add_argument("--offset", metavar="X,Y", help="exact point, in CSS pixels from the target's top left corner"); p.add_argument("--at", metavar="X,Y", help="exact viewport point instead of a target")
    p.add_argument("--button", choices=["left", "right"], help="mouse button; right opens the page's context menu (default: left)")
    p = sub.add_parser("hover", help="hover an element ref or target (--selector / --text)")
    p.add_argument("page", nargs="?", type=page_arg)
    p.add_argument("ref", nargs="?")
    p.add_argument("--selector"); p.add_argument("--text"); p.add_argument("--frame", type=int); p.add_argument("--nth", type=int)
    p.add_argument("--offset", metavar="X,Y", help="exact point, in CSS pixels from the target's top left corner"); p.add_argument("--at", metavar="X,Y", help="exact viewport point instead of a target")
    p = sub.add_parser("drag", help="drag an element ref to another ref, to a point, or by --dx/--dy pixels (sliders, puzzle pieces)", epilog=examples(
        "waymark drag 3 e7 --to e9          # press on e7, let go over e9",
        "waymark drag 3 e7 --dx 182         # a slider: 182 px to the right",
        "waymark drag e7 --to 640,410       # a point in the viewport (CSS pixels, as in a screenshot at scale 1)",
        "Both ends must be on screen; the path is human-like (eased, a little past the target and back)."))
    p.add_argument("page", nargs="?", type=page_arg)
    p.add_argument("ref")
    p.add_argument("--to", metavar="REF|X,Y", help="where to let go: a ref, or X,Y in viewport CSS pixels")
    p.add_argument("--dx", type=float, help="let go this many pixels right of the press (negative: left)")
    p.add_argument("--dy", type=float, help="let go this many pixels below the press (negative: above)")
    p = sub.add_parser("fill", help="fill inputs: REF=VALUE ... (or REF VALUE ...)", epilog=examples(
        "waymark fill 3 e4=Tom e5=tom@example.com",
        "waymark fill 3 e4 Tom e5 tom@example.com      # the older pair form still works",
        "waymark fill 3 'e9=a=b'                       # only the first = splits: the value is a=b",
        "waymark fill e4=Tom                            # PAGE left out: the tab you used last",
        "Refs come from `waymark snapshot PAGE`; selects take the option label, checkboxes true/false."))
    p.add_argument("page", nargs="?", type=page_arg)
    p.add_argument("pairs", nargs="+", metavar="REF=VALUE")
    p.add_argument("--speed", choices=["slow", "normal", "fast", "burst-paste", "instant"], help="typing speed tier (#14)")
    p = sub.add_parser("select", help="choose an option by its label in a select or combobox")
    p.add_argument("page", nargs="?", type=page_arg)
    p.add_argument("ref")
    p.add_argument("option")
    p = sub.add_parser("type", help="type text with the keyboard provider, into REF or at the caret of the focused field (fails if none has focus)", epilog=examples(
        "waymark type 3 'hello world' --ref e4   # click e4, then type",
        "waymark type 3 ' and more'              # at the caret of the field that has focus",
        "waymark type --ref e4 --text-file msg.txt  # long text, quotes or several lines: from a file (- for stdin)"))
    p.add_argument("page", nargs="?", type=page_arg)
    p.add_argument("text", nargs="?")
    p.add_argument("--ref")
    p.add_argument("--text-file", metavar="PATH", help="read the text from this file (- for stdin) instead of the argument")
    p.add_argument("--speed", choices=["slow", "normal", "fast", "burst-paste", "instant"], help="typing speed tier (#14)")
    p = sub.add_parser("paste", help="paste text into an element through the clipboard provider")
    p.add_argument("page", nargs="?", type=page_arg)
    p.add_argument("ref")
    p.add_argument("text", nargs="?")
    p.add_argument("--text-file", metavar="PATH", help="read the text from this file (- for stdin)")
    p = sub.add_parser("press", help="press a key, e.g. Enter or ControlOrMeta+A (Command on macOS)")
    p.add_argument("page", nargs="?", type=page_arg)
    p.add_argument("key")
    p = sub.add_parser("scroll", help="scroll the page")
    p.add_argument("page", nargs="?", type=page_arg)
    p.add_argument("direction", nargs="?", help="up, down (default), left or right")
    p.add_argument("--amount", type=float, default=3)
    p.add_argument("--dx", type=float, help="exact CSS pixels to the right (negative: left)"); p.add_argument("--dy", type=float, help="exact CSS pixels down (negative: up), instead of a direction and amount")
    p.add_argument("--ref", help="scroll inside this element, or the container it is in"); p.add_argument("--selector", help="the same, by CSS selector")
    p = sub.add_parser("wait", help="wait for text, a CSS selector or a number of milliseconds")
    p.add_argument("page", nargs="?", type=page_arg)
    group = p.add_mutually_exclusive_group(required=True)
    group.add_argument("--text")
    group.add_argument("--selector")
    group.add_argument("--ms", type=int)
    p.add_argument("--timeout", type=int, help="milliseconds to wait for text or a selector (default 10000)")
    p = sub.add_parser("audit", help="show the action ledger")
    p.add_argument("--limit", type=int, default=30)
    p.add_argument("--failures", action="store_true")
    p.add_argument("--ambient", action="store_true", help="include ambient mouse moves")
    p.add_argument("--of", dest="of_agent", metavar="AGENT", help="only this agent's entries")
    p = sub.add_parser("trace", help="show one ledger event with its snapshot basis")
    p.add_argument("id")
    p = sub.add_parser("challenge", help="list or advance CAPTCHA challenge jobs")
    p.add_argument("action", nargs="?", default="list", choices=["list", "status", "ai_failed", "ai_resolved", "human_start", "cancel"])
    p.add_argument("id", nargs="?")
    p = sub.add_parser("activate", help="bring a tab to the front")
    p.add_argument("page", type=page_arg)
    p = sub.add_parser("screenshot", help="save a screenshot of a tab (PNG)", epilog=examples(
        "waymark screenshot 3                           # kept in Waymark's trace folder (on the app's machine); prints its path",
        "waymark screenshot 3 --out shot.png            # written here, also when the app runs on another machine",
        "waymark screenshot 3 --jpeg --max-width 1200 --out shot.jpg",
        "waymark screenshot 3 --out - > shot.png        # raw image bytes on stdout",
        "waymark screenshot 3 --base64                  # base64 text on stdout, for pipes that are not binary-safe"))
    p.add_argument("page", nargs="?", type=page_arg)
    p.add_argument("-o", "--out", "--output", dest="output", help="write the image to this file here, or - for raw bytes on stdout")
    p.add_argument("--base64", action="store_true", help="print the image as base64 on stdout")
    p.add_argument("--max-width", type=int, help="at most this many pixels wide (captured smaller, e.g. 1200)")
    p.add_argument("--full", action="store_true", help="the whole page, not just the viewport")
    p.add_argument("--jpeg", action="store_true", help="JPEG instead of PNG (much smaller)")
    p = sub.add_parser("download", help="download a file (an http(s) URL or a link REF) into Waymark's downloads folder; --out also writes it here", epilog=examples(
        "waymark download 3 https://example.com/report.pdf --out .      # into this folder, under the server's file name",
        "waymark download 3 e12 --out report.pdf                        # the address of link e12, with the tab's cookies",
        "waymark download 3 /files/data.csv --out - > data.csv          # relative to the tab's page; raw bytes on stdout",
        "Limits: 50 MB and 60 s unless set lower (--max-bytes, --timeout) or changed by the owner (downloads in the settings file).",
        "Waymark never opens downloaded files. Unless the owner configured a scanner, files are not scanned for malware."))
    p.add_argument("page", nargs="?", type=page_arg)
    p.add_argument("target", metavar="URL|REF")
    p.add_argument("-o", "--out", dest="output", help="also write the file here: a file name, a folder, or - for stdout")
    p.add_argument("--force", action="store_true", help="overwrite an existing file with --out")
    p.add_argument("--max-bytes", type=int, help="refuse files larger than this")
    p.add_argument("--timeout", type=float, help="seconds, up to downloads.timeoutMs of the settings")
    p = sub.add_parser("downloads", help="downloads Waymark saved: list, get ID --out FILE, delete ID", epilog=examples(
        "waymark downloads                        # newest first, with size, scan result and id",
        "waymark downloads get 20261130T020304-1a2b3c4d --out .",
        "waymark downloads delete 20261130T020304-1a2b3c4d"))
    p.add_argument("action", nargs="?", default="list", choices=["list", "get", "delete"])
    p.add_argument("id", nargs="?")
    p.add_argument("-o", "--out", dest="output", help="get: write the file here (a file name, a folder, or -)")
    p.add_argument("--force", action="store_true", help="overwrite an existing file with --out")
    p = sub.add_parser("eval", help="run a JavaScript expression in a page (only if the owner allowed page scripts)", epilog=examples(
        "waymark eval 3 'document.title'",
        "waymark eval 3 '(() => [...document.links].map(a => a.href))()'",
        "waymark eval 3 'JSON.stringify(window.rows)' --out rows.json   # a result of any size, into a file",
        "waymark eval 3 --file script.js             # or --file - to read stdin; the way to pass quotes in PowerShell",
        'Off by default: the owner sets "browser": {"allowPageScripts": true} in the settings file (docs/page-scripts.md).'))
    p.add_argument("page", nargs="?", type=page_arg)
    p.add_argument("expression", nargs="?")
    p.add_argument("--file", help="read the expression from this file (- for stdin)")
    p.add_argument("--timeout", type=int, default=10000, help="milliseconds (default 10000)")
    p.add_argument("--max-chars", type=int, help="longest result JSON returned inline (default: the read limit); larger results return RESULT_TOO_LARGE")
    p.add_argument("-o", "--out", dest="output", help="write the whole result here, whatever its size: a file name, a folder, or - for stdout")
    p.add_argument("--force", action="store_true", help="overwrite an existing file with --out")
    trace_commands.add_parsers(sub)
    p = sub.add_parser("cookies", help="discover, export or import cookies (carry logins over from Chrome or another browser)")
    p.add_argument("action", choices=["export", "import", "sources"])
    p.add_argument("file", nargs="?", help="export: write JSON here (default stdout); import: read a JSON cookie array from here")
    p.add_argument("--from-cdp", metavar="URL", help="import straight from another Chromium's DevTools endpoint, e.g. http://127.0.0.1:9222")
    p.add_argument("--from-browser", metavar="NAME", help="import read-only from a local browser (chrome, edge, browseros, browserclaw, firefox, ...)")
    p.add_argument("--include-storage", action="store_true", help="with --domain: also copy what those sites store, with --from-cdp the localStorage of tabs open in the source browser, with --from-browser like --parts cookies,storage")
    p.add_argument("--parts", metavar="LIST", help="with --from-browser: what to take, comma-separated: cookies, storage (localStorage, sessionStorage and IndexedDB of --domain), bookmarks, history (default: cookies)")
    p.add_argument("--no-include-sso", dest="include_sso", action="store_false", default=True, help="do not expand SSO companion domains")
    p.add_argument("--allow-anonymous-import", action="store_true", help="override anonymous/pool profile protection")
    p.add_argument("--domain", action="append", help="only cookies for this domain and its subdomains (repeatable)")
    p.add_argument("--profile", metavar="NAME", help="the cookies of this profile (default when left out)")
    p = sub.add_parser("auth", help="sign-in status per site, as each site sees it (never shows cookie values)", epilog=examples(
        "waymark auth                                   # sites with a recipe that have cookies, plus auth.sites from the settings file",
        "waymark auth github.com x.com",
        "waymark auth https://intranet.example.com/me   # no recipe: that page is fetched with and without cookies and compared",
        "waymark auth --offline --json                  # cookie metadata only; nothing is sent to any site",
        "waymark auth github.com --refresh              # ask again instead of reusing an answer from the last 60 s",
        "Recipes (how to probe a site) and verification: docs/auth-status.md."))
    p.add_argument("sites", nargs="*", metavar="SITE", help="a host (github.com) or an address (https://intranet.example.com/me)")
    p.add_argument("--offline", action="store_true", help="look at cookies only: no request to any site")
    p.add_argument("--refresh", action="store_true", help="ask the sites again instead of reusing answers from the last 60 s")
    p.add_argument("--account", action="store_true", help="also show the account name, where the site's recipe can read it")
    p.add_argument("--profile", metavar="NAME", help="check the sign-ins of this profile (default when left out)")
    neo_tools.add_commands(sub, page_arg, check_ref)
    p = sub.add_parser("plugin", help="list, inspect, validate, or run native workflow plugins and capability slots")
    p.add_argument("action", choices=["list", "inspect", "validate", "run", "slots", "set_slot", "breakers", "breaker_reset"])
    p.add_argument("name", nargs="?", help="plugin id or manifest path")
    p.add_argument("--dry-run", action="store_true", help="simulate workflow without driving tabs")
    p.add_argument("--slot", help="capability slot for set_slot")
    p.add_argument("--provider", help="provider id for set_slot")
    p.add_argument("--profile", help="profile for breakers / breaker_reset")
    p = sub.add_parser("traces", help="summarize or export redacted SFT / DPO JSONL training trajectories")
    p.add_argument("action", choices=["summary", "export"])
    p.add_argument("--format", choices=["sft", "dpo"], default="sft")
    p.add_argument("--days", type=int, default=30)
    p.add_argument("--trace-session", dest="trace_session", help="filter by session key")
    p.add_argument("--only-success", action="store_true")
    p.add_argument("--no-redact", action="store_true")
    p.add_argument("-o", "--out", dest="out", help="write JSONL records to this file")
    add_tokens_parser(sub)
    add_backup_parsers(sub)
    from .auto_update import add_parser as add_update_parser
    add_update_parser(sub)
    from .tidy import add_parser as add_tidy_parser
    add_tidy_parser(sub)
    add_service_parser(sub)
    add_clients_parser(sub)
    add_sync_parser(sub)
    add_confirm_parser(sub)
    add_claims_parser(sub)
    add_requests_parser(sub, page_arg)
    add_experiment_parser(sub)
    p = sub.add_parser("ui", help="inspect or customize Waymark adaptive UI presets and zero-privacy behavior insights (#22)")
    p.add_argument("action", nargs="?", default="get", choices=["get", "capabilities", "update", "reset", "insights"])
    p.add_argument("--preset", choices=["simple", "standard", "pro"], help="UI preset (simple, standard, pro)")
    p.add_argument("--toolbar", choices=["collapsed", "icons", "labeled"], help="top-right workspace toolbar mode")
    p.add_argument("--focus-policy", choices=["preserve-user", "follow-agent"], help="whether background agent tabs preserve human focus")
    p.add_argument("--thumbnails", choices=["auto", "always", "on-demand"], help="background screenshot thumbnail policy")
    sub.add_parser("tools", help="list MCP tools exposed by the app")
    p = sub.add_parser("call", help="call any MCP tool: JSON, @FILE, - (stdin) or key=value arguments", epilog=examples(
        "waymark call wait page=2 ms=6000                  # key=value, typed by the tool's schema (page and ms are numbers)",
        "waymark call act kind=fill fields.e4=Tom fields.e5=tom@example.com",
        "waymark call read page=2 grep==2026               # key==text: always text",
        "waymark call act kind=fill fields:='{\"e4\": \"Tom\"}'  # key:=json: a raw JSON value",
        "waymark call read @args.json                      # JSON from a file (UTF-8, or UTF-16 as Windows PowerShell writes it)",
        "waymark call read --args-file args.json           # the same; in PowerShell @name is splatting, so quote '@args.json' or use this",
        "Get-Content args.json | waymark call read -       # JSON from stdin",
        "waymark call read '{\"page\": 2}'                   # one JSON object, as before (POSIX shells)"))
    p.add_argument("tool")
    p.add_argument("arguments", nargs="*", metavar="ARGS", help="JSON, @FILE, - (stdin), or key=value / key:=json / key==text")
    p.add_argument("--args-file", metavar="PATH", help="read the arguments as JSON from this file (- for stdin); key=value arguments may follow")
    p = sub.add_parser("mcp", help="stdio MCP bridge for clients without HTTP support")
    p.add_argument("--autostart", action="store_true", help="start the app if it is not running")
    p.add_argument("--profile", dest="tool_profile", choices=["core", "extended", "full"],
                   help="tools to load: core (read and operate pages), extended (recommended for coding agents), full (default)")
    # And after the second word (`waymark recipes data --json`), for the commands that have one.
    for command in sub.choices.values():
        for words in (action for action in command._actions if isinstance(action, argparse._SubParsersAction)):
            for nested in words.choices.values():
                for option in common._actions:
                    if not nested._option_string_actions.keys() & set(option.option_strings):
                        nested._add_action(option)
    return parser
